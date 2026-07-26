import type { GitignoredVisibility } from "../config/schema";
import type { ScoringPresetId, ScoringPresetOverride } from "../config/scoring-presets";
import type { FileNavigationTarget } from "./file-query";

export const EDITOR_PROTOCOL_VERSION = 1;
export const EDITOR_ENGINE_VERSION = "0.1.0";
export const MAX_PROTOCOL_LINE_BYTES = 1024 * 1024;

export interface EditorWorkspaceFolder {
  readonly name?: string;
  readonly path: string;
}

export interface EditorSearchConfig {
  readonly customScoringPreset?: ScoringPresetOverride;
  readonly excludedDirectories?: readonly string[];
  readonly gitignoredVisibility?: GitignoredVisibility;
  readonly maxFileCount?: number;
  readonly maxVisibleResults?: number;
  readonly scoringPreset?: ScoringPresetId;
}

interface EditorRequestBase {
  readonly id: number;
}

export interface InitializeEditorRequest extends EditorRequestBase {
  readonly config?: EditorSearchConfig;
  readonly protocolVersion: typeof EDITOR_PROTOCOL_VERSION;
  readonly stateDirectory?: string;
  readonly type: "initialize";
  readonly workspaceFolders: readonly EditorWorkspaceFolder[];
}

export interface SearchEditorRequest extends EditorRequestBase {
  readonly activePath?: string;
  readonly openPaths?: readonly string[];
  readonly query: string;
  readonly revision: number;
  readonly type: "search";
}

export interface SelectEditorRequest extends EditorRequestBase {
  readonly identityPath: string;
  readonly query: string;
  readonly revision: number;
  readonly type: "select";
}

export interface RefreshEditorRequest extends EditorRequestBase {
  readonly type: "refresh";
}

export interface ShutdownEditorRequest extends EditorRequestBase {
  readonly type: "shutdown";
}

export type EditorRequest =
  | InitializeEditorRequest
  | RefreshEditorRequest
  | SearchEditorRequest
  | SelectEditorRequest
  | ShutdownEditorRequest;

export interface EditorSearchResultItem {
  readonly absolutePath: string;
  readonly basename: string;
  readonly directory: string;
  readonly identityPath: string;
  readonly relativePath: string;
  readonly rootId: string;
  readonly trackingState: "ignored" | "tracked" | "unknown" | "untracked";
  readonly workspaceFolderName?: string;
}

export interface EditorReadyResponse {
  readonly capabilities: readonly string[];
  readonly engineVersion: typeof EDITOR_ENGINE_VERSION;
  readonly fileCount: number;
  readonly id: number;
  readonly indexRevision: number;
  readonly protocolVersion: typeof EDITOR_PROTOCOL_VERSION;
  readonly type: "ready";
  readonly workspaceFolders: readonly EditorWorkspaceFolder[];
}

export interface EditorResultsResponse {
  readonly durationMs: number;
  readonly id: number;
  readonly indexRevision: number;
  readonly items: readonly EditorSearchResultItem[];
  readonly navigation?: FileNavigationTarget;
  readonly query: string;
  readonly rawQuery: string;
  readonly revision: number;
  readonly type: "results";
}

export interface EditorSelectedResponse {
  readonly id: number;
  readonly type: "selected";
}

export interface EditorStoppedResponse {
  readonly id: number;
  readonly type: "stopped";
}

export interface EditorRefreshedResponse {
  readonly fileCount: number;
  readonly id: number;
  readonly indexRevision: number;
  readonly type: "refreshed";
}

export interface EditorErrorResponse {
  readonly code:
    | "already-initialized"
    | "internal-error"
    | "invalid-request"
    | "not-initialized"
    | "protocol-version";
  readonly id?: number;
  readonly message: string;
  readonly type: "error";
}

export type EditorResponse =
  | EditorErrorResponse
  | EditorReadyResponse
  | EditorRefreshedResponse
  | EditorResultsResponse
  | EditorSelectedResponse
  | EditorStoppedResponse;

export function parseEditorRequest(value: unknown): EditorRequest {
  const record = readRecord(value, "request");
  const id = readNonNegativeSafeInteger(record.id, "request.id");
  const type = readString(record.type, "request.type");

  switch (type) {
    case "initialize":
      return {
        id,
        type,
        protocolVersion: readProtocolVersion(record.protocolVersion),
        workspaceFolders: readWorkspaceFolders(record.workspaceFolders),
        ...(record.stateDirectory === undefined
          ? {}
          : { stateDirectory: readString(record.stateDirectory, "request.stateDirectory") }),
        ...(record.config === undefined ? {} : { config: readSearchConfig(record.config) }),
      };
    case "search":
      return {
        id,
        type,
        query: readBoundedString(record.query, "request.query", 4096),
        revision: readNonNegativeSafeInteger(record.revision, "request.revision"),
        ...(record.activePath === undefined
          ? {}
          : { activePath: readString(record.activePath, "request.activePath") }),
        ...(record.openPaths === undefined
          ? {}
          : {
              openPaths: readStringArray(record.openPaths, "request.openPaths", {
                maxItems: 2048,
                maxLength: 32_768,
              }),
            }),
      };
    case "select":
      return {
        id,
        type,
        identityPath: readBoundedString(record.identityPath, "request.identityPath", 32_768),
        query: readBoundedString(record.query, "request.query", 4096),
        revision: readNonNegativeSafeInteger(record.revision, "request.revision"),
      };
    case "refresh":
    case "shutdown":
      return { id, type };
    default:
      throw new EditorProtocolError(`Unknown request type: ${type}`);
  }
}

export class EditorProtocolError extends Error {}

function readProtocolVersion(value: unknown): typeof EDITOR_PROTOCOL_VERSION {
  if (value !== EDITOR_PROTOCOL_VERSION) {
    throw new EditorProtocolError(
      `Unsupported protocol version: ${String(value)}. Expected ${EDITOR_PROTOCOL_VERSION}.`,
    );
  }

  return EDITOR_PROTOCOL_VERSION;
}

function readWorkspaceFolders(value: unknown): readonly EditorWorkspaceFolder[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    throw new EditorProtocolError("request.workspaceFolders must contain between 1 and 32 items.");
  }

  return Object.freeze(
    value.map((item, index) => {
      const record = readRecord(item, `request.workspaceFolders[${index}]`);
      const folderPath = readBoundedString(
        record.path,
        `request.workspaceFolders[${index}].path`,
        32_768,
      );

      return Object.freeze({
        path: folderPath,
        ...(record.name === undefined
          ? {}
          : {
              name: readBoundedString(record.name, `request.workspaceFolders[${index}].name`, 1024),
            }),
      });
    }),
  );
}

function readSearchConfig(value: unknown): EditorSearchConfig {
  const record = readRecord(value, "request.config");
  const gitignoredVisibility =
    record.gitignoredVisibility === undefined
      ? undefined
      : readString(record.gitignoredVisibility, "request.config.gitignoredVisibility");
  const scoringPreset =
    record.scoringPreset === undefined
      ? undefined
      : readString(record.scoringPreset, "request.config.scoringPreset");

  if (
    gitignoredVisibility !== undefined &&
    gitignoredVisibility !== "show" &&
    gitignoredVisibility !== "auto" &&
    gitignoredVisibility !== "hide"
  ) {
    throw new EditorProtocolError(
      "request.config.gitignoredVisibility must be show, auto, or hide.",
    );
  }

  if (
    scoringPreset !== undefined &&
    scoringPreset !== "balanced" &&
    scoringPreset !== "exact" &&
    scoringPreset !== "recent" &&
    scoringPreset !== "nearby" &&
    scoringPreset !== "fuzzy"
  ) {
    throw new EditorProtocolError(
      "request.config.scoringPreset must be a supported scoring preset.",
    );
  }

  return Object.freeze({
    ...(record.customScoringPreset === undefined
      ? {}
      : {
          customScoringPreset: readRecord(
            record.customScoringPreset,
            "request.config.customScoringPreset",
          ) as ScoringPresetOverride,
        }),
    ...(record.excludedDirectories === undefined
      ? {}
      : {
          excludedDirectories: readStringArray(
            record.excludedDirectories,
            "request.config.excludedDirectories",
            { maxItems: 256, maxLength: 1024 },
          ),
        }),
    ...(gitignoredVisibility === undefined ? {} : { gitignoredVisibility }),
    ...(record.maxFileCount === undefined
      ? {}
      : {
          maxFileCount: readNonNegativeSafeInteger(
            record.maxFileCount,
            "request.config.maxFileCount",
          ),
        }),
    ...(record.maxVisibleResults === undefined
      ? {}
      : {
          maxVisibleResults: Math.min(
            1000,
            readPositiveSafeInteger(record.maxVisibleResults, "request.config.maxVisibleResults"),
          ),
        }),
    ...(scoringPreset === undefined ? {} : { scoringPreset }),
  });
}

function readRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new EditorProtocolError(`${label} must be an object.`);
  }

  return value as Record<string, unknown>;
}

function readString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new EditorProtocolError(`${label} must be a string.`);
  }

  return value;
}

function readBoundedString(value: unknown, label: string, maxLength: number): string {
  const result = readString(value, label);

  if (result.length > maxLength) {
    throw new EditorProtocolError(`${label} exceeds the ${maxLength}-character limit.`);
  }

  return result;
}

function readStringArray(
  value: unknown,
  label: string,
  options: { readonly maxItems: number; readonly maxLength: number },
): readonly string[] {
  if (!Array.isArray(value) || value.length > options.maxItems) {
    throw new EditorProtocolError(`${label} must contain at most ${options.maxItems} strings.`);
  }

  return Object.freeze(
    value.map((item, index) => readBoundedString(item, `${label}[${index}]`, options.maxLength)),
  );
}

function readNonNegativeSafeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new EditorProtocolError(`${label} must be a non-negative safe integer.`);
  }

  return value as number;
}

function readPositiveSafeInteger(value: unknown, label: string): number {
  const result = readNonNegativeSafeInteger(value, label);

  if (result === 0) {
    throw new EditorProtocolError(`${label} must be greater than zero.`);
  }

  return result;
}
