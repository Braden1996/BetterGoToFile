import { describe, expect, test } from "bun:test";
import {
  canPublishFilePickerResultSet,
  FilePickerResultPublication,
  formatFilePickerTitle,
  getPendingFilePickerItem,
  shouldLockFilePickerEntries,
  shouldRetryUnpublishedFilePickerRevision,
  shouldSynchronizeFilePickerAccept,
} from "../src/app/commands/file-picker-presentation";

describe("file picker presentation", () => {
  test("shows a searching title while picker work is in progress", () => {
    expect(formatFilePickerTitle(true)).toBe("Better Go To File - Searching...");
    expect(formatFilePickerTitle(false)).toBe("Better Go To File");
  });

  test("publishes at most one result set for each input revision", () => {
    const publication = new FilePickerResultPublication();

    expect(publication.tryPublish(0)).toBe(true);
    expect(publication.tryPublish(0)).toBe(false);

    const nextRevision = publication.beginInputRevision();

    expect(nextRevision).toBe(1);
    expect(publication.tryPublish(0)).toBe(false);
    expect(publication.tryPublish(nextRevision)).toBe(true);
    expect(publication.tryPublish(nextRevision)).toBe(false);
  });

  test("lets an unpublished initial revision wait for usable entries", () => {
    const publication = new FilePickerResultPublication();

    expect(publication.canPublish(0)).toBe(true);
    expect(publication.published).toBeUndefined();
    expect(publication.isInitialRevisionPending).toBe(true);
    expect(publication.canPublish(0)).toBe(true);
    expect(publication.tryPublish(0)).toBe(true);
    expect(publication.isInitialRevisionPending).toBe(false);
  });

  test("treats repeated textual input as distinct revisions", () => {
    const publication = new FilePickerResultPublication();
    const firstRevision = publication.beginInputRevision();

    expect(publication.tryPublish(firstRevision)).toBe(true);

    const secondRevision = publication.beginInputRevision();

    expect(secondRevision).toBe(firstRevision + 1);
    expect(publication.canPublish(secondRevision)).toBe(true);
    expect(publication.isInitialRevisionPending).toBe(false);
  });

  test("synchronizes acceptance only for an unpublished or queued input revision", () => {
    expect(shouldSynchronizeFilePickerAccept(2, 2, false)).toBe(false);
    expect(shouldSynchronizeFilePickerAccept(1, 2, false)).toBe(true);
    expect(shouldSynchronizeFilePickerAccept(2, 2, true)).toBe(true);
  });

  test("retries only an unpublished revision that never had publishable entries", () => {
    expect(shouldRetryUnpublishedFilePickerRevision(undefined, 0, undefined, undefined)).toBe(true);
    expect(shouldRetryUnpublishedFilePickerRevision(undefined, 2, 2, false)).toBe(true);
    expect(shouldRetryUnpublishedFilePickerRevision(undefined, 2, 2, true)).toBe(false);
    expect(shouldRetryUnpublishedFilePickerRevision(2, 2, 2, false)).toBe(false);
    expect(shouldRetryUnpublishedFilePickerRevision(1, 2, 1, false)).toBe(false);
  });

  test("publishes cached entries without waiting for optional ranking inputs", () => {
    expect(
      canPublishFilePickerResultSet({
        hasEntries: true,
        isWorkspaceIndexReady: false,
        isIndexing: true,
        isRestoringSnapshot: true,
      }),
    ).toBe(true);
  });

  test("waits without a loading result until an empty index is settled", () => {
    expect(
      canPublishFilePickerResultSet({
        hasEntries: false,
        isWorkspaceIndexReady: false,
        isIndexing: true,
        isRestoringSnapshot: false,
      }),
    ).toBe(false);
    expect(
      canPublishFilePickerResultSet({
        hasEntries: false,
        isWorkspaceIndexReady: true,
        isIndexing: false,
        isRestoringSnapshot: false,
      }),
    ).toBe(true);
  });

  test("shows a loading row while the index is still warming up", () => {
    expect(
      getPendingFilePickerItem({
        currentSource: "empty",
        hasEntries: false,
        isIndexing: true,
        isRestoringSnapshot: false,
        pickerReadiness: createPickerReadiness({ isReady: true }),
        query: "",
      }),
    ).toEqual({
      label: "Loading workspace files...",
      description: "Results will appear as the workspace index becomes ready.",
      alwaysShow: true,
    });
  });

  test("describes cached results while a live refresh is still running", () => {
    expect(
      getPendingFilePickerItem({
        currentSource: "cache",
        hasEntries: false,
        isIndexing: true,
        isRestoringSnapshot: false,
        pickerReadiness: createPickerReadiness({ isReady: true }),
        query: "src/search",
      }),
    ).toEqual({
      label: "Searching workspace files...",
      description: "Showing cached results as the live index refreshes.",
      alwaysShow: true,
    });
  });

  test("does not show a loading row once entries are available or indexing is idle", () => {
    expect(
      getPendingFilePickerItem({
        currentSource: "live",
        hasEntries: true,
        isIndexing: true,
        isRestoringSnapshot: false,
        pickerReadiness: createPickerReadiness({ isReady: true }),
        query: "src",
      }),
    ).toBeUndefined();

    expect(
      getPendingFilePickerItem({
        currentSource: "live",
        hasEntries: false,
        isIndexing: false,
        isRestoringSnapshot: false,
        pickerReadiness: createPickerReadiness({ isReady: true }),
        query: "src",
      }),
    ).toBeUndefined();
  });

  test("shows cached entries while optional contributor history is still loading", () => {
    expect(
      getPendingFilePickerItem({
        currentSource: "cache",
        hasEntries: true,
        isIndexing: true,
        isRestoringSnapshot: false,
        pickerReadiness: createPickerReadiness({
          isReady: true,
          isContributorRelationshipsReady: false,
        }),
        query: "button",
      }),
    ).toBeUndefined();
  });

  test("waits for the lightweight ranking inputs but not contributor history", () => {
    expect(
      getPendingFilePickerItem({
        currentSource: "empty",
        hasEntries: false,
        isIndexing: true,
        isRestoringSnapshot: false,
        pickerReadiness: createPickerReadiness({
          isReady: false,
          isWorkspaceIndexReady: false,
          isFrecencyReady: false,
          isGitTrackingReady: false,
          isContributorRelationshipsReady: false,
        }),
        query: "",
      }),
    ).toEqual({
      label: "Loading workspace files...",
      description: "Waiting for workspace index, recent visits, and Git status.",
      alwaysShow: true,
    });
  });

  test("shows cached entries before optional ranking inputs are ready", () => {
    expect(
      getPendingFilePickerItem({
        currentSource: "cache",
        hasEntries: true,
        isIndexing: false,
        isRestoringSnapshot: false,
        pickerReadiness: createPickerReadiness({
          isReady: false,
          isGitTrackingReady: false,
        }),
        query: "button",
      }),
    ).toBeUndefined();
  });

  test("keeps cached entries unlocked while the live refresh is still running", () => {
    expect(
      shouldLockFilePickerEntries({
        currentSource: "cache",
        hasEntries: true,
        isIndexing: true,
        isRestoringSnapshot: false,
      }),
    ).toBe(false);
  });

  test("locks entries once live results are available", () => {
    expect(
      shouldLockFilePickerEntries({
        currentSource: "live",
        hasEntries: true,
        isIndexing: false,
        isRestoringSnapshot: false,
      }),
    ).toBe(true);
  });
});

function createPickerReadiness(
  overrides: Partial<{
    isReady: boolean;
    isWorkspaceIndexReady: boolean;
    isFrecencyReady: boolean;
    isGitTrackingReady: boolean;
    isContributorRelationshipsReady: boolean;
  }> = {},
): {
  isReady: boolean;
  isWorkspaceIndexReady: boolean;
  isFrecencyReady: boolean;
  isGitTrackingReady: boolean;
  isContributorRelationshipsReady: boolean;
} {
  return {
    isReady: true,
    isWorkspaceIndexReady: true,
    isFrecencyReady: true,
    isGitTrackingReady: true,
    isContributorRelationshipsReady: true,
    ...overrides,
  };
}
