import * as vscode from "vscode";
import {
  buildWorkspaceBenchmarkQueries,
  runWorkspaceSearchBenchmark,
  SearchRuntime,
} from "../../search";

export async function showWorkspaceBenchmark(
  runtime: SearchRuntime,
  outputChannel: vscode.OutputChannel,
): Promise<void> {
  await runtime.ready();

  const entries = runtime.getEntries().slice();

  if (!entries.length) {
    void vscode.window.showInformationMessage("There are no indexed files to benchmark.");
    return;
  }

  const config = runtime.getConfig();
  const queries = buildWorkspaceBenchmarkQueries(entries);
  let result: Awaited<ReturnType<typeof runWorkspaceSearchBenchmark>>;

  try {
    result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Benchmarking Better Go To File across ${entries.length.toLocaleString(
          "en-US",
        )} files`,
        cancellable: true,
      },
      async (progress, token) => {
        const abortController = new AbortController();
        const cancellationDisposable = token.onCancellationRequested(() => {
          abortController.abort();
        });
        let completedQueryCount = 0;

        try {
          return await runWorkspaceSearchBenchmark(
            entries,
            queries,
            (query) => runtime.buildRankingContext(query),
            config,
            {
              resultLimit: config.picker.maxVisibleResults,
              signal: abortController.signal,
              yieldBetweenQueries: async () => {
                completedQueryCount += 1;
                progress.report({
                  increment: 100 / queries.length,
                  message: `${completedQueryCount}/${queries.length} query shapes`,
                });
                await new Promise<void>((resolve) => setImmediate(resolve));
              },
              yieldBetweenSamples: async () => {
                await new Promise<void>((resolve) => setImmediate(resolve));
              },
            },
          );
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

  outputChannel.appendLine(
    `[benchmark] files=${result.fileCount} samples=${result.sampleCount} pipelineMedianMs=${result.medianMs.toFixed(
      2,
    )} pipelineP95Ms=${result.p95Ms.toFixed(2)} pipelineMaxMs=${result.maxMs.toFixed(
      2,
    )} coldMaxMs=${result.coldPipelineMaxMs.toFixed(2)} coreP95Ms=${result.coreP95Ms.toFixed(2)}`,
  );

  for (const queryResult of result.queryResults) {
    outputChannel.appendLine(
      `[benchmark] query=${JSON.stringify(queryResult.query)} matched=${
        queryResult.matchedCandidateCount
      } pipelineMedianMs=${queryResult.medianMs.toFixed(
        2,
      )} pipelineP95Ms=${queryResult.p95Ms.toFixed(2)} pipelineMaxMs=${queryResult.maxMs.toFixed(
        2,
      )} coldMs=${queryResult.coldPipelineMs.toFixed(
        2,
      )} coreP95Ms=${queryResult.coreP95Ms.toFixed(2)}`,
    );
  }

  const quickPick = vscode.window.createQuickPick();

  quickPick.title = "Better Go To File: Workspace Benchmark";
  quickPick.placeholder = "Filter benchmark results";
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = true;
  quickPick.items = [
    {
      label: `${latencyIcon(result.p95Ms)} Full picker snapshot pipeline`,
      description: `${result.fileCount.toLocaleString("en-US")} files · ${
        result.sampleCount
      } timed searches`,
      detail: `warm median ${formatBenchmarkDuration(
        result.medianMs,
      )} · p95 ${formatBenchmarkDuration(result.p95Ms)} · max ${formatBenchmarkDuration(
        result.maxMs,
      )} · cold max ${formatBenchmarkDuration(result.coldPipelineMaxMs)} · core p95 ${formatBenchmarkDuration(
        result.coreP95Ms,
      )}`,
    },
    ...result.queryResults.map((queryResult) => ({
      label: `${latencyIcon(queryResult.p95Ms)} ${
        queryResult.query ? queryResult.query : "(empty query / browse)"
      }`,
      description: `${queryResult.matchedCandidateCount.toLocaleString(
        "en-US",
      )} matching candidates`,
      detail: `warm median ${formatBenchmarkDuration(
        queryResult.medianMs,
      )} · p95 ${formatBenchmarkDuration(queryResult.p95Ms)} · cold ${formatBenchmarkDuration(
        queryResult.coldPipelineMs,
      )} · core p95 ${formatBenchmarkDuration(queryResult.coreP95Ms)}`,
    })),
  ];

  const acceptDisposable = quickPick.onDidAccept(() => quickPick.hide());
  const hideDisposable = quickPick.onDidHide(() => {
    acceptDisposable.dispose();
    hideDisposable.dispose();
    quickPick.dispose();
  });

  quickPick.show();
}

function formatBenchmarkDuration(durationMs: number): string {
  if (durationMs < 1) {
    return `${(durationMs * 1000).toFixed(0)} µs`;
  }

  return durationMs < 100 ? `${durationMs.toFixed(2)} ms` : `${durationMs.toFixed(1)} ms`;
}

function latencyIcon(p95Ms: number): string {
  return p95Ms <= 16 ? "$(pass)" : p95Ms <= 50 ? "$(watch)" : "$(warning)";
}
