import { describe, expect, test } from "bun:test";
import {
  isBuiltInQuickAccessQuery,
  parseFilePickerQuery,
} from "../src/app/commands/file-picker-query";

describe("file picker query", () => {
  test("keeps ordinary file and path queries unchanged", () => {
    expect(parseFilePickerQuery(" queryCompiler ")).toEqual({
      searchQuery: "queryCompiler",
    });
    expect(parseFilePickerQuery("packages/@scope/button")).toEqual({
      searchQuery: "packages/@scope/button",
    });
  });

  test("separates one-based line and column suffixes", () => {
    expect(parseFilePickerQuery("queryCompiler.ts:42")).toEqual({
      searchQuery: "queryCompiler.ts",
      navigation: {
        kind: "line",
        line: 42,
      },
    });
    expect(parseFilePickerQuery("queryCompiler.ts:42:7")).toEqual({
      searchQuery: "queryCompiler.ts",
      navigation: {
        kind: "line",
        line: 42,
        column: 7,
      },
    });
    expect(parseFilePickerQuery("queryCompiler.ts:0:0")).toEqual({
      searchQuery: "queryCompiler.ts",
      navigation: {
        kind: "line",
        line: 1,
        column: 1,
      },
    });
    expect(parseFilePickerQuery("queryCompiler.ts:")).toEqual({
      searchQuery: "queryCompiler.ts",
    });
    expect(parseFilePickerQuery("queryCompiler.ts:42:")).toEqual({
      searchQuery: "queryCompiler.ts",
      navigation: {
        kind: "line",
        line: 42,
      },
    });
  });

  test("does not reinterpret a bare current-file line query as a file query", () => {
    expect(parseFilePickerQuery(":42")).toEqual({
      searchQuery: ":42",
    });
    expect(isBuiltInQuickAccessQuery(":42")).toBe(true);
  });

  test("separates file and symbol intent without breaking scoped paths", () => {
    expect(parseFilePickerQuery("queryCompiler@compileQuery")).toEqual({
      searchQuery: "queryCompiler",
      navigation: {
        kind: "symbol",
        query: "compileQuery",
      },
    });
    expect(parseFilePickerQuery("packages/@scope/button")).toEqual({
      searchQuery: "packages/@scope/button",
    });
  });

  test("recognizes built-in quick access modes", () => {
    expect(isBuiltInQuickAccessQuery(">Developer: Reload Window")).toBe(true);
    expect(isBuiltInQuickAccessQuery("@compileQuery")).toBe(true);
    expect(isBuiltInQuickAccessQuery("#compileQuery")).toBe(true);
    expect(isBuiltInQuickAccessQuery("queryCompiler")).toBe(false);
  });
});
