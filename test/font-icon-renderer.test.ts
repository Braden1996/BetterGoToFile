import { describe, expect, test } from "bun:test";
import type { Font } from "opentype.js";
import { createFontIconDataUri } from "../src/icons/font-icon-renderer";

describe("createFontIconDataUri", () => {
  test("centers a theme font glyph in a compact SVG", () => {
    const calls: Array<{ readonly x: number; readonly y: number; readonly size: number }> = [];
    const font = {
      getPath: (_character: string, x: number, y: number, size: number) => {
        calls.push({ x, y, size });

        return {
          getBoundingBox: () => ({
            x1: x + 2,
            y1: y - 10,
            x2: x + 14,
            y2: y - 4,
          }),
          toPathData: () => `M${x + 2} ${y - 10}L${x + 14} ${y - 4}Z`,
        };
      },
    } as unknown as Font;

    const dataUri = createFontIconDataUri({ font, size: "150%" }, "\uE099", "#519aba");
    const svg = decodeSvgDataUri(dataUri);

    expect(createFontIconDataUri({ font, size: "150%" }, "\uE099", "#519aba")).toBe(dataUri);

    expect(calls).toEqual([
      { x: 0, y: 0, size: 24 },
      { x: 0, y: 15, size: 24 },
    ]);
    expect(svg).toContain('<path fill="#519aba"');
    expect(svg).toContain('d="M2 5L14 11Z"');
  });

  test("rejects empty glyphs", () => {
    const font = {
      getPath: () => ({
        getBoundingBox: () => ({ x1: 0, y1: 0, x2: 0, y2: 0 }),
        toPathData: () => "",
      }),
    } as unknown as Font;

    expect(createFontIconDataUri({ font }, "\uE000", "#ffffff")).toBeUndefined();
  });

  test("falls back when a theme glyph has no safe fixed color", () => {
    const font = {
      getPath: (_character: string, x: number, y: number) => ({
        getBoundingBox: () => ({ x1: x, y1: y, x2: x + 8, y2: y + 8 }),
        toPathData: () => "M0 0L8 8Z",
      }),
    } as unknown as Font;

    expect(createFontIconDataUri({ font }, "\uE000")).toBeUndefined();
    expect(createFontIconDataUri({ font }, "\uE000", '" onload="alert(1)')).toBeUndefined();
  });
});

function decodeSvgDataUri(dataUri: string | undefined): string {
  expect(dataUri).toBeDefined();

  const encoded = dataUri?.split(",", 2)[1] ?? "";

  return Buffer.from(encoded, "base64").toString("utf8");
}
