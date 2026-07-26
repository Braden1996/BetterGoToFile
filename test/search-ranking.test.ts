import { describe, expect, test } from "bun:test";
import { DEFAULT_BETTER_GO_TO_FILE_CONFIG } from "../src/config/schema";
import { createLocalSearchFile } from "../src/core/search-file";
import { isSpecificQuery, shouldIncludeGitignoredFile } from "../src/search/gitignored-visibility";
import {
  collectRankedSearchCandidates,
  rankSearchCandidates,
  scoreSearchCandidates,
  type SearchCandidate,
} from "../src/search/search-ranking";

function createCandidate(
  relativePath: string,
  packageRoot?: string,
  overrides: Partial<SearchCandidate> = {},
): SearchCandidate {
  const segments = relativePath.split("/");
  const basename = segments[segments.length - 1];
  const directory = segments.slice(0, -1).join("/");

  return {
    basename,
    relativePath,
    directory,
    packageRoot,
    identityPath: overrides.identityPath,
    packageRootIdentity: overrides.packageRootIdentity,
    workspaceFolderPath: overrides.workspaceFolderPath,
    searchBasename: basename.toLowerCase(),
    searchPath: relativePath.toLowerCase(),
    ...overrides,
  };
}

describe("rankSearchCandidates", () => {
  test("prefers basename matches over path-only matches", () => {
    const candidates = [
      createCandidate("src/features/goToFile/historyIndex.ts"),
      createCandidate("src/indexing/history.ts"),
    ];

    const ranked = rankSearchCandidates(candidates, "history");

    expect(ranked[0]?.relativePath).toBe("src/indexing/history.ts");
  });

  test("treats the filename stem as explicit intent", () => {
    const candidates = [
      createCandidate("src/content-config.ts"),
      createCandidate("src/config.ts"),
      createCandidate("src/configuration.ts"),
    ];
    const ranked = scoreSearchCandidates(candidates, "config");

    expect(ranked[0]?.candidate.relativePath).toBe("src/config.ts");
    expect(ranked[0]?.breakdown.lexical.tokenMatches[0]?.kind).toBe("basenameStemExact");
  });

  test("keeps conventional module counterparts close enough for explicit selection memory", () => {
    const candidates = [
      createCandidate("src/queryCompiler.ts"),
      createCandidate("test/queryCompiler.test.ts"),
    ];
    const ranked = scoreSearchCandidates(candidates, "queryCompiler", {
      getQuerySelectionScore: (identityPath) =>
        identityPath === "test/queryCompiler.test.ts" ? 1 : 0,
    });

    expect(ranked[0]?.candidate.relativePath).toBe("test/queryCompiler.test.ts");
    expect(ranked[0]?.breakdown.lexical.tokenMatches[0]?.kind).toBe("basenameModuleStemExact");
  });

  test("recognizes consecutive camel-case initials as an acronym", () => {
    const candidates = [
      createCandidate("src/acqclient.ts"),
      createCandidate("src/partCatalogQueryCompiler.ts"),
    ];
    const ranked = scoreSearchCandidates(candidates, "qc");

    expect(ranked[0]?.candidate.relativePath).toBe("src/partCatalogQueryCompiler.ts");
    expect(ranked[0]?.breakdown.lexical.tokenMatches[0]?.kind).toBe("basenameAcronym");
  });

  test("normalizes pasted backslash paths", () => {
    const candidates = [createCandidate("src/config.ts"), createCandidate("src/search/config.ts")];

    const ranked = rankSearchCandidates(candidates, String.raw`src\search\config`);

    expect(ranked[0]?.relativePath).toBe("src/search/config.ts");
  });

  test("builds the fast letter mask in the same lowercased domain as matching", () => {
    const candidate = createLocalSearchFile({
      absolutePath: "/workspace/Kernel.ts",
      relativePath: "Kernel.ts",
      workspaceFolderPath: "/workspace",
    });

    expect(candidate.searchPath).toBe("kernel.ts");
    expect(rankSearchCandidates([candidate], "kernel")).toEqual([candidate]);
  });

  test("recognizes uppercase-run initials and does not treat the extension as an acronym word", () => {
    const candidates = [
      createCandidate("src/hash.ts"),
      createCandidate("src/HTTPServer.ts"),
      createCandidate("src/foo.ts"),
    ];
    const uppercaseRun = scoreSearchCandidates(candidates, "hs");
    const extensionInitials = scoreSearchCandidates(candidates, "ft");

    expect(uppercaseRun[0]?.candidate.relativePath).toBe("src/HTTPServer.ts");
    expect(uppercaseRun[0]?.breakdown.lexical.tokenMatches[0]?.kind).toBe("basenameAcronym");
    expect(
      extensionInitials.find(({ candidate }) => candidate.relativePath === "src/foo.ts")?.breakdown
        .lexical.tokenMatches[0]?.kind,
    ).toBe("basenameFuzzy");
  });

  test("requires repeated query tokens to consume distinct occurrences", () => {
    const candidates = [
      createCandidate("src/riskAssessment.ts"),
      createCandidate("src/risk/riskAssessment.ts"),
    ];
    const collected = collectRankedSearchCandidates(candidates, "risk risk");

    expect(collected.matchedCandidates.map(({ relativePath }) => relativePath)).toEqual([
      "src/risk/riskAssessment.ts",
    ]);
  });

  test("uses frecency to break lexical ties", () => {
    const candidates = [
      createCandidate("src/app/config.ts"),
      createCandidate("src/core/config.ts"),
    ];

    const ranked = rankSearchCandidates(candidates, "config", {
      getFrecencyScore: (relativePath) => (relativePath === "src/app/config.ts" ? 8 : 0),
    });

    expect(ranked[0]?.relativePath).toBe("src/app/config.ts");
  });

  test("uses query-specific selection memory to break lexical ties", () => {
    const candidates = [
      createCandidate("src/app/config.ts"),
      createCandidate("src/core/config.ts"),
    ];

    const ranked = scoreSearchCandidates(candidates, "config", {
      getQuerySelectionScore: (identityPath) => (identityPath === "src/core/config.ts" ? 1 : 0),
    });

    expect(ranked[0]?.candidate.relativePath).toBe("src/core/config.ts");
    expect(
      ranked[0]?.breakdown.context.contributions.find(({ label }) => label === "query-selection"),
    ).toEqual({ label: "query-selection", score: 240 });
  });

  test("uses git priors to rerank ambiguous basename matches", () => {
    const candidates = [
      createCandidate("packages/ui/src/button.ts"),
      createCandidate("packages/app/src/button.ts"),
    ];

    const ranked = rankSearchCandidates(candidates, "button", {
      getGitPrior: (candidate) => (candidate.relativePath === "packages/app/src/button.ts" ? 8 : 0),
    });

    expect(ranked[0]?.relativePath).toBe("packages/app/src/button.ts");
  });

  test("prefers package and basename intent over a single overloaded basename", () => {
    const candidates = [
      createCandidate(
        "packages/libraries/native/mobile-picasso/src/components/Button/button-container.component.tsx",
        "packages/libraries/native/mobile-picasso",
      ),
      createCandidate(
        "packages/design-system/src/components/mobile-button.component.tsx",
        "packages/design-system",
      ),
    ];

    const ranked = rankSearchCandidates(candidates, "mobile button");

    expect(ranked[0]?.relativePath).toBe(
      "packages/libraries/native/mobile-picasso/src/components/Button/button-container.component.tsx",
    );
  });

  test("does not let git priors bulldoze explicit path intent", () => {
    const candidates = [
      createCandidate("packages/web/src/button-view.ts"),
      createCandidate("packages/view/src/web/button.ts"),
    ];

    const ranked = rankSearchCandidates(candidates, "web button view", {
      getGitPrior: (candidate) =>
        candidate.relativePath === "packages/view/src/web/button.ts" ? 80 : 0,
    });

    expect(ranked[0]?.relativePath).toBe("packages/web/src/button-view.ts");
  });

  test("ignores a weak fuzzy tail when gating an outlier git prior", () => {
    const candidates = [
      createCandidate("src/config.ts"),
      createCandidate("src/content-config.ts"),
      ...Array.from({ length: 200 }, (_, index) =>
        createCandidate(`archive/${index}/configuration-snapshot.ts`),
      ),
    ];
    const ranked = rankSearchCandidates(candidates, "config", {
      getGitPrior: (candidate) => (candidate.relativePath === "src/content-config.ts" ? 10_000 : 0),
    });

    expect(ranked[0]?.relativePath).toBe("src/config.ts");
  });

  test("boosts files near the active file", () => {
    const candidates = [
      createCandidate("src/search/cache.ts"),
      createCandidate("test/search/cache.ts"),
    ];

    const ranked = rankSearchCandidates(candidates, "cache", {
      activePath: "src/search/index.ts",
    });

    expect(ranked[0]?.relativePath).toBe("src/search/cache.ts");
  });

  test("uses frecency only when the query is empty", () => {
    const candidates = [
      createCandidate("src/recent/button.ts"),
      createCandidate("src/current/button.ts"),
    ];

    const ranked = scoreSearchCandidates(candidates, "", {
      activePath: "src/current/button.ts",
      openPaths: new Set(["src/current/button.ts"]),
      getFrecencyScore: (relativePath) => (relativePath === "src/recent/button.ts" ? 4 : 0),
      getGitPrior: () => 8,
      getGitTrackingState: () => "tracked",
    });

    expect(ranked[0]?.candidate.relativePath).toBe("src/recent/button.ts");
    expect(ranked[0]?.breakdown.context.contributions.map(({ label }) => label)).toEqual([
      "frecency",
    ]);
    expect(ranked[1]?.breakdown.context.contributions).toEqual([]);
    expect(ranked[0]?.breakdown.gitPrior.total).toBe(0);
  });

  test("leans more on frecency for one-character queries than three-character queries", () => {
    const candidates = [
      createCandidate("src/recent/button.ts"),
      createCandidate("src/current/button.ts"),
    ];
    const context = {
      activePath: "src/current/button.ts",
      openPaths: new Set(["src/current/button.ts"]),
      getFrecencyScore: (relativePath: string) => (relativePath === "src/recent/button.ts" ? 4 : 0),
      getGitPrior: (candidate: SearchCandidate) =>
        candidate.relativePath === "src/current/button.ts" ? 4 : 0,
      getGitTrackingState: () => "tracked" as const,
    };

    const oneCharacterRanked = rankSearchCandidates(candidates, "b", context);
    const threeCharacterRanked = rankSearchCandidates(candidates, "but", context);

    expect(oneCharacterRanked[0]?.relativePath).toBe("src/recent/button.ts");
    expect(threeCharacterRanked[0]?.relativePath).toBe("src/current/button.ts");
  });

  test("boosts files in the active package for ambiguous queries", () => {
    const candidates = [
      createCandidate(
        "packages/libraries/native/mobile-picasso/src/components/Button/index.tsx",
        "packages/libraries/native/mobile-picasso",
      ),
      createCandidate(
        "packages/libraries/web/web-picasso/src/components/Button/index.tsx",
        "packages/libraries/web/web-picasso",
      ),
    ];

    const ranked = rankSearchCandidates(candidates, "index", {
      activePackageRoot: "packages/libraries/native/mobile-picasso",
    });

    expect(ranked[0]?.relativePath).toBe(
      "packages/libraries/native/mobile-picasso/src/components/Button/index.tsx",
    );
  });

  test("scopes same-package and proximity boosts to the active workspace folder", () => {
    const repoAEntry = createCandidate("packages/app/src/index.ts", "packages/app", {
      identityPath: "/repo-a::packages/app/src/index.ts",
      packageRootIdentity: "/repo-a::packages/app",
      workspaceFolderPath: "/repo-a",
    });
    const repoBEntry = createCandidate("packages/app/src/index.ts", "packages/app", {
      identityPath: "/repo-b::packages/app/src/index.ts",
      packageRootIdentity: "/repo-b::packages/app",
      workspaceFolderPath: "/repo-b",
    });

    const ranked = scoreSearchCandidates([repoAEntry, repoBEntry], "index", {
      activePath: "packages/app/src/current.ts",
      activeIdentityPath: "/repo-a::packages/app/src/current.ts",
      activePackageRoot: "packages/app",
      activePackageRootIdentity: "/repo-a::packages/app",
      activeWorkspaceFolderPath: "/repo-a",
    });

    expect(ranked[0]?.candidate.identityPath).toBe(repoAEntry.identityPath);
    expect(ranked[0]?.breakdown.context.contributions.map(({ label }) => label)).toEqual([
      "same-pkg",
      "same-dir",
    ]);
    expect(ranked[1]?.candidate.identityPath).toBe(repoBEntry.identityPath);
    expect(ranked[1]?.breakdown.context.contributions).toEqual([]);
  });

  test("uses identity-scoped frecency for duplicate relative paths across roots", () => {
    const repoAEntry = createCandidate("src/index.ts", undefined, {
      identityPath: "/repo-a::src/index.ts",
      workspaceFolderPath: "/repo-a",
    });
    const repoBEntry = createCandidate("src/index.ts", undefined, {
      identityPath: "/repo-b::src/index.ts",
      workspaceFolderPath: "/repo-b",
    });

    const ranked = rankSearchCandidates([repoAEntry, repoBEntry], "index", {
      getFrecencyScore: (identityPath) => (identityPath === repoBEntry.identityPath ? 8 : 0),
    });

    expect(ranked[0]?.identityPath).toBe(repoBEntry.identityPath);
  });

  test("significantly down ranks untracked files", () => {
    const candidates = [
      createCandidate("src/tracked/config.ts"),
      createCandidate("scratch/config.ts"),
    ];

    const ranked = rankSearchCandidates(candidates, "config", {
      getGitTrackingState: (candidate) =>
        candidate.relativePath === "src/tracked/config.ts" ? "tracked" : "untracked",
    });

    expect(ranked[0]?.relativePath).toBe("src/tracked/config.ts");
  });

  test("down ranks ignored files even more aggressively", () => {
    const candidates = [createCandidate("src/tracked/config.ts"), createCandidate("tmp/config.ts")];

    const ranked = rankSearchCandidates(candidates, "config", {
      getGitTrackingState: (candidate) =>
        candidate.relativePath === "src/tracked/config.ts" ? "tracked" : "ignored",
    });

    expect(ranked[0]?.relativePath).toBe("src/tracked/config.ts");
  });

  test("exposes numeric scores for ranked candidates", () => {
    const candidates = [
      createCandidate("src/tracked/config.ts"),
      createCandidate("src/core/settings.ts"),
    ];

    const ranked = scoreSearchCandidates(candidates, "config");

    expect(ranked[0]?.candidate.relativePath).toBe("src/tracked/config.ts");
    expect(ranked[0]?.total).toBeGreaterThan(ranked[1]?.total ?? 0);
  });

  test("collects matched candidates without changing default ranking order", () => {
    const candidates = [
      createCandidate("src/tracked/config.ts"),
      createCandidate("src/core/config.ts"),
      createCandidate("src/core/settings.ts"),
    ];

    const collected = collectRankedSearchCandidates(candidates, "config", {
      getFrecencyScore: (relativePath) => (relativePath === "src/core/config.ts" ? 4 : 0),
    });
    const scored = scoreSearchCandidates(candidates, "config", {
      getFrecencyScore: (relativePath) => (relativePath === "src/core/config.ts" ? 4 : 0),
    });

    expect(collected.matchedCandidates.map((candidate) => candidate.relativePath)).toEqual([
      "src/tracked/config.ts",
      "src/core/config.ts",
    ]);
    expect(collected.rankedCandidates.map((candidate) => candidate.relativePath)).toEqual(
      scored.map(({ candidate }) => candidate.relativePath),
    );
  });

  test("keeps deterministic tie ordering when the result limit is bounded", () => {
    const candidates = [
      createCandidate("z/config.ts"),
      createCandidate("m/config.ts"),
      createCandidate("a/config.ts"),
    ];
    const firstDuplicate = { ...createCandidate("src/config.ts"), source: "first" };
    const secondDuplicate = { ...createCandidate("src/config.ts"), source: "second" };

    expect(
      rankSearchCandidates(candidates, "config", {}, 2).map((candidate) => candidate.relativePath),
    ).toEqual(["a/config.ts", "m/config.ts"]);
    expect(rankSearchCandidates([firstDuplicate, secondDuplicate], "config", {}, 1)[0]).toBe(
      firstDuplicate,
    );
    expect(
      scoreSearchCandidates([firstDuplicate, secondDuplicate], "config", {}, 1)[0]?.candidate,
    ).toBe(firstDuplicate);
  });

  test("bounded rankings equal the corresponding prefix of the full ordering", () => {
    const candidates = Array.from({ length: 41 }, (_, index) =>
      createCandidate(
        `packages/pkg-${index % 7}/src/area-${(index * 11) % 13}/config-${String(index).padStart(2, "0")}.ts`,
        `packages/pkg-${index % 7}`,
      ),
    );
    const permutedCandidates = Array.from(
      { length: candidates.length },
      (_, index) => candidates[(index * 17) % candidates.length],
    );
    const frecencyByPath = new Map(
      permutedCandidates.map((candidate, index) => [candidate.relativePath, (index * 7) % 19]),
    );
    const context = {
      activePath: "packages/pkg-3/src/area-7/current.ts",
      getFrecencyScore: (identityPath: string) => frecencyByPath.get(identityPath) ?? 0,
      getGitPrior: (candidate: SearchCandidate) => candidate.relativePath.length % 5,
      getGitTrackingState: (candidate: SearchCandidate) =>
        candidate.relativePath.length % 3 === 0 ? ("untracked" as const) : ("tracked" as const),
    };
    const limits = [0, 1, 2, 7, 20, candidates.length, candidates.length + 10];

    for (const query of ["", "config", "cfg"]) {
      const fullCollected = collectRankedSearchCandidates(
        permutedCandidates,
        query,
        context,
        candidates.length,
      );
      const fullScored = scoreSearchCandidates(
        permutedCandidates,
        query,
        context,
        candidates.length,
      );

      for (const limit of limits) {
        const collected = collectRankedSearchCandidates(permutedCandidates, query, context, limit);
        const scored = scoreSearchCandidates(permutedCandidates, query, context, limit);

        expect(collected.rankedCandidates).toEqual(fullCollected.rankedCandidates.slice(0, limit));
        expect(scored).toEqual(fullScored.slice(0, limit));
      }
    }
  });

  test("captures score breakdown data for debug display", () => {
    const candidates = [createCandidate("src/search/config.ts")];

    const ranked = scoreSearchCandidates(candidates, "config", {
      activePath: "src/search/index.ts",
      openPaths: new Set(["src/search/config.ts"]),
      getFrecencyScore: () => 8,
      getGitPrior: () => 6,
      getGitTrackingState: () => "tracked",
    });

    expect(ranked[0]?.breakdown.lexical.tokenMatches[0]).toEqual({
      token: "config",
      kind: "basenameStemExact",
      score: 5_911,
    });
    expect(ranked[0]?.breakdown.context.contributions).toEqual([
      { label: "frecency", score: 460 },
      { label: "tracked", score: 80 },
      { label: "open", score: 120 },
      { label: "same-dir", score: 90 },
    ]);
    expect(ranked[0]?.breakdown.gitPrior.rawPrior).toBe(6);
    expect(ranked[0]?.breakdown.gitPrior.ambiguity).toBe(0);
    expect(ranked[0]?.breakdown.gitPrior.total).toBe(0);
  });

  test("uses configured ranking weights", () => {
    const candidates = [
      createCandidate("src/features/history-index.ts"),
      createCandidate("src/history/index.ts"),
    ];

    const ranked = rankSearchCandidates(candidates, "history", {}, 200, {
      ...DEFAULT_BETTER_GO_TO_FILE_CONFIG.ranking,
      lexical: {
        ...DEFAULT_BETTER_GO_TO_FILE_CONFIG.ranking.lexical,
        pathBoundaryScore: 6000,
        basenamePrefixScore: 1000,
        basenameSubstringScore: 500,
      },
    });

    expect(ranked[0]?.relativePath).toBe("src/history/index.ts");
  });
});

describe("gitignored visibility", () => {
  test("auto hides ignored files for broad queries", () => {
    expect(shouldIncludeGitignoredFile("", "auto")).toBe(false);
    expect(shouldIncludeGitignoredFile("tmp", "auto")).toBe(false);
    expect(shouldIncludeGitignoredFile("test", "auto")).toBe(false);
    expect(shouldIncludeGitignoredFile("mobile button", "auto")).toBe(false);
    expect(shouldIncludeGitignoredFile("src/button.tsx", "auto")).toBe(false);
  });

  test("auto only shows ignored files for exact basename queries with an extension", () => {
    expect(isSpecificQuery("config")).toBe(false);
    expect(isSpecificQuery("button")).toBe(false);
    expect(isSpecificQuery("longfilename12")).toBe(false);
    expect(isSpecificQuery(".env.local")).toBe(true);
    expect(isSpecificQuery("Button.swift")).toBe(true);
    expect(isSpecificQuery("foo bar")).toBe(false);
    expect(shouldIncludeGitignoredFile("config", "auto")).toBe(false);
    expect(shouldIncludeGitignoredFile("button", "auto")).toBe(false);
    expect(shouldIncludeGitignoredFile(".env.local", "auto")).toBe(true);
    expect(shouldIncludeGitignoredFile("Button.swift", "auto")).toBe(true);
    expect(shouldIncludeGitignoredFile("button.component.tsx", "auto")).toBe(true);
  });

  test("show and hide modes are explicit", () => {
    expect(shouldIncludeGitignoredFile("", "show")).toBe(true);
    expect(shouldIncludeGitignoredFile("config", "hide")).toBe(false);
  });

  test("underscore and hyphen no longer trigger path separator reveal", () => {
    expect(isSpecificQuery("btn-view")).toBe(false);
    expect(isSpecificQuery("my_file")).toBe(false);
    expect(isSpecificQuery("src/btn")).toBe(false);
    expect(isSpecificQuery("conf.ts")).toBe(true);
  });

  test("auto only accepts the visibility mode", () => {
    expect(isSpecificQuery("abcd")).toBe(false);
    expect(shouldIncludeGitignoredFile("foo bar baz", "auto")).toBe(false);
  });
});
