import * as vscode from "vscode";
import { FilePickerResultPublication } from "./file-picker-presentation";
import {
  buildContributorChoices,
  buildContributorFileChoices,
  formatContributorActivityAge,
  formatContributorSignal,
  type ContributorChoice,
  type ContributorFileChoice,
  type ContributorNavigationDataSource,
} from "./contributor-navigation-model";

interface ContributorFilesTarget {
  readonly workspaceFolderPath: string;
  readonly contributorKey: string;
}

interface ContributorQuickPickItem extends vscode.QuickPickItem {
  readonly choice?: ContributorChoice;
}

interface ContributorFileQuickPickItem extends vscode.QuickPickItem {
  readonly choice?: ContributorFileChoice;
}

interface PickedContributorFile {
  readonly choice: ContributorFileChoice;
  readonly query: string;
}

let activeContributorFilesCommand: Promise<void> | undefined;
let activeContributorPicker: vscode.QuickPick<vscode.QuickPickItem> | undefined;

/**
 * Selects a canonical contributor and then searches an immutable snapshot of
 * the files attributed to that contributor. VS Code performs local filtering;
 * command code assigns each stage's items exactly once.
 */
export function showContributorFiles(
  dataSource: ContributorNavigationDataSource,
  target?: ContributorFilesTarget,
): Promise<void> {
  if (activeContributorFilesCommand) {
    activeContributorPicker?.show();
    return activeContributorFilesCommand;
  }

  let commandPromise: Promise<void>;

  commandPromise = runContributorFiles(dataSource, target).finally(() => {
    if (activeContributorFilesCommand === commandPromise) {
      activeContributorFilesCommand = undefined;
    }
  });
  activeContributorFilesCommand = commandPromise;

  return commandPromise;
}

async function runContributorFiles(
  dataSource: ContributorNavigationDataSource,
  target?: ContributorFilesTarget,
): Promise<void> {
  const resolvedTarget = target ?? (await pickContributor(dataSource));

  if (!resolvedTarget) {
    return;
  }

  const pickedFile = await pickContributorFile(dataSource, resolvedTarget);

  if (!pickedFile) {
    return;
  }

  try {
    await vscode.window.showTextDocument(pickedFile.choice.entry.uri, {
      preview: false,
    });
    dataSource.recordExplicitOpen(pickedFile.choice.entry.identityPath, pickedFile.query);
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Unable to open contributor file: ${toErrorMessage(error)}`,
    );
  }
}

function pickContributor(
  dataSource: ContributorNavigationDataSource,
): Promise<ContributorFilesTarget | undefined> {
  const quickPick = vscode.window.createQuickPick<ContributorQuickPickItem>();
  const publication = new FilePickerResultPublication();
  const abortController = new AbortController();
  const activeWorkspaceFolderPath = getActiveWorkspaceFolderPath();
  let acceptedTarget: ContributorFilesTarget | undefined;
  let isDisposed = false;

  quickPick.title = "Better Go To File: Search Contributor's Files";
  quickPick.placeholder = "Choose a contributor";
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = true;
  quickPick.busy = true;
  preserveQuickPickItemOrder(quickPick);
  setActiveContributorPicker(quickPick);

  const completion = new Promise<ContributorFilesTarget | undefined>((resolve) => {
    quickPick.onDidChangeValue(() => {
      if (publication.published === undefined) {
        publication.beginInputRevision();
      }
    });
    quickPick.onDidAccept(() => {
      const choice = quickPick.activeItems[0]?.choice ?? quickPick.selectedItems[0]?.choice;

      if (!choice) {
        return;
      }

      acceptedTarget = {
        workspaceFolderPath: choice.workspaceFolderPath,
        contributorKey: choice.contributor.key,
      };
      quickPick.hide();
    });
    quickPick.onDidHide(() => {
      if (isDisposed) {
        return;
      }

      isDisposed = true;
      abortController.abort();
      clearActiveContributorPicker(quickPick);
      quickPick.dispose();
      resolve(acceptedTarget);
    });
  });

  quickPick.show();

  void dataSource.inspectContributorRelationships({ signal: abortController.signal }).then(
    (snapshots) => {
      if (isDisposed || !publication.tryPublish(publication.revision)) {
        return;
      }

      const choices = buildContributorChoices(snapshots, {
        activeWorkspaceFolderPath,
      });

      quickPick.items = choices.length
        ? choices.map(createContributorQuickPickItem)
        : [
            {
              label: "No contributors found",
              description: "The open workspace has no usable Git contributor history.",
            },
          ];
      quickPick.activeItems = quickPick.items[0]?.choice ? [quickPick.items[0]] : [];
      quickPick.busy = false;
    },
    (error) => {
      if (abortController.signal.aborted) {
        return;
      }

      publishContributorLoadError(quickPick, publication, error, isDisposed);
    },
  );

  return completion;
}

function pickContributorFile(
  dataSource: ContributorNavigationDataSource,
  target: ContributorFilesTarget,
): Promise<PickedContributorFile | undefined> {
  const quickPick = vscode.window.createQuickPick<ContributorFileQuickPickItem>();
  const publication = new FilePickerResultPublication();
  const abortController = new AbortController();
  let acceptedFile: PickedContributorFile | undefined;
  let isDisposed = false;

  quickPick.title = "Better Go To File: Search Contributor's Files";
  quickPick.placeholder = "Search files touched by this contributor";
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = true;
  quickPick.busy = true;
  preserveQuickPickItemOrder(quickPick);
  setActiveContributorPicker(quickPick);

  const completion = new Promise<PickedContributorFile | undefined>((resolve) => {
    quickPick.onDidChangeValue(() => {
      if (publication.published === undefined) {
        publication.beginInputRevision();
      }
    });
    quickPick.onDidAccept(() => {
      const choice = quickPick.activeItems[0]?.choice ?? quickPick.selectedItems[0]?.choice;

      if (!choice) {
        return;
      }

      acceptedFile = {
        choice,
        query: quickPick.value,
      };
      quickPick.hide();
    });
    quickPick.onDidHide(() => {
      if (isDisposed) {
        return;
      }

      isDisposed = true;
      abortController.abort();
      clearActiveContributorPicker(quickPick);
      quickPick.dispose();
      resolve(acceptedFile);
    });
  });

  quickPick.show();

  void dataSource
    .inspectContributorFiles(target.workspaceFolderPath, target.contributorKey, {
      signal: abortController.signal,
    })
    .then(
      (inspection) => {
        if (isDisposed || !publication.tryPublish(publication.revision)) {
          return;
        }

        if (!inspection) {
          quickPick.items = [
            {
              label: "Contributor history unavailable",
              description: "No canonical contributor record exists in this workspace.",
            },
          ];
          quickPick.busy = false;
          return;
        }

        const choices = buildContributorFileChoices(inspection.files);

        quickPick.title = `Better Go To File: ${inspection.contributor.name}'s Files`;
        quickPick.items = choices.length
          ? choices.map((choice) =>
              createContributorFileQuickPickItem(choice, inspection.workspaceFolderName),
            )
          : [
              {
                label: "No indexed files found",
                description: `${inspection.contributor.name}'s historical files are not in the current workspace index.`,
              },
            ];
        quickPick.activeItems = quickPick.items[0]?.choice ? [quickPick.items[0]] : [];
        quickPick.busy = false;
      },
      (error) => {
        if (abortController.signal.aborted) {
          return;
        }

        publishContributorLoadError(quickPick, publication, error, isDisposed);
      },
    );

  return completion;
}

function createContributorQuickPickItem(choice: ContributorChoice): ContributorQuickPickItem {
  const contributor = choice.contributor;
  const workspaceSuffix = choice.workspaceFolderName ? ` · ${choice.workspaceFolderName}` : "";
  const currentContributorSuffix = choice.isCurrentContributor ? " · current contributor" : "";

  return {
    label: contributor.name,
    description: `${contributor.email ?? "No email"}${workspaceSuffix}${currentContributorSuffix}`,
    detail: `${choice.summary.touchedCommitCount.toLocaleString("en-US")} commits · ${choice.summary.touchedFileCount.toLocaleString("en-US")} files · ${formatContributorActivityAge(choice.summary.lastCommitAgeDays)}`,
    iconPath: new vscode.ThemeIcon("account"),
    choice,
  };
}

function createContributorFileQuickPickItem(
  choice: ContributorFileChoice,
  workspaceFolderName: string,
): ContributorFileQuickPickItem {
  return {
    label: choice.entry.basename,
    description: choice.entry.directory || workspaceFolderName,
    detail: `${formatContributorSignal(choice.relevanceScore)} contributor signal · ${choice.entry.relativePath}`,
    resourceUri: choice.entry.uri,
    choice,
  };
}

function publishContributorLoadError<T extends vscode.QuickPickItem>(
  quickPick: vscode.QuickPick<T>,
  publication: FilePickerResultPublication,
  error: unknown,
  isDisposed: boolean,
): void {
  if (isDisposed || !publication.tryPublish(publication.revision)) {
    return;
  }

  quickPick.items = [
    {
      label: "Unable to load contributor history",
      description: toErrorMessage(error),
    } as T,
  ];
  quickPick.busy = false;
}

function getActiveWorkspaceFolderPath(): string | undefined {
  const activeEditor = vscode.window.activeTextEditor;

  return activeEditor
    ? vscode.workspace.getWorkspaceFolder(activeEditor.document.uri)?.uri.fsPath
    : undefined;
}

function preserveQuickPickItemOrder<T extends vscode.QuickPickItem>(
  quickPick: vscode.QuickPick<T>,
): void {
  (
    quickPick as vscode.QuickPick<T> & {
      sortByLabel?: boolean;
    }
  ).sortByLabel = false;
}

function setActiveContributorPicker<T extends vscode.QuickPickItem>(
  quickPick: vscode.QuickPick<T>,
): void {
  activeContributorPicker = quickPick;
}

function clearActiveContributorPicker<T extends vscode.QuickPickItem>(
  quickPick: vscode.QuickPick<T>,
): void {
  if (activeContributorPicker === quickPick) {
    activeContributorPicker = undefined;
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
