import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  collectQuerySelectionForms,
  normalizeFileQuery,
  QUERY_SELECTION_SNAPSHOT_VERSION,
  QuerySelectionStore,
  type QuerySelectionStorePersistence,
} from "../src/search/query-selection-store";

const tempDirectories: string[] = [];

afterEach(async () => {
  while (tempDirectories.length) {
    const directory = tempDirectories.pop();

    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("query selection forms", () => {
  test("normalizes only non-empty file queries", () => {
    expect(normalizeFileQuery("  SRC\\Query   Compiler  ")).toBe("src/query compiler");
    expect(normalizeFileQuery("ＦＯＯ")).toBe("foo");
    expect(normalizeFileQuery(" \n\t ")).toBeUndefined();
  });

  test("records exact, token, and prefix forms within a hard cap", () => {
    const forms = collectQuerySelectionForms(" src/Query-Compiler test ");
    const queries = forms.map(({ query }) => query);

    expect(forms.length <= 12).toBe(true);
    expect(forms[0]).toEqual({ query: "src/query-compiler test", weight: 1 });
    expect(queries).toContain("compiler");
    expect(queries).toContain("query");
    expect(queries).toContain("sr");
    expect(collectQuerySelectionForms("query compiler", 3).length).toBe(3);
  });
});

describe("query selection memory", () => {
  test("scores only the exact normalized query and candidate identity", async () => {
    const store = new QuerySelectionStore(undefined, {
      halfLifeMs: 1000,
      maxFormsPerSelection: 1,
    });

    await store.ready();
    expect(
      store.recordSelection("  Query   Compiler ", "workspace/src/queryCompiler.ts", { now: 0 }),
    ).toEqual(["query compiler"]);
    expect(store.getScore("QUERY COMPILER", "workspace/src/queryCompiler.ts", 0)).toBe(1);
    expect(store.getScore("query", "workspace/src/queryCompiler.ts", 0)).toBe(0);
    expect(store.getScore("query compiler", "workspace/src/other.ts", 0)).toBe(0);
    expect(store.getScore("", "workspace/src/queryCompiler.ts", 0)).toBe(0);

    store.dispose();
  });

  test("learns bounded prefix and token queries at lower weights", async () => {
    const store = new QuerySelectionStore(undefined, { halfLifeMs: 1000 });

    await store.ready();
    const recordedForms = store.recordSelection(
      "query compiler",
      "workspace/src/queryCompiler.ts",
      { now: 0 },
    );

    expect(recordedForms.length <= 12).toBe(true);
    expect(store.getScore("query compiler", "workspace/src/queryCompiler.ts", 0)).toBe(1);
    expect(store.getScore("compiler", "workspace/src/queryCompiler.ts", 0)).toBeCloseTo(0.72, 5);
    expect(store.getScore("qu", "workspace/src/queryCompiler.ts", 0)).toBeCloseTo(0.55, 5);

    store.dispose();
  });

  test("applies exponential time decay", async () => {
    const store = new QuerySelectionStore(undefined, {
      halfLifeMs: 1000,
      maxFormsPerSelection: 1,
    });

    await store.ready();
    store.recordSelection("query", "workspace/src/query.ts", { now: 100, weight: 4 });

    expect(store.getScore("query", "workspace/src/query.ts", 1100)).toBeCloseTo(2, 5);
    expect(store.getScore("query", "workspace/src/query.ts", 2100)).toBeCloseTo(1, 5);

    store.dispose();
  });

  test("returns an immutable score snapshot for one picker revision", async () => {
    const store = new QuerySelectionStore(undefined, {
      halfLifeMs: 1000,
      maxFormsPerSelection: 1,
    });

    await store.ready();
    store.recordSelection("query", "candidate", { now: 0 });

    const revisionScores = store.getScores("query", 0);

    store.recordSelection("query", "candidate", { now: 0 });

    expect(revisionScores.get("candidate")).toBe(1);
    expect(store.getScore("query", "candidate", 0)).toBe(2);

    store.dispose();
  });

  test("bounds candidates per query with deterministic tie eviction", async () => {
    const store = new QuerySelectionStore(undefined, {
      maxCandidatesPerQuery: 2,
      maxFormsPerSelection: 1,
      maxRecords: 10,
    });

    await store.ready();
    store.recordSelection("query", "candidate-c", { now: 100 });
    store.recordSelection("query", "candidate-b", { now: 100 });
    store.recordSelection("query", "candidate-a", { now: 100 });

    expect(store.recordCount).toBe(2);
    expect([...store.getScores("query", 100).keys()].sort()).toEqual([
      "candidate-a",
      "candidate-b",
    ]);
    expect(store.getScore("query", "candidate-c", 100)).toBe(0);

    store.dispose();
  });

  test("bounds total associations with deterministic tie eviction", async () => {
    const store = new QuerySelectionStore(undefined, {
      maxCandidatesPerQuery: 8,
      maxFormsPerSelection: 1,
      maxRecords: 2,
    });

    await store.ready();
    store.recordSelection("query-c", "candidate", { now: 100 });
    store.recordSelection("query-a", "candidate", { now: 100 });
    store.recordSelection("query-b", "candidate", { now: 100 });

    expect(store.recordCount).toBe(2);
    expect(store.getScore("query-a", "candidate", 100)).toBe(1);
    expect(store.getScore("query-b", "candidate", 100)).toBe(1);
    expect(store.getScore("query-c", "candidate", 100)).toBe(0);

    store.dispose();
  });

  test("ignores empty queries, identities, and invalid weights", async () => {
    const store = new QuerySelectionStore();

    await store.ready();

    expect(store.recordSelection("", "candidate")).toEqual([]);
    expect(store.recordSelection("query", "  ")).toEqual([]);
    expect(store.recordSelection("query", "candidate", { weight: 0 })).toEqual([]);
    expect(store.recordSelection("query", "candidate", { weight: Number.NaN })).toEqual([]);
    expect(
      store.recordSelection("query", "candidate", { weight: Number.POSITIVE_INFINITY }),
    ).toEqual([]);
    expect(store.recordCount).toBe(0);

    store.dispose();
  });

  test("pins exact query associations without leaking into learned forms", async () => {
    const store = new QuerySelectionStore(undefined, {
      halfLifeMs: 1000,
      maxFormsPerSelection: 1,
    });

    await store.ready();
    store.recordSelection("query compiler", "workspace/src/queryCompiler.ts", { now: 0 });

    expect(
      store.setRankingPreferencePinned("query compiler", "workspace/src/queryCompiler.ts", true, 0),
    ).toBe(true);
    expect(store.getScore("query compiler", "workspace/src/queryCompiler.ts", 1_000_000)).toBe(
      10_000,
    );
    expect(store.getScore("query", "workspace/src/queryCompiler.ts", 1_000_000)).toBe(0);
    expect(store.listRankingPreferences(0)[0]?.pinned).toBe(true);

    expect(
      store.setRankingPreferencePinned(
        "query compiler",
        "workspace/src/queryCompiler.ts",
        false,
        0,
      ),
    ).toBe(true);
    expect(store.getScore("query compiler", "workspace/src/queryCompiler.ts", 1000)).toBeCloseTo(
      0.5,
      5,
    );

    store.dispose();
  });

  test("removes one preference or resets all learning deterministically", async () => {
    const store = new QuerySelectionStore(undefined, { maxFormsPerSelection: 1 });

    await store.ready();
    store.recordSelection("alpha", "candidate-a", { now: 1 });
    store.setRankingPreferencePinned("beta", "candidate-b", true, 2);

    expect(store.listRankingPreferences(2).map(({ query }) => query)).toEqual(["beta", "alpha"]);
    expect(store.removeRankingPreference("alpha", "candidate-a")).toBe(true);
    expect(store.removeRankingPreference("alpha", "candidate-a")).toBe(false);
    expect(store.recordCount).toBe(1);
    expect(store.resetRankingPreferences()).toBe(1);
    expect(store.resetRankingPreferences()).toBe(0);
    expect(store.recordCount).toBe(0);

    store.dispose();
  });
});

describe("query selection persistence", () => {
  test("atomically persists a versioned snapshot and restores it", async () => {
    const { directory, filePath } = await createStorePath();
    const writtenPaths: string[] = [];
    const renamedPaths: [string, string][] = [];
    const persistence = createPersistence({
      rename: async (oldPath, newPath) => {
        renamedPaths.push([oldPath, newPath]);
        await rename(oldPath, newPath);
      },
      writeFile: async (targetPath, contents) => {
        writtenPaths.push(targetPath);
        await writeFile(targetPath, contents, "utf8");
      },
    });
    const now = Date.now();
    const store = new QuerySelectionStore(
      filePath,
      {
        flushDelayMs: 60_000,
        halfLifeMs: 60_000,
        maxFormsPerSelection: 1,
      },
      persistence,
    );

    tempDirectories.push(directory);
    await store.ready();
    store.recordSelection("Query Compiler", "workspace/src/queryCompiler.ts", { now, weight: 2 });
    await store.flush();

    const snapshot = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly records: readonly { readonly candidateIdentity: string; readonly query: string }[];
      readonly version: number;
    };

    expect(snapshot.version).toBe(QUERY_SELECTION_SNAPSHOT_VERSION);
    expect(snapshot.records.length).toBe(1);
    expect(snapshot.records[0]?.query).toBe("query compiler");
    expect(snapshot.records[0]?.candidateIdentity).toBe("workspace/src/queryCompiler.ts");
    expect(writtenPaths.length).toBe(1);
    expect(writtenPaths[0] === filePath).toBe(false);
    expect(renamedPaths).toEqual([[writtenPaths[0] ?? "", filePath]]);

    const reloaded = new QuerySelectionStore(filePath, {
      flushDelayMs: 60_000,
      halfLifeMs: 60_000,
      maxFormsPerSelection: 1,
    });

    await reloaded.ready();
    expect(
      reloaded.getScore("query compiler", "workspace/src/queryCompiler.ts", Date.now()),
    ).toBeGreaterThan(1.9);

    reloaded.dispose();
    store.dispose();
  });

  test("persists pins and migrates version-one records", async () => {
    const { directory, filePath } = await createStorePath();
    const now = Date.now();

    tempDirectories.push(directory);
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        halfLifeMs: 60_000,
        records: [
          {
            query: "legacy",
            candidateIdentity: "legacy-candidate",
            score: 2,
            referenceTime: now,
            lastSelected: now,
            selectionCount: 1,
          },
        ],
      }),
      "utf8",
    );

    const store = new QuerySelectionStore(filePath, {
      flushDelayMs: 60_000,
      halfLifeMs: 60_000,
      maxFormsPerSelection: 1,
    });

    await store.ready();
    expect(store.getScore("legacy", "legacy-candidate", now)).toBe(2);
    store.setRankingPreferencePinned("legacy", "legacy-candidate", true, now);
    await store.flush();

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      readonly records: readonly { readonly pinned?: boolean }[];
      readonly version: number;
    };

    expect(persisted.version).toBe(QUERY_SELECTION_SNAPSHOT_VERSION);
    expect(persisted.records[0]?.pinned).toBe(true);

    const reloaded = new QuerySelectionStore(filePath, {
      halfLifeMs: 60_000,
      maxFormsPerSelection: 1,
    });

    await reloaded.ready();
    expect(reloaded.getScore("legacy", "legacy-candidate", now + 1_000_000)).toBe(10_000);

    reloaded.dispose();
    store.dispose();
  });

  test("merges selections recorded while persistence is loading", async () => {
    const { directory, filePath } = await createStorePath();
    const now = Date.now();
    const releaseRead = createDeferred();

    tempDirectories.push(directory);
    await writeFile(
      filePath,
      JSON.stringify({
        version: QUERY_SELECTION_SNAPSHOT_VERSION,
        halfLifeMs: 60_000,
        records: [
          {
            query: "query",
            candidateIdentity: "candidate",
            score: 2,
            referenceTime: now,
            lastSelected: now,
            selectionCount: 1,
          },
        ],
      }),
      "utf8",
    );

    const persistence = createPersistence({
      readFile: async (targetPath) => {
        await releaseRead.promise;
        return readFile(targetPath, "utf8");
      },
    });
    const store = new QuerySelectionStore(
      filePath,
      {
        flushDelayMs: 60_000,
        halfLifeMs: 60_000,
        maxFormsPerSelection: 1,
      },
      persistence,
    );

    store.recordSelection("query", "candidate", { now, weight: 3 });
    releaseRead.resolve();
    await store.ready();

    expect(store.getScore("query", "candidate", now)).toBeCloseTo(5, 5);
    await store.flush();
    store.dispose();
  });

  test("skips malformed records without losing selections made during a delayed restore", async () => {
    const { directory, filePath } = await createStorePath();
    const now = Date.now();
    const releaseRead = createDeferred();

    tempDirectories.push(directory);
    await writeFile(
      filePath,
      JSON.stringify({
        version: QUERY_SELECTION_SNAPSHOT_VERSION,
        halfLifeMs: 60_000,
        records: [
          null,
          { query: 5, candidateIdentity: "invalid" },
          {
            query: "persisted",
            candidateIdentity: "persisted-candidate",
            score: 2,
            referenceTime: now,
            lastSelected: now,
            selectionCount: 1,
          },
        ],
      }),
      "utf8",
    );

    const store = new QuerySelectionStore(
      filePath,
      {
        flushDelayMs: 60_000,
        halfLifeMs: 60_000,
        maxFormsPerSelection: 1,
      },
      createPersistence({
        readFile: async (targetPath) => {
          await releaseRead.promise;
          return readFile(targetPath, "utf8");
        },
      }),
    );

    store.recordSelection("pending", "pending-candidate", { now, weight: 3 });
    releaseRead.resolve();
    await store.ready();

    expect(store.getScore("persisted", "persisted-candidate", now)).toBeCloseTo(2, 5);
    expect(store.getScore("pending", "pending-candidate", now)).toBeCloseTo(3, 5);
    expect(store.recordCount).toBe(2);

    store.dispose();
  });

  test("coalesces debounced writes", async () => {
    const { directory, filePath } = await createStorePath();
    let renameCount = 0;
    const persistence = createPersistence({
      rename: async (oldPath, newPath) => {
        renameCount += 1;
        await rename(oldPath, newPath);
      },
    });
    const store = new QuerySelectionStore(
      filePath,
      {
        flushDelayMs: 5,
        maxFormsPerSelection: 1,
      },
      persistence,
    );

    tempDirectories.push(directory);
    await store.ready();
    store.recordSelection("a", "candidate-a");
    store.recordSelection("b", "candidate-b");
    store.recordSelection("c", "candidate-c");

    await wait(30);
    await store.flush();

    expect(renameCount).toBe(1);
    store.dispose();
  });

  test("retries a transient atomic rename failure", async () => {
    const { directory, filePath } = await createStorePath();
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
    const store = new QuerySelectionStore(
      filePath,
      {
        flushDelayMs: 60_000,
        maxFormsPerSelection: 1,
        retryDelayMs: 0,
      },
      persistence,
    );

    tempDirectories.push(directory);
    await store.ready();
    store.recordSelection("query", "candidate");

    let flushError: unknown;

    try {
      await store.flush();
    } catch (error) {
      flushError = error;
    }

    expect(flushError instanceof Error).toBe(true);

    if (!(flushError instanceof Error)) {
      throw new Error("Expected the initial flush to fail.");
    }

    expect(flushError.message).toBe("injected rename failure");
    await retrySucceeded.promise;
    await store.flush();

    expect(renameCount).toBe(2);
    store.dispose();
  });

  test("recovers gracefully from corrupt or incompatible snapshots", async () => {
    const { directory, filePath } = await createStorePath();
    const logs: string[] = [];

    tempDirectories.push(directory);
    await writeFile(filePath, "{not-json", "utf8");

    const store = new QuerySelectionStore(filePath, {
      flushDelayMs: 60_000,
      log: (message) => {
        logs.push(message);
      },
      maxFormsPerSelection: 1,
    });

    await store.ready();
    expect(store.recordCount).toBe(0);
    expect(logs[0]).toContain("Failed to restore query selection memory");

    store.recordSelection("query", "candidate");
    await store.flush();
    expect(store.getScore("query", "candidate")).toBeGreaterThan(0);

    store.dispose();
  });
});

async function createStorePath(): Promise<{
  readonly directory: string;
  readonly filePath: string;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-query-selection-"));

  return {
    directory,
    filePath: path.join(directory, "query-selection.json"),
  };
}

function createPersistence(
  overrides: Partial<QuerySelectionStorePersistence> = {},
): QuerySelectionStorePersistence {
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

async function wait(delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}
