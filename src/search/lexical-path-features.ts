/**
 * Compact filename features that are cheap enough to compute while indexing
 * and reuse on every keypress.
 */
export function stripFinalExtension(searchBasename: string): string {
  const finalDotIndex = searchBasename.lastIndexOf(".");

  return finalDotIndex > 0 ? searchBasename.slice(0, finalDotIndex) : searchBasename;
}

const MODULE_ROLE_SUFFIXES = new Set([
  "d",
  "gen",
  "generated",
  "spec",
  "specs",
  "stories",
  "story",
  "test",
  "tests",
]);

/**
 * Removes conventional role suffixes from an extension-free filename stem.
 *
 * `queryCompiler.test.ts` and `queryCompiler.ts` are usually two views of the
 * same module. Keeping that relationship as a precomputed lexical feature lets
 * explicit selection memory choose the user's preferred counterpart without
 * weakening exact-stem intent for unrelated names such as `content-config.ts`.
 */
export function stripModuleRoleSuffix(searchFilenameStem: string): string {
  let end = searchFilenameStem.length;

  while (end > 0) {
    const separatorIndex = findLastRoleSeparator(searchFilenameStem, end);

    if (separatorIndex <= 0) {
      break;
    }

    const suffix = searchFilenameStem.slice(separatorIndex + 1, end);

    if (!MODULE_ROLE_SUFFIXES.has(suffix)) {
      break;
    }

    end = separatorIndex;
  }

  return searchFilenameStem.slice(0, end);
}

/** A recall-safe presence filter for ASCII letters a-z. */
export function createLetterPresenceMask(value: string): number {
  let mask = 0;

  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index) | 32;

    if (code >= 97 && code <= 122) {
      mask |= 1 << (code - 97);
    }
  }

  return mask;
}

export function createBasenameAcronym(basename: string): string {
  const filenameStem = stripFinalExtension(basename);
  let acronym = "";

  for (let index = 0; index < filenameStem.length; index += 1) {
    if (isBoundary(filenameStem, index) && isAsciiLetterOrDigit(filenameStem.charCodeAt(index))) {
      acronym += filenameStem[index].toLowerCase();
    }
  }

  return acronym;
}

export function findBasenameAcronymMatchIndex(
  basename: string,
  acronym: string,
  token: string,
): number {
  if (token.length < 2 || token.length > acronym.length) {
    return -1;
  }

  const acronymIndex = acronym.indexOf(token);

  if (acronymIndex < 0) {
    return -1;
  }

  let boundaryIndex = 0;

  for (let index = 0; index < basename.length; index += 1) {
    if (!isBoundary(basename, index) || !isAsciiLetterOrDigit(basename.charCodeAt(index))) {
      continue;
    }

    if (boundaryIndex === acronymIndex) {
      return index;
    }

    boundaryIndex += 1;
  }

  return -1;
}

function isBoundary(value: string, index: number): boolean {
  if (index === 0) {
    return true;
  }

  const previous = value[index - 1];
  const current = value[index];
  const next = value[index + 1];

  return (
    isSeparator(previous) ||
    (isAsciiLowerOrDigit(previous) && isAsciiUpper(current)) ||
    (next !== undefined && isAsciiUpper(previous) && isAsciiUpper(current) && isAsciiLower(next))
  );
}

function isSeparator(character: string): boolean {
  return (
    character === "/" ||
    character === "\\" ||
    character === "-" ||
    character === "_" ||
    character === "." ||
    character === " "
  );
}

function isAsciiLetterOrDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiLowerOrDigit(character: string): boolean {
  const code = character.charCodeAt(0);

  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

function isAsciiUpper(character: string): boolean {
  const code = character.charCodeAt(0);

  return code >= 65 && code <= 90;
}

function isAsciiLower(character: string | undefined): boolean {
  if (character === undefined) {
    return false;
  }

  const code = character.charCodeAt(0);

  return code >= 97 && code <= 122;
}

function findLastRoleSeparator(value: string, end: number): number {
  for (let index = end - 1; index >= 0; index -= 1) {
    const character = value[index];

    if (character === "." || character === "-" || character === "_") {
      return index;
    }
  }

  return -1;
}
