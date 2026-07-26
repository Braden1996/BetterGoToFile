import * as path from "node:path";
import type { FileEntry } from "../workspace";

export interface RecentFileVisit {
  readonly accessCount: number;
  readonly currentGitWeight?: number;
  readonly currentScore: number;
  readonly entry: FileEntry;
  readonly lastAccessed: number;
}

export interface RecentWorkContext {
  readonly fileVisits: readonly RecentFileVisit[];
  readonly key: string;
  readonly label: string;
  readonly lastAccessed: number;
  readonly score: number;
  readonly startedAt: number;
  readonly workspaceFolderName?: string;
}

interface RecentWorkContextOptions {
  readonly maxContexts?: number;
  readonly maxFilesPerContext?: number;
  readonly sessionGapMs?: number;
}

const DEFAULT_MAX_CONTEXTS = 12;
const DEFAULT_MAX_FILES_PER_CONTEXT = 50;
const DEFAULT_SESSION_GAP_MS = 4 * 60 * 60 * 1000;
const SCORE_FILE_LIMIT = 8;
const GENERIC_SOURCE_DIRECTORIES = new Set([
  "app",
  "apps",
  "lib",
  "libs",
  "packages",
  "src",
  "source",
  "test",
  "tests",
]);

export function buildRecentWorkContexts(
  visits: readonly RecentFileVisit[],
  options: RecentWorkContextOptions = {},
): readonly RecentWorkContext[] {
  const maxContexts = toPositiveInteger(options.maxContexts, DEFAULT_MAX_CONTEXTS);
  const maxFilesPerContext = toPositiveInteger(
    options.maxFilesPerContext,
    DEFAULT_MAX_FILES_PER_CONTEXT,
  );
  const sessionGapMs = toNonNegativeNumber(options.sessionGapMs, DEFAULT_SESSION_GAP_MS);
  const groupedVisits = new Map<
    string,
    {
      readonly label: string;
      readonly visits: RecentFileVisit[];
      readonly workspaceFolderName?: string;
    }
  >();

  for (const visit of visits) {
    if (
      !Number.isFinite(visit.lastAccessed) ||
      !Number.isFinite(visit.currentScore) ||
      visit.currentScore <= 0
    ) {
      continue;
    }

    const descriptor = describeContext(visit.entry);
    const group = groupedVisits.get(descriptor.key) ?? {
      label: descriptor.label,
      visits: [],
      workspaceFolderName: visit.entry.workspaceFolderName,
    };

    group.visits.push(visit);
    groupedVisits.set(descriptor.key, group);
  }

  return [...groupedVisits]
    .flatMap(([key, group]) =>
      splitIntoSessions(group.visits, sessionGapMs).map((sessionVisits) => {
        const sortedVisits = sessionVisits.slice(0, maxFilesPerContext);
        const score =
          sortedVisits
            .slice(0, SCORE_FILE_LIMIT)
            .reduce((sum, visit) => sum + visit.currentScore, 0) +
          Math.log2(1 + sortedVisits.length);
        const lastAccessed = sortedVisits[0]?.lastAccessed ?? 0;

        return {
          fileVisits: sortedVisits,
          key: `${key}\u001fsession:${lastAccessed}`,
          label: group.label,
          lastAccessed,
          score,
          startedAt: sortedVisits.at(-1)?.lastAccessed ?? lastAccessed,
          workspaceFolderName: group.workspaceFolderName,
        };
      }),
    )
    .sort(
      (left, right) =>
        right.lastAccessed - left.lastAccessed ||
        right.score - left.score ||
        left.label.localeCompare(right.label) ||
        left.key.localeCompare(right.key),
    )
    .slice(0, maxContexts);
}

function describeContext(entry: FileEntry): { readonly key: string; readonly label: string } {
  const workspaceKey = entry.workspaceFolderPath ?? "";

  if (entry.packageRootIdentity && entry.packageRoot) {
    const packageLabel = path.posix.basename(entry.packageRoot) || entry.packageRoot;
    const packageRelativePath = entry.relativePath.startsWith(`${entry.packageRoot}/`)
      ? entry.relativePath.slice(entry.packageRoot.length + 1)
      : entry.relativePath;
    const featurePath = inferFeaturePath(packageRelativePath);

    return {
      key: `${workspaceKey}\u001fpackage:${entry.packageRootIdentity}${
        featurePath ? `\u001ffeature:${featurePath}` : ""
      }`,
      label: featurePath ? `${packageLabel} / ${featurePath}` : packageLabel,
    };
  }

  const featurePath = inferFeaturePath(entry.relativePath);

  if (featurePath) {
    return {
      key: `${workspaceKey}\u001ffeature:${featurePath}`,
      label: featurePath,
    };
  }

  const firstSegment = entry.relativePath.split("/").find(Boolean);

  if (firstSegment && firstSegment !== entry.basename) {
    return {
      key: `${workspaceKey}\u001fdirectory:${firstSegment}`,
      label: firstSegment,
    };
  }

  return {
    key: `${workspaceKey}\u001froot`,
    label: entry.workspaceFolderName ?? "Workspace root",
  };
}

function inferFeaturePath(relativePath: string): string | undefined {
  const directorySegments = relativePath.split("/").filter(Boolean).slice(0, -1);

  while (
    directorySegments.length > 0 &&
    GENERIC_SOURCE_DIRECTORIES.has(directorySegments[0]?.toLowerCase() ?? "")
  ) {
    directorySegments.shift();
  }

  return directorySegments.slice(0, 2).join("/") || undefined;
}

function splitIntoSessions(
  visits: readonly RecentFileVisit[],
  sessionGapMs: number,
): readonly (readonly RecentFileVisit[])[] {
  const sortedVisits = [...visits].sort(compareRecentFileVisits);
  const sessions: RecentFileVisit[][] = [];

  for (const visit of sortedVisits) {
    const currentSession = sessions.at(-1);
    const previousVisit = currentSession?.at(-1);

    if (
      !currentSession ||
      !previousVisit ||
      previousVisit.lastAccessed - visit.lastAccessed > sessionGapMs
    ) {
      sessions.push([visit]);
    } else {
      currentSession.push(visit);
    }
  }

  return sessions;
}

function compareRecentFileVisits(left: RecentFileVisit, right: RecentFileVisit): number {
  return (
    right.lastAccessed - left.lastAccessed ||
    right.currentScore - left.currentScore ||
    left.entry.relativePath.localeCompare(right.entry.relativePath) ||
    left.entry.identityPath.localeCompare(right.entry.identityPath)
  );
}

function toPositiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function toNonNegativeNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}
