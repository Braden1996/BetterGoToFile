export interface FileLineTarget {
  readonly kind: "line";
  readonly line: number;
  readonly column?: number;
}

export interface FileSymbolTarget {
  readonly kind: "symbol";
  readonly query: string;
}

export type FileNavigationTarget = FileLineTarget | FileSymbolTarget;

interface ParsedFileQuery {
  readonly searchQuery: string;
  readonly navigation?: FileNavigationTarget;
}

const LINE_SUFFIX = /^(.*?):(\d+)(?::(\d+))?$/;
const INCOMPLETE_LINE_SUFFIX = /^(.*?):(\d*):?$/;

/**
 * Separates file intent from navigation suffixes without depending on an
 * editor. Every adapter therefore ranks the same query and applies navigation
 * only after the selected file opens.
 */
export function parseFileQuery(value: string): ParsedFileQuery {
  const query = value.trim();
  const lineMatch = LINE_SUFFIX.exec(query);

  if (lineMatch) {
    const searchQuery = lineMatch[1]?.trimEnd() ?? "";
    const line = parsePositivePosition(lineMatch[2]);
    const column = parsePositivePosition(lineMatch[3]);

    if (searchQuery && line !== undefined) {
      return {
        searchQuery,
        navigation: {
          kind: "line",
          line,
          ...(column === undefined ? {} : { column }),
        },
      };
    }
  }

  const incompleteLineMatch =
    query.endsWith(":") || /:\d+:$/.test(query) ? INCOMPLETE_LINE_SUFFIX.exec(query) : undefined;

  if (incompleteLineMatch) {
    const searchQuery = incompleteLineMatch[1]?.trimEnd() ?? "";
    const line = parsePositivePosition(incompleteLineMatch[2]);

    if (searchQuery) {
      return {
        searchQuery,
        ...(line === undefined
          ? {}
          : {
              navigation: {
                kind: "line" as const,
                line,
              },
            }),
      };
    }
  }

  const symbolSeparatorIndex = query.lastIndexOf("@");

  if (symbolSeparatorIndex > 0) {
    const searchQuery = query.slice(0, symbolSeparatorIndex).trimEnd();
    const symbolQuery = query.slice(symbolSeparatorIndex + 1);

    if (searchQuery && !symbolQuery.includes("/") && !symbolQuery.includes("\\")) {
      return {
        searchQuery,
        navigation: {
          kind: "symbol",
          query: symbolQuery,
        },
      };
    }
  }

  return { searchQuery: query };
}

export function isBuiltInQuickAccessQuery(value: string): boolean {
  const firstCharacter = value.trimStart()[0];

  return (
    firstCharacter === ">" ||
    firstCharacter === "@" ||
    firstCharacter === "#" ||
    firstCharacter === ":"
  );
}

function parsePositivePosition(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);

  return Number.isSafeInteger(parsed) ? Math.max(1, parsed) : undefined;
}
