import * as vscode from "vscode";
import type { SearchRuntime } from "../../search";
import type { FileEntry } from "../../workspace";
import { formatRelatedFileReasons, rankCounterpartFiles } from "./related-file-ranking";

interface CounterpartPickItem extends vscode.QuickPickItem {
  readonly entry: FileEntry;
}

export async function showOpenCounterpart(runtime: SearchRuntime): Promise<void> {
  const activeEditor = vscode.window.activeTextEditor;

  if (!activeEditor) {
    void vscode.window.showInformationMessage("Open a workspace file to find its counterpart.");
    return;
  }

  await runtime.readyForWorkspaceIndex();

  // The command intentionally owns a frozen index snapshot. Built-in filtering
  // may respond to typing, but background work cannot republish the item list.
  const entries = runtime.getEntries();
  const activeEntry = findEntryForUri(entries, activeEditor.document.uri);

  if (!activeEntry) {
    void vscode.window.showInformationMessage(
      "The active file is not part of the Better Go To File workspace index.",
    );
    return;
  }

  const counterparts = rankCounterpartFiles(activeEntry, entries);

  if (!counterparts.length) {
    void vscode.window.showInformationMessage(
      `No conventional counterpart was found for ${activeEntry.basename}.`,
    );
    return;
  }

  const selected = await vscode.window.showQuickPick<CounterpartPickItem>(
    counterparts.map(({ entry, reasons, confidence }) => ({
      label: entry.basename,
      description: formatEntryDescription(entry),
      detail: `${confidence} confidence · ${formatRelatedFileReasons(reasons) ?? "related role"}`,
      resourceUri: entry.uri,
      entry,
    })),
    {
      title: `Better Go To File: Counterpart of ${activeEntry.basename}`,
      placeHolder: "Choose a conventional counterpart",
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
    void vscode.window.showErrorMessage(`Unable to open counterpart: ${toErrorMessage(error)}`);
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
