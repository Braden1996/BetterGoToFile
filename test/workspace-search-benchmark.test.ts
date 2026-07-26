import { describe, expect, test } from "bun:test";
import { DEFAULT_BETTER_GO_TO_FILE_CONFIG } from "../src/config/schema";
import {
  buildWorkspaceBenchmarkQueries,
  percentile,
  runWorkspaceSearchBenchmark,
} from "../src/search/workspace-search-benchmark";
import type { FileEntry } from "../src/workspace";

describe("workspace search benchmark", () => {
  test("derives deterministic representative query shapes", () => {
    const entries = [
      entry("apps/api/src/queryClient.ts"),
      entry("apps/web/src/Button.tsx"),
      entry("packages/utils/src/quoteOptions.ts"),
      entry("README.md"),
    ];

    const first = buildWorkspaceBenchmarkQueries(entries, 8);
    const second = buildWorkspaceBenchmarkQueries(entries, 8);

    expect(first).toEqual(second);
    expect(first[0]).toBe("");
    expect(new Set(first).size).toBe(first.length);
    expect(first.length <= 8).toBe(true);
  });

  test("runs bounded hot-path samples without mutating entries", async () => {
    const entries = [
      entry("apps/api/src/queryClient.ts"),
      entry("apps/web/src/Button.tsx"),
      entry("packages/utils/src/quoteOptions.ts"),
    ];
    let contextBuildCount = 0;
    const result = await runWorkspaceSearchBenchmark(
      entries,
      ["", "query"],
      () => {
        contextBuildCount += 1;
        return {};
      },
      DEFAULT_BETTER_GO_TO_FILE_CONFIG,
      { iterations: 2, warmupIterations: 0, resultLimit: 2 },
    );

    expect(result.fileCount).toBe(3);
    expect(result.sampleCount).toBe(4);
    expect(result.queryResults.length).toBe(2);
    expect(result.queryResults[1]?.matchedCandidateCount).toBe(1);
    expect(result.coldPipelineMaxMs >= 0).toBe(true);
    expect(result.coreP95Ms >= 0).toBe(true);
    expect(contextBuildCount).toBe(10);
    expect(entries.map(({ relativePath }) => relativePath)).toEqual([
      "apps/api/src/queryClient.ts",
      "apps/web/src/Button.tsx",
      "packages/utils/src/quoteOptions.ts",
    ]);
  });

  test("honors cancellation before starting another sample", async () => {
    const abortController = new AbortController();

    abortController.abort();

    let cancellation: unknown;

    try {
      await runWorkspaceSearchBenchmark(
        [entry("src/query.ts")],
        ["query"],
        () => ({}),
        DEFAULT_BETTER_GO_TO_FILE_CONFIG,
        { signal: abortController.signal },
      );
    } catch (error) {
      cancellation = error;
    }

    expect(cancellation instanceof Error).toBe(true);
    expect(cancellation instanceof Error ? cancellation.name : "").toBe("AbortError");
  });

  test("uses nearest-rank percentiles", () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4], 0.95)).toBe(4);
    expect(percentile([], 0.95)).toBe(0);
  });
});

function entry(relativePath: string): FileEntry {
  const basename = relativePath.split("/").at(-1) ?? relativePath;
  const directory = relativePath.includes("/")
    ? relativePath.slice(0, relativePath.lastIndexOf("/"))
    : "";

  return {
    uri: {} as never,
    basename,
    relativePath,
    identityPath: relativePath,
    directory,
    searchBasename: basename.toLowerCase(),
    searchPath: relativePath.toLowerCase(),
  };
}
