import * as path from "node:path";
import * as vscode from "vscode";
import type { SearchFile } from "../core/search-file";
import {
  createBasenameAcronym,
  createLetterPresenceMask,
  stripFinalExtension,
  stripModuleRoleSuffix,
} from "../search/lexical-path-features";
import { createWorkspacePathIdentity, normalizeDirectory } from "./workspace-path";

/** VS Code host projection of the editor-neutral search file. */
export interface FileEntry extends SearchFile {
  readonly uri: vscode.Uri;
}

interface CreateFileEntryOptions {
  readonly uri: vscode.Uri;
  readonly relativePath: string;
  readonly packageRoot?: string;
  readonly workspaceFolderPath?: string;
  readonly workspaceFolderName?: string;
  readonly isMultiRoot?: boolean;
}

export function createFileEntry(options: CreateFileEntryOptions): FileEntry {
  const basename = path.posix.basename(options.relativePath);
  const searchBasename = basename.toLowerCase();
  const searchPath = options.relativePath.toLowerCase();
  const searchFilenameStem = stripFinalExtension(searchBasename);
  const directory = normalizeDirectory(path.posix.dirname(options.relativePath));
  const identityPath = createWorkspacePathIdentity(
    options.relativePath,
    options.workspaceFolderPath,
    options.isMultiRoot ?? false,
  );
  const packageRootIdentity =
    options.packageRoot !== undefined
      ? createWorkspacePathIdentity(
          options.packageRoot,
          options.workspaceFolderPath,
          options.isMultiRoot ?? false,
        )
      : undefined;

  return {
    uri: options.uri,
    basename,
    relativePath: options.relativePath,
    identityPath,
    directory,
    packageRoot: options.packageRoot,
    packageRootIdentity,
    workspaceFolderPath: options.workspaceFolderPath,
    workspaceFolderName: options.workspaceFolderName,
    searchBasename,
    searchBasenameAcronym: createBasenameAcronym(basename),
    searchFilenameStem,
    searchModuleStem: stripModuleRoleSuffix(searchFilenameStem),
    searchLetterMask: createLetterPresenceMask(searchPath),
    searchPath,
  };
}

export function defaultSort(left: FileEntry, right: FileEntry): number {
  return (
    left.basename.localeCompare(right.basename) ||
    left.relativePath.localeCompare(right.relativePath) ||
    left.identityPath.localeCompare(right.identityPath)
  );
}
