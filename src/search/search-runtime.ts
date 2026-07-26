import * as path from "node:path";
import * as vscode from "vscode";
import {
  type BetterGoToFileConfig,
  BetterGoToFileConfigStore,
  isUsingCustomScoring,
} from "../config";
import {
  scoreContributorFile,
  scoreGitSessionOverlay,
  type ContributorIdentity,
  ContributorRelationshipIndex,
  type FileEntry,
  type GitTrackingState,
  GitTrackedIndex,
  isGitOperationAbortError,
  loadGitCochangeScores,
  normalizePath,
  resolveRepoRootIfPresent,
  type WorkspaceContributorRelationshipSnapshot,
  type WorkspaceFileIndexStatus,
  toRelativeWorkspacePath,
  toWorkspacePathIdentity,
  WorkspaceFileIndex,
} from "../workspace";
import { FrecencyStore } from "./frecency-store";
import type { FileSearchRankingContext } from "./file-search";
import { type QuerySelectionPreference, QuerySelectionStore } from "./query-selection-store";
import type { RecentFileVisit } from "./recent-work-context";

const CONTRIBUTOR_BACKGROUND_WARM_DELAY_MS = 250;

export interface SearchRuntimeStatus {
  readonly index: WorkspaceFileIndexStatus;
  readonly openPathCount: number;
  readonly scoringPreset: BetterGoToFileConfig["scoring"]["preset"];
  readonly usingCustomScoring: boolean;
  readonly gitignoredVisibility: BetterGoToFileConfig["gitignored"];
  readonly pickerReadiness: SearchRuntimePickerReadinessStatus;
  readonly contributorRelationships: {
    readonly loadedWorkspaceFolderCount: number;
    readonly primarySnapshot?: WorkspaceContributorRelationshipSnapshot;
  };
}

export interface SearchRuntimePickerReadinessStatus {
  readonly isReady: boolean;
  readonly isWorkspaceIndexReady: boolean;
  readonly isFrecencyReady: boolean;
  readonly isGitTrackingReady: boolean;
  readonly isContributorRelationshipsReady: boolean;
}

export interface SearchRuntimeDiagnosticsSnapshot {
  readonly capturedAt: number;
  readonly estimatedIndexMetadataBytes: number;
  readonly excludedDirectories: readonly string[];
  readonly fileGlob: string;
  readonly gitTracking: Readonly<Record<GitTrackingState, number>>;
  readonly querySelectionRecordCount: number;
  readonly status: SearchRuntimeStatus;
}

interface RelatedFileCochangeSignal {
  readonly commitCount: number;
  readonly score: number;
}

interface GitPriorComponents {
  readonly contributorPrior: number;
  readonly sessionPrior: number;
  readonly total: number;
}

export class SearchRuntime implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly searchEmitter = new vscode.EventEmitter<void>();
  private readonly contributorRelationshipsEmitter = new vscode.EventEmitter<void>();
  private readonly index: WorkspaceFileIndex;
  private readonly frecencyStore: FrecencyStore;
  private readonly querySelectionStore: QuerySelectionStore;
  private readonly gitTrackedIndex: GitTrackedIndex;
  private readonly contributorRelationshipIndex: ContributorRelationshipIndex;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly recentVisits = new Map<string, number>();
  private readonly cachedGitPriors = new Map<string, GitPriorComponents>();
  private readonly cachedGitTrackingStates = new Map<string, GitTrackingState>();
  private config: BetterGoToFileConfig;
  private openIdentityPaths = collectOpenIdentityPaths();
  private contributorWarmTimer: ReturnType<typeof setTimeout> | undefined;
  private isDisposed = false;
  private pendingTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pickerReadiness = {
    isWorkspaceIndexReady: false,
    isFrecencyReady: false,
    isGitTrackingReady: false,
    isContributorRelationshipsReady: false,
  };
  private readonly pickerReadyPromise: Promise<void>;

  readonly onDidChange = this.emitter.event;
  readonly onDidChangeSearch = this.searchEmitter.event;
  readonly onDidChangeContributorRelationships = this.contributorRelationshipsEmitter.event;

  constructor(
    context: vscode.ExtensionContext,
    private readonly configStore: BetterGoToFileConfigStore,
    private readonly log?: (message: string) => void,
  ) {
    this.config = configStore.get();

    const frecencyPath = context.storageUri
      ? path.join(context.storageUri.fsPath, "frecency.json")
      : undefined;
    const querySelectionPath = context.storageUri
      ? path.join(context.storageUri.fsPath, "query-selections.json")
      : undefined;
    const workspaceIndexPersistencePath = context.storageUri
      ? path.join(context.storageUri.fsPath, "workspace-index.json")
      : undefined;
    const gitTrackedIndexPersistencePath = context.storageUri
      ? path.join(context.storageUri.fsPath, "git-tracked-index.json")
      : undefined;

    this.frecencyStore = new FrecencyStore(frecencyPath, {
      ...this.config.frecency,
      log,
    });
    this.querySelectionStore = new QuerySelectionStore(querySelectionPath, { log });
    this.gitTrackedIndex = new GitTrackedIndex(this.config.git, {
      persistenceFilePath: gitTrackedIndexPersistencePath,
      log,
    });
    this.index = new WorkspaceFileIndex(this.config.workspaceIndex, {
      includeIgnoredFiles: getIgnoredFileIndexMode(this.config.gitignored),
      persistenceFilePath: workspaceIndexPersistencePath,
      shouldSkipWatcherUri: (uri) =>
        this.config.gitignored !== "show" &&
        this.gitTrackedIndex.getTrackingState(uri) === "ignored",
      log,
    });
    this.contributorRelationshipIndex = new ContributorRelationshipIndex(
      context.storageUri
        ? path.join(context.storageUri.fsPath, "contributor-relationships")
        : undefined,
      log,
      {
        backgroundRefresh: this.config.contributorRelationships.backgroundRefresh,
      },
    );
    const indexReadyPromise = this.trackPickerDependencyReady(
      "isWorkspaceIndexReady",
      this.index.ready(),
    );
    const frecencyReadyPromise = this.trackPickerDependencyReady(
      "isFrecencyReady",
      this.frecencyStore.ready(),
    );
    const gitTrackingReadyPromise = this.trackPickerDependencyReady(
      "isGitTrackingReady",
      this.gitTrackedIndex.ready(),
    );
    this.pickerReadyPromise = Promise.all([
      indexReadyPromise,
      frecencyReadyPromise,
      gitTrackingReadyPromise,
    ]).then(() => undefined);
    void this.pickerReadyPromise.then(() => {
      if (this.isDisposed || !this.config.contributorRelationships.backgroundRefresh) {
        return;
      }

      this.contributorWarmTimer = setTimeout(() => {
        this.contributorWarmTimer = undefined;

        if (this.isDisposed || !this.config.contributorRelationships.backgroundRefresh) {
          return;
        }

        void this.trackPickerDependencyReady(
          "isContributorRelationshipsReady",
          this.contributorRelationshipIndex.startBackgroundWarm(),
          false,
        );
      }, CONTRIBUTOR_BACKGROUND_WARM_DELAY_MS);
    });
    this.disposables.push(
      this.emitter,
      this.searchEmitter,
      this.contributorRelationshipsEmitter,
      this.configStore,
      this.index,
      { dispose: () => this.frecencyStore.dispose() },
      { dispose: () => this.querySelectionStore.dispose() },
      this.gitTrackedIndex,
      this.contributorRelationshipIndex,
      this.index.onDidChange(() => {
        this.emitter.fire();
      }),
      this.index.onDidChangeEntries(() => {
        this.cachedGitPriors.clear();
        this.cachedGitTrackingStates.clear();
        this.gitTrackedIndex.requestOverlayRefresh();
        this.searchEmitter.fire();
      }),
      this.gitTrackedIndex.onDidChange(() => {
        this.cachedGitPriors.clear();
        this.cachedGitTrackingStates.clear();
        this.emitter.fire();
        this.searchEmitter.fire();
      }),
      this.contributorRelationshipIndex.onDidChange(() => {
        this.cachedGitPriors.clear();
        this.emitter.fire();
        this.contributorRelationshipsEmitter.fire();
      }),
      this.configStore.onDidChange(({ current }) => {
        this.applyConfig(current);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.scheduleImplicitOpen(editor);
        this.emitter.fire();
        this.searchEmitter.fire();
      }),
      vscode.window.tabGroups.onDidChangeTabs(() => {
        this.openIdentityPaths = collectOpenIdentityPaths();
        this.emitter.fire();
        this.searchEmitter.fire();
      }),
    );

    this.scheduleImplicitOpen(vscode.window.activeTextEditor);
  }

  async ready(): Promise<void> {
    await this.pickerReadyPromise;
  }

  async readyForWorkspaceIndex(): Promise<void> {
    await this.index.ready();
  }

  isReadyForPicker(): boolean {
    return (
      this.pickerReadiness.isWorkspaceIndexReady &&
      this.pickerReadiness.isFrecencyReady &&
      this.pickerReadiness.isGitTrackingReady
    );
  }

  getConfig(): BetterGoToFileConfig {
    return this.config;
  }

  getEntries(): readonly FileEntry[] {
    return this.index.getEntries();
  }

  getRecentFileVisits(now = Date.now()): readonly RecentFileVisit[] {
    const visitsByIdentity = new Map<string, RecentFileVisit>(
      this.frecencyStore.getRecordsSnapshot(now).flatMap((record) => {
        const entry = this.index.getEntry(record.identityPath);

        return entry
          ? [
              [
                record.identityPath,
                {
                  accessCount: record.accessCount,
                  currentScore: record.currentScore,
                  entry,
                  lastAccessed: record.lastAccessed,
                },
              ] as const,
            ]
          : [];
      }),
    );

    for (const entry of this.index.getEntries()) {
      const currentGitWeight = this.gitTrackedIndex.getSessionFileWeight(entry.uri);

      if (currentGitWeight <= 0) {
        continue;
      }

      const existing = visitsByIdentity.get(entry.identityPath);

      visitsByIdentity.set(entry.identityPath, {
        accessCount: existing?.accessCount ?? 0,
        currentGitWeight,
        currentScore: (existing?.currentScore ?? 0) + currentGitWeight,
        entry,
        lastAccessed: now,
      });
    }

    return [...visitsByIdentity.values()].sort(
      (left, right) =>
        right.lastAccessed - left.lastAccessed ||
        right.currentScore - left.currentScore ||
        left.entry.identityPath.localeCompare(right.entry.identityPath),
    );
  }

  getDiagnosticsSnapshot(now = Date.now()): SearchRuntimeDiagnosticsSnapshot {
    const entries = this.index.getEntries();
    const gitTracking: Record<GitTrackingState, number> = {
      ignored: 0,
      tracked: 0,
      unknown: 0,
      untracked: 0,
    };
    let estimatedIndexMetadataBytes = 0;

    for (const entry of entries) {
      gitTracking[this.gitTrackedIndex.getTrackingState(entry.uri)] += 1;
      estimatedIndexMetadataBytes +=
        2 *
        (entry.basename.length +
          entry.relativePath.length +
          entry.identityPath.length +
          entry.directory.length +
          (entry.packageRoot?.length ?? 0) +
          (entry.workspaceFolderPath?.length ?? 0) +
          (entry.workspaceFolderName?.length ?? 0));
    }

    return {
      capturedAt: now,
      estimatedIndexMetadataBytes,
      excludedDirectories: this.config.workspaceIndex.excludedDirectories.slice(),
      fileGlob: this.config.workspaceIndex.fileGlob,
      gitTracking,
      querySelectionRecordCount: this.querySelectionStore.recordCount,
      status: this.getStatus(),
    };
  }

  async inspectRelatedFileCoChanges(
    uri: vscode.Uri,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ReadonlyMap<string, RelatedFileCochangeSignal>> {
    if (uri.scheme !== "file") {
      return new Map();
    }

    try {
      const repoRootPath = await resolveRepoRootIfPresent(path.dirname(uri.fsPath), options);

      if (!repoRootPath) {
        return new Map();
      }

      const relativePath = normalizePath(path.relative(repoRootPath, uri.fsPath));

      if (!relativePath || relativePath.startsWith("..")) {
        return new Map();
      }

      const cochangeScores = await loadGitCochangeScores(repoRootPath, relativePath, options);
      const maxScore = cochangeScores.reduce(
        (maximum, candidate) => Math.max(maximum, candidate.score),
        0,
      );
      const signals = new Map<string, RelatedFileCochangeSignal>();

      for (const candidate of cochangeScores) {
        const candidateUri = vscode.Uri.file(path.join(repoRootPath, candidate.path));
        const candidateIdentity = toWorkspacePathIdentity(candidateUri);

        if (!candidateIdentity || !this.index.getEntry(candidateIdentity)) {
          continue;
        }

        signals.set(candidateIdentity, {
          commitCount: candidate.commitCount,
          score: maxScore > 0 ? candidate.score / maxScore : 0,
        });
      }

      return signals;
    } catch (error) {
      if (isGitOperationAbortError(error)) {
        throw error;
      }

      this.log?.(`Failed to inspect related-file co-change history: ${toErrorMessage(error)}`);
      return new Map();
    }
  }

  getStatus(): SearchRuntimeStatus {
    const contributorRelationshipSnapshots = this.contributorRelationshipIndex.getLoadedSnapshots();

    return {
      index: this.index.getStatus(),
      openPathCount: this.openIdentityPaths.size,
      scoringPreset: this.config.scoring.preset,
      usingCustomScoring: isUsingCustomScoring(this.config),
      gitignoredVisibility: this.config.gitignored,
      pickerReadiness: {
        isReady: this.isReadyForPicker(),
        ...this.pickerReadiness,
      },
      contributorRelationships: {
        loadedWorkspaceFolderCount: contributorRelationshipSnapshots.length,
        primarySnapshot: getPrimaryContributorRelationshipSnapshot(
          contributorRelationshipSnapshots,
        ),
      },
    };
  }

  buildRankingContext(query = ""): FileSearchRankingContext {
    const now = Date.now();
    const activePath = getActivePath();
    const activeIdentityPath = getActiveIdentityPath();
    const activeEntry = activeIdentityPath ? this.index.getEntry(activeIdentityPath) : undefined;
    const activeWorkspaceFolderPath = getActiveWorkspaceFolderPath();
    const frecencyScores = new Map<string, number>();
    // This detached map is the query-memory state for exactly one input
    // revision. Loading or recording selections later cannot rerank that
    // visible revision.
    const querySelectionScores = this.querySelectionStore.getScores(query, now);
    const gitPriors = new Map<string, GitPriorComponents>();
    const gitTrackingStates = new Map<string, GitTrackingState>();
    const getGitPriorComponents = (entry: FileEntry): GitPriorComponents => {
      const contextPrior = gitPriors.get(entry.identityPath);

      if (contextPrior) {
        return contextPrior;
      }

      const cachedPrior = this.cachedGitPriors.get(entry.identityPath);

      if (cachedPrior) {
        gitPriors.set(entry.identityPath, cachedPrior);
        return cachedPrior;
      }

      const prior = this.getGitPriorComponents(entry);

      this.cachedGitPriors.set(entry.identityPath, prior);
      gitPriors.set(entry.identityPath, prior);
      return prior;
    };

    return {
      activePath: activeEntry?.relativePath ?? activePath,
      activeIdentityPath,
      activePackageRoot: activeEntry?.packageRoot,
      activePackageRootIdentity: activeEntry?.packageRootIdentity,
      activeWorkspaceFolderPath,
      openIdentityPaths: this.openIdentityPaths,
      getFrecencyScore: (identityPath) => {
        const cachedScore = frecencyScores.get(identityPath);

        if (cachedScore !== undefined) {
          return cachedScore;
        }

        const score = this.frecencyStore.getCurrentScore(identityPath, now);

        frecencyScores.set(identityPath, score);
        return score;
      },
      getQuerySelectionScore: (identityPath) => querySelectionScores.get(identityPath) ?? 0,
      getGitPrior: (entry) => getGitPriorComponents(entry).total,
      getContributorPrior: (entry) => getGitPriorComponents(entry).contributorPrior,
      getSessionPrior: (entry) => getGitPriorComponents(entry).sessionPrior,
      getGitTrackingState: (entry) => {
        const contextState = gitTrackingStates.get(entry.identityPath);

        if (contextState !== undefined) {
          return contextState;
        }

        const cachedState = this.cachedGitTrackingStates.get(entry.identityPath);

        if (cachedState !== undefined) {
          gitTrackingStates.set(entry.identityPath, cachedState);
          return cachedState;
        }

        const gitTrackingState = this.gitTrackedIndex.getTrackingState(entry.uri);

        this.cachedGitTrackingStates.set(entry.identityPath, gitTrackingState);
        gitTrackingStates.set(entry.identityPath, gitTrackingState);
        return gitTrackingState;
      },
    };
  }

  recordExplicitOpen(identityPath: string, query = ""): void {
    const now = Date.now();

    this.rememberVisit(identityPath, now);
    this.frecencyStore.recordOpen(identityPath, {
      now,
      weight: this.config.visits.explicitOpenWeight,
    });
    this.querySelectionStore.recordSelection(query, identityPath, { now });
  }

  async listRankingPreferences(): Promise<readonly QuerySelectionPreference[]> {
    await this.querySelectionStore.ready();
    return this.querySelectionStore.listRankingPreferences();
  }

  async removeRankingPreference(query: string, candidateIdentity: string): Promise<void> {
    await this.querySelectionStore.ready();

    if (this.querySelectionStore.removeRankingPreference(query, candidateIdentity)) {
      this.searchEmitter.fire();
    }
  }

  async resetRankingPreferences(): Promise<void> {
    await this.querySelectionStore.ready();

    if (this.querySelectionStore.resetRankingPreferences() > 0) {
      this.searchEmitter.fire();
    }
  }

  async setRankingPreferencePinned(
    query: string,
    candidateIdentity: string,
    pinned: boolean,
  ): Promise<void> {
    await this.querySelectionStore.ready();

    if (this.querySelectionStore.setRankingPreferencePinned(query, candidateIdentity, pinned)) {
      this.searchEmitter.fire();
    }
  }

  async inspectContributorRelationships(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly WorkspaceContributorRelationshipSnapshot[]> {
    await waitForPromiseOrAbort(
      this.trackPickerDependencyReady(
        "isContributorRelationshipsReady",
        this.contributorRelationshipIndex.ready(),
        false,
      ),
      options.signal,
    );

    return waitForPromiseOrAbort(
      this.contributorRelationshipIndex.inspectWorkspaceFolders(),
      options.signal,
    );
  }

  async inspectContributorRelationshipsForSelection(
    selectedContributorKeysByWorkspaceFolderPath: ReadonlyMap<string, string>,
  ): Promise<readonly WorkspaceContributorRelationshipSnapshot[]> {
    await this.trackPickerDependencyReady(
      "isContributorRelationshipsReady",
      this.contributorRelationshipIndex.ready(),
      false,
    );

    return this.contributorRelationshipIndex.inspectWorkspaceFoldersForSelection(
      selectedContributorKeysByWorkspaceFolderPath,
    );
  }

  async inspectFileExperts(
    uri: vscode.Uri,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<
    | {
        readonly workspaceFolderName: string;
        readonly workspaceFolderPath: string;
        readonly relativePath: string;
        readonly experts: readonly {
          readonly contributor: ContributorIdentity;
          readonly expertiseScore: number;
          readonly recentWeight: number;
          readonly durableWeight: number;
          readonly touchedFileCount: number;
          readonly touchedCommitCount: number;
          readonly recentCommitCount: number;
          readonly lastCommitAgeDays: number;
          readonly broadness: number;
        }[];
      }
    | undefined
  > {
    const workspaceFolderPath = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;

    if (!workspaceFolderPath || uri.scheme !== "file") {
      return undefined;
    }

    await this.trackPickerDependencyReady(
      "isContributorRelationshipsReady",
      this.contributorRelationshipIndex.ready(),
      false,
    );

    return this.contributorRelationshipIndex.inspectFileExperts(
      workspaceFolderPath,
      uri.fsPath,
      options,
    );
  }

  async inspectContributorFiles(
    workspaceFolderPath: string,
    contributorKey: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<
    | {
        readonly workspaceFolderName: string;
        readonly workspaceFolderPath: string;
        readonly contributor: ContributorIdentity;
        readonly files: readonly {
          readonly entry: FileEntry;
          readonly relevanceScore: number;
          readonly recentWeight: number;
          readonly durableWeight: number;
        }[];
      }
    | undefined
  > {
    await Promise.all([
      this.readyForWorkspaceIndex(),
      this.trackPickerDependencyReady(
        "isContributorRelationshipsReady",
        this.contributorRelationshipIndex.ready(),
        false,
      ),
    ]);

    const inspection = await this.contributorRelationshipIndex.inspectContributorFiles(
      workspaceFolderPath,
      contributorKey,
      options,
    );

    if (!inspection) {
      return undefined;
    }

    const normalizedWorkspaceFolderPath = normalizePath(path.resolve(workspaceFolderPath));
    const files = inspection.files.flatMap((file) => {
      const uri = vscode.Uri.file(path.join(inspection.repoRootPath, file.path));
      const identityPath = toWorkspacePathIdentity(uri);
      const entry = identityPath ? this.index.getEntry(identityPath) : undefined;
      const entryWorkspaceFolderPath = entry?.workspaceFolderPath
        ? normalizePath(path.resolve(entry.workspaceFolderPath))
        : undefined;

      return entry && entryWorkspaceFolderPath === normalizedWorkspaceFolderPath
        ? [
            {
              entry,
              relevanceScore: file.relevanceScore,
              recentWeight: file.recentWeight,
              durableWeight: file.durableWeight,
            },
          ]
        : [];
    });

    return {
      contributor: inspection.contributor,
      files,
      workspaceFolderName: inspection.workspaceFolderName,
      workspaceFolderPath,
    };
  }

  async refreshIndex(): Promise<void> {
    await this.index.refreshNow();
  }

  async flush(): Promise<void> {
    const results = await Promise.allSettled([
      this.index.flush(),
      this.frecencyStore.flush(),
      this.querySelectionStore.flush(),
      this.gitTrackedIndex.flush(),
    ]);

    for (const result of results) {
      if (result.status === "rejected") {
        this.log?.(`Failed to flush search data during shutdown: ${toErrorMessage(result.reason)}`);
      }
    }
  }

  dispose(): void {
    this.isDisposed = true;

    if (this.contributorWarmTimer) {
      clearTimeout(this.contributorWarmTimer);
      this.contributorWarmTimer = undefined;
    }

    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = undefined;
    }

    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private applyConfig(config: BetterGoToFileConfig): void {
    this.config = config;
    this.index.updateConfig(config.workspaceIndex, {
      includeIgnoredFiles: getIgnoredFileIndexMode(config.gitignored),
    });
    this.frecencyStore.updateOptions({
      ...config.frecency,
      log: this.log,
    });
    this.gitTrackedIndex.updateConfig(config.git);
    this.contributorRelationshipIndex.setBackgroundRefreshEnabled(
      config.contributorRelationships.backgroundRefresh,
    );
    this.cachedGitPriors.clear();
    this.cachedGitTrackingStates.clear();
    this.scheduleImplicitOpen(vscode.window.activeTextEditor);
    this.emitter.fire();
    this.searchEmitter.fire();
  }

  private scheduleImplicitOpen(editor: vscode.TextEditor | undefined): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = undefined;
    }

    const identityPath = editor ? toWorkspacePathIdentity(editor.document.uri) : undefined;

    if (!identityPath) {
      return;
    }

    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined;
      this.recordImplicitOpen(identityPath);
    }, this.config.visits.editorDwellMs);
  }

  private recordImplicitOpen(identityPath: string): void {
    const now = Date.now();

    if (this.isDuplicateVisit(identityPath, now)) {
      return;
    }

    this.rememberVisit(identityPath, now);
    this.frecencyStore.recordOpen(identityPath, {
      now,
      weight: this.config.visits.implicitOpenWeight,
    });
  }

  private isDuplicateVisit(identityPath: string, now: number): boolean {
    const lastVisit = this.recentVisits.get(identityPath);

    return (
      typeof lastVisit === "number" && now - lastVisit < this.config.visits.duplicateVisitWindowMs
    );
  }

  private rememberVisit(identityPath: string, now: number): void {
    this.recentVisits.set(identityPath, now);

    for (const [pathKey, lastVisit] of this.recentVisits.entries()) {
      if (now - lastVisit > this.config.visits.duplicateVisitWindowMs) {
        this.recentVisits.delete(pathKey);
      }
    }
  }

  private getGitPriorComponents(entry: FileEntry): GitPriorComponents {
    const workspaceFolderPath = entry.workspaceFolderPath;
    const contributorState = workspaceFolderPath
      ? this.contributorRelationshipIndex.getSearchState(workspaceFolderPath)
      : undefined;
    const sessionState = this.gitTrackedIndex.getSessionState(entry.uri);
    const repoRootPath = contributorState?.repoRootPath ?? sessionState?.repoRootPath;

    if (!repoRootPath) {
      return {
        contributorPrior: 0,
        sessionPrior: 0,
        total: 0,
      };
    }

    const repoRelativePath = normalizePath(path.relative(repoRootPath, entry.uri.fsPath));

    if (!repoRelativePath || repoRelativePath.startsWith("..")) {
      return {
        contributorPrior: 0,
        sessionPrior: 0,
        total: 0,
      };
    }

    const contributorPrior = contributorState
      ? scoreContributorFile(contributorState.profile, repoRelativePath).total
      : 0;
    const sessionPrior = sessionState
      ? scoreGitSessionOverlay(
          sessionState.sessionOverlay,
          repoRelativePath,
          sessionState.areaMetadata,
        )
      : 0;

    return {
      contributorPrior,
      sessionPrior,
      total: contributorPrior + 1.6 * sessionPrior,
    };
  }

  private trackPickerDependencyReady(
    key: keyof typeof this.pickerReadiness,
    readyPromise: Promise<void>,
    refreshOpenPickers = true,
  ): Promise<void> {
    const markReady = (): void => {
      if (this.pickerReadiness[key]) {
        return;
      }

      this.pickerReadiness[key] = true;
      this.emitter.fire();

      if (refreshOpenPickers) {
        this.searchEmitter.fire();
      }
    };

    return readyPromise.then(markReady, (error) => {
      this.log?.(`Search data failed to initialize (${key}): ${toErrorMessage(error)}`);
      markReady();
    });
  }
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

function getIgnoredFileIndexMode(
  visibility: BetterGoToFileConfig["gitignored"],
): boolean | "matching" {
  if (visibility === "show") {
    return true;
  }

  return visibility === "auto" ? "matching" : false;
}

function getActivePath(): string | undefined {
  const activeEditor = vscode.window.activeTextEditor;

  return activeEditor ? toRelativeWorkspacePath(activeEditor.document.uri) : undefined;
}

function getActiveIdentityPath(): string | undefined {
  const activeEditor = vscode.window.activeTextEditor;

  return activeEditor ? toWorkspacePathIdentity(activeEditor.document.uri) : undefined;
}

function getActiveWorkspaceFolderPath(): string | undefined {
  const activeEditor = vscode.window.activeTextEditor;
  const workspaceFolder = activeEditor
    ? vscode.workspace.getWorkspaceFolder(activeEditor.document.uri)
    : undefined;

  return workspaceFolder?.uri.fsPath;
}

function collectOpenIdentityPaths(): Set<string> {
  const paths = new Set<string>();

  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;

      if (input instanceof vscode.TabInputText) {
        maybeAddPath(paths, input.uri);
      } else if (input instanceof vscode.TabInputTextDiff) {
        maybeAddPath(paths, input.original);
        maybeAddPath(paths, input.modified);
      } else if (input instanceof vscode.TabInputCustom) {
        maybeAddPath(paths, input.uri);
      } else if (input instanceof vscode.TabInputNotebook) {
        maybeAddPath(paths, input.uri);
      } else if (input instanceof vscode.TabInputNotebookDiff) {
        maybeAddPath(paths, input.original);
        maybeAddPath(paths, input.modified);
      }
    }
  }

  return paths;
}

function maybeAddPath(paths: Set<string>, uri: vscode.Uri): void {
  const identityPath = toWorkspacePathIdentity(uri);

  if (identityPath) {
    paths.add(identityPath);
  }
}

function getPrimaryContributorRelationshipSnapshot(
  snapshots: readonly WorkspaceContributorRelationshipSnapshot[],
): WorkspaceContributorRelationshipSnapshot | undefined {
  const activeWorkspaceFolderPath = vscode.window.activeTextEditor
    ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri)?.uri.fsPath
    : undefined;

  if (activeWorkspaceFolderPath) {
    const activeSnapshot = snapshots.find(
      (snapshot) => snapshot.workspaceFolderPath === activeWorkspaceFolderPath,
    );

    if (activeSnapshot) {
      return activeSnapshot;
    }
  }

  return snapshots.find((snapshot) => snapshot.status === "ready") ?? snapshots[0];
}
