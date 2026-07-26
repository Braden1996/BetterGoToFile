import { normalizeSearchQuery } from "./search-query";

const DEFAULT_MATCH_CACHE_LIMIT = 12;

export class IncrementalSearchMatchCache<T> {
  private readonly matchesByQuery = new Map<string, readonly T[]>();

  constructor(private readonly limit = DEFAULT_MATCH_CACHE_LIMIT) {}

  selectCandidates(query: string, allCandidates: readonly T[]): readonly T[] {
    const normalizedQuery = normalizeSearchQuery(query);
    const exactMatches = this.matchesByQuery.get(normalizedQuery);

    if (exactMatches !== undefined) {
      this.touch(normalizedQuery, exactMatches);
      return exactMatches;
    }

    let bestQuery = "";
    let bestMatches = allCandidates;

    for (const [cachedQuery, cachedMatches] of this.matchesByQuery) {
      if (
        cachedQuery.length > bestQuery.length &&
        canReuseSearchMatches(cachedQuery, normalizedQuery)
      ) {
        bestQuery = cachedQuery;
        bestMatches = cachedMatches;
      }
    }

    return bestMatches;
  }

  recordMatches(query: string, matches: readonly T[]): void {
    this.touch(normalizeSearchQuery(query), matches);

    while (this.matchesByQuery.size > Math.max(0, this.limit)) {
      const oldestQuery = this.matchesByQuery.keys().next().value;

      if (oldestQuery === undefined) {
        return;
      }

      this.matchesByQuery.delete(oldestQuery);
    }
  }

  clear(): void {
    this.matchesByQuery.clear();
  }

  private touch(query: string, matches: readonly T[]): void {
    this.matchesByQuery.delete(query);
    this.matchesByQuery.set(query, matches);
  }
}

export function canReuseSearchMatches(previousQuery: string, nextQuery: string): boolean {
  return Boolean(previousQuery && nextQuery.startsWith(previousQuery));
}
