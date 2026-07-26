import { describe, expect, test } from "bun:test";
import {
  createBasenameAcronym,
  createLetterPresenceMask,
  findBasenameAcronymMatchIndex,
  stripFinalExtension,
  stripModuleRoleSuffix,
} from "../src/search/lexical-path-features";

describe("lexical path features", () => {
  test("strips only the final extension while preserving dotfiles", () => {
    expect(stripFinalExtension("config.test.ts")).toBe("config.test");
    expect(stripFinalExtension("config")).toBe("config");
    expect(stripFinalExtension(".env")).toBe(".env");
    expect(stripFinalExtension(".env.local")).toBe(".env");
  });

  test("collapses conventional module role suffixes without weakening ordinary stems", () => {
    expect(stripModuleRoleSuffix("querycompiler.test")).toBe("querycompiler");
    expect(stripModuleRoleSuffix("querycompiler.spec.generated")).toBe("querycompiler");
    expect(stripModuleRoleSuffix("querycompiler.d")).toBe("querycompiler");
    expect(stripModuleRoleSuffix("content-config")).toBe("content-config");
  });

  test("precomputes separator, camel-case, and uppercase-run initials without the extension", () => {
    expect(createBasenameAcronym("partCatalogQueryCompiler.test.ts")).toBe("pcqct");
    expect(createBasenameAcronym("query-client.ts")).toBe("qc");
    expect(createBasenameAcronym("HTTPServer.ts")).toBe("hs");
    expect(createBasenameAcronym("XMLParser.ts")).toBe("xp");
    expect(createBasenameAcronym("HTTP.ts")).toBe("h");
    expect(createBasenameAcronym("foo.ts")).toBe("f");
  });

  test("builds a case-insensitive recall-safe letter mask", () => {
    const pathMask = createLetterPresenceMask("src/QueryCompiler2.ts");
    const matchingQueryMask = createLetterPresenceMask("qc");
    const missingQueryMask = createLetterPresenceMask("qz");

    expect((pathMask & matchingQueryMask) === matchingQueryMask).toBe(true);
    expect((pathMask & missingQueryMask) === missingQueryMask).toBe(false);
  });

  test("maps an acronym match back to the basename boundary", () => {
    const basename = "partCatalogQueryCompiler.test.ts";
    const acronym = createBasenameAcronym(basename);

    expect(findBasenameAcronymMatchIndex(basename, acronym, "qc")).toBe(11);
    expect(findBasenameAcronymMatchIndex(basename, acronym, "pcqc")).toBe(0);
    expect(findBasenameAcronymMatchIndex(basename, acronym, "missing")).toBe(-1);
  });
});
