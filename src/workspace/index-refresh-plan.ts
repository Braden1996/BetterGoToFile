import * as path from "node:path";

export type WorkspaceIndexRefreshRequest =
  | { readonly kind: "full" }
  | {
      readonly kind: "partial";
      readonly workspaceFolderPath: string;
      readonly relativeDirectory: string;
    };

export function createWorkspaceIndexWatcherRefreshRequest(
  workspaceFolderPath: string,
  relativeDirectory: string,
  isLiveIndex: boolean,
): WorkspaceIndexRefreshRequest {
  return isLiveIndex
    ? { kind: "partial", workspaceFolderPath, relativeDirectory }
    : { kind: "full" };
}

export function computeWorkspaceRelativeRefreshDirectory(
  workspaceFolderPath: string,
  changedPath: string,
): string | undefined {
  const relativePath = path.relative(path.resolve(workspaceFolderPath), path.resolve(changedPath));

  if (
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  ) {
    return undefined;
  }

  if (!relativePath) {
    return "";
  }

  const normalizedPath = path.sep === "/" ? relativePath : relativePath.split(path.sep).join("/");
  const relativeDirectory = path.posix.dirname(normalizedPath);

  return relativeDirectory === "." ? "" : relativeDirectory;
}

export function computeBoundedDebounceDelay(
  firstEventAt: number,
  currentEventAt: number,
  debounceMs: number,
  maxWaitMs: number,
): number {
  return Math.min(debounceMs, Math.max(0, maxWaitMs - (currentEventAt - firstEventAt)));
}

export function computeWorkspaceIndexGitPathLimit(
  remainingFiles: number | undefined,
  hasNestedWorkspaceRootsInScope: boolean,
): number | undefined {
  if (
    remainingFiles === undefined ||
    !Number.isFinite(remainingFiles) ||
    hasNestedWorkspaceRootsInScope
  ) {
    return undefined;
  }

  // Request one extra record so the consumer can distinguish an exactly-full
  // scope from a truncated one without buffering the rest of Git's output.
  return Math.max(0, Math.floor(remainingFiles)) + 1;
}

export function mergeWorkspaceIndexRefreshRequests(
  queue: readonly WorkspaceIndexRefreshRequest[],
  nextRequest: WorkspaceIndexRefreshRequest,
): WorkspaceIndexRefreshRequest[] {
  if (nextRequest.kind === "full") {
    return [nextRequest];
  }

  if (queue.some((request) => request.kind === "full")) {
    return [...queue];
  }

  const merged: WorkspaceIndexRefreshRequest[] = [];

  for (const request of queue) {
    if (request.kind !== "partial") {
      merged.push(request);
      continue;
    }

    if (request.workspaceFolderPath !== nextRequest.workspaceFolderPath) {
      merged.push(request);
      continue;
    }

    if (isSameOrAncestorDirectory(request.relativeDirectory, nextRequest.relativeDirectory)) {
      return [...queue];
    }

    if (isSameOrAncestorDirectory(nextRequest.relativeDirectory, request.relativeDirectory)) {
      continue;
    }

    merged.push(request);
  }

  merged.push(nextRequest);

  return merged;
}

/**
 * Remove failed refreshes whose complete scope was covered by a successful
 * refresh. Unrelated successes must leave the failed work scheduled.
 */
export function removeWorkspaceIndexRefreshRequestsCoveredBy(
  requests: readonly WorkspaceIndexRefreshRequest[],
  completedRequest: WorkspaceIndexRefreshRequest,
): WorkspaceIndexRefreshRequest[] {
  if (completedRequest.kind === "full") {
    return [];
  }

  return requests.filter((request) => {
    if (request.kind === "full") {
      return true;
    }

    return !(
      request.workspaceFolderPath === completedRequest.workspaceFolderPath &&
      isSameOrAncestorDirectory(completedRequest.relativeDirectory, request.relativeDirectory)
    );
  });
}

export function collectWorkspaceIndexRefreshRequestsForFlush(
  watcherRequests: readonly WorkspaceIndexRefreshRequest[],
  retryRequests: readonly WorkspaceIndexRefreshRequest[],
  hasScheduledRetry: boolean,
): WorkspaceIndexRefreshRequest[] {
  let requests: WorkspaceIndexRefreshRequest[] = [];

  for (const request of watcherRequests) {
    requests = mergeWorkspaceIndexRefreshRequests(requests, request);
  }

  if (hasScheduledRetry) {
    for (const request of retryRequests) {
      requests = mergeWorkspaceIndexRefreshRequests(requests, request);
    }
  }

  return requests;
}

function isSameOrAncestorDirectory(ancestor: string, descendant: string): boolean {
  return !ancestor || descendant === ancestor || descendant.startsWith(`${ancestor}/`);
}
