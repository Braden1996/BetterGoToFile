import { describe, expect, test } from "bun:test";
import {
  explainSearchResult,
  formatSearchResultExplanation,
} from "../src/app/commands/explain-current-result";
import { DEFAULT_BETTER_GO_TO_FILE_CONFIG } from "../src/config/schema";
import type { FileEntry } from "../src/workspace";

describe("explain current result", () => {
  test("uses the normal detailed picker score and reports its visible rank", () => {
    const target = createEntry("src/queryCompiler.ts");
    const explanation = explainSearchResult(
      [createEntry("test/queryCompiler.test.ts"), target],
      "src/queryCompiler.ts",
      target.identityPath,
      {
        getQuerySelectionScore: (identityPath) => (identityPath === target.identityPath ? 3 : 0),
      },
      DEFAULT_BETTER_GO_TO_FILE_CONFIG,
    );

    expect(explanation?.status).toBe("ranked");
    expect(explanation?.rank).toBe(1);
    expect(explanation?.matchedResultCount).toBe(1);
    expect(explanation?.detail).toContain("score ");
    expect(explanation?.detail).toContain("query-selection");
    expect(explanation ? formatSearchResultExplanation(explanation) : "").toContain(
      "src/queryCompiler.ts ranks #1",
    );
  });

  test("distinguishes a matching result below the immutable display limit", () => {
    const target = createEntry("z/index.ts");
    const explanation = explainSearchResult(
      [createEntry("a/index.ts"), target],
      "index",
      target.identityPath,
      {},
      {
        ...DEFAULT_BETTER_GO_TO_FILE_CONFIG,
        picker: {
          ...DEFAULT_BETTER_GO_TO_FILE_CONFIG.picker,
          maxVisibleResults: 1,
        },
      },
    );

    expect(explanation?.matchedResultCount).toBe(2);
    expect(explanation?.status).toBe("belowVisibleLimit");
    expect(explanation?.visibleResultCount).toBe(1);
    expect(explanation ? formatSearchResultExplanation(explanation) : "").toContain(
      "below the 1-result display limit",
    );
  });

  test("reports non-matches and missing snapshot identities separately", () => {
    const target = createEntry("src/button.ts");
    const explanation = explainSearchResult(
      [target],
      "definitely-not-button",
      target.identityPath,
      {},
      DEFAULT_BETTER_GO_TO_FILE_CONFIG,
    );

    expect(explanation?.status).toBe("notMatched");
    expect(explanation ? formatSearchResultExplanation(explanation) : "").toContain(
      "does not match",
    );
    expect(
      explainSearchResult([target], "button", "missing.ts", {}, DEFAULT_BETTER_GO_TO_FILE_CONFIG),
    ).toBeUndefined();
  });
});

function createEntry(relativePath: string): FileEntry {
  const basename = relativePath.split("/").at(-1) ?? relativePath;
  const directory = relativePath.includes("/")
    ? relativePath.slice(0, relativePath.lastIndexOf("/"))
    : "";

  return {
    uri: {
      fsPath: `/tmp/${relativePath}`,
      path: `/tmp/${relativePath}`,
      scheme: "file",
      toString: () => `file:///tmp/${relativePath}`,
    },
    basename,
    relativePath,
    identityPath: relativePath,
    directory,
    searchBasename: basename.toLowerCase(),
    searchPath: relativePath.toLowerCase(),
  } as FileEntry;
}
