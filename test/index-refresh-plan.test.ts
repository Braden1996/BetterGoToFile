import { describe, expect, test } from "bun:test";
import {
  collectWorkspaceIndexRefreshRequestsForFlush,
  createWorkspaceIndexWatcherRefreshRequest,
  computeBoundedDebounceDelay,
  computeWorkspaceRelativeRefreshDirectory,
  computeWorkspaceIndexGitPathLimit,
  mergeWorkspaceIndexRefreshRequests,
  removeWorkspaceIndexRefreshRequestsCoveredBy,
  type WorkspaceIndexRefreshRequest,
} from "../src/workspace/index-refresh-plan";

describe("workspace index refresh plan", () => {
  test("keeps watcher refreshes inside the owning workspace root", () => {
    expect(
      computeWorkspaceRelativeRefreshDirectory(
        "/Users/braden/Development/mason-os",
        "/Users/braden/Development/mason-os/packages/api/src/index.ts",
      ),
    ).toBe("packages/api/src");
    expect(
      computeWorkspaceRelativeRefreshDirectory(
        "/Users/braden/Development/mason-os",
        "/Users/braden/Development/mason-os/package.json",
      ),
    ).toBe("");
    expect(
      computeWorkspaceRelativeRefreshDirectory(
        "/Users/braden/Development/mason-os",
        "/Users/braden/Development",
      ),
    ).toBeUndefined();
    expect(
      computeWorkspaceRelativeRefreshDirectory(
        "/Users/braden/Development/mason-os",
        "/Users/braden/Development/mason-os-copy/src/index.ts",
      ),
    ).toBeUndefined();
  });

  test("bounds trailing debounce latency under continuous events", () => {
    expect(computeBoundedDebounceDelay(1_000, 1_100, 200, 1_000)).toBe(200);
    expect(computeBoundedDebounceDelay(1_000, 1_900, 200, 1_000)).toBe(100);
    expect(computeBoundedDebounceDelay(1_000, 2_200, 200, 1_000)).toBe(0);
  });

  test("bounds Git enumeration with one overflow record when the scope is independent", () => {
    expect(computeWorkspaceIndexGitPathLimit(0, false)).toBe(1);
    expect(computeWorkspaceIndexGitPathLimit(200, false)).toBe(201);
    expect(computeWorkspaceIndexGitPathLimit(undefined, false)).toBeUndefined();
    expect(computeWorkspaceIndexGitPathLimit(200, true)).toBeUndefined();
  });

  test("keeps watcher refreshes scoped once the live index is ready", () => {
    expect(createWorkspaceIndexWatcherRefreshRequest("/workspace", "src", true)).toEqual({
      kind: "partial",
      workspaceFolderPath: "/workspace",
      relativeDirectory: "src",
    });
  });

  test("uses a full refresh while only a cached or empty index is available", () => {
    expect(createWorkspaceIndexWatcherRefreshRequest("/workspace", "src", false)).toEqual({
      kind: "full",
    });
  });

  test("keeps full refresh requests as the sole queued item", () => {
    const queue: WorkspaceIndexRefreshRequest[] = [
      {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src",
      },
    ];

    expect(mergeWorkspaceIndexRefreshRequests(queue, { kind: "full" })).toEqual([{ kind: "full" }]);
  });

  test("drops narrower partial refreshes when an ancestor is already queued", () => {
    const queue: WorkspaceIndexRefreshRequest[] = [
      {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src",
      },
    ];

    expect(
      mergeWorkspaceIndexRefreshRequests(queue, {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src/components",
      }),
    ).toEqual(queue);
  });

  test("replaces narrower partial refreshes when a broader ancestor arrives", () => {
    const queue: WorkspaceIndexRefreshRequest[] = [
      {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src/components",
      },
      {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src/hooks",
      },
    ];

    expect(
      mergeWorkspaceIndexRefreshRequests(queue, {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src",
      }),
    ).toEqual([
      {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src",
      },
    ]);
  });

  test("keeps unrelated workspace folder refreshes independent", () => {
    const queue: WorkspaceIndexRefreshRequest[] = [
      {
        kind: "partial",
        workspaceFolderPath: "/workspace-a",
        relativeDirectory: "src",
      },
    ];

    expect(
      mergeWorkspaceIndexRefreshRequests(queue, {
        kind: "partial",
        workspaceFolderPath: "/workspace-b",
        relativeDirectory: "src",
      }),
    ).toEqual([
      {
        kind: "partial",
        workspaceFolderPath: "/workspace-a",
        relativeDirectory: "src",
      },
      {
        kind: "partial",
        workspaceFolderPath: "/workspace-b",
        relativeDirectory: "src",
      },
    ]);
  });

  test("keeps failed refreshes when an unrelated subtree succeeds", () => {
    const failedRequests: WorkspaceIndexRefreshRequest[] = [
      {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src/components",
      },
    ];

    expect(
      removeWorkspaceIndexRefreshRequestsCoveredBy(failedRequests, {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src/hooks",
      }),
    ).toEqual(failedRequests);
  });

  test("clears failed descendants only after a covering refresh succeeds", () => {
    const failedRequests: WorkspaceIndexRefreshRequest[] = [
      {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src/components",
      },
      {
        kind: "partial",
        workspaceFolderPath: "/other-workspace",
        relativeDirectory: "src/components",
      },
    ];

    expect(
      removeWorkspaceIndexRefreshRequestsCoveredBy(failedRequests, {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src",
      }),
    ).toEqual([failedRequests[1]]);
    expect(removeWorkspaceIndexRefreshRequestsCoveredBy(failedRequests, { kind: "full" })).toEqual(
      [],
    );
  });

  test("does not clear a failed full refresh after a partial succeeds", () => {
    const failedRequests: WorkspaceIndexRefreshRequest[] = [{ kind: "full" }];

    expect(
      removeWorkspaceIndexRefreshRequestsCoveredBy(failedRequests, {
        kind: "partial",
        workspaceFolderPath: "/workspace",
        relativeDirectory: "src",
      }),
    ).toEqual(failedRequests);
  });

  test("flushes both debounced watcher work and a scheduled retry", () => {
    const watcherRequest: WorkspaceIndexRefreshRequest = {
      kind: "partial",
      workspaceFolderPath: "/workspace",
      relativeDirectory: "src/hooks",
    };
    const retryRequest: WorkspaceIndexRefreshRequest = {
      kind: "partial",
      workspaceFolderPath: "/workspace",
      relativeDirectory: "src/components",
    };

    expect(
      collectWorkspaceIndexRefreshRequestsForFlush([watcherRequest], [retryRequest], true),
    ).toEqual([watcherRequest, retryRequest]);
    expect(
      collectWorkspaceIndexRefreshRequestsForFlush([watcherRequest], [retryRequest], false),
    ).toEqual([watcherRequest]);
  });
});
