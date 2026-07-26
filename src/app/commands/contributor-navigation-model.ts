import type * as vscode from "vscode";
import type { FileEntry } from "../../workspace";
import type {
  ContributorIdentity,
  ContributorSummary,
} from "../../workspace/contributor-relationship-model";
import type { WorkspaceContributorRelationshipSnapshot } from "../../workspace/contributor-relationship-index";

export interface ContributorNavigationOptions {
  readonly signal?: AbortSignal;
}

export interface FileExpertEvidence {
  /**
   * Canonical identity from the contributor relationship graph. Aliases must
   * already resolve to this key before the command receives the evidence.
   */
  readonly contributor: ContributorIdentity;
  /** Normalized confidence for this contributor and file, in the range 0..1. */
  readonly expertiseScore: number;
  readonly recentWeight: number;
  readonly durableWeight: number;
  readonly touchedFileCount: number;
  readonly touchedCommitCount: number;
  readonly recentCommitCount: number;
  readonly lastCommitAgeDays: number;
  readonly broadness: number;
}

export interface FileExpertsInspection {
  readonly workspaceFolderName: string;
  readonly workspaceFolderPath: string;
  readonly relativePath: string;
  readonly experts: readonly FileExpertEvidence[];
}

export interface ContributorFileEvidence {
  readonly entry: FileEntry;
  /** Normalized relevance for this contributor and file, in the range 0..1. */
  readonly relevanceScore: number;
  readonly recentWeight: number;
  readonly durableWeight: number;
}

export interface ContributorFilesInspection {
  readonly workspaceFolderName: string;
  readonly workspaceFolderPath: string;
  readonly contributor: ContributorIdentity;
  readonly files: readonly ContributorFileEvidence[];
}

/**
 * Narrow, structural interface used by the two contributor navigation
 * commands. SearchRuntime implements it without either command owning or
 * warming contributor history during activation.
 */
export interface ContributorNavigationDataSource {
  inspectContributorRelationships(
    options?: ContributorNavigationOptions,
  ): Promise<readonly WorkspaceContributorRelationshipSnapshot[]>;
  inspectFileExperts(
    uri: vscode.Uri,
    options?: ContributorNavigationOptions,
  ): Promise<FileExpertsInspection | undefined>;
  inspectContributorFiles(
    workspaceFolderPath: string,
    contributorKey: string,
    options?: ContributorNavigationOptions,
  ): Promise<ContributorFilesInspection | undefined>;
  recordExplicitOpen(identityPath: string, query?: string): void;
}

export interface ContributorChoice {
  readonly selectionKey: string;
  readonly workspaceFolderName: string;
  readonly workspaceFolderPath: string;
  readonly contributor: ContributorIdentity;
  readonly summary: ContributorSummary;
  readonly isCurrentContributor: boolean;
}

export type FileExpertChoice = FileExpertEvidence;

export type ContributorFileChoice = ContributorFileEvidence;

interface ContributorChoiceOptions {
  readonly activeWorkspaceFolderPath?: string;
}

export function buildContributorChoices(
  snapshots: readonly WorkspaceContributorRelationshipSnapshot[],
  options: ContributorChoiceOptions = {},
): readonly ContributorChoice[] {
  const choicesBySelectionKey = new Map<string, ContributorChoice>();

  for (const snapshot of snapshots) {
    for (const summary of snapshot.contributors) {
      const selectionKey = createContributorSelectionKey(
        snapshot.workspaceFolderPath,
        summary.contributor.key,
      );
      const candidate: ContributorChoice = {
        selectionKey,
        workspaceFolderName: snapshot.workspaceFolderName,
        workspaceFolderPath: snapshot.workspaceFolderPath,
        contributor: summary.contributor,
        summary,
        isCurrentContributor: summary.contributor.key === snapshot.currentContributor?.key,
      };
      const existing = choicesBySelectionKey.get(selectionKey);

      if (!existing || compareContributorChoiceEvidence(candidate, existing) < 0) {
        choicesBySelectionKey.set(selectionKey, candidate);
      }
    }
  }

  return [...choicesBySelectionKey.values()].sort((left, right) =>
    compareContributorChoices(left, right, options.activeWorkspaceFolderPath),
  );
}

export function buildFileExpertChoices(
  experts: readonly FileExpertEvidence[],
): readonly FileExpertChoice[] {
  const expertsByContributorKey = new Map<string, FileExpertChoice>();

  for (const expert of experts) {
    const normalizedExpert = normalizeFileExpertEvidence(expert);
    const existing = expertsByContributorKey.get(expert.contributor.key);

    if (!existing || compareFileExperts(normalizedExpert, existing) < 0) {
      expertsByContributorKey.set(expert.contributor.key, normalizedExpert);
    }
  }

  return [...expertsByContributorKey.values()].sort(compareFileExperts);
}

export function buildContributorFileChoices(
  files: readonly ContributorFileEvidence[],
): readonly ContributorFileChoice[] {
  const filesByIdentityPath = new Map<string, ContributorFileChoice>();

  for (const file of files) {
    const normalizedFile = normalizeContributorFileEvidence(file);
    const existing = filesByIdentityPath.get(file.entry.identityPath);

    if (!existing || compareContributorFiles(normalizedFile, existing) < 0) {
      filesByIdentityPath.set(file.entry.identityPath, normalizedFile);
    }
  }

  return [...filesByIdentityPath.values()].sort(compareContributorFiles);
}

function formatContributorIdentityForPicker(contributor: ContributorIdentity): string {
  if (contributor.email && contributor.email !== contributor.name) {
    return `${contributor.name} <${contributor.email}>`;
  }

  return contributor.name;
}

export function formatContributorActivityAge(ageDays: number): string {
  if (!Number.isFinite(ageDays)) {
    return "unknown activity";
  }

  const wholeDays = Math.max(0, Math.floor(ageDays));

  if (wholeDays === 0) {
    return "active today";
  }

  return wholeDays === 1 ? "active 1 day ago" : `active ${wholeDays} days ago`;
}

export function formatContributorSignal(value: number): string {
  return `${(clampUnitInterval(value) * 100).toFixed(1)}%`;
}

function createContributorSelectionKey(
  workspaceFolderPath: string,
  contributorKey: string,
): string {
  return `${workspaceFolderPath}\u0000${contributorKey}`;
}

function normalizeFileExpertEvidence(expert: FileExpertEvidence): FileExpertChoice {
  return {
    ...expert,
    expertiseScore: clampUnitInterval(expert.expertiseScore),
    recentWeight: normalizeNonNegative(expert.recentWeight),
    durableWeight: normalizeNonNegative(expert.durableWeight),
    touchedFileCount: normalizeCount(expert.touchedFileCount),
    touchedCommitCount: normalizeCount(expert.touchedCommitCount),
    recentCommitCount: normalizeCount(expert.recentCommitCount),
    lastCommitAgeDays: normalizeAge(expert.lastCommitAgeDays),
    broadness: clampUnitInterval(expert.broadness),
  };
}

function normalizeContributorFileEvidence(file: ContributorFileEvidence): ContributorFileChoice {
  return {
    ...file,
    relevanceScore: clampUnitInterval(file.relevanceScore),
    recentWeight: normalizeNonNegative(file.recentWeight),
    durableWeight: normalizeNonNegative(file.durableWeight),
  };
}

function compareContributorChoices(
  left: ContributorChoice,
  right: ContributorChoice,
  activeWorkspaceFolderPath?: string,
): number {
  const leftIsActiveWorkspace = left.workspaceFolderPath === activeWorkspaceFolderPath;
  const rightIsActiveWorkspace = right.workspaceFolderPath === activeWorkspaceFolderPath;

  if (leftIsActiveWorkspace !== rightIsActiveWorkspace) {
    return leftIsActiveWorkspace ? -1 : 1;
  }

  if (left.isCurrentContributor !== right.isCurrentContributor) {
    return left.isCurrentContributor ? -1 : 1;
  }

  return (
    compareContributorChoiceEvidence(left, right) ||
    left.workspaceFolderName.localeCompare(right.workspaceFolderName) ||
    left.workspaceFolderPath.localeCompare(right.workspaceFolderPath) ||
    left.contributor.key.localeCompare(right.contributor.key)
  );
}

function compareContributorChoiceEvidence(
  left: ContributorChoice,
  right: ContributorChoice,
): number {
  return (
    right.summary.recentCommitCount - left.summary.recentCommitCount ||
    left.summary.lastCommitAgeDays - right.summary.lastCommitAgeDays ||
    right.summary.touchedCommitCount - left.summary.touchedCommitCount ||
    right.summary.touchedFileCount - left.summary.touchedFileCount ||
    formatContributorIdentityForPicker(left.contributor).localeCompare(
      formatContributorIdentityForPicker(right.contributor),
    )
  );
}

function compareFileExperts(left: FileExpertChoice, right: FileExpertChoice): number {
  return (
    right.expertiseScore - left.expertiseScore ||
    right.recentWeight - left.recentWeight ||
    right.durableWeight - left.durableWeight ||
    right.recentCommitCount - left.recentCommitCount ||
    left.lastCommitAgeDays - right.lastCommitAgeDays ||
    formatContributorIdentityForPicker(left.contributor).localeCompare(
      formatContributorIdentityForPicker(right.contributor),
    ) ||
    left.contributor.key.localeCompare(right.contributor.key)
  );
}

function compareContributorFiles(
  left: ContributorFileChoice,
  right: ContributorFileChoice,
): number {
  return (
    right.relevanceScore - left.relevanceScore ||
    right.recentWeight - left.recentWeight ||
    right.durableWeight - left.durableWeight ||
    left.entry.basename.localeCompare(right.entry.basename) ||
    left.entry.relativePath.localeCompare(right.entry.relativePath) ||
    left.entry.identityPath.localeCompare(right.entry.identityPath)
  );
}

function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.min(1, Math.max(0, value));
}

function normalizeNonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function normalizeCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function normalizeAge(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : Number.POSITIVE_INFINITY;
}
