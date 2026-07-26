import * as path from "node:path";
import {
  type EditorReadyResponse,
  type EditorRefreshedResponse,
  type EditorResultsResponse,
  type EditorSearchConfig,
  type EditorSelectedResponse,
  type InitializeEditorRequest,
  type SearchEditorRequest,
  type SelectEditorRequest,
  EDITOR_ENGINE_VERSION,
  EDITOR_PROTOCOL_VERSION,
} from "../core/editor-protocol";
import { parseFileQuery } from "../core/file-query";
import { SearchEngine } from "../core/search-engine";
import { DEFAULT_BETTER_GO_TO_FILE_CONFIG, type BetterGoToFileConfig } from "../config/schema";
import {
  DEFAULT_SCORING_CUSTOM_PRESET,
  DEFAULT_SCORING_PRESET_ID,
  resolveScoringPresetValues,
  sanitizeScoringPresetOverride,
} from "../config/scoring-presets";
import { FrecencyStore } from "../search/frecency-store";
import { QuerySelectionStore } from "../search/query-selection-store";
import type { SearchContext } from "../search/search-ranking";
import {
  LocalWorkspaceIndex,
  type IndexedLocalSearchFile,
  normalizeAbsolutePathKey,
} from "./local-workspace-index";

const DAY_MS = 24 * 60 * 60 * 1000;

interface EditorSearchServiceOptions {
  readonly log?: (message: string) => void;
}

export class EditorSearchService {
  private config: BetterGoToFileConfig | undefined;
  private frecencyStore: FrecencyStore | undefined;
  private initializeRequest: InitializeEditorRequest | undefined;
  private querySelectionStore: QuerySelectionStore | undefined;
  private searchEngine: SearchEngine<IndexedLocalSearchFile> | undefined;
  private workspaceIndex: LocalWorkspaceIndex | undefined;

  constructor(private readonly options: EditorSearchServiceOptions = {}) {}

  get initialized(): boolean {
    return this.workspaceIndex !== undefined;
  }

  async initialize(request: InitializeEditorRequest): Promise<EditorReadyResponse> {
    if (this.initialized) {
      throw new Error("The editor search service is already initialized.");
    }

    const config = resolveEditorConfig(request.config);
    const stateDirectory = request.stateDirectory
      ? path.resolve(request.stateDirectory)
      : undefined;
    const frecencyStore = new FrecencyStore(
      stateDirectory ? path.join(stateDirectory, "frecency.json") : undefined,
      {
        ...config.frecency,
        log: this.options.log,
      },
    );
    const querySelectionStore = new QuerySelectionStore(
      stateDirectory ? path.join(stateDirectory, "query-selections.json") : undefined,
      { log: this.options.log },
    );
    const workspaceIndex = new LocalWorkspaceIndex(request.workspaceFolders, {
      gitignoredVisibility: config.gitignored,
      log: this.options.log,
      workspaceIndex: config.workspaceIndex,
    });

    this.config = config;
    this.frecencyStore = frecencyStore;
    this.initializeRequest = request;
    this.querySelectionStore = querySelectionStore;
    this.workspaceIndex = workspaceIndex;

    try {
      const [snapshot] = await Promise.all([
        workspaceIndex.initialize(),
        frecencyStore.ready(),
        querySelectionStore.ready(),
      ]);

      this.searchEngine = new SearchEngine(snapshot.files);

      return Object.freeze({
        capabilities: Object.freeze([
          "frecency",
          "multi-root",
          "query-learning",
          "refresh",
          "search",
        ]),
        engineVersion: EDITOR_ENGINE_VERSION,
        fileCount: snapshot.files.length,
        id: request.id,
        indexRevision: snapshot.revision,
        protocolVersion: EDITOR_PROTOCOL_VERSION,
        type: "ready",
        workspaceFolders: request.workspaceFolders,
      });
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  search(request: SearchEditorRequest): EditorResultsResponse {
    const { config, frecencyStore, querySelectionStore, searchEngine, workspaceIndex } =
      this.requireInitialized();
    const snapshot = workspaceIndex.current;
    const parsedQuery = parseFileQuery(request.query);
    const activeFile = request.activePath
      ? snapshot.byAbsolutePath.get(normalizeAbsolutePathKey(request.activePath))
      : undefined;
    const openIdentityPaths = new Set<string>();

    for (const openPath of request.openPaths ?? []) {
      const file = snapshot.byAbsolutePath.get(normalizeAbsolutePathKey(openPath));

      if (file) {
        openIdentityPaths.add(file.identityPath);
      }
    }

    const now = Date.now();
    const frecencyScores = new Map<string, number>();
    const querySelectionScores = querySelectionStore.getScores(parsedQuery.searchQuery, now);
    const context: SearchContext<IndexedLocalSearchFile> = Object.freeze({
      activeIdentityPath: activeFile?.identityPath,
      activePackageRoot: activeFile?.packageRoot,
      activePackageRootIdentity: activeFile?.packageRootIdentity,
      activePath: activeFile?.relativePath,
      activeWorkspaceFolderPath: activeFile?.workspaceFolderPath,
      openIdentityPaths,
      getFrecencyScore: (identityPath: string) => {
        const cached = frecencyScores.get(identityPath);

        if (cached !== undefined) {
          return cached;
        }

        const score = frecencyStore.getCurrentScore(identityPath, now);

        frecencyScores.set(identityPath, score);
        return score;
      },
      getGitTrackingState: (file: IndexedLocalSearchFile) => file.gitTrackingState,
      getQuerySelectionScore: (identityPath: string) => querySelectionScores.get(identityPath) ?? 0,
    });

    searchEngine.replaceFiles(snapshot.files);
    const startedAt = performance.now();
    const result = searchEngine.search({
      config,
      context,
      query: parsedQuery.searchQuery,
      revision: request.revision,
    });
    const durationMs = performance.now() - startedAt;

    return Object.freeze({
      durationMs,
      id: request.id,
      indexRevision: snapshot.revision,
      items: Object.freeze(
        result.rankedFiles.map((file) =>
          Object.freeze({
            absolutePath: file.absolutePath,
            basename: file.basename,
            directory: file.directory,
            identityPath: file.identityPath,
            relativePath: file.relativePath,
            rootId: file.workspaceFolderPath ?? "",
            trackingState: file.gitTrackingState,
            workspaceFolderName: file.workspaceFolderName,
          }),
        ),
      ),
      ...(parsedQuery.navigation ? { navigation: parsedQuery.navigation } : {}),
      query: parsedQuery.searchQuery,
      rawQuery: request.query,
      revision: request.revision,
      type: "results",
    });
  }

  recordSelection(request: SelectEditorRequest): EditorSelectedResponse {
    const { config, frecencyStore, querySelectionStore, workspaceIndex } =
      this.requireInitialized();
    const file = workspaceIndex.current.byIdentity.get(request.identityPath);

    if (!file) {
      throw new Error(`Cannot record a selection for an unknown file: ${request.identityPath}`);
    }

    const now = Date.now();

    frecencyStore.recordOpen(file.identityPath, {
      now,
      weight: config.visits.explicitOpenWeight,
    });
    querySelectionStore.recordSelection(request.query, file.identityPath, { now });

    return Object.freeze({
      id: request.id,
      type: "selected",
    });
  }

  async refresh(id: number): Promise<EditorRefreshedResponse> {
    const { searchEngine, workspaceIndex } = this.requireInitialized();
    const snapshot = await workspaceIndex.refresh();

    searchEngine.replaceFiles(snapshot.files);

    return Object.freeze({
      fileCount: snapshot.files.length,
      id,
      indexRevision: snapshot.revision,
      type: "refreshed",
    });
  }

  async dispose(): Promise<void> {
    this.workspaceIndex?.dispose();
    this.frecencyStore?.dispose();
    this.querySelectionStore?.dispose();

    await Promise.allSettled([this.frecencyStore?.flush(), this.querySelectionStore?.flush()]);

    this.config = undefined;
    this.frecencyStore = undefined;
    this.initializeRequest = undefined;
    this.querySelectionStore = undefined;
    this.searchEngine = undefined;
    this.workspaceIndex = undefined;
  }

  private requireInitialized(): {
    readonly config: BetterGoToFileConfig;
    readonly frecencyStore: FrecencyStore;
    readonly initializeRequest: InitializeEditorRequest;
    readonly querySelectionStore: QuerySelectionStore;
    readonly searchEngine: SearchEngine<IndexedLocalSearchFile>;
    readonly workspaceIndex: LocalWorkspaceIndex;
  } {
    if (
      !this.config ||
      !this.frecencyStore ||
      !this.initializeRequest ||
      !this.querySelectionStore ||
      !this.searchEngine ||
      !this.workspaceIndex
    ) {
      throw new Error("The editor search service has not been initialized.");
    }

    return {
      config: this.config,
      frecencyStore: this.frecencyStore,
      initializeRequest: this.initializeRequest,
      querySelectionStore: this.querySelectionStore,
      searchEngine: this.searchEngine,
      workspaceIndex: this.workspaceIndex,
    };
  }
}

function resolveEditorConfig(input: EditorSearchConfig | undefined): BetterGoToFileConfig {
  const preset = input?.scoringPreset ?? DEFAULT_SCORING_PRESET_ID;
  const customPreset = sanitizeScoringPresetOverride(
    input?.customScoringPreset ?? DEFAULT_SCORING_CUSTOM_PRESET,
  );
  const scoringValues = resolveScoringPresetValues(preset, customPreset);

  return Object.freeze({
    ...DEFAULT_BETTER_GO_TO_FILE_CONFIG,
    contributorRelationships: Object.freeze({
      ...DEFAULT_BETTER_GO_TO_FILE_CONFIG.contributorRelationships,
      backgroundRefresh: false,
    }),
    frecency: Object.freeze({
      ...DEFAULT_BETTER_GO_TO_FILE_CONFIG.frecency,
      halfLifeMs: scoringValues.frecencyHalfLifeDays * DAY_MS,
    }),
    gitignored: input?.gitignoredVisibility ?? DEFAULT_BETTER_GO_TO_FILE_CONFIG.gitignored,
    picker: Object.freeze({
      ...DEFAULT_BETTER_GO_TO_FILE_CONFIG.picker,
      maxVisibleResults:
        input?.maxVisibleResults ?? DEFAULT_BETTER_GO_TO_FILE_CONFIG.picker.maxVisibleResults,
    }),
    ranking: scoringValues.ranking,
    scoring: Object.freeze({
      customPreset,
      preset,
    }),
    visits: scoringValues.visits,
    workspaceIndex: Object.freeze({
      ...DEFAULT_BETTER_GO_TO_FILE_CONFIG.workspaceIndex,
      excludedDirectories:
        input?.excludedDirectories ??
        DEFAULT_BETTER_GO_TO_FILE_CONFIG.workspaceIndex.excludedDirectories,
      maxFileCount:
        input?.maxFileCount ?? DEFAULT_BETTER_GO_TO_FILE_CONFIG.workspaceIndex.maxFileCount,
    }),
  });
}
