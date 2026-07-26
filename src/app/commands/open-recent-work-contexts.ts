import * as vscode from "vscode";
import { buildRecentWorkContexts, type RecentWorkContext, SearchRuntime } from "../../search";
import type { FileEntry } from "../../workspace";

interface WorkContextPickItem extends vscode.QuickPickItem {
  readonly context: RecentWorkContext;
}

interface RecentFilePickItem extends vscode.QuickPickItem {
  readonly entry: FileEntry;
}

export async function showRecentWorkContexts(runtime: SearchRuntime): Promise<void> {
  await runtime.ready();

  const capturedAt = Date.now();
  const contexts = buildRecentWorkContexts(runtime.getRecentFileVisits(capturedAt));

  if (!contexts.length) {
    void vscode.window.showInformationMessage(
      "Better Go To File has not learned any recent work contexts yet.",
    );
    return;
  }

  const contextItem = await vscode.window.showQuickPick<WorkContextPickItem>(
    contexts.map((context) => ({
      context,
      label: `$(folder) ${context.label}`,
      description: context.workspaceFolderName,
      detail: `${formatFileCount(context.fileVisits.length)} · last used ${formatRelativeAge(
        context.lastAccessed,
        capturedAt,
      )}${
        context.startedAt < context.lastAccessed
          ? ` · session spans ${formatDuration(context.lastAccessed - context.startedAt)}`
          : ""
      } · ${context.fileVisits
        .slice(0, 4)
        .map(({ entry }) => entry.basename)
        .join(", ")}`,
    })),
    {
      title: "Better Go To File: Recent Work Contexts",
      placeHolder: "Choose a recent package or work area",
      matchOnDescription: true,
      matchOnDetail: true,
    },
  );

  if (!contextItem) {
    return;
  }

  const fileItem = await vscode.window.showQuickPick<RecentFilePickItem>(
    contextItem.context.fileVisits.map((visit) => ({
      entry: visit.entry,
      label: visit.entry.basename,
      description: visit.entry.directory || visit.entry.workspaceFolderName,
      detail: visit.currentGitWeight
        ? `current Git work · ${visit.entry.relativePath}`
        : `last used ${formatRelativeAge(visit.lastAccessed, capturedAt)} · ${
            visit.accessCount
          } recorded ${visit.accessCount === 1 ? "visit" : "visits"}`,
      resourceUri: visit.entry.uri,
    })),
    {
      title: `Better Go To File: ${contextItem.context.label}`,
      placeHolder: "Choose a recently used file",
      matchOnDescription: true,
      matchOnDetail: true,
    },
  );

  if (!fileItem) {
    return;
  }

  try {
    await vscode.window.showTextDocument(fileItem.entry.uri, { preview: false });
    runtime.recordExplicitOpen(fileItem.entry.identityPath);
  } catch (error) {
    void vscode.window.showErrorMessage(`Unable to open recent file: ${toErrorMessage(error)}`);
  }
}

function formatRelativeAge(timestamp: number, now = Date.now()): string {
  const elapsedMs = Math.max(0, now - timestamp);
  const minuteCount = Math.floor(elapsedMs / 60_000);

  if (minuteCount < 1) {
    return "just now";
  }

  if (minuteCount < 60) {
    return `${minuteCount}m ago`;
  }

  const hourCount = Math.floor(minuteCount / 60);

  if (hourCount < 24) {
    return `${hourCount}h ago`;
  }

  const dayCount = Math.floor(hourCount / 24);

  return `${dayCount}d ago`;
}

function formatFileCount(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "file" : "files"}`;
}

function formatDuration(durationMs: number): string {
  const minutes = Math.max(1, Math.round(durationMs / 60_000));

  return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
