import { DEFAULT_BETTER_GO_TO_FILE_CONFIG, type BetterGoToFileConfig } from "../config/schema";
import { shouldIncludeGitignoredFile } from "../search/gitignored-visibility";
import { IncrementalSearchMatchCache } from "../search/incremental-search";
import {
  collectRankedSearchCandidates,
  collectScoredSearchCandidates,
  isSearchCandidateMatch,
  type SearchContext,
  type SearchScoreBreakdown,
} from "../search/search-ranking";
import type { GitTrackingState } from "../workspace/git-tracking-state";
import type { SearchFile } from "./search-file";

interface ScoredSearchFile<T extends SearchFile> {
  readonly breakdown: SearchScoreBreakdown;
  readonly file: T;
  readonly total: number;
}

interface SearchEngineRequest<T extends SearchFile> {
  readonly config?: Pick<BetterGoToFileConfig, "gitignored" | "picker" | "ranking">;
  readonly context?: SearchContext<T>;
  readonly includeScores?: boolean;
  readonly query: string;
  readonly revision: number;
}

interface SearchEngineResult<T extends SearchFile> {
  readonly gitTrackingStates: ReadonlyMap<string, GitTrackingState>;
  readonly matchedFiles: readonly T[];
  readonly query: string;
  readonly rankedFiles: readonly T[];
  readonly revision: number;
  readonly scoredFiles?: readonly ScoredSearchFile<T>[];
}

/**
 * Stateful editor-neutral search session.
 *
 * The session owns only query-derived caches. File inventory, editor context,
 * persistence and rendering stay with host adapters. Replacing the immutable
 * inventory clears prefix caches, while every result is detached and frozen so
 * a visible revision cannot be changed by later index or learning updates.
 */
export class SearchEngine<T extends SearchFile> {
  private readonly matchCache: IncrementalSearchMatchCache<T>;
  private files: readonly T[];

  constructor(files: readonly T[] = [], matchCacheLimit?: number) {
    this.files = files;
    this.matchCache = new IncrementalSearchMatchCache<T>(matchCacheLimit);
  }

  replaceFiles(files: readonly T[]): boolean {
    if (files === this.files) {
      return false;
    }

    this.files = files;
    this.matchCache.clear();
    return true;
  }

  search(request: SearchEngineRequest<T>): SearchEngineResult<T> {
    const config = request.config ?? DEFAULT_BETTER_GO_TO_FILE_CONFIG;
    const context = request.context ?? {};
    const candidatePool = this.matchCache.selectCandidates(request.query, this.files);
    const trackingStateByIdentity = new Map<string, GitTrackingState>();
    const getGitTrackingState = (file: T): GitTrackingState => {
      const cached = trackingStateByIdentity.get(file.identityPath);

      if (cached !== undefined) {
        return cached;
      }

      const state = context.getGitTrackingState?.(file) ?? "unknown";

      trackingStateByIdentity.set(file.identityPath, state);
      return state;
    };
    const includeIgnored = shouldIncludeGitignoredFile(request.query, config.gitignored);
    const visibleFiles: T[] = [];
    const hiddenFiles: T[] = [];

    for (const file of candidatePool) {
      if (getGitTrackingState(file) !== "ignored" || includeIgnored) {
        visibleFiles.push(file);
      } else {
        hiddenFiles.push(file);
      }
    }
    const frozenContext: SearchContext<T> = {
      ...context,
      getGitTrackingState,
    };

    if (request.includeScores) {
      const scored = collectScoredSearchCandidates(
        visibleFiles,
        request.query,
        frozenContext,
        config.picker.maxVisibleResults,
        config.ranking,
      );
      const rankedFiles = Object.freeze(scored.rankedCandidates.map(({ candidate }) => candidate));
      const scoredFiles = Object.freeze(
        scored.rankedCandidates.map(({ breakdown, candidate, total }) =>
          Object.freeze({
            breakdown,
            file: candidate,
            total,
          }),
        ),
      );
      const matchedFiles = Object.freeze(scored.matchedCandidates.slice());

      this.recordVisibilityIndependentMatches(
        request.query,
        matchedFiles,
        hiddenFiles,
        config.ranking,
      );

      return Object.freeze({
        gitTrackingStates: trackingStateByIdentity,
        matchedFiles,
        query: request.query,
        rankedFiles,
        revision: request.revision,
        scoredFiles,
      });
    }

    const ranked = collectRankedSearchCandidates(
      visibleFiles,
      request.query,
      frozenContext,
      config.picker.maxVisibleResults,
      config.ranking,
    );
    const matchedFiles = Object.freeze(ranked.matchedCandidates.slice());
    const rankedFiles = Object.freeze(ranked.rankedCandidates.slice());

    this.recordVisibilityIndependentMatches(
      request.query,
      matchedFiles,
      hiddenFiles,
      config.ranking,
    );

    return Object.freeze({
      gitTrackingStates: trackingStateByIdentity,
      matchedFiles,
      query: request.query,
      rankedFiles,
      revision: request.revision,
    });
  }

  clear(): void {
    this.matchCache.clear();
  }

  private recordVisibilityIndependentMatches(
    query: string,
    visibleMatches: readonly T[],
    hiddenCandidates: readonly T[],
    ranking: BetterGoToFileConfig["ranking"],
  ): void {
    if (hiddenCandidates.length === 0) {
      this.matchCache.recordMatches(query, visibleMatches);
      return;
    }

    const matches = visibleMatches.slice();

    for (const candidate of hiddenCandidates) {
      if (isSearchCandidateMatch(candidate, query, ranking)) {
        matches.push(candidate);
      }
    }

    this.matchCache.recordMatches(query, Object.freeze(matches));
  }
}
