import type { SearchRuntimeDiagnosticsSnapshot } from "./search-runtime";

export type IndexHealthSeverity = "error" | "info" | "success" | "warning";

interface IndexHealthRow {
  readonly description?: string;
  readonly detail?: string;
  readonly label: string;
  readonly severity: IndexHealthSeverity;
}

export function buildIndexHealthRows(
  snapshot: SearchRuntimeDiagnosticsSnapshot,
): readonly IndexHealthRow[] {
  const { index, pickerReadiness, contributorRelationships } = snapshot.status;
  const indexState = index.lastRefreshError
    ? "Degraded"
    : index.isIndexing
      ? "Refreshing"
      : pickerReadiness.isWorkspaceIndexReady
        ? "Ready"
        : "Initializing";
  const rows: IndexHealthRow[] = [
    {
      label: `Workspace index: ${indexState}`,
      description: `${index.indexedFileCount.toLocaleString("en-US")} files from ${index.currentSource}`,
      detail: index.isAtFileLimit
        ? `The configured ${index.maxFileCount.toLocaleString("en-US")} file limit was reached.`
        : `${index.workspaceFolderCount.toLocaleString("en-US")} workspace ${
            index.workspaceFolderCount === 1 ? "folder" : "folders"
          }.`,
      severity: index.lastRefreshError
        ? "error"
        : index.isAtFileLimit
          ? "warning"
          : pickerReadiness.isWorkspaceIndexReady
            ? "success"
            : "info",
    },
    {
      label: "Picker dependencies",
      description: formatReadiness(pickerReadiness),
      detail:
        "Workspace index, frecency, and Git tracking gate the primary picker. Contributor history remains optional.",
      severity: pickerReadiness.isReady ? "success" : "info",
    },
    {
      label: "Last index refresh",
      description: index.lastRefreshCompletedAt
        ? `${formatAge(index.lastRefreshCompletedAt, snapshot.capturedAt)} · ${formatDuration(
            index.lastRefreshDurationMs,
          )}`
        : "No completed live refresh",
      detail: index.lastRefreshKind ? `${index.lastRefreshKind} refresh` : undefined,
      severity: index.lastRefreshError ? "error" : "info",
    },
    {
      label: "Index cache",
      description: index.restoredSnapshotAt
        ? `restored ${formatAge(index.restoredSnapshotAt, snapshot.capturedAt)}`
        : "no restored snapshot",
      detail: index.lastPersistedSnapshotAt
        ? `Last persisted ${formatAge(index.lastPersistedSnapshotAt, snapshot.capturedAt)}${
            index.isPersistingSnapshot ? " · newer snapshot is being written" : ""
          }.`
        : index.isPersistingSnapshot
          ? "The first snapshot is being written."
          : "No persisted snapshot has completed in this extension session.",
      severity: index.restoredSnapshotAt || index.lastPersistedSnapshotAt ? "success" : "info",
    },
    {
      label: "Git classifications",
      description: `${snapshot.gitTracking.tracked.toLocaleString(
        "en-US",
      )} tracked · ${snapshot.gitTracking.untracked.toLocaleString(
        "en-US",
      )} untracked · ${snapshot.gitTracking.ignored.toLocaleString("en-US")} ignored`,
      detail: snapshot.gitTracking.unknown
        ? `${snapshot.gitTracking.unknown.toLocaleString("en-US")} files are still unknown.`
        : "Every indexed file has a validated Git classification.",
      severity: !pickerReadiness.isGitTrackingReady
        ? "info"
        : snapshot.gitTracking.unknown
          ? "warning"
          : "success",
    },
    {
      label: "Contributor intelligence",
      description: `${contributorRelationships.loadedWorkspaceFolderCount.toLocaleString(
        "en-US",
      )} loaded`,
      detail: contributorRelationships.primarySnapshot
        ? `${formatContributorStatus(
            contributorRelationships.primarySnapshot.status,
          )} · ${contributorRelationships.primarySnapshot.contributorCount.toLocaleString(
            "en-US",
          )} canonical contributors · ${
            contributorRelationships.primarySnapshot.relationships.length
          } relationships`
        : "Contributor history is optional and loads after file search becomes usable.",
      severity:
        contributorRelationships.primarySnapshot?.status === "ready"
          ? "success"
          : contributorRelationships.primarySnapshot?.status === "no-current-contributor"
            ? "warning"
            : "info",
    },
    {
      label: "Learned ranking preferences",
      description: `${snapshot.querySelectionRecordCount.toLocaleString(
        "en-US",
      )} query-file associations`,
      detail: `Scoring preset: ${snapshot.status.scoringPreset}${
        snapshot.status.usingCustomScoring ? " with custom overrides" : ""
      }.`,
      severity: "info",
    },
    {
      label: "Index metadata estimate",
      description: formatBytes(snapshot.estimatedIndexMetadataBytes),
      detail:
        "Estimated string storage for indexed entry metadata; runtime object overhead is excluded.",
      severity: "info",
    },
    {
      label: "Index scope",
      description: snapshot.fileGlob,
      detail: `Excluded directories: ${snapshot.excludedDirectories.join(", ") || "none"}`,
      severity: "info",
    },
  ];

  if (index.lastRefreshError) {
    rows.unshift({
      label: "Last refresh error",
      description: index.lastRefreshError,
      detail: "The last known-good index remains available while Better Go To File retries.",
      severity: "error",
    });
  }

  return rows;
}

function formatContributorStatus(
  status: "ready" | "not-git" | "no-history" | "no-current-contributor",
): string {
  switch (status) {
    case "ready":
      return "ready";
    case "not-git":
      return "not a Git workspace";
    case "no-history":
      return "no contributor history";
    case "no-current-contributor":
      return "current contributor unresolved";
  }
}

export function formatBytes(byteCount: number): string {
  const safeByteCount = Math.max(0, Number.isFinite(byteCount) ? byteCount : 0);

  if (safeByteCount < 1024) {
    return `${Math.round(safeByteCount)} B`;
  }

  const units = ["KB", "MB", "GB"] as const;
  let value = safeByteCount / 1024;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

function formatReadiness(
  readiness: SearchRuntimeDiagnosticsSnapshot["status"]["pickerReadiness"],
): string {
  return [
    ["index", readiness.isWorkspaceIndexReady],
    ["frecency", readiness.isFrecencyReady],
    ["Git", readiness.isGitTrackingReady],
    ["contributors", readiness.isContributorRelationshipsReady],
  ]
    .map(([label, ready]) => `${ready ? "✓" : "…"} ${label}`)
    .join(" · ");
}

function formatAge(timestamp: number, now: number): string {
  const elapsedMs = Math.max(0, now - timestamp);

  if (elapsedMs < 60_000) {
    return "just now";
  }

  if (elapsedMs < 3_600_000) {
    return `${Math.floor(elapsedMs / 60_000)}m ago`;
  }

  if (elapsedMs < 86_400_000) {
    return `${Math.floor(elapsedMs / 3_600_000)}h ago`;
  }

  return `${Math.floor(elapsedMs / 86_400_000)}d ago`;
}

function formatDuration(durationMs: number | undefined): string {
  if (durationMs === undefined) {
    return "duration unavailable";
  }

  return durationMs < 1000 ? `${Math.round(durationMs)} ms` : `${(durationMs / 1000).toFixed(2)} s`;
}
