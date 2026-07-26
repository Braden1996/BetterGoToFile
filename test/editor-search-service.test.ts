import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { EDITOR_PROTOCOL_VERSION } from "../src/core/editor-protocol";
import { EditorSearchService } from "../src/sidecar/editor-search-service";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("local editor search service", () => {
  test("indexes once, searches repeatedly, parses navigation, and learns selections", async () => {
    const workspacePath = await createWorkspace();
    const stateDirectory = await mkdtemp(path.join(tmpdir(), "better-go-to-file-state-"));
    const service = new EditorSearchService();

    temporaryDirectories.push(stateDirectory);
    const ready = await service.initialize({
      id: 1,
      protocolVersion: EDITOR_PROTOCOL_VERSION,
      stateDirectory,
      type: "initialize",
      workspaceFolders: [{ name: "fixture", path: workspacePath }],
    });
    const first = service.search({
      id: 2,
      query: "queryCompiler:42:7",
      revision: 0,
      type: "search",
    });

    expect(ready.fileCount).toBe(3);
    expect(first.navigation).toEqual({ column: 7, kind: "line", line: 42 });
    expect(first.items[0]?.relativePath).toBe("src/queryCompiler.ts");

    const selected = first.items[1];

    expect(selected).toBeDefined();
    service.recordSelection({
      id: 3,
      identityPath: selected?.identityPath ?? "",
      query: first.query,
      revision: first.revision,
      type: "select",
    });
    const learned = service.search({
      id: 4,
      query: "queryCompiler",
      revision: 1,
      type: "search",
    });

    expect(learned.items[0]?.identityPath).toBe(selected?.identityPath);
    await service.dispose();
  });

  test("keeps duplicate relative paths distinct across workspace roots", async () => {
    const firstWorkspace = await createWorkspace();
    const secondWorkspace = await createWorkspace();
    const service = new EditorSearchService();

    await service.initialize({
      id: 1,
      protocolVersion: EDITOR_PROTOCOL_VERSION,
      type: "initialize",
      workspaceFolders: [
        { name: "first", path: firstWorkspace },
        { name: "second", path: secondWorkspace },
      ],
    });
    const result = service.search({
      id: 2,
      query: "queryCompiler.ts",
      revision: 0,
      type: "search",
    });
    const duplicateFiles = result.items.filter(
      ({ relativePath }) => relativePath === "src/queryCompiler.ts",
    );

    expect(duplicateFiles.length).toBe(2);
    expect(new Set(duplicateFiles.map(({ identityPath }) => identityPath)).size).toBe(2);
    expect(new Set(duplicateFiles.map(({ rootId }) => rootId)).size).toBe(2);
    await service.dispose();
  });
});

async function createWorkspace(): Promise<string> {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "better-go-to-file-workspace-"));

  temporaryDirectories.push(workspacePath);
  await mkdir(path.join(workspacePath, "src"), { recursive: true });
  await mkdir(path.join(workspacePath, "test"), { recursive: true });
  await writeFile(path.join(workspacePath, "package.json"), "{}");
  await writeFile(path.join(workspacePath, "src", "queryCompiler.ts"), "export {};\n");
  await writeFile(path.join(workspacePath, "test", "queryCompiler.test.ts"), "export {};\n");
  return workspacePath;
}
