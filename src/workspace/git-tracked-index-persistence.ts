import { promises as fs } from "node:fs";
import * as path from "node:path";

const DEFAULT_FLUSH_DELAY_MS = 250;
const DEFAULT_RETRY_DELAYS_MS = [1_000, 5_000, 30_000] as const;

export interface GitTrackedIndexPersistenceFileSystem {
  readonly mkdir: (directoryPath: string) => Promise<void>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly writeFile: (filePath: string, contents: string) => Promise<void>;
}

interface GitTrackedIndexPersistenceOptions {
  readonly fileSystem?: GitTrackedIndexPersistenceFileSystem;
  readonly flushDelayMs?: number;
  readonly log?: (message: string) => void;
  readonly retryDelaysMs?: readonly number[];
}

const NODE_FILE_SYSTEM: GitTrackedIndexPersistenceFileSystem = {
  mkdir: async (directoryPath) => {
    await fs.mkdir(directoryPath, { recursive: true });
  },
  rename: async (oldPath, newPath) => {
    await fs.rename(oldPath, newPath);
  },
  writeFile: async (filePath, contents) => {
    await fs.writeFile(filePath, contents, "utf8");
  },
};

/**
 * Persists only the newest desired Git snapshot while preserving revision order
 * across writes that are already in flight.
 */
export class GitTrackedIndexPersistence {
  private desiredRevision = 0;
  private persistedRevision = 0;
  private createDesiredContents: (() => string) | undefined;
  private flushPromise = Promise.resolve();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryCount = 0;
  private isDisposed = false;
  private readonly fileSystem: GitTrackedIndexPersistenceFileSystem;
  private readonly flushDelayMs: number;
  private readonly log?: (message: string) => void;
  private readonly retryDelaysMs: readonly number[];

  constructor(
    private readonly filePath: string,
    options: GitTrackedIndexPersistenceOptions = {},
  ) {
    this.fileSystem = options.fileSystem ?? NODE_FILE_SYSTEM;
    this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
    this.log = options.log;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  schedulePersist(createContents: () => string): void {
    if (this.isDisposed) {
      return;
    }

    this.createDesiredContents = createContents;
    this.desiredRevision += 1;
    this.retryCount = 0;
    this.clearRetryTimer();
    this.scheduleFlush(this.flushDelayMs);
  }

  async flush(): Promise<void> {
    this.clearFlushTimer();
    this.clearRetryTimer();

    const flush = (): Promise<void> => this.flushUntilClean();

    this.flushPromise = this.flushPromise.then(flush, flush);
    await this.flushPromise;
  }

  dispose(): void {
    this.isDisposed = true;
    this.clearFlushTimer();
    this.clearRetryTimer();
    void this.flush().catch(() => undefined);
  }

  private async flushUntilClean(): Promise<void> {
    while (this.hasPendingChanges()) {
      const revision = this.desiredRevision;
      const createContents = this.createDesiredContents;

      if (!createContents) {
        return;
      }

      const temporaryFilePath = `${this.filePath}.${process.pid}.${revision}.tmp`;

      try {
        const contents = createContents();

        await this.fileSystem.mkdir(path.dirname(this.filePath));
        await this.fileSystem.writeFile(temporaryFilePath, contents);
        await this.fileSystem.rename(temporaryFilePath, this.filePath);
      } catch (error) {
        this.log?.(`Failed to persist Git state cache: ${toErrorMessage(error)}`);
        this.scheduleRetry();
        throw error;
      }

      this.persistedRevision = revision;
      this.retryCount = 0;
    }

    this.clearFlushTimer();
    this.clearRetryTimer();
  }

  private scheduleFlush(delayMs: number): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }

    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch(() => undefined);
    }, delayMs);
  }

  private scheduleRetry(): void {
    if (this.isDisposed || this.flushTimer || this.retryTimer) {
      return;
    }

    const retryDelayMs = this.retryDelaysMs[this.retryCount];

    if (retryDelayMs === undefined) {
      return;
    }

    this.retryCount += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.flush().catch(() => undefined);
    }, retryDelayMs);
  }

  private clearFlushTimer(): void {
    if (!this.flushTimer) {
      return;
    }

    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  private clearRetryTimer(): void {
    if (!this.retryTimer) {
      return;
    }

    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private hasPendingChanges(): boolean {
    return this.desiredRevision > this.persistedRevision;
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
