import { DEFAULT_BETTER_GO_TO_FILE_CONFIG, type RankingConfig } from "../config/schema";
import type { GitTrackingState } from "../workspace";
import {
  analyzeLexicalConfidence,
  gateContextualScore,
  type LexicalConfidence,
} from "./lexical-confidence";
import {
  createBasenameAcronym,
  createLetterPresenceMask,
  findBasenameAcronymMatchIndex,
  stripFinalExtension,
  stripModuleRoleSuffix,
} from "./lexical-path-features";
import {
  createStructuredLexicalTarget,
  matchStructuredLexicalTarget,
  type StructuredLexicalTarget,
} from "./structured-lexical-match";
import { normalizeSearchQuery } from "./search-query";

const DIRECTORY_SEGMENT_CACHE_LIMIT = 50_000;
const GIT_PRIOR_SCORE_SCALE = 600;
const QUERY_SELECTION_SCORE_SCALE = 240;
const SHORT_QUERY_FRECENCY_TRANSITION_LENGTH = 3;

export interface SearchCandidate {
  readonly basename: string;
  readonly relativePath: string;
  readonly identityPath?: string;
  readonly directory: string;
  readonly packageRoot?: string;
  readonly packageRootIdentity?: string;
  readonly workspaceFolderPath?: string;
  readonly searchBasename: string;
  readonly searchBasenameAcronym?: string;
  readonly searchFilenameStem?: string;
  readonly searchModuleStem?: string;
  readonly searchLetterMask?: number;
  readonly searchPath: string;
}

export interface SearchContext<T extends SearchCandidate = SearchCandidate> {
  readonly activePath?: string;
  readonly activeIdentityPath?: string;
  readonly activePackageRoot?: string;
  readonly activePackageRootIdentity?: string;
  readonly activeWorkspaceFolderPath?: string;
  readonly openPaths?: ReadonlySet<string>;
  readonly openIdentityPaths?: ReadonlySet<string>;
  readonly getFrecencyScore?: (relativePath: string) => number;
  readonly getQuerySelectionScore?: (relativePath: string) => number;
  readonly getGitPrior?: (candidate: T) => number;
  readonly getContributorPrior?: (candidate: T) => number;
  readonly getSessionPrior?: (candidate: T) => number;
  readonly getGitTrackingState?: (candidate: T) => GitTrackingState;
}

export type TokenMatchKind =
  | "basenameExact"
  | "basenameStemExact"
  | "basenameModuleStemExact"
  | "basenameAcronym"
  | "pathExact"
  | "pathPrefix"
  | "pathBoundary"
  | "pathSubstring"
  | "basenamePrefix"
  | "basenameBoundary"
  | "basenameSubstring"
  | "packageExact"
  | "packagePrefix"
  | "packageBoundary"
  | "packageSubstring"
  | "basenameFuzzy"
  | "packageFuzzy"
  | "pathFuzzy";

interface TokenScoreBreakdown {
  readonly token: string;
  readonly kind: TokenMatchKind;
  readonly score: number;
}

interface ScoreContribution {
  readonly label: string;
  readonly score: number;
}

export interface LexicalScoreBreakdown {
  readonly total: number;
  readonly tokenMatches: readonly TokenScoreBreakdown[];
  readonly queryStructureBonus: number;
  readonly pathLengthPenalty: number;
}

export interface ContextScoreBreakdown {
  readonly total: number;
  readonly contributions: readonly ScoreContribution[];
}

export interface GitPriorScoreBreakdown {
  readonly total: number;
  readonly rawPrior: number;
  readonly contributorPrior: number;
  readonly sessionPrior: number;
  readonly ambiguity: number;
}

export interface SearchScoreBreakdown {
  readonly lexical: LexicalScoreBreakdown;
  readonly context: ContextScoreBreakdown;
  readonly gitPrior: GitPriorScoreBreakdown;
}

interface ScoredSearchCandidate<T extends SearchCandidate = SearchCandidate> {
  readonly candidate: T;
  readonly lexical: number;
  readonly total: number;
  readonly breakdown: SearchScoreBreakdown;
}

interface RankedSearchCandidatesResult<T extends SearchCandidate = SearchCandidate> {
  readonly rankedCandidates: readonly T[];
  readonly matchedCandidates: readonly T[];
}

interface ScoredSearchCandidatesResult<T extends SearchCandidate = SearchCandidate> {
  readonly rankedCandidates: readonly ScoredSearchCandidate<T>[];
  readonly matchedCandidates: readonly T[];
}

type TokenMatchRegion = "basename" | "package" | "path";

interface TokenMatch {
  readonly token: string;
  readonly kind: TokenMatchKind;
  readonly score: number;
  readonly pathIndex: number;
  readonly segmentIndex: number;
  readonly region: TokenMatchRegion;
}

interface FuzzyMatch {
  readonly score: number;
  readonly startIndex: number;
}

interface PackageRootMatchTarget {
  readonly originalBasename: string;
  readonly searchBasename: string;
  readonly pathIndex: number;
  readonly segmentIndex: number;
}

interface RankedSearchCandidate<T extends SearchCandidate = SearchCandidate> {
  readonly candidate: T;
  readonly lexical: number;
  readonly total: number;
}

interface TokenMatchSummary {
  readonly pathIndex: number;
  readonly segmentIndex: number;
  readonly region: TokenMatchRegion;
}

interface PlannedQueryToken {
  readonly originalIndex: number;
  readonly token: string;
}

interface ContextualPriorGate {
  readonly contextualPriorScale: number;
  readonly contextualScoreCap: number;
}

interface LexicalConfidenceCohort {
  runnerUpScore: number;
  topScore: number;
}

const CLOSED_CONTEXTUAL_PRIOR_GATE: ContextualPriorGate = {
  contextualPriorScale: 0,
  contextualScoreCap: 0,
};

const packageRootMatchTargetCache = new WeakMap<SearchCandidate, PackageRootMatchTarget | null>();
const structuredLexicalTargetCache = new WeakMap<SearchCandidate, StructuredLexicalTarget>();
const directorySegmentsCache = new Map<string, readonly string[]>();

export function rankSearchCandidates<T extends SearchCandidate>(
  candidates: readonly T[],
  query: string,
  context: SearchContext<T> = {},
  limit = 200,
  ranking: RankingConfig = DEFAULT_BETTER_GO_TO_FILE_CONFIG.ranking,
): T[] {
  return collectRankedSearchCandidates(
    candidates,
    query,
    context,
    limit,
    ranking,
  ).rankedCandidates.slice();
}

/**
 * Tests only the editor-neutral lexical predicate used by ranking.
 *
 * SearchEngine uses this for currently hidden candidates so its incremental
 * cache remains independent from mutable Git visibility. Keeping hidden
 * lexical matches in the cache means a file can become visible without
 * requiring the user to alter their query a second time.
 */
export function isSearchCandidateMatch(
  candidate: SearchCandidate,
  query: string,
  ranking: RankingConfig = DEFAULT_BETTER_GO_TO_FILE_CONFIG.ranking,
): boolean {
  const normalizedQuery = normalizeSearchQuery(query);

  if (!normalizedQuery) {
    return true;
  }

  const tokens = normalizedQuery.split(/\s+/);
  const validateDistinctOccurrences = hasRepeatedTokens(tokens);
  const queryLetterMask = createLetterPresenceMask(normalizedQuery);

  return (
    scoreCandidateLexicalTotal(
      candidate,
      tokens,
      planQueryTokens(tokens),
      validateDistinctOccurrences,
      queryLetterMask,
      ranking,
    ) !== null
  );
}

export function collectRankedSearchCandidates<T extends SearchCandidate>(
  candidates: readonly T[],
  query: string,
  context: SearchContext<T> = {},
  limit = 200,
  ranking: RankingConfig = DEFAULT_BETTER_GO_TO_FILE_CONFIG.ranking,
): RankedSearchCandidatesResult<T> {
  const normalizedQuery = normalizeSearchQuery(query);
  const queryStrength = computeQueryStrength(normalizedQuery);
  const activeDirectory = getDirectory(context.activePath);

  if (!normalizedQuery) {
    const ranked = new BoundedRankedCandidateHeap<T, RankedSearchCandidate<T>>(limit);

    for (const candidate of candidates) {
      ranked.add({
        candidate,
        lexical: 0,
        total: computeContextScore(candidate, context, activeDirectory, queryStrength, ranking),
      });
    }

    return {
      rankedCandidates: ranked.toSortedArray().map(({ candidate }) => candidate),
      matchedCandidates: candidates,
    };
  }

  const tokens = normalizedQuery.split(/\s+/);
  const tokenPlan = planQueryTokens(tokens);
  const validateDistinctOccurrences = hasRepeatedTokens(tokens);
  const queryLetterMask = createLetterPresenceMask(normalizedQuery);
  const matchedCandidates: T[] = [];
  const lexicalScores: number[] = [];
  const lexicalConfidenceCohort = createLexicalConfidenceCohort();

  for (const candidate of candidates) {
    const lexical = scoreCandidateLexicalTotal(
      candidate,
      tokens,
      tokenPlan,
      validateDistinctOccurrences,
      queryLetterMask,
      ranking,
    );

    if (lexical !== null) {
      matchedCandidates.push(candidate);
      lexicalScores.push(lexical);
      recordLexicalConfidenceScore(lexicalConfidenceCohort, lexical);
    }
  }

  const lexicalConfidence = analyzeLexicalConfidence(
    getLexicalConfidenceScores(lexicalConfidenceCohort),
    {
      matchedCandidateCount: matchedCandidates.length,
    },
  );
  const contextualPriorGate = createContextualPriorGate(lexicalConfidence, queryStrength);
  const ranked = new BoundedRankedCandidateHeap<T, RankedSearchCandidate<T>>(limit);

  for (let index = 0; index < matchedCandidates.length; index += 1) {
    const candidate = matchedCandidates[index];
    const lexical = lexicalScores[index];

    ranked.add({
      candidate,
      lexical,
      total:
        lexical +
        computeContextScore(candidate, context, activeDirectory, queryStrength, ranking) +
        computeGitPriorScore(candidate, context, contextualPriorGate),
    });
  }

  return {
    rankedCandidates: ranked.toSortedArray().map(({ candidate }) => candidate),
    matchedCandidates,
  };
}

export function scoreSearchCandidates<T extends SearchCandidate>(
  candidates: readonly T[],
  query: string,
  context: SearchContext<T> = {},
  limit = 200,
  ranking: RankingConfig = DEFAULT_BETTER_GO_TO_FILE_CONFIG.ranking,
): ScoredSearchCandidate<T>[] {
  return collectScoredSearchCandidates(
    candidates,
    query,
    context,
    limit,
    ranking,
  ).rankedCandidates.slice();
}

export function collectScoredSearchCandidates<T extends SearchCandidate>(
  candidates: readonly T[],
  query: string,
  context: SearchContext<T> = {},
  limit = 200,
  ranking: RankingConfig = DEFAULT_BETTER_GO_TO_FILE_CONFIG.ranking,
): ScoredSearchCandidatesResult<T> {
  const normalizedQuery = normalizeSearchQuery(query);
  const queryStrength = computeQueryStrength(normalizedQuery);
  const activeDirectory = getDirectory(context.activePath);

  if (!normalizedQuery) {
    const ranked = new BoundedRankedCandidateHeap<T, ScoredSearchCandidate<T>>(limit);

    for (const candidate of candidates) {
      const lexicalBreakdown = createEmptyLexicalScoreBreakdown();
      const contextBreakdown = computeContextBreakdown(
        candidate,
        context,
        activeDirectory,
        queryStrength,
        ranking,
      );
      const gitPriorBreakdown = computeGitPriorBreakdown(
        candidate,
        context,
        CLOSED_CONTEXTUAL_PRIOR_GATE,
      );

      ranked.add({
        candidate,
        lexical: 0,
        total: contextBreakdown.total + gitPriorBreakdown.total,
        breakdown: {
          lexical: lexicalBreakdown,
          context: contextBreakdown,
          gitPrior: gitPriorBreakdown,
        },
      });
    }

    return {
      matchedCandidates: candidates,
      rankedCandidates: ranked.toSortedArray(),
    };
  }

  const tokens = normalizedQuery.split(/\s+/);
  const tokenPlan = planQueryTokens(tokens);
  const validateDistinctOccurrences = hasRepeatedTokens(tokens);
  const queryLetterMask = createLetterPresenceMask(normalizedQuery);
  const lexicalMatches: { candidate: T; lexicalBreakdown: LexicalScoreBreakdown }[] = [];
  const lexicalConfidenceCohort = createLexicalConfidenceCohort();

  for (const candidate of candidates) {
    const lexicalBreakdown = scoreCandidateLexical(
      candidate,
      tokens,
      tokenPlan,
      validateDistinctOccurrences,
      queryLetterMask,
      ranking,
    );

    if (lexicalBreakdown === null) {
      continue;
    }

    lexicalMatches.push({ candidate, lexicalBreakdown });
    recordLexicalConfidenceScore(lexicalConfidenceCohort, lexicalBreakdown.total);
  }

  const lexicalConfidence = analyzeLexicalConfidence(
    getLexicalConfidenceScores(lexicalConfidenceCohort),
    {
      matchedCandidateCount: lexicalMatches.length,
    },
  );
  const contextualPriorGate = createContextualPriorGate(lexicalConfidence, queryStrength);
  const topRanked = new BoundedRankedCandidateHeap<T, ScoredSearchCandidate<T>>(limit);

  for (const { candidate, lexicalBreakdown } of lexicalMatches) {
    const contextBreakdown = computeContextBreakdown(
      candidate,
      context,
      activeDirectory,
      queryStrength,
      ranking,
    );
    const gitPriorBreakdown = computeGitPriorBreakdown(candidate, context, contextualPriorGate);
    const lexical = lexicalBreakdown.total;

    topRanked.add({
      candidate,
      lexical,
      total: lexical + contextBreakdown.total + gitPriorBreakdown.total,
      breakdown: {
        lexical: lexicalBreakdown,
        context: contextBreakdown,
        gitPrior: gitPriorBreakdown,
      },
    });
  }

  return {
    matchedCandidates: lexicalMatches.map(({ candidate }) => candidate),
    rankedCandidates: topRanked.toSortedArray(),
  };
}

function compareSearchCandidates(left: SearchCandidate, right: SearchCandidate): number {
  return (
    left.basename.localeCompare(right.basename) ||
    left.relativePath.localeCompare(right.relativePath) ||
    getCandidateIdentity(left).localeCompare(getCandidateIdentity(right))
  );
}

function scoreCandidateLexical(
  candidate: SearchCandidate,
  tokens: readonly string[],
  tokenPlan: readonly PlannedQueryToken[],
  validateDistinctOccurrences: boolean,
  queryLetterMask: number,
  ranking: RankingConfig,
): LexicalScoreBreakdown | null {
  if (!candidateContainsQueryLetters(candidate, queryLetterMask)) {
    return null;
  }

  let total = 0;
  const matches: TokenMatch[] = [];
  matches.length = tokens.length;
  const packageRootTarget = getPackageRootMatchTarget(candidate);

  for (const { originalIndex, token } of tokenPlan) {
    const tokenMatch = scoreToken(candidate, token, ranking, packageRootTarget);

    if (tokenMatch === null) {
      return null;
    }

    total += tokenMatch.score;
    matches[originalIndex] = tokenMatch;
  }

  if (validateDistinctOccurrences && !hasDistinctStructuredTokenOccurrences(candidate, tokens)) {
    return null;
  }

  const queryStructureBonus = computeQueryStructureBonus(matches, ranking);
  const pathLengthPenalty = candidate.relativePath.length * 0.08;

  total += queryStructureBonus;
  total -= pathLengthPenalty;

  return {
    total,
    tokenMatches: matches.map(({ token, kind, score }) => ({
      token,
      kind,
      score,
    })),
    queryStructureBonus,
    pathLengthPenalty,
  };
}

function scoreCandidateLexicalTotal(
  candidate: SearchCandidate,
  tokens: readonly string[],
  tokenPlan: readonly PlannedQueryToken[],
  validateDistinctOccurrences: boolean,
  queryLetterMask: number,
  ranking: RankingConfig,
): number | null {
  if (!candidateContainsQueryLetters(candidate, queryLetterMask)) {
    return null;
  }

  const packageRootTarget = getPackageRootMatchTarget(candidate);

  if (tokens.length === 1) {
    const tokenMatch = scoreToken(candidate, tokens[0], ranking, packageRootTarget);

    return tokenMatch === null ? null : tokenMatch.score - candidate.relativePath.length * 0.08;
  }

  let total = 0;
  const matches: TokenMatchSummary[] = [];
  matches.length = tokens.length;

  for (const { originalIndex, token } of tokenPlan) {
    const tokenMatch = scoreToken(candidate, token, ranking, packageRootTarget);

    if (tokenMatch === null) {
      return null;
    }

    total += tokenMatch.score;
    matches[originalIndex] = {
      pathIndex: tokenMatch.pathIndex,
      segmentIndex: tokenMatch.segmentIndex,
      region: tokenMatch.region,
    };
  }

  if (validateDistinctOccurrences && !hasDistinctStructuredTokenOccurrences(candidate, tokens)) {
    return null;
  }

  total += computeQueryStructureBonusFromSummaries(matches, ranking);
  total -= candidate.relativePath.length * 0.08;

  return total;
}

/**
 * Membership checks are commutative, so test the likeliest selective tokens
 * first while retaining the user's original order for structural scoring.
 * Length is a cheap corpus-independent selectivity proxy; a future SearchCorpus
 * can replace it with posting cardinality without changing ranking semantics.
 */
function planQueryTokens(tokens: readonly string[]): readonly PlannedQueryToken[] {
  if (tokens.length <= 1) {
    return tokens.map((token, originalIndex) => ({ originalIndex, token }));
  }

  return tokens
    .map((token, originalIndex) => ({ originalIndex, token }))
    .sort(
      (left, right) =>
        right.token.length - left.token.length || left.originalIndex - right.originalIndex,
    );
}

function hasRepeatedTokens(tokens: readonly string[]): boolean {
  return tokens.length > 1 && new Set(tokens).size !== tokens.length;
}

function candidateContainsQueryLetters(
  candidate: SearchCandidate,
  queryLetterMask: number,
): boolean {
  const candidateMask =
    candidate.searchLetterMask ?? createLetterPresenceMask(candidate.searchPath);

  return (candidateMask & queryLetterMask) === queryLetterMask;
}

function hasDistinctStructuredTokenOccurrences(
  candidate: SearchCandidate,
  tokens: readonly string[],
): boolean {
  let target = structuredLexicalTargetCache.get(candidate);

  if (!target) {
    target = createStructuredLexicalTarget(candidate.relativePath);
    structuredLexicalTargetCache.set(candidate, target);
  }

  return matchStructuredLexicalTarget(target, tokens.join(" ")) !== null;
}

function scoreToken(
  candidate: SearchCandidate,
  token: string,
  ranking: RankingConfig,
  packageRootTarget: PackageRootMatchTarget | undefined,
): TokenMatch | null {
  const { lexical } = ranking;
  const expectsPath = token.includes("/") || token.includes("\\");
  const basenamePathIndex = candidate.relativePath.length - candidate.basename.length;

  if (candidate.searchBasename === token) {
    return createTokenMatch(
      token,
      "basenameExact",
      lexical.basenameExactScore - candidate.basename.length,
      basenamePathIndex,
      candidate.searchPath,
      "basename",
    );
  }

  if (getSearchFilenameStem(candidate) === token) {
    return createTokenMatch(
      token,
      "basenameStemExact",
      interpolateScore(lexical.basenamePrefixScore, lexical.basenameExactScore, 0.82) -
        candidate.basename.length,
      basenamePathIndex,
      candidate.searchPath,
      "basename",
    );
  }

  if (getSearchModuleStem(candidate) === token) {
    return createTokenMatch(
      token,
      "basenameModuleStemExact",
      interpolateScore(lexical.basenamePrefixScore, lexical.basenameExactScore, 0.82) -
        120 -
        candidate.basename.length,
      basenamePathIndex,
      candidate.searchPath,
      "basename",
    );
  }

  if (candidate.searchPath === token) {
    return createTokenMatch(
      token,
      "pathExact",
      lexical.pathExactScore - candidate.relativePath.length,
      0,
      candidate.searchPath,
      "path",
    );
  }

  if (expectsPath && candidate.searchPath.startsWith(token)) {
    return createTokenMatch(
      token,
      "pathPrefix",
      lexical.pathPrefixScore - candidate.relativePath.length,
      0,
      candidate.searchPath,
      "path",
    );
  }

  if (candidate.searchBasename.startsWith(token)) {
    return createTokenMatch(
      token,
      "basenamePrefix",
      lexical.basenamePrefixScore - candidate.basename.length,
      basenamePathIndex,
      candidate.searchPath,
      "basename",
    );
  }

  const basenameBoundaryIndex = findBoundaryIndex(
    candidate.basename,
    candidate.searchBasename,
    token,
  );

  if (basenameBoundaryIndex >= 0) {
    return createTokenMatch(
      token,
      "basenameBoundary",
      lexical.basenameBoundaryScore - basenameBoundaryIndex * 6 - candidate.basename.length,
      basenamePathIndex + basenameBoundaryIndex,
      candidate.searchPath,
      "basename",
    );
  }

  const basenameAcronymIndex = findBasenameAcronymMatchIndex(
    candidate.basename,
    candidate.searchBasenameAcronym ?? createBasenameAcronym(candidate.basename),
    token,
  );

  if (basenameAcronymIndex >= 0) {
    return createTokenMatch(
      token,
      "basenameAcronym",
      Math.min(lexical.basenamePrefixScore - 100, lexical.basenameBoundaryScore + 240) -
        basenameAcronymIndex * 6 -
        candidate.basename.length,
      basenamePathIndex + basenameAcronymIndex,
      candidate.searchPath,
      "basename",
    );
  }

  const basenameIndex = candidate.searchBasename.indexOf(token);

  if (basenameIndex >= 0) {
    return createTokenMatch(
      token,
      "basenameSubstring",
      lexical.basenameSubstringScore - basenameIndex * 8 - candidate.basename.length,
      basenamePathIndex + basenameIndex,
      candidate.searchPath,
      "basename",
    );
  }

  const packageRootMatch = packageRootTarget
    ? scorePackageRootToken(token, packageRootTarget, ranking)
    : null;

  if (packageRootMatch) {
    return packageRootMatch;
  }

  const pathBoundaryIndex = findBoundaryIndex(candidate.relativePath, candidate.searchPath, token);

  if (pathBoundaryIndex >= 0) {
    return createTokenMatch(
      token,
      "pathBoundary",
      lexical.pathBoundaryScore - pathBoundaryIndex * 4 - candidate.relativePath.length * 0.2,
      pathBoundaryIndex,
      candidate.searchPath,
      "path",
    );
  }

  const pathIndex = candidate.searchPath.indexOf(token);

  if (pathIndex >= 0) {
    return createTokenMatch(
      token,
      "pathSubstring",
      lexical.pathSubstringScore - pathIndex * 3 - candidate.relativePath.length * 0.1,
      pathIndex,
      candidate.searchPath,
      "path",
    );
  }

  const basenameFuzzyScore = scoreFuzzyToken(token, candidate.basename, candidate.searchBasename);

  if (basenameFuzzyScore !== null) {
    return createTokenMatch(
      token,
      "basenameFuzzy",
      lexical.basenameFuzzyBonus + basenameFuzzyScore.score,
      basenamePathIndex + basenameFuzzyScore.startIndex,
      candidate.searchPath,
      "basename",
    );
  }

  const packageRootFuzzyMatch = packageRootTarget
    ? scorePackageRootFuzzyToken(token, packageRootTarget, ranking)
    : null;

  if (packageRootFuzzyMatch) {
    return packageRootFuzzyMatch;
  }

  const pathFuzzyScore = scoreFuzzyToken(token, candidate.relativePath, candidate.searchPath);

  if (pathFuzzyScore !== null) {
    return createTokenMatch(
      token,
      "pathFuzzy",
      lexical.pathFuzzyBonus + pathFuzzyScore.score,
      pathFuzzyScore.startIndex,
      candidate.searchPath,
      "path",
    );
  }

  return null;
}

function findBoundaryIndex(original: string, lower: string, token: string): number {
  for (let index = lower.indexOf(token); index >= 0; index = lower.indexOf(token, index + 1)) {
    if (isBoundary(original, index)) {
      return index;
    }
  }

  return -1;
}

function getSearchFilenameStem(candidate: SearchCandidate): string {
  if (candidate.searchFilenameStem !== undefined) {
    return candidate.searchFilenameStem;
  }

  return stripFinalExtension(candidate.searchBasename);
}

function getSearchModuleStem(candidate: SearchCandidate): string {
  if (candidate.searchModuleStem !== undefined) {
    return candidate.searchModuleStem;
  }

  return stripModuleRoleSuffix(getSearchFilenameStem(candidate));
}

function scoreFuzzyToken(token: string, original: string, lower: string): FuzzyMatch | null {
  let cursor = 0;
  let previousIndex = -1;
  let streak = 0;
  let score = 0;
  let startIndex = -1;

  for (const char of token) {
    const index = lower.indexOf(char, cursor);

    if (index === -1) {
      return null;
    }

    score += 24;

    if (previousIndex === -1) {
      startIndex = index;
      score -= index * 3;

      if (index === 0) {
        score += 18;
      }
    } else {
      const gap = index - previousIndex - 1;

      if (gap === 0) {
        streak += 1;
        score += 18 + Math.min(streak, 4) * 6;
      } else {
        streak = 0;
        score -= gap * 4;
      }
    }

    if (isBoundary(original, index)) {
      score += 16;
    }

    if (index === lower.length - 1) {
      score += 4;
    }

    previousIndex = index;
    cursor = index + 1;
  }

  score -= Math.max(0, lower.length - token.length);

  return {
    score,
    startIndex,
  };
}

function computeContextBreakdown<T extends SearchCandidate>(
  candidate: T,
  context: SearchContext<T>,
  activeDirectory: string | undefined,
  queryStrength: number,
  ranking: RankingConfig,
): ContextScoreBreakdown {
  const { context: config } = ranking;
  const contributions: ScoreContribution[] = [];
  const activePackageRootIdentity = context.activePackageRootIdentity ?? context.activePackageRoot;
  const candidateIdentity = getCandidateIdentity(candidate);
  const candidatePackageRootIdentity = getCandidatePackageRootIdentity(candidate);
  const frecencyScore = context.getFrecencyScore?.(candidateIdentity) ?? 0;
  const querySelectionScore = context.getQuerySelectionScore?.(candidateIdentity) ?? 0;
  const addContribution = (label: string, score: number): void => {
    if (score !== 0) {
      contributions.push({ label, score });
    }
  };

  if (frecencyScore > 0) {
    addContribution(
      "frecency",
      Math.round(
        Math.log2(1 + frecencyScore) *
          interpolateScore(
            config.frecencyBrowseMultiplier,
            config.frecencyQueryMultiplier,
            queryStrength,
          ),
      ),
    );
  }

  if (querySelectionScore > 0) {
    addContribution(
      "query-selection",
      Math.round(Math.log2(1 + querySelectionScore) * QUERY_SELECTION_SCORE_SCALE),
    );
  }

  const gitTrackingState = context.getGitTrackingState?.(candidate);

  if (gitTrackingState === "tracked") {
    addContribution("tracked", Math.round(config.trackedQueryBoost * queryStrength));
  } else if (gitTrackingState === "ignored") {
    addContribution("ignored", -Math.round(config.ignoredQueryPenalty * queryStrength));
  } else if (gitTrackingState === "untracked") {
    addContribution("untracked", -Math.round(config.untrackedQueryPenalty * queryStrength));
  }

  if (
    context.openIdentityPaths?.has(candidateIdentity) ||
    context.openPaths?.has(candidate.relativePath)
  ) {
    addContribution("open", Math.round(config.openQueryBoost * queryStrength));
  }

  if (
    context.activeIdentityPath === candidateIdentity ||
    (!context.activeIdentityPath && context.activePath === candidate.relativePath)
  ) {
    addContribution("active", Math.round(config.activeQueryBoost * queryStrength));
  }

  if (
    activePackageRootIdentity !== undefined &&
    candidatePackageRootIdentity !== undefined &&
    activePackageRootIdentity === candidatePackageRootIdentity &&
    candidateIdentity !== context.activeIdentityPath &&
    (!context.activeIdentityPath || candidate.relativePath !== context.activePath)
  ) {
    addContribution("same-pkg", Math.round(computeSamePackageBoost(config) * queryStrength));
  }

  if (
    !activeDirectory ||
    candidateIdentity === context.activeIdentityPath ||
    (!context.activeIdentityPath && candidate.relativePath === context.activePath)
  ) {
    return finalizeContextScoreBreakdown(contributions);
  }

  if (
    context.activeWorkspaceFolderPath &&
    candidate.workspaceFolderPath &&
    context.activeWorkspaceFolderPath !== candidate.workspaceFolderPath
  ) {
    return finalizeContextScoreBreakdown(contributions);
  }

  if (candidate.directory === activeDirectory) {
    addContribution("same-dir", Math.round(config.sameDirectoryQueryBoost * queryStrength));
    return finalizeContextScoreBreakdown(contributions);
  }

  const sharedPrefixSegments = countSharedPrefixSegments(candidate.directory, activeDirectory);

  if (sharedPrefixSegments >= 2) {
    addContribution(
      `shared-prefix x${sharedPrefixSegments}`,
      Math.round(sharedPrefixSegments * config.sharedPrefixSegmentQueryBoost * queryStrength),
    );
  } else if (sharedPrefixSegments === 1) {
    addContribution(
      "shared-prefix",
      Math.round(config.sharedPrefixSingleQueryBoost * queryStrength),
    );
  }

  return finalizeContextScoreBreakdown(contributions);
}

function computeContextScore<T extends SearchCandidate>(
  candidate: T,
  context: SearchContext<T>,
  activeDirectory: string | undefined,
  queryStrength: number,
  ranking: RankingConfig,
): number {
  const { context: config } = ranking;
  const activePackageRootIdentity = context.activePackageRootIdentity ?? context.activePackageRoot;
  const candidateIdentity = getCandidateIdentity(candidate);
  const candidatePackageRootIdentity = getCandidatePackageRootIdentity(candidate);
  let total = 0;
  const frecencyScore = context.getFrecencyScore?.(candidateIdentity) ?? 0;
  const querySelectionScore = context.getQuerySelectionScore?.(candidateIdentity) ?? 0;

  if (frecencyScore > 0) {
    total += Math.round(
      Math.log2(1 + frecencyScore) *
        interpolateScore(
          config.frecencyBrowseMultiplier,
          config.frecencyQueryMultiplier,
          queryStrength,
        ),
    );
  }

  if (querySelectionScore > 0) {
    total += Math.round(Math.log2(1 + querySelectionScore) * QUERY_SELECTION_SCORE_SCALE);
  }

  const gitTrackingState = context.getGitTrackingState?.(candidate);

  if (gitTrackingState === "tracked") {
    total += Math.round(config.trackedQueryBoost * queryStrength);
  } else if (gitTrackingState === "ignored") {
    total -= Math.round(config.ignoredQueryPenalty * queryStrength);
  } else if (gitTrackingState === "untracked") {
    total -= Math.round(config.untrackedQueryPenalty * queryStrength);
  }

  if (
    context.openIdentityPaths?.has(candidateIdentity) ||
    context.openPaths?.has(candidate.relativePath)
  ) {
    total += Math.round(config.openQueryBoost * queryStrength);
  }

  if (
    context.activeIdentityPath === candidateIdentity ||
    (!context.activeIdentityPath && context.activePath === candidate.relativePath)
  ) {
    total += Math.round(config.activeQueryBoost * queryStrength);
  }

  if (
    activePackageRootIdentity !== undefined &&
    candidatePackageRootIdentity !== undefined &&
    activePackageRootIdentity === candidatePackageRootIdentity &&
    candidateIdentity !== context.activeIdentityPath &&
    (!context.activeIdentityPath || candidate.relativePath !== context.activePath)
  ) {
    total += Math.round(computeSamePackageBoost(config) * queryStrength);
  }

  if (
    !activeDirectory ||
    candidateIdentity === context.activeIdentityPath ||
    (!context.activeIdentityPath && candidate.relativePath === context.activePath)
  ) {
    return total;
  }

  if (
    context.activeWorkspaceFolderPath &&
    candidate.workspaceFolderPath &&
    context.activeWorkspaceFolderPath !== candidate.workspaceFolderPath
  ) {
    return total;
  }

  if (candidate.directory === activeDirectory) {
    return total + Math.round(config.sameDirectoryQueryBoost * queryStrength);
  }

  const sharedPrefixSegments = countSharedPrefixSegments(candidate.directory, activeDirectory);

  if (sharedPrefixSegments >= 2) {
    return (
      total +
      Math.round(sharedPrefixSegments * config.sharedPrefixSegmentQueryBoost * queryStrength)
    );
  }

  if (sharedPrefixSegments === 1) {
    return total + Math.round(config.sharedPrefixSingleQueryBoost * queryStrength);
  }

  return total;
}

function getDirectory(relativePath?: string): string | undefined {
  if (!relativePath) {
    return undefined;
  }

  const segments = relativePath.split("/");

  segments.pop();

  const directory = segments.join("/");

  return directory || undefined;
}

function getCandidateIdentity(candidate: SearchCandidate): string {
  return candidate.identityPath ?? candidate.relativePath;
}

function getCandidatePackageRootIdentity(candidate: SearchCandidate): string | undefined {
  return candidate.packageRootIdentity ?? candidate.packageRoot;
}

function countSharedPrefixSegments(left: string, right: string): number {
  if (!left || !right) {
    return 0;
  }

  const leftSegments = getDirectorySegments(left);
  const rightSegments = getDirectorySegments(right);
  const count = Math.min(leftSegments.length, rightSegments.length);
  let shared = 0;

  for (let index = 0; index < count; index += 1) {
    if (leftSegments[index] !== rightSegments[index]) {
      break;
    }

    shared += 1;
  }

  return shared;
}

function getPackageRootMatchTarget(candidate: SearchCandidate): PackageRootMatchTarget | undefined {
  const cachedTarget = packageRootMatchTargetCache.get(candidate);

  if (cachedTarget !== undefined) {
    return cachedTarget ?? undefined;
  }

  if (!candidate.packageRoot) {
    packageRootMatchTargetCache.set(candidate, null);
    return undefined;
  }

  const separatorIndex = candidate.packageRoot.lastIndexOf("/");
  const originalBasename =
    separatorIndex >= 0 ? candidate.packageRoot.slice(separatorIndex + 1) : candidate.packageRoot;

  if (!originalBasename) {
    packageRootMatchTargetCache.set(candidate, null);
    return undefined;
  }

  const searchBasename = originalBasename.toLowerCase();
  const pathIndex = candidate.packageRoot.length - originalBasename.length;
  const target = {
    originalBasename,
    searchBasename,
    pathIndex,
    segmentIndex: countSegmentIndexAtPathIndex(candidate.searchPath, pathIndex),
  };

  packageRootMatchTargetCache.set(candidate, target);
  return target;
}

function scorePackageRootToken(
  token: string,
  target: PackageRootMatchTarget,
  ranking: RankingConfig,
): TokenMatch | null {
  const { lexical } = ranking;

  if (target.searchBasename === token) {
    return createTokenMatch(
      token,
      "packageExact",
      interpolateScore(lexical.pathExactScore, lexical.basenameExactScore, 0.72) -
        target.originalBasename.length,
      target.pathIndex,
      target.searchBasename,
      "package",
      target.segmentIndex,
    );
  }

  if (target.searchBasename.startsWith(token)) {
    return createTokenMatch(
      token,
      "packagePrefix",
      interpolateScore(lexical.pathPrefixScore, lexical.basenamePrefixScore, 0.72) -
        target.originalBasename.length,
      target.pathIndex,
      target.searchBasename,
      "package",
      target.segmentIndex,
    );
  }

  const boundaryIndex = findBoundaryIndex(target.originalBasename, target.searchBasename, token);

  if (boundaryIndex >= 0) {
    return createTokenMatch(
      token,
      "packageBoundary",
      interpolateScore(lexical.pathBoundaryScore, lexical.basenameBoundaryScore, 0.68) -
        boundaryIndex * 9 -
        target.originalBasename.length,
      target.pathIndex + boundaryIndex,
      target.searchBasename,
      "package",
      target.segmentIndex,
    );
  }

  const substringIndex = target.searchBasename.indexOf(token);

  if (substringIndex >= 0) {
    return createTokenMatch(
      token,
      "packageSubstring",
      interpolateScore(lexical.pathSubstringScore, lexical.basenameSubstringScore, 0.62) -
        substringIndex * 7 -
        target.originalBasename.length,
      target.pathIndex + substringIndex,
      target.searchBasename,
      "package",
      target.segmentIndex,
    );
  }

  return null;
}

function scorePackageRootFuzzyToken(
  token: string,
  target: PackageRootMatchTarget,
  ranking: RankingConfig,
): TokenMatch | null {
  const fuzzyMatch = scoreFuzzyToken(token, target.originalBasename, target.searchBasename);

  if (!fuzzyMatch) {
    return null;
  }

  return createTokenMatch(
    token,
    "packageFuzzy",
    interpolateScore(ranking.lexical.pathFuzzyBonus, ranking.lexical.basenameFuzzyBonus, 0.45) +
      fuzzyMatch.score,
    target.pathIndex + fuzzyMatch.startIndex,
    target.searchBasename,
    "package",
    target.segmentIndex,
  );
}

function computeQueryStructureBonus(
  matches: readonly TokenMatch[],
  ranking: RankingConfig,
): number {
  return computeQueryStructureBonusFromSummaries(matches, ranking);
}

function computeQueryStructureBonusFromSummaries(
  matches: readonly TokenMatchSummary[],
  ranking: RankingConfig,
): number {
  if (matches.length < 2) {
    return 0;
  }

  let bonus =
    Math.max(0, new Set(matches.map((match) => match.segmentIndex)).size - 1) *
    Math.max(56, ranking.lexical.pathBoundaryScore * 0.04);

  for (let index = 1; index < matches.length; index += 1) {
    const gap = matches[index].segmentIndex - matches[index - 1].segmentIndex;

    if (matches[index].pathIndex <= matches[index - 1].pathIndex) {
      bonus -= Math.max(900, ranking.lexical.pathBoundaryScore * 0.7);
    }

    if (gap <= 0) {
      continue;
    }

    bonus += Math.max(42, ranking.lexical.pathBoundaryScore * 0.03);
    bonus += Math.max(
      0,
      Math.max(20, ranking.lexical.pathBoundaryScore * 0.025) - Math.max(0, gap - 1) * 16,
    );
  }

  if (
    matches.some((match) => match.region === "package") &&
    matches.some((match) => match.region === "basename")
  ) {
    bonus += Math.max(160, ranking.lexical.basenameBoundaryScore * 0.08);
  }

  return bonus;
}

function getDirectorySegments(directory: string): readonly string[] {
  const cachedSegments = directorySegmentsCache.get(directory);

  if (cachedSegments) {
    return cachedSegments;
  }

  const segments = directory.split("/").filter(Boolean);

  directorySegmentsCache.set(directory, segments);

  if (directorySegmentsCache.size > DIRECTORY_SEGMENT_CACHE_LIMIT) {
    const oldestDirectory = directorySegmentsCache.keys().next().value;

    if (oldestDirectory !== undefined) {
      directorySegmentsCache.delete(oldestDirectory);
    }
  }

  return segments;
}

function createTokenMatch(
  token: string,
  kind: TokenMatchKind,
  score: number,
  pathIndex: number,
  path: string,
  region: TokenMatchRegion,
  segmentIndex = countSegmentIndexAtPathIndex(path, pathIndex),
): TokenMatch {
  return {
    token,
    kind,
    score,
    pathIndex,
    segmentIndex,
    region,
  };
}

function createEmptyLexicalScoreBreakdown(): LexicalScoreBreakdown {
  return {
    total: 0,
    tokenMatches: [],
    queryStructureBonus: 0,
    pathLengthPenalty: 0,
  };
}

function finalizeContextScoreBreakdown(
  contributions: readonly ScoreContribution[],
): ContextScoreBreakdown {
  return {
    total: contributions.reduce((total, contribution) => total + contribution.score, 0),
    contributions,
  };
}

function countSegmentIndexAtPathIndex(path: string, index: number): number {
  let segmentIndex = 0;

  for (let cursor = 0; cursor < index && cursor < path.length; cursor += 1) {
    if (path[cursor] === "/" || path[cursor] === "\\") {
      segmentIndex += 1;
    }
  }

  return segmentIndex;
}

function interpolateScore(minimum: number, maximum: number, weight: number): number {
  return minimum + (maximum - minimum) * weight;
}

function computeSamePackageBoost(config: RankingConfig["context"]): number {
  return config.sameDirectoryQueryBoost + config.sharedPrefixSegmentQueryBoost * 3;
}

function isBoundary(value: string, index: number): boolean {
  if (index === 0) {
    return true;
  }

  const previous = value[index - 1];
  const current = value[index];

  return isSeparator(previous) || isCamelCaseBoundary(previous, current);
}

function isSeparator(char: string): boolean {
  return (
    char === "/" || char === "\\" || char === "-" || char === "_" || char === "." || char === " "
  );
}

function isCamelCaseBoundary(previous: string, current: string): boolean {
  return /[a-z0-9]/.test(previous) && /[A-Z]/.test(current);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function computeQueryStrength(normalizedQuery: string): number {
  const queryLength = normalizedQuery.replace(/\s+/g, "").length;

  return clamp(queryLength / SHORT_QUERY_FRECENCY_TRANSITION_LENGTH, 0, 1);
}

function computeGitPriorScore<T extends SearchCandidate>(
  candidate: T,
  context: SearchContext<T>,
  gate: ContextualPriorGate,
): number {
  if (gate.contextualPriorScale <= 0 || gate.contextualScoreCap <= 0) {
    return 0;
  }

  const rawPrior = context.getGitPrior?.(candidate) ?? 0;
  const rawScore = rawPrior > 0 ? Math.log1p(rawPrior) * GIT_PRIOR_SCORE_SCALE : 0;

  return gateContextualScore(rawScore, gate);
}

function createContextualPriorGate(
  confidence: LexicalConfidence,
  queryStrength: number,
): ContextualPriorGate {
  return {
    contextualPriorScale: confidence.contextualPriorScale * queryStrength,
    contextualScoreCap: confidence.contextualScoreCap * queryStrength,
  };
}

function createLexicalConfidenceCohort(): LexicalConfidenceCohort {
  return {
    runnerUpScore: Number.NEGATIVE_INFINITY,
    topScore: Number.NEGATIVE_INFINITY,
  };
}

function recordLexicalConfidenceScore(cohort: LexicalConfidenceCohort, score: number): void {
  if (score > cohort.topScore) {
    cohort.runnerUpScore = cohort.topScore;
    cohort.topScore = score;
    return;
  }

  if (score > cohort.runnerUpScore) {
    cohort.runnerUpScore = score;
  }
}

function getLexicalConfidenceScores(cohort: LexicalConfidenceCohort): readonly number[] {
  if (!Number.isFinite(cohort.topScore)) {
    return [];
  }

  return Number.isFinite(cohort.runnerUpScore)
    ? [cohort.topScore, cohort.runnerUpScore]
    : [cohort.topScore];
}

interface RankedCandidateHeapEntry<U> {
  ordinal: number;
  rankedCandidate: U;
}

class BoundedRankedCandidateHeap<T extends SearchCandidate, U extends RankedSearchCandidate<T>> {
  private readonly heap: RankedCandidateHeapEntry<U>[] = [];
  private readonly limit: number;
  private nextOrdinal = 0;

  constructor(limit: number) {
    this.limit = Number.isNaN(limit) ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(limit));
  }

  add(rankedCandidate: U): void {
    const ordinal = this.nextOrdinal;

    this.nextOrdinal += 1;

    if (this.limit <= 0) {
      return;
    }

    if (this.heap.length < this.limit) {
      this.heap.push({ ordinal, rankedCandidate });
      this.siftUp(this.heap.length - 1);
      return;
    }

    const worst = this.heap[0];

    if (compareRankedCandidateToHeapEntry(rankedCandidate, ordinal, worst) >= 0) {
      return;
    }

    worst.ordinal = ordinal;
    worst.rankedCandidate = rankedCandidate;
    this.siftDown(0);
  }

  toSortedArray(): U[] {
    return this.heap
      .sort(compareRankedCandidateHeapEntries)
      .map(({ rankedCandidate }) => rankedCandidate);
  }

  private siftDown(startIndex: number): void {
    let index = startIndex;

    while (true) {
      const leftIndex = index * 2 + 1;

      if (leftIndex >= this.heap.length) {
        return;
      }

      const rightIndex = leftIndex + 1;
      let worstChildIndex = leftIndex;

      if (
        rightIndex < this.heap.length &&
        compareRankedCandidateHeapEntries(this.heap[rightIndex], this.heap[leftIndex]) > 0
      ) {
        worstChildIndex = rightIndex;
      }

      if (compareRankedCandidateHeapEntries(this.heap[worstChildIndex], this.heap[index]) <= 0) {
        return;
      }

      [this.heap[index], this.heap[worstChildIndex]] = [
        this.heap[worstChildIndex],
        this.heap[index],
      ];
      index = worstChildIndex;
    }
  }

  private siftUp(startIndex: number): void {
    let index = startIndex;

    while (index > 0) {
      const parentIndex = Math.floor((index - 1) / 2);

      if (compareRankedCandidateHeapEntries(this.heap[index], this.heap[parentIndex]) <= 0) {
        return;
      }

      [this.heap[index], this.heap[parentIndex]] = [this.heap[parentIndex], this.heap[index]];
      index = parentIndex;
    }
  }
}

function compareRankedCandidateToHeapEntry<
  T extends SearchCandidate,
  U extends RankedSearchCandidate<T>,
>(candidate: U, ordinal: number, entry: RankedCandidateHeapEntry<U>): number {
  return compareRankedSearchCandidates(candidate, entry.rankedCandidate) || ordinal - entry.ordinal;
}

function compareRankedCandidateHeapEntries<
  T extends SearchCandidate,
  U extends RankedSearchCandidate<T>,
>(left: RankedCandidateHeapEntry<U>, right: RankedCandidateHeapEntry<U>): number {
  return compareRankedCandidateToHeapEntry(left.rankedCandidate, left.ordinal, right);
}

function compareRankedSearchCandidates<
  T extends SearchCandidate,
  U extends RankedSearchCandidate<T>,
>(left: U, right: U): number {
  return (
    right.total - left.total ||
    right.lexical - left.lexical ||
    compareSearchCandidates(left.candidate, right.candidate)
  );
}

function computeGitPriorBreakdown<T extends SearchCandidate>(
  candidate: T,
  context: SearchContext<T>,
  gate: ContextualPriorGate,
): GitPriorScoreBreakdown {
  const contributorPrior = context.getContributorPrior?.(candidate) ?? 0;
  const sessionPrior = context.getSessionPrior?.(candidate) ?? 0;
  const rawPrior = context.getGitPrior?.(candidate) ?? contributorPrior + 1.6 * sessionPrior;

  return {
    total: computeGitPriorScore(candidate, context, gate),
    rawPrior,
    contributorPrior,
    sessionPrior,
    ambiguity: Math.max(0, gate.contextualPriorScale),
  };
}
