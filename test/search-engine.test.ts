import { describe, expect, test } from "bun:test";
import { SearchEngine } from "../src/core/search-engine";
import type { SearchFile } from "../src/core/search-file";
import { DEFAULT_BETTER_GO_TO_FILE_CONFIG } from "../src/config/schema";

describe("editor-neutral search engine", () => {
  test("returns detached immutable results and reuses the shared ranking", () => {
    const alpha = file("src/alpha.ts");
    const nestedAlpha = file("src/features/alpha-helper.ts");
    const engine = new SearchEngine([nestedAlpha, alpha]);
    const result = engine.search({
      query: "alpha",
      revision: 7,
    });

    expect(result.revision).toBe(7);
    expect(result.rankedFiles.map((entry) => entry.relativePath)).toEqual([
      "src/alpha.ts",
      "src/features/alpha-helper.ts",
    ]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.rankedFiles)).toBe(true);
    expect(Object.isFrozen(result.matchedFiles)).toBe(true);
  });

  test("clears incremental candidates when the host atomically replaces its catalog", () => {
    const engine = new SearchEngine([file("src/alpha.ts")]);

    expect(engine.search({ query: "alpha", revision: 1 }).rankedFiles.length).toBe(1);

    engine.replaceFiles([file("src/beta.ts")]);

    expect(engine.search({ query: "beta", revision: 2 }).rankedFiles[0]?.relativePath).toBe(
      "src/beta.ts",
    );
  });

  test("applies Git visibility inside the shared engine", () => {
    const ignored = file(".env.local");
    const engine = new SearchEngine([ignored]);
    const context = {
      getGitTrackingState: () => "ignored" as const,
    };

    expect(
      engine.search({
        config: DEFAULT_BETTER_GO_TO_FILE_CONFIG,
        context,
        query: "env",
        revision: 1,
      }).rankedFiles.length,
    ).toBe(0);
    expect(
      engine.search({
        config: DEFAULT_BETTER_GO_TO_FILE_CONFIG,
        context,
        query: ".env.local",
        revision: 2,
      }).rankedFiles[0]?.relativePath,
    ).toBe(".env.local");
  });

  test("does not let mutable Git visibility poison an exact-query cache entry", () => {
    const candidate = file("src/generated-alpha.ts");
    const engine = new SearchEngine([candidate]);
    let trackingState: "ignored" | "tracked" = "ignored";
    const context = {
      getGitTrackingState: () => trackingState,
    };

    expect(
      engine.search({
        context,
        query: "generated-alpha",
        revision: 1,
      }).rankedFiles,
    ).toEqual([]);

    trackingState = "tracked";

    expect(
      engine.search({
        context,
        query: "generated-alpha",
        revision: 2,
      }).rankedFiles,
    ).toEqual([candidate]);
  });

  test("can capture score detail without changing the ranked order", () => {
    const files = [file("src/alpha.ts"), file("test/alpha.test.ts")];
    const engine = new SearchEngine(files);
    const plain = engine.search({ query: "alpha", revision: 1 });
    const scored = engine.search({ includeScores: true, query: "alpha", revision: 2 });

    expect(scored.rankedFiles).toEqual(plain.rankedFiles);
    expect(scored.scoredFiles?.map(({ file: entry }) => entry)).toEqual(plain.rankedFiles);
    expect(scored.scoredFiles?.every(({ total }) => Number.isFinite(total))).toBe(true);
  });
});

function file(relativePath: string): SearchFile {
  const basename = relativePath.split("/").at(-1) ?? relativePath;
  const directory = relativePath.includes("/")
    ? relativePath.slice(0, relativePath.lastIndexOf("/"))
    : "";

  return {
    basename,
    directory,
    identityPath: relativePath,
    relativePath,
    searchBasename: basename.toLowerCase(),
    searchPath: relativePath.toLowerCase(),
  };
}
