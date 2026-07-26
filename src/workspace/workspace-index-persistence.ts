import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { WorkspaceIndexConfig } from "../config/schema";
import {
  createIndexedRootFromFilePaths,
  createWorkspaceFolderIndexSnapshot,
  type IndexedDirectoryNode,
  type WorkspaceFolderIndexSnapshot,
} from "./workspace-index-snapshot";

const CACHE_VERSION = 5;
const DEFAULT_FLUSH_DELAY_MS = 1500;
const DEFAULT_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_EXPONENT = 5;

type PersistedIgnoredFileMode = boolean | "matching";

interface PersistedWorkspaceIndexSnapshot {
  readonly version: number;
  readonly persistedAt: number;
  readonly config: WorkspaceIndexConfig;
  readonly includeIgnoredFiles: PersistedIgnoredFileMode;
  readonly workspaceFolders: readonly PersistedWorkspaceFolderSnapshot[];
}

interface PersistedWorkspaceFolderSnapshot {
  readonly workspaceFolderPath: string;
  readonly isTruncated: boolean;
  readonly relativePaths: readonly string[];
}

interface LoadedWorkspaceIndexSnapshot {
  readonly persistedAt: number;
  readonly snapshots: readonly WorkspaceFolderIndexSnapshot[];
}

interface PendingWorkspaceIndexSnapshot {
  readonly config: WorkspaceIndexConfig;
  readonly includeIgnoredFiles: PersistedIgnoredFileMode;
  readonly persistedAt: number;
  readonly snapshots: readonly WorkspaceFolderIndexSnapshot[];
}

export interface WorkspaceIndexPersistenceFileSystem {
  readonly mkdir: (directoryPath: string) => Promise<void>;
  readonly readFile: (filePath: string) => Promise<string>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly writeFile: (filePath: string, contents: string) => Promise<void>;
}

const NODE_WORKSPACE_INDEX_PERSISTENCE_FILE_SYSTEM: WorkspaceIndexPersistenceFileSystem = {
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

export class WorkspaceIndexPersistence implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<number>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushPromise: Promise<number | undefined> = Promise.resolve(undefined);
  private desiredSnapshot: PendingWorkspaceIndexSnapshot | undefined;
  private desiredSignature: string | undefined;
  private pendingSnapshot: PendingWorkspaceIndexSnapshot | undefined;
  private pendingSignature: string | undefined;
  private inFlightSignature: string | undefined;
  private lastPersistedAt: number | undefined;
  private lastPersistedSignature: string | undefined;
  private persistenceStateRevision = 0;
  private retryAttempt = 0;
  private isDisposed = false;

  constructor(
    private readonly filePath: string | undefined,
    private readonly log?: (message: string) => void,
    private readonly flushDelayMs = DEFAULT_FLUSH_DELAY_MS,
    private readonly fileSystem: WorkspaceIndexPersistenceFileSystem = NODE_WORKSPACE_INDEX_PERSISTENCE_FILE_SYSTEM,
    private readonly retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  ) {}

  readonly onDidPersist = this.emitter.event;

  async load(
    config: WorkspaceIndexConfig,
    workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined,
    includeIgnoredFiles: PersistedIgnoredFileMode,
  ): Promise<LoadedWorkspaceIndexSnapshot | undefined> {
    if (!this.filePath || !workspaceFolders?.length) {
      return undefined;
    }

    const stateRevisionAtLoadStart = this.persistenceStateRevision;

    try {
      const contents = await this.fileSystem.readFile(this.filePath);
      const parsed = JSON.parse(contents) as PersistedWorkspaceIndexSnapshot;

      if (
        !isPersistedWorkspaceIndexSnapshot(parsed) ||
        !isMatchingConfig(parsed.config, config) ||
        parsed.includeIgnoredFiles !== includeIgnoredFiles
      ) {
        return undefined;
      }

      const foldersByPath = new Map(
        workspaceFolders.map((folder) => [folder.uri.fsPath, folder] as const),
      );
      const snapshots = parsed.workspaceFolders
        .map((persistedFolder) => {
          const folder = foldersByPath.get(persistedFolder.workspaceFolderPath);

          if (!folder) {
            return undefined;
          }

          return createWorkspaceFolderIndexSnapshot(
            folder,
            createIndexedRootFromFilePaths(folder.uri, persistedFolder.relativePaths),
            persistedFolder.isTruncated,
          );
        })
        .filter(isDefined);

      if (!snapshots.length) {
        return undefined;
      }

      const signature = computeWorkspaceSnapshotSignature(
        snapshots,
        parsed.config,
        parsed.includeIgnoredFiles,
      );

      if (this.persistenceStateRevision === stateRevisionAtLoadStart) {
        this.lastPersistedAt = parsed.persistedAt;
        this.lastPersistedSignature = signature;
      }

      return {
        persistedAt: parsed.persistedAt,
        snapshots,
      };
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      if (nodeError?.code !== "ENOENT") {
        this.log?.(`Failed to restore workspace index cache: ${toErrorMessage(error)}`);
      }

      return undefined;
    }
  }

  schedulePersist(
    config: WorkspaceIndexConfig,
    snapshots: readonly WorkspaceFolderIndexSnapshot[],
    includeIgnoredFiles: PersistedIgnoredFileMode,
  ): void {
    if (!this.filePath) {
      return;
    }

    this.persistenceStateRevision += 1;

    const signature = computeWorkspaceSnapshotSignature(snapshots, config, includeIgnoredFiles);
    const desiredSnapshot: PendingWorkspaceIndexSnapshot = {
      persistedAt: Date.now(),
      includeIgnoredFiles,
      config: {
        fileGlob: config.fileGlob,
        excludedDirectories: [...config.excludedDirectories],
        maxFileCount: config.maxFileCount,
      },
      snapshots: [...snapshots],
    };

    this.desiredSnapshot = desiredSnapshot;
    this.desiredSignature = signature;

    if (signature === this.lastPersistedSignature && !this.inFlightSignature) {
      this.clearPendingWrite();
      this.desiredSnapshot = undefined;
      this.desiredSignature = undefined;
      return;
    }

    if (signature === this.inFlightSignature) {
      this.clearPendingWrite();
      return;
    }

    if (signature === this.pendingSignature) {
      this.scheduleFlush();
      return;
    }

    this.pendingSignature = signature;
    this.pendingSnapshot = desiredSnapshot;
    this.scheduleFlush();
  }

  async flush(): Promise<number | undefined> {
    this.clearFlushTimer();
    this.flushPromise = this.flushPromise.then(
      () => this.flushNow(),
      () => this.flushNow(),
    );
    return this.flushPromise;
  }

  getPendingSignature(): string | undefined {
    return this.pendingSignature ?? this.inFlightSignature;
  }

  dispose(): void {
    this.isDisposed = true;
    this.clearFlushTimer();

    this.emitter.dispose();
    void this.flush();
  }

  private async flushNow(): Promise<number | undefined> {
    if (!this.filePath) {
      return this.lastPersistedAt;
    }

    while (this.pendingSnapshot && this.pendingSignature) {
      const snapshot = this.pendingSnapshot;
      const signature = this.pendingSignature;

      this.pendingSnapshot = undefined;
      this.pendingSignature = undefined;
      this.inFlightSignature = signature;

      try {
        const persistedSnapshot: PersistedWorkspaceIndexSnapshot = {
          version: CACHE_VERSION,
          persistedAt: snapshot.persistedAt,
          includeIgnoredFiles: snapshot.includeIgnoredFiles,
          config: snapshot.config,
          workspaceFolders: snapshot.snapshots.map(serializeWorkspaceFolderSnapshot),
        };
        const temporaryFilePath = `${this.filePath}.${process.pid}.${snapshot.persistedAt}.tmp`;

        await this.fileSystem.mkdir(path.dirname(this.filePath));
        await this.fileSystem.writeFile(temporaryFilePath, JSON.stringify(persistedSnapshot));
        await this.fileSystem.rename(temporaryFilePath, this.filePath);
        this.persistenceStateRevision += 1;
        this.lastPersistedAt = snapshot.persistedAt;
        this.lastPersistedSignature = signature;
        this.retryAttempt = 0;
        this.emitter.fire(this.lastPersistedAt);
      } catch (error) {
        this.log?.(`Failed to persist workspace index cache: ${toErrorMessage(error)}`);
        this.inFlightSignature = undefined;
        this.restoreDesiredWrite(snapshot, signature);
        this.scheduleRetry();
        return this.lastPersistedAt;
      }

      this.inFlightSignature = undefined;

      if (this.desiredSignature === this.lastPersistedSignature) {
        this.pendingSnapshot = undefined;
        this.pendingSignature = undefined;
        this.desiredSnapshot = undefined;
        this.desiredSignature = undefined;
      } else if (this.desiredSnapshot && this.desiredSignature) {
        this.pendingSnapshot = this.desiredSnapshot;
        this.pendingSignature = this.desiredSignature;
      }
    }

    this.clearFlushTimer();
    return this.lastPersistedAt;
  }

  private scheduleFlush(): void {
    if (this.isDisposed) {
      return;
    }

    this.clearFlushTimer();
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, this.flushDelayMs);
  }

  private scheduleRetry(): void {
    if (this.isDisposed) {
      return;
    }

    this.clearFlushTimer();

    const exponentialDelay =
      Math.max(0, this.retryDelayMs) * 2 ** Math.min(this.retryAttempt, MAX_RETRY_EXPONENT);
    const delay = Math.min(exponentialDelay, MAX_RETRY_DELAY_MS);

    this.retryAttempt += 1;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, delay);
  }

  private clearPendingWrite(): void {
    this.pendingSnapshot = undefined;
    this.pendingSignature = undefined;
    this.clearFlushTimer();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private restoreDesiredWrite(
    fallbackSnapshot: PendingWorkspaceIndexSnapshot,
    fallbackSignature: string,
  ): void {
    this.pendingSnapshot = this.desiredSnapshot ?? fallbackSnapshot;
    this.pendingSignature = this.desiredSignature ?? fallbackSignature;
  }
}

function computeWorkspaceSnapshotSignature(
  snapshots: readonly WorkspaceFolderIndexSnapshot[],
  config: WorkspaceIndexConfig,
  includeIgnoredFiles: PersistedIgnoredFileMode,
): string {
  const configSignature = JSON.stringify({
    fileGlob: config.fileGlob,
    excludedDirectories: config.excludedDirectories,
    maxFileCount: config.maxFileCount,
    includeIgnoredFiles,
  });
  const snapshotSignature = snapshots
    .map(
      (snapshot) =>
        `${snapshot.workspaceFolderPath}:${snapshot.isTruncated ? 1 : 0}:${snapshot.root.fingerprint}`,
    )
    .sort((left, right) => left.localeCompare(right))
    .join("|");

  return `${configSignature}|${snapshotSignature}`;
}

function serializeWorkspaceFolderSnapshot(
  snapshot: WorkspaceFolderIndexSnapshot,
): PersistedWorkspaceFolderSnapshot {
  return {
    workspaceFolderPath: snapshot.workspaceFolderPath,
    isTruncated: snapshot.isTruncated,
    relativePaths: collectRelativeFilePaths(snapshot.root),
  };
}

function collectRelativeFilePaths(root: IndexedDirectoryNode): readonly string[] {
  const relativePaths: string[] = [];
  const pendingDirectories = [root];

  while (pendingDirectories.length) {
    const directory = pendingDirectories.pop();

    if (!directory) {
      continue;
    }

    for (const file of directory.files.values()) {
      relativePaths.push(file.relativePath);
    }

    for (const child of directory.directories.values()) {
      pendingDirectories.push(child);
    }
  }

  return relativePaths;
}

function isPersistedWorkspaceIndexSnapshot(
  value: unknown,
): value is PersistedWorkspaceIndexSnapshot {
  if (!value || typeof value !== "object") {
    return false;
  }

  const snapshot = value as Partial<PersistedWorkspaceIndexSnapshot>;

  return (
    snapshot.version === CACHE_VERSION &&
    typeof snapshot.persistedAt === "number" &&
    (typeof snapshot.includeIgnoredFiles === "boolean" ||
      snapshot.includeIgnoredFiles === "matching") &&
    isWorkspaceIndexConfig(snapshot.config) &&
    Array.isArray(snapshot.workspaceFolders) &&
    snapshot.workspaceFolders.every(isPersistedWorkspaceFolderSnapshot)
  );
}

function isPersistedWorkspaceFolderSnapshot(
  value: unknown,
): value is PersistedWorkspaceFolderSnapshot {
  if (!value || typeof value !== "object") {
    return false;
  }

  const snapshot = value as Partial<PersistedWorkspaceFolderSnapshot>;

  return (
    typeof snapshot.workspaceFolderPath === "string" &&
    typeof snapshot.isTruncated === "boolean" &&
    Array.isArray(snapshot.relativePaths) &&
    snapshot.relativePaths.every((relativePath) => typeof relativePath === "string")
  );
}

function isWorkspaceIndexConfig(value: unknown): value is WorkspaceIndexConfig {
  if (!value || typeof value !== "object") {
    return false;
  }

  const config = value as Partial<WorkspaceIndexConfig>;

  return (
    typeof config.fileGlob === "string" &&
    Array.isArray(config.excludedDirectories) &&
    typeof config.maxFileCount === "number"
  );
}

function isMatchingConfig(left: WorkspaceIndexConfig, right: WorkspaceIndexConfig): boolean {
  return (
    left.fileGlob === right.fileGlob &&
    left.maxFileCount === right.maxFileCount &&
    left.excludedDirectories.length === right.excludedDirectories.length &&
    left.excludedDirectories.every((segment, index) => segment === right.excludedDirectories[index])
  );
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
