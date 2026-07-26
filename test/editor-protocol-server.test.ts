import { describe, expect, test } from "bun:test";
import {
  EDITOR_ENGINE_VERSION,
  EDITOR_PROTOCOL_VERSION,
  type EditorReadyResponse,
  type EditorRefreshedResponse,
  type EditorResponse,
  type EditorResultsResponse,
  type EditorSelectedResponse,
  type InitializeEditorRequest,
  type SearchEditorRequest,
  type SelectEditorRequest,
} from "../src/core/editor-protocol";
import {
  EditorProtocolServer,
  type EditorSearchServiceContract,
} from "../src/sidecar/editor-protocol-server";

describe("editor protocol server", () => {
  test("coalesces burst input and emits at most one result for each revision", async () => {
    const responses: EditorResponse[] = [];
    const service = new FakeSearchService();
    const server = new EditorProtocolServer({
      onResponse: (response) => responses.push(response),
      service,
    });

    server.acceptLine(
      JSON.stringify({
        id: 1,
        type: "initialize",
        protocolVersion: EDITOR_PROTOCOL_VERSION,
        workspaceFolders: [{ path: "/workspace" }],
      }),
    );
    await eventually(() => responses.some((response) => response.type === "ready"));

    server.acceptLine(JSON.stringify({ id: 2, type: "search", revision: 1, query: "a" }));
    server.acceptLine(JSON.stringify({ id: 3, type: "search", revision: 2, query: "ab" }));
    await eventually(() => responses.some((response) => response.type === "results"));

    expect(service.searchedRevisions).toEqual([2]);
    expect(
      responses.filter((response) => response.type === "results").map(({ revision }) => revision),
    ).toEqual([2]);

    server.acceptLine(JSON.stringify({ id: 4, type: "search", revision: 2, query: "ab" }));

    expect(responses.filter((response) => response.type === "results").length).toBe(1);
    expect(responses.at(-1)).toEqual({
      code: "invalid-request",
      id: 4,
      message: "Search revision 2 has already published.",
      type: "error",
    });

    server.acceptLine(JSON.stringify({ id: 5, type: "search", revision: 1, query: "a" }));
    expect(responses.at(-1)).toEqual({
      code: "invalid-request",
      id: 5,
      message: "Search revision 1 has been superseded.",
      type: "error",
    });

    await server.stop();
  });

  test("does not publish readiness or queued results after being stopped", async () => {
    const responses: EditorResponse[] = [];
    const initialization = createDeferred<EditorReadyResponse>();
    const service = new DelayedSearchService(initialization.promise);
    const server = new EditorProtocolServer({
      onResponse: (response) => responses.push(response),
      service,
    });
    const request = {
      id: 1,
      type: "initialize",
      protocolVersion: EDITOR_PROTOCOL_VERSION,
      workspaceFolders: [{ path: "/workspace" }],
    } satisfies InitializeEditorRequest;

    server.acceptLine(JSON.stringify(request));
    server.acceptLine(JSON.stringify({ id: 2, type: "search", revision: 0, query: "" }));
    await server.stop();
    initialization.resolve(createReadyResponse(request));
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(responses).toEqual([]);
    expect(service.searchedRevisions).toEqual([]);
  });

  test("turns malformed input into bounded errors without crashing", () => {
    const responses: EditorResponse[] = [];
    const server = new EditorProtocolServer({
      onResponse: (response) => responses.push(response),
      service: new FakeSearchService(),
    });

    server.acceptLine("{");
    server.acceptLine(JSON.stringify({ id: 8, type: "unknown" }));

    expect(responses).toEqual([
      {
        code: "invalid-request",
        message: "Request is not valid JSON.",
        type: "error",
      },
      {
        code: "invalid-request",
        id: 8,
        message: "Unknown request type: unknown",
        type: "error",
      },
    ]);
  });

  test("clears queued searches after initialization fails", async () => {
    const responses: EditorResponse[] = [];
    const service = new FailingSearchService();
    const server = new EditorProtocolServer({
      onResponse: (response) => responses.push(response),
      service,
    });

    server.acceptLine(
      JSON.stringify({
        id: 1,
        type: "initialize",
        protocolVersion: EDITOR_PROTOCOL_VERSION,
        workspaceFolders: [{ path: "/missing" }],
      }),
    );
    server.acceptLine(JSON.stringify({ id: 2, type: "search", revision: 0, query: "query" }));

    await eventually(() => responses.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(responses).toEqual([
      {
        code: "internal-error",
        id: 1,
        message: "fixture initialization failure",
        type: "error",
      },
    ]);
    expect(service.searchedRevisions).toEqual([]);
    await server.stop();
  });
});

class FakeSearchService implements EditorSearchServiceContract {
  initialized = false;
  readonly searchedRevisions: number[] = [];

  async initialize(request: InitializeEditorRequest): Promise<EditorReadyResponse> {
    this.initialized = true;

    return {
      capabilities: [],
      engineVersion: EDITOR_ENGINE_VERSION,
      fileCount: 1,
      id: request.id,
      indexRevision: 1,
      protocolVersion: EDITOR_PROTOCOL_VERSION,
      type: "ready",
      workspaceFolders: request.workspaceFolders,
    };
  }

  search(request: SearchEditorRequest): EditorResultsResponse {
    this.searchedRevisions.push(request.revision);

    return {
      durationMs: 1,
      id: request.id,
      indexRevision: 1,
      items: [],
      query: request.query,
      rawQuery: request.query,
      revision: request.revision,
      type: "results",
    };
  }

  recordSelection(request: SelectEditorRequest): EditorSelectedResponse {
    return { id: request.id, type: "selected" };
  }

  async refresh(id: number): Promise<EditorRefreshedResponse> {
    return { fileCount: 1, id, indexRevision: 2, type: "refreshed" };
  }

  async dispose(): Promise<void> {}
}

class FailingSearchService extends FakeSearchService {
  override async initialize(_request: InitializeEditorRequest): Promise<EditorReadyResponse> {
    throw new Error("fixture initialization failure");
  }
}

class DelayedSearchService extends FakeSearchService {
  constructor(private readonly initialization: Promise<EditorReadyResponse>) {
    super();
  }

  override async initialize(_request: InitializeEditorRequest): Promise<EditorReadyResponse> {
    const response = await this.initialization;

    this.initialized = true;
    return response;
  }
}

function createReadyResponse(request: InitializeEditorRequest): EditorReadyResponse {
  return {
    capabilities: [],
    engineVersion: EDITOR_ENGINE_VERSION,
    fileCount: 1,
    id: request.id,
    indexRevision: 1,
    protocolVersion: EDITOR_PROTOCOL_VERSION,
    type: "ready",
    workspaceFolders: request.workspaceFolders,
  };
}

function createDeferred<Value>(): {
  readonly promise: Promise<Value>;
  readonly resolve: (value: Value) => void;
} {
  let resolvePromise: ((value: Value) => void) | undefined;
  const promise = new Promise<Value>((resolve) => {
    resolvePromise = resolve;
  });

  return {
    promise,
    resolve: (value) => resolvePromise?.(value),
  };
}

async function eventually(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;

  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for protocol response.");
    }

    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
