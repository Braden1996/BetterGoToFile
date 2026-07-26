import { describe, expect, test } from "bun:test";
import { buildRecentWorkContexts } from "../src/search/recent-work-context";
import type { FileEntry } from "../src/workspace";

describe("recent work contexts", () => {
  test("groups recent files by package without mixing workspace roots", () => {
    const now = 10_000;
    const contexts = buildRecentWorkContexts([
      visit(entry("apps/web/src/App.tsx", "apps/web", "/repo-a", "repo-a"), now, 4),
      visit(entry("apps/web/src/api.ts", "apps/web", "/repo-a", "repo-a"), now - 10, 3),
      visit(entry("apps/web/src/App.tsx", "apps/web", "/repo-b", "repo-b"), now - 20, 2),
    ]);

    expect(contexts.length).toBe(2);
    expect(contexts[0]?.label).toBe("web");
    expect(contexts[0]?.workspaceFolderName).toBe("repo-a");
    expect(contexts[0]?.fileVisits.map(({ entry: fileEntry }) => fileEntry.basename)).toEqual([
      "App.tsx",
      "api.ts",
    ]);
    expect(contexts[1]?.workspaceFolderName).toBe("repo-b");
  });

  test("sorts by most recently used context and bounds files", () => {
    const contexts = buildRecentWorkContexts(
      [
        visit(entry("src/old.ts", undefined, "/repo", "repo"), 100, 10),
        visit(entry("src/new.ts", undefined, "/repo", "repo"), 300, 1),
        visit(entry("docs/readme.md", undefined, "/repo", "repo"), 200, 5),
      ],
      { maxContexts: 1, maxFilesPerContext: 1 },
    );

    expect(contexts.length).toBe(1);
    expect(contexts[0]?.label).toBe("src");
    expect(contexts[0]?.fileVisits[0]?.entry.basename).toBe("new.ts");
  });

  test("separates distant work sessions inside one feature", () => {
    const hour = 60 * 60 * 1000;
    const contexts = buildRecentWorkContexts(
      [
        visit(entry("apps/web/src/auth/new.ts", "apps/web", "/repo", "repo"), 20 * hour, 4),
        visit(entry("apps/web/src/auth/recent.ts", "apps/web", "/repo", "repo"), 19 * hour, 3),
        visit(entry("apps/web/src/auth/old.ts", "apps/web", "/repo", "repo"), 5 * hour, 2),
      ],
      { sessionGapMs: 4 * hour },
    );

    expect(contexts.length).toBe(2);
    expect(contexts[0]?.label).toBe("web / auth");
    expect(contexts[0]?.fileVisits.map(({ entry: fileEntry }) => fileEntry.basename)).toEqual([
      "new.ts",
      "recent.ts",
    ]);
    expect(contexts[0]?.startedAt).toBe(19 * hour);
    expect(contexts[1]?.fileVisits[0]?.entry.basename).toBe("old.ts");
  });

  test("infers feature-sized groups below generic source directories", () => {
    const contexts = buildRecentWorkContexts([
      visit(entry("src/features/payments/api.ts", undefined, "/repo", "repo"), 300, 3),
      visit(entry("src/features/payments/view.ts", undefined, "/repo", "repo"), 290, 2),
      visit(entry("src/features/search/index.ts", undefined, "/repo", "repo"), 280, 1),
    ]);

    expect(contexts.map(({ label }) => label)).toEqual(["features/payments", "features/search"]);
  });
});

function visit(entryValue: FileEntry, lastAccessed: number, currentScore: number) {
  return {
    accessCount: 1,
    currentScore,
    entry: entryValue,
    lastAccessed,
  };
}

function entry(
  relativePath: string,
  packageRoot: string | undefined,
  workspaceFolderPath: string,
  workspaceFolderName: string,
): FileEntry {
  const basename = relativePath.split("/").at(-1) ?? relativePath;
  const directory = relativePath.includes("/")
    ? relativePath.slice(0, relativePath.lastIndexOf("/"))
    : "";

  return {
    uri: {} as never,
    basename,
    relativePath,
    identityPath: `${workspaceFolderPath}\u001f${relativePath}`,
    directory,
    packageRoot,
    packageRootIdentity: packageRoot ? `${workspaceFolderPath}\u001f${packageRoot}` : undefined,
    workspaceFolderPath,
    workspaceFolderName,
    searchBasename: basename.toLowerCase(),
    searchPath: relativePath.toLowerCase(),
  };
}
