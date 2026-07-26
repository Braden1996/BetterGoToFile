import { describe, expect, test } from "bun:test";
import {
  analyzeLexicalConfidence,
  gateContextualScore,
  type LexicalConfidenceMatch,
} from "../src/search/lexical-confidence";

describe("lexical confidence", () => {
  test("keeps a decisive exact winner confident despite a huge weak tail", () => {
    const decisiveMatches: LexicalConfidenceMatch[] = [
      { score: 10_000, matchTier: "exactPath" },
      { score: 5_000, matchTier: "fuzzy" },
    ];
    const weakTail = Array.from({ length: 20_000 }, (_, index) => ({
      score: 1_000 - index,
      matchTier: "fuzzy" as const,
    }));

    const withoutTail = analyzeLexicalConfidence(decisiveMatches);
    const withTail = analyzeLexicalConfidence([...decisiveMatches, ...weakTail]);

    expect(withTail.matchedCandidateCount).toBe(20_002);
    expect(withTail.cohortSize).toBe(8);
    expect(withTail.ambiguity).toBeLessThan(0.001);
    expect(withTail.ambiguity).toBeCloseTo(withoutTail.ambiguity, 4);
    expect(withTail.confidence).toBeGreaterThan(0.999);
  });

  test("does not use total weak-tail count as an ambiguity proxy", () => {
    const matches: LexicalConfidenceMatch[] = [
      { score: 8_000, matchTier: "exactBasename" },
      { score: 5_000, matchTier: "substring" },
    ];

    const smallResultSet = analyzeLexicalConfidence(matches, {
      matchedCandidateCount: 2,
      documentFrequency: 100,
      corpusSize: 10_000,
    });
    const hugeResultSet = analyzeLexicalConfidence(matches, {
      matchedCandidateCount: 100_000,
      documentFrequency: 100,
      corpusSize: 10_000,
    });

    expect(hugeResultSet.matchedCandidateCount).toBe(100_000);
    expect(hugeResultSet.ambiguity).toBe(smallResultSet.ambiguity);
    expect(hugeResultSet.contextualPriorScale).toBe(smallResultSet.contextualPriorScale);
  });

  test("marks generic near-ties as highly ambiguous", () => {
    const result = analyzeLexicalConfidence(
      [
        { score: 5_000, matchTier: "exactStem" },
        { score: 4_998, matchTier: "exactStem" },
        { score: 4_996, matchTier: "exactStem" },
        { score: 4_994, matchTier: "exactStem" },
      ],
      {
        documentFrequency: 4_000,
        corpusSize: 100_000,
      },
    );

    expect(result.scoreMargin).toBe(2);
    expect(result.normalizedEntropy).toBeGreaterThan(0.99);
    expect(result.ambiguity).toBeGreaterThan(0.98);
    expect(result.contextualPriorScale).toBe(result.ambiguity);
    expect(result.contextualScoreCap).toBeGreaterThan(500);
  });

  test("uses document frequency to identify a generic term", () => {
    const matches: LexicalConfidenceMatch[] = [
      { score: 5_000, matchTier: "exactStem" },
      { score: 4_400, matchTier: "substring" },
    ];
    const unique = analyzeLexicalConfidence(matches, {
      documentFrequency: 1,
      corpusSize: 100_000,
    });
    const generic = analyzeLexicalConfidence(matches, {
      documentFrequency: 5_000,
      corpusSize: 100_000,
    });

    expect(unique.documentFrequencySignal).toBe(0);
    expect(generic.documentFrequencySignal).toBeGreaterThan(0.7);
    expect(generic.ambiguity).toBeGreaterThan(0.45);
    expect(generic.ambiguity).toBeGreaterThan(unique.ambiguity);
  });

  test("protects a stronger structural tier from a close weaker-tier score", () => {
    const sameTier = analyzeLexicalConfidence([
      { score: 5_000, matchTier: "exactStem" },
      { score: 4_975, matchTier: "exactStem" },
    ]);
    const separatedTiers = analyzeLexicalConfidence([
      { score: 5_000, matchTier: "exactStem" },
      { score: 4_975, matchTier: "fuzzy" },
    ]);

    expect(sameTier.matchTierSeparation).toBe(0);
    expect(separatedTiers.matchTierSeparation).toBe(1);
    expect(separatedTiers.ambiguity).toBeLessThan(sameTier.ambiguity * 0.5);
  });

  test("keeps a confidence floor for a weak fuzzy winner", () => {
    const result = analyzeLexicalConfidence([
      { score: 5_000, matchTier: "fuzzy" },
      { score: 1_000, matchTier: "fuzzy" },
    ]);

    expect(result.ambiguity).toBeGreaterThan(0.314);
    expect(result.confidence).toBeLessThan(0.686);
  });

  test("scales and caps contextual scores symmetrically", () => {
    const confidence = analyzeLexicalConfidence(
      [
        { score: 100, matchTier: "exactStem" },
        { score: 100, matchTier: "exactStem" },
      ],
      {
        scoreTemperature: 10,
        contextualCapTemperatures: 2,
      },
    );

    expect(confidence.contextualPriorScale).toBe(1);
    expect(confidence.contextualScoreCap).toBe(20);
    expect(gateContextualScore(8, confidence)).toBe(8);
    expect(gateContextualScore(1_000, confidence)).toBe(20);
    expect(gateContextualScore(-1_000, confidence)).toBe(-20);
    expect(gateContextualScore(Number.POSITIVE_INFINITY, confidence)).toBe(0);
  });

  test("returns a closed gate when no finite lexical match exists", () => {
    const result = analyzeLexicalConfidence([
      { score: Number.NaN },
      { score: Number.NEGATIVE_INFINITY },
    ]);

    expect(result.confidence).toBe(0);
    expect(result.ambiguity).toBe(0);
    expect(result.contextualPriorScale).toBe(0);
    expect(result.contextualScoreCap).toBe(0);
    expect(result.topScore).toBe(null);
    expect(result.runnerUpScore).toBe(null);
    expect(result.matchedCandidateCount).toBe(0);
  });
});
