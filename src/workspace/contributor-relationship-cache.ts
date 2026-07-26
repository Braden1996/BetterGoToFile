import type { ContributorSelector } from "./contributor-relationship-model";

export const CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION = 10;
export const CONTRIBUTOR_RELATIONSHIP_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function shouldRestoreCachedContributorState(
  cachedValue: {
    readonly refreshedAtMs: number;
    readonly configuredContributor?: ContributorSelector;
    readonly headCommit: string;
    readonly indexStamp?: string;
    readonly version: number;
  },
  expected: {
    readonly configuredContributor?: ContributorSelector;
    readonly headCommit?: string;
    readonly indexStamp?: string;
  },
): boolean {
  return (
    cachedValue.version === CONTRIBUTOR_RELATIONSHIP_CACHE_VERSION &&
    Number.isFinite(cachedValue.refreshedAtMs) &&
    cachedValue.refreshedAtMs > 0 &&
    cachedValue.headCommit === expected.headCommit &&
    cachedValue.indexStamp === expected.indexStamp &&
    createCacheContributorKey(cachedValue.configuredContributor) ===
      createCacheContributorKey(expected.configuredContributor)
  );
}

export function isCachedContributorStateFresh(
  cachedValue: {
    readonly refreshedAtMs: number;
  },
  nowMs = Date.now(),
  maxAgeMs = CONTRIBUTOR_RELATIONSHIP_CACHE_MAX_AGE_MS,
): boolean {
  const ageMs = nowMs - cachedValue.refreshedAtMs;

  return (
    Number.isFinite(ageMs) &&
    Number.isFinite(maxAgeMs) &&
    maxAgeMs >= 0 &&
    ageMs >= 0 &&
    ageMs < maxAgeMs
  );
}

function createCacheContributorKey(contributor?: ContributorSelector): string {
  const normalizedName = contributor?.name?.trim().toLowerCase() ?? "";
  const normalizedEmail = contributor?.email?.trim().toLowerCase() ?? "";

  return `${normalizedName}\u001f${normalizedEmail}`;
}
