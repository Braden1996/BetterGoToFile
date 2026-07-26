import { describe, expect, test } from "bun:test";
import {
  collectNestedWorkspaceRootRelativePaths,
  isOwnedByNestedWorkspaceRoot,
} from "../src/workspace/workspace-root-ownership";

describe("workspace root ownership", () => {
  test("assigns overlapping paths to their outermost nested workspace root", () => {
    const workspaceFolders = [
      "/workspace",
      "/workspace/packages/app",
      "/workspace/packages/app/src/generated",
      "/workspace/packages/api",
    ];

    expect(collectNestedWorkspaceRootRelativePaths("/workspace", workspaceFolders)).toEqual([
      "packages/api",
      "packages/app",
    ]);
    expect(
      collectNestedWorkspaceRootRelativePaths("/workspace/packages/app", workspaceFolders),
    ).toEqual(["src/generated"]);
    expect(
      collectNestedWorkspaceRootRelativePaths(
        "/workspace/packages/app/src/generated",
        workspaceFolders,
      ),
    ).toEqual([]);
  });

  test("does not treat path-prefix siblings as nested workspace roots", () => {
    expect(
      collectNestedWorkspaceRootRelativePaths("/workspace/app", [
        "/workspace/app",
        "/workspace/application",
        "/workspace/api",
      ]),
    ).toEqual([]);
  });

  test("matches owned files on directory boundaries", () => {
    const nestedRoots = ["packages/app"];

    expect(isOwnedByNestedWorkspaceRoot("packages/app", nestedRoots)).toBe(true);
    expect(isOwnedByNestedWorkspaceRoot("packages/app/src/index.ts", nestedRoots)).toBe(true);
    expect(isOwnedByNestedWorkspaceRoot("packages/application/index.ts", nestedRoots)).toBe(false);
    expect(isOwnedByNestedWorkspaceRoot("packages/api/index.ts", nestedRoots)).toBe(false);
  });
});
