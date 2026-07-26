import type * as vscode from "vscode";
import { DEFAULT_BETTER_GO_TO_FILE_CONFIG, type BetterGoToFileConfig } from "../config/schema";
import { SearchEngine } from "../core/search-engine";
import type { FileEntry, GitTrackingState } from "../workspace";
import { buildFilePickPresentation } from "./file-pick-description";
import { formatDebugScoreDetail } from "./search-score-detail";
import type { SearchContext } from "./search-ranking";

export interface FilePickItem extends vscode.QuickPickItem {
  readonly entry?: FileEntry;
}

type ResolveFileIcon = (entry: FileEntry) => vscode.IconPath | undefined;
export type FileSearchRankingContext = SearchContext<FileEntry>;

interface FilePickOptions {
  readonly debugScoring?: boolean;
  readonly fallbackFileIcon?: vscode.IconPath;
  readonly fullDebugScoring?: boolean;
  readonly revision?: number;
  readonly searchEngine?: SearchEngine<FileEntry>;
}

interface FileSearchResult {
  readonly items: readonly FilePickItem[];
  readonly matchedEntries: readonly FileEntry[];
}

export function searchFileItems(
  entries: readonly FileEntry[],
  query: string,
  rankingContext: FileSearchRankingContext = {},
  resolveFileIcon?: ResolveFileIcon,
  resolveGitignoredIcon?: ResolveFileIcon,
  config: Pick<
    BetterGoToFileConfig,
    "gitignored" | "picker" | "ranking"
  > = DEFAULT_BETTER_GO_TO_FILE_CONFIG,
  options: FilePickOptions = {},
): FileSearchResult {
  const showDetailedScores = options.debugScoring || config.picker.showScores;
  const searchEngine = options.searchEngine ?? new SearchEngine<FileEntry>(entries);

  searchEngine.replaceFiles(entries);
  const searchResult = searchEngine.search({
    config,
    context: rankingContext,
    includeScores: showDetailedScores,
    query,
    revision: options.revision ?? 0,
  });
  const getGitTrackingState = (entry: FileEntry): GitTrackingState =>
    searchResult.gitTrackingStates.get(entry.identityPath) ?? "unknown";

  if (!searchResult.rankedFiles.length) {
    return {
      matchedEntries: searchResult.matchedFiles,
      items: [
        {
          label: "No matching files",
          alwaysShow: true,
        },
      ],
    };
  }

  if (!showDetailedScores) {
    return {
      matchedEntries: searchResult.matchedFiles,
      items: createQuickPickItems(
        searchResult.rankedFiles,
        query,
        getGitTrackingState,
        resolveFileIcon,
        resolveGitignoredIcon,
        config,
        options,
      ),
    };
  }

  return {
    matchedEntries: searchResult.matchedFiles,
    items: (searchResult.scoredFiles ?? []).map(({ file: entry, total, breakdown }) => {
      const gitTrackingState = getGitTrackingState(entry);
      const iconPath =
        gitTrackingState === "ignored" ? resolveGitignoredIcon?.(entry) : resolveFileIcon?.(entry);
      const presentation = buildFilePickPresentation(
        entry,
        query,
        gitTrackingState,
        config.picker.description,
      );

      return {
        label: presentation.label,
        description: presentation.description,
        detail: options.debugScoring
          ? formatDebugScoreDetail(total, breakdown, { full: options.fullDebugScoring })
          : config.picker.showScores
            ? formatScoreDetail(total)
            : undefined,
        alwaysShow: true,
        ...buildQuickPickItemIconProps(entry, iconPath, options.fallbackFileIcon),
        entry,
      };
    }),
  };
}

function createQuickPickItems(
  entries: readonly FileEntry[],
  query: string,
  getGitTrackingState: (entry: FileEntry) => GitTrackingState,
  resolveFileIcon?: ResolveFileIcon,
  resolveGitignoredIcon?: ResolveFileIcon,
  config: Pick<
    BetterGoToFileConfig,
    "gitignored" | "picker" | "ranking"
  > = DEFAULT_BETTER_GO_TO_FILE_CONFIG,
  options: FilePickOptions = {},
): FilePickItem[] {
  if (!entries.length) {
    return [
      {
        label: "No matching files",
        alwaysShow: true,
      },
    ];
  }

  return entries.map((entry) => {
    const gitTrackingState = getGitTrackingState(entry);
    const iconPath =
      gitTrackingState === "ignored" ? resolveGitignoredIcon?.(entry) : resolveFileIcon?.(entry);
    const presentation = buildFilePickPresentation(
      entry,
      query,
      gitTrackingState,
      config.picker.description,
    );

    return {
      label: presentation.label,
      description: presentation.description,
      alwaysShow: true,
      ...buildQuickPickItemIconProps(entry, iconPath, options.fallbackFileIcon),
      entry,
    };
  });
}

function formatScoreDetail(score: number): string {
  return `score ${Math.round(score).toLocaleString("en-US")}`;
}

function buildQuickPickItemIconProps(
  entry: FileEntry,
  iconPath: vscode.IconPath | undefined,
  fallbackFileIcon: vscode.IconPath | undefined,
): Pick<FilePickItem, "iconPath" | "resourceUri"> {
  if (iconPath) {
    return {
      iconPath,
    };
  }

  return fallbackFileIcon
    ? {
        iconPath: fallbackFileIcon,
        resourceUri: entry.uri,
      }
    : {
        resourceUri: entry.uri,
      };
}
