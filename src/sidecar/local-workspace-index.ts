import { readdir, realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import type { EditorWorkspaceFolder } from "../core/editor-protocol";
import { createLocalSearchFile, type LocalSearchFile } from "../core/search-file";
import type { GitignoredVisibility, WorkspaceIndexConfig } from "../config/schema";
import { collectPackageRootDirectories, findNearestPackageRoot } from "../workspace/package-root";
import {
  isGitOperationAbortError,
  loadGitStatusSnapshot,
  loadWorkspaceFilePathsFromGit,
  resolveRepoRootIfPresent,
} from "../workspace/git-utils";
import { normalizePath } from "../workspace/path-normalization";
import type { GitTrackingState } from "../workspace/git-tracking-state";

const WORKSPACE_SCAN_CONCURRENCY = 4;

interface LocalWorkspaceIndexSnapshot {
  readonly byAbsolutePath: ReadonlyMap<string, IndexedLocalSearchFile>;
  readonly byIdentity: ReadonlyMap<string, IndexedLocalSearchFile>;
  readonly files: readonly IndexedLocalSearchFile[];
  readonly revision: number;
}

export interface IndexedLocalSearchFile extends LocalSearchFile {
  readonly gitTrackingState: GitTrackingState;
}

interface LocalWorkspaceIndexOptions {
  readonly gitignoredVisibility: GitignoredVisibility;
  readonly log?: (message: string) => void;
  readonly workspaceIndex: WorkspaceIndexConfig;
}

interface ScannedWorkspaceFolder {
  readonly files: readonly IndexedLocalSearchFile[];
  readonly folder: EditorWorkspaceFolder;
}

export class LocalWorkspaceIndex {
  private readonly excludedDirectories: ReadonlySet<string>;
  private snapshot: LocalWorkspaceIndexSnapshot = createEmptySnapshot();
  private refreshAbortController: AbortController | undefined;
  private refreshPromise: Promise<LocalWorkspaceIndexSnapshot> | undefined;
  private refreshQueued = false;
  private disposed = false;

  constructor(
    private readonly workspaceFolders: readonly EditorWorkspaceFolder[],
    private readonly options: LocalWorkspaceIndexOptions,
  ) {
    this.excludedDirectories = new Set(options.workspaceIndex.excludedDirectories);
  }

  get current(): LocalWorkspaceIndexSnapshot {
    return this.snapshot;
  }

  async initialize(): Promise<LocalWorkspaceIndexSnapshot> {
    return this.refresh();
  }

  refresh(): Promise<LocalWorkspaceIndexSnapshot> {
    if (this.disposed) {
      return Promise.resolve(this.snapshot);
    }

    if (this.refreshPromise) {
      this.refreshQueued = true;
      return this.refreshPromise;
    }

    const abortController = new AbortController();

    this.refreshAbortController = abortController;
    this.refreshPromise = this.performRefresh(abortController.signal)
      .catch((error) => {
        abortController.abort();
        throw error;
      })
      .finally(() => {
        this.refreshAbortController = undefined;
        this.refreshPromise = undefined;

        if (this.refreshQueued && !this.disposed) {
          this.refreshQueued = false;
          void this.refresh().catch((error) => {
            this.options.log?.(`Workspace refresh failed: ${toErrorMessage(error)}`);
          });
        }
      });

    return this.refreshPromise;
  }

  dispose(): void {
    this.disposed = true;
    this.refreshQueued = false;
    this.refreshAbortController?.abort();
  }

  private async performRefresh(signal: AbortSignal): Promise<LocalWorkspaceIndexSnapshot> {
    const isMultiRoot = this.workspaceFolders.length > 1;
    const maxFileCount = this.options.workspaceIndex.maxFileCount;
    const scanLimit = maxFileCount > 0 ? maxFileCount + 1 : undefined;
    const folders = await mapWithConcurrency(
      this.workspaceFolders,
      WORKSPACE_SCAN_CONCURRENCY,
      (folder) =>
        scanWorkspaceFolder(folder, {
          excludedDirectories: this.excludedDirectories,
          gitignoredVisibility: this.options.gitignoredVisibility,
          isMultiRoot,
          maxFileCount: scanLimit,
          log: this.options.log,
          signal,
        }),
    );
    throwIfAborted(signal);
    const filesByAbsolutePath = new Map<string, IndexedLocalSearchFile>();

    for (const { files } of folders) {
      for (const file of files) {
        const absoluteKey = normalizeAbsolutePathKey(file.absolutePath);

        if (!filesByAbsolutePath.has(absoluteKey)) {
          filesByAbsolutePath.set(absoluteKey, file);
        }
      }
    }

    let files = [...filesByAbsolutePath.values()].sort(compareIndexedFiles);

    if (maxFileCount > 0 && files.length > maxFileCount) {
      files = files.slice(0, maxFileCount);
      this.options.log?.(`Workspace index reached the configured ${maxFileCount}-file limit.`);
    }

    const frozenFiles = Object.freeze(files);
    const byAbsolutePath = new Map<string, IndexedLocalSearchFile>();
    const byIdentity = new Map<string, IndexedLocalSearchFile>();

    for (const file of frozenFiles) {
      byAbsolutePath.set(normalizeAbsolutePathKey(file.absolutePath), file);
      byIdentity.set(file.identityPath, file);
    }

    this.snapshot = Object.freeze({
      byAbsolutePath,
      byIdentity,
      files: frozenFiles,
      revision: this.snapshot.revision + 1,
    });
    this.options.log?.(
      `Indexed ${frozenFiles.length.toLocaleString("en-US")} files across ${
        this.workspaceFolders.length
      } workspace folder${this.workspaceFolders.length === 1 ? "" : "s"}.`,
    );

    return this.snapshot;
  }
}

async function scanWorkspaceFolder(
  folder: EditorWorkspaceFolder,
  options: {
    readonly excludedDirectories: ReadonlySet<string>;
    readonly gitignoredVisibility: GitignoredVisibility;
    readonly isMultiRoot: boolean;
    readonly log?: (message: string) => void;
    readonly maxFileCount?: number;
    readonly signal: AbortSignal;
  },
): Promise<ScannedWorkspaceFolder> {
  const folderPath = path.resolve(folder.path);
  throwIfAborted(options.signal);
  const folderStats = await stat(folderPath);

  if (!folderStats.isDirectory()) {
    throw new Error(`Workspace folder is not a directory: ${folderPath}`);
  }

  const canonicalFolderPath = await realpath(folderPath);
  let repoRootPath: string | undefined;

  try {
    repoRootPath = await resolveRepoRootIfPresent(canonicalFolderPath, { signal: options.signal });
  } catch (error) {
    if (isGitOperationAbortError(error)) {
      throw error;
    }

    options.log?.(
      `Git repository detection failed for ${folderPath}; using filesystem indexing: ${toErrorMessage(error)}`,
    );
  }

  if (!repoRootPath) {
    return scanWorkspaceFolderFromFileSystem(folder, folderPath, options);
  }

  const repoRelativeFolderPath = normalizePath(path.relative(repoRootPath, canonicalFolderPath));
  const normalizedRepoFolder =
    repoRelativeFolderPath === "." ? "" : repoRelativeFolderPath.replace(/\/+$/, "");
  const includeIgnored =
    options.gitignoredVisibility === "show"
      ? true
      : options.gitignoredVisibility === "auto"
        ? "matching"
        : false;
  let repoPaths: readonly string[];
  let status: Awaited<ReturnType<typeof loadGitStatusSnapshot>>;

  try {
    [repoPaths, status] = await Promise.all([
      loadWorkspaceFilePathsFromGit(repoRootPath, normalizedRepoFolder, {
        excludedDirectories: [...options.excludedDirectories],
        includeIgnored,
        maxPathCount: options.maxFileCount,
        signal: options.signal,
      }),
      loadGitStatusSnapshot(repoRootPath, ["--", normalizedRepoFolder || "."], {
        signal: options.signal,
      }),
    ]);
  } catch (error) {
    if (isGitOperationAbortError(error)) {
      throw error;
    }

    options.log?.(
      `Git indexing failed for ${folderPath}; using filesystem indexing: ${toErrorMessage(error)}`,
    );
    return scanWorkspaceFolderFromFileSystem(folder, folderPath, options);
  }

  const relativePrefix = normalizedRepoFolder ? `${normalizedRepoFolder}/` : "";
  const workspaceRelativePaths: string[] = [];
  const stateByRelativePath = new Map<string, GitTrackingState>();
  const untrackedRepoPaths = new Set(status.untrackedPaths);

  for (const repoRelativePath of repoPaths) {
    throwIfAborted(options.signal);
    const normalizedRepoPath = normalizePath(repoRelativePath);

    if (relativePrefix && !normalizedRepoPath.startsWith(relativePrefix)) {
      continue;
    }

    const relativePath = relativePrefix
      ? normalizedRepoPath.slice(relativePrefix.length)
      : normalizedRepoPath;

    if (!relativePath) {
      continue;
    }

    workspaceRelativePaths.push(relativePath);
    stateByRelativePath.set(
      relativePath,
      classifyGitPath(normalizedRepoPath, untrackedRepoPaths, status),
    );
  }

  return {
    files: buildFiles({
      folder,
      folderPath,
      gitTrackingStateByPath: stateByRelativePath,
      isMultiRoot: options.isMultiRoot,
      relativePaths: workspaceRelativePaths,
    }),
    folder,
  };
}

async function scanWorkspaceFolderFromFileSystem(
  folder: EditorWorkspaceFolder,
  folderPath: string,
  options: {
    readonly excludedDirectories: ReadonlySet<string>;
    readonly isMultiRoot: boolean;
    readonly maxFileCount?: number;
    readonly signal: AbortSignal;
  },
): Promise<ScannedWorkspaceFolder> {
  const paths = await scanFileSystemPaths(
    folderPath,
    options.excludedDirectories,
    options.maxFileCount,
    options.signal,
  );

  return {
    files: buildFiles({
      folder,
      folderPath,
      isMultiRoot: options.isMultiRoot,
      relativePaths: paths,
    }),
    folder,
  };
}

function buildFiles(options: {
  readonly folder: EditorWorkspaceFolder;
  readonly folderPath: string;
  readonly gitTrackingStateByPath?: ReadonlyMap<string, GitTrackingState>;
  readonly isMultiRoot: boolean;
  readonly relativePaths: readonly string[];
}): readonly IndexedLocalSearchFile[] {
  const normalizedPaths = [...new Set(options.relativePaths.map(normalizePath))].sort(
    (left, right) => left.localeCompare(right),
  );
  const packageRoots = collectPackageRootDirectories(normalizedPaths);
  const folderName = options.folder.name || path.basename(options.folderPath);

  return Object.freeze(
    normalizedPaths.map((relativePath) => {
      const directory = normalizePath(path.posix.dirname(relativePath));
      const packageRoot = findNearestPackageRoot(directory === "." ? "" : directory, packageRoots);
      const file = createLocalSearchFile({
        absolutePath: path.join(options.folderPath, ...relativePath.split("/")),
        isMultiRoot: options.isMultiRoot,
        packageRoot,
        relativePath,
        workspaceFolderName: folderName,
        workspaceFolderPath: options.folderPath,
      });

      return Object.freeze({
        ...file,
        gitTrackingState: options.gitTrackingStateByPath?.get(relativePath) ?? "unknown",
      });
    }),
  );
}

async function scanFileSystemPaths(
  rootPath: string,
  excludedDirectories: ReadonlySet<string>,
  maxFileCount?: number,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const pendingDirectories = [""];
  const paths: string[] = [];

  while (pendingDirectories.length > 0) {
    throwIfAborted(signal);
    const relativeDirectory = pendingDirectories.pop() ?? "";
    const absoluteDirectory = path.join(rootPath, ...relativeDirectory.split("/").filter(Boolean));
    let entries;

    try {
      entries = await readdir(absoluteDirectory, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];

      if (!entry) {
        continue;
      }

      const relativePath = normalizePath(path.posix.join(relativeDirectory, entry.name));

      if (entry.isDirectory()) {
        if (!excludedDirectories.has(entry.name)) {
          pendingDirectories.push(relativePath);
        }

        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      paths.push(relativePath);

      if (maxFileCount !== undefined && paths.length >= maxFileCount) {
        return paths;
      }
    }
  }

  return paths;
}

function classifyGitPath(
  repoRelativePath: string,
  untrackedPaths: ReadonlySet<string>,
  status: Awaited<ReturnType<typeof loadGitStatusSnapshot>>,
): GitTrackingState {
  if (
    status.ignoredPaths.has(repoRelativePath) ||
    status.ignoredDirectoryPrefixes.some((prefix) => repoRelativePath.startsWith(prefix))
  ) {
    return "ignored";
  }

  return untrackedPaths.has(repoRelativePath) ? "untracked" : "tracked";
}

function compareIndexedFiles(left: IndexedLocalSearchFile, right: IndexedLocalSearchFile): number {
  return (
    left.basename.localeCompare(right.basename) ||
    left.relativePath.localeCompare(right.relativePath) ||
    left.identityPath.localeCompare(right.identityPath)
  );
}

export function normalizeAbsolutePathKey(value: string): string {
  const normalized = normalizePath(path.resolve(value));

  return process.platform === "win32" || process.platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

function createEmptySnapshot(): LocalWorkspaceIndexSnapshot {
  return Object.freeze({
    byAbsolutePath: new Map(),
    byIdentity: new Map(),
    files: Object.freeze([]),
    revision: 0,
  });
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function mapWithConcurrency<Input, Output>(
  values: readonly Input[],
  concurrency: number,
  mapper: (value: Input) => Promise<Output>,
): Promise<readonly Output[]> {
  const results: Output[] = [];
  let nextIndex = 0;
  const workerCount = Math.min(values.length, Math.max(1, concurrency));
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex;

      nextIndex += 1;
      results[index] = await mapper(values[index] as Input);
    }
  });

  await Promise.all(workers);
  return results;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error("Workspace indexing was cancelled") as Error & { code?: string };

    error.name = "AbortError";
    error.code = "ABORT_ERR";
    throw error;
  }
}
