import * as vscode from "vscode";
import { SearchEngine } from "../../core/search-engine";
import { createGitignoredFileIconPath, loadFileIconResolver } from "../../icons";
import { type FilePickItem, SearchRuntime, searchFileItems } from "../../search";
import type { FileEntry } from "../../workspace";
import {
  canPublishFilePickerResultSet,
  FilePickerResultPublication,
  formatFilePickerTitle,
  shouldRetryUnpublishedFilePickerRevision,
  shouldSynchronizeFilePickerAccept,
} from "./file-picker-presentation";
import {
  isBuiltInQuickAccessQuery,
  parseFilePickerQuery,
  type FilePickerLineTarget,
} from "./file-picker-query";
import type { ExplainCurrentResultSnapshot } from "./explain-current-result";

interface ShowBetterGoToFileOptions {
  readonly debugScoring?: boolean;
}

interface FilePickerSearchSnapshot {
  readonly revision: number;
  readonly query: string;
  readonly entries: readonly FileEntry[];
  readonly rankingContext: ReturnType<SearchRuntime["buildRankingContext"]>;
  readonly config: ReturnType<SearchRuntime["getConfig"]>;
  readonly resolveFileIcon?: (entry: FileEntry) => vscode.IconPath | undefined;
  readonly resolveGitignoredIcon: (entry: FileEntry) => vscode.IconPath;
  readonly iconResolverGeneration: number;
  readonly canPublishResults: boolean;
}

interface PublishedFilePickItem extends FilePickItem {
  readonly publishedQuery?: string;
  readonly publishedRevision?: number;
  readonly explanationSnapshot?: ExplainCurrentResultSnapshot;
}

const SEARCH_SCHEDULE_DELAY_MS = 0;
const EXPLAIN_RESULT_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("info"),
  tooltip: "Explain why this result ranked here",
};
const MANAGE_RESULT_PREFERENCE_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("pin"),
  tooltip: "Pin or manage this query preference",
};
let activeFilePicker: vscode.QuickPick<PublishedFilePickItem> | undefined;

export async function showBetterGoToFile(
  outputChannel: vscode.OutputChannel,
  runtime: SearchRuntime,
  options: ShowBetterGoToFileOptions = {},
): Promise<void> {
  if (activeFilePicker) {
    activeFilePicker.show();
    return;
  }

  if (!vscode.workspace.workspaceFolders?.length) {
    void vscode.window.showInformationMessage("Open a workspace folder to use Better Go To File.");
    return;
  }

  const quickPick = vscode.window.createQuickPick<PublishedFilePickItem>();
  const disposables: vscode.Disposable[] = [];
  const quickPickWithSort = quickPick as vscode.QuickPick<PublishedFilePickItem> & {
    sortByLabel?: boolean;
  };
  const log = (message: string): void => {
    outputChannel.appendLine(`[icons] ${message}`);
  };
  const fallbackGitignoredIconPath = createGitignoredFileIconPath();
  let resolveFileIcon: ((entry: FileEntry) => vscode.IconPath | undefined) | undefined;
  let resolveGitignoredIcon: (entry: FileEntry) => vscode.IconPath = () =>
    fallbackGitignoredIconPath;
  let isIconResolverReady = false;
  let iconResolverGeneration = 0;
  const fileIconByIdentity = new Map<string, vscode.IconPath | null>();
  const gitignoredIconByIdentity = new Map<string, vscode.IconPath | null>();
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searchGeneration = 0;
  let isDisposed = false;
  let isOpening = false;
  let sessionEntries = runtime.getEntries();
  let currentSearchSnapshot: FilePickerSearchSnapshot | undefined;
  const searchEngine = new SearchEngine<FileEntry>(sessionEntries);
  const publication = new FilePickerResultPublication();
  const fileIconResolverPromise = loadFileIconResolver(log);

  quickPick.title = formatFilePickerTitle(true);
  quickPick.placeholder = "Search files (append :line[:column] or @symbol)";
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = false;
  quickPick.ignoreFocusOut = false;
  quickPickWithSort.sortByLabel = false;
  quickPick.busy = true;
  activeFilePicker = quickPick;
  quickPick.show();

  const setSearching = (isSearching: boolean): void => {
    if (isDisposed) {
      return;
    }

    quickPick.busy = isSearching;
    quickPick.title = formatFilePickerTitle(isSearching);
  };

  const publishError = (error: unknown, revision: number): void => {
    if (isDisposed || !publication.tryPublish(revision)) {
      return;
    }

    const message = error instanceof Error ? error.message : "Unknown error";

    quickPick.items = [
      {
        label: "Unable to load files",
        description: message,
        alwaysShow: true,
      },
    ];
    setSearching(false);
  };

  const syncSessionEntries = (): boolean => {
    const nextEntries = runtime.getEntries();

    if (nextEntries === sessionEntries) {
      return false;
    }

    sessionEntries = nextEntries;
    searchEngine.replaceFiles(nextEntries);
    return true;
  };

  const captureSearchSnapshot = (query: string, revision: number): FilePickerSearchSnapshot => {
    syncSessionEntries();
    const status = runtime.getStatus();

    return {
      revision,
      query,
      entries: sessionEntries,
      rankingContext: runtime.buildRankingContext(query),
      config: runtime.getConfig(),
      resolveFileIcon,
      resolveGitignoredIcon,
      iconResolverGeneration,
      canPublishResults:
        isIconResolverReady &&
        canPublishFilePickerResultSet({
          hasEntries: sessionEntries.length > 0,
          isWorkspaceIndexReady: status.pickerReadiness.isWorkspaceIndexReady,
          isIndexing: status.index.isIndexing,
          isRestoringSnapshot: status.index.isRestoringSnapshot,
        }),
    };
  };

  const publishSearchSnapshot = (snapshot: FilePickerSearchSnapshot): boolean => {
    if (!publication.canPublish(snapshot.revision) || !snapshot.canPublishResults) {
      return false;
    }

    const searchResult = searchFileItems(
      snapshot.entries,
      snapshot.query,
      snapshot.rankingContext,
      (entry) =>
        resolveCachedFileIcon(entry, snapshot.resolveFileIcon, snapshot.iconResolverGeneration),
      (entry) =>
        resolveCachedGitignoredIcon(
          entry,
          snapshot.resolveGitignoredIcon,
          snapshot.iconResolverGeneration,
        ),
      snapshot.config,
      {
        ...options,
        fallbackFileIcon: vscode.ThemeIcon.File,
        revision: snapshot.revision,
        searchEngine,
      },
    );

    if (!publication.tryPublish(snapshot.revision)) {
      return false;
    }

    const resultButtons = snapshot.query
      ? [EXPLAIN_RESULT_BUTTON, MANAGE_RESULT_PREFERENCE_BUTTON]
      : [EXPLAIN_RESULT_BUTTON];
    const explanationSnapshot: ExplainCurrentResultSnapshot = Object.freeze({
      config: snapshot.config,
      entries: snapshot.entries,
      rankingContext: snapshot.rankingContext,
    });

    quickPick.items = searchResult.items.map((item) =>
      item.entry
        ? {
            ...item,
            buttons: resultButtons,
            explanationSnapshot,
            publishedQuery: snapshot.query,
            publishedRevision: snapshot.revision,
          }
        : item,
    );
    selectFirstItem();
    setSearching(false);
    return true;
  };

  const scheduleSearch = (
    snapshot: FilePickerSearchSnapshot,
    delayMs = SEARCH_SCHEDULE_DELAY_MS,
  ): void => {
    if (isDisposed || !publication.canPublish(snapshot.revision)) {
      return;
    }

    currentSearchSnapshot = snapshot;
    searchGeneration += 1;
    const currentGeneration = searchGeneration;

    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }

    setSearching(true);

    if (!snapshot.canPublishResults) {
      return;
    }

    searchTimer = setTimeout(() => {
      searchTimer = undefined;

      if (isDisposed || currentGeneration !== searchGeneration) {
        return;
      }

      try {
        publishSearchSnapshot(snapshot);
      } catch (error) {
        publishError(error, snapshot.revision);
        return;
      }
    }, delayMs);
  };

  const scheduleUnpublishedResultsIfAvailable = (): void => {
    const snapshot = currentSearchSnapshot;

    // A revision that already captured usable entries is frozen and either
    // queued or published. Only a revision that could not publish at all may
    // sample the first usable index later, still with one assignment maximum.
    if (
      !shouldRetryUnpublishedFilePickerRevision(
        publication.published,
        publication.revision,
        snapshot?.revision,
        snapshot?.canPublishResults,
      )
    ) {
      return;
    }

    const query = snapshot?.revision === publication.revision ? snapshot.query : "";

    scheduleSearch(captureSearchSnapshot(query, publication.revision), 0);
  };

  disposables.push(
    quickPick.onDidChangeValue((value) => {
      if (isBuiltInQuickAccessQuery(value)) {
        if (searchTimer) {
          clearTimeout(searchTimer);
          searchTimer = undefined;
        }

        searchGeneration += 1;
        currentSearchSnapshot = undefined;
        quickPick.hide();
        void vscode.commands.executeCommand("workbench.action.quickOpen", value.trimStart());
        return;
      }

      const revision = publication.beginInputRevision();
      const { searchQuery } = parseFilePickerQuery(value);

      scheduleSearch(captureSearchSnapshot(searchQuery, revision));
    }),
    runtime.onDidChangeSearch(() => {
      scheduleUnpublishedResultsIfAvailable();
    }),
    runtime.onDidChange(() => {
      scheduleUnpublishedResultsIfAvailable();
    }),
    quickPick.onDidTriggerItemButton(({ button, item }) => {
      if (
        !item.entry ||
        item.publishedQuery === undefined ||
        item.publishedRevision === undefined ||
        !item.explanationSnapshot
      ) {
        return;
      }

      if (
        item.publishedRevision !== publication.revision ||
        publication.published !== publication.revision
      ) {
        void vscode.window.showInformationMessage(
          "Results are updating. Use the row action again when the current query is visible.",
        );
        return;
      }

      if (button === EXPLAIN_RESULT_BUTTON) {
        void vscode.commands.executeCommand("betterGoToFile.explainCurrentResult", {
          identityPath: item.entry.identityPath,
          query: item.publishedQuery,
          snapshot: item.explanationSnapshot,
        });
        return;
      }

      if (button === MANAGE_RESULT_PREFERENCE_BUTTON && item.publishedQuery) {
        void vscode.commands.executeCommand("betterGoToFile.rankingPreferences", {
          candidateIdentity: item.entry.identityPath,
          query: item.publishedQuery,
        });
      }
    }),
    quickPick.onDidAccept(async () => {
      if (isOpening) {
        return;
      }

      let selectedItem = quickPick.activeItems[0] ?? quickPick.selectedItems[0];

      if (
        shouldSynchronizeFilePickerAccept(
          publication.published,
          publication.revision,
          searchTimer !== undefined,
        )
      ) {
        if (searchTimer) {
          clearTimeout(searchTimer);
          searchTimer = undefined;
        }

        searchGeneration += 1;

        const snapshot = currentSearchSnapshot;

        if (!snapshot || snapshot.revision !== publication.revision) {
          return;
        }

        try {
          if (!publishSearchSnapshot(snapshot)) {
            return;
          }
        } catch (error) {
          publishError(error, snapshot.revision);
          return;
        }

        selectedItem = quickPick.activeItems[0] ?? quickPick.items[0];
      }

      if (!selectedItem?.entry) {
        return;
      }

      isOpening = true;
      quickPick.enabled = false;
      setSearching(true);

      const parsedQuery = parseFilePickerQuery(quickPick.value);

      try {
        const editor = await vscode.window.showTextDocument(selectedItem.entry.uri, {
          preview: false,
        });

        if (parsedQuery.navigation?.kind === "line") {
          navigateEditorToLine(editor, parsedQuery.navigation);
        }

        runtime.recordExplicitOpen(selectedItem.entry.identityPath, parsedQuery.searchQuery);
        quickPick.hide();

        if (parsedQuery.navigation?.kind === "symbol") {
          await vscode.commands.executeCommand(
            "workbench.action.quickOpen",
            `@${parsedQuery.navigation.query}`,
          );
        }
      } catch (error) {
        isOpening = false;
        quickPick.enabled = true;
        setSearching(false);
        const message = error instanceof Error ? error.message : "Unknown error";

        void vscode.window.showErrorMessage(`Unable to open file: ${message}`);
      }
    }),
  );

  scheduleUnpublishedResultsIfAvailable();

  void runtime.ready().then(
    () => {
      if (isDisposed) {
        return;
      }

      scheduleUnpublishedResultsIfAvailable();
    },
    (error) => {
      if (isDisposed) {
        return;
      }

      if (publication.revision === 0 && publication.published === undefined) {
        publishError(error, publication.revision);
        return;
      }

      const message = error instanceof Error ? error.message : "Unknown error";

      void vscode.window.showErrorMessage(`Unable to prepare file search: ${message}`);
    },
  );

  void fileIconResolverPromise.then(
    (fileIconResolver) => {
      if (isDisposed) {
        return;
      }

      if (fileIconResolver) {
        resolveFileIcon = fileIconResolver.resolve.bind(fileIconResolver);
        resolveGitignoredIcon = fileIconResolver.resolveGitignored.bind(fileIconResolver);
        iconResolverGeneration += 1;
        fileIconByIdentity.clear();
        gitignoredIconByIdentity.clear();
      } else {
        log("Using generic fallback icons in the picker.");
      }

      isIconResolverReady = true;
      scheduleUnpublishedResultsIfAvailable();
    },
    (error) => {
      if (isDisposed) {
        return;
      }

      log(`Unable to load the file icon theme: ${toErrorMessage(error)}`);
      isIconResolverReady = true;
      scheduleUnpublishedResultsIfAvailable();
    },
  );

  quickPick.onDidHide(() => {
    isDisposed = true;

    if (activeFilePicker === quickPick) {
      activeFilePicker = undefined;
    }

    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }

    for (const disposable of disposables) {
      disposable.dispose();
    }

    quickPick.dispose();
  });

  function selectFirstItem(): void {
    const firstItem = quickPick.items[0];

    quickPick.activeItems = firstItem ? [firstItem] : [];
  }

  function resolveCachedFileIcon(
    entry: FileEntry,
    resolver: ((entry: FileEntry) => vscode.IconPath | undefined) | undefined,
    resolverGeneration: number,
  ): vscode.IconPath | undefined {
    const cacheKey = `${resolverGeneration}\0${entry.identityPath}`;
    const cached = fileIconByIdentity.get(cacheKey);

    if (cached !== undefined) {
      return cached ?? undefined;
    }

    if (!resolver) {
      return undefined;
    }

    const resolved = resolver(entry);

    fileIconByIdentity.set(cacheKey, resolved ?? null);
    return resolved;
  }

  function resolveCachedGitignoredIcon(
    entry: FileEntry,
    resolver: (entry: FileEntry) => vscode.IconPath,
    resolverGeneration: number,
  ): vscode.IconPath | undefined {
    const cacheKey = `${resolverGeneration}\0${entry.identityPath}`;
    const cached = gitignoredIconByIdentity.get(cacheKey);

    if (cached !== undefined) {
      return cached ?? undefined;
    }

    const resolved = resolver(entry);

    gitignoredIconByIdentity.set(cacheKey, resolved ?? null);
    return resolved;
  }
}

function navigateEditorToLine(editor: vscode.TextEditor, target: FilePickerLineTarget): void {
  const lineIndex = Math.min(
    Math.max(0, target.line - 1),
    Math.max(0, editor.document.lineCount - 1),
  );
  const line = editor.document.lineAt(lineIndex);
  const characterIndex = Math.min(Math.max(0, (target.column ?? 1) - 1), line.text.length);
  const position = new vscode.Position(lineIndex, characterIndex);

  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(
    new vscode.Range(position, position),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport,
  );
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
