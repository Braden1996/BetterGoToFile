import type { Font } from "opentype.js";

const ICON_SIZE = 16;
const MAX_GLYPH_SIZE = 15;
const FONT_SIZE_BASE = 16;
const DEFAULT_FONT_SIZE = 24;
const MIN_FONT_SIZE = 4;
const MAX_FONT_SIZE = 64;

const fontIconCache = new WeakMap<Font, Map<string, string | null>>();

export interface LoadedIconFont {
  readonly font: Font;
  readonly size?: string;
}

export function createFontIconDataUri(
  loadedFont: LoadedIconFont,
  character: string,
  color?: string,
  definitionSize?: string,
): string | undefined {
  const normalizedColor = normalizeFontColor(color);

  if (!character || !normalizedColor) {
    return undefined;
  }

  const fontSize = parseFontSize(definitionSize ?? loadedFont.size);
  let cache = fontIconCache.get(loadedFont.font);

  if (!cache) {
    cache = new Map();
    fontIconCache.set(loadedFont.font, cache);
  }

  const cacheKey = `${character}\0${normalizedColor}\0${fontSize}`;
  const cachedDataUri = cache.get(cacheKey);

  if (cachedDataUri !== undefined) {
    return cachedDataUri ?? undefined;
  }

  const dataUri = renderFontIconDataUri(loadedFont.font, character, normalizedColor, fontSize);
  cache.set(cacheKey, dataUri ?? null);

  return dataUri;
}

function renderFontIconDataUri(
  font: Font,
  character: string,
  color: string,
  initialFontSize: number,
): string | undefined {
  try {
    let fontSize = initialFontSize;
    let path = font.getPath(character, 0, 0, fontSize);
    let bounds = path.getBoundingBox();
    let width = bounds.x2 - bounds.x1;
    let height = bounds.y2 - bounds.y1;

    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return undefined;
    }

    const largestDimension = Math.max(width, height);

    if (largestDimension > MAX_GLYPH_SIZE) {
      fontSize *= MAX_GLYPH_SIZE / largestDimension;
      path = font.getPath(character, 0, 0, fontSize);
      bounds = path.getBoundingBox();
      width = bounds.x2 - bounds.x1;
      height = bounds.y2 - bounds.y1;
    }

    const x = (ICON_SIZE - width) / 2 - bounds.x1;
    const y = (ICON_SIZE - height) / 2 - bounds.y1;
    const centeredPath = font.getPath(character, x, y, fontSize);
    const pathData = centeredPath.toPathData(2);

    if (!pathData) {
      return undefined;
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="${color}" d="${escapeXmlAttribute(pathData)}"/></svg>`;

    return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
  } catch {
    return undefined;
  }
}

function parseFontSize(value: string | undefined): number {
  if (!value) {
    return DEFAULT_FONT_SIZE;
  }

  const parsed = Number.parseFloat(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_FONT_SIZE;
  }

  if (value.trim().endsWith("%")) {
    return clampFontSize((FONT_SIZE_BASE * parsed) / 100);
  }

  return clampFontSize(parsed);
}

function clampFontSize(value: number): number {
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, value));
}

function normalizeFontColor(value: string | undefined): string | undefined {
  const color = value?.trim();

  if (
    color &&
    (/^#[\da-f]{3,8}$/i.test(color) ||
      /^[a-z]+$/i.test(color) ||
      /^(?:rgb|hsl)a?\([\d.,%+\-\s]+\)$/i.test(color))
  ) {
    return color;
  }

  return undefined;
}

function escapeXmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}
