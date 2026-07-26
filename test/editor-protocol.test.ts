import { describe, expect, test } from "bun:test";
import {
  EDITOR_PROTOCOL_VERSION,
  EditorProtocolError,
  parseEditorRequest,
} from "../src/core/editor-protocol";
import { SearchResultPublication } from "../src/core/result-publication";

describe("cross-editor protocol", () => {
  test("validates and freezes bounded initialize and search requests", () => {
    const initialize = parseEditorRequest({
      id: 1,
      type: "initialize",
      protocolVersion: EDITOR_PROTOCOL_VERSION,
      workspaceFolders: [{ path: "/workspace", name: "workspace" }],
      config: {
        gitignoredVisibility: "auto",
        maxVisibleResults: 100,
        scoringPreset: "balanced",
      },
    });
    const search = parseEditorRequest({
      id: 2,
      type: "search",
      revision: 4,
      query: "compiler:42",
      activePath: "/workspace/compiler.ts",
      openPaths: ["/workspace/compiler.ts"],
    });

    expect(initialize.type).toBe("initialize");
    expect(
      Object.isFrozen(initialize.type === "initialize" ? initialize.workspaceFolders : undefined),
    ).toBe(true);
    expect(search).toEqual({
      activePath: "/workspace/compiler.ts",
      id: 2,
      openPaths: ["/workspace/compiler.ts"],
      query: "compiler:42",
      revision: 4,
      type: "search",
    });
  });

  test("rejects incompatible versions, invalid revisions, and unbounded arrays", () => {
    expectProtocolError(
      () =>
        parseEditorRequest({
          id: 1,
          type: "initialize",
          protocolVersion: 99,
          workspaceFolders: [{ path: "/workspace" }],
        }),
      "Unsupported protocol version",
    );
    expectProtocolError(
      () =>
        parseEditorRequest({
          id: 2,
          type: "search",
          revision: -1,
          query: "query",
        }),
      "request.revision",
    );
    expectProtocolError(
      () =>
        parseEditorRequest({
          id: 3,
          type: "search",
          revision: 1,
          query: "query",
          openPaths: Array.from({ length: 2049 }, () => "/workspace/file.ts"),
        }),
      "at most 2048",
    );
  });

  test("advances external revisions without allowing duplicate publication", () => {
    const publication = new SearchResultPublication();

    expect(publication.canPublish(0)).toBe(true);
    expect(publication.tryPublish(0)).toBe(true);
    expect(publication.tryPublish(0)).toBe(false);
    expect(publication.advanceToRevision(3)).toBe(true);
    expect(publication.advanceToRevision(2)).toBe(false);
    expect(publication.tryPublish(3)).toBe(true);
    expect(publication.tryPublish(3)).toBe(false);
  });
});

function expectProtocolError(callback: () => unknown, message: string): void {
  let captured: unknown;

  try {
    callback();
  } catch (error) {
    captured = error;
  }

  expect(captured instanceof EditorProtocolError).toBe(true);
  expect(captured instanceof Error ? captured.message : "").toContain(message);
}
