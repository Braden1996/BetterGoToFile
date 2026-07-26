import type { OutputChannel } from "vscode";
import type { BetterGoToFileConfig } from "../../config";
import { searchFileItems, type FileSearchRankingContext } from "../../search/file-search";
import type { FileEntry } from "../../workspace";

export interface ExplainCurrentResultTarget {
  readonly identityPath: string;
  readonly query: string;
  readonly snapshot?: ExplainCurrentResultSnapshot;
}

export interface ExplainCurrentResultSnapshot {
  readonly config: BetterGoToFileConfig;
  readonly entries: readonly FileEntry[];
  readonly rankingContext: FileSearchRankingContext;
}

interface ExplainCurrentResultRuntime {
  readonly buildRankingContext: (query?: string) => FileSearchRankingContext;
  readonly getConfig: () => BetterGoToFileConfig;
  readonly getEntries: () => readonly FileEntry[];
  readonly ready: () => Promise<void>;
}

type SearchResultExplanationStatus = "ranked" | "belowVisibleLimit" | "notMatched";

interface SearchResultExplanation {
  readonly detail?: string;
  readonly entry: FileEntry;
  readonly matchedResultCount: number;
  readonly query: string;
  readonly rank?: number;
  readonly status: SearchResultExplanationStatus;
  readonly visibleResultCount: number;
}

/**
 * Scores one detached picker snapshot with the same filtering, limits, and
 * detailed score formatter as the normal picker. Callers should capture the
 * entries, ranking context, and config for one input revision before invoking
 * this function.
 */
export function explainSearchResult(
  entries: readonly FileEntry[],
  query: string,
  targetIdentityPath: string,
  rankingContext: FileSearchRankingContext,
  config: BetterGoToFileConfig,
): SearchResultExplanation | undefined {
  const entry = entries.find(({ identityPath }) => identityPath === targetIdentityPath);

  if (!entry) {
    return undefined;
  }

  const result = searchFileItems(entries, query, rankingContext, undefined, undefined, config, {
    debugScoring: true,
    fullDebugScoring: true,
  });
  const visibleItems = result.items.filter(
    (item): item is typeof item & { readonly entry: FileEntry } => item.entry !== undefined,
  );
  const visibleIndex = visibleItems.findIndex(
    (item) => item.entry.identityPath === targetIdentityPath,
  );
  const isMatched = result.matchedEntries.some(
    ({ identityPath }) => identityPath === targetIdentityPath,
  );

  if (visibleIndex < 0) {
    return {
      entry,
      matchedResultCount: result.matchedEntries.length,
      query,
      status: isMatched ? "belowVisibleLimit" : "notMatched",
      visibleResultCount: visibleItems.length,
    };
  }

  const item = visibleItems[visibleIndex];

  return {
    detail: item?.detail,
    entry,
    matchedResultCount: result.matchedEntries.length,
    query,
    rank: visibleIndex + 1,
    status: "ranked",
    visibleResultCount: visibleItems.length,
  };
}

export function formatSearchResultExplanation(explanation: SearchResultExplanation): string {
  const queryLabel = explanation.query ? `“${explanation.query}”` : "the empty query";

  switch (explanation.status) {
    case "ranked":
      return [
        `${explanation.entry.relativePath} ranks #${explanation.rank ?? 1} for ${queryLabel}.`,
        explanation.detail ?? "No score detail is available.",
      ].join("\n");
    case "belowVisibleLimit":
      return `${explanation.entry.relativePath} matches ${queryLabel}, but is below the ${
        explanation.visibleResultCount
      }-result display limit (${explanation.matchedResultCount} files matched).`;
    case "notMatched":
      return `${explanation.entry.relativePath} does not match ${queryLabel}.`;
  }
}

/**
 * Shows a score explanation without subscribing to index changes. When a
 * picker supplies `target`, the explanation describes exactly that input
 * revision. The active-editor fallback asks for a query, then captures once.
 */
export async function showExplainCurrentResult(
  outputChannel: OutputChannel,
  runtime: ExplainCurrentResultRuntime,
  target?: ExplainCurrentResultTarget,
): Promise<void> {
  const vscode = await import("vscode");
  let resolvedTarget = target;

  if (!resolvedTarget?.snapshot) {
    await runtime.ready();
  }

  if (!resolvedTarget) {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const activeEntry = activeUri
      ? runtime.getEntries().find((entry) => entry.uri.toString() === activeUri.toString())
      : undefined;

    if (!activeEntry) {
      void vscode.window.showInformationMessage(
        "Open a workspace file, or invoke this command from a Better Go To File result.",
      );
      return;
    }

    const query = await vscode.window.showInputBox({
      prompt: `Explain how ${activeEntry.relativePath} ranks`,
      placeHolder: "Enter the Better Go To File query (empty explains browse order)",
    });

    if (query === undefined) {
      return;
    }

    resolvedTarget = {
      identityPath: activeEntry.identityPath,
      query,
    };
  }

  // Copy the entry reference set and build the context exactly once. Search
  // state arriving after this point cannot alter the explanation.
  const entries = resolvedTarget.snapshot?.entries ?? Object.freeze(runtime.getEntries().slice());
  const rankingContext =
    resolvedTarget.snapshot?.rankingContext ?? runtime.buildRankingContext(resolvedTarget.query);
  const config = resolvedTarget.snapshot?.config ?? runtime.getConfig();
  const explanation = explainSearchResult(
    entries,
    resolvedTarget.query,
    resolvedTarget.identityPath,
    rankingContext,
    config,
  );

  if (!explanation) {
    void vscode.window.showInformationMessage(
      "That result is no longer present in the captured workspace index.",
    );
    return;
  }

  const formatted = formatSearchResultExplanation(explanation);

  outputChannel.appendLine(`[ranking] ${formatted.replaceAll("\n", "\n[ranking] ")}`);
  outputChannel.show(true);
  void vscode.window.showInformationMessage(
    explanation.status === "ranked"
      ? `${explanation.entry.basename} ranks #${explanation.rank ?? 1}. Full breakdown is in the Better Go To File output.`
      : formatted,
  );
}
