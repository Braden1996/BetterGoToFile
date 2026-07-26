import {
  createContributorIdentity,
  type ContributorTouch,
  type ContributorTouchedFile,
} from "./contributor-relationship-model";
import { normalizePath } from "./path-normalization";

const COMMIT_SEPARATOR = "\u001e";
const FIELD_SEPARATOR = "\u001f";
const EMPTY_TOUCHED_PATHS: readonly string[] = [];

interface ContributorTouchCollectorOptions {
  readonly maxFilesPerCommit?: number;
  readonly maxPathRecords?: number;
}

export function createContributorTouchCollector(options: ContributorTouchCollectorOptions = {}): {
  readonly getTouches: () => readonly ContributorTouch[];
  readonly visit: (record: string) => boolean;
} {
  const maxFilesPerCommit = normalizePositiveInteger(options.maxFilesPerCommit, 2_000);
  const maxPathRecords = normalizePositiveInteger(options.maxPathRecords, 250_000);
  const touches: ContributorTouch[] = [];
  let currentHeader:
    | {
        readonly authorEmail: string | undefined;
        readonly authorName: string | undefined;
        readonly committedAtMs: number | undefined;
        readonly message: string | undefined;
      }
    | undefined;
  let currentFiles: ContributorTouchedFile[] = [];
  let currentFileCount = 0;
  let currentCommitIsOversized = false;
  let pathRecordCount = 0;
  let pendingRename:
    | {
        readonly addedLineCount: number | undefined;
        readonly deletedLineCount: number | undefined;
        previousPath?: string;
      }
    | undefined;

  const finishCommit = (): void => {
    if (currentHeader && currentFiles.length > 0 && !currentCommitIsOversized) {
      touches.push({
        contributor: createContributorIdentity(
          currentHeader.authorName ?? "",
          currentHeader.authorEmail,
        ),
        committedAtMs: currentHeader.committedAtMs,
        files: currentFiles,
        message: currentHeader.message,
        touchedPaths: EMPTY_TOUCHED_PATHS,
      });
    }

    currentHeader = undefined;
    currentFiles = [];
    currentFileCount = 0;
    currentCommitIsOversized = false;
    pendingRename = undefined;
  };
  const appendFile = (file: ContributorTouchedFile): boolean => {
    currentFileCount += 1;
    pathRecordCount += 1;

    if (currentFileCount > maxFilesPerCommit) {
      currentCommitIsOversized = true;
      currentFiles = [];
    } else if (!currentCommitIsOversized) {
      currentFiles.push(file);
    }

    return pathRecordCount < maxPathRecords;
  };

  return {
    getTouches: () => {
      finishCommit();
      return touches;
    },
    visit: (rawRecord) => {
      if (rawRecord.includes(COMMIT_SEPARATOR)) {
        finishCommit();
        const header = trimCommitToken(rawRecord).replace(COMMIT_SEPARATOR, "");
        const [authorName, authorEmail, authoredAtUnixSeconds, message] =
          header.split(FIELD_SEPARATOR);
        const committedAtUnixSeconds = Number.parseInt(authoredAtUnixSeconds ?? "", 10);

        currentHeader = {
          authorEmail,
          authorName,
          committedAtMs: Number.isFinite(committedAtUnixSeconds)
            ? committedAtUnixSeconds * 1000
            : undefined,
          message,
        };
        return true;
      }

      if (!currentHeader) {
        return true;
      }

      if (pendingRename) {
        const candidatePath = normalizePath(trimCommitToken(rawRecord));

        if (!pendingRename.previousPath) {
          pendingRename.previousPath = candidatePath;
          return true;
        }

        const previousPath = pendingRename.previousPath;
        const path = candidatePath;
        const rename = pendingRename;

        pendingRename = undefined;

        return previousPath && path
          ? appendFile({
              addedLineCount: rename.addedLineCount,
              deletedLineCount: rename.deletedLineCount,
              path,
              previousPath,
              status: "R",
            })
          : true;
      }

      const token = trimCommitToken(rawRecord);

      if (!token) {
        return true;
      }

      const [addedLineCountToken, deletedLineCountToken, inlinePath] = token.split("\t");

      if (addedLineCountToken === undefined || deletedLineCountToken === undefined) {
        return true;
      }

      const addedLineCount = parseNumstatCount(addedLineCountToken);
      const deletedLineCount = parseNumstatCount(deletedLineCountToken);

      if (!inlinePath) {
        pendingRename = {
          addedLineCount,
          deletedLineCount,
        };
        return true;
      }

      const filePath = normalizePath(inlinePath);

      return filePath
        ? appendFile({
            addedLineCount,
            deletedLineCount,
            path: filePath,
          })
        : true;
    },
  };
}

export function collectContributorTouchesFromGitRecords(
  records: readonly string[],
  options: ContributorTouchCollectorOptions = {},
): readonly ContributorTouch[] {
  const collector = createContributorTouchCollector(options);

  for (const record of records) {
    if (!collector.visit(record)) {
      break;
    }
  }

  return collector.getTouches();
}

function trimCommitToken(value?: string): string {
  return value?.replace(/^\n+/, "").trim() ?? "";
}

function parseNumstatCount(value: string): number | undefined {
  const parsedValue = Number.parseInt(value, 10);

  return Number.isFinite(parsedValue) ? parsedValue : undefined;
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}
