import { describe, expect, test } from "bun:test";
import {
  buildTypedQueryPrefixes,
  evaluateSearchQuality,
} from "../src/search/search-quality-evaluator";
import type { SearchCandidate } from "../src/search/search-ranking";

function createCandidate(relativePath: string): SearchCandidate {
  const segments = relativePath.split("/");
  const basename = segments.at(-1) ?? relativePath;

  return {
    basename,
    directory: segments.slice(0, -1).join("/"),
    relativePath,
    searchBasename: basename.toLowerCase(),
    searchPath: relativePath.toLowerCase(),
  };
}

describe("search quality evaluator", () => {
  test("builds every user-visible non-empty input revision", () => {
    expect(buildTypedQueryPrefixes("go file")).toEqual([
      "g",
      "go",
      "go ",
      "go f",
      "go fi",
      "go fil",
      "go file",
    ]);
    expect(buildTypedQueryPrefixes("  x")).toEqual(["  x"]);
  });

  test("reports ranking quality over every prefix without mutating candidates", () => {
    const candidates = [
      createCandidate("src/configuration.ts"),
      createCandidate("src/config.ts"),
      createCandidate("test/config.test.ts"),
    ];
    const originalOrder = candidates.slice();
    let clock = 0;
    const evaluation = evaluateSearchQuality(
      candidates,
      [
        {
          query: "config",
          targetIdentity: "src/config.ts",
        },
      ],
      {
        now: () => {
          clock += 0.25;
          return clock;
        },
      },
    );

    expect(candidates).toEqual(originalOrder);
    expect(evaluation.scenarios[0]?.prefixResults.length).toBe(6);
    expect(evaluation.scenarios[0]?.finalTargetRank).toBe(1);
    expect(evaluation.scenarios[0]?.firstTopOneKeystroke === null).toBe(false);
    expect(evaluation.metrics.meanReciprocalRank).toBe(1);
    expect(evaluation.metrics.prefixLatencyMedianMs).toBe(0.25);
    expect(evaluation.metrics.prefixLatencyP95Ms).toBe(0.25);
    expect(evaluation.metrics.scenarioCount).toBe(1);
    expect(evaluation.metrics.successAtOne).toBe(1);
    expect(evaluation.metrics.successAtThree).toBe(1);
    expect(evaluation.metrics.successAtTen).toBe(1);
  });

  test("accepts a shadow ranker and measures adjacent-prefix volatility", () => {
    const candidates = [createCandidate("a.ts"), createCandidate("b.ts"), createCandidate("c.ts")];
    const evaluation = evaluateSearchQuality(
      candidates,
      [
        {
          query: "abc",
          targetIdentity: "c.ts",
        },
      ],
      {
        rank: (entries, query) => (query.length % 2 === 0 ? entries : [...entries].reverse()),
        rankingLimit: 3,
        stabilityDepth: 2,
      },
    );

    expect(evaluation.scenarios[0]?.finalTargetRank).toBe(1);
    expect(evaluation.metrics.meanReciprocalRank).toBe(1);
    expect(evaluation.metrics.adjacentPrefixVolatility).toBeCloseTo(2 / 3);
  });

  test("treats a missing target as an unsuccessful scenario", () => {
    const evaluation = evaluateSearchQuality(
      [createCandidate("src/config.ts")],
      [
        {
          query: "missing",
          targetIdentity: "src/missing.ts",
        },
      ],
    );

    expect(evaluation.scenarios[0]?.finalTargetRank).toBe(null);
    expect(evaluation.metrics.meanKeystrokesToTopOne).toBe(null);
    expect(evaluation.metrics.meanReciprocalRank).toBe(0);
    expect(evaluation.metrics.successAtOne).toBe(0);
    expect(evaluation.metrics.successAtThree).toBe(0);
    expect(evaluation.metrics.successAtTen).toBe(0);
  });
});
