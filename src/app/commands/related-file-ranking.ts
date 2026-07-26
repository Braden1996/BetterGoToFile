import * as path from "node:path";
import type { FileEntry } from "../../workspace";

const DEFAULT_RELATED_FILE_LIMIT = 50;
const DEFAULT_COUNTERPART_LIMIT = 30;
const MAX_IMPORT_SCAN_CHARACTERS = 1_000_000;
const MAX_MODULE_SPECIFIERS = 256;
const GENERIC_LOGICAL_STEMS = new Set([
  "app",
  "config",
  "constants",
  "helpers",
  "index",
  "main",
  "mod",
  "types",
  "utils",
]);
const ROLE_SUFFIX_TOKENS = new Set([
  "codegen",
  "component",
  "contract",
  "controller",
  "d",
  "declaration",
  "gen",
  "generated",
  "handler",
  "impl",
  "implementation",
  "interface",
  "interfaces",
  "migration",
  "migrations",
  "model",
  "repository",
  "resolver",
  "route",
  "routes",
  "router",
  "schema",
  "service",
  "services",
  "spec",
  "stories",
  "story",
  "test",
  "type",
  "types",
]);

type FileRole =
  | "contract"
  | "declaration"
  | "generated"
  | "implementation"
  | "migration"
  | "router"
  | "schema"
  | "service"
  | "source"
  | "story"
  | "test"
  | "types";

interface RelatedFileCandidate {
  readonly entry: FileEntry;
  readonly reasons: readonly string[];
  readonly score: number;
}

interface CounterpartFileCandidate extends RelatedFileCandidate {
  readonly confidence: "high" | "medium";
}

interface FileSignals {
  readonly directorySegments: readonly string[];
  readonly extension: string;
  readonly logicalStem: string;
  readonly nameTokens: ReadonlySet<string>;
  readonly role: FileRole;
}

interface ImportPathIndex {
  readonly exactIdentityPathsByPath: ReadonlyMap<string, ReadonlySet<string>>;
  readonly identityPathsByLastSegment: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pathsByIdentity: ReadonlyMap<string, readonly string[]>;
}

interface RelatedFileSnapshotIndex {
  readonly entriesByIdentity: ReadonlyMap<string, FileEntry>;
  readonly identityPathsByDirectory: ReadonlyMap<string, ReadonlySet<string>>;
  readonly identityPathsByLogicalStem: ReadonlyMap<string, ReadonlySet<string>>;
  readonly identityPathsByNameToken: ReadonlyMap<string, ReadonlySet<string>>;
  readonly identityPathsByPackageRole: ReadonlyMap<string, ReadonlySet<string>>;
  readonly importPathsByWorkspace: ReadonlyMap<string, ImportPathIndex>;
  readonly signalsByIdentity: ReadonlyMap<string, FileSignals>;
}

interface CounterpartScore {
  readonly confidence: "high" | "medium";
  readonly reasons: readonly string[];
  readonly score: number;
}

interface RelatedFileCochangeSignal {
  readonly commitCount: number;
  readonly score: number;
}

interface RankRelatedFilesOptions {
  readonly cochangeSignals?: ReadonlyMap<string, RelatedFileCochangeSignal>;
  readonly importSpecifiers?: readonly string[];
  readonly limit?: number;
}

const relatedFileSnapshotIndexCache = new WeakMap<readonly FileEntry[], RelatedFileSnapshotIndex>();

/**
 * Rank a frozen entry snapshot using structural signals that are cheap enough
 * to calculate when the command is invoked. No live index state is retained,
 * so a visible picker cannot reshuffle under the user's cursor.
 */
export function rankRelatedFiles(
  activeEntry: FileEntry,
  entries: readonly FileEntry[],
  options: RankRelatedFilesOptions = {},
): readonly RelatedFileCandidate[] {
  const limit = normalizeLimit(options.limit, DEFAULT_RELATED_FILE_LIMIT);

  if (limit === 0) {
    return [];
  }

  const index = getRelatedFileSnapshotIndex(entries);
  const activeSignals = index.signalsByIdentity.get(activeEntry.identityPath);

  if (!activeSignals) {
    return [];
  }

  const importedIdentityPaths = resolveImportedIdentityPaths(
    activeEntry,
    index,
    options.importSpecifiers ?? [],
  );
  const candidateIdentityPaths = collectCandidateIdentityPaths(
    activeEntry,
    activeSignals,
    index,
    importedIdentityPaths,
    options.cochangeSignals,
  );
  const ranked: RelatedFileCandidate[] = [];

  for (const identityPath of candidateIdentityPaths) {
    const entry = index.entriesByIdentity.get(identityPath);

    if (!entry) {
      continue;
    }

    if (entry.identityPath === activeEntry.identityPath || !isInSameWorkspace(activeEntry, entry)) {
      continue;
    }

    const candidateSignals = index.signalsByIdentity.get(entry.identityPath);

    if (!candidateSignals) {
      continue;
    }

    const counterpart = scoreCounterpart(activeEntry, activeSignals, entry, candidateSignals);
    const cochangeSignal = options.cochangeSignals?.get(entry.identityPath);
    const reasons: string[] = [];
    let score = 0;
    let hasStrongSignal = false;

    if (importedIdentityPaths.has(entry.identityPath)) {
      score += 2_500;
      reasons.push("imported by the active file");
      hasStrongSignal = true;
    }

    if (cochangeSignal && cochangeSignal.score > 0) {
      score +=
        Math.round(900 * cochangeSignal.score) + Math.min(200, cochangeSignal.commitCount * 10);
      reasons.push(
        `changed together in ${cochangeSignal.commitCount.toLocaleString("en-US")} ${
          cochangeSignal.commitCount === 1 ? "commit" : "commits"
        }`,
      );
      hasStrongSignal = true;
    }

    if (counterpart) {
      score += counterpart.score;
      reasons.push(...counterpart.reasons);
      hasStrongSignal = true;
    }

    if (
      activeSignals.logicalStem &&
      activeSignals.logicalStem === candidateSignals.logicalStem &&
      !GENERIC_LOGICAL_STEMS.has(activeSignals.logicalStem)
    ) {
      score += 500;
      addUnique(reasons, "same file family");
      hasStrongSignal = true;
    }

    if (entry.directory === activeEntry.directory) {
      score += 180;
      reasons.push("same directory");
      hasStrongSignal = true;
    }

    const sharedDirectoryDepth = countSharedPrefixSegments(
      activeSignals.directorySegments,
      candidateSignals.directorySegments,
    );

    if (sharedDirectoryDepth > 0) {
      score += Math.min(140, sharedDirectoryDepth * 28);
      addUnique(reasons, "nearby path");
    }

    if (
      activeEntry.packageRootIdentity &&
      activeEntry.packageRootIdentity === entry.packageRootIdentity
    ) {
      score += 100;
      addUnique(reasons, "same package");
    }

    const nameSimilarity = computeTokenSimilarity(
      activeSignals.nameTokens,
      candidateSignals.nameTokens,
    );

    if (nameSimilarity > 0) {
      score += Math.round(nameSimilarity * 160);

      if (nameSimilarity >= 0.5) {
        addUnique(reasons, "similar name");
        hasStrongSignal = true;
      }
    }

    if (!hasStrongSignal || score < 180) {
      continue;
    }

    insertBoundedCandidate(ranked, { entry, reasons, score }, limit);
  }

  return ranked;
}

/**
 * Find conventional implementation/test, component/story, source/generated,
 * router/service, schema/migration, and contract/implementation pairs.
 */
export function rankCounterpartFiles(
  activeEntry: FileEntry,
  entries: readonly FileEntry[],
  limit = DEFAULT_COUNTERPART_LIMIT,
): readonly CounterpartFileCandidate[] {
  const normalizedLimit = normalizeLimit(limit, DEFAULT_COUNTERPART_LIMIT);

  if (normalizedLimit === 0) {
    return [];
  }

  const index = getRelatedFileSnapshotIndex(entries);
  const activeSignals = index.signalsByIdentity.get(activeEntry.identityPath);

  if (!activeSignals) {
    return [];
  }

  const candidateIdentityPaths = collectCandidateIdentityPaths(activeEntry, activeSignals, index);
  const ranked: CounterpartFileCandidate[] = [];

  for (const identityPath of candidateIdentityPaths) {
    const entry = index.entriesByIdentity.get(identityPath);

    if (!entry) {
      continue;
    }

    if (entry.identityPath === activeEntry.identityPath || !isInSameWorkspace(activeEntry, entry)) {
      continue;
    }

    const candidateSignals = index.signalsByIdentity.get(entry.identityPath);

    if (!candidateSignals) {
      continue;
    }

    const counterpart = scoreCounterpart(activeEntry, activeSignals, entry, candidateSignals);

    if (!counterpart) {
      continue;
    }

    insertBoundedCandidate(
      ranked,
      {
        entry,
        confidence: counterpart.confidence,
        reasons: counterpart.reasons,
        score: counterpart.score,
      },
      normalizedLimit,
    );
  }

  return ranked;
}

export function extractModuleSpecifiers(documentText: string): readonly string[] {
  const matches: { readonly index: number; readonly specifier: string }[] = [];
  const boundedDocumentText = documentText.slice(0, MAX_IMPORT_SCAN_CHARACTERS);
  const patterns = [
    /\b(?:import|export)\s+[^;\n]*?\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];

  for (const pattern of patterns) {
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(boundedDocumentText)) !== null) {
      const specifier = match[1]?.trim();

      if (specifier) {
        matches.push({
          index: match.index,
          specifier,
        });
      }
    }
  }

  matches.sort(
    (left, right) => left.index - right.index || left.specifier.localeCompare(right.specifier),
  );

  return [...new Set(matches.map(({ specifier }) => specifier))].slice(0, MAX_MODULE_SPECIFIERS);
}

export function formatRelatedFileReasons(reasons: readonly string[]): string | undefined {
  return reasons.length > 0 ? reasons.slice(0, 3).join(" · ") : undefined;
}

function scoreCounterpart(
  activeEntry: FileEntry,
  active: FileSignals,
  candidateEntry: FileEntry,
  candidate: FileSignals,
): CounterpartScore | undefined {
  const reasons: string[] = [];
  const rolesAreComplementary = areComplementaryRoles(active.role, candidate.role);
  const sameLogicalStem =
    active.logicalStem.length > 0 && active.logicalStem === candidate.logicalStem;
  const genericStem = GENERIC_LOGICAL_STEMS.has(active.logicalStem);
  const sameDirectory = activeEntry.directory === candidateEntry.directory;
  const samePackage =
    activeEntry.packageRootIdentity !== undefined &&
    activeEntry.packageRootIdentity === candidateEntry.packageRootIdentity;
  const sharedDirectoryDepth = countSharedPrefixSegments(
    active.directorySegments,
    candidate.directorySegments,
  );
  const nameSimilarity = computeTokenSimilarity(active.nameTokens, candidate.nameTokens);
  let score = 0;

  if (rolesAreComplementary) {
    score += 420;
    reasons.push(formatRolePair(active.role, candidate.role));
  }

  if (sameLogicalStem) {
    score += genericStem ? 160 : 620;
    reasons.push("matching stem");
  } else if (nameSimilarity >= 0.5) {
    score += Math.round(nameSimilarity * 260);
    reasons.push("matching name");
  }

  if (sameDirectory) {
    score += 180;
    reasons.push("same directory");
  } else if (sharedDirectoryDepth > 0) {
    score += Math.min(120, sharedDirectoryDepth * 30);
    reasons.push("nearby path");
  }

  if (samePackage) {
    score += 90;
    reasons.push("same package");
  }

  if (active.extension && active.extension === candidate.extension) {
    score += 30;
  }

  const isStrongNamePair = sameLogicalStem && (!genericStem || sameDirectory);
  const allowsPackageLevelPair =
    (active.role === "schema" && candidate.role === "migration") ||
    (active.role === "migration" && candidate.role === "schema");
  const isStrongRolePair =
    rolesAreComplementary &&
    (sameLogicalStem || nameSimilarity >= 0.5 || (allowsPackageLevelPair && samePackage));

  if (!isStrongNamePair && !isStrongRolePair) {
    return undefined;
  }

  if (score < 500) {
    return undefined;
  }

  return {
    confidence:
      sameLogicalStem && rolesAreComplementary && (sameDirectory || samePackage)
        ? "high"
        : "medium",
    reasons,
    score,
  };
}

function collectFileSignals(entry: FileEntry): FileSignals {
  const basenameWithoutExtension = stripFileExtension(entry.basename);
  const rawNameTokens = tokenizeName(basenameWithoutExtension);
  const role = classifyFileRole(entry, rawNameTokens);
  const logicalTokens = stripRoleSuffixTokens(rawNameTokens);

  return {
    directorySegments: splitPath(entry.directory),
    extension: getFileExtension(entry.basename),
    logicalStem: logicalTokens.join("-"),
    nameTokens: new Set(logicalTokens),
    role,
  };
}

function classifyFileRole(entry: FileEntry, nameTokens: readonly string[]): FileRole {
  const pathSegments = splitPath(entry.relativePath.toLowerCase());
  const pathTokens = new Set(pathSegments.flatMap(tokenizeName));
  const tokenSet = new Set([...pathTokens, ...nameTokens]);
  const lowerBasename = entry.basename.toLowerCase();

  if (
    tokenSet.has("test") ||
    tokenSet.has("tests") ||
    tokenSet.has("spec") ||
    pathSegments.includes("__tests__")
  ) {
    return "test";
  }

  if (tokenSet.has("stories") || tokenSet.has("story") || tokenSet.has("storybook")) {
    return "story";
  }

  if (lowerBasename.endsWith(".d.ts") || tokenSet.has("declaration")) {
    return "declaration";
  }

  if (
    tokenSet.has("generated") ||
    tokenSet.has("codegen") ||
    pathSegments.some((segment) => segment === "generated" || segment === "__generated__")
  ) {
    return "generated";
  }

  if (tokenSet.has("migration") || tokenSet.has("migrations")) {
    return "migration";
  }

  if (tokenSet.has("router") || tokenSet.has("route") || tokenSet.has("routes")) {
    return "router";
  }

  if (tokenSet.has("service") || tokenSet.has("services")) {
    return "service";
  }

  if (tokenSet.has("schema")) {
    return "schema";
  }

  if (tokenSet.has("contract") || tokenSet.has("contracts")) {
    return "contract";
  }

  if (tokenSet.has("implementation") || tokenSet.has("impl")) {
    return "implementation";
  }

  if (
    tokenSet.has("types") ||
    tokenSet.has("interfaces") ||
    pathSegments.some((segment) => segment === "types")
  ) {
    return "types";
  }

  return "source";
}

function areComplementaryRoles(left: FileRole, right: FileRole): boolean {
  if (left === right) {
    return false;
  }

  const pair = [left, right].sort().join(":");

  return COMPLEMENTARY_ROLE_PAIRS.has(pair);
}

const COMPLEMENTARY_ROLE_PAIRS = new Set(
  [
    ["contract", "implementation"],
    ["contract", "source"],
    ["declaration", "source"],
    ["generated", "source"],
    ["implementation", "test"],
    ["migration", "schema"],
    ["router", "service"],
    ["source", "story"],
    ["source", "test"],
    ["source", "types"],
  ].map((roles) => roles.sort().join(":")),
);

function formatRolePair(left: FileRole, right: FileRole): string {
  return `${formatRole(left)} ↔ ${formatRole(right)}`;
}

function formatRole(role: FileRole): string {
  return role === "source" ? "implementation" : role;
}

function resolveImportedIdentityPaths(
  activeEntry: FileEntry,
  index: RelatedFileSnapshotIndex,
  importSpecifiers: readonly string[],
): ReadonlySet<string> {
  const targets = importSpecifiers
    .slice(0, MAX_MODULE_SPECIFIERS)
    .map((specifier) => createImportTarget(activeEntry, specifier))
    .filter(isDefined);

  if (!targets.length) {
    return new Set();
  }

  const importedIdentityPaths = new Set<string>();
  const importPathIndex = index.importPathsByWorkspace.get(getWorkspaceKey(activeEntry));

  if (!importPathIndex) {
    return importedIdentityPaths;
  }

  for (const target of targets) {
    const matches =
      target.kind === "exact"
        ? importPathIndex.exactIdentityPathsByPath.get(target.path)
        : findSuffixIdentityPaths(importPathIndex, target.path);

    for (const identityPath of matches ?? []) {
      if (identityPath !== activeEntry.identityPath) {
        importedIdentityPaths.add(identityPath);
      }
    }
  }

  return importedIdentityPaths;
}

function getRelatedFileSnapshotIndex(entries: readonly FileEntry[]): RelatedFileSnapshotIndex {
  const cached = relatedFileSnapshotIndexCache.get(entries);

  if (cached) {
    return cached;
  }

  const entriesByIdentity = new Map<string, FileEntry>();
  const signalsByIdentity = new Map<string, FileSignals>();
  const identityPathsByDirectory = new Map<string, Set<string>>();
  const identityPathsByLogicalStem = new Map<string, Set<string>>();
  const identityPathsByNameToken = new Map<string, Set<string>>();
  const identityPathsByPackageRole = new Map<string, Set<string>>();
  const mutableImportPathsByWorkspace = new Map<
    string,
    {
      readonly exactIdentityPathsByPath: Map<string, Set<string>>;
      readonly identityPathsByLastSegment: Map<string, Set<string>>;
      readonly pathsByIdentity: Map<string, readonly string[]>;
    }
  >();

  for (const entry of entries) {
    const identityPath = entry.identityPath;
    const workspaceKey = getWorkspaceKey(entry);
    const signals = collectFileSignals(entry);

    entriesByIdentity.set(identityPath, entry);
    signalsByIdentity.set(identityPath, signals);
    addToMultiMap(
      identityPathsByDirectory,
      createIndexKey(workspaceKey, entry.directory),
      identityPath,
    );

    if (signals.logicalStem) {
      addToMultiMap(
        identityPathsByLogicalStem,
        createIndexKey(workspaceKey, signals.logicalStem),
        identityPath,
      );
    }

    for (const token of signals.nameTokens) {
      addToMultiMap(identityPathsByNameToken, createIndexKey(workspaceKey, token), identityPath);
    }

    if (entry.packageRootIdentity) {
      addToMultiMap(
        identityPathsByPackageRole,
        createIndexKey(workspaceKey, entry.packageRootIdentity, signals.role),
        identityPath,
      );
    }

    const importPathIndex = mutableImportPathsByWorkspace.get(workspaceKey) ?? {
      exactIdentityPathsByPath: new Map<string, Set<string>>(),
      identityPathsByLastSegment: new Map<string, Set<string>>(),
      pathsByIdentity: new Map<string, readonly string[]>(),
    };
    const pathWithoutExtension = stripPathExtension(entry.relativePath.toLowerCase());
    const indexlessPath = pathWithoutExtension.endsWith("/index")
      ? pathWithoutExtension.slice(0, -"/index".length)
      : pathWithoutExtension;

    addToMultiMap(importPathIndex.exactIdentityPathsByPath, pathWithoutExtension, identityPath);
    addToMultiMap(
      importPathIndex.identityPathsByLastSegment,
      path.posix.basename(pathWithoutExtension),
      identityPath,
    );
    const importPaths =
      indexlessPath === pathWithoutExtension
        ? [pathWithoutExtension]
        : [pathWithoutExtension, indexlessPath];

    if (indexlessPath !== pathWithoutExtension) {
      addToMultiMap(importPathIndex.exactIdentityPathsByPath, indexlessPath, identityPath);
      addToMultiMap(
        importPathIndex.identityPathsByLastSegment,
        path.posix.basename(indexlessPath),
        identityPath,
      );
    }

    importPathIndex.pathsByIdentity.set(identityPath, importPaths);
    mutableImportPathsByWorkspace.set(workspaceKey, importPathIndex);
  }

  const index: RelatedFileSnapshotIndex = {
    entriesByIdentity,
    identityPathsByDirectory,
    identityPathsByLogicalStem,
    identityPathsByNameToken,
    identityPathsByPackageRole,
    importPathsByWorkspace: mutableImportPathsByWorkspace,
    signalsByIdentity,
  };

  relatedFileSnapshotIndexCache.set(entries, index);
  return index;
}

function collectCandidateIdentityPaths(
  activeEntry: FileEntry,
  activeSignals: FileSignals,
  index: RelatedFileSnapshotIndex,
  importedIdentityPaths: ReadonlySet<string> = new Set(),
  cochangeSignals?: ReadonlyMap<string, RelatedFileCochangeSignal>,
): ReadonlySet<string> {
  const workspaceKey = getWorkspaceKey(activeEntry);
  const candidateIdentityPaths = new Set<string>();

  addAll(
    candidateIdentityPaths,
    index.identityPathsByDirectory.get(createIndexKey(workspaceKey, activeEntry.directory)),
  );

  if (activeSignals.logicalStem) {
    addAll(
      candidateIdentityPaths,
      index.identityPathsByLogicalStem.get(createIndexKey(workspaceKey, activeSignals.logicalStem)),
    );
  }

  for (const token of activeSignals.nameTokens) {
    addAll(
      candidateIdentityPaths,
      index.identityPathsByNameToken.get(createIndexKey(workspaceKey, token)),
    );
  }

  if (activeEntry.packageRootIdentity) {
    const complementaryPackageRole =
      activeSignals.role === "schema"
        ? "migration"
        : activeSignals.role === "migration"
          ? "schema"
          : undefined;

    if (complementaryPackageRole) {
      addAll(
        candidateIdentityPaths,
        index.identityPathsByPackageRole.get(
          createIndexKey(workspaceKey, activeEntry.packageRootIdentity, complementaryPackageRole),
        ),
      );
    }
  }

  addAll(candidateIdentityPaths, importedIdentityPaths);
  addAll(candidateIdentityPaths, cochangeSignals?.keys());
  candidateIdentityPaths.delete(activeEntry.identityPath);

  return candidateIdentityPaths;
}

function insertBoundedCandidate<T extends RelatedFileCandidate>(
  ranked: T[],
  candidate: T,
  limit: number,
): void {
  let low = 0;
  let high = ranked.length;

  while (low < high) {
    const middle = (low + high) >>> 1;

    if (compareRelatedCandidates(candidate, ranked[middle] as T) < 0) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }

  if (low >= limit) {
    return;
  }

  ranked.splice(low, 0, candidate);

  if (ranked.length > limit) {
    ranked.pop();
  }
}

function findSuffixIdentityPaths(
  index: ImportPathIndex,
  suffixPath: string,
): ReadonlySet<string> | undefined {
  const lastSegment = path.posix.basename(suffixPath);
  const candidates = index.identityPathsByLastSegment.get(lastSegment);

  if (!candidates) {
    return undefined;
  }

  const matches = new Set<string>();

  for (const identityPath of candidates) {
    if (
      index.pathsByIdentity
        .get(identityPath)
        ?.some((candidatePath) =>
          candidatePath === suffixPath ? true : candidatePath.endsWith(`/${suffixPath}`),
        )
    ) {
      matches.add(identityPath);
    }
  }

  return matches;
}

function addToMultiMap(map: Map<string, Set<string>>, key: string, identityPath: string): void {
  const values = map.get(key) ?? new Set<string>();

  values.add(identityPath);
  map.set(key, values);
}

function addAll<T>(target: Set<T>, values: Iterable<T> | undefined): void {
  if (!values) {
    return;
  }

  for (const value of values) {
    target.add(value);
  }
}

function getWorkspaceKey(entry: FileEntry): string {
  return entry.workspaceFolderPath ?? "";
}

function createIndexKey(...parts: readonly string[]): string {
  return parts.join("\0");
}

function createImportTarget(
  activeEntry: FileEntry,
  rawSpecifier: string,
): { readonly kind: "exact" | "suffix"; readonly path: string } | undefined {
  const specifier = rawSpecifier
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\\/g, "/");

  if (!specifier) {
    return undefined;
  }

  if (specifier.startsWith(".")) {
    const resolved = path.posix.normalize(path.posix.join(activeEntry.directory, specifier));

    return {
      kind: "exact",
      path: stripPathExtension(resolved.toLowerCase()),
    };
  }

  const aliasMatch = /^(?:@|~|#)\/(.+)$/.exec(specifier);

  if (aliasMatch?.[1]) {
    return {
      kind: "suffix",
      path: stripPathExtension(aliasMatch[1].toLowerCase()),
    };
  }

  const scopedPackageMatch = /^@[^/]+\/([^/]+)(?:\/(.+))?$/.exec(specifier);

  if (!scopedPackageMatch?.[1]) {
    return undefined;
  }

  const packagePath = scopedPackageMatch[2]
    ? `${scopedPackageMatch[1]}/${scopedPackageMatch[2]}`
    : scopedPackageMatch[1];

  return {
    kind: "suffix",
    path: stripPathExtension(packagePath.toLowerCase()),
  };
}

function stripRoleSuffixTokens(tokens: readonly string[]): readonly string[] {
  let end = tokens.length;

  while (end > 1 && ROLE_SUFFIX_TOKENS.has(tokens[end - 1] ?? "")) {
    end -= 1;
  }

  return tokens.slice(0, end);
}

function tokenizeName(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function stripFileExtension(basename: string): string {
  if (basename.startsWith(".") && !basename.includes(".", 1)) {
    return basename.slice(1);
  }

  const extension = path.posix.extname(basename);

  return extension ? basename.slice(0, -extension.length) : basename;
}

function stripPathExtension(relativePath: string): string {
  const basename = path.posix.basename(relativePath);
  const extension = path.posix.extname(basename);

  return extension ? relativePath.slice(0, -extension.length) : relativePath;
}

function getFileExtension(basename: string): string {
  return path.posix.extname(basename).toLowerCase();
}

function splitPath(value: string): readonly string[] {
  return value.split("/").filter(Boolean);
}

function countSharedPrefixSegments(left: readonly string[], right: readonly string[]): number {
  const length = Math.min(left.length, right.length);
  let index = 0;

  while (index < length && left[index] === right[index]) {
    index += 1;
  }

  return index;
}

function computeTokenSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (!left.size || !right.size) {
    return 0;
  }

  let intersectionSize = 0;

  for (const token of left) {
    if (right.has(token)) {
      intersectionSize += 1;
    }
  }

  return intersectionSize / (left.size + right.size - intersectionSize);
}

function compareRelatedCandidates(left: RelatedFileCandidate, right: RelatedFileCandidate): number {
  return (
    right.score - left.score ||
    left.entry.basename.localeCompare(right.entry.basename) ||
    left.entry.relativePath.localeCompare(right.entry.relativePath) ||
    left.entry.identityPath.localeCompare(right.entry.identityPath)
  );
}

function isInSameWorkspace(left: FileEntry, right: FileEntry): boolean {
  if (!left.workspaceFolderPath || !right.workspaceFolderPath) {
    return true;
  }

  return left.workspaceFolderPath === right.workspaceFolderPath;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }

  if (!Number.isFinite(value)) {
    return fallback;
  }

  return Math.max(0, Math.trunc(value));
}

function addUnique(values: string[], value: string): void {
  if (!values.includes(value)) {
    values.push(value);
  }
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
