import * as vscode from "vscode";
import type { SearchRuntime } from "../../search";
import type { FileEntry } from "../../workspace";
import {
  extractModuleSpecifiers,
  formatRelatedFileReasons,
  rankRelatedFiles,
} from "./related-file-ranking";

interface RelatedFilePickItem extends vscode.QuickPickItem {
  readonly entry: FileEntry;
}

export async function showRelatedFiles(runtime: SearchRuntime): Promise<void> {
  const activeEditor = vscode.window.activeTextEditor;

  if (!activeEditor) {
    void vscode.window.showInformationMessage("Open a workspace file to find files related to it.");
    return;
  }

  await runtime.readyForWorkspaceIndex();

  // Freeze both inputs before ranking. Workspace, Git, and contributor updates
  // after this point cannot mutate the visible result set.
  const entries = runtime.getEntries();
  const activeEntry = findEntryForUri(entries, activeEditor.document.uri);

  if (!activeEntry) {
    void vscode.window.showInformationMessage(
      "The active file is not part of the Better Go To File workspace index.",
    );
    return;
  }

  const importSpecifiers = extractModuleSpecifiers(activeEditor.document.getText());
  let cochangeSignals: Awaited<ReturnType<SearchRuntime["inspectRelatedFileCoChanges"]>>;

  try {
    cochangeSignals = await vscode.window.withProgress(
      {
        cancellable: true,
        location: vscode.ProgressLocation.Notification,
        title: `Finding files related to ${activeEntry.basename}`,
      },
      async (_progress, token) => {
        const abortController = new AbortController();
        const cancellationDisposable = token.onCancellationRequested(() => {
          abortController.abort();
        });

        try {
          return await runtime.inspectRelatedFileCoChanges(activeEntry.uri, {
            signal: abortController.signal,
          });
        } finally {
          cancellationDisposable.dispose();
        }
      },
    );
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return;
    }

    throw error;
  }

  const relatedFiles = rankRelatedFiles(activeEntry, entries, {
    cochangeSignals,
    importSpecifiers,
  });

  if (!relatedFiles.length) {
    void vscode.window.showInformationMessage(
      `No related files were found for ${activeEntry.basename}.`,
    );
    return;
  }

  const selected = await vscode.window.showQuickPick<RelatedFilePickItem>(
    relatedFiles.map(({ entry, reasons }) => ({
      label: entry.basename,
      description: formatEntryDescription(entry),
      detail: formatRelatedFileReasons(reasons),
      resourceUri: entry.uri,
      entry,
    })),
    {
      title: `Better Go To File: Related to ${activeEntry.basename}`,
      placeHolder: "Filter this frozen related-file snapshot",
      matchOnDescription: true,
      matchOnDetail: true,
    },
  );

  if (!selected) {
    return;
  }

  try {
    await vscode.window.showTextDocument(selected.entry.uri, { preview: false });
    runtime.recordExplicitOpen(selected.entry.identityPath);
  } catch (error) {
    void vscode.window.showErrorMessage(`Unable to open related file: ${toErrorMessage(error)}`);
  }
}

function findEntryForUri(entries: readonly FileEntry[], uri: vscode.Uri): FileEntry | undefined {
  const uriKey = uri.toString();

  return entries.find(
    (entry) => entry.uri.toString() === uriKey || entry.uri.fsPath === uri.fsPath,
  );
}

function formatEntryDescription(entry: FileEntry): string | undefined {
  return [entry.workspaceFolderName, entry.directory].filter(Boolean).join(" · ") || undefined;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
