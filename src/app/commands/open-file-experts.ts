import * as vscode from "vscode";
import {
  buildFileExpertChoices,
  formatContributorActivityAge,
  formatContributorSignal,
  type ContributorNavigationDataSource,
  type FileExpertChoice,
} from "./contributor-navigation-model";
import { FilePickerResultPublication } from "./file-picker-presentation";
import { showContributorFiles } from "./open-contributor-files";

interface FileExpertQuickPickItem extends vscode.QuickPickItem {
  readonly choice?: FileExpertChoice;
  readonly workspaceFolderPath?: string;
}

interface PickedFileExpert {
  readonly choice: FileExpertChoice;
  readonly workspaceFolderPath: string;
}

let activeFileExpertsCommand: Promise<void> | undefined;
let activeFileExpertsPicker: vscode.QuickPick<FileExpertQuickPickItem> | undefined;

/**
 * Shows the canonical contributors with the strongest recent and durable
 * evidence for the active file. The evidence is loaded only on invocation and
 * published once; typing is handled by VS Code against that frozen item list.
 */
export function showFileExperts(dataSource: ContributorNavigationDataSource): Promise<void> {
  if (activeFileExpertsCommand) {
    activeFileExpertsPicker?.show();
    return activeFileExpertsCommand;
  }

  let commandPromise: Promise<void>;

  commandPromise = runFileExperts(dataSource).finally(() => {
    if (activeFileExpertsCommand === commandPromise) {
      activeFileExpertsCommand = undefined;
    }
  });
  activeFileExpertsCommand = commandPromise;

  return commandPromise;
}

async function runFileExperts(dataSource: ContributorNavigationDataSource): Promise<void> {
  const activeEditor = vscode.window.activeTextEditor;

  if (!activeEditor || activeEditor.document.uri.scheme !== "file") {
    void vscode.window.showInformationMessage("Open a workspace file to find its experts.");
    return;
  }

  const pickedExpert = await pickFileExpert(dataSource, activeEditor.document.uri);

  if (!pickedExpert) {
    return;
  }

  await showContributorFiles(dataSource, {
    workspaceFolderPath: pickedExpert.workspaceFolderPath,
    contributorKey: pickedExpert.choice.contributor.key,
  });
}

function pickFileExpert(
  dataSource: ContributorNavigationDataSource,
  uri: vscode.Uri,
): Promise<PickedFileExpert | undefined> {
  const quickPick = vscode.window.createQuickPick<FileExpertQuickPickItem>();
  const publication = new FilePickerResultPublication();
  const abortController = new AbortController();
  let acceptedExpert: PickedFileExpert | undefined;
  let isDisposed = false;

  quickPick.title = "Better Go To File: File Experts";
  quickPick.placeholder = "Search likely experts for the active file";
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = true;
  quickPick.busy = true;
  (
    quickPick as vscode.QuickPick<FileExpertQuickPickItem> & {
      sortByLabel?: boolean;
    }
  ).sortByLabel = false;
  activeFileExpertsPicker = quickPick;

  const completion = new Promise<PickedFileExpert | undefined>((resolve) => {
    quickPick.onDidChangeValue(() => {
      if (publication.published === undefined) {
        publication.beginInputRevision();
      }
    });
    quickPick.onDidAccept(() => {
      const item = quickPick.activeItems[0] ?? quickPick.selectedItems[0];

      if (!item?.choice || !item.workspaceFolderPath) {
        return;
      }

      acceptedExpert = {
        choice: item.choice,
        workspaceFolderPath: item.workspaceFolderPath,
      };
      quickPick.hide();
    });
    quickPick.onDidHide(() => {
      if (isDisposed) {
        return;
      }

      isDisposed = true;
      abortController.abort();

      if (activeFileExpertsPicker === quickPick) {
        activeFileExpertsPicker = undefined;
      }

      quickPick.dispose();
      resolve(acceptedExpert);
    });
  });

  quickPick.show();

  void dataSource
    .inspectFileExperts(uri, {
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
              description: "The active file is not part of an indexed Git workspace.",
            },
          ];
          quickPick.busy = false;
          return;
        }

        const choices = buildFileExpertChoices(inspection.experts);

        quickPick.title = `Better Go To File: Experts for ${inspection.relativePath}`;
        quickPick.items = choices.length
          ? choices.map((choice) =>
              createFileExpertQuickPickItem(choice, inspection.workspaceFolderPath),
            )
          : [
              {
                label: "No experts found",
                description: "No meaningful contributor history was found for this file.",
              },
            ];
        quickPick.activeItems = quickPick.items[0]?.choice ? [quickPick.items[0]] : [];
        quickPick.busy = false;
      },
      (error) => {
        if (
          abortController.signal.aborted ||
          isDisposed ||
          !publication.tryPublish(publication.revision)
        ) {
          return;
        }

        quickPick.items = [
          {
            label: "Unable to load file experts",
            description: toErrorMessage(error),
          },
        ];
        quickPick.busy = false;
      },
    );

  return completion;
}

function createFileExpertQuickPickItem(
  choice: FileExpertChoice,
  workspaceFolderPath: string,
): FileExpertQuickPickItem {
  return {
    label: choice.contributor.name,
    description: choice.contributor.email,
    detail: `${formatContributorSignal(choice.expertiseScore)} expertise · ${choice.touchedCommitCount.toLocaleString("en-US")} commits · ${choice.touchedFileCount.toLocaleString("en-US")} files · ${formatContributorActivityAge(choice.lastCommitAgeDays)}`,
    iconPath: new vscode.ThemeIcon("account"),
    choice,
    workspaceFolderPath,
  };
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
