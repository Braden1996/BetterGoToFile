import { describe, expect, test } from "bun:test";
import { buildIndexHealthRows, formatBytes } from "../src/search/index-health";
import type { SearchRuntimeDiagnosticsSnapshot } from "../src/search/search-runtime";

describe("index health", () => {
  test("surfaces a healthy validated snapshot", () => {
    const rows = buildIndexHealthRows(snapshot());

    expect(rows[0]?.label).toBe("Workspace index: Ready");
    expect(rows[0]?.severity).toBe("success");
    expect(rows.find(({ label }) => label === "Git classifications")?.severity).toBe("success");
    expect(rows.some(({ label }) => label === "Last refresh error")).toBe(false);
  });

  test("puts a refresh failure first while keeping last-known-good diagnostics", () => {
    const rows = buildIndexHealthRows(
      snapshot({
        status: {
          ...snapshot().status,
          index: {
            ...snapshot().status.index,
            lastRefreshError: "git timed out",
          },
        },
      }),
    );

    expect(rows[0]?.label).toBe("Last refresh error");
    expect(rows[0]?.description).toBe("git timed out");
    expect(rows[0]?.severity).toBe("error");
  });

  test("reports partial initialization without treating unknown Git state as degraded", () => {
    const base = snapshot();
    const rows = buildIndexHealthRows(
      snapshot({
        gitTracking: {
          ignored: 0,
          tracked: 0,
          unknown: 102,
          untracked: 0,
        },
        status: {
          ...base.status,
          pickerReadiness: {
            ...base.status.pickerReadiness,
            isGitTrackingReady: false,
            isReady: false,
          },
        },
      }),
    );

    expect(rows[0]?.label).toBe("Workspace index: Ready");
    expect(rows.find(({ label }) => label === "Git classifications")?.severity).toBe("info");
  });

  test("shows restored and persisted cache freshness", () => {
    const base = snapshot();
    const rows = buildIndexHealthRows(
      snapshot({
        status: {
          ...base.status,
          index: {
            ...base.status.index,
            lastPersistedSnapshotAt: 1_800,
            restoredSnapshotAt: 1_700,
          },
        },
      }),
    );
    const cacheRow = rows.find(({ label }) => label === "Index cache");

    expect(cacheRow?.description).toContain("restored");
    expect(cacheRow?.detail).toContain("Last persisted");
    expect(cacheRow?.severity).toBe("success");
  });

  test("formats bounded storage estimates", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.00 KB");
    expect(formatBytes(12 * 1024 * 1024)).toBe("12.0 MB");
  });
});

function snapshot(
  overrides: Partial<SearchRuntimeDiagnosticsSnapshot> = {},
): SearchRuntimeDiagnosticsSnapshot {
  return {
    capturedAt: 2_000,
    estimatedIndexMetadataBytes: 2048,
    excludedDirectories: [".git", "node_modules"],
    fileGlob: "**/*",
    gitTracking: {
      ignored: 0,
      tracked: 100,
      unknown: 0,
      untracked: 2,
    },
    querySelectionRecordCount: 4,
    status: {
      index: {
        currentSource: "live",
        indexedFileCount: 102,
        isAtFileLimit: false,
        isIndexing: false,
        isPersistingSnapshot: false,
        isRestoringSnapshot: false,
        lastRefreshCompletedAt: 1_900,
        lastRefreshDurationMs: 12,
        lastRefreshKind: "full",
        maxFileCount: 0,
        workspaceFolderCount: 1,
      },
      openPathCount: 1,
      scoringPreset: "balanced",
      usingCustomScoring: false,
      gitignoredVisibility: "auto",
      pickerReadiness: {
        isReady: true,
        isWorkspaceIndexReady: true,
        isFrecencyReady: true,
        isGitTrackingReady: true,
        isContributorRelationshipsReady: true,
      },
      contributorRelationships: {
        loadedWorkspaceFolderCount: 0,
      },
    },
    ...overrides,
  };
}
