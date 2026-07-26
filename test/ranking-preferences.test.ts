import { describe, expect, test } from "bun:test";
import {
  captureRankingPreferences,
  createRankingPreferencePickerItems,
  formatRankingPreferenceDetail,
  normalizeRankingPreferenceTarget,
  type RankingPreferenceRecord,
} from "../src/app/commands/open-ranking-preferences";

describe("ranking preference snapshots", () => {
  test("normalizes, validates, bounds, and deterministically sorts records", () => {
    const source: RankingPreferenceRecord[] = [
      {
        candidateIdentity: "src/low.ts",
        query: " LOW ",
        score: 1,
        lastSelected: 300,
      },
      {
        candidateIdentity: "src/pinned.ts",
        query: "Pinned",
        score: 0.5,
        pinned: true,
      },
      {
        candidateIdentity: "src/high.ts",
        query: "HIGH",
        score: 5,
        lastSelected: 100,
      },
      {
        candidateIdentity: "src/invalid.ts",
        query: "",
        score: 99,
      },
    ];
    const snapshot = captureRankingPreferences(source, 3);

    expect(snapshot.map(({ query }) => query)).toEqual(["pinned", "high", "low"]);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot[0])).toBe(true);

    source[1] = {
      candidateIdentity: "src/replaced.ts",
      query: "replaced",
      score: 999,
    };
    expect(snapshot[0]?.candidateIdentity).toBe("src/pinned.ts");
  });

  test("uses last selection and lexical identity as stable tie breakers", () => {
    const snapshot = captureRankingPreferences([
      {
        candidateIdentity: "src/z.ts",
        query: "same",
        score: 2,
        lastSelected: 100,
      },
      {
        candidateIdentity: "src/b.ts",
        query: "same",
        score: 2,
        lastSelected: 200,
      },
      {
        candidateIdentity: "src/a.ts",
        query: "same",
        score: 2,
        lastSelected: 200,
      },
    ]);

    expect(snapshot.map(({ candidateIdentity }) => candidateIdentity)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/z.ts",
    ]);
  });
});

describe("ranking preference picker model", () => {
  test("offers pinning for the current result, resetting, and fixed record rows", () => {
    const snapshot = captureRankingPreferences([
      {
        candidateIdentity: "src/query.ts",
        query: "query",
        score: 2.25,
        selectionCount: 3,
        lastSelected: 1_700_000_000_000,
        pinned: true,
      },
    ]);
    const items = createRankingPreferencePickerItems(snapshot, {
      candidateIdentity: " src/query.ts ",
      query: " QUERY ",
    });

    expect(items.map(({ itemType }) => itemType)).toEqual(["target", "reset", "record"]);
    expect(items[0]?.itemType).toBe("target");
    expect(items[0]?.label).toBe("$(pinned) Unpin current result");
    expect(items[0]?.itemType === "target" ? items[0].pinned : false).toBe(true);
    expect(items[2]?.description).toBe("src/query.ts");
    expect(items[2]?.itemType).toBe("record");
    expect(items[2]?.label).toBe("$(pinned) query");
    expect(items[2]?.itemType === "record" ? items[2].detail : "").toBe(
      "score 2.25 · 3 selections · last selected 2023-11-14T22:13:20.000Z · pinned",
    );
    expect(Object.isFrozen(items)).toBe(true);
  });

  test("rejects empty targets and formats singular selection counts", () => {
    expect(
      normalizeRankingPreferenceTarget({
        candidateIdentity: "src/query.ts",
        query: "   ",
      }),
    ).toBeUndefined();
    expect(
      formatRankingPreferenceDetail({
        candidateIdentity: "src/query.ts",
        query: "query",
        score: 12.6,
        selectionCount: 1,
      }),
    ).toBe("score 13 · 1 selection");
    expect(
      formatRankingPreferenceDetail({
        candidateIdentity: "src/query.ts",
        query: "query",
        score: 1,
        lastSelected: Number.MAX_VALUE,
      }),
    ).toBe("score 1.00");
  });
});
