import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  CONTRIBUTOR_RELATIONSHIP_CACHE_MAX_AGE_MS,
  CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION,
  isCachedContributorStateFresh,
  shouldRestoreCachedContributorState,
} from "./contributor-relationship-cache";
import { recordObservedRepoHead } from "./contributor-history-refresh";
import {
  buildContributorSearchProfile,
  buildContributorRelationshipGraph,
  formatContributorIdentity,
  rankContributorFiles,
  rankFileExperts,
  rankContributorRelationships,
  type ContributorSearchProfile,
  type ContributorIdentity,
  type ContributorNavigationGraph,
  type ContributorRelationshipGraph,
  type ContributorRelationship,
  type ContributorSelector,
  type ContributorSummary,
  type ContributorTouch,
} from "./contributor-relationship-model";
import { createContributorTouchCollector } from "./contributor-touch-parser";
import {
  type GitOperationOptions,
  loadGitIndexStamp,
  loadTrackedPaths,
  resolveRepoRoot,
  runGit,
  visitNulSeparatedGitRecords,
} from "./git-utils";
import { normalizePath } from "./workspace-path";

const CACHE_VERSION = CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION;
const COLD_HISTORY_IDLE_DELAY_MS = 1_500;
const CONTRIBUTOR_HISTORY_WINDOW_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIELD_SEPARATOR = "\u001f";
const GIT_REF_REFRESH_DEBOUNCE_MS = 2_000;
const MAX_TOP_CONTRIBUTORS = 8;
const MAX_CONTRIBUTOR_HISTORY_COMMITS = 20_000;
const MAX_CONTRIBUTOR_HISTORY_PATH_RECORDS = 250_000;
const MIN_FRESHNESS_TIMER_DELAY_MS = 1_000;

export type WorkspaceContributorRelationshipStatus =
  | "ready"
  | "not-git"
  | "no-history"
  | "no-current-contributor";

export interface WorkspaceContributorRelationshipSnapshot {
  readonly workspaceFolderName: string;
  readonly workspaceFolderPath: string;
  readonly repoRootPath?: string;
  readonly status: WorkspaceContributorRelationshipStatus;
  readonly configuredContributor?: ContributorSelector;
  readonly currentContributor?: ContributorIdentity;
  readonly currentContributorFileCount: number;
  readonly currentContributorCommitCount: number;
  readonly currentContributorAreaFastWeight: number;
  readonly currentContributorAreaSlowWeight: number;
  readonly currentContributorFileFastWeight: number;
  readonly currentContributorFileSlowWeight: number;
  readonly trackedFileCount: number;
  readonly contributorCount: number;
  readonly contributors: readonly ContributorSummary[];
  readonly relationships: readonly ContributorRelationship[];
  readonly topContributors: readonly ContributorSummary[];
}

interface ContributorFileExpertEvidence {
  readonly broadness: number;
  readonly contributor: ContributorIdentity;
  readonly durableWeight: number;
  readonly expertiseScore: number;
  readonly lastCommitAgeDays: number;
  readonly recentCommitCount: number;
  readonly recentWeight: number;
  readonly touchedCommitCount: number;
  readonly touchedFileCount: number;
}

interface ContributorFileExpertsInspection {
  readonly experts: readonly ContributorFileExpertEvidence[];
  readonly relativePath: string;
  readonly workspaceFolderName: string;
  readonly workspaceFolderPath: string;
}

interface ContributorHistoricalFileEvidence {
  readonly durableWeight: number;
  readonly path: string;
  readonly recentWeight: number;
  readonly relevanceScore: number;
}

interface ContributorHistoricalFilesInspection {
  readonly contributor: ContributorIdentity;
  readonly files: readonly ContributorHistoricalFileEvidence[];
  readonly repoRootPath: string;
  readonly workspaceFolderName: string;
  readonly workspaceFolderPath: string;
}

interface WorkspaceContributorSearchState {
  readonly profile: ContributorSearchProfile;
  readonly repoRootPath: string;
  readonly workspaceFolderPath: string;
}

interface CachedContributorSearchState {
  readonly contributorKey: string;
  readonly areaSubtreeFileCounts: readonly [string, number][];
  readonly currentPathToLineageKey: readonly [string, string][];
  readonly fileWeights: readonly [string, number][];
  readonly ownerShares: readonly [string, number][];
  readonly packageRootDirectories: readonly string[];
  readonly teamAreaWeights: readonly [string, number][];
  readonly teamFileWeights: readonly [string, number][];
  readonly teammateCount: number;
}

interface CachedContributorNavigationGraph {
  readonly contributors: readonly ContributorSummary[];
  readonly contributorFileFastWeights: readonly [string, readonly [string, number][]][];
  readonly contributorFileSlowWeights: readonly [string, readonly [string, number][]][];
  readonly currentPathByLineageKey: readonly [string, string][];
  readonly currentPathToLineageKey: readonly [string, string][];
  readonly identitiesByKey: readonly [string, ContributorIdentity][];
}

interface CachedWorkspaceContributorRelationshipState {
  readonly configuredContributor?: ContributorSelector;
  readonly headCommit: string;
  readonly indexStamp?: string;
  readonly refreshedAtMs: number;
  readonly navigationGraph?: CachedContributorNavigationGraph;
  readonly searchState?: CachedContributorSearchState;
  readonly snapshot: WorkspaceContributorRelationshipSnapshot;
  readonly version: number;
}

interface RepoContributorRelationshipState {
  readonly graph?: ContributorRelationshipGraph;
  readonly headCommit?: string;
  readonly navigationGraph?: ContributorNavigationGraph;
  readonly refreshedAtMs: number;
  readonly searchState?: WorkspaceContributorSearchState;
  readonly snapshot: WorkspaceContributorRelationshipSnapshot;
}

interface WorkspaceContributorRelationshipState {
  readonly refreshedAtMs?: number;
  readonly searchState?: WorkspaceContributorSearchState;
  readonly snapshot: WorkspaceContributorRelationshipSnapshot;
}

interface CachedRepoContributorRelationshipState {
  readonly isFresh: boolean;
  readonly state: RepoContributorRelationshipState;
}

export class ContributorRelationshipIndex implements vscode.Disposable {
  private readonly abortController = new AbortController();
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly observedRepoHeads = new Map<string, string | undefined>();
  private readonly snapshots = new Map<string, Promise<WorkspaceContributorRelationshipState>>();
  private readonly repoSnapshots = new Map<string, Promise<RepoContributorRelationshipState>>();
  private readonly repoBuilds = new Map<string, Promise<RepoContributorRelationshipState>>();
  private readonly states = new Map<string, WorkspaceContributorRelationshipState>();
  private readonly disposables: vscode.Disposable[] = [];
  private backgroundWarmPromise: Promise<void> | undefined;
  private freshnessTimer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private historyRefreshCompletedRequest = 0;
  private historyRefreshPromise: Promise<void> | undefined;
  private historyRefreshRequested = 0;
  private historyRefCheckTimer: ReturnType<typeof setTimeout> | undefined;
  private historyRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private isBackgroundWarmStarted = false;
  private isBackgroundRefreshEnabled: boolean;
  private isDisposed = false;
  private pendingHistoryRefreshIsForced = false;

  readonly onDidChange = this.emitter.event;

  constructor(
    private readonly cacheDirectoryPath?: string,
    private readonly log?: (message: string) => void,
    options: { readonly backgroundRefresh?: boolean } = {},
  ) {
    this.isBackgroundRefreshEnabled = options.backgroundRefresh ?? true;
    const headWatcher = vscode.workspace.createFileSystemWatcher("**/.git/HEAD");
    const refsWatcher = vscode.workspace.createFileSystemWatcher("**/.git/refs/**");
    const packedRefsWatcher = vscode.workspace.createFileSystemWatcher("**/.git/packed-refs");
    const checkHead = (): void => this.scheduleHistoryRefCheck();

    this.disposables.push(
      this.emitter,
      headWatcher,
      refsWatcher,
      packedRefsWatcher,
      headWatcher.onDidCreate(checkHead),
      headWatcher.onDidChange(checkHead),
      headWatcher.onDidDelete(checkHead),
      refsWatcher.onDidCreate(checkHead),
      refsWatcher.onDidChange(checkHead),
      refsWatcher.onDidDelete(checkHead),
      packedRefsWatcher.onDidCreate(checkHead),
      packedRefsWatcher.onDidChange(checkHead),
      packedRefsWatcher.onDidDelete(checkHead),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.generation += 1;
        this.snapshots.clear();
        this.repoSnapshots.clear();
        this.repoBuilds.clear();

        const activeFolderPaths = new Set(
          (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
        );

        for (const workspaceFolderPath of this.states.keys()) {
          if (!activeFolderPaths.has(workspaceFolderPath)) {
            this.states.delete(workspaceFolderPath);
          }
        }

        this.emitter.fire();
        this.requestHistoryRefresh(COLD_HISTORY_IDLE_DELAY_MS, false);
      }),
    );
  }

  startBackgroundWarm(): Promise<void> {
    if (!this.isBackgroundRefreshEnabled) {
      return Promise.resolve();
    }

    if (this.backgroundWarmPromise) {
      return this.backgroundWarmPromise;
    }

    this.isBackgroundWarmStarted = true;
    this.backgroundWarmPromise = this.restoreCachedStatesInBackground()
      .then((needsColdRefresh) => {
        if (needsColdRefresh && this.historyRefreshRequested === 0) {
          this.requestHistoryRefresh(COLD_HISTORY_IDLE_DELAY_MS, false);
        } else if (this.historyRefreshRequested > this.historyRefreshCompletedRequest) {
          this.scheduleHistoryRefresh(COLD_HISTORY_IDLE_DELAY_MS);
        }

        this.scheduleNextFreshnessRefresh();
      })
      .catch((error) => {
        this.log?.(
          `Failed to restore contributor relationships in the background: ${toErrorMessage(error)}`,
        );
        this.requestHistoryRefresh(COLD_HISTORY_IDLE_DELAY_MS, false);
      });

    return this.backgroundWarmPromise;
  }

  setBackgroundRefreshEnabled(enabled: boolean): void {
    if (this.isBackgroundRefreshEnabled === enabled) {
      return;
    }

    this.isBackgroundRefreshEnabled = enabled;

    if (!enabled) {
      this.generation += 1;
      this.snapshots.clear();
      this.repoSnapshots.clear();
      this.repoBuilds.clear();
      this.historyRefreshCompletedRequest = this.historyRefreshRequested;

      if (this.freshnessTimer) {
        clearTimeout(this.freshnessTimer);
        this.freshnessTimer = undefined;
      }

      if (this.historyRefreshTimer) {
        clearTimeout(this.historyRefreshTimer);
        this.historyRefreshTimer = undefined;
      }

      return;
    }

    if (this.backgroundWarmPromise) {
      this.requestHistoryRefresh(COLD_HISTORY_IDLE_DELAY_MS, false);
    } else {
      void this.startBackgroundWarm();
    }
  }

  async ready(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];

    await Promise.allSettled(folders.map(async (folder) => this.getState(folder)));
  }

  async inspectWorkspaceFolders(): Promise<readonly WorkspaceContributorRelationshipSnapshot[]> {
    return this.inspectWorkspaceFoldersForSelection();
  }

  async inspectWorkspaceFoldersForSelection(
    selectedContributorKeysByWorkspaceFolderPath: ReadonlyMap<string, string> = new Map(),
  ): Promise<readonly WorkspaceContributorRelationshipSnapshot[]> {
    const folders = vscode.workspace.workspaceFolders ?? [];

    return Promise.all(
      folders.map(async (folder) => {
        const selectedContributorKey = selectedContributorKeysByWorkspaceFolderPath.get(
          folder.uri.fsPath,
        );

        return this.inspectWorkspaceFolder(folder, selectedContributorKey);
      }),
    );
  }

  getSearchState(workspaceFolderPath: string): WorkspaceContributorSearchState | undefined {
    return this.states.get(workspaceFolderPath)?.searchState;
  }

  getLoadedSnapshots(): readonly WorkspaceContributorRelationshipSnapshot[] {
    const folders = vscode.workspace.workspaceFolders ?? [];

    return folders.flatMap((folder) => {
      const snapshot = this.states.get(folder.uri.fsPath)?.snapshot;

      return snapshot ? [snapshot] : [];
    });
  }

  async inspectFileExperts(
    workspaceFolderPath: string,
    absoluteFilePath: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ContributorFileExpertsInspection | undefined> {
    const graphState = await this.getWorkspaceGraph(workspaceFolderPath, options.signal);

    if (!graphState) {
      return undefined;
    }

    options.signal?.throwIfAborted();

    const relativePath = normalizePath(path.relative(graphState.repoRootPath, absoluteFilePath));

    if (!relativePath || relativePath.startsWith("..")) {
      return undefined;
    }

    return {
      experts: rankFileExperts(graphState.graph, relativePath),
      relativePath,
      workspaceFolderName: graphState.folder.name,
      workspaceFolderPath,
    };
  }

  async inspectContributorFiles(
    workspaceFolderPath: string,
    contributorKey: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ContributorHistoricalFilesInspection | undefined> {
    const graphState = await this.getWorkspaceGraph(workspaceFolderPath, options.signal);

    if (!graphState) {
      return undefined;
    }

    options.signal?.throwIfAborted();

    const contributor = graphState.graph.identitiesByKey.get(contributorKey);

    if (!contributor) {
      return undefined;
    }

    return {
      contributor,
      files: rankContributorFiles(graphState.graph, contributorKey),
      repoRootPath: graphState.repoRootPath,
      workspaceFolderName: graphState.folder.name,
      workspaceFolderPath,
    };
  }

  dispose(): void {
    this.isDisposed = true;
    this.abortController.abort();
    this.generation += 1;

    if (this.freshnessTimer) {
      clearTimeout(this.freshnessTimer);
      this.freshnessTimer = undefined;
    }

    if (this.historyRefreshTimer) {
      clearTimeout(this.historyRefreshTimer);
      this.historyRefreshTimer = undefined;
    }

    if (this.historyRefCheckTimer) {
      clearTimeout(this.historyRefCheckTimer);
      this.historyRefCheckTimer = undefined;
    }

    this.snapshots.clear();
    this.repoSnapshots.clear();
    this.repoBuilds.clear();
    this.observedRepoHeads.clear();
    this.states.clear();

    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private getState(folder: vscode.WorkspaceFolder): Promise<WorkspaceContributorRelationshipState> {
    const existingSnapshot = this.snapshots.get(folder.uri.fsPath);

    if (existingSnapshot) {
      return existingSnapshot;
    }

    const generation = this.generation;
    let snapshotPromise: Promise<WorkspaceContributorRelationshipState>;

    snapshotPromise = this.loadWorkspaceState(folder)
      .then((state) => {
        if (
          generation === this.generation &&
          this.snapshots.get(folder.uri.fsPath) === snapshotPromise
        ) {
          this.publishWorkspaceState(folder.uri.fsPath, state);
        }

        return state;
      })
      .catch((error) => {
        if (this.snapshots.get(folder.uri.fsPath) === snapshotPromise) {
          this.snapshots.delete(folder.uri.fsPath);
        }

        throw error;
      });

    this.snapshots.set(folder.uri.fsPath, snapshotPromise);

    return snapshotPromise;
  }

  private async getWorkspaceGraph(
    workspaceFolderPath: string,
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly folder: vscode.WorkspaceFolder;
        readonly graph: ContributorNavigationGraph;
        readonly repoRootPath: string;
      }
    | undefined
  > {
    signal?.throwIfAborted();

    const folder = (vscode.workspace.workspaceFolders ?? []).find(
      (candidate) => candidate.uri.fsPath === workspaceFolderPath,
    );

    if (!folder || folder.uri.scheme !== "file") {
      return undefined;
    }

    const state = await waitForPromiseOrAbort(this.getState(folder), signal);
    const repoRootPath = state.snapshot.repoRootPath;

    if (!repoRootPath) {
      return undefined;
    }

    const repoState = await waitForPromiseOrAbort(
      this.getRepoState(repoRootPath, folder, {
        requireNavigationGraph: true,
      }),
      signal,
    );

    signal?.throwIfAborted();

    const navigationGraph = repoState.graph ?? repoState.navigationGraph;

    return navigationGraph
      ? {
          folder,
          graph: navigationGraph,
          repoRootPath,
        }
      : undefined;
  }

  private async loadWorkspaceState(
    folder: vscode.WorkspaceFolder,
  ): Promise<WorkspaceContributorRelationshipState> {
    if (folder.uri.scheme !== "file") {
      return {
        snapshot: createEmptySnapshot(folder, "not-git"),
      };
    }

    let repoRootPath: string;

    try {
      repoRootPath = await resolveRepoRoot(folder.uri.fsPath);
    } catch {
      return {
        snapshot: createEmptySnapshot(folder, "not-git"),
      };
    }

    const repoState = await this.getRepoState(repoRootPath, folder);

    return materializeWorkspaceContributorRelationshipState(folder, repoState);
  }

  private getRepoState(
    repoRootPath: string,
    folder: vscode.WorkspaceFolder,
    options: {
      readonly requireGraph?: boolean;
      readonly requireNavigationGraph?: boolean;
    } = {},
  ): Promise<RepoContributorRelationshipState> {
    const requireGraph = options.requireGraph ?? false;
    const requireNavigationGraph = options.requireNavigationGraph ?? false;
    const existingRepoSnapshot = this.repoSnapshots.get(repoRootPath);

    if (!requireGraph && !requireNavigationGraph && existingRepoSnapshot) {
      return existingRepoSnapshot;
    }

    if (requireGraph || requireNavigationGraph) {
      const existingBuild = this.repoBuilds.get(repoRootPath);

      if (existingBuild) {
        return existingBuild;
      }

      if (existingRepoSnapshot) {
        let upgradedSnapshot: Promise<RepoContributorRelationshipState>;

        upgradedSnapshot = existingRepoSnapshot
          .then((state) =>
            state.graph || (requireNavigationGraph && state.navigationGraph)
              ? state
              : loadRepoContributorRelationshipState(
                  folder,
                  repoRootPath,
                  this.cacheDirectoryPath,
                  this.log,
                  {
                    preferCache: false,
                    signal: this.abortController.signal,
                  },
                ),
          )
          .then((state) => this.rememberRepoState(repoRootPath, state))
          .catch((error) => {
            if (this.repoSnapshots.get(repoRootPath) === upgradedSnapshot) {
              this.repoSnapshots.delete(repoRootPath);
            }

            throw error;
          })
          .finally(() => {
            if (this.repoBuilds.get(repoRootPath) === upgradedSnapshot) {
              this.repoBuilds.delete(repoRootPath);
            }
          });

        this.repoBuilds.set(repoRootPath, upgradedSnapshot);
        this.repoSnapshots.set(repoRootPath, upgradedSnapshot);

        return upgradedSnapshot;
      }
    }

    return this.reloadRepoState(repoRootPath, folder, {
      preferCache: !requireGraph,
    });
  }

  private reloadRepoState(
    repoRootPath: string,
    folder: vscode.WorkspaceFolder,
    options: { readonly preferCache: boolean },
  ): Promise<RepoContributorRelationshipState> {
    if (!options.preferCache) {
      const existingBuild = this.repoBuilds.get(repoRootPath);

      if (existingBuild) {
        return existingBuild;
      }
    }

    let repoSnapshotPromise: Promise<RepoContributorRelationshipState>;

    repoSnapshotPromise = loadRepoContributorRelationshipState(
      folder,
      repoRootPath,
      this.cacheDirectoryPath,
      this.log,
      {
        ...options,
        signal: this.abortController.signal,
      },
    )
      .then((state) => this.rememberRepoState(repoRootPath, state))
      .catch((error) => {
        if (this.repoSnapshots.get(repoRootPath) === repoSnapshotPromise) {
          this.repoSnapshots.delete(repoRootPath);
        }

        throw error;
      })
      .finally(() => {
        if (!options.preferCache && this.repoBuilds.get(repoRootPath) === repoSnapshotPromise) {
          this.repoBuilds.delete(repoRootPath);
        }
      });

    this.repoSnapshots.set(repoRootPath, repoSnapshotPromise);

    if (!options.preferCache) {
      this.repoBuilds.set(repoRootPath, repoSnapshotPromise);
    }

    return repoSnapshotPromise;
  }

  private publishWorkspaceState(
    workspaceFolderPath: string,
    state: WorkspaceContributorRelationshipState,
  ): void {
    if (this.states.get(workspaceFolderPath) === state) {
      return;
    }

    this.states.set(workspaceFolderPath, state);
    this.scheduleNextFreshnessRefresh();
    this.emitter.fire();
  }

  private async restoreCachedStatesInBackground(): Promise<boolean> {
    const generation = this.generation;
    const folders = vscode.workspace.workspaceFolders ?? [];
    const resolvedFolders = await Promise.all(
      folders.map(async (folder) => {
        if (folder.uri.scheme !== "file") {
          return { folder };
        }

        try {
          return {
            folder,
            repoRootPath: await resolveRepoRoot(folder.uri.fsPath),
          };
        } catch {
          return { folder };
        }
      }),
    );

    if (generation !== this.generation || this.isDisposed) {
      return true;
    }

    const foldersByRepoRoot = new Map<
      string,
      {
        readonly folder: vscode.WorkspaceFolder;
        readonly repoRootPath?: string;
      }[]
    >();
    const nextStates = new Map<string, WorkspaceContributorRelationshipState>();
    let needsColdRefresh = false;

    for (const resolvedFolder of resolvedFolders) {
      if (!resolvedFolder.repoRootPath) {
        if (!this.states.has(resolvedFolder.folder.uri.fsPath)) {
          nextStates.set(resolvedFolder.folder.uri.fsPath, {
            snapshot: createEmptySnapshot(resolvedFolder.folder, "not-git"),
          });
        }

        continue;
      }

      const repoFolders = foldersByRepoRoot.get(resolvedFolder.repoRootPath) ?? [];

      repoFolders.push(resolvedFolder);
      foldersByRepoRoot.set(resolvedFolder.repoRootPath, repoFolders);
    }

    for (const [repoRootPath, repoFolders] of foldersByRepoRoot) {
      const representativeFolder = repoFolders[0]?.folder;

      if (!representativeFolder) {
        continue;
      }

      let repoState: RepoContributorRelationshipState | undefined;
      let isFresh = false;
      const existingRepoSnapshot = this.repoSnapshots.get(repoRootPath);

      if (existingRepoSnapshot) {
        try {
          repoState = await existingRepoSnapshot;
          isFresh = isCachedContributorStateFresh({
            refreshedAtMs: repoState.refreshedAtMs,
          });
        } catch {
          needsColdRefresh = true;
        }
      } else {
        const cachedState = await tryLoadCachedRepoContributorRelationshipState(
          representativeFolder,
          repoRootPath,
          this.cacheDirectoryPath,
          this.log,
        );
        const racedRepoSnapshot = this.repoSnapshots.get(repoRootPath);

        if (racedRepoSnapshot) {
          try {
            repoState = await racedRepoSnapshot;
            isFresh = isCachedContributorStateFresh({
              refreshedAtMs: repoState.refreshedAtMs,
            });
          } catch {
            needsColdRefresh = true;
          }
        } else if (cachedState) {
          repoState = cachedState.state;
          isFresh = cachedState.isFresh;
          this.rememberRepoState(repoRootPath, repoState);
          this.repoSnapshots.set(repoRootPath, Promise.resolve(repoState));
        }
      }

      if (!repoState) {
        needsColdRefresh = true;
        continue;
      }

      needsColdRefresh ||= !isFresh;

      for (const { folder } of repoFolders) {
        if (this.snapshots.has(folder.uri.fsPath)) {
          continue;
        }

        const workspaceState = materializeWorkspaceContributorRelationshipState(folder, repoState);

        this.snapshots.set(folder.uri.fsPath, Promise.resolve(workspaceState));
        nextStates.set(folder.uri.fsPath, workspaceState);
      }
    }

    if (generation !== this.generation || this.isDisposed) {
      return true;
    }

    let didPublish = false;

    for (const [workspaceFolderPath, state] of nextStates) {
      if (this.states.get(workspaceFolderPath) === state) {
        continue;
      }

      this.states.set(workspaceFolderPath, state);
      didPublish = true;
    }

    if (didPublish) {
      this.emitter.fire();
    }

    return needsColdRefresh;
  }

  private requestHistoryRefresh(delayMs: number, force: boolean): void {
    if (!this.isBackgroundRefreshEnabled) {
      return;
    }

    this.historyRefreshRequested += 1;
    this.pendingHistoryRefreshIsForced ||= force;

    if (this.isBackgroundWarmStarted) {
      this.scheduleHistoryRefresh(delayMs);
    }
  }

  private rememberRepoState(
    repoRootPath: string,
    state: RepoContributorRelationshipState,
  ): RepoContributorRelationshipState {
    recordObservedRepoHead(this.observedRepoHeads, repoRootPath, state.headCommit);

    return state;
  }

  private scheduleHistoryRefCheck(): void {
    if (this.isDisposed) {
      return;
    }

    if (this.historyRefCheckTimer) {
      clearTimeout(this.historyRefCheckTimer);
    }

    this.historyRefCheckTimer = setTimeout(() => {
      this.historyRefCheckTimer = undefined;
      void this.refreshIfCheckedOutHistoryChanged();
    }, GIT_REF_REFRESH_DEBOUNCE_MS);
  }

  private async refreshIfCheckedOutHistoryChanged(): Promise<void> {
    if (this.isDisposed) {
      return;
    }

    const folders = vscode.workspace.workspaceFolders ?? [];
    const repoRoots = new Set(
      folders.flatMap((folder) => {
        const repoRootPath = this.states.get(folder.uri.fsPath)?.snapshot.repoRootPath;

        return repoRootPath ? [repoRootPath] : [];
      }),
    );

    await Promise.all(
      folders.map(async (folder) => {
        if (folder.uri.scheme !== "file" || this.isDisposed) {
          return;
        }

        try {
          repoRoots.add(await resolveRepoRoot(folder.uri.fsPath));
        } catch {
          // Non-Git workspace folders have no contributor history to refresh.
        }
      }),
    );

    const heads = await Promise.all(
      [...repoRoots].map(
        async (repoRootPath) => [repoRootPath, await loadHeadCommit(repoRootPath)] as const,
      ),
    );

    if (this.isDisposed) {
      return;
    }

    let didHeadChange = false;

    for (const [repoRootPath, headCommit] of heads) {
      didHeadChange =
        recordObservedRepoHead(this.observedRepoHeads, repoRootPath, headCommit) || didHeadChange;
    }

    if (!didHeadChange) {
      return;
    }

    this.generation += 1;
    this.snapshots.clear();
    this.repoSnapshots.clear();
    this.repoBuilds.clear();
    this.requestHistoryRefresh(0, true);
  }

  private scheduleHistoryRefresh(delayMs: number): void {
    if (this.isDisposed) {
      return;
    }

    if (this.historyRefreshTimer) {
      clearTimeout(this.historyRefreshTimer);
    }

    this.historyRefreshTimer = setTimeout(() => {
      this.historyRefreshTimer = undefined;
      void this.drainHistoryRefreshes();
    }, delayMs);
  }

  private drainHistoryRefreshes(): Promise<void> {
    if (this.historyRefreshPromise) {
      return this.historyRefreshPromise;
    }

    const refreshPromise = (async () => {
      if (this.isDisposed || this.historyRefreshCompletedRequest >= this.historyRefreshRequested) {
        return;
      }

      const targetRequest = this.historyRefreshRequested;
      const targetGeneration = this.generation;
      const force = this.pendingHistoryRefreshIsForced;

      this.pendingHistoryRefreshIsForced = false;

      try {
        if (force || !this.areAllActiveStatesFresh()) {
          await this.refreshWorkspaceStatesFromHistory(targetGeneration, force);
        }
      } catch (error) {
        this.log?.(
          `Failed to refresh contributor relationships in the background: ${toErrorMessage(error)}`,
        );
      }

      this.historyRefreshCompletedRequest = targetRequest;
    })().finally(() => {
      if (this.historyRefreshPromise === refreshPromise) {
        this.historyRefreshPromise = undefined;
      }

      this.scheduleNextFreshnessRefresh();

      if (!this.isDisposed && this.historyRefreshCompletedRequest < this.historyRefreshRequested) {
        // Git clients can rewrite several refs while one history build is in
        // flight. Wait for a quiet period instead of chaining expensive
        // rebuilds back-to-back.
        this.scheduleHistoryRefresh(GIT_REF_REFRESH_DEBOUNCE_MS);
      }
    });

    this.historyRefreshPromise = refreshPromise;

    return refreshPromise;
  }

  private async refreshWorkspaceStatesFromHistory(
    generation: number,
    force: boolean,
  ): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const resolvedFolders = await Promise.all(
      folders.map(async (folder) => {
        if (folder.uri.scheme !== "file") {
          return { folder };
        }

        try {
          return {
            folder,
            repoRootPath: await resolveRepoRoot(folder.uri.fsPath),
          };
        } catch {
          return { folder };
        }
      }),
    );

    if (generation !== this.generation || this.isDisposed) {
      return;
    }

    const foldersByRepoRoot = new Map<
      string,
      {
        readonly folder: vscode.WorkspaceFolder;
        readonly repoRootPath?: string;
      }[]
    >();

    for (const resolvedFolder of resolvedFolders) {
      if (!resolvedFolder.repoRootPath) {
        continue;
      }

      const repoFolders = foldersByRepoRoot.get(resolvedFolder.repoRootPath) ?? [];

      repoFolders.push(resolvedFolder);
      foldersByRepoRoot.set(resolvedFolder.repoRootPath, repoFolders);
    }

    const refreshedRepoStates = await Promise.all(
      [...foldersByRepoRoot.entries()].map(async ([repoRootPath, repoFolders]) => {
        const representativeFolder = repoFolders[0]?.folder;

        if (!representativeFolder) {
          return { repoFolders, repoRootPath };
        }

        try {
          const state = force
            ? await this.reloadRepoState(repoRootPath, representativeFolder, {
                preferCache: false,
              })
            : await this.getRepoState(repoRootPath, representativeFolder, {
                requireGraph: true,
              });

          return {
            repoFolders,
            repoRootPath,
            state,
          };
        } catch (error) {
          this.log?.(
            `Failed to rebuild contributor relationships for ${representativeFolder.name}: ${toErrorMessage(
              error,
            )}`,
          );

          return { repoFolders, repoRootPath };
        }
      }),
    );

    if (generation !== this.generation || this.isDisposed) {
      return;
    }

    let didPublish = false;

    for (const { repoFolders, state } of refreshedRepoStates) {
      if (!state) {
        continue;
      }

      for (const { folder } of repoFolders) {
        const workspaceState = materializeWorkspaceContributorRelationshipState(folder, state);

        this.snapshots.set(folder.uri.fsPath, Promise.resolve(workspaceState));

        if (this.states.get(folder.uri.fsPath) !== workspaceState) {
          this.states.set(folder.uri.fsPath, workspaceState);
          didPublish = true;
        }
      }
    }

    if (didPublish) {
      this.emitter.fire();
    }
  }

  private areAllActiveStatesFresh(nowMs = Date.now()): boolean {
    const folders = vscode.workspace.workspaceFolders ?? [];

    return folders.every((folder) => {
      const state = this.states.get(folder.uri.fsPath);

      if (!state) {
        return false;
      }

      if (state.snapshot.status === "not-git") {
        return true;
      }

      return (
        state.refreshedAtMs !== undefined &&
        isCachedContributorStateFresh({ refreshedAtMs: state.refreshedAtMs }, nowMs)
      );
    });
  }

  private scheduleNextFreshnessRefresh(): void {
    if (!this.isBackgroundRefreshEnabled || !this.isBackgroundWarmStarted || this.isDisposed) {
      return;
    }

    if (this.freshnessTimer) {
      clearTimeout(this.freshnessTimer);
      this.freshnessTimer = undefined;
    }

    const activeFolderPaths = new Set(
      (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
    );
    const refreshedAtValues = [...this.states.entries()].flatMap(([workspaceFolderPath, state]) =>
      activeFolderPaths.has(workspaceFolderPath) && state.refreshedAtMs !== undefined
        ? [state.refreshedAtMs]
        : [],
    );

    if (!refreshedAtValues.length) {
      return;
    }

    const nextRefreshAtMs =
      Math.min(...refreshedAtValues) + CONTRIBUTOR_RELATIONSHIP_CACHE_MAX_AGE_MS;
    const delayMs = Math.max(
      COLD_HISTORY_IDLE_DELAY_MS,
      nextRefreshAtMs - Date.now(),
      MIN_FRESHNESS_TIMER_DELAY_MS,
    );

    this.freshnessTimer = setTimeout(() => {
      this.freshnessTimer = undefined;
      this.requestHistoryRefresh(0, true);
    }, delayMs);
  }

  private async inspectWorkspaceFolder(
    folder: vscode.WorkspaceFolder,
    selectedContributorKey?: string,
  ): Promise<WorkspaceContributorRelationshipSnapshot> {
    if (!selectedContributorKey) {
      return (await this.getState(folder)).snapshot;
    }

    const state = await this.getState(folder);

    if (state.snapshot.currentContributor?.key === selectedContributorKey) {
      return state.snapshot;
    }

    if (folder.uri.scheme !== "file") {
      return state.snapshot;
    }

    const repoRootPath = state.snapshot.repoRootPath;

    if (!repoRootPath) {
      return state.snapshot;
    }

    const repoState = await this.getRepoState(repoRootPath, folder, {
      requireGraph: true,
    });

    return materializeWorkspaceContributorRelationshipSnapshotForSelection(
      folder,
      repoState,
      selectedContributorKey,
    );
  }
}

async function loadRepoContributorRelationshipState(
  folder: vscode.WorkspaceFolder,
  repoRootPath: string,
  cacheDirectoryPath: string | undefined,
  log?: (message: string) => void,
  options: {
    readonly preferCache?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<RepoContributorRelationshipState> {
  log?.(`Loading contributor relationships for ${folder.name}...`);
  const [configuredContributor, headCommit, indexStamp] = await Promise.all([
    loadConfiguredContributor(repoRootPath),
    loadHeadCommit(repoRootPath),
    loadGitIndexStamp(repoRootPath),
  ]);
  const cachedState =
    options.preferCache === false
      ? undefined
      : await loadCachedState(
          cacheDirectoryPath,
          repoRootPath,
          configuredContributor,
          headCommit,
          indexStamp,
        );

  if (cachedState) {
    log?.(
      `Restored ${cachedState.isFresh ? "fresh" : "stale"} contributor relationships for ${
        folder.name
      } from cache.`,
    );

    return restoreCachedRepoState(cachedState.state, configuredContributor, repoRootPath);
  }

  const loadStartedAtMs = Date.now();
  const [trackedPaths, contributorTouches] = await Promise.all([
    loadTrackedPaths(repoRootPath, options),
    loadContributorTouches(repoRootPath, options),
  ]);
  const loadElapsedMs = Date.now() - loadStartedAtMs;
  const buildStartedAtMs = Date.now();
  log?.(
    `Building contributor relationship graph for ${folder.name}: commits=${contributorTouches.length}, trackedFiles=${trackedPaths.size}.`,
  );
  const graph = buildContributorRelationshipGraph(contributorTouches, {
    currentContributor: configuredContributor,
    trackedPaths,
  });
  const refreshedAtMs = Date.now();
  const buildElapsedMs = Date.now() - buildStartedAtMs;
  const topContributors = graph.contributors.slice(0, MAX_TOP_CONTRIBUTORS);

  if (!graph.contributors.length) {
    const snapshot: WorkspaceContributorRelationshipSnapshot = {
      ...createEmptySnapshot(folder, "no-history"),
      repoRootPath,
      configuredContributor,
      trackedFileCount: trackedPaths.size,
      topContributors,
      contributors: graph.contributors,
    };
    const state: RepoContributorRelationshipState = {
      graph,
      headCommit,
      navigationGraph: graph,
      refreshedAtMs,
      snapshot,
    };

    await saveCachedState(
      cacheDirectoryPath,
      repoRootPath,
      configuredContributor,
      headCommit,
      indexStamp,
      state,
    );

    return state;
  }

  const currentContributorSummary = graph.currentContributorKey
    ? graph.contributors.find((summary) => summary.contributor.key === graph.currentContributorKey)
    : undefined;

  if (!currentContributorSummary) {
    const snapshot: WorkspaceContributorRelationshipSnapshot = {
      ...createEmptySnapshot(folder, "no-current-contributor"),
      repoRootPath,
      configuredContributor,
      trackedFileCount: trackedPaths.size,
      contributorCount: graph.contributors.length,
      contributors: graph.contributors,
      topContributors,
    };
    const state: RepoContributorRelationshipState = {
      graph,
      headCommit,
      navigationGraph: graph,
      refreshedAtMs,
      snapshot,
    };

    await saveCachedState(
      cacheDirectoryPath,
      repoRootPath,
      configuredContributor,
      headCommit,
      indexStamp,
      state,
    );

    return state;
  }

  const relationships = rankContributorRelationships(
    graph,
    currentContributorSummary.contributor.key,
    {
      limit: graph.contributors.length,
    },
  );

  log?.(
    `Loaded contributor history for ${folder.name}: commits=${contributorTouches.length}, trackedFiles=${trackedPaths.size}, loadMs=${loadElapsedMs}, buildMs=${buildElapsedMs}.`,
  );
  log?.(
    `Loaded contributor relationships for ${folder.name}: current=${formatContributorIdentity(
      currentContributorSummary.contributor,
    )}, contributors=${graph.contributors.length}, relationships=${relationships.length}.`,
  );

  const snapshot: WorkspaceContributorRelationshipSnapshot = {
    workspaceFolderName: folder.name,
    workspaceFolderPath: folder.uri.fsPath,
    repoRootPath,
    status: "ready",
    configuredContributor,
    currentContributor: currentContributorSummary.contributor,
    currentContributorFileCount: currentContributorSummary.touchedFileCount,
    currentContributorCommitCount: currentContributorSummary.touchedCommitCount,
    currentContributorAreaFastWeight: currentContributorSummary.areaFastWeight,
    currentContributorAreaSlowWeight: currentContributorSummary.areaSlowWeight,
    currentContributorFileFastWeight: currentContributorSummary.fileFastWeight,
    currentContributorFileSlowWeight: currentContributorSummary.fileSlowWeight,
    trackedFileCount: trackedPaths.size,
    contributorCount: graph.contributors.length,
    contributors: graph.contributors,
    relationships,
    topContributors,
  };
  const contributorProfile = buildContributorSearchProfile(
    graph,
    currentContributorSummary.contributor.key,
  );
  const state: RepoContributorRelationshipState = {
    graph,
    headCommit,
    navigationGraph: graph,
    refreshedAtMs,
    snapshot,
    searchState: contributorProfile
      ? {
          profile: contributorProfile,
          repoRootPath,
          workspaceFolderPath: folder.uri.fsPath,
        }
      : undefined,
  };

  await saveCachedState(
    cacheDirectoryPath,
    repoRootPath,
    configuredContributor,
    headCommit,
    indexStamp,
    state,
  );

  return state;
}

function createCacheFilePath(cacheDirectoryPath: string, repoRootPath: string): string {
  const repoHash = createHash("sha1").update(repoRootPath).digest("hex");

  return path.join(cacheDirectoryPath, `${repoHash}.json`);
}

async function loadCachedState(
  cacheDirectoryPath: string | undefined,
  repoRootPath: string,
  configuredContributor: ContributorSelector | undefined,
  headCommit: string | undefined,
  indexStamp: string | undefined,
): Promise<CachedRepoContributorRelationshipState | undefined> {
  if (!cacheDirectoryPath || !headCommit) {
    return undefined;
  }

  try {
    const cacheFilePath = createCacheFilePath(cacheDirectoryPath, repoRootPath);
    const cachedValue = JSON.parse(
      await readFile(cacheFilePath, "utf8"),
    ) as CachedWorkspaceContributorRelationshipState;

    if (
      !shouldRestoreCachedContributorState(cachedValue, {
        configuredContributor,
        headCommit,
        indexStamp,
      })
    ) {
      return undefined;
    }

    return {
      isFresh: isCachedContributorStateFresh(cachedValue),
      state: {
        headCommit: cachedValue.headCommit,
        navigationGraph: cachedValue.navigationGraph
          ? restoreCachedContributorNavigationGraph(cachedValue.navigationGraph)
          : undefined,
        refreshedAtMs: cachedValue.refreshedAtMs,
        snapshot: cachedValue.snapshot,
        searchState: cachedValue.searchState
          ? {
              profile: {
                areaMetadata: {
                  packageRootDirectories: new Set(cachedValue.searchState.packageRootDirectories),
                  subtreeFileCounts: new Map(cachedValue.searchState.areaSubtreeFileCounts),
                },
                contributorKey: cachedValue.searchState.contributorKey,
                currentPathToLineageKey: new Map(cachedValue.searchState.currentPathToLineageKey),
                fileWeights: new Map(cachedValue.searchState.fileWeights),
                ownerShares: new Map(cachedValue.searchState.ownerShares),
                teammateCount: cachedValue.searchState.teammateCount,
                teamAreaWeights: new Map(cachedValue.searchState.teamAreaWeights),
                teamFileWeights: new Map(cachedValue.searchState.teamFileWeights),
              },
              repoRootPath,
              workspaceFolderPath: "",
            }
          : undefined,
      },
    };
  } catch {
    return undefined;
  }
}

async function tryLoadCachedRepoContributorRelationshipState(
  folder: vscode.WorkspaceFolder,
  repoRootPath: string,
  cacheDirectoryPath: string | undefined,
  log?: (message: string) => void,
): Promise<CachedRepoContributorRelationshipState | undefined> {
  const [configuredContributor, headCommit, indexStamp] = await Promise.all([
    loadConfiguredContributor(repoRootPath),
    loadHeadCommit(repoRootPath),
    loadGitIndexStamp(repoRootPath),
  ]);
  const cachedState = await loadCachedState(
    cacheDirectoryPath,
    repoRootPath,
    configuredContributor,
    headCommit,
    indexStamp,
  );

  if (!cachedState) {
    return undefined;
  }

  log?.(
    `Restored ${cachedState.isFresh ? "fresh" : "stale"} contributor relationships for ${
      folder.name
    } from cache in the background.`,
  );

  return {
    isFresh: cachedState.isFresh,
    state: restoreCachedRepoState(cachedState.state, configuredContributor, repoRootPath),
  };
}

async function loadContributorTouches(
  repoRootPath: string,
  options: GitOperationOptions = {},
): Promise<readonly ContributorTouch[]> {
  const collector = createContributorTouchCollector({
    maxFilesPerCommit: 2_000,
    maxPathRecords: MAX_CONTRIBUTOR_HISTORY_PATH_RECORDS,
  });

  await visitNulSeparatedGitRecords(
    repoRootPath,
    [
      "log",
      "--use-mailmap",
      "--no-merges",
      "--find-renames",
      "-z",
      `--max-count=${MAX_CONTRIBUTOR_HISTORY_COMMITS}`,
      `--since=${formatContributorHistorySinceDate()}`,
      `--format=%x1e%aN${FIELD_SEPARATOR}%aE${FIELD_SEPARATOR}%at${FIELD_SEPARATOR}%s`,
      "--numstat",
      "--",
    ],
    collector.visit,
    options,
  );

  return collector.getTouches();
}

function formatContributorHistorySinceDate(nowMs = Date.now()): string {
  return new Date(nowMs - CONTRIBUTOR_HISTORY_WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);
}

async function loadHeadCommit(repoRootPath: string): Promise<string | undefined> {
  try {
    const headCommit = (await runGit(repoRootPath, ["rev-parse", "HEAD"])).trim();

    return headCommit || undefined;
  } catch {
    return undefined;
  }
}

async function loadConfiguredContributor(
  repoRootPath: string,
): Promise<ContributorSelector | undefined> {
  let name: string | undefined;
  let email: string | undefined;

  try {
    const stdout = await runGit(repoRootPath, ["config", "--get-regexp", "^user\\.(name|email)$"]);

    for (const line of stdout.split("\n")) {
      const trimmedLine = line.trim();

      if (!trimmedLine) {
        continue;
      }

      const separatorIndex = trimmedLine.search(/\s/);

      if (separatorIndex <= 0) {
        continue;
      }

      const key = trimmedLine.slice(0, separatorIndex);
      const value = trimmedLine.slice(separatorIndex).trim();

      if (!value) {
        continue;
      }

      if (key === "user.name") {
        name = value;
      } else if (key === "user.email") {
        email = value;
      }
    }
  } catch {
    return undefined;
  }

  if (!name && !email) {
    return undefined;
  }

  return {
    name,
    email,
  };
}

function serializeContributorNavigationGraph(
  graph: ContributorNavigationGraph,
): CachedContributorNavigationGraph {
  return {
    contributors: graph.contributors,
    contributorFileFastWeights: serializeNestedNumberMap(graph.contributorFileFastWeights),
    contributorFileSlowWeights: serializeNestedNumberMap(graph.contributorFileSlowWeights),
    currentPathByLineageKey: [...graph.currentPathByLineageKey],
    currentPathToLineageKey: [...graph.currentPathToLineageKey],
    identitiesByKey: [...graph.identitiesByKey],
  };
}

function restoreCachedContributorNavigationGraph(
  graph: CachedContributorNavigationGraph,
): ContributorNavigationGraph {
  return {
    contributors: graph.contributors,
    contributorFileFastWeights: restoreNestedNumberMap(graph.contributorFileFastWeights),
    contributorFileSlowWeights: restoreNestedNumberMap(graph.contributorFileSlowWeights),
    currentPathByLineageKey: new Map(graph.currentPathByLineageKey),
    currentPathToLineageKey: new Map(graph.currentPathToLineageKey),
    identitiesByKey: new Map(graph.identitiesByKey),
  };
}

function serializeNestedNumberMap(
  values: ReadonlyMap<string, ReadonlyMap<string, number>>,
): readonly [string, readonly [string, number][]][] {
  return [...values].map(([key, weights]) => [key, [...weights]]);
}

function restoreNestedNumberMap(
  values: readonly [string, readonly [string, number][]][],
): ReadonlyMap<string, ReadonlyMap<string, number>> {
  return new Map(values.map(([key, weights]) => [key, new Map(weights)]));
}

async function saveCachedState(
  cacheDirectoryPath: string | undefined,
  repoRootPath: string,
  configuredContributor: ContributorSelector | undefined,
  headCommit: string | undefined,
  indexStamp: string | undefined,
  state: RepoContributorRelationshipState,
): Promise<void> {
  if (!cacheDirectoryPath || !headCommit) {
    return;
  }

  try {
    await mkdir(cacheDirectoryPath, { recursive: true });
    const cacheFilePath = createCacheFilePath(cacheDirectoryPath, repoRootPath);
    const navigationGraph = state.graph ?? state.navigationGraph;
    const cachedValue: CachedWorkspaceContributorRelationshipState = {
      configuredContributor,
      headCommit,
      indexStamp,
      navigationGraph: navigationGraph
        ? serializeContributorNavigationGraph(navigationGraph)
        : undefined,
      refreshedAtMs: state.refreshedAtMs,
      searchState: state.searchState
        ? {
            areaSubtreeFileCounts: [
              ...state.searchState.profile.areaMetadata.subtreeFileCounts.entries(),
            ],
            contributorKey: state.searchState.profile.contributorKey,
            currentPathToLineageKey: [
              ...state.searchState.profile.currentPathToLineageKey.entries(),
            ],
            fileWeights: [...state.searchState.profile.fileWeights.entries()],
            ownerShares: [...state.searchState.profile.ownerShares.entries()],
            packageRootDirectories: [
              ...state.searchState.profile.areaMetadata.packageRootDirectories,
            ],
            teamAreaWeights: [...state.searchState.profile.teamAreaWeights.entries()],
            teamFileWeights: [...state.searchState.profile.teamFileWeights.entries()],
            teammateCount: state.searchState.profile.teammateCount,
          }
        : undefined,
      snapshot: state.snapshot,
      version: CACHE_VERSION,
    };

    await writeFile(cacheFilePath, JSON.stringify(cachedValue), "utf8");
  } catch {
    // Cache writes are opportunistic; ignore failures and use cold rebuild next time.
  }
}

function materializeWorkspaceContributorRelationshipState(
  folder: vscode.WorkspaceFolder,
  state: RepoContributorRelationshipState,
): WorkspaceContributorRelationshipState {
  return {
    refreshedAtMs: state.refreshedAtMs,
    snapshot: {
      ...state.snapshot,
      workspaceFolderName: folder.name,
      workspaceFolderPath: folder.uri.fsPath,
    },
    searchState: state.searchState
      ? {
          ...state.searchState,
          workspaceFolderPath: folder.uri.fsPath,
        }
      : undefined,
  };
}

function materializeWorkspaceContributorRelationshipSnapshotForSelection(
  folder: vscode.WorkspaceFolder,
  state: RepoContributorRelationshipState,
  selectedContributorKey: string,
): WorkspaceContributorRelationshipSnapshot {
  const graph = state.graph;

  if (!graph) {
    return materializeWorkspaceContributorRelationshipState(folder, state).snapshot;
  }

  const selectedContributorSummary = graph.contributors.find(
    (summary) => summary.contributor.key === selectedContributorKey,
  );

  if (!selectedContributorSummary) {
    return materializeWorkspaceContributorRelationshipState(folder, state).snapshot;
  }

  return {
    ...materializeWorkspaceContributorRelationshipState(folder, state).snapshot,
    status: "ready",
    currentContributor: selectedContributorSummary.contributor,
    currentContributorFileCount: selectedContributorSummary.touchedFileCount,
    currentContributorCommitCount: selectedContributorSummary.touchedCommitCount,
    currentContributorAreaFastWeight: selectedContributorSummary.areaFastWeight,
    currentContributorAreaSlowWeight: selectedContributorSummary.areaSlowWeight,
    currentContributorFileFastWeight: selectedContributorSummary.fileFastWeight,
    currentContributorFileSlowWeight: selectedContributorSummary.fileSlowWeight,
    contributorCount: graph.contributors.length,
    contributors: graph.contributors,
    relationships: rankContributorRelationships(graph, selectedContributorKey, {
      limit: graph.contributors.length,
    }),
    topContributors: graph.contributors.slice(0, MAX_TOP_CONTRIBUTORS),
  };
}

function restoreCachedRepoState(
  cachedState: RepoContributorRelationshipState,
  configuredContributor: ContributorSelector | undefined,
  repoRootPath: string,
): RepoContributorRelationshipState {
  return {
    ...cachedState,
    snapshot: {
      ...cachedState.snapshot,
      configuredContributor,
      repoRootPath,
    },
    searchState: cachedState.searchState
      ? {
          ...cachedState.searchState,
          repoRootPath,
        }
      : undefined,
  };
}

function createEmptySnapshot(
  folder: vscode.WorkspaceFolder,
  status: WorkspaceContributorRelationshipStatus,
): WorkspaceContributorRelationshipSnapshot {
  return {
    workspaceFolderName: folder.name,
    workspaceFolderPath: folder.uri.fsPath,
    status,
    currentContributorFileCount: 0,
    currentContributorCommitCount: 0,
    currentContributorAreaFastWeight: 0,
    currentContributorAreaSlowWeight: 0,
    currentContributorFileFastWeight: 0,
    currentContributorFileSlowWeight: 0,
    trackedFileCount: 0,
    contributorCount: 0,
    contributors: [],
    relationships: [],
    topContributors: [],
  };
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function waitForPromiseOrAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }

  signal.throwIfAborted();

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(signal.reason);
    };
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };

    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}
