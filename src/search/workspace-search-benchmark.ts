import { performance } from "node:perf_hooks";
import type { BetterGoToFileConfig } from "../config";
import type { FileEntry } from "../workspace";
import { searchFileItems } from "./file-search";
import { collectRankedSearchCandidates, type SearchContext } from "./search-ranking";

interface WorkspaceSearchBenchmarkQueryResult {
  readonly coldPipelineMs: number;
  readonly coreMaxMs: number;
  readonly coreMedianMs: number;
  readonly coreP95Ms: number;
  readonly matchedCandidateCount: number;
  readonly maxMs: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly query: string;
  readonly sampleCount: number;
}

interface WorkspaceSearchBenchmarkResult {
  readonly coldPipelineMaxMs: number;
  readonly coreMaxMs: number;
  readonly coreMedianMs: number;
  readonly coreP95Ms: number;
  readonly fileCount: number;
  readonly maxMs: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly queryResults: readonly WorkspaceSearchBenchmarkQueryResult[];
  readonly sampleCount: number;
}

interface WorkspaceSearchBenchmarkOptions {
  readonly iterations?: number;
  readonly resultLimit?: number;
  readonly signal?: AbortSignal;
  readonly warmupIterations?: number;
  readonly yieldBetweenQueries?: () => Promise<void>;
  readonly yieldBetweenSamples?: () => Promise<void>;
}

const DEFAULT_ITERATIONS = 20;
const DEFAULT_QUERY_LIMIT = 12;
const DEFAULT_RESULT_LIMIT = 200;
const DEFAULT_WARMUP_ITERATIONS = 1;

export async function runWorkspaceSearchBenchmark(
  entries: readonly FileEntry[],
  queries: readonly string[],
  buildContext: (query: string) => SearchContext<FileEntry>,
  config: Pick<BetterGoToFileConfig, "gitignored" | "picker" | "ranking">,
  options: WorkspaceSearchBenchmarkOptions = {},
): Promise<WorkspaceSearchBenchmarkResult> {
  const iterations = toPositiveInteger(options.iterations, DEFAULT_ITERATIONS);
  const resultLimit = toPositiveInteger(options.resultLimit, DEFAULT_RESULT_LIMIT);
  const warmupIterations = toNonNegativeInteger(
    options.warmupIterations,
    DEFAULT_WARMUP_ITERATIONS,
  );
  const queryResults: WorkspaceSearchBenchmarkQueryResult[] = [];
  const allCoreSamples: number[] = [];
  const allPipelineSamples: number[] = [];
  const coldPipelineSamples: number[] = [];

  for (const query of queries) {
    options.signal?.throwIfAborted();

    const coldStartedAt = performance.now();
    const coldResult = searchFileItems(
      entries,
      query,
      buildContext(query),
      undefined,
      undefined,
      config,
    );
    const coldPipelineMs = performance.now() - coldStartedAt;

    coldPipelineSamples.push(coldPipelineMs);

    for (let iteration = 0; iteration < warmupIterations; iteration += 1) {
      options.signal?.throwIfAborted();
      collectRankedSearchCandidates(
        entries,
        query,
        buildContext(query),
        resultLimit,
        config.ranking,
      );
    }

    const coreSamples: number[] = [];
    const pipelineSamples: number[] = [];
    let matchedCandidateCount = coldResult.matchedEntries.length;

    for (let iteration = 0; iteration < iterations; iteration += 1) {
      options.signal?.throwIfAborted();

      const coreStartedAt = performance.now();

      collectRankedSearchCandidates(
        entries,
        query,
        buildContext(query),
        resultLimit,
        config.ranking,
      );

      const coreDurationMs = performance.now() - coreStartedAt;
      const pipelineStartedAt = performance.now();
      const pipelineResult = searchFileItems(
        entries,
        query,
        buildContext(query),
        undefined,
        undefined,
        config,
      );
      const pipelineDurationMs = performance.now() - pipelineStartedAt;

      matchedCandidateCount = pipelineResult.matchedEntries.length;
      coreSamples.push(coreDurationMs);
      pipelineSamples.push(pipelineDurationMs);
      allCoreSamples.push(coreDurationMs);
      allPipelineSamples.push(pipelineDurationMs);
      await options.yieldBetweenSamples?.();
      options.signal?.throwIfAborted();
    }

    queryResults.push({
      coldPipelineMs,
      coreMaxMs: Math.max(...coreSamples),
      coreMedianMs: percentile(coreSamples, 0.5),
      coreP95Ms: percentile(coreSamples, 0.95),
      matchedCandidateCount,
      maxMs: Math.max(...pipelineSamples),
      medianMs: percentile(pipelineSamples, 0.5),
      p95Ms: percentile(pipelineSamples, 0.95),
      query,
      sampleCount: pipelineSamples.length,
    });

    await options.yieldBetweenQueries?.();
  }

  return {
    coldPipelineMaxMs: coldPipelineSamples.length ? Math.max(...coldPipelineSamples) : 0,
    coreMaxMs: allCoreSamples.length ? Math.max(...allCoreSamples) : 0,
    coreMedianMs: percentile(allCoreSamples, 0.5),
    coreP95Ms: percentile(allCoreSamples, 0.95),
    fileCount: entries.length,
    maxMs: allPipelineSamples.length ? Math.max(...allPipelineSamples) : 0,
    medianMs: percentile(allPipelineSamples, 0.5),
    p95Ms: percentile(allPipelineSamples, 0.95),
    queryResults,
    sampleCount: allPipelineSamples.length,
  };
}

export function buildWorkspaceBenchmarkQueries(
  entries: readonly FileEntry[],
  limit = DEFAULT_QUERY_LIMIT,
): readonly string[] {
  const queryLimit = toPositiveInteger(limit, DEFAULT_QUERY_LIMIT);
  const queries = new Set<string>([""]);

  if (!entries.length) {
    return [...queries];
  }

  const sampleCount = Math.min(entries.length, Math.max(4, Math.ceil(queryLimit / 2)));

  for (let index = 0; index < sampleCount && queries.size < queryLimit; index += 1) {
    const entryIndex =
      sampleCount === 1 ? 0 : Math.round((index * (entries.length - 1)) / (sampleCount - 1));
    const entry = entries[entryIndex];

    if (!entry) {
      continue;
    }

    const stem = stripExtension(entry.basename).toLowerCase();

    if (stem.length >= 2) {
      queries.add(stem.slice(0, Math.min(3, stem.length)));
    }

    if (stem.length >= 4 && queries.size < queryLimit) {
      queries.add(stem);
    }

    const pathToken = entry.directory
      .split("/")
      .reverse()
      .find((token) => token.length >= 3);

    if (pathToken && queries.size < queryLimit) {
      queries.add(`${pathToken.toLowerCase()} ${stem.slice(0, Math.min(4, stem.length))}`);
    }
  }

  return [...queries].slice(0, queryLimit);
}

export function percentile(values: readonly number[], percentileValue: number): number {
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

function stripExtension(basename: string): string {
  const firstDotIndex = basename.indexOf(".");

  return firstDotIndex > 0 ? basename.slice(0, firstDotIndex) : basename;
}

function toPositiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function toNonNegativeInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : fallback;
}
