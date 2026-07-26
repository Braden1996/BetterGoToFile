import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  decayFrecencyScore,
  FrecencyStore,
  type FrecencyStorePersistence,
  recordFrecencyAccess,
} from "../src/search/frecency-store";

const tempDirectories: string[] = [];

afterEach(async () => {
  while (tempDirectories.length) {
    const directory = tempDirectories.pop();

    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("frecency math", () => {
  test("decays by half over one half-life", () => {
    const record = recordFrecencyAccess(undefined, 0, 1000, 4);

    expect(decayFrecencyScore(record, 1000, 1000)).toBeCloseTo(2, 5);
  });

  test("returns a detached recent-visit snapshot ordered by last access", async () => {
    const store = new FrecencyStore(undefined, {
      halfLifeMs: 1000,
    });

    await store.ready();
    store.recordOpen("older", { now: 0, weight: 4 });
    store.recordOpen("newer", { now: 500, weight: 2 });

    const snapshot = store.getRecordsSnapshot(1000);

    expect(snapshot.map(({ identityPath }) => identityPath)).toEqual(["newer", "older"]);
    expect(snapshot[0]?.currentScore).toBeCloseTo(Math.sqrt(2), 5);
    expect(snapshot[1]?.currentScore).toBeCloseTo(2, 5);

    store.recordOpen("newest", { now: 1000 });
    expect(snapshot.map(({ identityPath }) => identityPath)).toEqual(["newer", "older"]);

    store.dispose();
  });

  test("persists and reloads records", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-"));
    const filePath = path.join(directory, "frecency.json");
    const store = new FrecencyStore(filePath, { halfLifeMs: 1000, flushDelayMs: 0 });
    const now = Date.now();

    tempDirectories.push(directory);

    await store.ready();
    store.recordOpen("src/config.ts", { now, weight: 2 });
    await store.flush();

    const reloaded = new FrecencyStore(filePath, { halfLifeMs: 1000, flushDelayMs: 0 });

    await reloaded.ready();

    const afterReload = Date.now();

    expect(reloaded.getCurrentScore("src/config.ts", afterReload)).toBeGreaterThan(1.9);
    expect(reloaded.getCurrentScore("src/config.ts", afterReload + 1000)).toBeLessThan(1.1);
    expect(reloaded.getCurrentScore("src/config.ts", afterReload + 1000)).toBeGreaterThan(0.9);

    reloaded.dispose();
    store.dispose();
  });

  test("merges visits recorded before persisted records finish loading", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-"));
    const filePath = path.join(directory, "frecency.json");
    const now = Date.now();

    tempDirectories.push(directory);
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        halfLifeMs: 1000,
        records: {
          "src/config.ts": {
            score: 2,
            referenceTime: now,
            lastAccessed: now,
            accessCount: 1,
          },
        },
      }),
      "utf8",
    );

    const store = new FrecencyStore(filePath, { halfLifeMs: 1000, flushDelayMs: 60_000 });

    store.recordOpen("src/config.ts", { now, weight: 3 });
    await store.ready();

    expect(store.getCurrentScore("src/config.ts", now)).toBeCloseTo(5, 5);

    await store.flush();

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly records: Record<
        string,
        { readonly accessCount: number; readonly referenceTime: number; readonly score: number }
      >;
    };
    const persistedRecord = persisted.records["src/config.ts"];

    expect(persistedRecord).toBeDefined();

    if (!persistedRecord) {
      throw new Error("Expected src/config.ts to be persisted.");
    }

    expect(persistedRecord.accessCount).toBe(2);
    expect(persistedRecord.score).toBeCloseTo(
      store.getCurrentScore("src/config.ts", persistedRecord.referenceTime),
      5,
    );

    store.dispose();
  });

  test("flushes again when a visit arrives during an in-flight write", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-"));
    const filePath = path.join(directory, "frecency.json");
    const firstRenameStarted = createDeferred();
    const releaseFirstRename = createDeferred();
    let renameCount = 0;
    const persistence = createPersistence({
      rename: async (oldPath, newPath) => {
        renameCount += 1;

        if (renameCount === 1) {
          firstRenameStarted.resolve();
          await releaseFirstRename.promise;
        }

        await rename(oldPath, newPath);
      },
    });
    const store = new FrecencyStore(
      filePath,
      { halfLifeMs: 1000, flushDelayMs: 60_000 },
      persistence,
    );
    const now = Date.now();

    tempDirectories.push(directory);
    await store.ready();
    store.recordOpen("src/first.ts", { now, weight: 1 });

    const flushPromise = store.flush();

    await firstRenameStarted.promise;
    store.recordOpen("src/during-flush.ts", { now, weight: 2 });
    releaseFirstRename.resolve();
    await flushPromise;

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly records: Record<string, unknown>;
    };

    expect(renameCount).toBe(2);
    expect(persisted.records["src/first.ts"]).toBeDefined();
    expect(persisted.records["src/during-flush.ts"]).toBeDefined();

    store.dispose();
  });

  test("recovers the flush chain after a persistence failure", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-"));
    const filePath = path.join(directory, "frecency.json");
    const logs: string[] = [];
    let shouldFailRename = true;
    const persistence = createPersistence({
      rename: async (oldPath, newPath) => {
        if (shouldFailRename) {
          shouldFailRename = false;
          throw new Error("injected rename failure");
        }

        await rename(oldPath, newPath);
      },
    });
    const store = new FrecencyStore(
      filePath,
      {
        halfLifeMs: 1000,
        flushDelayMs: 60_000,
        log: (message) => {
          logs.push(message);
        },
      },
      persistence,
    );

    tempDirectories.push(directory);
    await store.ready();
    store.recordOpen("src/config.ts", { now: Date.now(), weight: 2 });

    let flushError: unknown;

    try {
      await store.flush();
    } catch (error) {
      flushError = error;
    }

    expect(flushError instanceof Error).toBe(true);

    if (!(flushError instanceof Error)) {
      throw new Error("Expected the first flush to fail.");
    }

    expect(flushError.message).toBe("injected rename failure");
    await store.flush();

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly records: Record<string, unknown>;
    };

    expect(logs).toContain("Failed to persist frecency cache: injected rename failure");
    expect(persisted.records["src/config.ts"]).toBeDefined();

    store.dispose();
  });

  test("automatically retries a transient persistence failure", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-"));
    const filePath = path.join(directory, "frecency.json");
    const retrySucceeded = createDeferred();
    let renameCount = 0;
    const persistence = createPersistence({
      rename: async (oldPath, newPath) => {
        renameCount += 1;

        if (renameCount === 1) {
          throw new Error("injected rename failure");
        }

        await rename(oldPath, newPath);
        retrySucceeded.resolve();
      },
    });
    const store = new FrecencyStore(
      filePath,
      {
        halfLifeMs: 1000,
        flushDelayMs: 60_000,
        retryDelayMs: 0,
      },
      persistence,
    );

    tempDirectories.push(directory);
    await store.ready();
    store.recordOpen("src/retried.ts", { now: Date.now(), weight: 2 });

    let flushError: unknown;

    try {
      await store.flush();
    } catch (error) {
      flushError = error;
    }

    expect(flushError instanceof Error).toBe(true);
    await retrySucceeded.promise;
    await store.flush();

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly records: Record<string, unknown>;
    };

    expect(renameCount).toBe(2);
    expect(persisted.records["src/retried.ts"]).toBeDefined();

    store.dispose();
  });

  test("prunes the live map to the records retained on disk", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-"));
    const filePath = path.join(directory, "frecency.json");
    const store = new FrecencyStore(filePath, {
      halfLifeMs: 1000,
      flushDelayMs: 60_000,
      maxRecords: 2,
    });
    const now = Date.now();

    tempDirectories.push(directory);
    await store.ready();
    store.recordOpen("src/first.ts", { now, weight: 3 });
    store.recordOpen("src/second.ts", { now, weight: 2 });
    store.recordOpen("src/pruned.ts", { now, weight: 1 });
    await store.flush();

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly records: Record<string, unknown>;
    };

    expect(Object.keys(persisted.records).sort()).toEqual(["src/first.ts", "src/second.ts"]);
    expect(store.getCurrentScore("src/pruned.ts", now)).toBe(0);

    store.dispose();
  });

  test("does not prune a record mutated during an in-flight persistence write", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-"));
    const filePath = path.join(directory, "frecency.json");
    const firstRenameStarted = createDeferred();
    const releaseFirstRename = createDeferred();
    let renameCount = 0;
    const persistence = createPersistence({
      rename: async (oldPath, newPath) => {
        renameCount += 1;

        if (renameCount === 1) {
          firstRenameStarted.resolve();
          await releaseFirstRename.promise;
        }

        await rename(oldPath, newPath);
      },
    });
    const store = new FrecencyStore(
      filePath,
      { halfLifeMs: 1000, flushDelayMs: 60_000, maxRecords: 1 },
      persistence,
    );
    const now = Date.now();

    tempDirectories.push(directory);
    await store.ready();
    store.recordOpen("src/initial-winner.ts", { now, weight: 10 });
    store.recordOpen("src/concurrent.ts", { now, weight: 1 });

    const flushPromise = store.flush();

    await firstRenameStarted.promise;
    store.recordOpen("src/concurrent.ts", { now, weight: 20 });
    releaseFirstRename.resolve();
    await flushPromise;

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly records: Record<string, unknown>;
    };

    expect(renameCount).toBe(2);
    expect(Object.keys(persisted.records)).toEqual(["src/concurrent.ts"]);
    expect(store.getCurrentScore("src/concurrent.ts", now)).toBe(21);
    expect(store.getCurrentScore("src/initial-winner.ts", now)).toBe(0);

    store.dispose();
  });

  test("applies updated options immediately", async () => {
    const store = new FrecencyStore(undefined, { halfLifeMs: 1000, flushDelayMs: 100 });
    const now = Date.now();

    await store.ready();
    store.recordOpen("src/config.ts", { now, weight: 2 });

    expect(store.getCurrentScore("src/config.ts", now + 1000)).toBeCloseTo(1, 4);

    store.updateOptions({ halfLifeMs: 2000, flushDelayMs: 0, maxRecords: 10 });

    expect(store.getCurrentScore("src/config.ts", now + 1000)).toBeGreaterThan(1.3);

    store.dispose();
  });

  test("ignores malformed persisted snapshots and starts fresh", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-"));
    const filePath = path.join(directory, "frecency.json");
    const logs: string[] = [];

    tempDirectories.push(directory);
    await writeFile(filePath, "{not-valid-json", "utf8");

    const store = new FrecencyStore(filePath, {
      halfLifeMs: 1000,
      flushDelayMs: 0,
      log: (message) => {
        logs.push(message);
      },
    });

    await store.ready();

    expect(store.getCurrentScore("src/config.ts", Date.now())).toBe(0);
    expect(logs[0]).toContain("Failed to restore frecency cache");

    store.recordOpen("src/config.ts", { now: Date.now(), weight: 2 });
    await store.flush();

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly records: Record<string, unknown>;
    };

    expect(persisted.records["src/config.ts"]).toBeDefined();

    store.dispose();
  });
});

function createPersistence(
  overrides: Partial<FrecencyStorePersistence> = {},
): FrecencyStorePersistence {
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
