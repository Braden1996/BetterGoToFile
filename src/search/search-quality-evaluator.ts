import { performance } from "node:perf_hooks";
import { rankSearchCandidates, type SearchCandidate, type SearchContext } from "./search-ranking";

interface SearchQualityScenario<T extends SearchCandidate = SearchCandidate> {
  readonly context?: SearchContext<T>;
  readonly query: string;
  readonly targetIdentity: string;
}

interface SearchQualityPrefixResult {
  readonly durationMs: number;
  readonly prefix: string;
  readonly targetRank: number | null;
  readonly topIdentities: readonly string[];
}

interface SearchQualityScenarioResult {
  readonly firstTopOneKeystroke: number | null;
  readonly firstTopThreeKeystroke: number | null;
  readonly firstTopTenKeystroke: number | null;
  readonly finalTargetRank: number | null;
  readonly prefixResults: readonly SearchQualityPrefixResult[];
  readonly query: string;
  readonly targetIdentity: string;
}

interface SearchQualityMetrics {
  readonly adjacentPrefixVolatility: number;
  readonly meanKeystrokesToTopOne: number | null;
  readonly meanReciprocalRank: number;
  readonly prefixLatencyMedianMs: number;
  readonly prefixLatencyP95Ms: number;
  readonly scenarioCount: number;
  readonly successAtOne: number;
  readonly successAtThree: number;
  readonly successAtTen: number;
}

interface SearchQualityEvaluation {
  readonly metrics: SearchQualityMetrics;
  readonly scenarios: readonly SearchQualityScenarioResult[];
}

interface SearchQualityEvaluationOptions<T extends SearchCandidate = SearchCandidate> {
  readonly getIdentity?: (candidate: T) => string;
  readonly now?: () => number;
  readonly rankingLimit?: number;
  readonly rank?: (
    candidates: readonly T[],
    query: string,
    context: SearchContext<T>,
    limit: number,
  ) => readonly T[];
  readonly stabilityDepth?: number;
}

const DEFAULT_RANKING_LIMIT = 200;
const DEFAULT_STABILITY_DEPTH = 10;

/**
 * Evaluates ranking changes without publishing them to an editor.
 *
 * Callers can pass a shadow ranker to compare a proposed model against the
 * production ranker over the same chronological scenarios. The evaluator is
 * deliberately stateless: learning/replay order belongs to the caller.
 */
export function evaluateSearchQuality<T extends SearchCandidate>(
  candidates: readonly T[],
  scenarios: readonly SearchQualityScenario<T>[],
  options: SearchQualityEvaluationOptions<T> = {},
): SearchQualityEvaluation {
  const getIdentity = options.getIdentity ?? getCandidateIdentity;
  const now = options.now ?? performance.now.bind(performance);
  const rankingLimit = toPositiveInteger(options.rankingLimit, DEFAULT_RANKING_LIMIT);
  const stabilityDepth = toPositiveInteger(options.stabilityDepth, DEFAULT_STABILITY_DEPTH);
  const rank =
    options.rank ??
    ((rankCandidates, query, context, limit) =>
      rankSearchCandidates(rankCandidates, query, context, limit));
  const scenarioResults: SearchQualityScenarioResult[] = [];

  for (const scenario of scenarios) {
    const prefixes = buildTypedQueryPrefixes(scenario.query);
    const prefixResults: SearchQualityPrefixResult[] = [];

    for (const prefix of prefixes) {
      const startedAt = now();
      const ranked = rank(candidates, prefix, scenario.context ?? {}, rankingLimit);
      const durationMs = Math.max(0, now() - startedAt);
      const rankedIdentities = ranked.map(getIdentity);
      const targetIndex = rankedIdentities.indexOf(scenario.targetIdentity);

      prefixResults.push({
        durationMs,
        prefix,
        targetRank: targetIndex >= 0 ? targetIndex + 1 : null,
        topIdentities: rankedIdentities.slice(0, stabilityDepth),
      });
    }

    const finalTargetRank = prefixResults.at(-1)?.targetRank ?? null;

    scenarioResults.push({
      firstTopOneKeystroke: findFirstSuccessfulKeystroke(prefixResults, 1),
      firstTopThreeKeystroke: findFirstSuccessfulKeystroke(prefixResults, 3),
      firstTopTenKeystroke: findFirstSuccessfulKeystroke(prefixResults, 10),
      finalTargetRank,
      prefixResults,
      query: scenario.query,
      targetIdentity: scenario.targetIdentity,
    });
  }

  return {
    metrics: computeQualityMetrics(scenarioResults),
    scenarios: scenarioResults,
  };
}

export function buildTypedQueryPrefixes(query: string): readonly string[] {
  const prefixes: string[] = [];

  for (let end = 1; end <= query.length; end += 1) {
    const prefix = query.slice(0, end);

    if (prefix.trim().length > 0) {
      prefixes.push(prefix);
    }
  }

  return prefixes;
}

function computeQualityMetrics(
  scenarios: readonly SearchQualityScenarioResult[],
): SearchQualityMetrics {
  const finalRanks = scenarios.map(({ finalTargetRank }) => finalTargetRank);
  const latencySamples = scenarios.flatMap(({ prefixResults }) =>
    prefixResults.map(({ durationMs }) => durationMs),
  );
  const topOneKeystrokes = scenarios
    .map(({ firstTopOneKeystroke }) => firstTopOneKeystroke)
    .filter((value): value is number => value !== null);
  const volatilitySamples = scenarios.flatMap(({ prefixResults }) => {
    const samples: number[] = [];

    for (let index = 1; index < prefixResults.length; index += 1) {
      samples.push(
        1 -
          computeJaccardSimilarity(
            prefixResults[index - 1]?.topIdentities ?? [],
            prefixResults[index]?.topIdentities ?? [],
          ),
      );
    }

    return samples;
  });

  return {
    adjacentPrefixVolatility: average(volatilitySamples),
    meanKeystrokesToTopOne: topOneKeystrokes.length ? average(topOneKeystrokes) : null,
    meanReciprocalRank: scenarios.length
      ? finalRanks.reduce<number>((total, rank) => total + (rank === null ? 0 : 1 / rank), 0) /
        scenarios.length
      : 0,
    prefixLatencyMedianMs: percentile(latencySamples, 0.5),
    prefixLatencyP95Ms: percentile(latencySamples, 0.95),
    scenarioCount: scenarios.length,
    successAtOne: successRate(finalRanks, 1),
    successAtThree: successRate(finalRanks, 3),
    successAtTen: successRate(finalRanks, 10),
  };
}

function findFirstSuccessfulKeystroke(
  prefixResults: readonly SearchQualityPrefixResult[],
  maximumRank: number,
): number | null {
  const successfulIndex = prefixResults.findIndex(
    ({ targetRank }) => targetRank !== null && targetRank <= maximumRank,
  );

  return successfulIndex >= 0 ? successfulIndex + 1 : null;
}

function computeJaccardSimilarity(left: readonly string[], right: readonly string[]): number {
  if (!left.length && !right.length) {
    return 1;
  }

  const leftSet = new Set(left);
  const rightSet = new Set(right);
  let intersectionSize = 0;

  for (const identity of leftSet) {
    if (rightSet.has(identity)) {
      intersectionSize += 1;
    }
  }

  const unionSize = new Set([...leftSet, ...rightSet]).size;

  return unionSize === 0 ? 1 : intersectionSize / unionSize;
}

function successRate(ranks: readonly (number | null)[], maximumRank: number): number {
  if (!ranks.length) {
    return 0;
  }

  return ranks.filter((rank) => rank !== null && rank <= maximumRank).length / ranks.length;
}

function percentile(values: readonly number[], percentileValue: number): number {
  if (!values.length) {
    return 0;
  }

  const sortedValues = [...values].sort((left, right) => left - right);
  const boundedPercentile = Math.min(1, Math.max(0, percentileValue));
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(boundedPercentile * sortedValues.length) - 1),
  );

  return sortedValues[index] ?? 0;
}

function average(values: readonly number[]): number {
  if (!values.length) {
    return 0;
  }

  return values.reduce((total, value) => total + value, 0) / values.length;
}

function toPositiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function getCandidateIdentity(candidate: SearchCandidate): string {
  return candidate.identityPath ?? candidate.relativePath;
}
