import { IncrementalSearchMatchCache } from "../src/search/incremental-search";
import {
  createBasenameAcronym,
  createLetterPresenceMask,
  stripFinalExtension,
  stripModuleRoleSuffix,
} from "../src/search/lexical-path-features";
import { collectRankedSearchCandidates, type SearchCandidate } from "../src/search/search-ranking";

interface BenchmarkBudget {
  readonly fileCount: number;
  readonly fullPoolBroadMs: number;
  readonly fullPoolSelectiveMs: number;
  readonly fullPoolTwoTokenReversedMs: number;
  readonly fullPoolTwoTokenMs: number;
  readonly fullPoolZeroHitMs: number;
  readonly incrementalFinalMs: number;
}

interface BenchmarkResult {
  readonly fileCount: number;
  readonly fullPoolBroadMs: number;
  readonly fullPoolSelectiveMs: number;
  readonly fullPoolTwoTokenReversedMs: number;
  readonly fullPoolTwoTokenMs: number;
  readonly fullPoolZeroHitMs: number;
  readonly incrementalFinalMs: number;
}

const BUDGETS: readonly BenchmarkBudget[] = [
  {
    fileCount: 4_000,
    fullPoolBroadMs: 20,
    fullPoolSelectiveMs: 16,
    fullPoolTwoTokenReversedMs: 24,
    fullPoolTwoTokenMs: 24,
    fullPoolZeroHitMs: 16,
    incrementalFinalMs: 12,
  },
  {
    fileCount: 50_000,
    fullPoolBroadMs: 100,
    fullPoolSelectiveMs: 80,
    fullPoolTwoTokenReversedMs: 120,
    fullPoolTwoTokenMs: 120,
    fullPoolZeroHitMs: 80,
    incrementalFinalMs: 50,
  },
  {
    fileCount: 100_000,
    fullPoolBroadMs: 200,
    fullPoolSelectiveMs: 160,
    fullPoolTwoTokenReversedMs: 220,
    fullPoolTwoTokenMs: 220,
    fullPoolZeroHitMs: 160,
    incrementalFinalMs: 80,
  },
];
const ITERATIONS = 7;

const results = BUDGETS.map(({ fileCount }) =>
  benchmarkCandidateCount(createCandidates(fileCount)),
);

console.table(results);

if (process.argv.includes("--assert")) {
  assertBudgets(results, BUDGETS);
}

function benchmarkCandidateCount(entries: readonly SearchCandidate[]): BenchmarkResult {
  // Prime JIT and long-lived scorer caches before collecting the bounded sample.
  collectRankedSearchCandidates(entries, "component", {}, 200);

  const fullPoolBroadMs = median(
    Array.from({ length: ITERATIONS }, () => measure(() => rank(entries, "c"))),
  );
  const fullPoolSelectiveMs = median(
    Array.from({ length: ITERATIONS }, () => measure(() => rank(entries, "component"))),
  );
  const fullPoolTwoTokenMs = median(
    Array.from({ length: ITERATIONS }, () => measure(() => rank(entries, "component feature"))),
  );
  const fullPoolTwoTokenReversedMs = median(
    Array.from({ length: ITERATIONS }, () => measure(() => rank(entries, "feature component"))),
  );
  const fullPoolZeroHitMs = median(
    Array.from({ length: ITERATIONS }, () => measure(() => rank(entries, "zzzz-not-present"))),
  );
  const incrementalFinalMs = median(
    Array.from({ length: ITERATIONS }, () => measureIncremental(entries)),
  );

  return {
    fileCount: entries.length,
    fullPoolBroadMs: round(fullPoolBroadMs),
    fullPoolSelectiveMs: round(fullPoolSelectiveMs),
    fullPoolTwoTokenReversedMs: round(fullPoolTwoTokenReversedMs),
    fullPoolTwoTokenMs: round(fullPoolTwoTokenMs),
    fullPoolZeroHitMs: round(fullPoolZeroHitMs),
    incrementalFinalMs: round(incrementalFinalMs),
  };
}

function rank(entries: readonly SearchCandidate[], query: string): void {
  collectRankedSearchCandidates(entries, query, {}, 200);
}

function measureIncremental(entries: readonly SearchCandidate[]): number {
  const cache = new IncrementalSearchMatchCache<SearchCandidate>();
  const first = collectRankedSearchCandidates(entries, "c", {}, 200);

  cache.recordMatches("c", first.matchedCandidates);

  const secondPool = cache.selectCandidates("co", entries);
  const second = collectRankedSearchCandidates(secondPool, "co", {}, 200);

  cache.recordMatches("co", second.matchedCandidates);

  const finalPool = cache.selectCandidates("component", entries);
  const startedAt = performance.now();

  collectRankedSearchCandidates(finalPool, "component", {}, 200);

  return performance.now() - startedAt;
}

function createCandidates(count: number): SearchCandidate[] {
  return Array.from({ length: count }, (_, index) => {
    const packageIndex = index % 250;
    const featureIndex = index % 2_000;
    const basename =
      index % 41 === 0
        ? `component-button-${index}.tsx`
        : index % 67 === 0
          ? `feature-component-${index}.ts`
          : `module-${index}.ts`;
    const directory = `packages/package-${packageIndex}/src/feature-${featureIndex}`;
    const relativePath = `${directory}/${basename}`;

    const searchBasename = basename.toLowerCase();
    const searchPath = relativePath.toLowerCase();
    const searchFilenameStem = stripFinalExtension(searchBasename);

    return {
      basename,
      relativePath,
      identityPath: relativePath,
      directory,
      packageRoot: `packages/package-${packageIndex}`,
      packageRootIdentity: `packages/package-${packageIndex}`,
      workspaceFolderPath: "/benchmark",
      searchBasename,
      searchBasenameAcronym: createBasenameAcronym(basename),
      searchFilenameStem,
      searchModuleStem: stripModuleRoleSuffix(searchFilenameStem),
      searchLetterMask: createLetterPresenceMask(searchPath),
      searchPath,
    };
  });
}

function measure(action: () => void): number {
  const startedAt = performance.now();

  action();

  return performance.now() - startedAt;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.floor(sorted.length / 2);

  return sorted[index] ?? 0;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function assertBudgets(
  resultsToCheck: readonly BenchmarkResult[],
  budgets: readonly BenchmarkBudget[],
): void {
  const failures: string[] = [];

  for (const result of resultsToCheck) {
    const budget = budgets.find(({ fileCount }) => fileCount === result.fileCount);

    if (!budget) {
      continue;
    }

    checkBudget(
      failures,
      result.fileCount,
      "full-pool broad query",
      result.fullPoolBroadMs,
      budget.fullPoolBroadMs,
    );
    checkBudget(
      failures,
      result.fileCount,
      "full-pool selective query",
      result.fullPoolSelectiveMs,
      budget.fullPoolSelectiveMs,
    );
    checkBudget(
      failures,
      result.fileCount,
      "full-pool two-token query",
      result.fullPoolTwoTokenMs,
      budget.fullPoolTwoTokenMs,
    );
    checkBudget(
      failures,
      result.fileCount,
      "full-pool reversed two-token query",
      result.fullPoolTwoTokenReversedMs,
      budget.fullPoolTwoTokenReversedMs,
    );
    checkBudget(
      failures,
      result.fileCount,
      "full-pool zero-hit query",
      result.fullPoolZeroHitMs,
      budget.fullPoolZeroHitMs,
    );
    checkBudget(
      failures,
      result.fileCount,
      "incremental final query",
      result.incrementalFinalMs,
      budget.incrementalFinalMs,
    );
  }

  if (failures.length) {
    throw new Error(`Search performance budget exceeded:\n${failures.join("\n")}`);
  }
}

function checkBudget(
  failures: string[],
  fileCount: number,
  label: string,
  actualMs: number,
  budgetMs: number,
): void {
  if (actualMs > budgetMs) {
    failures.push(
      `- ${fileCount.toLocaleString("en-US")} files, ${label}: ${actualMs} ms > ${budgetMs} ms`,
    );
  }
}
