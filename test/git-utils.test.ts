import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  collectGitCochangeScores,
  getGitOperationTimeoutMs,
  isGitOperationAbortError,
  loadGitCochangeScores,
  loadGitStatusSnapshot,
  loadWorkspaceFilePathsFromGit,
  resolveRepoRootIfPresent,
  runGit as runGitCommand,
} from "../src/workspace/git-utils";

const execFileAsync = promisify(execFile);
const tempDirectories: string[] = [];

afterEach(async () => {
  while (tempDirectories.length) {
    const directory = tempDirectories.pop();

    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("loadWorkspaceFilePathsFromGit", () => {
  test("does not drop tracked files when ignored files are present", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await writeRepoFile(repoPath, ".gitignore", "ignored/\n");
    await writeRepoFile(repoPath, "tracked/button.ts", "export const tracked = true;\n");
    await writeRepoFile(repoPath, "untracked/draft.ts", "export const draft = true;\n");
    await writeRepoFile(repoPath, "ignored/output.txt", "ignored\n");
    await runGit(repoPath, ["add", ".gitignore", "tracked/button.ts"]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "init"]);

    const paths = await loadWorkspaceFilePathsFromGit(repoPath);

    expect(paths.includes("tracked/button.ts")).toBe(true);
    expect(paths.includes("untracked/draft.ts")).toBe(true);
    expect(paths.includes("ignored/output.txt")).toBe(true);
  });

  test("can omit ignored files without dropping tracked or untracked files", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await writeRepoFile(repoPath, ".gitignore", "ignored/\n");
    await writeRepoFile(repoPath, "tracked/button.ts", "export const tracked = true;\n");
    await writeRepoFile(repoPath, "untracked/draft.ts", "export const draft = true;\n");
    await writeRepoFile(repoPath, "ignored/output.txt", "ignored\n");
    await runGit(repoPath, ["add", ".gitignore", "tracked/button.ts"]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "init"]);

    const paths = await loadWorkspaceFilePathsFromGit(repoPath, "", {
      includeIgnored: false,
    });

    expect(paths.includes("tracked/button.ts")).toBe(true);
    expect(paths.includes("untracked/draft.ts")).toBe(true);
    expect(paths.includes("ignored/output.txt")).toBe(false);
  });

  test("can include directly matched ignored files without enumerating ignored directories", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await writeRepoFile(repoPath, ".gitignore", "direct.env\nignored-directory/\n");
    await writeRepoFile(repoPath, "direct.env", "DIRECT=true\n");
    await writeRepoFile(repoPath, "ignored-directory/nested.env", "NESTED=true\n");

    const paths = await loadWorkspaceFilePathsFromGit(repoPath, "", {
      includeIgnored: "matching",
    });

    expect(paths.includes("direct.env")).toBe(true);
    expect(paths.includes("ignored-directory/nested.env")).toBe(false);
  });

  test("stops after the requested path count while preserving category order", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await writeRepoFile(repoPath, ".gitignore", "*.cache\nignored-directory/\n");
    await writeRepoFile(repoPath, "tracked/button.ts", "export const tracked = true;\n");
    await writeRepoFile(repoPath, "untracked/draft.ts", "export const draft = true;\n");
    await writeRepoFile(repoPath, "direct.cache", "direct ignored file\n");
    await writeRepoFile(repoPath, "ignored-directory/nested.cache", "nested ignored file\n");
    await runGit(repoPath, ["add", ".gitignore", "tracked/button.ts"]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "init"]);

    const trackedOnly = await loadWorkspaceFilePathsFromGit(repoPath, "", {
      includeIgnored: "matching",
      maxPathCount: 2,
    });
    const throughDirectIgnored = await loadWorkspaceFilePathsFromGit(repoPath, "", {
      includeIgnored: "matching",
      maxPathCount: 4,
    });

    expect(trackedOnly).toEqual([".gitignore", "tracked/button.ts"]);
    expect(throughDirectIgnored).toEqual([
      ".gitignore",
      "tracked/button.ts",
      "untracked/draft.ts",
      "direct.cache",
    ]);
    expect(throughDirectIgnored.includes("ignored-directory/nested.cache")).toBe(false);
  });

  test("returns immediately when the requested path count is zero", async () => {
    const missingRepoPath = path.join(tmpdir(), `better-go-to-file-missing-${Date.now()}`);

    expect(
      await loadWorkspaceFilePathsFromGit(missingRepoPath, "", {
        maxPathCount: 0,
      }),
    ).toEqual([]);
  });

  test("excludes directory segments in Git pathspecs before collecting paths", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await writeRepoFile(repoPath, ".gitignore", "*.cache\n");
    await writeRepoFile(repoPath, "keep/tracked.ts", "export const tracked = true;\n");
    await writeRepoFile(repoPath, "keep/draft.ts", "export const draft = true;\n");
    await writeRepoFile(repoPath, "keep/visible.cache", "visible ignored file\n");
    await writeRepoFile(repoPath, "generated/top-tracked.ts", "excluded tracked file\n");
    await writeRepoFile(repoPath, "generated/top-draft.ts", "excluded untracked file\n");
    await writeRepoFile(
      repoPath,
      "packages/app/generated/nested-tracked.ts",
      "nested excluded tracked file\n",
    );
    await writeRepoFile(
      repoPath,
      "packages/app/generated/nested.cache",
      "nested excluded ignored file\n",
    );
    await runGit(repoPath, [
      "add",
      ".gitignore",
      "keep/tracked.ts",
      "generated/top-tracked.ts",
      "packages/app/generated/nested-tracked.ts",
    ]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "init"]);

    const paths = await loadWorkspaceFilePathsFromGit(repoPath, "", {
      excludedDirectories: ["generated"],
      includeIgnored: "matching",
    });

    expect(paths.includes("keep/tracked.ts")).toBe(true);
    expect(paths.includes("keep/draft.ts")).toBe(true);
    expect(paths.includes("keep/visible.cache")).toBe(true);
    expect(paths.some((relativePath) => relativePath.split("/").includes("generated"))).toBe(false);
  });

  test("scopes matching ignored status collection with Git pathspec exclusions", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await writeRepoFile(repoPath, ".gitignore", "*.cache\n");
    await writeRepoFile(repoPath, "keep/visible.cache", "keep\n");
    await writeRepoFile(repoPath, "generated/hidden.cache", "exclude\n");

    const snapshot = await loadGitStatusSnapshot(repoPath, [
      "--",
      ".",
      ":(exclude,glob)**/generated/**",
    ]);

    expect(snapshot.ignoredPaths.has("keep/visible.cache")).toBe(true);
    expect(snapshot.ignoredPaths.has("generated/hidden.cache")).toBe(false);
  });

  test("skips tracked symbolic links", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await writeRepoFile(repoPath, "tracked/button.ts", "export const tracked = true;\n");
    await symlink("tracked/button.ts", path.join(repoPath, "tracked-link.ts"));
    await runGit(repoPath, ["add", "tracked/button.ts", "tracked-link.ts"]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "init"]);

    const paths = await loadWorkspaceFilePathsFromGit(repoPath);
    const boundedPaths = await loadWorkspaceFilePathsFromGit(repoPath, "", {
      maxPathCount: 1,
    });

    expect(paths.includes("tracked/button.ts")).toBe(true);
    expect(paths.includes("tracked-link.ts")).toBe(false);
    expect(boundedPaths).toEqual(["tracked/button.ts"]);
  });

  test("supports filtering to a workspace subfolder", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await writeRepoFile(repoPath, "apps/ios/button.ts", "export const ios = true;\n");
    await writeRepoFile(repoPath, "apps/android/button.ts", "export const android = true;\n");
    await runGit(repoPath, ["add", "apps/ios/button.ts", "apps/android/button.ts"]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "init"]);

    const paths = await loadWorkspaceFilePathsFromGit(repoPath, "apps/ios");

    expect(paths).toEqual(["apps/ios/button.ts"]);
  });

  test("skips tracked files deleted from the working tree", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await writeRepoFile(repoPath, "tracked/present.ts", "export const present = true;\n");
    await writeRepoFile(repoPath, "tracked/deleted.ts", "export const deleted = true;\n");
    await runGit(repoPath, ["add", "tracked/present.ts", "tracked/deleted.ts"]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "init"]);
    await rm(path.join(repoPath, "tracked/deleted.ts"));

    const paths = await loadWorkspaceFilePathsFromGit(repoPath, "", {
      includeIgnored: false,
    });

    expect(paths.includes("tracked/present.ts")).toBe(true);
    expect(paths.includes("tracked/deleted.ts")).toBe(false);
  });

  test("skips tracked gitlinks", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-paths-"));
    tempDirectories.push(repoPath);

    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await writeRepoFile(repoPath, "tracked/button.ts", "export const tracked = true;\n");
    await runGit(repoPath, ["add", "tracked/button.ts"]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "init"]);

    const headCommit = (await runGitOutput(repoPath, ["rev-parse", "HEAD"])).trim();
    await mkdir(path.join(repoPath, "vendor/dependency"), { recursive: true });
    await runGit(repoPath, [
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${headCommit},vendor/dependency`,
    ]);

    const paths = await loadWorkspaceFilePathsFromGit(repoPath, "", {
      includeIgnored: false,
    });

    expect(paths.includes("tracked/button.ts")).toBe(true);
    expect(paths.includes("vendor/dependency")).toBe(false);
  });
});

describe("Git co-change history", () => {
  test("counts each path once per commit with recency weighting and a hard record cap", () => {
    const scores = collectGitCochangeScores(
      ["\u001e", "\nactive.ts", "a.ts", "a.ts", "b.ts", "\u001e", "\nactive.ts", "a.ts", "c.ts"],
      "active.ts",
    );

    expect(scores.map(({ path: filePath }) => filePath)).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(scores[0]?.commitCount).toBe(2);
    expect(scores[0]?.score).toBeCloseTo(1 + 1 / Math.sqrt(2), 5);
    expect(
      collectGitCochangeScores(["\u001e", "active.ts", "a.ts", "b.ts"], "active.ts", 2).map(
        ({ path: filePath }) => filePath,
      ),
    ).toEqual(["a.ts"]);
  });

  test("streams full commit file lists for commits that touched the active file", async () => {
    const repoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-cochange-"));

    tempDirectories.push(repoPath);
    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await writeRepoFile(repoPath, "active.ts", "one\n");
    await writeRepoFile(repoPath, "a.ts", "one\n");
    await writeRepoFile(repoPath, "b.ts", "one\n");
    await runGit(repoPath, ["add", "."]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
    await writeRepoFile(repoPath, "active.ts", "two\n");
    await writeRepoFile(repoPath, "a.ts", "two\n");
    await runGit(repoPath, ["add", "."]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "active and a"]);

    const scores = await loadGitCochangeScores(repoPath, "active.ts");

    expect(scores[0]?.path).toBe("a.ts");
    expect(scores[0]?.commitCount).toBe(2);
    expect(scores.some(({ path: filePath }) => filePath === "b.ts")).toBe(true);
  });
});

describe("resolveRepoRootIfPresent", () => {
  test("returns undefined only when the folder is not a Git repository", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-non-git-"));
    tempDirectories.push(directory);

    expect(await resolveRepoRootIfPresent(directory)).toBeUndefined();
  });

  test("does not hide operational failures", async () => {
    const directory = path.join(
      tmpdir(),
      `better-go-to-file-missing-${Date.now()}-${Math.random()}`,
    );
    let caughtError: unknown;

    try {
      await resolveRepoRootIfPresent(directory);
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError instanceof Error).toBe(true);
  });
});

describe("Git operation deadlines", () => {
  test("uses shorter deadlines for metadata and longer deadlines for history", () => {
    expect(getGitOperationTimeoutMs(["rev-parse", "HEAD"])).toBeLessThan(
      getGitOperationTimeoutMs(["log", "--oneline"]),
    );
    expect(getGitOperationTimeoutMs(["-c", "core.quotepath=false", "status"])).toBe(
      getGitOperationTimeoutMs(["status"]),
    );
  });

  test("rejects a hung Git process at the caller deadline", async () => {
    const startedAt = Date.now();
    let caughtError: unknown;

    try {
      await runGitCommand(process.cwd(), ["hash-object", "--stdin"], {
        timeoutMs: 25,
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError instanceof Error).toBe(true);
    expect((caughtError as Error).name).toBe("GitTimeoutError");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  test("cancels an in-flight Git process when its owner is disposed", async () => {
    const controller = new AbortController();
    const operation = runGitCommand(process.cwd(), ["hash-object", "--stdin"], {
      signal: controller.signal,
      timeoutMs: 5_000,
    });

    controller.abort();

    let caughtError: unknown;

    try {
      await operation;
    } catch (error) {
      caughtError = error;
    }

    expect(isGitOperationAbortError(caughtError)).toBe(true);
  });

  test("propagates cancellation through streaming path enumeration", async () => {
    const controller = new AbortController();

    controller.abort();

    let caughtError: unknown;

    try {
      await loadWorkspaceFilePathsFromGit(process.cwd(), "", {
        signal: controller.signal,
      });
    } catch (error) {
      caughtError = error;
    }

    expect(isGitOperationAbortError(caughtError)).toBe(true);
  });
});

async function writeRepoFile(
  repoPath: string,
  relativePath: string,
  contents: string,
): Promise<void> {
  const absolutePath = path.join(repoPath, relativePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, contents, "utf8");
}

async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  await runGitOutput(cwd, args);
}

async function runGitOutput(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: process.env,
  });

  return stdout;
}
