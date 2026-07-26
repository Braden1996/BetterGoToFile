import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { DEFAULT_BETTER_GO_TO_FILE_CONFIG } from "../src/config/schema";
import { LocalWorkspaceIndex } from "../src/sidecar/local-workspace-index";

describe("local workspace index", () => {
  test("changes only after an explicit refresh", async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-index-"));
    const index = createIndex(rootPath);

    try {
      await writeFile(path.join(rootPath, "initial.ts"), "");
      const initial = await index.initialize();

      await writeFile(path.join(rootPath, "later.ts"), "");
      await new Promise((resolve) => setTimeout(resolve, 400));

      expect(index.current).toBe(initial);
      expect(index.current.files.map(({ relativePath }) => relativePath)).toEqual(["initial.ts"]);

      const refreshed = await index.refresh();

      expect(refreshed.revision).toBe(2);
      expect(refreshed.files.map(({ relativePath }) => relativePath)).toEqual([
        "initial.ts",
        "later.ts",
      ]);
    } finally {
      index.dispose();
      await rm(rootPath, { force: true, recursive: true });
    }
  });

  test("classifies Git paths with constant-time untracked membership", async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-index-"));
    const index = createIndex(rootPath);

    try {
      execFileSync("git", ["init", "--quiet"], { cwd: rootPath });
      await writeFile(path.join(rootPath, "tracked.ts"), "");
      await writeFile(path.join(rootPath, "untracked.ts"), "");
      execFileSync("git", ["add", "tracked.ts"], { cwd: rootPath });

      const snapshot = await index.initialize();
      const states = Object.fromEntries(
        snapshot.files.map(({ gitTrackingState, relativePath }) => [
          relativePath,
          gitTrackingState,
        ]),
      );

      expect(states).toEqual({
        "tracked.ts": "tracked",
        "untracked.ts": "untracked",
      });
    } finally {
      index.dispose();
      await rm(rootPath, { force: true, recursive: true });
    }
  });
});

function createIndex(rootPath: string): LocalWorkspaceIndex {
  return new LocalWorkspaceIndex([{ path: rootPath }], {
    gitignoredVisibility: "hide",
    workspaceIndex: DEFAULT_BETTER_GO_TO_FILE_CONFIG.workspaceIndex,
  });
}
