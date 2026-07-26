import { describe, expect, test } from "bun:test";
import {
  CONTRIBUTOR_RELATIONSHIP_CACHE_MAX_AGE_MS,
  CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION,
  isCachedContributorStateFresh,
  shouldRestoreCachedContributorState,
} from "../src/workspace/contributor-relationship-cache";
import { recordObservedRepoHead } from "../src/workspace/contributor-history-refresh";

describe("contributor relationship cache helpers", () => {
  test("restores cached state when contributor, head commit, and index stamp still match", () => {
    expect(
      shouldRestoreCachedContributorState(
        {
          configuredContributor: {
            name: "Braden",
            email: "braden@example.com",
          },
          headCommit: "abc123",
          indexStamp: "1024:55",
          refreshedAtMs: 1_000,
          version: CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION,
        },
        {
          configuredContributor: {
            name: "Braden",
            email: "braden@example.com",
          },
          headCommit: "abc123",
          indexStamp: "1024:55",
        },
      ),
    ).toBe(true);
  });

  test("invalidates cached state when the index stamp changes", () => {
    expect(
      shouldRestoreCachedContributorState(
        {
          configuredContributor: {
            name: "Braden",
            email: "braden@example.com",
          },
          headCommit: "abc123",
          indexStamp: "1024:55",
          refreshedAtMs: 1_000,
          version: CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION,
        },
        {
          configuredContributor: {
            name: "Braden",
            email: "braden@example.com",
          },
          headCommit: "abc123",
          indexStamp: "1025:55",
        },
      ),
    ).toBe(false);
  });

  test("invalidates cached state when the configured contributor changes", () => {
    expect(
      shouldRestoreCachedContributorState(
        {
          configuredContributor: {
            name: "Braden",
            email: "braden@example.com",
          },
          headCommit: "abc123",
          indexStamp: "1024:55",
          refreshedAtMs: 1_000,
          version: CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION,
        },
        {
          configuredContributor: {
            name: "Alex",
            email: "alex@example.com",
          },
          headCommit: "abc123",
          indexStamp: "1024:55",
        },
      ),
    ).toBe(false);
  });

  test("invalidates caches created before automatic contributor alias collapsing", () => {
    expect(CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION).toBeGreaterThan(7);
    expect(
      shouldRestoreCachedContributorState(
        {
          configuredContributor: {
            name: "Braden",
            email: "braden@example.com",
          },
          headCommit: "abc123",
          indexStamp: "1024:55",
          refreshedAtMs: 1_000,
          version: 7,
        },
        {
          configuredContributor: {
            name: "Braden",
            email: "braden@example.com",
          },
          headCommit: "abc123",
          indexStamp: "1024:55",
        },
      ),
    ).toBe(false);
  });

  test("rejects cache entries without a valid refresh timestamp", () => {
    expect(
      shouldRestoreCachedContributorState(
        {
          headCommit: "abc123",
          indexStamp: "1024:55",
          refreshedAtMs: Number.NaN,
          version: CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION,
        },
        {
          headCommit: "abc123",
          indexStamp: "1024:55",
        },
      ),
    ).toBe(false);
  });

  test("marks contributor history stale at least once per day", () => {
    const nowMs = 2 * CONTRIBUTOR_RELATIONSHIP_CACHE_MAX_AGE_MS;

    expect(
      isCachedContributorStateFresh(
        {
          refreshedAtMs: nowMs - CONTRIBUTOR_RELATIONSHIP_CACHE_MAX_AGE_MS + 1,
        },
        nowMs,
      ),
    ).toBe(true);
    expect(
      isCachedContributorStateFresh(
        {
          refreshedAtMs: nowMs - CONTRIBUTOR_RELATIONSHIP_CACHE_MAX_AGE_MS,
        },
        nowMs,
      ),
    ).toBe(false);
    expect(
      isCachedContributorStateFresh(
        {
          refreshedAtMs: nowMs + 1,
        },
        nowMs,
      ),
    ).toBe(false);
  });
});

describe("contributor history ref refresh", () => {
  test("ignores ref activity while HEAD stays on the same commit", () => {
    const observedHeads = new Map<string, string | undefined>();

    expect(recordObservedRepoHead(observedHeads, "/repo", "abc123")).toBe(false);
    expect(recordObservedRepoHead(observedHeads, "/repo", "abc123")).toBe(false);
    expect(observedHeads.get("/repo")).toBe("abc123");
  });

  test("refreshes when checked-out history advances, disappears, or returns", () => {
    const observedHeads = new Map<string, string | undefined>([["/repo", "abc123"]]);

    expect(recordObservedRepoHead(observedHeads, "/repo", "def456")).toBe(true);
    expect(recordObservedRepoHead(observedHeads, "/repo", undefined)).toBe(true);
    expect(recordObservedRepoHead(observedHeads, "/repo", "def456")).toBe(true);
  });
});
