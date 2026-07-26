import * as vscode from "vscode";
import { buildIndexHealthRows, type IndexHealthSeverity, SearchRuntime } from "../../search";

const SEVERITY_ICONS: Readonly<Record<IndexHealthSeverity, string>> = {
  error: "$(error)",
  info: "$(info)",
  success: "$(pass)",
  warning: "$(warning)",
};

export async function showIndexHealth(runtime: SearchRuntime): Promise<void> {
  const snapshot = runtime.getDiagnosticsSnapshot();
  const rows = buildIndexHealthRows(snapshot);
  const quickPick = vscode.window.createQuickPick();

  quickPick.title = "Better Go To File: Index Health";
  quickPick.placeholder = "Filter diagnostics";
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = true;
  quickPick.items = rows.map((row) => ({
    label: `${SEVERITY_ICONS[row.severity]} ${row.label}`,
    description: row.description,
    detail: row.detail,
  }));

  const acceptDisposable = quickPick.onDidAccept(() => quickPick.hide());
  const hideDisposable = quickPick.onDidHide(() => {
    acceptDisposable.dispose();
    hideDisposable.dispose();
    quickPick.dispose();
  });

  quickPick.show();
}
