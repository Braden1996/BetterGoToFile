import { describe, expect, test } from "bun:test";
import { readIconDefinitions } from "../src/icons/icon-theme-parser";

describe("readIconDefinitions", () => {
  test("normalizes both image-backed and font-backed definitions", () => {
    const definitions = readIconDefinitions({
      image: {
        iconPath: "./icons/typescript.svg",
      },
      glyph: {
        fontCharacter: "\\E099",
        fontColor: "#519aba",
        fontSize: "150%",
        fontId: "seti",
      },
      unusable: {
        fontColor: "#ffffff",
      },
      multipleCharacters: {
        fontCharacter: "AB",
        fontColor: "#ffffff",
      },
    });

    expect(definitions.get("image")).toEqual({
      iconPath: "./icons/typescript.svg",
      fontCharacter: undefined,
      fontColor: undefined,
      fontSize: undefined,
      fontId: undefined,
    });
    expect(definitions.get("glyph")).toEqual({
      iconPath: undefined,
      fontCharacter: "\uE099",
      fontColor: "#519aba",
      fontSize: "150%",
      fontId: "seti",
    });
    expect(definitions.has("unusable")).toBe(false);
    expect(definitions.has("multipleCharacters")).toBe(false);
  });
});
