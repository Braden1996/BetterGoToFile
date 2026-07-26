import { execFile, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import * as path from "node:path";
import { parseGitStatusSnapshot, type GitStatusSnapshot } from "./git-status-snapshot";
import { normalizePath } from "./path-normalization";

const GIT_MAX_BUFFER_BYTES = 128 * 1024 * 1024;
const GIT_STDERR_CAPTURE_CHARACTERS = 64 * 1024;
const GIT_FORCE_KILL_DELAY_MS = 250;
const GIT_DEFAULT_TIMEOUT_MS = 15_000;
const GIT_OPERATION_TIMEOUTS_MS = new Map<string, number>([
  ["config", 5_000],
  ["diff", 20_000],
  ["log", 30_000],
  ["ls-files", 20_000],
  ["merge-base", 10_000],
  ["rev-parse", 5_000],
  ["status", 20_000],
]);
const GITLINK_MODE = "160000";
const SYMBOLIC_LINK_MODE = "120000";

export interface GitOperationOptions {
  /** Cancels the subprocess, typically when its owning index is disposed. */
  readonly signal?: AbortSignal;
  /** Overrides the operation-specific deadline. Primarily useful for tests. */
  readonly timeoutMs?: number;
}

interface GitCochangeScore {
  readonly commitCount: number;
  readonly path: string;
  readonly score: number;
}

interface LoadWorkspaceFilePathsFromGitOptions extends GitOperationOptions {
  /** Include all ignored files, only directly matched ignored files, or none. */
  readonly includeIgnored?: boolean | "matching";
  /** Exact directory segment names to exclude in Git before stdout is buffered. */
  readonly excludedDirectories?: readonly string[];
  /** Stop Git path enumeration once this many distinct paths have been collected. */
  readonly maxPathCount?: number;
}

export async function resolveRepoRoot(
  cwd: string,
  options: GitOperationOptions = {},
): Promise<string> {
  return normalizeFsPath((await runGit(cwd, ["rev-parse", "--show-toplevel"], options)).trim());
}

/** Resolve a repository root while distinguishing a non-repository from an operational failure. */
export async function resolveRepoRootIfPresent(
  cwd: string,
  options: GitOperationOptions = {},
): Promise<string | undefined> {
  try {
    return await resolveRepoRoot(cwd, options);
  } catch (error) {
    if (isNotGitRepositoryError(error)) {
      return undefined;
    }

    throw error;
  }
}

export async function loadTrackedPaths(
  repoRootPath: string,
  options: GitOperationOptions = {},
): Promise<ReadonlySet<string>> {
  const stdout = await runGit(repoRootPath, ["ls-files", "-z", "--cached"], options);
  const trackedPaths = new Set<string>();

  for (const entry of stdout.split("\u0000")) {
    if (!entry) {
      continue;
    }

    trackedPaths.add(normalizePath(entry));
  }

  return trackedPaths;
}

export async function loadGitCochangeScores(
  repoRootPath: string,
  activeRepoRelativePath: string,
  options: GitOperationOptions & {
    readonly maxCommits?: number;
    readonly maxPathRecords?: number;
  } = {},
): Promise<readonly GitCochangeScore[]> {
  const normalizedActivePath = normalizePath(activeRepoRelativePath);

  if (!normalizedActivePath) {
    return [];
  }

  const maxCommits = normalizePositiveInteger(options.maxCommits, 200);
  const maxPathRecords = normalizePositiveInteger(options.maxPathRecords, 50_000);
  const collector = createGitCochangeCollector(normalizedActivePath, maxPathRecords);

  await visitNulSeparatedGitRecords(
    repoRootPath,
    [
      "log",
      "-z",
      "--format=%x1e",
      "--name-only",
      "--full-diff",
      "--diff-filter=ACMR",
      `--max-count=${maxCommits}`,
      "--",
      normalizedActivePath,
    ],
    collector.visit,
    options,
  );

  return collector.getScores();
}

export function collectGitCochangeScores(
  records: readonly string[],
  activeRepoRelativePath: string,
  maxPathRecords = 50_000,
): readonly GitCochangeScore[] {
  const collector = createGitCochangeCollector(
    normalizePath(activeRepoRelativePath),
    normalizePositiveInteger(maxPathRecords, 50_000),
  );

  for (const record of records) {
    if (!collector.visit(record)) {
      break;
    }
  }

  return collector.getScores();
}

export async function loadWorkspaceFilePathsFromGit(
  repoRootPath: string,
  repoRelativeFolderPath = "",
  options: LoadWorkspaceFilePathsFromGitOptions = {},
): Promise<readonly string[]> {
  const maxPathCount = normalizeMaxPathCount(options.maxPathCount);

  if (maxPathCount === 0) {
    return [];
  }

  const pathspecArgs = createGitPathspecArgs(
    repoRelativeFolderPath,
    options.excludedDirectories ?? [],
  );

  if (maxPathCount !== undefined) {
    return loadBoundedWorkspaceFilePathsFromGit(
      repoRootPath,
      repoRelativeFolderPath,
      pathspecArgs,
      options,
      maxPathCount,
    );
  }

  const ignoredPathsPromise =
    options.includeIgnored === false
      ? Promise.resolve([])
      : options.includeIgnored === "matching"
        ? loadMatchingIgnoredGitPaths(
            repoRootPath,
            pathspecArgs,
            repoRelativeFolderPath,
            options.excludedDirectories ?? [],
            undefined,
            options,
          )
        : loadNulSeparatedGitPaths(
            repoRootPath,
            ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--full-name"],
            pathspecArgs,
            undefined,
            options,
          );
  const [trackedPaths, untrackedPaths, ignoredPaths] = await Promise.all([
    loadTrackedGitPaths(repoRootPath, pathspecArgs, undefined, options),
    loadNulSeparatedGitPaths(
      repoRootPath,
      ["ls-files", "-z", "--others", "--exclude-standard", "--full-name"],
      pathspecArgs,
      undefined,
      options,
    ),
    ignoredPathsPromise,
  ]);
  const combinedPaths = new Set<string>();

  for (const relativePath of trackedPaths) {
    combinedPaths.add(relativePath);
  }

  for (const relativePath of untrackedPaths) {
    combinedPaths.add(relativePath);
  }

  for (const relativePath of ignoredPaths) {
    combinedPaths.add(relativePath);
  }

  return [...combinedPaths];
}

async function loadBoundedWorkspaceFilePathsFromGit(
  repoRootPath: string,
  repoRelativeFolderPath: string,
  pathspecArgs: readonly string[],
  options: LoadWorkspaceFilePathsFromGitOptions,
  maxPathCount: number,
): Promise<readonly string[]> {
  const combinedPaths = new Set<string>();
  const appendPaths = (paths: readonly string[]): void => {
    for (const relativePath of paths) {
      combinedPaths.add(relativePath);

      if (combinedPaths.size >= maxPathCount) {
        return;
      }
    }
  };
  const getRemainingPathCount = (): number => Math.max(0, maxPathCount - combinedPaths.size);

  appendPaths(
    await loadTrackedGitPaths(repoRootPath, pathspecArgs, getRemainingPathCount(), options),
  );

  if (combinedPaths.size >= maxPathCount) {
    return [...combinedPaths];
  }

  appendPaths(
    await loadNulSeparatedGitPaths(
      repoRootPath,
      ["ls-files", "-z", "--others", "--exclude-standard", "--full-name"],
      pathspecArgs,
      getRemainingPathCount(),
      options,
    ),
  );

  if (combinedPaths.size >= maxPathCount || options.includeIgnored === false) {
    return [...combinedPaths];
  }

  appendPaths(
    options.includeIgnored === "matching"
      ? await loadMatchingIgnoredGitPaths(
          repoRootPath,
          pathspecArgs,
          repoRelativeFolderPath,
          options.excludedDirectories ?? [],
          getRemainingPathCount(),
          options,
        )
      : await loadNulSeparatedGitPaths(
          repoRootPath,
          ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--full-name"],
          pathspecArgs,
          getRemainingPathCount(),
          options,
        ),
  );

  return [...combinedPaths];
}

export async function loadGitStatusSnapshot(
  repoRootPath: string,
  pathspecArgs: readonly string[] = [],
  options: GitOperationOptions = {},
): Promise<GitStatusSnapshot> {
  return parseGitStatusSnapshot(
    await runGit(
      repoRootPath,
      [
        "status",
        "--porcelain=v2",
        "-z",
        "--branch",
        "--find-renames",
        "--ignored=matching",
        "--untracked-files=all",
        ...pathspecArgs,
      ],
      options,
    ),
  );
}

export async function loadGitIndexStamp(
  repoRootPath: string,
  options: GitOperationOptions = {},
): Promise<string | undefined> {
  const args = ["rev-parse", "--git-path", "index"] as const;

  try {
    throwIfAborted(options.signal, args);
    const rawIndexPath = (await runGit(repoRootPath, args, options)).trim();
    const indexPath = path.isAbsolute(rawIndexPath)
      ? rawIndexPath
      : path.resolve(repoRootPath, rawIndexPath);
    const indexStats = await stat(indexPath);

    throwIfAborted(options.signal, args);
    return `${indexStats.size}:${Math.trunc(indexStats.mtimeMs)}`;
  } catch (error) {
    if (isGitOperationAbortError(error)) {
      throw error;
    }

    return undefined;
  }
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  options: GitOperationOptions = {},
): Promise<string> {
  const timeoutMs = resolveGitTimeoutMs(args, options.timeoutMs);

  throwIfAborted(options.signal, args);

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof execFile>;
    const cleanup = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }

      options.signal?.removeEventListener("abort", onAbort);
    };
    const terminate = (error: Error): void => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, GIT_FORCE_KILL_DELAY_MS);
      forceKillTimer.unref();
      reject(error);
    };
    const onAbort = (): void => {
      terminate(createGitAbortError(args));
    };

    child = execFile(
      "git",
      [...args],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER_BYTES,
      },
      (error, stdout, stderr) => {
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = undefined;
        }

        if (settled) {
          return;
        }

        settled = true;
        cleanup();

        if (error) {
          const gitError = error as Error & { stderr?: string };

          gitError.stderr = stderr;
          reject(gitError);
          return;
        }

        resolve(stdout);
      },
    );
    timeoutTimer = setTimeout(() => {
      terminate(createGitTimeoutError(args, timeoutMs));
    }, timeoutMs);
    timeoutTimer.unref();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    if (options.signal?.aborted) {
      onAbort();
    }
  });
}

type VisitGitRecord = (record: string) => boolean;

/**
 * Visits NUL-delimited Git records without accumulating the command's stdout.
 * Returning false terminates the subprocess once the caller has enough data.
 */
export async function visitNulSeparatedGitRecords(
  cwd: string,
  args: readonly string[],
  visit: VisitGitRecord,
  options: GitOperationOptions = {},
): Promise<void> {
  const timeoutMs = resolveGitTimeoutMs(args, options.timeoutMs);

  throwIfAborted(options.signal, args);

  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let pendingStdout = "";
    let stderr = "";
    let stoppedEarly = false;
    let visitorError: unknown;
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const cleanup = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }

      options.signal?.removeEventListener("abort", onAbort);
    };
    const settle = (error?: unknown): void => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();

      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };
    const stopChild = (error?: unknown): void => {
      if (settled) {
        return;
      }

      stoppedEarly = true;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, GIT_FORCE_KILL_DELAY_MS);
      forceKillTimer.unref();
      settle(error);
    };
    const onAbort = (): void => {
      stopChild(createGitAbortError(args));
    };
    const visitRecord = (record: string): boolean => {
      try {
        return visit(record);
      } catch (error) {
        visitorError = error;
        stopChild(error);
        return false;
      }
    };

    child.stdout.on("data", (chunk: string) => {
      if (stoppedEarly) {
        return;
      }

      pendingStdout += chunk;

      while (true) {
        const separatorIndex = pendingStdout.indexOf("\u0000");

        if (separatorIndex === -1) {
          return;
        }

        const record = pendingStdout.slice(0, separatorIndex);

        pendingStdout = pendingStdout.slice(separatorIndex + 1);

        if (!visitRecord(record)) {
          stopChild();
          return;
        }
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-GIT_STDERR_CAPTURE_CHARACTERS);
    });
    child.once("error", (error) => {
      settle(error);
    });
    child.once("close", (code, signal) => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }

      if (settled) {
        return;
      }

      if (visitorError !== undefined) {
        settle(visitorError);
        return;
      }

      if (stoppedEarly) {
        settle();
        return;
      }

      if (code === 0) {
        if (pendingStdout && !visitRecord(pendingStdout)) {
          settle();
          return;
        }

        settle();
        return;
      }

      settle(createGitProcessError(args, code, signal, stderr));
    });
    timeoutTimer = setTimeout(() => {
      stopChild(createGitTimeoutError(args, timeoutMs));
    }, timeoutMs);
    timeoutTimer.unref();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    if (options.signal?.aborted) {
      onAbort();
    }
  });
}

function createGitProcessError(
  args: readonly string[],
  code: number | null,
  signal: NodeJS.Signals | null,
  stderr: string,
): Error {
  const detail = stderr.trim();
  const error = new Error(
    `git ${args.join(" ")} failed${code === null ? "" : ` with exit code ${code}`}${
      signal ? ` (${signal})` : ""
    }${detail ? `: ${detail}` : ""}`,
  ) as Error & { stderr?: string };

  error.stderr = stderr;
  return error;
}

function createGitTimeoutError(args: readonly string[], timeoutMs: number): Error {
  const error = new Error(`git ${args.join(" ")} timed out after ${timeoutMs}ms`) as Error & {
    code?: string;
  };

  error.name = "GitTimeoutError";
  error.code = "GIT_TIMEOUT";
  return error;
}

function createGitAbortError(args: readonly string[]): Error {
  const error = new Error(`git ${args.join(" ")} was cancelled`) as Error & {
    code?: string;
  };

  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

export function isGitOperationAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" ||
      ("code" in error && (error as Error & { code?: string }).code === "ABORT_ERR"))
  );
}

export function getGitOperationTimeoutMs(args: readonly string[]): number {
  const operation = findGitOperation(args);

  return operation === undefined
    ? GIT_DEFAULT_TIMEOUT_MS
    : (GIT_OPERATION_TIMEOUTS_MS.get(operation) ?? GIT_DEFAULT_TIMEOUT_MS);
}

function resolveGitTimeoutMs(args: readonly string[], timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return getGitOperationTimeoutMs(args);
  }

  return Math.max(1, Math.floor(timeoutMs));
}

function findGitOperation(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];

    if (
      argument === "-c" ||
      argument === "-C" ||
      argument === "--git-dir" ||
      argument === "--work-tree"
    ) {
      index += 1;
      continue;
    }

    if (argument.startsWith("--git-dir=") || argument.startsWith("--work-tree=")) {
      continue;
    }

    if (!argument.startsWith("-")) {
      return argument;
    }
  }

  return undefined;
}

function throwIfAborted(signal: AbortSignal | undefined, args: readonly string[]): void {
  if (signal?.aborted) {
    throw createGitAbortError(args);
  }
}

export function normalizeFsPath(value: string): string {
  return normalizePath(path.resolve(value));
}

async function loadNulSeparatedGitPaths(
  cwd: string,
  args: readonly string[],
  pathspecArgs: readonly string[] = [],
  maxPathCount?: number,
  options: GitOperationOptions = {},
): Promise<readonly string[]> {
  if (maxPathCount === 0) {
    return [];
  }

  const paths: string[] = [];
  const seenPaths = new Set<string>();

  await visitNulSeparatedGitRecords(
    cwd,
    [...args, ...pathspecArgs],
    (entry) => {
      if (!entry) {
        return true;
      }

      const normalizedPath = normalizePath(entry);

      if (!normalizedPath || seenPaths.has(normalizedPath)) {
        return true;
      }

      seenPaths.add(normalizedPath);
      paths.push(normalizedPath);

      return maxPathCount === undefined || paths.length < maxPathCount;
    },
    options,
  );

  return paths;
}

async function loadTrackedGitPaths(
  cwd: string,
  pathspecArgs: readonly string[] = [],
  maxPathCount?: number,
  options: GitOperationOptions = {},
): Promise<readonly string[]> {
  if (maxPathCount === 0) {
    return [];
  }

  const paths: string[] = [];
  const seenPaths = new Set<string>();
  let pendingPath: string | undefined;
  let pendingPathIsDeleted = false;
  let pendingPathHasIndexableMode = false;
  const flushPendingPath = (): boolean => {
    if (
      pendingPath &&
      !pendingPathIsDeleted &&
      pendingPathHasIndexableMode &&
      !seenPaths.has(pendingPath)
    ) {
      seenPaths.add(pendingPath);
      paths.push(pendingPath);
    }

    pendingPath = undefined;
    pendingPathIsDeleted = false;
    pendingPathHasIndexableMode = false;

    return maxPathCount === undefined || paths.length < maxPathCount;
  };

  await visitNulSeparatedGitRecords(
    cwd,
    ["ls-files", "-z", "-t", "--cached", "--deleted", "--full-name", "--stage", ...pathspecArgs],
    (entry) => {
      if (!entry) {
        return true;
      }

      const separatorIndex = entry.indexOf("\t");

      if (separatorIndex === -1 || entry.length < 3) {
        return true;
      }

      const statusTag = entry[0];
      const metadata = entry.slice(2, separatorIndex);
      const relativePath = normalizePath(entry.slice(separatorIndex + 1));
      const mode = metadata.split(" ", 1)[0];

      if (!relativePath) {
        return true;
      }

      if (pendingPath !== undefined && pendingPath !== relativePath && !flushPendingPath()) {
        return false;
      }

      pendingPath = relativePath;
      pendingPathIsDeleted ||= statusTag === "R";
      pendingPathHasIndexableMode ||= mode !== SYMBOLIC_LINK_MODE && mode !== GITLINK_MODE;

      return true;
    },
    options,
  );

  flushPendingPath();

  return paths;
}

async function loadMatchingIgnoredGitPaths(
  cwd: string,
  pathspecArgs: readonly string[],
  repoRelativeFolderPath: string,
  excludedDirectories: readonly string[],
  maxPathCount?: number,
  options: GitOperationOptions = {},
): Promise<readonly string[]> {
  if (maxPathCount === 0) {
    return [];
  }

  const paths: string[] = [];
  const seenPaths = new Set<string>();
  const shouldIncludePath = createGitPathFilter(repoRelativeFolderPath, excludedDirectories);

  await visitNulSeparatedGitRecords(
    cwd,
    [
      "status",
      "--porcelain=v2",
      "-z",
      "--branch",
      "--find-renames",
      "--ignored=matching",
      "--untracked-files=all",
      ...pathspecArgs,
    ],
    (entry) => {
      if (!entry.startsWith("! ")) {
        return true;
      }

      const ignoredPath = normalizePath(entry.slice(2));

      if (
        !ignoredPath ||
        ignoredPath.endsWith("/") ||
        seenPaths.has(ignoredPath) ||
        !shouldIncludePath(ignoredPath)
      ) {
        return true;
      }

      seenPaths.add(ignoredPath);
      paths.push(ignoredPath);

      return maxPathCount === undefined || paths.length < maxPathCount;
    },
    options,
  );

  return paths;
}

function createGitPathspecArgs(
  repoRelativeFolderPath: string,
  excludedDirectories: readonly string[],
): readonly string[] {
  const normalizedFolderPath = normalizePath(repoRelativeFolderPath.trim());
  const normalizedExcludedDirectories = [
    ...new Set(excludedDirectories.map(normalizeExcludedDirectory).filter(isDefined)),
  ];

  if (!normalizedFolderPath && !normalizedExcludedDirectories.length) {
    return [];
  }

  return [
    "--",
    normalizedFolderPath || ".",
    ...normalizedExcludedDirectories.map(
      (directory) => `:(exclude,glob)**/${escapeGitGlobSegment(directory)}/**`,
    ),
  ];
}

function createGitPathFilter(
  repoRelativeFolderPath: string,
  excludedDirectories: readonly string[],
): (candidatePath: string) => boolean {
  const normalizedFolderPath = normalizePath(repoRelativeFolderPath.trim());
  const relativePrefix = normalizedFolderPath ? `${normalizedFolderPath}/` : "";
  const excluded = new Set(excludedDirectories.map(normalizeExcludedDirectory).filter(isDefined));

  return (candidatePath) => {
    const normalizedPath = normalizePath(candidatePath);

    if (relativePrefix && !normalizedPath.startsWith(relativePrefix)) {
      return false;
    }

    return normalizedPath.split("/").every((segment) => !excluded.has(segment));
  };
}

function createGitCochangeCollector(
  activeRepoRelativePath: string,
  maxPathRecords: number,
): {
  readonly getScores: () => readonly GitCochangeScore[];
  readonly visit: VisitGitRecord;
} {
  const scoresByPath = new Map<string, { commitCount: number; score: number }>();
  const pathsInCommit = new Set<string>();
  let commitIndex = -1;
  let visitedPathRecordCount = 0;

  return {
    getScores: () =>
      [...scoresByPath]
        .map(([pathKey, value]) => ({
          commitCount: value.commitCount,
          path: pathKey,
          score: value.score,
        }))
        .sort(
          (left, right) =>
            right.score - left.score ||
            right.commitCount - left.commitCount ||
            left.path.localeCompare(right.path),
        ),
    visit: (record) => {
      if (record.includes("\u001e")) {
        commitIndex += 1;
        pathsInCommit.clear();
        return true;
      }

      const candidatePath = normalizePath(record.replace(/^[\r\n]+/u, ""));

      if (!candidatePath || pathsInCommit.has(candidatePath)) {
        return true;
      }

      pathsInCommit.add(candidatePath);
      visitedPathRecordCount += 1;

      if (candidatePath !== activeRepoRelativePath) {
        const existing = scoresByPath.get(candidatePath);
        const commitWeight = 1 / Math.sqrt(Math.max(1, commitIndex + 1));

        scoresByPath.set(candidatePath, {
          commitCount: (existing?.commitCount ?? 0) + 1,
          score: (existing?.score ?? 0) + commitWeight,
        });
      }

      return visitedPathRecordCount < maxPathRecords;
    },
  };
}

function normalizeMaxPathCount(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) {
    return undefined;
  }

  return Math.max(0, Math.floor(value));
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalizeExcludedDirectory(value: string): string | undefined {
  const normalized = value.trim();

  if (!normalized || normalized.includes("/") || normalized.includes("\\")) {
    return undefined;
  }

  return normalized;
}

function escapeGitGlobSegment(value: string): string {
  return value.replace(/[\\*?[\]]/g, "\\$&");
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function isNotGitRepositoryError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";

  return /not a git repository/i.test(`${error.message}\n${stderr}`);
}
