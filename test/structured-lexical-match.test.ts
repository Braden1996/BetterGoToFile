import { describe, expect, test } from "bun:test";
import {
  createStructuredLexicalTarget,
  hasStructuredFileRole,
  matchStructuredLexicalTarget,
  STRUCTURED_FILE_ROLE,
  STRUCTURED_MATCH_TIER,
} from "../src/search/structured-lexical-match";

describe("createStructuredLexicalTarget", () => {
  test("precomputes path, extension, word, acronym, boundary, and role signals", () => {
    const target = createStructuredLexicalTarget(
      "apps/backend/src/__tests__/partCatalogQueryCompiler.test.d.ts",
    );

    expect(target.basename).toBe("partCatalogQueryCompiler.test.d.ts");
    expect(target.filenameStem).toBe("partCatalogQueryCompiler.test.d");
    expect(target.extensionChain).toEqual(["test", "d", "ts"]);
    expect(target.pathSegments).toEqual([
      "apps",
      "backend",
      "src",
      "__tests__",
      "partCatalogQueryCompiler.test.d.ts",
    ]);
    expect(target.basenameWords.map(({ value }) => value)).toEqual([
      "part",
      "catalog",
      "query",
      "compiler",
      "test",
      "d",
      "ts",
    ]);
    expect(target.basenameWords.map(({ boundary }) => boundary)).toEqual([
      "segment",
      "camel",
      "camel",
      "camel",
      "separator",
      "separator",
      "separator",
    ]);
    expect(target.basenameAcronym).toBe("pcqctdt");
    expect(target.pathAcronym).toBe("abstpcqctdt");
    expect([...target.basenameBoundaryOffsets]).toEqual(
      target.basenameWords.map(({ start }) => start - target.basenameStart),
    );
    expect(hasStructuredFileRole(target, STRUCTURED_FILE_ROLE.test)).toBe(true);
    expect(hasStructuredFileRole(target, STRUCTURED_FILE_ROLE.declaration)).toBe(true);
    expect(hasStructuredFileRole(target, STRUCTURED_FILE_ROLE.types)).toBe(true);
    expect(hasStructuredFileRole(target, STRUCTURED_FILE_ROLE.story)).toBe(false);
  });

  test("handles dotfiles and Windows separators without inventing an empty extension", () => {
    const target = createStructuredLexicalTarget(String.raw`config\.env.local`);

    expect(target.relativePath).toBe("config/.env.local");
    expect(target.basename).toBe(".env.local");
    expect(target.filenameStem).toBe(".env");
    expect(target.extensionChain).toEqual(["local"]);
    expect(target.basenameWords.map(({ value }) => value)).toEqual(["env", "local"]);
  });

  test("marks common filename roles independently", () => {
    const story = createStructuredLexicalTarget("src/Button.generated.stories.tsx");
    const index = createStructuredLexicalTarget("src/index.ts");
    const implementation = createStructuredLexicalTarget("src/cache-impl.ts");

    expect(hasStructuredFileRole(story, STRUCTURED_FILE_ROLE.story)).toBe(true);
    expect(hasStructuredFileRole(story, STRUCTURED_FILE_ROLE.generated)).toBe(true);
    expect(hasStructuredFileRole(index, STRUCTURED_FILE_ROLE.index)).toBe(true);
    expect(hasStructuredFileRole(implementation, STRUCTURED_FILE_ROLE.implementation)).toBe(true);
  });
});

describe("matchStructuredLexicalTarget", () => {
  test("recognizes exact path, filename, and filename stem as distinct tiers", () => {
    const target = createStructuredLexicalTarget("src/search/config.ts");

    expect(matchStructuredLexicalTarget(target, "src/search/config.ts")?.kind).toBe("pathExact");
    expect(matchStructuredLexicalTarget(target, "config.ts")?.kind).toBe("filenameExact");
    const stemMatch = matchStructuredLexicalTarget(target, "config");
    expect(stemMatch?.kind).toBe("filenameStemExact");
    expect(stemMatch?.tier).toBe(STRUCTURED_MATCH_TIER.filenameStemExact);
  });

  test("aligns separator and camel-case words in input order", () => {
    const target = createStructuredLexicalTarget("apps/backend/partCatalogQueryCompiler.test.ts");
    const match = matchStructuredLexicalTarget(target, "catalog compiler");

    expect(match?.kind).toBe("orderedWords");
    expect(match?.tier).toBe(STRUCTURED_MATCH_TIER.orderedWords);
    expect(match?.gap).toBe(5);
    expect(match?.tokenAlignments.map(({ token, kind }) => [token, kind])).toEqual([
      ["catalog", "wordExact"],
      ["compiler", "wordExact"],
    ]);
    expect(
      (match?.tokenAlignments[0].end ?? Number.POSITIVE_INFINITY) <=
        (match?.tokenAlignments[1].start ?? -1),
    ).toBe(true);
    expect(matchStructuredLexicalTarget(target, "compiler query")).toBe(null);
  });

  test("never reuses one path occurrence for repeated query tokens", () => {
    const oneOccurrence = createStructuredLexicalTarget("src/riskAssessment.ts");
    const twoOccurrences = createStructuredLexicalTarget("src/risk/riskAssessment.ts");

    expect(matchStructuredLexicalTarget(oneOccurrence, "risk risk")).toBe(null);

    const match = matchStructuredLexicalTarget(twoOccurrences, "risk risk");
    expect(match?.tokenAlignments.map(({ start, end }) => [start, end])).toEqual([
      [4, 8],
      [9, 13],
    ]);
  });

  test("recognizes consecutive word initials as an acronym", () => {
    const target = createStructuredLexicalTarget("src/partCatalogQueryCompiler.test.ts");
    const match = matchStructuredLexicalTarget(target, "pcqc");

    expect(match?.kind).toBe("acronym");
    expect(match?.tier).toBe(STRUCTURED_MATCH_TIER.acronym);
    expect(match?.tokenAlignments.length).toBe(1);
    expect(match?.tokenAlignments[0].kind).toBe("acronym");
  });

  test("classifies boundary prefixes ahead of substrings and fuzzy matches", () => {
    const target = createStructuredLexicalTarget("src/partCatalogQueryCompiler.ts");

    expect(matchStructuredLexicalTarget(target, "cat comp")?.kind).toBe("boundaryPrefix");
    expect(matchStructuredLexicalTarget(target, "atal")?.kind).toBe("substring");
    expect(matchStructuredLexicalTarget(target, "ptlg")?.kind).toBe("fuzzy");
  });

  test("returns the same alignment deterministically", () => {
    const target = createStructuredLexicalTarget("foo/fooFoo/fooFoo.ts");
    const first = matchStructuredLexicalTarget(target, "foo foo");
    const second = matchStructuredLexicalTarget(target, "foo foo");

    expect(second).toEqual(first);
    expect(first?.tokenAlignments.map(({ start }) => start)).toEqual([4, 7]);
  });
});
