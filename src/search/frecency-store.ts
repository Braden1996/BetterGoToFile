import { promises as fs } from "node:fs";
import * as path from "node:path";

interface FrecencyRecord {
  readonly score: number;
  readonly referenceTime: number;
  readonly lastAccessed: number;
  readonly accessCount: number;
}

interface FrecencyRecordSnapshot {
  readonly accessCount: number;
  readonly currentScore: number;
  readonly identityPath: string;
  readonly lastAccessed: number;
}

interface FrecencySnapshot {
  readonly version: 1;
  readonly halfLifeMs: number;
  readonly records: Record<string, FrecencyRecord>;
}

interface FrecencyStoreOptions {
  readonly halfLifeMs?: number;
  readonly flushDelayMs?: number;
  readonly log?: (message: string) => void;
  readonly maxRecords?: number;
  readonly retryDelayMs?: number;
}

interface RecordOpenOptions {
  readonly now?: number;
  readonly weight?: number;
}

export interface FrecencyStorePersistence {
  readonly mkdir: (directoryPath: string) => Promise<void>;
  readonly readFile: (filePath: string) => Promise<string>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly writeFile: (filePath: string, contents: string) => Promise<void>;
}

const DEFAULT_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_FLUSH_DELAY_MS = 1500;
const DEFAULT_MAX_RECORDS = 20000;
const DEFAULT_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_EXPONENT = 5;
const MIN_PERSISTED_SCORE = 0.05;
const NODE_FRECENCY_STORE_PERSISTENCE: FrecencyStorePersistence = {
  mkdir: async (directoryPath) => {
    await fs.mkdir(directoryPath, { recursive: true });
  },
  readFile: async (filePath) => fs.readFile(filePath, "utf8"),
  rename: async (oldPath, newPath) => {
    await fs.rename(oldPath, newPath);
  },
  writeFile: async (filePath, contents) => {
    await fs.writeFile(filePath, contents, "utf8");
  },
};

export class FrecencyStore {
  private halfLifeMs: number;
  private flushDelayMs: number;
  private log?: (message: string) => void;
  private maxRecords: number;
  private retryDelayMs: number;
  private readonly records = new Map<string, FrecencyRecord>();
  private readonly readyPromise: Promise<void>;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushPromise = Promise.resolve();
  private mutationRevision = 0;
  private persistedRevision = 0;
  private retryAttempt = 0;
  private isDisposed = false;

  constructor(
    private readonly filePath?: string,
    options: FrecencyStoreOptions = {},
    private readonly persistence: FrecencyStorePersistence = NODE_FRECENCY_STORE_PERSISTENCE,
  ) {
    this.halfLifeMs = options.halfLifeMs ?? DEFAULT_HALF_LIFE_MS;
    this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
    this.log = options.log;
    this.maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.readyPromise = this.load();
  }

  async ready(): Promise<void> {
    await this.readyPromise;
  }

  updateOptions(options: FrecencyStoreOptions = {}): void {
    this.halfLifeMs = options.halfLifeMs ?? DEFAULT_HALF_LIFE_MS;
    this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
    this.log = options.log;
    this.maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }

    if (this.hasPendingChanges()) {
      this.scheduleFlush();
    }
  }

  getCurrentScore(relativePath: string, now = Date.now()): number {
    const record = this.records.get(relativePath);

    if (!record) {
      return 0;
    }

    return decayFrecencyScore(record, now, this.halfLifeMs);
  }

  getRecordsSnapshot(now = Date.now()): readonly FrecencyRecordSnapshot[] {
    return [...this.records]
      .map(([identityPath, record]) => ({
        accessCount: record.accessCount,
        currentScore: decayFrecencyScore(record, now, this.halfLifeMs),
        identityPath,
        lastAccessed: record.lastAccessed,
      }))
      .sort(
        (left, right) =>
          right.lastAccessed - left.lastAccessed ||
          right.currentScore - left.currentScore ||
          left.identityPath.localeCompare(right.identityPath),
      );
  }

  recordOpen(relativePath: string, options: RecordOpenOptions = {}): void {
    const now = options.now ?? Date.now();
    const weight = options.weight ?? 1;
    const existing = this.records.get(relativePath);
    const nextRecord = recordFrecencyAccess(existing, now, this.halfLifeMs, weight);

    this.records.set(relativePath, nextRecord);
    this.mutationRevision += 1;
    this.scheduleFlush();
  }

  async flush(): Promise<void> {
    this.flushPromise = this.flushPromise.then(
      () => this.flushUntilClean(),
      () => this.flushUntilClean(),
    );
    await this.flushPromise;
  }

  dispose(): void {
    this.isDisposed = true;

    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }

    void this.flush().catch(() => undefined);
  }

  private async flushUntilClean(): Promise<void> {
    await this.ready();

    this.clearFlushTimer();

    if (!this.filePath) {
      return;
    }

    while (this.hasPendingChanges()) {
      const revision = this.mutationRevision;
      const now = Date.now();
      const recordsAtSnapshot = new Map(this.records);
      const { snapshot, retainedPaths } = this.createSnapshot(now, recordsAtSnapshot);
      const temporaryFilePath = `${this.filePath}.${process.pid}.${now}.tmp`;

      try {
        await this.persistence.mkdir(path.dirname(this.filePath));
        await this.persistence.writeFile(temporaryFilePath, JSON.stringify(snapshot, null, 2));
        await this.persistence.rename(temporaryFilePath, this.filePath);
      } catch (error) {
        this.log?.(`Failed to persist frecency cache: ${toErrorMessage(error)}`);
        this.scheduleRetry();
        throw error;
      }

      this.retryAttempt = 0;
      this.prunePersistedRecords(recordsAtSnapshot, retainedPaths);
      this.persistedRevision = revision;
    }

    this.clearFlushTimer();
  }

  private async load(): Promise<void> {
    if (!this.filePath) {
      return;
    }

    try {
      const contents = await this.persistence.readFile(this.filePath);
      const parsed = JSON.parse(contents) as FrecencySnapshot;

      if (!isSnapshot(parsed)) {
        return;
      }

      const pendingRecords = new Map(this.records);

      this.records.clear();

      for (const [relativePath, record] of Object.entries(parsed.records)) {
        if (isRecord(record)) {
          this.records.set(relativePath, record);
        }
      }

      for (const [relativePath, pendingRecord] of pendingRecords) {
        const restoredRecord = this.records.get(relativePath);

        this.records.set(
          relativePath,
          restoredRecord
            ? mergeFrecencyRecords(restoredRecord, pendingRecord, this.halfLifeMs)
            : pendingRecord,
        );
      }
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      if (nodeError?.code === "ENOENT") {
        return;
      }

      this.log?.(`Failed to restore frecency cache: ${toErrorMessage(error)}`);
    }
  }

  private scheduleFlush(): void {
    if (!this.filePath || this.isDisposed) {
      return;
    }

    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }

    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch(() => undefined);
    }, this.flushDelayMs);
  }

  private scheduleRetry(): void {
    if (!this.filePath || this.isDisposed) {
      return;
    }

    this.clearFlushTimer();

    const exponentialDelay =
      Math.max(0, this.retryDelayMs) * 2 ** Math.min(this.retryAttempt, MAX_RETRY_EXPONENT);
    const delay = Math.min(exponentialDelay, MAX_RETRY_DELAY_MS);

    this.retryAttempt += 1;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch(() => undefined);
    }, delay);
  }

  private clearFlushTimer(): void {
    if (!this.flushTimer) {
      return;
    }

    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  private hasPendingChanges(): boolean {
    return this.mutationRevision > this.persistedRevision;
  }

  private createSnapshot(
    now: number,
    sourceRecords: ReadonlyMap<string, FrecencyRecord>,
  ): { readonly retainedPaths: ReadonlySet<string>; readonly snapshot: FrecencySnapshot } {
    const scoredEntries = [...sourceRecords.entries()]
      .map(([relativePath, record]) => ({
        relativePath,
        record,
        currentScore: decayFrecencyScore(record, now, this.halfLifeMs),
      }))
      .filter(
        ({ currentScore, record }) =>
          currentScore >= MIN_PERSISTED_SCORE || now - record.lastAccessed < this.halfLifeMs * 4,
      )
      .sort((left, right) => right.currentScore - left.currentScore)
      .slice(0, this.maxRecords);

    const records = Object.fromEntries(
      scoredEntries.map(({ relativePath, record, currentScore }) => [
        relativePath,
        {
          score: currentScore,
          referenceTime: now,
          lastAccessed: record.lastAccessed,
          accessCount: record.accessCount,
        } satisfies FrecencyRecord,
      ]),
    );

    return {
      retainedPaths: new Set(scoredEntries.map(({ relativePath }) => relativePath)),
      snapshot: {
        version: 1,
        halfLifeMs: this.halfLifeMs,
        records,
      },
    };
  }

  private prunePersistedRecords(
    recordsAtSnapshot: ReadonlyMap<string, FrecencyRecord>,
    retainedPaths: ReadonlySet<string>,
  ): void {
    for (const [relativePath, recordAtSnapshot] of recordsAtSnapshot) {
      if (!retainedPaths.has(relativePath) && this.records.get(relativePath) === recordAtSnapshot) {
        this.records.delete(relativePath);
      }
    }
  }
}

function mergeFrecencyRecords(
  restored: FrecencyRecord,
  pending: FrecencyRecord,
  halfLifeMs: number,
): FrecencyRecord {
  const referenceTime = Math.max(restored.referenceTime, pending.referenceTime);

  return {
    score:
      decayFrecencyScore(restored, referenceTime, halfLifeMs) +
      decayFrecencyScore(pending, referenceTime, halfLifeMs),
    referenceTime,
    lastAccessed: Math.max(restored.lastAccessed, pending.lastAccessed),
    accessCount: restored.accessCount + pending.accessCount,
  };
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

export function decayFrecencyScore(
  record: FrecencyRecord,
  now: number,
  halfLifeMs: number,
): number {
  if (record.score <= 0) {
    return 0;
  }

  return record.score * Math.pow(0.5, (now - record.referenceTime) / halfLifeMs);
}

export function recordFrecencyAccess(
  existing: FrecencyRecord | undefined,
  now: number,
  halfLifeMs: number,
  weight: number,
): FrecencyRecord {
  const currentScore = existing ? decayFrecencyScore(existing, now, halfLifeMs) : 0;

  return {
    score: currentScore + weight,
    referenceTime: now,
    lastAccessed: now,
    accessCount: (existing?.accessCount ?? 0) + 1,
  };
}

function isSnapshot(value: unknown): value is FrecencySnapshot {
  if (!value || typeof value !== "object") {
    return false;
  }

  const snapshot = value as Partial<FrecencySnapshot>;

  return (
    snapshot.version === 1 && typeof snapshot.halfLifeMs === "number" && Boolean(snapshot.records)
  );
}

function isRecord(value: unknown): value is FrecencyRecord {
  if (!value || typeof value !== "object") {
    return false;
  }

  const record = value as Partial<FrecencyRecord>;

  return (
    typeof record.score === "number" &&
    typeof record.referenceTime === "number" &&
    typeof record.lastAccessed === "number" &&
    typeof record.accessCount === "number"
  );
}
