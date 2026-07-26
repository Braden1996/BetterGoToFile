const DEFAULT_COHORT_SIZE = 8;
const MAXIMUM_COHORT_SIZE = 32;
const DEFAULT_CONTEXTUAL_CAP_TEMPERATURES = 3;
const DEFAULT_SCORE_TEMPERATURE_RATIO = 0.04;
const DOCUMENT_FREQUENCY_AMBIGUITY_WEIGHT = 0.65;
const MATCH_QUALITY_AMBIGUITY_WEIGHT = 0.45;
const TIER_SEPARATION_AMBIGUITY_REDUCTION = 0.65;

const MATCH_TIER_ORDER = {
  exactPath: 0,
  exactBasename: 1,
  exactStem: 2,
  orderedWords: 3,
  acronym: 4,
  boundaryPrefix: 5,
  substring: 6,
  fuzzy: 7,
} as const;

const MATCH_TIER_QUALITY: Readonly<Record<LexicalMatchTier, number>> = {
  exactPath: 1,
  exactBasename: 0.98,
  exactStem: 0.96,
  orderedWords: 0.9,
  acronym: 0.84,
  boundaryPrefix: 0.76,
  substring: 0.55,
  fuzzy: 0.3,
};

export type LexicalMatchTier = keyof typeof MATCH_TIER_ORDER;

export interface LexicalConfidenceMatch {
  /**
   * The lexical score before frecency, Git, contributor, or other context.
   * Larger scores are better.
   */
  readonly score: number;
  /**
   * Optional structural quality of the complete query match. Supplying this
   * lets a clear exact match receive more protection than a clear fuzzy match.
   */
  readonly matchTier?: LexicalMatchTier;
}

type LexicalConfidenceInput = number | LexicalConfidenceMatch;

interface LexicalConfidenceOptions {
  /**
   * Number of best lexical candidates used to measure concentration. Results
   * outside this bounded cohort cannot make a clear winner look ambiguous.
   */
  readonly cohortSize?: number;
  /**
   * Total number of lexical matches when `matches` is itself a top-K sample.
   * This is diagnostic only: weak-tail size deliberately does not affect the
   * confidence calculation.
   */
  readonly matchedCandidateCount?: number;
  /**
   * Number of corpus files sharing the query's most discriminating filename
   * or path term. A large value is evidence that the term is generic.
   */
  readonly documentFrequency?: number;
  /** Total searchable files, used to normalize `documentFrequency`. */
  readonly corpusSize?: number;
  /**
   * Explicit score scale for near-tie detection. By default the scale is 4%
   * of the best score, with a minimum of one score point.
   */
  readonly scoreTemperature?: number;
  /**
   * Absolute context cap as a multiple of score temperature at full
   * ambiguity. Defaults to three temperatures.
   */
  readonly contextualCapTemperatures?: number;
}

export interface LexicalConfidence {
  /** One means the lexical winner is clear; zero means it is fully ambiguous. */
  readonly confidence: number;
  /** One means context may freely rerank the near-top lexical cohort. */
  readonly ambiguity: number;
  /** Multiplier suitable for contextual or Git prior scores. */
  readonly contextualPriorScale: number;
  /** Absolute post-scaling cap suitable for contextual or Git prior scores. */
  readonly contextualScoreCap: number;
  readonly topScore: number | null;
  readonly runnerUpScore: number | null;
  readonly scoreMargin: number | null;
  readonly scoreMarginInTemperatures: number | null;
  readonly scoreTemperature: number;
  readonly topProbability: number;
  readonly normalizedEntropy: number;
  readonly documentFrequencySignal: number;
  readonly matchTierSeparation: number;
  readonly cohortSize: number;
  readonly matchedCandidateCount: number;
}

/**
 * Estimate whether contextual evidence should be allowed to rerank lexical
 * matches.
 *
 * Only a bounded near-top cohort is retained, making this O(n log k) time and
 * O(k) memory for a small fixed k. The total match count is intentionally not
 * an ambiguity signal: 100,000 remote fuzzy matches do not weaken a decisive
 * exact result.
 */
export function analyzeLexicalConfidence(
  matches: readonly LexicalConfidenceInput[],
  options: LexicalConfidenceOptions = {},
): LexicalConfidence {
  const cohortLimit = normalizeCohortSize(options.cohortSize);
  const { cohort, observedMatchCount } = collectTopCohort(matches, cohortLimit);
  const matchedCandidateCount = Math.max(
    observedMatchCount,
    normalizeCount(options.matchedCandidateCount),
  );

  if (cohort.length === 0) {
    return {
      confidence: 0,
      ambiguity: 0,
      contextualPriorScale: 0,
      contextualScoreCap: 0,
      topScore: null,
      runnerUpScore: null,
      scoreMargin: null,
      scoreMarginInTemperatures: null,
      scoreTemperature: 0,
      topProbability: 0,
      normalizedEntropy: 0,
      documentFrequencySignal: 0,
      matchTierSeparation: 0,
      cohortSize: 0,
      matchedCandidateCount,
    };
  }

  const topMatch = cohort[0];
  const runnerUp = cohort[1];
  const scoreTemperature = normalizeScoreTemperature(options.scoreTemperature, topMatch.score);
  const scoreMargin = runnerUp ? Math.max(0, topMatch.score - runnerUp.score) : null;
  const scoreMarginInTemperatures = scoreMargin === null ? null : scoreMargin / scoreTemperature;
  const distribution = analyzeScoreDistribution(cohort, scoreTemperature);
  const matchTierSeparation = computeMatchTierSeparation(topMatch, runnerUp);
  const tierAdjustedDistributionAmbiguity =
    distribution.ambiguity * (1 - TIER_SEPARATION_AMBIGUITY_REDUCTION * matchTierSeparation);
  const matchQualityAmbiguity = topMatch.matchTier
    ? (1 - MATCH_TIER_QUALITY[topMatch.matchTier]) * MATCH_QUALITY_AMBIGUITY_WEIGHT
    : 0;
  const documentFrequencySignal = computeDocumentFrequencySignal(
    options.documentFrequency,
    options.corpusSize,
  );
  const documentFrequencyAmbiguity = documentFrequencySignal * DOCUMENT_FREQUENCY_AMBIGUITY_WEIGHT;
  const ambiguity = clamp(
    Math.max(tierAdjustedDistributionAmbiguity, matchQualityAmbiguity, documentFrequencyAmbiguity),
    0,
    1,
  );
  const contextualCapTemperatures = normalizePositiveNumber(
    options.contextualCapTemperatures,
    DEFAULT_CONTEXTUAL_CAP_TEMPERATURES,
  );

  return {
    confidence: 1 - ambiguity,
    ambiguity,
    contextualPriorScale: ambiguity,
    contextualScoreCap: scoreTemperature * contextualCapTemperatures * ambiguity,
    topScore: topMatch.score,
    runnerUpScore: runnerUp?.score ?? null,
    scoreMargin,
    scoreMarginInTemperatures,
    scoreTemperature,
    topProbability: distribution.topProbability,
    normalizedEntropy: distribution.normalizedEntropy,
    documentFrequencySignal,
    matchTierSeparation,
    cohortSize: cohort.length,
    matchedCandidateCount,
  };
}

/**
 * Apply both gates emitted by {@link analyzeLexicalConfidence}. Context is
 * scaled down when lexical evidence is decisive and then absolutely capped so
 * an outlier prior cannot leap across a protected lexical gap.
 */
export function gateContextualScore(
  score: number,
  confidence: Pick<LexicalConfidence, "contextualPriorScale" | "contextualScoreCap">,
): number {
  if (!Number.isFinite(score)) {
    return 0;
  }

  const scale = clampFinite(confidence.contextualPriorScale, 0, 1, 0);
  const cap = Math.max(0, finiteOr(confidence.contextualScoreCap, 0));

  return clamp(score * scale, -cap, cap);
}

interface ScoreDistribution {
  readonly ambiguity: number;
  readonly normalizedEntropy: number;
  readonly topProbability: number;
}

function analyzeScoreDistribution(
  cohort: readonly LexicalConfidenceMatch[],
  scoreTemperature: number,
): ScoreDistribution {
  if (cohort.length <= 1) {
    return {
      ambiguity: 0,
      normalizedEntropy: 0,
      topProbability: 1,
    };
  }

  const topScore = cohort[0].score;
  const weights = cohort.map(({ score }) => Math.exp((score - topScore) / scoreTemperature));
  const weightTotal = weights.reduce((total, weight) => total + weight, 0);
  let entropy = 0;

  for (const weight of weights) {
    const probability = weight / weightTotal;

    if (probability > 0) {
      entropy -= probability * Math.log(probability);
    }
  }

  const normalizedEntropy = clamp(entropy / Math.log(cohort.length), 0, 1);
  const scoreMargin = Math.max(0, topScore - cohort[1].score);
  const gapAmbiguity = Math.exp(-scoreMargin / scoreTemperature);
  const ambiguity = clamp(gapAmbiguity * 0.65 + normalizedEntropy * 0.35, 0, 1);

  return {
    ambiguity,
    normalizedEntropy,
    topProbability: 1 / weightTotal,
  };
}

function collectTopCohort(
  matches: readonly LexicalConfidenceInput[],
  limit: number,
): {
  readonly cohort: readonly LexicalConfidenceMatch[];
  readonly observedMatchCount: number;
} {
  const cohort: LexicalConfidenceMatch[] = [];
  let observedMatchCount = 0;

  for (const input of matches) {
    const match =
      typeof input === "number"
        ? {
            score: input,
          }
        : input;

    if (!Number.isFinite(match.score)) {
      continue;
    }

    observedMatchCount += 1;
    const insertionIndex = findScoreInsertionIndex(cohort, match.score);

    if (insertionIndex >= limit) {
      continue;
    }

    cohort.splice(insertionIndex, 0, match);

    if (cohort.length > limit) {
      cohort.pop();
    }
  }

  return { cohort, observedMatchCount };
}

function findScoreInsertionIndex(cohort: readonly LexicalConfidenceMatch[], score: number): number {
  let lower = 0;
  let upper = cohort.length;

  while (lower < upper) {
    const middle = lower + Math.floor((upper - lower) / 2);

    if (score > cohort[middle].score) {
      upper = middle;
    } else {
      lower = middle + 1;
    }
  }

  return lower;
}

function computeMatchTierSeparation(
  topMatch: LexicalConfidenceMatch,
  runnerUp: LexicalConfidenceMatch | undefined,
): number {
  if (!topMatch.matchTier || !runnerUp?.matchTier) {
    return 0;
  }

  const tierGap = MATCH_TIER_ORDER[runnerUp.matchTier] - MATCH_TIER_ORDER[topMatch.matchTier];

  return clamp(tierGap / 3, 0, 1);
}

function computeDocumentFrequencySignal(
  documentFrequencyValue: number | undefined,
  corpusSizeValue: number | undefined,
): number {
  const documentFrequency = normalizeCount(documentFrequencyValue);

  if (documentFrequency <= 1) {
    return 0;
  }

  const corpusSize = Math.max(documentFrequency, normalizeCount(corpusSizeValue), 2);

  return clamp(Math.log(documentFrequency) / Math.log(corpusSize), 0, 1);
}

function normalizeCohortSize(value: number | undefined): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_COHORT_SIZE;
  }

  return clamp(Math.floor(value ?? DEFAULT_COHORT_SIZE), 1, MAXIMUM_COHORT_SIZE);
}

function normalizeCount(value: number | undefined): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value ?? 0)) : 0;
}

function normalizeScoreTemperature(value: number | undefined, topScore: number): number {
  return normalizePositiveNumber(
    value,
    Math.max(1, Math.abs(topScore) * DEFAULT_SCORE_TEMPERATURE_RATIO),
  );
}

function normalizePositiveNumber(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value ?? 0) > 0 ? (value as number) : fallback;
}

function clampFinite(value: number, minimum: number, maximum: number, fallback: number): number {
  return clamp(finiteOr(value, fallback), minimum, maximum);
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
