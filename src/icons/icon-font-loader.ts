import * as path from "node:path";
import * as vscode from "vscode";
import type { Font } from "opentype.js";
import type { LoadedIconFont } from "./font-icon-renderer";
import { resolveRelativeUriFromFile } from "./icon-uri";
import { normalizeOptionalString } from "./icon-theme-parser";
import type { IconThemeFontDefinition, IconThemeFontSource } from "./types";

export interface LoadedIconFontSet {
  readonly byId: ReadonlyMap<string, LoadedIconFont>;
  readonly defaultId?: string;
}

const parsedFontByUri = new Map<string, Promise<Font>>();
let openTypeModulePromise: Promise<typeof import("opentype.js")> | undefined;

export async function loadIconThemeFonts(
  themeUri: vscode.Uri,
  definitions: readonly IconThemeFontDefinition[] | undefined,
  log?: (message: string) => void,
): Promise<LoadedIconFontSet> {
  if (!definitions?.length) {
    return { byId: new Map() };
  }

  const loadedFonts = new Map<string, LoadedIconFont>();
  const defaultSize = normalizeOptionalString(definitions[0]?.size) ?? "150%";
  let defaultId: string | undefined;

  for (const definition of definitions) {
    const id = normalizeOptionalString(definition?.id);

    if (!id) {
      continue;
    }

    defaultId ??= id;

    if (!Array.isArray(definition.src)) {
      continue;
    }

    for (const source of definition.src) {
      if (!isSupportedFontSource(source)) {
        continue;
      }

      const fontUri = resolveRelativeUriFromFile(themeUri, source.path);

      try {
        const font = await loadParsedFont(fontUri);

        loadedFonts.set(id, {
          font,
          size: normalizeOptionalString(definition.size) ?? defaultSize,
        });
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        log?.(`Could not load icon font '${id}' from ${fontUri.toString(true)}: ${message}`);
      }
    }
  }

  if (loadedFonts.size) {
    log?.(`Loaded ${loadedFonts.size.toLocaleString("en-US")} icon font(s).`);
  }

  return {
    byId: loadedFonts,
    defaultId,
  };
}

function loadParsedFont(fontUri: vscode.Uri): Promise<Font> {
  const cacheKey = fontUri.toString(true);
  const cachedFont = parsedFontByUri.get(cacheKey);

  if (cachedFont) {
    return cachedFont;
  }

  openTypeModulePromise ??= import("opentype.js");
  const pendingFont = Promise.all([
    openTypeModulePromise,
    vscode.workspace.fs.readFile(fontUri),
  ]).then(([{ parse }, content]) => parse(Uint8Array.from(content).buffer));

  parsedFontByUri.set(cacheKey, pendingFont);
  void pendingFont.catch(() => {
    if (parsedFontByUri.get(cacheKey) === pendingFont) {
      parsedFontByUri.delete(cacheKey);
    }
  });

  return pendingFont;
}

function isSupportedFontSource(
  source: IconThemeFontSource | undefined,
): source is IconThemeFontSource & { readonly path: string } {
  const sourcePath = normalizeOptionalString(source?.path);

  if (!sourcePath) {
    return false;
  }

  const format = normalizeOptionalString(source?.format)?.toLowerCase();
  const extension = path.extname(sourcePath).toLowerCase();

  return (
    format === "woff" ||
    format === "truetype" ||
    format === "opentype" ||
    extension === ".woff" ||
    extension === ".ttf" ||
    extension === ".otf"
  );
}
