/**
 * A compact, editor-neutral representation of the lexical structure in a path.
 *
 * This module intentionally owns no ranking weights or mutable search state. A
 * corpus can build one target per file, then reuse it for every input revision.
 */
export interface StructuredLexicalTarget {
  readonly relativePath: string;
  readonly searchPath: string;
  readonly basename: string;
  readonly searchBasename: string;
  readonly basenameStart: number;
  /** The basename with only its final extension removed. */
  readonly filenameStem: string;
  readonly searchFilenameStem: string;
  /** Every suffix after the first non-leading dot, in left-to-right order. */
  readonly extensionChain: readonly string[];
  readonly pathSegments: readonly string[];
  readonly searchPathSegments: readonly string[];
  readonly words: readonly StructuredWord[];
  readonly basenameWords: readonly StructuredWord[];
  readonly basenameAcronym: string;
  readonly pathAcronym: string;
  readonly pathBoundaryOffsets: Uint32Array;
  /** Word-boundary offsets relative to the beginning of the basename. */
  readonly basenameBoundaryOffsets: Uint32Array;
  readonly roleFlags: number;
}

export interface StructuredWord {
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly segmentIndex: number;
  readonly boundary: StructuredWordBoundary;
  readonly isBasename: boolean;
}

type StructuredWordBoundary = "segment" | "separator" | "camel" | "number";

export const STRUCTURED_FILE_ROLE = {
  test: 1 << 0,
  spec: 1 << 1,
  story: 1 << 2,
  index: 1 << 3,
  generated: 1 << 4,
  declaration: 1 << 5,
  types: 1 << 6,
  implementation: 1 << 7,
} as const;

type StructuredFileRole = (typeof STRUCTURED_FILE_ROLE)[keyof typeof STRUCTURED_FILE_ROLE];

/**
 * Lower tiers are lexically stronger. Integrators should compare this before
 * contextual priors so an unrelated fuzzy hit cannot outrank explicit intent.
 */
export const STRUCTURED_MATCH_TIER = {
  pathExact: 0,
  filenameExact: 1,
  filenameStemExact: 2,
  orderedWords: 3,
  acronym: 4,
  boundaryPrefix: 5,
  substring: 6,
  fuzzy: 7,
} as const;

type StructuredMatchKind = keyof typeof STRUCTURED_MATCH_TIER;
type StructuredMatchTier = (typeof STRUCTURED_MATCH_TIER)[StructuredMatchKind];

type StructuredTokenMatchKind =
  | "pathExact"
  | "filenameExact"
  | "filenameStemExact"
  | "wordExact"
  | "acronym"
  | "wordPrefix"
  | "boundaryPrefix"
  | "substring"
  | "fuzzy";

interface StructuredTokenAlignment {
  readonly token: string;
  readonly kind: StructuredTokenMatchKind;
  readonly tier: StructuredMatchTier;
  /** Half-open offsets into target.relativePath. */
  readonly start: number;
  readonly end: number;
}

interface StructuredLexicalMatch {
  readonly kind: StructuredMatchKind;
  readonly tier: StructuredMatchTier;
  readonly tokenAlignments: readonly StructuredTokenAlignment[];
  /** Unmatched characters between adjacent token alignments. */
  readonly gap: number;
  /** Half-open span covering every token alignment. */
  readonly start: number;
  readonly end: number;
}

interface TokenOccurrence extends StructuredTokenAlignment {}

interface AlignmentState {
  readonly worstTier: StructuredMatchTier;
  readonly tierSum: number;
  readonly gap: number;
  readonly start: number;
  readonly previousIndex: number;
}

const ROLE_WORD_FLAGS: Readonly<Record<string, number>> = {
  codegen: STRUCTURED_FILE_ROLE.generated,
  d: STRUCTURED_FILE_ROLE.declaration,
  gen: STRUCTURED_FILE_ROLE.generated,
  generated: STRUCTURED_FILE_ROLE.generated,
  impl: STRUCTURED_FILE_ROLE.implementation,
  implementation: STRUCTURED_FILE_ROLE.implementation,
  spec: STRUCTURED_FILE_ROLE.spec,
  specs: STRUCTURED_FILE_ROLE.spec,
  stories: STRUCTURED_FILE_ROLE.story,
  story: STRUCTURED_FILE_ROLE.story,
  test: STRUCTURED_FILE_ROLE.test,
  tests: STRUCTURED_FILE_ROLE.test,
  type: STRUCTURED_FILE_ROLE.types,
  types: STRUCTURED_FILE_ROLE.types,
};

export function createStructuredLexicalTarget(relativePath: string): StructuredLexicalTarget {
  const normalizedPath = normalizePath(relativePath);
  const searchPath = normalizedPath.toLowerCase();
  const basenameStart = normalizedPath.lastIndexOf("/") + 1;
  const basename = normalizedPath.slice(basenameStart);
  const searchBasename = searchPath.slice(basenameStart);
  const finalExtensionDot = findFinalExtensionDot(basename);
  const filenameStem = finalExtensionDot < 0 ? basename : basename.slice(0, finalExtensionDot);
  const searchFilenameStem = filenameStem.toLowerCase();
  const extensionChain = collectExtensionChain(searchBasename);
  const pathSegments = normalizedPath.split("/");
  const searchPathSegments = searchPath.split("/");
  const words: StructuredWord[] = [];
  const basenameWords: StructuredWord[] = [];
  let segmentStart = 0;

  for (let segmentIndex = 0; segmentIndex < pathSegments.length; segmentIndex += 1) {
    const segment = pathSegments[segmentIndex];
    appendSegmentWords(
      segment,
      segmentStart,
      segmentIndex,
      segmentIndex === pathSegments.length - 1,
      words,
      basenameWords,
    );
    segmentStart += segment.length + 1;
  }

  const pathBoundaryOffsets = collectBoundaryOffsets(words, 0);
  const basenameBoundaryOffsets = collectBoundaryOffsets(basenameWords, basenameStart);
  const basenameAcronym = collectAcronym(basenameWords);
  const pathAcronym = collectAcronym(words);

  return {
    relativePath: normalizedPath,
    searchPath,
    basename,
    searchBasename,
    basenameStart,
    filenameStem,
    searchFilenameStem,
    extensionChain,
    pathSegments,
    searchPathSegments,
    words,
    basenameWords,
    basenameAcronym,
    pathAcronym,
    pathBoundaryOffsets,
    basenameBoundaryOffsets,
    roleFlags: collectRoleFlags(searchBasename, searchPathSegments, basenameWords),
  };
}

export function hasStructuredFileRole(
  target: StructuredLexicalTarget,
  role: StructuredFileRole,
): boolean {
  return (target.roleFlags & role) !== 0;
}

/**
 * Align query tokens to distinct, monotonically ordered path ranges.
 *
 * The dynamic program considers all useful occurrences instead of greedily
 * taking the first one. Consequently repeated query tokens must consume
 * distinct occurrences and reversed tokens cannot reuse earlier text.
 */
export function matchStructuredLexicalTarget(
  target: StructuredLexicalTarget,
  query: string,
): StructuredLexicalMatch | null {
  const normalizedQuery = normalizeQuery(query);

  if (!normalizedQuery) {
    return null;
  }

  if (target.searchPath === normalizedQuery) {
    return createWholeTargetMatch(
      normalizedQuery,
      "pathExact",
      "pathExact",
      0,
      target.searchPath.length,
    );
  }

  if (target.searchBasename === normalizedQuery) {
    return createWholeTargetMatch(
      normalizedQuery,
      "filenameExact",
      "filenameExact",
      target.basenameStart,
      target.searchPath.length,
    );
  }

  if (target.searchFilenameStem === normalizedQuery) {
    return createWholeTargetMatch(
      normalizedQuery,
      "filenameStemExact",
      "filenameStemExact",
      target.basenameStart,
      target.basenameStart + target.filenameStem.length,
    );
  }

  const tokens = normalizedQuery.split(/\s+/);
  const occurrencesByToken: TokenOccurrence[][] = [];

  for (const token of tokens) {
    const occurrences = collectTokenOccurrences(target, token);

    if (occurrences.length === 0) {
      return null;
    }

    occurrencesByToken.push(occurrences);
  }

  return alignOccurrences(tokens, occurrencesByToken);
}

function createWholeTargetMatch(
  token: string,
  kind: "pathExact" | "filenameExact" | "filenameStemExact",
  matchKind: "pathExact" | "filenameExact" | "filenameStemExact",
  start: number,
  end: number,
): StructuredLexicalMatch {
  const tier = STRUCTURED_MATCH_TIER[kind];

  return {
    kind,
    tier,
    tokenAlignments: [{ token, kind: matchKind, tier, start, end }],
    gap: 0,
    start,
    end,
  };
}

function collectTokenOccurrences(
  target: StructuredLexicalTarget,
  token: string,
): TokenOccurrence[] {
  const occurrences: TokenOccurrence[] = [];

  for (
    let start = target.searchPath.indexOf(token);
    start >= 0;
    start = target.searchPath.indexOf(token, start + 1)
  ) {
    const end = start + token.length;
    const word = findContainingWord(target.words, start, end);
    let kind: StructuredTokenMatchKind;
    let tier: StructuredMatchTier;

    if (word?.start === start && word.end === end) {
      kind = "wordExact";
      tier = STRUCTURED_MATCH_TIER.orderedWords;
    } else if (word?.start === start && end < word.end) {
      kind = "wordPrefix";
      tier = STRUCTURED_MATCH_TIER.boundaryPrefix;
    } else if (isBoundaryOffset(target.pathBoundaryOffsets, start)) {
      kind = "boundaryPrefix";
      tier = STRUCTURED_MATCH_TIER.boundaryPrefix;
    } else {
      kind = "substring";
      tier = STRUCTURED_MATCH_TIER.substring;
    }

    occurrences.push({ token, kind, tier, start, end });
  }

  if (token.length > 1) {
    appendAcronymOccurrences(occurrences, target.basenameWords, token);

    if (target.basenameWords.length !== target.words.length) {
      appendAcronymOccurrences(occurrences, target.words, token);
    }
  }

  appendFuzzyOccurrences(occurrences, target.searchPath, token);
  occurrences.sort(compareOccurrences);

  return removeDuplicateOccurrences(occurrences);
}

function appendAcronymOccurrences(
  occurrences: TokenOccurrence[],
  words: readonly StructuredWord[],
  token: string,
): void {
  if (token.length > words.length) {
    return;
  }

  const finalStartIndex = words.length - token.length;

  for (let wordIndex = 0; wordIndex <= finalStartIndex; wordIndex += 1) {
    let matches = true;

    for (let tokenIndex = 0; tokenIndex < token.length; tokenIndex += 1) {
      if (words[wordIndex + tokenIndex].value.charCodeAt(0) !== token.charCodeAt(tokenIndex)) {
        matches = false;
        break;
      }
    }

    if (!matches) {
      continue;
    }

    const finalWord = words[wordIndex + token.length - 1];

    occurrences.push({
      token,
      kind: "acronym",
      tier: STRUCTURED_MATCH_TIER.acronym,
      start: words[wordIndex].start,
      end: finalWord.start + 1,
    });
  }
}

function appendFuzzyOccurrences(
  occurrences: TokenOccurrence[],
  searchPath: string,
  token: string,
): void {
  if (token.length < 2) {
    return;
  }

  const firstCharacter = token.charCodeAt(0);

  for (let start = 0; start < searchPath.length; start += 1) {
    if (searchPath.charCodeAt(start) !== firstCharacter) {
      continue;
    }

    let cursor = start + 1;
    let tokenIndex = 1;

    while (tokenIndex < token.length) {
      const next = searchPath.indexOf(token[tokenIndex], cursor);

      if (next < 0) {
        break;
      }

      cursor = next + 1;
      tokenIndex += 1;
    }

    if (tokenIndex !== token.length || cursor - start === token.length) {
      continue;
    }

    occurrences.push({
      token,
      kind: "fuzzy",
      tier: STRUCTURED_MATCH_TIER.fuzzy,
      start,
      end: cursor,
    });
  }
}

function alignOccurrences(
  tokens: readonly string[],
  occurrencesByToken: readonly TokenOccurrence[][],
): StructuredLexicalMatch | null {
  const stateRows: Array<Array<AlignmentState | undefined>> = [];
  const firstOccurrences = occurrencesByToken[0];
  const firstStates = firstOccurrences.map<AlignmentState>((occurrence) => ({
    worstTier: occurrence.tier,
    tierSum: occurrence.tier,
    gap: 0,
    start: occurrence.start,
    previousIndex: -1,
  }));
  stateRows.push(firstStates);

  for (let tokenIndex = 1; tokenIndex < tokens.length; tokenIndex += 1) {
    const previousOccurrences = occurrencesByToken[tokenIndex - 1];
    const previousStates = stateRows[tokenIndex - 1];
    const currentOccurrences = occurrencesByToken[tokenIndex];
    const currentStates: Array<AlignmentState | undefined> = [];
    currentStates.length = currentOccurrences.length;

    for (let currentIndex = 0; currentIndex < currentOccurrences.length; currentIndex += 1) {
      const currentOccurrence = currentOccurrences[currentIndex];
      let bestState: AlignmentState | undefined;

      for (let previousIndex = 0; previousIndex < previousOccurrences.length; previousIndex += 1) {
        const previousOccurrence = previousOccurrences[previousIndex];
        const previousState = previousStates[previousIndex];

        if (!previousState || previousOccurrence.end > currentOccurrence.start) {
          continue;
        }

        const candidateState: AlignmentState = {
          worstTier: Math.max(
            previousState.worstTier,
            currentOccurrence.tier,
          ) as StructuredMatchTier,
          tierSum: previousState.tierSum + currentOccurrence.tier,
          gap: previousState.gap + currentOccurrence.start - previousOccurrence.end,
          start: previousState.start,
          previousIndex,
        };

        if (
          !bestState ||
          compareAlignmentStates(candidateState, bestState, currentOccurrence.end) < 0
        ) {
          bestState = candidateState;
        }
      }

      currentStates[currentIndex] = bestState as AlignmentState;
    }

    stateRows.push(currentStates);
  }

  const finalTokenIndex = tokens.length - 1;
  const finalOccurrences = occurrencesByToken[finalTokenIndex];
  const finalStates = stateRows[finalTokenIndex];
  let bestFinalIndex = -1;

  for (let index = 0; index < finalOccurrences.length; index += 1) {
    const state = finalStates[index];

    if (!state) {
      continue;
    }

    if (
      bestFinalIndex < 0 ||
      compareAlignmentStates(
        state,
        finalStates[bestFinalIndex] as AlignmentState,
        finalOccurrences[index].end,
        finalOccurrences[bestFinalIndex].end,
      ) < 0
    ) {
      bestFinalIndex = index;
    }
  }

  if (bestFinalIndex < 0) {
    return null;
  }

  const tokenAlignments: StructuredTokenAlignment[] = [];
  tokenAlignments.length = tokens.length;
  let occurrenceIndex = bestFinalIndex;

  for (let tokenIndex = finalTokenIndex; tokenIndex >= 0; tokenIndex -= 1) {
    tokenAlignments[tokenIndex] = occurrencesByToken[tokenIndex][occurrenceIndex];
    const selectedState = stateRows[tokenIndex][occurrenceIndex];

    if (!selectedState) {
      return null;
    }

    occurrenceIndex = selectedState.previousIndex;
  }

  const finalState = finalStates[bestFinalIndex] as AlignmentState;
  const finalOccurrence = finalOccurrences[bestFinalIndex];
  const kind = classifyAlignedMatch(finalState.worstTier);

  return {
    kind,
    tier: finalState.worstTier,
    tokenAlignments,
    gap: finalState.gap,
    start: finalState.start,
    end: finalOccurrence.end,
  };
}

function compareAlignmentStates(
  left: AlignmentState,
  right: AlignmentState,
  leftEnd: number,
  rightEnd = leftEnd,
): number {
  return (
    left.worstTier - right.worstTier ||
    left.tierSum - right.tierSum ||
    left.gap - right.gap ||
    left.start - right.start ||
    leftEnd - rightEnd ||
    left.previousIndex - right.previousIndex
  );
}

function classifyAlignedMatch(tier: StructuredMatchTier): StructuredMatchKind {
  switch (tier) {
    case STRUCTURED_MATCH_TIER.orderedWords:
      return "orderedWords";
    case STRUCTURED_MATCH_TIER.acronym:
      return "acronym";
    case STRUCTURED_MATCH_TIER.boundaryPrefix:
      return "boundaryPrefix";
    case STRUCTURED_MATCH_TIER.substring:
      return "substring";
    default:
      return "fuzzy";
  }
}

function compareOccurrences(left: TokenOccurrence, right: TokenOccurrence): number {
  return (
    left.start - right.start ||
    left.end - right.end ||
    left.tier - right.tier ||
    left.kind.localeCompare(right.kind)
  );
}

function removeDuplicateOccurrences(
  sortedOccurrences: readonly TokenOccurrence[],
): TokenOccurrence[] {
  const deduplicated: TokenOccurrence[] = [];

  for (const occurrence of sortedOccurrences) {
    const previous = deduplicated[deduplicated.length - 1];

    if (previous?.start === occurrence.start && previous.end === occurrence.end) {
      if (occurrence.tier < previous.tier) {
        deduplicated[deduplicated.length - 1] = occurrence;
      }

      continue;
    }

    deduplicated.push(occurrence);
  }

  return deduplicated;
}

function findContainingWord(
  words: readonly StructuredWord[],
  start: number,
  end: number,
): StructuredWord | undefined {
  for (const word of words) {
    if (word.start > start) {
      return undefined;
    }

    if (word.start === start && end <= word.end) {
      return word;
    }
  }

  return undefined;
}

function appendSegmentWords(
  segment: string,
  segmentStart: number,
  segmentIndex: number,
  isBasename: boolean,
  words: StructuredWord[],
  basenameWords: StructuredWord[],
): void {
  let wordStart = -1;
  let boundary: StructuredWordBoundary = "segment";

  for (let index = 0; index <= segment.length; index += 1) {
    const current = index < segment.length ? segment.charCodeAt(index) : -1;
    const previous = index > 0 ? segment.charCodeAt(index - 1) : -1;
    const next = index + 1 < segment.length ? segment.charCodeAt(index + 1) : -1;
    const currentIsWord = isAsciiLetter(current) || isAsciiDigit(current);

    if (!currentIsWord) {
      if (wordStart >= 0) {
        appendWord(
          segment,
          wordStart,
          index,
          segmentStart,
          segmentIndex,
          boundary,
          isBasename,
          words,
          basenameWords,
        );
        wordStart = -1;
      }

      boundary = "separator";
      continue;
    }

    if (wordStart < 0) {
      wordStart = index;
      continue;
    }

    const transition = classifyWordTransition(previous, current, next);

    if (!transition) {
      continue;
    }

    appendWord(
      segment,
      wordStart,
      index,
      segmentStart,
      segmentIndex,
      boundary,
      isBasename,
      words,
      basenameWords,
    );
    wordStart = index;
    boundary = transition;
  }
}

function appendWord(
  segment: string,
  start: number,
  end: number,
  segmentStart: number,
  segmentIndex: number,
  boundary: StructuredWordBoundary,
  isBasename: boolean,
  words: StructuredWord[],
  basenameWords: StructuredWord[],
): void {
  const word: StructuredWord = {
    value: segment.slice(start, end).toLowerCase(),
    start: segmentStart + start,
    end: segmentStart + end,
    segmentIndex,
    boundary,
    isBasename,
  };

  words.push(word);

  if (isBasename) {
    basenameWords.push(word);
  }
}

function classifyWordTransition(
  previous: number,
  current: number,
  next: number,
): StructuredWordBoundary | undefined {
  if (isAsciiDigit(previous) !== isAsciiDigit(current)) {
    return "number";
  }

  if (isAsciiLower(previous) && isAsciiUpper(current)) {
    return "camel";
  }

  if (isAsciiUpper(previous) && isAsciiUpper(current) && isAsciiLower(next)) {
    return "camel";
  }

  return undefined;
}

function collectBoundaryOffsets(words: readonly StructuredWord[], offset: number): Uint32Array {
  const boundaries = new Uint32Array(words.length);

  for (let index = 0; index < words.length; index += 1) {
    boundaries[index] = words[index].start - offset;
  }

  return boundaries;
}

function collectAcronym(words: readonly StructuredWord[]): string {
  let acronym = "";

  for (const word of words) {
    acronym += word.value[0];
  }

  return acronym;
}

function collectRoleFlags(
  searchBasename: string,
  searchPathSegments: readonly string[],
  basenameWords: readonly StructuredWord[],
): number {
  let roleFlags = 0;

  for (const word of basenameWords) {
    roleFlags |= ROLE_WORD_FLAGS[word.value] ?? 0;
  }

  for (const segment of searchPathSegments) {
    if (segment === "__tests__" || segment === "test" || segment === "tests") {
      roleFlags |= STRUCTURED_FILE_ROLE.test;
    } else if (segment === "__generated__" || segment === "generated") {
      roleFlags |= STRUCTURED_FILE_ROLE.generated;
    } else if (segment === "types" || segment === "typings") {
      roleFlags |= STRUCTURED_FILE_ROLE.types;
    }
  }

  if (basenameWords[0]?.value === "index") {
    roleFlags |= STRUCTURED_FILE_ROLE.index;
  }

  if (
    searchBasename.endsWith(".d.ts") ||
    searchBasename.endsWith(".d.mts") ||
    searchBasename.endsWith(".d.cts")
  ) {
    roleFlags |= STRUCTURED_FILE_ROLE.declaration | STRUCTURED_FILE_ROLE.types;
  }

  return roleFlags;
}

function collectExtensionChain(searchBasename: string): string[] {
  const firstDot = searchBasename.indexOf(".", searchBasename.startsWith(".") ? 1 : 0);

  if (firstDot < 0 || firstDot === searchBasename.length - 1) {
    return [];
  }

  return searchBasename
    .slice(firstDot + 1)
    .split(".")
    .filter((extension) => extension.length > 0);
}

function findFinalExtensionDot(basename: string): number {
  const finalDot = basename.lastIndexOf(".");
  return finalDot <= 0 ? -1 : finalDot;
}

function isBoundaryOffset(boundaries: Uint32Array, offset: number): boolean {
  let low = 0;
  let high = boundaries.length - 1;

  while (low <= high) {
    const middle = (low + high) >>> 1;
    const boundary = boundaries[middle];

    if (boundary === offset) {
      return true;
    }

    if (boundary < offset) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return false;
}

function normalizePath(relativePath: string): string {
  return relativePath.replaceAll("\\", "/").replace(/^\.\/+/, "");
}

function normalizeQuery(query: string): string {
  return query.trim().replaceAll("\\", "/").toLowerCase();
}

function isAsciiDigit(character: number): boolean {
  return character >= 48 && character <= 57;
}

function isAsciiLower(character: number): boolean {
  return character >= 97 && character <= 122;
}

function isAsciiUpper(character: number): boolean {
  return character >= 65 && character <= 90;
}

function isAsciiLetter(character: number): boolean {
  return isAsciiLower(character) || isAsciiUpper(character);
}
