import * as path from "node:path";
import {
  createBasenameAcronym,
  createLetterPresenceMask,
  stripFinalExtension,
  stripModuleRoleSuffix,
} from "../search/lexical-path-features";
import type { SearchCandidate } from "../search/search-ranking";
import { normalizeDirectory, normalizePath } from "../workspace/path-normalization";

/**
 * The editor-neutral file shape consumed by the search engine.
 *
 * Editor adapters may extend this object with host-specific handles (for
 * example `vscode.Uri`), but those handles never cross the core boundary.
 */
export interface SearchFile extends SearchCandidate {
  readonly identityPath: string;
  readonly workspaceFolderName?: string;
}

/** A file record suitable for transport over the cross-editor protocol. */
export interface LocalSearchFile extends SearchFile {
  readonly absolutePath: string;
}

interface CreateLocalSearchFileOptions {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly packageRoot?: string;
  readonly workspaceFolderName?: string;
  readonly workspaceFolderPath: string;
  readonly isMultiRoot?: boolean;
}

export function createLocalSearchFile(options: CreateLocalSearchFileOptions): LocalSearchFile {
  const relativePath = normalizePath(options.relativePath);
  const basename = path.posix.basename(relativePath);
  const searchBasename = basename.toLowerCase();
  const searchPath = relativePath.toLowerCase();
  const searchFilenameStem = stripFinalExtension(searchBasename);
  const directory = normalizeDirectory(path.posix.dirname(relativePath));
  const workspaceFolderPath = path.resolve(options.workspaceFolderPath);
  const identityPath = createSearchFileIdentity(
    relativePath,
    workspaceFolderPath,
    options.isMultiRoot ?? false,
  );
  const packageRootIdentity =
    options.packageRoot === undefined
      ? undefined
      : createSearchFileIdentity(
          normalizePath(options.packageRoot),
          workspaceFolderPath,
          options.isMultiRoot ?? false,
        );

  return {
    absolutePath: path.resolve(options.absolutePath),
    basename,
    directory,
    identityPath,
    packageRoot: options.packageRoot,
    packageRootIdentity,
    relativePath,
    searchBasename,
    searchBasenameAcronym: createBasenameAcronym(basename),
    searchFilenameStem,
    searchModuleStem: stripModuleRoleSuffix(searchFilenameStem),
    searchLetterMask: createLetterPresenceMask(searchPath),
    searchPath,
    workspaceFolderName: options.workspaceFolderName,
    workspaceFolderPath,
  };
}

function createSearchFileIdentity(
  relativePath: string,
  workspaceFolderPath: string | undefined,
  isMultiRoot: boolean,
): string {
  if (!isMultiRoot || !workspaceFolderPath) {
    return normalizePath(relativePath);
  }

  return `${normalizePath(workspaceFolderPath)}::${normalizePath(relativePath)}`;
}
