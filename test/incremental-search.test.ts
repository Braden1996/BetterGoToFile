import { describe, expect, test } from "bun:test";
import {
  canReuseSearchMatches,
  IncrementalSearchMatchCache,
} from "../src/search/incremental-search";
import { collectRankedSearchCandidates, type SearchCandidate } from "../src/search/search-ranking";

describe("incremental search match cache", () => {
  test("reuses the narrowest cached prefix and preserves full-search results", () => {
    const candidates = [
      createCandidate("src/qcmp-parser.ts"),
      createCandidate("src/quick-command.ts"),
      createCandidate("src/query-cache.ts"),
      createCandidate("test/component.test.ts"),
    ];
    const cache = new IncrementalSearchMatchCache<SearchCandidate>();
    const firstSearch = collectRankedSearchCandidates(candidates, "q");

    cache.recordMatches("q", firstSearch.matchedCandidates);

    const incrementalPool = cache.selectCandidates("qcmp", candidates);
    const incremental = collectRankedSearchCandidates(incrementalPool, "qcmp");
    const full = collectRankedSearchCandidates(candidates, "qcmp");

    expect(incrementalPool).toBe(firstSearch.matchedCandidates);
    expect(incremental.rankedCandidates).toEqual(full.rankedCandidates);
    expect(incremental.matchedCandidates).toEqual(full.matchedCandidates);
  });

  test("only reuses matches for monotonic query extensions", () => {
    expect(canReuseSearchMatches("config", "config store")).toBe(true);
    expect(canReuseSearchMatches("config", "conf")).toBe(false);
    expect(canReuseSearchMatches("config", "store config")).toBe(false);
  });

  test("shares slash-normalized cache keys with ranking", () => {
    const candidates = [createCandidate("src/search/config.ts"), createCandidate("src/config.ts")];
    const cache = new IncrementalSearchMatchCache<SearchCandidate>();
    const slashSearch = collectRankedSearchCandidates(candidates, "src/search");

    cache.recordMatches("src/search", slashSearch.matchedCandidates);

    expect(cache.selectCandidates(String.raw`src\search\config`, candidates)).toBe(
      slashSearch.matchedCandidates,
    );
    expect(
      collectRankedSearchCandidates(candidates, String.raw`src\search\config`).rankedCandidates[0]
        ?.relativePath,
    ).toBe("src/search/config.ts");
  });
});

function createCandidate(relativePath: string): SearchCandidate {
  const segments = relativePath.split("/");
  const basename = segments.at(-1) ?? relativePath;
  const directory = segments.slice(0, -1).join("/");

  return {
    basename,
    relativePath,
    identityPath: relativePath,
    directory,
    searchBasename: basename.toLowerCase(),
    searchPath: relativePath.toLowerCase(),
  };
}
