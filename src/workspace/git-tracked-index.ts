import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { GitConfig } from "../config/schema";
import {
  buildAreaMetadata,
  buildAreaPrefixAllocations,
  collectMeaningfulAreaPrefixes,
  type AreaMetadata,
} from "./area-metadata";
import {
  GIT_TRACKED_INDEX_CACHE_VERSION,
  type GitStateValidation,
  shouldReusePersistedGitState,
} from "./git-tracked-index-cache";
import { GitTrackedIndexPersistence } from "./git-tracked-index-persistence";
import {
  expandGitRefreshWorkspaceFolderPaths,
  mergeGitRefreshRequests,
  type GitRefreshKind,
  type GitRefreshRequest,
} from "./git-refresh-plan";
import {
  loadGitIndexStamp,
  loadGitStatusSnapshot,
  loadTrackedPaths,
  normalizeFsPath,
  resolveRepoRootIfPresent,
  runGit,
  type GitOperationOptions,
  isGitOperationAbortError,
} from "./git-utils";
import { collectPackageRootDirectories } from "./package-root";
import type { GitTrackingState } from "./git-tracking-state";
import { normalizePath } from "./workspace-path";

const BRANCH_UNIQUE_WEIGHT = 0.85;
const WORKTREE_MODIFIED_WEIGHT = 1.1;
const WORKTREE_STAGED_WEIGHT = 1.3;
const WORKTREE_UNTRACKED_WEIGHT = 0.6;
const GIT_IGNORE_FILE_BASENAME = ".gitignore";

interface GitSessionOverlay {
  readonly areaWeights: ReadonlyMap<string, number>;
  readonly fileWeights: ReadonlyMap<string, number>;
}

interface WorkspaceGitSessionState {
  readonly areaMetadata: AreaMetadata;
  readonly repoRootPath: string;
  readonly sessionOverlay: GitSessionOverlay;
}

interface WorkspaceGitState {
  readonly areaMetadata?: AreaMetadata;
  readonly ignoredDirectoryPrefixes?: readonly string[];
  readonly ignoredPaths?: ReadonlySet<string>;
  readonly repoRootPath?: string;
  readonly sessionOverlay?: GitSessionOverlay;
  readonly trackedPaths?: ReadonlySet<string>;
  readonly upstreamRef?: string;
  readonly validation?: GitStateValidation;
  /** Restored state is retained privately for validation but must not affect ranking yet. */
  readonly validationPending?: boolean;
}

interface ResolvedWorkspaceGitState {
  readonly repoRelativePath: string;
  readonly state: WorkspaceGitState & {
    readonly repoRootPath: string;
  };
}

interface PersistedGitTrackedIndexSnapshot {
  readonly version: number;
  readonly workspaceStates: readonly (readonly [string, PersistedWorkspaceGitState])[];
}

interface PersistedGitSessionOverlay {
  readonly areaWeights: readonly [string, number][];
  readonly fileWeights: readonly [string, number][];
}

interface PersistedWorkspaceGitState {
  readonly ignoredDirectoryPrefixes: readonly string[];
  readonly ignoredPaths: readonly string[];
  readonly packageRootDirectories: readonly string[];
  readonly repoRootPath: string;
  readonly sessionOverlay: PersistedGitSessionOverlay;
  readonly trackedPaths: readonly string[];
  readonly upstreamRef?: string;
  readonly validation?: GitStateValidation;
}

interface GitTrackedIndexOptions {
  readonly log?: (message: string) => void;
  readonly persistenceFilePath?: string;
}

export class GitTrackedIndex implements vscode.Disposable {
  private readonly abortController = new AbortController();
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly states = new Map<string, WorkspaceGitState>();
  private readonly disposables: vscode.Disposable[] = [];
  private config: GitConfig;
  private refreshPromise = Promise.resolve();
  private pendingRefreshRequest: GitRefreshRequest | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly persistence?: GitTrackedIndexPersistence;
  private readonly log?: (message: string) => void;
  private readonly persistenceFilePath?: string;
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;
  private isDisposed = false;
  private isReady = false;

  readonly onDidChange = this.emitter.event;

  constructor(config: GitConfig, options: GitTrackedIndexOptions = {}) {
    this.config = config;
    this.log = options.log;
    this.persistenceFilePath = options.persistenceFilePath;
    this.persistence = options.persistenceFilePath
      ? new GitTrackedIndexPersistence(options.persistenceFilePath, { log: this.log })
      : undefined;
    this.readyPromise = new Promise((resolve) => {
      this.resolveReady = resolve;
    });
    const headWatcher = vscode.workspace.createFileSystemWatcher("**/.git/HEAD");
    const indexWatcher = vscode.workspace.createFileSystemWatcher("**/.git/index");
    const ignoreRulesWatcher = vscode.workspace.createFileSystemWatcher("**/.gitignore");

    this.refreshPromise = this.initialize();

    this.disposables.push(
      headWatcher,
      indexWatcher,
      ignoreRulesWatcher,
      headWatcher.onDidCreate((uri) => {
        this.debounceRefresh({
          kind: "full",
          workspaceFolderPaths: collectWorkspaceFolderPaths([uri]),
        });
      }),
      headWatcher.onDidChange((uri) => {
        this.debounceRefresh({
          kind: "full",
          workspaceFolderPaths: collectWorkspaceFolderPaths([uri]),
        });
      }),
      headWatcher.onDidDelete((uri) => {
        this.debounceRefresh({
          kind: "full",
          workspaceFolderPaths: collectWorkspaceFolderPaths([uri]),
        });
      }),
      indexWatcher.onDidCreate((uri) => {
        this.debounceRefresh({
          kind: "full",
          workspaceFolderPaths: collectWorkspaceFolderPaths([uri]),
        });
      }),
      indexWatcher.onDidChange((uri) => {
        this.debounceRefresh({
          kind: "full",
          workspaceFolderPaths: collectWorkspaceFolderPaths([uri]),
        });
      }),
      indexWatcher.onDidDelete((uri) => {
        this.debounceRefresh({
          kind: "full",
          workspaceFolderPaths: collectWorkspaceFolderPaths([uri]),
        });
      }),
      ignoreRulesWatcher.onDidCreate((uri) => {
        this.debounceRefresh({
          kind: "full",
          workspaceFolderPaths: collectWorkspaceFolderPaths([uri]),
        });
      }),
      ignoreRulesWatcher.onDidChange((uri) => {
        this.debounceRefresh({
          kind: "full",
          workspaceFolderPaths: collectWorkspaceFolderPaths([uri]),
        });
      }),
      ignoreRulesWatcher.onDidDelete((uri) => {
        this.debounceRefresh({
          kind: "full",
          workspaceFolderPaths: collectWorkspaceFolderPaths([uri]),
        });
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.scheduleRefresh({ kind: "full" });
      }),
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (document.uri.scheme !== "file") {
          return;
        }

        this.debounceRefresh({
          kind: shouldFullyRefreshSavedDocument(document.uri) ? "full" : "overlay",
          workspaceFolderPaths: collectWorkspaceFolderPaths([document.uri]),
        });
      }),
    );
  }

  async ready(): Promise<void> {
    await this.readyPromise;
  }

  getSessionState(uri: vscode.Uri): WorkspaceGitSessionState | undefined {
    const resolution = resolveUriState(this.states, uri);

    if (
      !resolution?.state.areaMetadata ||
      !resolution.state.sessionOverlay ||
      resolution.state.validationPending
    ) {
      return undefined;
    }

    return {
      areaMetadata: resolution.state.areaMetadata,
      repoRootPath: resolution.state.repoRootPath,
      sessionOverlay: resolution.state.sessionOverlay,
    };
  }

  getSessionFileWeight(uri: vscode.Uri): number {
    const resolution = resolveUriState(this.states, uri);

    if (!resolution?.state.sessionOverlay || resolution.state.validationPending) {
      return 0;
    }

    return resolution.state.sessionOverlay.fileWeights.get(resolution.repoRelativePath) ?? 0;
  }

  getTrackingState(uri: vscode.Uri): GitTrackingState {
    const resolution = resolveUriState(this.states, uri);

    if (!resolution?.state.trackedPaths || resolution.state.validationPending) {
      return "unknown";
    }

    if (resolution.state.trackedPaths.has(resolution.repoRelativePath)) {
      return "tracked";
    }

    if (
      resolution.state.ignoredPaths?.has(resolution.repoRelativePath) ||
      resolution.state.ignoredDirectoryPrefixes?.some((prefix) =>
        resolution.repoRelativePath.startsWith(prefix),
      )
    ) {
      return "ignored";
    }

    return "untracked";
  }

  updateConfig(config: GitConfig): void {
    this.config = config;
  }

  requestFullRefresh(): void {
    this.debounceRefresh({ kind: "full" });
  }

  requestOverlayRefresh(): void {
    this.debounceRefresh({ kind: "overlay" });
  }

  async flush(): Promise<void> {
    while (true) {
      this.flushPendingRefresh();
      const activeRefresh = this.refreshPromise;

      await activeRefresh;

      if (activeRefresh === this.refreshPromise && !this.pendingRefreshRequest) {
        break;
      }
    }

    await this.persistence?.flush();
  }

  dispose(): void {
    this.isDisposed = true;
    this.abortController.abort();
    this.markReady();

    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }

    this.pendingRefreshRequest = undefined;

    for (const disposable of this.disposables) {
      disposable.dispose();
    }

    this.persistence?.dispose();
    this.emitter.dispose();
  }

  private async initialize(): Promise<void> {
    const restoredSnapshot = await this.restoreSnapshotFromCache();

    if (restoredSnapshot) {
      this.log?.("Validating restored Git state before exposing cached classifications.");
    }

    try {
      await this.refresh({
        kind: restoredSnapshot ? "overlay" : "full",
      });
    } catch (error) {
      if (!isGitOperationAbortError(error)) {
        this.log?.(`Failed to initialize Git state: ${toErrorMessage(error)}`);
      }
    } finally {
      this.markReady();
    }
  }

  private markReady(): void {
    if (this.isReady) {
      return;
    }

    this.isReady = true;
    this.resolveReady();
  }

  private debounceRefresh(request: GitRefreshRequest): void {
    if (this.isDisposed) {
      return;
    }

    this.pendingRefreshRequest = mergeGitRefreshRequests(this.pendingRefreshRequest, request);

    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      const pendingRequest = this.pendingRefreshRequest;

      this.pendingRefreshRequest = undefined;

      if (pendingRequest) {
        this.scheduleRefresh(pendingRequest);
      }
    }, this.config.refreshDebounceMs);
  }

  private flushPendingRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }

    const pendingRequest = this.pendingRefreshRequest;

    this.pendingRefreshRequest = undefined;

    if (pendingRequest) {
      this.scheduleRefresh(pendingRequest);
    }
  }

  private scheduleRefresh(request: GitRefreshRequest): void {
    if (this.isDisposed) {
      return;
    }

    const refresh = (): Promise<void> => this.refresh(request);

    this.refreshPromise = this.refreshPromise.then(refresh, refresh);
  }

  private async refresh(request: GitRefreshRequest): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const expandedWorkspaceFolderPaths = expandGitRefreshWorkspaceFolderPaths(
      folders.map((folder) => folder.uri.fsPath),
      request.workspaceFolderPaths,
      new Map(
        [...this.states].map(([workspaceFolderPath, state]) => [
          workspaceFolderPath,
          state.repoRootPath,
        ]),
      ),
    );
    const targetFolders = selectRefreshFolders(folders, expandedWorkspaceFolderPaths);
    const nextStates =
      expandedWorkspaceFolderPaths === undefined
        ? new Map<string, WorkspaceGitState>()
        : new Map(this.states);
    const refreshedStates = await loadWorkspaceGitStates(
      targetFolders,
      request.kind,
      this.states,
      this.log,
      { signal: this.abortController.signal },
    );

    if (this.isDisposed) {
      return;
    }

    if (expandedWorkspaceFolderPaths === undefined) {
      nextStates.clear();
    } else {
      for (const folderPath of expandedWorkspaceFolderPaths) {
        if (!folders.some((folder) => folder.uri.fsPath === folderPath)) {
          nextStates.delete(folderPath);
        }
      }
    }

    for (const [folderPath, state] of refreshedStates.entries()) {
      nextStates.set(folderPath, state);
    }

    const shouldPersist =
      request.kind === "full" || hasPersistableGitBaseChanges(this.states, nextStates);

    this.states.clear();

    for (const [folderPath, state] of nextStates.entries()) {
      this.states.set(folderPath, state);
    }

    if (shouldPersist) {
      this.schedulePersist();
    }
    this.emitter.fire();
  }

  private async restoreSnapshotFromCache(): Promise<boolean> {
    if (!this.persistenceFilePath) {
      return false;
    }

    try {
      const snapshot = JSON.parse(
        await fs.readFile(this.persistenceFilePath, "utf8"),
      ) as PersistedGitTrackedIndexSnapshot;

      if (snapshot.version !== GIT_TRACKED_INDEX_CACHE_VERSION) {
        return false;
      }

      if (this.isDisposed) {
        return false;
      }

      const activeWorkspaceFolderPaths = new Set(
        (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
      );
      let restoredCount = 0;

      this.states.clear();

      for (const [workspaceFolderPath, persistedState] of snapshot.workspaceStates) {
        if (!activeWorkspaceFolderPaths.has(workspaceFolderPath)) {
          continue;
        }

        const restoredState = restoreWorkspaceGitState(persistedState);

        if (!restoredState) {
          continue;
        }

        this.states.set(workspaceFolderPath, restoredState);
        restoredCount += 1;
      }

      if (restoredCount > 0) {
        this.log?.(`Restored cached Git state for ${restoredCount} workspace folder(s).`);
      }

      return restoredCount > 0;
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      if (nodeError?.code === "ENOENT") {
        return false;
      }

      this.log?.(`Failed to restore Git state cache: ${toErrorMessage(error)}`);
      return false;
    }
  }

  private schedulePersist(): void {
    this.persistence?.schedulePersist(() => this.createPersistedSnapshotContents());
  }

  private createPersistedSnapshotContents(): string {
    const workspaceStates = [...this.states.entries()].flatMap(([workspaceFolderPath, state]) => {
      const persistedState = toPersistedWorkspaceGitState(state);

      return persistedState ? ([[workspaceFolderPath, persistedState]] as const) : [];
    });
    const snapshot: PersistedGitTrackedIndexSnapshot = {
      version: GIT_TRACKED_INDEX_CACHE_VERSION,
      workspaceStates,
    };

    return JSON.stringify(snapshot);
  }
}

function hasPersistableGitBaseChanges(
  previousStates: ReadonlyMap<string, WorkspaceGitState>,
  nextStates: ReadonlyMap<string, WorkspaceGitState>,
): boolean {
  if (previousStates.size !== nextStates.size) {
    return true;
  }

  for (const [workspaceFolderPath, nextState] of nextStates) {
    const previousState = previousStates.get(workspaceFolderPath);

    if (
      !previousState ||
      previousState.repoRootPath !== nextState.repoRootPath ||
      previousState.trackedPaths !== nextState.trackedPaths ||
      previousState.areaMetadata !== nextState.areaMetadata
    ) {
      return true;
    }
  }

  return false;
}

export function scoreGitSessionOverlay(
  overlay: GitSessionOverlay,
  filePath: string,
  areaMetadata: AreaMetadata,
): number {
  let score = overlay.fileWeights.get(filePath) ?? 0;

  for (const allocation of buildAreaPrefixAllocations(
    collectMeaningfulAreaPrefixes(filePath, areaMetadata.packageRootDirectories),
    areaMetadata,
  )) {
    score += allocation.weight * (overlay.areaWeights.get(allocation.key) ?? 0);
  }

  return score;
}

async function loadWorkspaceGitStates(
  folders: readonly vscode.WorkspaceFolder[],
  kind: GitRefreshKind,
  previousStates: ReadonlyMap<string, WorkspaceGitState>,
  log?: (message: string) => void,
  gitOptions: GitOperationOptions = {},
): Promise<ReadonlyMap<string, WorkspaceGitState>> {
  const states = new Map<string, WorkspaceGitState>();
  const resolvedFolders = await Promise.all(
    folders.map(async (folder) => {
      try {
        return await resolveWorkspaceFolderRepoRoot(
          folder,
          previousStates,
          kind === "overlay",
          gitOptions,
        );
      } catch (error) {
        if (isGitOperationAbortError(error)) {
          throw error;
        }

        log?.(`Failed to resolve Git repository for ${folder.name}: ${toErrorMessage(error)}`);
        return { folder };
      }
    }),
  );
  const folderNamesByRepoRoot = new Map<string, string[]>();
  const previousStateByRepoRoot = new Map<string, WorkspaceGitState>();

  for (const resolvedFolder of resolvedFolders) {
    if (!resolvedFolder.repoRootPath) {
      states.set(resolvedFolder.folder.uri.fsPath, {});
      continue;
    }

    const folderNames = folderNamesByRepoRoot.get(resolvedFolder.repoRootPath) ?? [];

    folderNames.push(resolvedFolder.folder.name);
    folderNamesByRepoRoot.set(resolvedFolder.repoRootPath, folderNames);

    const previousState = previousStates.get(resolvedFolder.folder.uri.fsPath);

    if (previousState && !previousStateByRepoRoot.has(resolvedFolder.repoRootPath)) {
      previousStateByRepoRoot.set(resolvedFolder.repoRootPath, previousState);
    }
  }

  const repoStateEntries = await Promise.all(
    [...folderNamesByRepoRoot.entries()].map(
      async ([repoRootPath, folderNames]) =>
        [
          repoRootPath,
          await loadRepoGitState(
            repoRootPath,
            kind,
            previousStateByRepoRoot.get(repoRootPath),
            folderNames,
            log,
            gitOptions,
          ),
        ] as const,
    ),
  );
  const repoStateByRepoRoot = new Map(repoStateEntries);

  for (const resolvedFolder of resolvedFolders) {
    if (!resolvedFolder.repoRootPath) {
      continue;
    }

    states.set(
      resolvedFolder.folder.uri.fsPath,
      repoStateByRepoRoot.get(resolvedFolder.repoRootPath) ?? {},
    );
  }

  return states;
}

async function resolveWorkspaceFolderRepoRoot(
  folder: vscode.WorkspaceFolder,
  previousStates?: ReadonlyMap<string, WorkspaceGitState>,
  preferCachedRoot = false,
  gitOptions: GitOperationOptions = {},
): Promise<{ readonly folder: vscode.WorkspaceFolder; readonly repoRootPath?: string }> {
  if (folder.uri.scheme !== "file") {
    return { folder };
  }

  const cachedRepoRootPath = previousStates?.get(folder.uri.fsPath)?.repoRootPath;

  if (cachedRepoRootPath && preferCachedRoot) {
    return {
      folder,
      repoRootPath: cachedRepoRootPath,
    };
  }

  try {
    return {
      folder,
      repoRootPath: await resolveRepoRootIfPresent(folder.uri.fsPath, gitOptions),
    };
  } catch (error) {
    if (isGitOperationAbortError(error)) {
      throw error;
    }

    if (cachedRepoRootPath) {
      return {
        folder,
        repoRootPath: cachedRepoRootPath,
      };
    }

    throw error;
  }
}

async function loadRepoGitState(
  repoRootPath: string,
  kind: GitRefreshKind,
  previousState: WorkspaceGitState | undefined,
  folderNames: readonly string[],
  log?: (message: string) => void,
  gitOptions: GitOperationOptions = {},
): Promise<WorkspaceGitState> {
  try {
    const canUseOverlayBase =
      kind === "overlay" && isOverlayCapableWorkspaceGitState(previousState, repoRootPath);
    const preloadedStatusSnapshot = canUseOverlayBase
      ? await loadGitStatusSnapshot(repoRootPath, [], gitOptions)
      : undefined;

    if (canUseOverlayBase && preloadedStatusSnapshot) {
      const currentValidation: GitStateValidation = {
        headCommit: preloadedStatusSnapshot.headCommit,
        indexStamp: await loadGitIndexStamp(repoRootPath, gitOptions),
      };

      if (shouldReusePersistedGitState(previousState.validation, currentValidation)) {
        const branchPaths = await loadBranchUniquePaths(
          repoRootPath,
          preloadedStatusSnapshot.upstreamRef,
          gitOptions,
        );
        const sessionOverlay = createSessionOverlay(
          preloadedStatusSnapshot.stagedPaths,
          preloadedStatusSnapshot.modifiedPaths,
          preloadedStatusSnapshot.untrackedPaths,
          branchPaths,
          previousState.areaMetadata,
        );

        log?.(`Refreshed Git session overlay for ${folderNames.join(", ")}.`);

        return {
          ...previousState,
          ignoredPaths: preloadedStatusSnapshot.ignoredPaths,
          ignoredDirectoryPrefixes: preloadedStatusSnapshot.ignoredDirectoryPrefixes,
          repoRootPath,
          sessionOverlay,
          upstreamRef: preloadedStatusSnapshot.upstreamRef,
          validation: currentValidation,
          validationPending: false,
        };
      }

      log?.(`Git base changed for ${folderNames.join(", ")}; reloading tracked files.`);
    }

    const statusSnapshot =
      preloadedStatusSnapshot ?? (await loadGitStatusSnapshot(repoRootPath, [], gitOptions));
    const [trackedPaths, branchPaths, indexStamp] = await Promise.all([
      loadTrackedPaths(repoRootPath, gitOptions),
      loadBranchUniquePaths(repoRootPath, statusSnapshot.upstreamRef, gitOptions),
      loadGitIndexStamp(repoRootPath, gitOptions),
    ]);
    const packageRootDirectories = collectPackageRootDirectories([...trackedPaths]);
    const areaMetadata = buildAreaMetadata([...trackedPaths], packageRootDirectories);
    const sessionOverlay = createSessionOverlay(
      statusSnapshot.stagedPaths,
      statusSnapshot.modifiedPaths,
      statusSnapshot.untrackedPaths,
      branchPaths,
      areaMetadata,
    );

    log?.(`Loaded ${trackedPaths.size} tracked Git files for ${folderNames.join(", ")}.`);

    return {
      areaMetadata,
      ignoredPaths: statusSnapshot.ignoredPaths,
      ignoredDirectoryPrefixes: statusSnapshot.ignoredDirectoryPrefixes,
      repoRootPath,
      sessionOverlay,
      trackedPaths,
      upstreamRef: statusSnapshot.upstreamRef,
      validation: {
        headCommit: statusSnapshot.headCommit,
        indexStamp,
      },
    };
  } catch (error) {
    if (isGitOperationAbortError(error)) {
      return previousState ?? {};
    }

    log?.(`Failed to refresh Git state for ${folderNames.join(", ")}: ${toErrorMessage(error)}`);
    return previousState ?? {};
  }
}

function isOverlayCapableWorkspaceGitState(
  state: WorkspaceGitState | undefined,
  repoRootPath: string,
): state is WorkspaceGitState & {
  readonly areaMetadata: AreaMetadata;
  readonly ignoredDirectoryPrefixes: readonly string[];
  readonly ignoredPaths: ReadonlySet<string>;
  readonly repoRootPath: string;
  readonly sessionOverlay: GitSessionOverlay;
  readonly trackedPaths: ReadonlySet<string>;
} {
  return Boolean(
    state?.repoRootPath === repoRootPath &&
    state.areaMetadata &&
    state.trackedPaths &&
    state.ignoredPaths &&
    state.ignoredDirectoryPrefixes &&
    state.sessionOverlay,
  );
}

function toPersistedWorkspaceGitState(
  state: WorkspaceGitState,
): PersistedWorkspaceGitState | undefined {
  if (
    !state.repoRootPath ||
    !state.areaMetadata ||
    !state.sessionOverlay ||
    !state.trackedPaths ||
    !state.ignoredPaths ||
    !state.ignoredDirectoryPrefixes
  ) {
    return undefined;
  }

  return {
    ignoredDirectoryPrefixes: state.ignoredDirectoryPrefixes,
    ignoredPaths: [...state.ignoredPaths],
    packageRootDirectories: [...state.areaMetadata.packageRootDirectories],
    repoRootPath: state.repoRootPath,
    sessionOverlay: {
      areaWeights: [...state.sessionOverlay.areaWeights.entries()],
      fileWeights: [...state.sessionOverlay.fileWeights.entries()],
    },
    trackedPaths: [...state.trackedPaths],
    upstreamRef: state.upstreamRef,
    validation: state.validation,
  };
}

function restoreWorkspaceGitState(
  persistedState: PersistedWorkspaceGitState,
): WorkspaceGitState | undefined {
  if (
    !persistedState.repoRootPath ||
    !persistedState.packageRootDirectories ||
    !persistedState.sessionOverlay ||
    !persistedState.trackedPaths ||
    !persistedState.ignoredPaths ||
    !persistedState.ignoredDirectoryPrefixes
  ) {
    return undefined;
  }

  return {
    areaMetadata: buildAreaMetadata(
      persistedState.trackedPaths,
      new Set(persistedState.packageRootDirectories),
    ),
    ignoredDirectoryPrefixes: persistedState.ignoredDirectoryPrefixes,
    ignoredPaths: new Set(persistedState.ignoredPaths),
    repoRootPath: persistedState.repoRootPath,
    sessionOverlay: {
      areaWeights: new Map(persistedState.sessionOverlay.areaWeights),
      fileWeights: new Map(persistedState.sessionOverlay.fileWeights),
    },
    trackedPaths: new Set(persistedState.trackedPaths),
    upstreamRef: persistedState.upstreamRef,
    validation: persistedState.validation,
    validationPending: true,
  };
}

function createSessionOverlay(
  stagedPaths: readonly string[],
  modifiedPaths: readonly string[],
  untrackedPaths: readonly string[],
  branchPaths: readonly string[],
  areaMetadata: AreaMetadata,
): GitSessionOverlay {
  const fileWeights = new Map<string, number>();

  addPathWeights(fileWeights, branchPaths, BRANCH_UNIQUE_WEIGHT);
  addPathWeights(fileWeights, modifiedPaths, WORKTREE_MODIFIED_WEIGHT);
  addPathWeights(fileWeights, stagedPaths, WORKTREE_STAGED_WEIGHT);
  addPathWeights(fileWeights, untrackedPaths, WORKTREE_UNTRACKED_WEIGHT);

  const areaWeights = new Map<string, number>();

  for (const [filePath, weight] of fileWeights.entries()) {
    for (const allocation of buildAreaPrefixAllocations(
      collectMeaningfulAreaPrefixes(filePath, areaMetadata.packageRootDirectories),
      areaMetadata,
    )) {
      areaWeights.set(
        allocation.key,
        (areaWeights.get(allocation.key) ?? 0) + weight * allocation.weight,
      );
    }
  }

  return {
    areaWeights,
    fileWeights,
  };
}

async function loadBranchUniquePaths(
  repoRootPath: string,
  upstreamRef: string | undefined,
  gitOptions: GitOperationOptions = {},
): Promise<readonly string[]> {
  if (!upstreamRef) {
    return [];
  }

  try {
    return loadNulSeparatedPaths(
      await runGit(
        repoRootPath,
        ["diff", "--name-only", "-z", "-M", `${upstreamRef}...HEAD`, "--"],
        gitOptions,
      ),
    );
  } catch (error) {
    if (isGitOperationAbortError(error)) {
      throw error;
    }

    return [];
  }
}

function loadNulSeparatedPaths(stdout: string): readonly string[] {
  const paths: string[] = [];
  const seenPaths = new Set<string>();

  for (const entry of stdout.split("\u0000")) {
    const normalizedEntry = normalizePath(entry.trim());

    if (!normalizedEntry || seenPaths.has(normalizedEntry)) {
      continue;
    }

    seenPaths.add(normalizedEntry);
    paths.push(normalizedEntry);
  }

  return paths;
}

function addPathWeights(
  targetWeights: Map<string, number>,
  paths: readonly string[],
  weight: number,
): void {
  if (weight <= 0) {
    return;
  }

  for (const filePath of paths) {
    targetWeights.set(filePath, (targetWeights.get(filePath) ?? 0) + weight);
  }
}

function resolveUriState(
  states: ReadonlyMap<string, WorkspaceGitState>,
  uri: vscode.Uri,
): ResolvedWorkspaceGitState | undefined {
  if (uri.scheme !== "file") {
    return undefined;
  }

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);

  if (!workspaceFolder) {
    return undefined;
  }

  const state = states.get(workspaceFolder.uri.fsPath);

  if (!state?.repoRootPath) {
    return undefined;
  }

  const normalizedFilePath = normalizeFsPath(uri.fsPath);
  const normalizedRepoRootPath = normalizeFsPath(state.repoRootPath);

  if (
    normalizedFilePath !== normalizedRepoRootPath &&
    !normalizedFilePath.startsWith(`${normalizedRepoRootPath}/`)
  ) {
    return undefined;
  }

  return {
    repoRelativePath: normalizePath(path.relative(state.repoRootPath, uri.fsPath)),
    state: state as WorkspaceGitState & {
      readonly repoRootPath: string;
    },
  };
}

function selectRefreshFolders(
  folders: readonly vscode.WorkspaceFolder[],
  workspaceFolderPaths: readonly string[] | undefined,
): readonly vscode.WorkspaceFolder[] {
  if (!workspaceFolderPaths) {
    return folders;
  }

  const targetPaths = new Set(workspaceFolderPaths);

  return folders.filter((folder) => targetPaths.has(folder.uri.fsPath));
}

function collectWorkspaceFolderPaths(uris: readonly vscode.Uri[]): readonly string[] | undefined {
  const folderPaths = new Set<string>();

  for (const uri of uris) {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);

    if (workspaceFolder) {
      folderPaths.add(workspaceFolder.uri.fsPath);
    }
  }

  return folderPaths.size > 0 ? [...folderPaths] : undefined;
}

function shouldFullyRefreshSavedDocument(uri: vscode.Uri): boolean {
  return path.posix.basename(normalizePath(uri.fsPath)) === GIT_IGNORE_FILE_BASENAME;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
