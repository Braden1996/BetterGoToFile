import { afterEach, describe, expect, test } from "bun:test";
import * as bunTest from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { WorkspaceIndexConfig } from "../src/config/schema";
import type { WorkspaceIndexPersistenceFileSystem } from "../src/workspace/workspace-index-persistence";
import type { WorkspaceFolderIndexSnapshot } from "../src/workspace/workspace-index-snapshot";

const mock = (
  bunTest as unknown as {
    readonly mock: { readonly module: (name: string, factory: () => unknown) => void };
  }
).mock;

class TestEventEmitter<T> {
  readonly event = (): { readonly dispose: () => void } => ({ dispose: () => undefined });

  fire(_value: T): void {}

  dispose(): void {}
}

mock.module("vscode", () => ({
  EventEmitter: TestEventEmitter,
  Uri: {
    joinPath: (uri: { readonly fsPath: string }, ...segments: readonly string[]) =>
      createUri(path.join(uri.fsPath, ...segments)),
  },
}));

const persistenceModulePromise = import("../src/workspace/workspace-index-persistence");
const tempDirectories: string[] = [];
const config: WorkspaceIndexConfig = {
  fileGlob: "**/*",
  excludedDirectories: [".git", "node_modules"],
  maxFileCount: 0,
};

afterEach(async () => {
  while (tempDirectories.length) {
    const directory = tempDirectories.pop();

    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("WorkspaceIndexPersistence", () => {
  test("restores the latest desired snapshot after an obsolete write finishes", async () => {
    const { WorkspaceIndexPersistence } = await persistenceModulePromise;
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-index-"));
    const filePath = path.join(directory, "workspace-index.json");
    const obsoleteRenameStarted = createDeferred();
    const releaseObsoleteRename = createDeferred();
    let renameCount = 0;
    const fileSystem = createFileSystem({
      rename: async (oldPath, newPath) => {
        renameCount += 1;

        if (renameCount === 2) {
          obsoleteRenameStarted.resolve();
          await releaseObsoleteRename.promise;
        }

        await rename(oldPath, newPath);
      },
    });
    const persistence = new WorkspaceIndexPersistence(filePath, undefined, 60_000, fileSystem);
    const firstSnapshot = createSnapshot("src/first.ts");
    const obsoleteSnapshot = createSnapshot("src/obsolete.ts");

    tempDirectories.push(directory);
    persistence.schedulePersist(config, [firstSnapshot], false);
    await persistence.flush();

    persistence.schedulePersist(config, [obsoleteSnapshot], false);
    const flushPromise = persistence.flush();

    await obsoleteRenameStarted.promise;
    persistence.schedulePersist(config, [firstSnapshot], false);
    releaseObsoleteRename.resolve();
    await flushPromise;

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly version: number;
      readonly workspaceFolders: readonly [{ readonly relativePaths: readonly string[] }];
    };

    expect(renameCount).toBe(3);
    expect(persisted.version).toBe(5);
    expect(persisted.workspaceFolders[0].relativePaths).toEqual(["src/first.ts"]);
    expect(persistence.getPendingSignature()).toBeUndefined();

    persistence.dispose();
  });

  test("does not let a slow cache load overwrite newer persistence bookkeeping", async () => {
    const { WorkspaceIndexPersistence } = await persistenceModulePromise;
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-index-"));
    const filePath = path.join(directory, "workspace-index.json");
    const readStarted = createDeferred();
    const releaseRead = createDeferred();
    let renameCount = 0;

    tempDirectories.push(directory);
    await writeFile(
      filePath,
      JSON.stringify({
        version: 5,
        persistedAt: 1,
        config,
        includeIgnoredFiles: false,
        workspaceFolders: [
          {
            workspaceFolderPath: "/workspace",
            isTruncated: false,
            relativePaths: ["src/old.ts"],
          },
        ],
      }),
      "utf8",
    );

    const fileSystem = createFileSystem({
      readFile: async (targetPath) => {
        const contents = await readFile(targetPath, "utf8");

        readStarted.resolve();
        await releaseRead.promise;
        return contents;
      },
      rename: async (oldPath, newPath) => {
        renameCount += 1;
        await rename(oldPath, newPath);
      },
    });
    const persistence = new WorkspaceIndexPersistence(filePath, undefined, 60_000, fileSystem);
    const folder = {
      index: 0,
      name: "workspace",
      uri: createUri("/workspace"),
    } as never;
    const nextSnapshot = createSnapshot("src/new.ts");
    const loadPromise = persistence.load(config, [folder], false);

    await readStarted.promise;
    persistence.schedulePersist(config, [nextSnapshot], false);
    await persistence.flush();
    releaseRead.resolve();
    await loadPromise;

    persistence.schedulePersist(config, [nextSnapshot], false);
    await persistence.flush();

    expect(renameCount).toBe(1);

    persistence.dispose();
  });

  test("automatically retries a transient persistence failure", async () => {
    const { WorkspaceIndexPersistence } = await persistenceModulePromise;
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-index-"));
    const filePath = path.join(directory, "workspace-index.json");
    const retrySucceeded = createDeferred();
    let renameCount = 0;
    const fileSystem = createFileSystem({
      rename: async (oldPath, newPath) => {
        renameCount += 1;

        if (renameCount === 1) {
          throw new Error("injected rename failure");
        }

        await rename(oldPath, newPath);
        retrySucceeded.resolve();
      },
    });
    const persistence = new WorkspaceIndexPersistence(filePath, undefined, 60_000, fileSystem, 0);

    tempDirectories.push(directory);
    persistence.schedulePersist(config, [createSnapshot("src/retried.ts")], false);
    await persistence.flush();
    await retrySucceeded.promise;
    await persistence.flush();

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly workspaceFolders: readonly [{ readonly relativePaths: readonly string[] }];
    };

    expect(renameCount).toBe(2);
    expect(persisted.workspaceFolders[0].relativePaths).toEqual(["src/retried.ts"]);
    expect(persistence.getPendingSignature()).toBeUndefined();

    persistence.dispose();
  });
});

function createUri(fsPath: string): {
  readonly fsPath: string;
  readonly toString: () => string;
} {
  return {
    fsPath,
    toString: () => fsPath,
  };
}

function createSnapshot(relativePath: string): WorkspaceFolderIndexSnapshot {
  const name = path.posix.basename(relativePath);

  return {
    workspaceFolderPath: "/workspace",
    workspaceFolderName: "workspace",
    isTruncated: false,
    root: {
      name: "",
      relativePath: "",
      uri: {} as never,
      directories: new Map(),
      files: new Map([
        [
          name,
          {
            name,
            relativePath,
            uri: {} as never,
            isPackageManifest: false,
            fingerprint: `file:${relativePath}`,
          },
        ],
      ]),
      hasPackageManifest: false,
      fileCount: 1,
      fingerprint: `root:${relativePath}`,
    },
  };
}

function createFileSystem(
  overrides: Partial<WorkspaceIndexPersistenceFileSystem> = {},
): WorkspaceIndexPersistenceFileSystem {
  return {
    mkdir: async (directoryPath) => {
      await mkdir(directoryPath, { recursive: true });
    },
    readFile: async (filePath) => readFile(filePath, "utf8"),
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
