import * as path from "node:path";
import * as vscode from "vscode";
import type { WorkspaceIndexConfig } from "../config/schema";
import { defaultSort, type FileEntry } from "./file-entry";
import {
  collectWorkspaceIndexRefreshRequestsForFlush,
  createWorkspaceIndexWatcherRefreshRequest,
  computeBoundedDebounceDelay,
  computeWorkspaceRelativeRefreshDirectory,
  computeWorkspaceIndexGitPathLimit,
  mergeWorkspaceIndexRefreshRequests,
  removeWorkspaceIndexRefreshRequestsCoveredBy,
  type WorkspaceIndexRefreshRequest,
} from "./index-refresh-plan";
import { createPathGlobMatcher, type PathGlobMatcher } from "./path-glob";
import {
  createEmptyIndexedRoot,
  createIndexedDirectoryNode,
  createIndexedRootFromFilePaths,
  createIndexedFileNode,
  createWorkspaceFolderIndexSnapshot,
  type IndexedDirectoryNode,
  getIndexedDirectory,
  collectIndexedFileEntries,
  removeIndexedDirectories,
  replaceIndexedDirectory,
  type WorkspaceFolderIndexSnapshot,
} from "./workspace-index-snapshot";
import { loadWorkspaceFilePathsFromGit, resolveRepoRootIfPresent } from "./git-utils";
import { WorkspaceIndexPersistence } from "./workspace-index-persistence";
import {
  collectNestedWorkspaceRootRelativePaths,
  findOwningNestedWorkspaceRoot,
  isOwnedByNestedWorkspaceRoot,
} from "./workspace-root-ownership";
import { normalizePath } from "./workspace-path";

const WATCHER_REFRESH_DEBOUNCE_MS = 200;
const WATCHER_REFRESH_MAX_WAIT_MS = 1000;
const REFRESH_RETRY_BASE_DELAY_MS = 250;
const MAX_REFRESH_RETRY_ATTEMPTS = 4;

export interface WorkspaceFileIndexStatus {
  readonly isIndexing: boolean;
  readonly indexedFileCount: number;
  readonly maxFileCount: number;
  readonly workspaceFolderCount: number;
  readonly isAtFileLimit: boolean;
  readonly currentSource: "empty" | "cache" | "live";
  readonly isRestoringSnapshot: boolean;
  readonly isPersistingSnapshot: boolean;
  readonly lastRefreshStartedAt?: number;
  readonly lastRefreshCompletedAt?: number;
  readonly lastRefreshDurationMs?: number;
  readonly lastRefreshError?: string;
  readonly lastRefreshKind?: "full" | "partial";
  readonly restoredSnapshotAt?: number;
  readonly lastPersistedSnapshotAt?: number;
}

interface ScanBudget {
  remainingFiles: number | undefined;
  didHitLimit: boolean;
}

interface WorkspaceFileIndexOptions {
  readonly includeIgnoredFiles?: boolean | "matching";
  readonly persistenceFilePath?: string;
  readonly log?: (message: string) => void;
  readonly shouldSkipWatcherUri?: (uri: vscode.Uri) => boolean;
}

interface WorkspaceFileIndexUpdateOptions {
  readonly includeIgnoredFiles?: boolean | "matching";
}

interface GitWorkspacePathsResult {
  readonly paths: readonly string[];
  readonly isTruncated: boolean;
}

interface GitWorkspaceFolderTarget {
  readonly repoRootPath: string;
  readonly repoRelativeFolderPath: string;
}

export class WorkspaceFileIndex implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly entriesEmitter = new vscode.EventEmitter<void>();
  private readonly entriesByPath = new Map<string, FileEntry>();
  private readonly indexedUriKeys = new Set<string>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly workspaceSnapshots = new Map<string, WorkspaceFolderIndexSnapshot>();
  private gitWorkspaceFolderTargets = new Map<string, GitWorkspaceFolderTarget>();
  private watcherDisposable: vscode.Disposable | undefined;
  private config: WorkspaceIndexConfig;
  private fileMatcher: PathGlobMatcher;
  private excludedDirectories: ReadonlySet<string>;
  private readonly persistence: WorkspaceIndexPersistence;
  private readonly log?: (message: string) => void;
  private readonly shouldSkipWatcherUri?: (uri: vscode.Uri) => boolean;
  private includeIgnoredFiles: boolean | "matching";
  private refreshQueue: WorkspaceIndexRefreshRequest[] = [];
  private pendingWatcherRefreshes: WorkspaceIndexRefreshRequest[] = [];
  private watcherRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private watcherRefreshStartedAt: number | undefined;
  private refreshRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingRefreshRetryRequests: WorkspaceIndexRefreshRequest[] = [];
  private refreshRetryAttempts = 0;
  private refreshPromise = Promise.resolve();
  private readonly initializationPromise: Promise<void>;
  private isRefreshLoopScheduled = false;
  private sortedEntries: readonly FileEntry[] = [];
  private isRefreshing = false;
  private isMultiRoot = false;
  private isRestoringSnapshot = false;
  private currentSource: "empty" | "cache" | "live" = "empty";
  private lastRefreshStartedAt: number | undefined;
  private lastRefreshCompletedAt: number | undefined;
  private lastRefreshDurationMs: number | undefined;
  private lastRefreshError: string | undefined;
  private lastRefreshKind: "full" | "partial" | undefined;
  private restoredSnapshotAt: number | undefined;
  private lastPersistedSnapshotAt: number | undefined;
  private isAtFileLimit = false;
  private entriesSignature: string | undefined;
  private isDisposed = false;
  private generation = 0;
  private initialReadyResolved = false;
  private readonly initialReadyPromise: Promise<void>;
  private resolveInitialReady!: () => void;

  readonly onDidChange = this.emitter.event;
  readonly onDidChangeEntries = this.entriesEmitter.event;

  constructor(config: WorkspaceIndexConfig, options: WorkspaceFileIndexOptions = {}) {
    this.config = config;
    this.log = options.log;
    this.shouldSkipWatcherUri = options.shouldSkipWatcherUri;
    this.includeIgnoredFiles = options.includeIgnoredFiles ?? false;
    this.fileMatcher = createPathGlobMatcher(config.fileGlob);
    this.excludedDirectories = new Set(config.excludedDirectories);
    this.persistence = new WorkspaceIndexPersistence(options.persistenceFilePath, this.log);
    this.initialReadyPromise = new Promise((resolve) => {
      this.resolveInitialReady = resolve;
    });
    this.watcherDisposable = this.createWatcher();
    this.disposables.push(
      this.persistence,
      this.persistence.onDidPersist((persistedAt) => {
        this.lastPersistedSnapshotAt = persistedAt;
        this.emitter.fire();
      }),
    );
    this.initializationPromise = this.initialize();

    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.generation += 1;
        this.enqueueRefresh({ kind: "full" });
      }),
    );
  }

  async ready(): Promise<void> {
    await this.initialReadyPromise;
  }

  getEntries(): readonly FileEntry[] {
    return this.sortedEntries;
  }

  getEntry(identityPath: string): FileEntry | undefined {
    return this.entriesByPath.get(identityPath);
  }

  getStatus(): WorkspaceFileIndexStatus {
    return {
      isIndexing: this.isRefreshing || this.refreshQueue.length > 0,
      indexedFileCount: this.sortedEntries.length,
      maxFileCount: this.config.maxFileCount,
      workspaceFolderCount: vscode.workspace.workspaceFolders?.length ?? 0,
      isAtFileLimit: this.isAtFileLimit,
      currentSource: this.currentSource,
      isRestoringSnapshot: this.isRestoringSnapshot,
      isPersistingSnapshot: this.persistence.getPendingSignature() !== undefined,
      lastRefreshStartedAt: this.lastRefreshStartedAt,
      lastRefreshCompletedAt: this.lastRefreshCompletedAt,
      lastRefreshDurationMs: this.lastRefreshDurationMs,
      lastRefreshError: this.lastRefreshError,
      lastRefreshKind: this.lastRefreshKind,
      restoredSnapshotAt: this.restoredSnapshotAt,
      lastPersistedSnapshotAt: this.lastPersistedSnapshotAt,
    };
  }

  async refreshNow(): Promise<void> {
    this.enqueueRefresh({ kind: "full" });
    await this.refreshPromise;
  }

  async flush(): Promise<void> {
    await this.initializationPromise;

    while (true) {
      this.flushScheduledRefreshes();

      const activeRefresh = this.refreshPromise;

      await activeRefresh;

      if (
        activeRefresh === this.refreshPromise &&
        this.refreshQueue.length === 0 &&
        this.pendingWatcherRefreshes.length === 0 &&
        !this.watcherRefreshTimer &&
        !this.refreshRetryTimer
      ) {
        break;
      }
    }

    await this.persistence.flush();
  }

  updateConfig(config: WorkspaceIndexConfig, options: WorkspaceFileIndexUpdateOptions = {}): void {
    const includeIgnoredFiles = options.includeIgnoredFiles ?? this.includeIgnoredFiles;

    if (
      isMatchingWorkspaceIndexConfig(this.config, config) &&
      includeIgnoredFiles === this.includeIgnoredFiles
    ) {
      return;
    }

    const shouldRecreateWatcher = config.fileGlob !== this.config.fileGlob;

    this.config = config;
    this.includeIgnoredFiles = includeIgnoredFiles;
    this.generation += 1;
    this.fileMatcher = createPathGlobMatcher(config.fileGlob);
    this.excludedDirectories = new Set(config.excludedDirectories);

    if (shouldRecreateWatcher) {
      this.watcherDisposable?.dispose();
      this.watcherDisposable = this.createWatcher();
    }

    this.enqueueRefresh({ kind: "full" });
  }

  dispose(): void {
    this.isDisposed = true;
    this.generation += 1;
    this.watcherDisposable?.dispose();

    if (this.watcherRefreshTimer) {
      clearTimeout(this.watcherRefreshTimer);
      this.watcherRefreshTimer = undefined;
    }

    if (this.refreshRetryTimer) {
      clearTimeout(this.refreshRetryTimer);
      this.refreshRetryTimer = undefined;
    }

    for (const disposable of this.disposables) {
      disposable.dispose();
    }

    this.emitter.dispose();
    this.entriesEmitter.dispose();
  }

  private enqueueRefresh(request: WorkspaceIndexRefreshRequest): void {
    if (this.isDisposed) {
      return;
    }

    if (request.kind === "full" && this.pendingWatcherRefreshes.length > 0) {
      this.pendingWatcherRefreshes = [];

      if (this.watcherRefreshTimer) {
        clearTimeout(this.watcherRefreshTimer);
        this.watcherRefreshTimer = undefined;
      }

      this.watcherRefreshStartedAt = undefined;
    }

    this.refreshQueue = mergeWorkspaceIndexRefreshRequests(this.refreshQueue, request);
    this.emitter.fire();

    this.ensureRefreshLoop();
  }

  private async drainRefreshQueue(): Promise<void> {
    while (true) {
      const queuedRequest = this.refreshQueue.shift();

      if (!queuedRequest) {
        return;
      }

      const request =
        queuedRequest.kind === "partial"
          ? createWorkspaceIndexWatcherRefreshRequest(
              queuedRequest.workspaceFolderPath,
              queuedRequest.relativeDirectory,
              this.currentSource === "live",
            )
          : queuedRequest;

      if (queuedRequest.kind === "partial" && request.kind === "full") {
        // Before the live source and its Git targets are known, only a full
        // refresh can preserve the producer's inclusion semantics.
        this.refreshQueue = [];
      }

      try {
        await this.runRefresh(request);
        this.markRefreshRetryRequestCompleted(request);
      } catch (error) {
        const message = toErrorMessage(error);

        this.lastRefreshError = message;
        this.log?.(`Failed to refresh workspace index: ${message}`);
        this.scheduleRefreshRetry(request);
        this.markInitialReady();
        this.emitter.fire();
      }
    }
  }

  private async runRefresh(request: WorkspaceIndexRefreshRequest): Promise<void> {
    const generation = this.generation;

    this.isRefreshing = true;
    this.lastRefreshStartedAt = Date.now();
    this.emitter.fire();

    try {
      if (request.kind === "full") {
        await this.refreshAllWorkspaceFolders();
      } else {
        await this.refreshWorkspaceSubtree(request);
      }

      if (generation !== this.generation || this.isDisposed) {
        return;
      }

      this.lastRefreshKind = request.kind;
      this.currentSource = (vscode.workspace.workspaceFolders?.length ?? 0) > 0 ? "live" : "empty";
      this.markInitialReady();
    } finally {
      const completedAt = Date.now();

      this.lastRefreshCompletedAt = completedAt;
      this.lastRefreshDurationMs = completedAt - (this.lastRefreshStartedAt ?? completedAt);
      this.isRefreshing = false;
      this.emitter.fire();
    }
  }

  private async refreshAllWorkspaceFolders(): Promise<void> {
    const generation = this.generation;
    const folders = vscode.workspace.workspaceFolders;

    if (!folders?.length) {
      this.isMultiRoot = false;
      this.gitWorkspaceFolderTargets.clear();
      this.workspaceSnapshots.clear();
      this.rebuildEntriesFromSnapshots();
      this.isAtFileLimit = false;
      this.currentSource = "empty";
      this.scheduleSnapshotPersist();
      this.log?.("Indexed 0 workspace files.");
      return;
    }

    this.isMultiRoot = folders.length > 1;

    const scanBudget = createScanBudget(this.config.maxFileCount);
    const nextSnapshots = new Map<string, WorkspaceFolderIndexSnapshot>();
    const nextGitWorkspaceFolderTargets = new Map<string, GitWorkspaceFolderTarget>();
    const workspaceFolderPaths = folders.map((folder) => folder.uri.fsPath);
    const nestedWorkspaceRootsByFolderPath = new Map(
      workspaceFolderPaths.map((workspaceFolderPath) => [
        workspaceFolderPath,
        collectNestedWorkspaceRootRelativePaths(workspaceFolderPath, workspaceFolderPaths),
      ]),
    );
    const gitTargets = await this.resolveGitWorkspaceFolderTargets(folders);
    const repoPathsByRoot = await this.loadRepoGitPathsByRoot(gitTargets, folders.length === 1);

    for (const folder of folders) {
      let snapshot: WorkspaceFolderIndexSnapshot;
      const gitTarget = gitTargets.get(folder.uri.fsPath);
      const repoPaths = gitTarget ? repoPathsByRoot.get(gitTarget.repoRootPath) : undefined;
      const nestedWorkspaceRoots = nestedWorkspaceRootsByFolderPath.get(folder.uri.fsPath) ?? [];

      if (gitTarget && repoPaths) {
        nextGitWorkspaceFolderTargets.set(folder.uri.fsPath, gitTarget);
      }

      if (scanBudget.remainingFiles !== undefined && scanBudget.remainingFiles <= 0) {
        snapshot = createWorkspaceFolderIndexSnapshot(
          folder,
          createEmptyIndexedRoot(folder.uri),
          true,
        );
      } else {
        snapshot =
          gitTarget && repoPaths
            ? this.createGitWorkspaceFolderSnapshot(
                folder,
                gitTarget,
                repoPaths,
                nestedWorkspaceRoots,
                scanBudget,
              )
            : await this.scanWorkspaceFolder(folder, nestedWorkspaceRoots, scanBudget);
      }

      nextSnapshots.set(folder.uri.fsPath, snapshot);
    }

    if (generation !== this.generation || this.isDisposed) {
      return;
    }

    this.gitWorkspaceFolderTargets = nextGitWorkspaceFolderTargets;
    this.workspaceSnapshots.clear();

    for (const folder of folders) {
      const snapshot = nextSnapshots.get(folder.uri.fsPath);

      if (snapshot) {
        this.workspaceSnapshots.set(folder.uri.fsPath, snapshot);
      }
    }

    this.rebuildEntriesFromSnapshots();
    this.isAtFileLimit = hasFileLimit(this.config.maxFileCount) && this.hasTruncatedSnapshots();
    this.scheduleSnapshotPersist();
    this.log?.(
      `Indexed ${this.sortedEntries.length} workspace files${this.isAtFileLimit ? " (capped)" : ""}.`,
    );
  }

  private async refreshWorkspaceSubtree(
    request: Extract<WorkspaceIndexRefreshRequest, { kind: "partial" }>,
  ): Promise<void> {
    const generation = this.generation;
    this.isMultiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;

    const folders = vscode.workspace.workspaceFolders ?? [];
    const folder = folders.find(
      (workspaceFolder) => workspaceFolder.uri.fsPath === request.workspaceFolderPath,
    );

    if (!folder) {
      return;
    }

    const nestedWorkspaceRoots = collectNestedWorkspaceRootRelativePaths(
      folder.uri.fsPath,
      folders.map((workspaceFolder) => workspaceFolder.uri.fsPath),
    );
    const ownedWorkspaceRoot = findOwningNestedWorkspaceRoot(
      request.relativeDirectory,
      nestedWorkspaceRoots,
    );
    const refreshRelativeDirectory = ownedWorkspaceRoot ?? request.relativeDirectory;
    const currentSnapshot =
      this.workspaceSnapshots.get(folder.uri.fsPath) ??
      createWorkspaceFolderIndexSnapshot(folder, createEmptyIndexedRoot(folder.uri), false);
    const existingDirectory = getIndexedDirectory(currentSnapshot.root, refreshRelativeDirectory);
    const remainingFileBudget = getPartialRefreshBudget(
      this.config.maxFileCount,
      this.sortedEntries.length,
      existingDirectory?.fileCount ?? 0,
    );
    const scanBudget = createScanBudget(remainingFileBudget);
    const gitTarget = this.gitWorkspaceFolderTargets.get(folder.uri.fsPath);
    let nextDirectory: IndexedDirectoryNode | undefined;

    if (ownedWorkspaceRoot) {
      nextDirectory = undefined;
    } else if (gitTarget) {
      try {
        nextDirectory = await this.loadGitWorkspaceDirectory(
          folder,
          gitTarget,
          refreshRelativeDirectory,
          nestedWorkspaceRoots,
          scanBudget,
        );
      } catch (error) {
        let currentGitTarget: GitWorkspaceFolderTarget | undefined;

        try {
          currentGitTarget = await this.resolveGitWorkspaceFolderTarget(folder);
        } catch {
          throw error;
        }

        if (!isSameGitWorkspaceFolderTarget(gitTarget, currentGitTarget)) {
          if (generation === this.generation && !this.isDisposed) {
            this.enqueueRefresh({ kind: "full" });
          }

          return;
        }

        throw error;
      }
    } else {
      nextDirectory = await this.scanDirectoryTree(
        folder,
        refreshRelativeDirectory,
        nestedWorkspaceRoots,
        scanBudget,
      );
    }
    const nextRoot = replaceIndexedDirectory(
      currentSnapshot.root,
      refreshRelativeDirectory,
      nextDirectory,
    );
    const nextSnapshot = createWorkspaceFolderIndexSnapshot(
      folder,
      nextRoot,
      currentSnapshot.isTruncated || scanBudget.didHitLimit,
    );

    if (generation !== this.generation || this.isDisposed) {
      return;
    }

    if (
      nextSnapshot.root.fingerprint === currentSnapshot.root.fingerprint &&
      nextSnapshot.isTruncated === currentSnapshot.isTruncated
    ) {
      return;
    }

    this.workspaceSnapshots.set(folder.uri.fsPath, nextSnapshot);
    this.rebuildEntriesFromSnapshots();
    this.isAtFileLimit = hasFileLimit(this.config.maxFileCount) && this.hasTruncatedSnapshots();
    this.scheduleSnapshotPersist();

    const scope = refreshRelativeDirectory || ".";

    this.log?.(`Refreshed index subtree ${scope}.`);
  }

  private rebuildEntriesFromSnapshots(): void {
    const snapshots = [...this.workspaceSnapshots.values()];
    const nextSignature = computeEntriesSignature(snapshots, this.isMultiRoot);

    if (nextSignature === this.entriesSignature) {
      return;
    }

    const entries = [...collectIndexedFileEntries(snapshots, this.isMultiRoot)].sort(defaultSort);

    this.entriesByPath.clear();
    this.indexedUriKeys.clear();

    for (const entry of entries) {
      this.entriesByPath.set(entry.identityPath, entry);
      this.indexedUriKeys.add(entry.uri.toString());
    }

    this.sortedEntries = entries;
    this.entriesSignature = nextSignature;
    this.isAtFileLimit = hasFileLimit(this.config.maxFileCount) && this.hasTruncatedSnapshots();
    this.entriesEmitter.fire();
    this.emitter.fire();
  }

  private hasTruncatedSnapshots(): boolean {
    return [...this.workspaceSnapshots.values()].some((snapshot) => snapshot.isTruncated);
  }

  private async scanWorkspaceFolder(
    folder: vscode.WorkspaceFolder,
    nestedWorkspaceRoots: readonly string[],
    scanBudget: ScanBudget,
  ): Promise<WorkspaceFolderIndexSnapshot> {
    const root =
      (await this.scanDirectoryTree(folder, "", nestedWorkspaceRoots, scanBudget)) ??
      createEmptyIndexedRoot(folder.uri);

    return createWorkspaceFolderIndexSnapshot(folder, root, scanBudget.didHitLimit);
  }

  private async scanDirectoryTree(
    folder: vscode.WorkspaceFolder,
    relativeDirectory: string,
    nestedWorkspaceRoots: readonly string[],
    scanBudget: ScanBudget,
  ): Promise<IndexedDirectoryNode | undefined> {
    if (scanBudget.remainingFiles !== undefined && scanBudget.remainingFiles <= 0) {
      scanBudget.didHitLimit = true;
      return undefined;
    }

    const directoryUri = toDirectoryUri(folder.uri, relativeDirectory);
    const entries = await this.readDirectory(directoryUri);

    if (!entries) {
      return relativeDirectory ? undefined : createEmptyIndexedRoot(folder.uri);
    }

    const directories = new Map<string, IndexedDirectoryNode>();
    const files = new Map<string, ReturnType<typeof createIndexedFileNode>>();

    for (const [name, fileType] of [...entries].sort(compareDirectoryEntries)) {
      if (isDirectoryEntry(fileType)) {
        if (isSymbolicLinkEntry(fileType) || this.excludedDirectories.has(name)) {
          continue;
        }

        const childRelativeDirectory = joinRelativePath(relativeDirectory, name);

        if (
          nestedWorkspaceRoots.length > 0 &&
          isOwnedByNestedWorkspaceRoot(childRelativeDirectory, nestedWorkspaceRoots)
        ) {
          continue;
        }

        const childDirectory = await this.scanDirectoryTree(
          folder,
          childRelativeDirectory,
          nestedWorkspaceRoots,
          scanBudget,
        );

        if (childDirectory && childDirectory.fileCount > 0) {
          directories.set(name, childDirectory);
        }

        continue;
      }

      if (!isFileEntry(fileType) || isSymbolicLinkEntry(fileType)) {
        continue;
      }

      const relativePath = joinRelativePath(relativeDirectory, name);

      if (!this.fileMatcher(relativePath)) {
        continue;
      }

      if (scanBudget.remainingFiles !== undefined && scanBudget.remainingFiles <= 0) {
        scanBudget.didHitLimit = true;
        break;
      }

      files.set(
        name,
        createIndexedFileNode({
          name,
          relativePath,
          uri: vscode.Uri.joinPath(directoryUri, name),
        }),
      );

      if (scanBudget.remainingFiles !== undefined) {
        scanBudget.remainingFiles -= 1;
      }
    }

    if (!relativeDirectory && !directories.size && !files.size) {
      return createEmptyIndexedRoot(folder.uri);
    }

    if (relativeDirectory && !directories.size && !files.size) {
      return undefined;
    }

    return createIndexedDirectoryNode({
      name: path.posix.basename(relativeDirectory),
      relativePath: relativeDirectory,
      uri: directoryUri,
      directories,
      files,
    });
  }

  private async readDirectory(
    directoryUri: vscode.Uri,
  ): Promise<readonly [string, vscode.FileType][] | undefined> {
    try {
      return await vscode.workspace.fs.readDirectory(directoryUri);
    } catch (error) {
      if (isMissingFileError(error)) {
        return undefined;
      }

      this.log?.(`Failed to read ${directoryUri.fsPath}: ${toErrorMessage(error)}`);
      throw error;
    }
  }

  private loadWorkspacePathsFromGit(
    repoPaths: readonly string[],
    repoRelativeFolderPath: string,
    nestedWorkspaceRoots: readonly string[],
    scanBudget: ScanBudget,
    workspaceRelativeScope = "",
  ): GitWorkspacePathsResult {
    const relativePrefix = repoRelativeFolderPath ? `${repoRelativeFolderPath}/` : "";
    const scopePrefix = workspaceRelativeScope ? `${workspaceRelativeScope}/` : "";
    const paths: string[] = [];
    const seenPaths = new Set<string>();
    let isTruncated = false;

    for (const repoRelativePath of repoPaths) {
      const normalizedRepoRelativePath = normalizePath(repoRelativePath.trim());

      if (!normalizedRepoRelativePath) {
        continue;
      }

      let workspaceRelativePath = normalizedRepoRelativePath;

      if (relativePrefix) {
        if (!normalizedRepoRelativePath.startsWith(relativePrefix)) {
          continue;
        }

        workspaceRelativePath = normalizedRepoRelativePath.slice(relativePrefix.length);
      }

      if (
        !workspaceRelativePath ||
        (scopePrefix && !workspaceRelativePath.startsWith(scopePrefix)) ||
        seenPaths.has(workspaceRelativePath) ||
        (nestedWorkspaceRoots.length > 0 &&
          isOwnedByNestedWorkspaceRoot(workspaceRelativePath, nestedWorkspaceRoots)) ||
        !shouldIndexRelativePath(workspaceRelativePath, this.excludedDirectories) ||
        !this.fileMatcher(workspaceRelativePath)
      ) {
        continue;
      }

      if (scanBudget.remainingFiles !== undefined && scanBudget.remainingFiles <= 0) {
        isTruncated = true;
        break;
      }

      seenPaths.add(workspaceRelativePath);
      paths.push(workspaceRelativePath);

      if (scanBudget.remainingFiles !== undefined) {
        scanBudget.remainingFiles -= 1;
      }
    }

    paths.sort((left, right) => left.localeCompare(right));

    return {
      paths,
      isTruncated,
    };
  }

  private async loadGitWorkspaceDirectory(
    folder: vscode.WorkspaceFolder,
    gitTarget: GitWorkspaceFolderTarget,
    relativeDirectory: string,
    nestedWorkspaceRoots: readonly string[],
    scanBudget: ScanBudget,
  ): Promise<IndexedDirectoryNode | undefined> {
    const repoRelativeDirectory = joinRelativePath(
      gitTarget.repoRelativeFolderPath,
      relativeDirectory,
    );
    const repoPaths = await loadWorkspaceFilePathsFromGit(
      gitTarget.repoRootPath,
      repoRelativeDirectory,
      {
        excludedDirectories: [...this.excludedDirectories],
        includeIgnored: this.includeIgnoredFiles,
        maxPathCount: computeWorkspaceIndexGitPathLimit(
          scanBudget.remainingFiles,
          hasNestedWorkspaceRootWithinScope(relativeDirectory, nestedWorkspaceRoots) ||
            !isMatchAllWorkspaceGlob(this.config.fileGlob),
        ),
      },
    );
    const gitPaths = this.loadWorkspacePathsFromGit(
      repoPaths,
      gitTarget.repoRelativeFolderPath,
      nestedWorkspaceRoots,
      scanBudget,
      relativeDirectory,
    );

    if (gitPaths.isTruncated) {
      scanBudget.didHitLimit = true;
    }

    if (!gitPaths.paths.length) {
      return relativeDirectory ? undefined : createEmptyIndexedRoot(folder.uri);
    }

    const scopedRoot = createIndexedRootFromFilePaths(folder.uri, gitPaths.paths);

    return relativeDirectory ? getIndexedDirectory(scopedRoot, relativeDirectory) : scopedRoot;
  }

  private createWatcher(): vscode.Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher(
      this.config.fileGlob,
      false,
      true,
      false,
    );
    const ignoreRulesWatcher = vscode.workspace.createFileSystemWatcher("**/.gitignore");
    const repositoryHeadWatcher = vscode.workspace.createFileSystemWatcher("**/.git/HEAD");

    return vscode.Disposable.from(
      watcher,
      ignoreRulesWatcher,
      repositoryHeadWatcher,
      watcher.onDidCreate((uri) => {
        this.scheduleSubtreeRefresh(uri);
      }),
      watcher.onDidDelete((uri) => {
        this.scheduleSubtreeRefresh(uri);
      }),
      ignoreRulesWatcher.onDidCreate((uri) => {
        this.scheduleIgnoreRulesRefresh(uri);
      }),
      ignoreRulesWatcher.onDidChange((uri) => {
        this.scheduleIgnoreRulesRefresh(uri);
      }),
      ignoreRulesWatcher.onDidDelete((uri) => {
        this.scheduleIgnoreRulesRefresh(uri);
      }),
      repositoryHeadWatcher.onDidCreate(() => {
        this.enqueueWatcherRefresh({ kind: "full" });
      }),
      repositoryHeadWatcher.onDidDelete(() => {
        this.enqueueWatcherRefresh({ kind: "full" });
      }),
    );
  }

  private scheduleIgnoreRulesRefresh(uri: vscode.Uri): void {
    const folder = vscode.workspace.getWorkspaceFolder(uri);

    if (
      !folder ||
      (this.currentSource === "live" && !this.gitWorkspaceFolderTargets.has(folder.uri.fsPath))
    ) {
      return;
    }

    this.enqueueWatcherRefresh({ kind: "full" });
  }

  private scheduleSubtreeRefresh(uri: vscode.Uri): void {
    const folder = vscode.workspace.getWorkspaceFolder(uri);

    if (!folder) {
      return;
    }

    if (!this.indexedUriKeys.has(uri.toString()) && this.shouldSkipWatcherUri?.(uri) === true) {
      return;
    }

    const relativeDirectory = computeWorkspaceRelativeRefreshDirectory(
      folder.uri.scheme === "file" ? folder.uri.fsPath : folder.uri.path,
      uri.scheme === "file" ? uri.fsPath : uri.path,
    );
    const relativePath =
      folder.uri.scheme === "file" && uri.scheme === "file"
        ? normalizePath(path.relative(folder.uri.fsPath, uri.fsPath))
        : normalizePath(path.posix.relative(folder.uri.path, uri.path));

    if (
      relativeDirectory === undefined ||
      !relativePath ||
      !shouldIndexRelativePath(relativePath, this.excludedDirectories)
    ) {
      return;
    }

    // Once the live source is ready, both filesystem and Git-backed indexes can
    // refresh just the affected directory. Git-backed refreshes enumerate the
    // same tracked/untracked/ignored producer as a full build.
    this.enqueueWatcherRefresh(
      createWorkspaceIndexWatcherRefreshRequest(
        folder.uri.fsPath,
        relativeDirectory,
        this.currentSource === "live",
      ),
    );
  }

  private enqueueWatcherRefresh(request: WorkspaceIndexRefreshRequest): void {
    if (this.isDisposed) {
      return;
    }

    this.pendingWatcherRefreshes = mergeWorkspaceIndexRefreshRequests(
      this.pendingWatcherRefreshes,
      request,
    );

    const now = Date.now();

    this.watcherRefreshStartedAt ??= now;

    if (this.watcherRefreshTimer) {
      clearTimeout(this.watcherRefreshTimer);
    }

    const delayMs = computeBoundedDebounceDelay(
      this.watcherRefreshStartedAt,
      now,
      WATCHER_REFRESH_DEBOUNCE_MS,
      WATCHER_REFRESH_MAX_WAIT_MS,
    );

    this.watcherRefreshTimer = setTimeout(() => {
      this.flushPendingWatcherRefreshes();
    }, delayMs);
  }

  private scheduleRefreshRetry(request: WorkspaceIndexRefreshRequest): void {
    this.pendingRefreshRetryRequests = mergeWorkspaceIndexRefreshRequests(
      this.pendingRefreshRetryRequests,
      request,
    );

    if (
      this.isDisposed ||
      this.refreshRetryTimer ||
      this.refreshRetryAttempts >= MAX_REFRESH_RETRY_ATTEMPTS
    ) {
      return;
    }

    const attempt = this.refreshRetryAttempts + 1;
    const delayMs = REFRESH_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);

    this.refreshRetryAttempts = attempt;
    this.log?.(`Retrying workspace index refresh in ${delayMs}ms (attempt ${attempt}).`);
    this.refreshRetryTimer = setTimeout(() => {
      this.flushPendingRefreshRetry();
    }, delayMs);
  }

  private flushPendingWatcherRefreshes(): void {
    if (this.watcherRefreshTimer) {
      clearTimeout(this.watcherRefreshTimer);
      this.watcherRefreshTimer = undefined;
    }

    this.watcherRefreshStartedAt = undefined;

    const requests = this.pendingWatcherRefreshes;

    this.pendingWatcherRefreshes = [];

    for (const request of requests) {
      this.enqueueRefresh(request);
    }
  }

  private flushPendingRefreshRetry(): void {
    if (!this.refreshRetryTimer) {
      return;
    }

    clearTimeout(this.refreshRetryTimer);
    this.refreshRetryTimer = undefined;

    for (const request of this.pendingRefreshRetryRequests) {
      this.enqueueRefresh(request);
    }
  }

  private flushScheduledRefreshes(): void {
    const requests = collectWorkspaceIndexRefreshRequestsForFlush(
      this.pendingWatcherRefreshes,
      this.pendingRefreshRetryRequests,
      this.refreshRetryTimer !== undefined,
    );

    if (this.watcherRefreshTimer) {
      clearTimeout(this.watcherRefreshTimer);
      this.watcherRefreshTimer = undefined;
    }

    if (this.refreshRetryTimer) {
      clearTimeout(this.refreshRetryTimer);
      this.refreshRetryTimer = undefined;
    }

    this.watcherRefreshStartedAt = undefined;
    this.pendingWatcherRefreshes = [];

    for (const request of requests) {
      this.enqueueRefresh(request);
    }
  }

  private markRefreshRetryRequestCompleted(request: WorkspaceIndexRefreshRequest): void {
    this.pendingRefreshRetryRequests = removeWorkspaceIndexRefreshRequestsCoveredBy(
      this.pendingRefreshRetryRequests,
      request,
    );

    if (this.pendingRefreshRetryRequests.length === 0) {
      this.clearRefreshRetryState();
    }
  }

  private clearRefreshRetryState(): void {
    if (this.refreshRetryTimer) {
      clearTimeout(this.refreshRetryTimer);
      this.refreshRetryTimer = undefined;
    }

    this.refreshRetryAttempts = 0;
    this.pendingRefreshRetryRequests = [];
    this.lastRefreshError = undefined;
  }

  private ensureRefreshLoop(): void {
    if (this.isRefreshLoopScheduled) {
      return;
    }

    this.isRefreshLoopScheduled = true;
    const drain = async (): Promise<void> => {
      try {
        await this.drainRefreshQueue();
      } finally {
        this.isRefreshLoopScheduled = false;

        if (this.refreshQueue.length > 0) {
          this.ensureRefreshLoop();
        }
      }
    };

    this.refreshPromise = this.refreshPromise.then(drain, drain);
  }

  private async initialize(): Promise<void> {
    try {
      await this.restoreSnapshotFromCache();
    } catch (error) {
      this.log?.(`Failed to initialize workspace index cache: ${toErrorMessage(error)}`);
    } finally {
      this.enqueueRefresh({ kind: "full" });
    }
  }

  private async restoreSnapshotFromCache(): Promise<void> {
    const generation = this.generation;
    const workspaceFolders = vscode.workspace.workspaceFolders;
    const includeIgnoredFiles = this.includeIgnoredFiles;

    this.isRestoringSnapshot = true;
    this.emitter.fire();

    try {
      const restored = await this.persistence.load(
        this.config,
        workspaceFolders,
        includeIgnoredFiles,
      );

      if (
        !restored ||
        this.currentSource === "live" ||
        generation !== this.generation ||
        this.isDisposed
      ) {
        return;
      }

      this.isMultiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
      this.restoredSnapshotAt = restored.persistedAt;
      this.lastPersistedSnapshotAt = restored.persistedAt;
      this.currentSource = "cache";
      this.workspaceSnapshots.clear();

      const workspaceFolderPaths = (workspaceFolders ?? []).map((folder) => folder.uri.fsPath);

      for (const snapshot of restored.snapshots) {
        const nestedWorkspaceRoots = collectNestedWorkspaceRootRelativePaths(
          snapshot.workspaceFolderPath,
          workspaceFolderPaths,
        );

        this.workspaceSnapshots.set(snapshot.workspaceFolderPath, {
          ...snapshot,
          root: removeIndexedDirectories(snapshot.root, nestedWorkspaceRoots),
        });
      }

      this.rebuildEntriesFromSnapshots();
      this.isAtFileLimit = hasFileLimit(this.config.maxFileCount) && this.hasTruncatedSnapshots();
      this.log?.(`Restored ${this.sortedEntries.length} workspace files from snapshot cache.`);
      this.markInitialReady();
    } finally {
      this.isRestoringSnapshot = false;
      this.emitter.fire();
    }
  }

  private scheduleSnapshotPersist(): void {
    const snapshots = [...this.workspaceSnapshots.values()];

    this.persistence.schedulePersist(this.config, snapshots, this.includeIgnoredFiles);
    this.emitter.fire();
  }

  private markInitialReady(): void {
    if (this.initialReadyResolved) {
      return;
    }

    this.initialReadyResolved = true;
    this.resolveInitialReady();
  }

  private async resolveGitWorkspaceFolderTargets(
    folders: readonly vscode.WorkspaceFolder[],
  ): Promise<ReadonlyMap<string, GitWorkspaceFolderTarget>> {
    const entries = await Promise.all(
      folders.map(
        async (folder) =>
          [folder.uri.fsPath, await this.resolveGitWorkspaceFolderTarget(folder)] as const,
      ),
    );

    return new Map(
      entries.filter(([, target]) => target !== undefined) as readonly (readonly [
        string,
        GitWorkspaceFolderTarget,
      ])[],
    );
  }

  private async resolveGitWorkspaceFolderTarget(
    folder: vscode.WorkspaceFolder,
  ): Promise<GitWorkspaceFolderTarget | undefined> {
    if (folder.uri.scheme !== "file") {
      return undefined;
    }

    const repoRootPath = await resolveRepoRootIfPresent(folder.uri.fsPath);

    if (!repoRootPath) {
      return undefined;
    }

    const repoRelativeFolderPath = normalizePath(path.relative(repoRootPath, folder.uri.fsPath));

    if (repoRelativeFolderPath.startsWith("..")) {
      return undefined;
    }

    return {
      repoRootPath,
      repoRelativeFolderPath: repoRelativeFolderPath === "." ? "" : repoRelativeFolderPath,
    };
  }

  private async loadRepoGitPathsByRoot(
    gitTargets: ReadonlyMap<string, GitWorkspaceFolderTarget>,
    canBoundSingleWorkspaceFolder: boolean,
  ): Promise<ReadonlyMap<string, readonly string[]>> {
    const repoRoots = [...new Set([...gitTargets.values()].map((target) => target.repoRootPath))];
    const singleTarget =
      canBoundSingleWorkspaceFolder && gitTargets.size === 1
        ? gitTargets.values().next().value
        : undefined;
    const entries = await Promise.all(
      repoRoots.map(async (repoRootPath) => {
        const boundedTarget =
          singleTarget?.repoRootPath === repoRootPath ? singleTarget : undefined;

        return [
          repoRootPath,
          await loadWorkspaceFilePathsFromGit(
            repoRootPath,
            boundedTarget?.repoRelativeFolderPath ?? "",
            {
              excludedDirectories: [...this.excludedDirectories],
              includeIgnored: this.includeIgnoredFiles,
              maxPathCount:
                boundedTarget && isMatchAllWorkspaceGlob(this.config.fileGlob)
                  ? computeWorkspaceIndexGitPathLimit(
                      createScanBudget(this.config.maxFileCount).remainingFiles,
                      false,
                    )
                  : undefined,
            },
          ),
        ] as const;
      }),
    );

    return new Map(entries);
  }

  private createGitWorkspaceFolderSnapshot(
    folder: vscode.WorkspaceFolder,
    gitTarget: GitWorkspaceFolderTarget,
    repoPaths: readonly string[],
    nestedWorkspaceRoots: readonly string[],
    scanBudget: ScanBudget,
  ): WorkspaceFolderIndexSnapshot {
    const gitPaths = this.loadWorkspacePathsFromGit(
      repoPaths,
      gitTarget.repoRelativeFolderPath,
      nestedWorkspaceRoots,
      scanBudget,
    );
    const root =
      gitPaths.paths.length > 0
        ? createIndexedRootFromFilePaths(folder.uri, gitPaths.paths)
        : createEmptyIndexedRoot(folder.uri);

    if (gitPaths.isTruncated) {
      scanBudget.didHitLimit = true;
    }

    this.log?.(`Indexed ${gitPaths.paths.length} Git-listed files for ${folder.name}.`);

    return createWorkspaceFolderIndexSnapshot(folder, root, gitPaths.isTruncated);
  }
}

function createScanBudget(fileLimit: number | undefined): ScanBudget {
  return {
    remainingFiles: fileLimit && fileLimit > 0 ? fileLimit : undefined,
    didHitLimit: false,
  };
}

function getPartialRefreshBudget(
  fileLimit: number,
  currentFileCount: number,
  replacedFileCount: number,
): number | undefined {
  if (!hasFileLimit(fileLimit)) {
    return undefined;
  }

  return Math.max(0, fileLimit - (currentFileCount - replacedFileCount));
}

function hasFileLimit(fileLimit: number): boolean {
  return fileLimit > 0;
}

function isSameGitWorkspaceFolderTarget(
  left: GitWorkspaceFolderTarget,
  right: GitWorkspaceFolderTarget | undefined,
): boolean {
  return (
    right !== undefined &&
    left.repoRootPath === right.repoRootPath &&
    left.repoRelativeFolderPath === right.repoRelativeFolderPath
  );
}

function hasNestedWorkspaceRootWithinScope(
  relativeDirectory: string,
  nestedWorkspaceRoots: readonly string[],
): boolean {
  return nestedWorkspaceRoots.some(
    (nestedRoot) =>
      !relativeDirectory ||
      nestedRoot === relativeDirectory ||
      nestedRoot.startsWith(`${relativeDirectory}/`),
  );
}

function isMatchAllWorkspaceGlob(pattern: string): boolean {
  const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

  return !normalizedPattern || normalizedPattern === "**/*";
}

function computeEntriesSignature(
  snapshots: readonly WorkspaceFolderIndexSnapshot[],
  isMultiRoot: boolean,
): string {
  return `${isMultiRoot ? "multi" : "single"}|${snapshots
    .map(
      (snapshot) =>
        `${snapshot.workspaceFolderPath}:${snapshot.workspaceFolderName}:${snapshot.root.fingerprint}`,
    )
    .sort((left, right) => left.localeCompare(right))
    .join("|")}`;
}

function isMatchingWorkspaceIndexConfig(
  left: WorkspaceIndexConfig,
  right: WorkspaceIndexConfig,
): boolean {
  return (
    left.fileGlob === right.fileGlob &&
    left.maxFileCount === right.maxFileCount &&
    left.excludedDirectories.length === right.excludedDirectories.length &&
    left.excludedDirectories.every(
      (excludedDirectory, index) => excludedDirectory === right.excludedDirectories[index],
    )
  );
}

function compareDirectoryEntries(
  left: readonly [string, vscode.FileType],
  right: readonly [string, vscode.FileType],
): number {
  return left[0].localeCompare(right[0]);
}

function isDirectoryEntry(fileType: vscode.FileType): boolean {
  return (fileType & vscode.FileType.Directory) === vscode.FileType.Directory;
}

function isFileEntry(fileType: vscode.FileType): boolean {
  return (fileType & vscode.FileType.File) === vscode.FileType.File;
}

function isSymbolicLinkEntry(fileType: vscode.FileType): boolean {
  return (fileType & vscode.FileType.SymbolicLink) === vscode.FileType.SymbolicLink;
}

function joinRelativePath(directory: string, name: string): string {
  return directory ? `${directory}/${name}` : name;
}

function toDirectoryUri(workspaceFolderUri: vscode.Uri, relativeDirectory: string): vscode.Uri {
  if (!relativeDirectory) {
    return workspaceFolderUri;
  }

  return vscode.Uri.joinPath(workspaceFolderUri, ...relativeDirectory.split("/"));
}

function shouldIndexRelativePath(
  relativePath: string,
  excludedDirectories: ReadonlySet<string>,
): boolean {
  return relativePath.split("/").every((segment) => !excludedDirectories.has(segment));
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function isMissingFileError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return /FileNotFound|EntryNotFound|no such file/i.test(error.message);
}
