import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  shouldReusePersistedGitState,
  type GitStateValidation,
} from "../src/workspace/git-tracked-index-cache";
import {
  GitTrackedIndexPersistence,
  type GitTrackedIndexPersistenceFileSystem,
} from "../src/workspace/git-tracked-index-persistence";
import {
  expandGitRefreshWorkspaceFolderPaths,
  mergeGitRefreshRequests,
  type GitRefreshRequest,
} from "../src/workspace/git-refresh-plan";

const tempDirectories: string[] = [];

afterEach(async () => {
  while (tempDirectories.length) {
    const directory = tempDirectories.pop();

    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("mergeGitRefreshRequests", () => {
  test("unions folder-scoped overlay refreshes", () => {
    const merged = mergeGitRefreshRequests(
      {
        kind: "overlay",
        workspaceFolderPaths: ["/repo-a"],
      },
      {
        kind: "overlay",
        workspaceFolderPaths: ["/repo-b"],
      },
    );

    expect(merged).toEqual({
      kind: "overlay",
      workspaceFolderPaths: ["/repo-a", "/repo-b"],
    } satisfies GitRefreshRequest);
  });

  test("promotes the merged kind to full when needed", () => {
    const merged = mergeGitRefreshRequests(
      {
        kind: "overlay",
        workspaceFolderPaths: ["/repo-a"],
      },
      {
        kind: "full",
        workspaceFolderPaths: ["/repo-b"],
      },
    );

    expect(merged).toEqual({
      kind: "full",
      workspaceFolderPaths: ["/repo-a", "/repo-b"],
    } satisfies GitRefreshRequest);
  });

  test("lets workspace-wide refreshes override folder-scoped requests", () => {
    const merged = mergeGitRefreshRequests(
      {
        kind: "overlay",
        workspaceFolderPaths: ["/repo-a"],
      },
      {
        kind: "full",
      },
    );

    expect(merged).toEqual({
      kind: "full",
    } satisfies GitRefreshRequest);
  });
});

describe("expandGitRefreshWorkspaceFolderPaths", () => {
  test("refreshes every workspace folder that shares the targeted repository", () => {
    const repoRoots = new Map<string, string>([
      ["/repo", "/repo"],
      ["/repo/packages/app", "/repo"],
      ["/other", "/other"],
    ]);

    expect(
      expandGitRefreshWorkspaceFolderPaths(
        ["/repo", "/repo/packages/app", "/other"],
        ["/repo/packages/app"],
        repoRoots,
      ),
    ).toEqual(["/repo", "/repo/packages/app"]);
  });

  test("preserves workspace-wide refresh requests", () => {
    expect(
      expandGitRefreshWorkspaceFolderPaths(["/repo", "/other"], undefined, new Map()),
    ).toBeUndefined();
  });
});

describe("shouldReusePersistedGitState", () => {
  test("reuses cached Git state when head and index still match", () => {
    const validation: GitStateValidation = {
      headCommit: "abc123",
      indexStamp: "1024:55",
    };

    expect(shouldReusePersistedGitState(validation, validation)).toBe(true);
  });

  test("invalidates cached Git state when head changes", () => {
    expect(
      shouldReusePersistedGitState(
        {
          headCommit: "abc123",
          indexStamp: "1024:55",
        },
        {
          headCommit: "def456",
          indexStamp: "1024:55",
        },
      ),
    ).toBe(false);
  });

  test("invalidates cached Git state when the index changes", () => {
    expect(
      shouldReusePersistedGitState(
        {
          headCommit: "abc123",
          indexStamp: "1024:55",
        },
        {
          headCommit: "abc123",
          indexStamp: "1025:55",
        },
      ),
    ).toBe(false);
  });

  test("does not trust cached classifications without complete validation stamps", () => {
    expect(shouldReusePersistedGitState(undefined, {})).toBe(false);
    expect(
      shouldReusePersistedGitState(
        {
          headCommit: "abc123",
        },
        {
          headCommit: "abc123",
        },
      ),
    ).toBe(false);
    expect(
      shouldReusePersistedGitState(
        {
          indexStamp: "1024:55",
        },
        {
          indexStamp: "1024:55",
        },
      ),
    ).toBe(false);
  });
});

describe("GitTrackedIndexPersistence", () => {
  test("coalesces rapid updates into one write of the newest snapshot", async () => {
    const { directory, filePath } = await createCachePath();
    let renameCount = 0;
    const persistence = new GitTrackedIndexPersistence(filePath, {
      flushDelayMs: 60_000,
      fileSystem: createFileSystem({
        rename: async (oldPath, newPath) => {
          renameCount += 1;
          await rename(oldPath, newPath);
        },
      }),
    });

    tempDirectories.push(directory);
    persistence.schedulePersist(() => JSON.stringify({ revision: 1 }));
    persistence.schedulePersist(() => JSON.stringify({ revision: 2 }));
    persistence.schedulePersist(() => JSON.stringify({ revision: 3 }));

    await persistence.flush();

    expect(renameCount).toBe(1);
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ revision: 3 });
    persistence.dispose();
  });

  test("writes the newest revision after a mutation arrives during an in-flight write", async () => {
    const { directory, filePath } = await createCachePath();
    const renameStarted = createDeferred();
    const releaseRename = createDeferred();
    let renameCount = 0;
    const persistence = new GitTrackedIndexPersistence(filePath, {
      flushDelayMs: 60_000,
      fileSystem: createFileSystem({
        rename: async (oldPath, newPath) => {
          renameCount += 1;

          if (renameCount === 1) {
            renameStarted.resolve();
            await releaseRename.promise;
          }

          await rename(oldPath, newPath);
        },
      }),
    });

    tempDirectories.push(directory);
    persistence.schedulePersist(() => JSON.stringify({ revision: "obsolete" }));
    const flushPromise = persistence.flush();

    await renameStarted.promise;
    persistence.schedulePersist(() => JSON.stringify({ revision: "latest" }));
    releaseRename.resolve();
    await flushPromise;

    expect(renameCount).toBe(2);
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ revision: "latest" });
    persistence.dispose();
  });

  test("logs failures, retains the dirty revision, and retries automatically", async () => {
    const { directory, filePath } = await createCachePath();
    const retrySucceeded = createDeferred();
    const logs: string[] = [];
    let renameCount = 0;
    const persistence = new GitTrackedIndexPersistence(filePath, {
      flushDelayMs: 60_000,
      retryDelaysMs: [0],
      log: (message) => logs.push(message),
      fileSystem: createFileSystem({
        rename: async (oldPath, newPath) => {
          renameCount += 1;

          if (renameCount === 1) {
            throw new Error("injected rename failure");
          }

          await rename(oldPath, newPath);
          retrySucceeded.resolve();
        },
      }),
    });

    tempDirectories.push(directory);
    persistence.schedulePersist(() => JSON.stringify({ revision: "retained" }));

    let flushError: unknown;

    try {
      await persistence.flush();
    } catch (error) {
      flushError = error;
    }

    expect(flushError instanceof Error).toBe(true);
    await retrySucceeded.promise;
    expect(renameCount).toBe(2);
    expect(logs).toContain("Failed to persist Git state cache: injected rename failure");
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ revision: "retained" });
    persistence.dispose();
  });

  test("bounds automatic retries after repeated failures", async () => {
    const { directory, filePath } = await createCachePath();
    const retriesExhausted = createDeferred();
    let renameCount = 0;
    const persistence = new GitTrackedIndexPersistence(filePath, {
      flushDelayMs: 60_000,
      retryDelaysMs: [0, 0],
      fileSystem: createFileSystem({
        rename: async () => {
          renameCount += 1;

          if (renameCount === 3) {
            retriesExhausted.resolve();
          }

          throw new Error("persistent rename failure");
        },
      }),
    });

    tempDirectories.push(directory);
    persistence.schedulePersist(() => JSON.stringify({ revision: "dirty" }));

    try {
      await persistence.flush();
    } catch {
      // The original caller observes the first failure; retries run in the background.
    }

    await retriesExhausted.promise;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(renameCount).toBe(3);
  });
});

async function createCachePath(): Promise<{
  readonly directory: string;
  readonly filePath: string;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-git-index-"));

  return {
    directory,
    filePath: path.join(directory, "git-index.json"),
  };
}

function createFileSystem(
  overrides: Partial<GitTrackedIndexPersistenceFileSystem> = {},
): GitTrackedIndexPersistenceFileSystem {
  return {
    mkdir: async (directoryPath) => {
      await mkdir(directoryPath, { recursive: true });
    },
    rename: async (oldPath, newPath) => {
      await rename(oldPath, newPath);
    },
    writeFile: async (filePath, contents) => {
      await writeFile(filePath, contents, "utf8");
    },
    ...overrides,
  };
}

function createDeferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((promiseResolve) => {
    resolve = promiseResolve;
  });

  return { promise, resolve };
}
