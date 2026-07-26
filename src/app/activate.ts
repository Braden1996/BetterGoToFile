import * as vscode from "vscode";
import type { ExplainCurrentResultTarget } from "./commands/explain-current-result";
import { inspectIcons } from "./commands/inspect-icons";
import { ContributorRelationshipsViewController } from "./commands/open-contributor-relationships-view";
import { showBetterGoToFile } from "./commands/open-file-picker";
import type { RankingPreferenceTarget } from "./commands/open-ranking-preferences";
import { createBetterGoToFileStatusItem } from "./status/better-go-to-file-status-item";
import { BetterGoToFileConfigStore } from "../config";
import { SearchRuntime } from "../search";

let activeRuntime: SearchRuntime | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel("Better Go To File");
  const configStore = new BetterGoToFileConfigStore();
  const runtime = new SearchRuntime(context, configStore, (message) => {
    outputChannel.appendLine(`[search] ${message}`);
  });
  activeRuntime = runtime;
  const contributorRelationshipsView = new ContributorRelationshipsViewController(runtime);

  context.subscriptions.push(
    outputChannel,
    runtime,
    contributorRelationshipsView,
    createBetterGoToFileStatusItem(runtime),
    vscode.commands.registerCommand("betterGoToFile.open", async () => {
      await showBetterGoToFile(outputChannel, runtime);
    }),
    vscode.commands.registerCommand("betterGoToFile.openDebug", async () => {
      await showBetterGoToFile(outputChannel, runtime, { debugScoring: true });
    }),
    vscode.commands.registerCommand("betterGoToFile.reindex", async () => {
      outputChannel.appendLine("[search] Manual reindex requested.");
      await runtime.refreshIndex();
    }),
    vscode.commands.registerCommand("betterGoToFile.inspectIcons", async () => {
      await inspectIcons(outputChannel, runtime);
    }),
    vscode.commands.registerCommand("betterGoToFile.openContributorRelationshipsView", async () => {
      await contributorRelationshipsView.show();
    }),
    vscode.commands.registerCommand("betterGoToFile.relatedFiles", async () => {
      const { showRelatedFiles } = await import("./commands/open-related-files");
      await showRelatedFiles(runtime);
    }),
    vscode.commands.registerCommand("betterGoToFile.openCounterpart", async () => {
      const { showOpenCounterpart } = await import("./commands/open-counterpart");
      await showOpenCounterpart(runtime);
    }),
    vscode.commands.registerCommand(
      "betterGoToFile.explainCurrentResult",
      async (target?: ExplainCurrentResultTarget) => {
        const { showExplainCurrentResult } = await import("./commands/explain-current-result");
        await showExplainCurrentResult(outputChannel, runtime, target);
      },
    ),
    vscode.commands.registerCommand("betterGoToFile.fileExperts", async () => {
      const { showFileExperts } = await import("./commands/open-file-experts");
      await showFileExperts(runtime);
    }),
    vscode.commands.registerCommand("betterGoToFile.recentWorkContexts", async () => {
      const { showRecentWorkContexts } = await import("./commands/open-recent-work-contexts");
      await showRecentWorkContexts(runtime);
    }),
    vscode.commands.registerCommand("betterGoToFile.contributorFiles", async () => {
      const { showContributorFiles } = await import("./commands/open-contributor-files");
      await showContributorFiles(runtime);
    }),
    vscode.commands.registerCommand(
      "betterGoToFile.rankingPreferences",
      async (target?: RankingPreferenceTarget) => {
        const { showRankingPreferences } = await import("./commands/open-ranking-preferences");
        await showRankingPreferences(runtime, target);
      },
    ),
    vscode.commands.registerCommand("betterGoToFile.indexHealth", async () => {
      const { showIndexHealth } = await import("./commands/open-index-health");
      await showIndexHealth(runtime);
    }),
    vscode.commands.registerCommand("betterGoToFile.benchmarkWorkspace", async () => {
      const { showWorkspaceBenchmark } = await import("./commands/benchmark-workspace");
      await showWorkspaceBenchmark(runtime, outputChannel);
    }),
  );
}

export async function deactivate(): Promise<void> {
  const runtime = activeRuntime;
  activeRuntime = undefined;
  await runtime?.flush();
}
