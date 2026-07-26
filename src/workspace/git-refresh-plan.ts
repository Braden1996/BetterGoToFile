export type GitRefreshKind = "full" | "overlay";

export interface GitRefreshRequest {
  readonly kind: GitRefreshKind;
  readonly workspaceFolderPaths?: readonly string[];
}

export function mergeGitRefreshRequests(
  current: GitRefreshRequest | undefined,
  next: GitRefreshRequest,
): GitRefreshRequest {
  if (!current) {
    return next;
  }

  const kind = current.kind === "full" || next.kind === "full" ? "full" : "overlay";

  if (!current.workspaceFolderPaths || !next.workspaceFolderPaths) {
    return { kind };
  }

  return {
    kind,
    workspaceFolderPaths: [
      ...new Set([...current.workspaceFolderPaths, ...next.workspaceFolderPaths]),
    ],
  };
}

export function expandGitRefreshWorkspaceFolderPaths(
  workspaceFolderPaths: readonly string[],
  requestedWorkspaceFolderPaths: readonly string[] | undefined,
  repoRootByWorkspaceFolderPath: ReadonlyMap<string, string | undefined>,
): readonly string[] | undefined {
  if (!requestedWorkspaceFolderPaths) {
    return undefined;
  }

  const targetPaths = new Set(requestedWorkspaceFolderPaths);
  const targetRepoRoots = new Set(
    requestedWorkspaceFolderPaths.flatMap((folderPath) => {
      const repoRootPath = repoRootByWorkspaceFolderPath.get(folderPath);

      return repoRootPath ? [repoRootPath] : [];
    }),
  );

  for (const folderPath of workspaceFolderPaths) {
    const repoRootPath = repoRootByWorkspaceFolderPath.get(folderPath);

    if (repoRootPath && targetRepoRoots.has(repoRootPath)) {
      targetPaths.add(folderPath);
    }
  }

  return workspaceFolderPaths.filter((folderPath) => targetPaths.has(folderPath));
}
