import { afterEach, describe, expect, test } from "bun:test";
import * as bunTest from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const mock = (
  bunTest as unknown as {
    readonly mock: { readonly module: (name: string, factory: () => unknown) => void };
  }
).mock;
const workspaceFolders: {
  readonly name: string;
  readonly index: number;
  readonly uri: { readonly fsPath: string; readonly scheme: string };
}[] = [];
const tempDirectories: string[] = [];

class TestEventEmitter<T> {
  readonly event = (): { readonly dispose: () => void } => ({ dispose: () => undefined });

  fire(_value?: T): void {}

  dispose(): void {}
}

function createDisposable(): { readonly dispose: () => void } {
  return { dispose: () => undefined };
}

mock.module("vscode", () => ({
  EventEmitter: TestEventEmitter,
  workspace: {
    createFileSystemWatcher: () => ({
      ...createDisposable(),
      onDidChange: createDisposable,
      onDidCreate: createDisposable,
      onDidDelete: createDisposable,
    }),
    get workspaceFolders() {
      return workspaceFolders;
    },
    onDidChangeWorkspaceFolders: createDisposable,
  },
}));

const contributorIndexModulePromise = import("../src/workspace/contributor-relationship-index");

afterEach(async () => {
  workspaceFolders.length = 0;

  while (tempDirectories.length) {
    const directory = tempDirectories.pop();

    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("contributor relationship navigation cache", () => {
  test("serves file experts from a fresh cache without rebuilding Git history", async () => {
    const { ContributorRelationshipIndex } = await contributorIndexModulePromise;
    const createdRepoPath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-contributors-"));
    const repoPath = await realpath(createdRepoPath);
    const cachePath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-contributor-cache-"));
    const filePath = path.join(repoPath, "src", "button.ts");

    tempDirectories.push(createdRepoPath, cachePath);
    workspaceFolders.push({
      index: 0,
      name: "fixture",
      uri: { fsPath: repoPath, scheme: "file" },
    });

    await runGit(repoPath, ["init"]);
    await runGit(repoPath, ["config", "user.name", "Braden"]);
    await runGit(repoPath, ["config", "user.email", "braden@example.com"]);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "export const button = true;\n", "utf8");
    await runGit(repoPath, ["add", "src/button.ts"]);
    await runGit(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "add button"]);

    const firstLogs: string[] = [];
    const firstIndex = new ContributorRelationshipIndex(
      cachePath,
      (message) => firstLogs.push(message),
      { backgroundRefresh: false },
    );

    expect(await firstIndex.inspectFileExperts(repoPath, filePath)).toBeDefined();
    expect(firstLogs.some((message) => message.includes("Building contributor"))).toBe(true);
    firstIndex.dispose();

    const restoredLogs: string[] = [];
    const restoredIndex = new ContributorRelationshipIndex(
      cachePath,
      (message) => restoredLogs.push(message),
      { backgroundRefresh: false },
    );

    expect(await restoredIndex.inspectFileExperts(repoPath, filePath)).toBeDefined();
    expect(restoredLogs.some((message) => message.includes("Restored fresh"))).toBe(true);
    expect(restoredLogs.some((message) => message.includes("Building contributor"))).toBe(false);
    restoredIndex.dispose();
  });
});

async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: process.env,
  });
}
