import { promises as fs } from "node:fs";
import * as path from "node:path";

interface QuerySelectionRecord {
  readonly pinned?: boolean;
  readonly score: number;
  readonly referenceTime: number;
  readonly lastSelected: number;
  readonly selectionCount: number;
}

interface PersistedQuerySelectionRecord extends QuerySelectionRecord {
  readonly candidateIdentity: string;
  readonly query: string;
}

interface QuerySelectionSnapshot {
  readonly version: 1 | typeof QUERY_SELECTION_SNAPSHOT_VERSION;
  readonly halfLifeMs: number;
  readonly records: readonly PersistedQuerySelectionRecord[];
}

interface QuerySelectionForm {
  readonly query: string;
  readonly weight: number;
}

interface QuerySelectionStoreOptions {
  readonly flushDelayMs?: number;
  readonly halfLifeMs?: number;
  readonly log?: (message: string) => void;
  readonly maxCandidatesPerQuery?: number;
  readonly maxFormsPerSelection?: number;
  readonly maxRecords?: number;
  readonly retryDelayMs?: number;
}

interface RecordQuerySelectionOptions {
  readonly now?: number;
  readonly weight?: number;
}

export interface QuerySelectionStorePersistence {
  readonly mkdir: (directoryPath: string) => Promise<void>;
  readonly readFile: (filePath: string) => Promise<string>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly writeFile: (filePath: string, contents: string) => Promise<void>;
}

export interface QuerySelectionPreference {
  readonly candidateIdentity: string;
  readonly lastSelected: number;
  readonly pinned: boolean;
  readonly query: string;
  readonly score: number;
  readonly selectionCount: number;
}

interface RetainedRecord {
  readonly candidateIdentity: string;
  readonly currentScore: number;
  readonly query: string;
  readonly record: QuerySelectionRecord;
}

export const QUERY_SELECTION_SNAPSHOT_VERSION = 2;

const DEFAULT_FLUSH_DELAY_MS = 1500;
const DEFAULT_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_CANDIDATES_PER_QUERY = 8;
const DEFAULT_MAX_FORMS_PER_SELECTION = 12;
const DEFAULT_MAX_RECORDS = 4096;
const DEFAULT_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_EXPONENT = 5;
const PINNED_QUERY_SELECTION_SCORE = 10_000;
const MAX_GENERATED_TOKEN_FORMS = 4;
const PREFIX_LENGTHS = [2, 3, 4, 5, 6, 8, 12, 16, 24, 32, 48] as const;
const TOKEN_WEIGHT = 0.72;
const PREFIX_WEIGHT = 0.55;
const TOKEN_PREFIX_WEIGHT = 0.42;
const COMMON_FILE_EXTENSION_TOKENS = new Set([
  "astro",
  "css",
  "csv",
  "go",
  "html",
  "java",
  "js",
  "json",
  "jsx",
  "lock",
  "markdown",
  "md",
  "php",
  "py",
  "rb",
  "rs",
  "scss",
  "svelte",
  "swift",
  "text",
  "toml",
  "ts",
  "tsx",
  "typescript",
  "txt",
  "vue",
  "yaml",
  "yml",
]);
const NODE_QUERY_SELECTION_PERSISTENCE: QuerySelectionStorePersistence = {
  mkdir: async (directoryPath) => {
    await fs.mkdir(directoryPath, { recursive: true });
  },
  readFile: async (filePath) => fs.readFile(filePath, "utf8"),
  rename: async (oldPath, newPath) => {
    await fs.rename(oldPath, newPath);
  },
  writeFile: async (filePath, contents) => {
    await fs.writeFile(filePath, contents, "utf8");
  },
};

/**
 * Local selection memory keyed by the exact normalized query that will later be
 * scored. Prefix and token queries are learned at record time, keeping lookup
 * O(1) and avoiding fuzzy work in the picker hot path.
 */
export class QuerySelectionStore {
  private readonly flushDelayMs: number;
  private readonly halfLifeMs: number;
  private readonly log?: (message: string) => void;
  private readonly maxCandidatesPerQuery: number;
  private readonly maxFormsPerSelection: number;
  private readonly maxRecords: number;
  private readonly retryDelayMs: number;
  private readonly recordsByQuery = new Map<string, Map<string, QuerySelectionRecord>>();
  private readonly readyPromise: Promise<void>;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushPromise = Promise.resolve();
  private mutationRevision = 0;
  private persistedRevision = 0;
  private retryAttempt = 0;
  private isDisposed = false;

  constructor(
    private readonly filePath?: string,
    options: QuerySelectionStoreOptions = {},
    private readonly persistence: QuerySelectionStorePersistence = NODE_QUERY_SELECTION_PERSISTENCE,
  ) {
    this.flushDelayMs = toNonNegativeNumber(options.flushDelayMs, DEFAULT_FLUSH_DELAY_MS);
    this.halfLifeMs = toPositiveNumber(options.halfLifeMs, DEFAULT_HALF_LIFE_MS);
    this.log = options.log;
    this.maxCandidatesPerQuery = toPositiveInteger(
      options.maxCandidatesPerQuery,
      DEFAULT_MAX_CANDIDATES_PER_QUERY,
    );
    this.maxFormsPerSelection = toPositiveInteger(
      options.maxFormsPerSelection,
      DEFAULT_MAX_FORMS_PER_SELECTION,
    );
    this.maxRecords = toPositiveInteger(options.maxRecords, DEFAULT_MAX_RECORDS);
    this.retryDelayMs = toNonNegativeNumber(options.retryDelayMs, DEFAULT_RETRY_DELAY_MS);
    this.readyPromise = this.load();
  }

  async ready(): Promise<void> {
    await this.readyPromise;
  }

  get recordCount(): number {
    let count = 0;

    for (const candidates of this.recordsByQuery.values()) {
      count += candidates.size;
    }

    return count;
  }

  getScore(query: string, candidateIdentity: string, now = Date.now()): number {
    const normalizedQuery = normalizeFileQuery(query);
    const normalizedIdentity = normalizeCandidateIdentity(candidateIdentity);

    if (!normalizedQuery || !normalizedIdentity) {
      return 0;
    }

    const record = this.recordsByQuery.get(normalizedQuery)?.get(normalizedIdentity);

    return record ? getEffectiveQuerySelectionScore(record, now, this.halfLifeMs) : 0;
  }

  getScores(query: string, now = Date.now()): ReadonlyMap<string, number> {
    const normalizedQuery = normalizeFileQuery(query);

    if (!normalizedQuery) {
      return new Map();
    }

    const records = this.recordsByQuery.get(normalizedQuery);

    if (!records) {
      return new Map();
    }

    return new Map(
      [...records].map(([candidateIdentity, record]) => [
        candidateIdentity,
        getEffectiveQuerySelectionScore(record, now, this.halfLifeMs),
      ]),
    );
  }

  listRankingPreferences(now = Date.now()): readonly QuerySelectionPreference[] {
    return collectRecords(this.recordsByQuery, now, this.halfLifeMs)
      .sort(compareRecordsForRetention)
      .map(({ candidateIdentity, currentScore, query, record }) => ({
        candidateIdentity,
        lastSelected: record.lastSelected,
        pinned: record.pinned === true,
        query,
        score: currentScore,
        selectionCount: record.selectionCount,
      }));
  }

  removeRankingPreference(query: string, candidateIdentity: string): boolean {
    const normalizedQuery = normalizeFileQuery(query);
    const normalizedIdentity = normalizeCandidateIdentity(candidateIdentity);

    if (!normalizedQuery || !normalizedIdentity) {
      return false;
    }

    const candidates = this.recordsByQuery.get(normalizedQuery);

    if (!candidates?.delete(normalizedIdentity)) {
      return false;
    }

    if (!candidates.size) {
      this.recordsByQuery.delete(normalizedQuery);
    }

    this.markMutated();
    return true;
  }

  resetRankingPreferences(): number {
    const removedCount = this.recordCount;

    if (!removedCount) {
      return 0;
    }

    this.recordsByQuery.clear();
    this.markMutated();
    return removedCount;
  }

  setRankingPreferencePinned(
    query: string,
    candidateIdentity: string,
    pinned: boolean,
    now = Date.now(),
  ): boolean {
    const normalizedQuery = normalizeFileQuery(query);
    const normalizedIdentity = normalizeCandidateIdentity(candidateIdentity);

    if (!normalizedQuery || !normalizedIdentity) {
      return false;
    }

    const candidates =
      this.recordsByQuery.get(normalizedQuery) ?? new Map<string, QuerySelectionRecord>();
    const existing = candidates.get(normalizedIdentity);

    if (!existing && !pinned) {
      return false;
    }

    if (existing?.pinned === pinned) {
      return false;
    }

    candidates.set(normalizedIdentity, {
      pinned,
      score: existing ? decayQuerySelectionScore(existing, now, this.halfLifeMs) : 1,
      referenceTime: now,
      lastSelected: existing?.lastSelected ?? now,
      selectionCount: existing?.selectionCount ?? 1,
    });
    this.recordsByQuery.set(normalizedQuery, candidates);
    this.pruneQueryCandidates(normalizedQuery, now);
    this.pruneTotalRecords(now);
    this.markMutated();
    return true;
  }

  recordSelection(
    query: string,
    candidateIdentity: string,
    options: RecordQuerySelectionOptions = {},
  ): readonly string[] {
    const normalizedIdentity = normalizeCandidateIdentity(candidateIdentity);
    const now = toFiniteNumber(options.now, Date.now());
    const weight = toPositiveNumber(options.weight, 1);

    if (
      !normalizedIdentity ||
      (options.weight !== undefined && (!Number.isFinite(options.weight) || options.weight <= 0))
    ) {
      return [];
    }

    const forms = collectQuerySelectionForms(query, this.maxFormsPerSelection);

    if (!forms.length) {
      return [];
    }

    for (const form of forms) {
      const candidates =
        this.recordsByQuery.get(form.query) ?? new Map<string, QuerySelectionRecord>();
      const existing = candidates.get(normalizedIdentity);

      candidates.set(
        normalizedIdentity,
        recordQuerySelection(existing, now, this.halfLifeMs, weight * form.weight),
      );
      this.recordsByQuery.set(form.query, candidates);
      this.pruneQueryCandidates(form.query, now);
    }

    this.pruneTotalRecords(now);
    this.markMutated();
    return forms.map(({ query: formQuery }) => formQuery);
  }

  async flush(): Promise<void> {
    this.flushPromise = this.flushPromise.then(
      () => this.flushUntilClean(),
      () => this.flushUntilClean(),
    );
    await this.flushPromise;
  }

  dispose(): void {
    this.isDisposed = true;
    this.clearFlushTimer();
    void this.flush().catch(() => undefined);
  }

  private async flushUntilClean(): Promise<void> {
    await this.ready();
    this.clearFlushTimer();

    if (!this.filePath) {
      this.persistedRevision = this.mutationRevision;
      return;
    }

    while (this.hasPendingChanges()) {
      const revision = this.mutationRevision;
      const now = Date.now();
      const recordsAtSnapshot = cloneRecords(this.recordsByQuery);
      const snapshot = createSnapshot(recordsAtSnapshot, now, this.halfLifeMs);
      const temporaryFilePath = `${this.filePath}.${process.pid}.${now}.${revision}.tmp`;

      try {
        await this.persistence.mkdir(path.dirname(this.filePath));
        await this.persistence.writeFile(temporaryFilePath, JSON.stringify(snapshot, null, 2));
        await this.persistence.rename(temporaryFilePath, this.filePath);
      } catch (error) {
        this.log?.(`Failed to persist query selection memory: ${toErrorMessage(error)}`);
        this.scheduleRetry();
        throw error;
      }

      this.retryAttempt = 0;
      this.persistedRevision = revision;
    }

    this.clearFlushTimer();
  }

  private async load(): Promise<void> {
    if (!this.filePath) {
      return;
    }

    try {
      const contents = await this.persistence.readFile(this.filePath);
      const parsed: unknown = JSON.parse(contents);

      if (!isSnapshot(parsed)) {
        this.log?.("Ignoring incompatible query selection memory.");
        return;
      }

      const pendingRecords = cloneRecords(this.recordsByQuery);
      const restoredRecords = new Map<string, Map<string, QuerySelectionRecord>>();

      for (const persistedRecord of parsed.records) {
        if (!isPersistedSelectionRecord(persistedRecord)) {
          continue;
        }

        const query = normalizeFileQuery(persistedRecord.query);
        const candidateIdentity = normalizeCandidateIdentity(persistedRecord.candidateIdentity);

        if (!query || !candidateIdentity) {
          continue;
        }

        const candidates = restoredRecords.get(query) ?? new Map<string, QuerySelectionRecord>();
        const existing = candidates.get(candidateIdentity);
        const restoredRecord = toSelectionRecord(persistedRecord);

        candidates.set(
          candidateIdentity,
          existing
            ? mergeQuerySelectionRecords(existing, restoredRecord, this.halfLifeMs)
            : restoredRecord,
        );
        restoredRecords.set(query, candidates);
      }

      mergeRecordMaps(restoredRecords, pendingRecords, this.halfLifeMs);
      this.recordsByQuery.clear();
      mergeRecordMaps(this.recordsByQuery, restoredRecords, this.halfLifeMs);
      this.pruneAll(Date.now());
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      if (nodeError?.code === "ENOENT") {
        return;
      }

      this.log?.(`Failed to restore query selection memory: ${toErrorMessage(error)}`);
    }
  }

  private pruneAll(now: number): void {
    for (const query of this.recordsByQuery.keys()) {
      this.pruneQueryCandidates(query, now);
    }

    this.pruneTotalRecords(now);
  }

  private pruneQueryCandidates(query: string, now: number): void {
    const candidates = this.recordsByQuery.get(query);

    if (!candidates || candidates.size <= this.maxCandidatesPerQuery) {
      return;
    }

    const retained = [...candidates]
      .map(([candidateIdentity, record]) => ({
        candidateIdentity,
        currentScore: decayQuerySelectionScore(record, now, this.halfLifeMs),
        query,
        record,
      }))
      .sort(compareRecordsForRetention)
      .slice(0, this.maxCandidatesPerQuery);

    this.recordsByQuery.set(
      query,
      new Map(retained.map(({ candidateIdentity, record }) => [candidateIdentity, record])),
    );
  }

  private pruneTotalRecords(now: number): void {
    if (this.recordCount <= this.maxRecords) {
      return;
    }

    const retained = collectRecords(this.recordsByQuery, now, this.halfLifeMs)
      .sort(compareRecordsForRetention)
      .slice(0, this.maxRecords);

    this.recordsByQuery.clear();

    for (const { candidateIdentity, query, record } of retained) {
      const candidates = this.recordsByQuery.get(query) ?? new Map<string, QuerySelectionRecord>();

      candidates.set(candidateIdentity, record);
      this.recordsByQuery.set(query, candidates);
    }
  }

  private scheduleFlush(): void {
    if (!this.filePath || this.isDisposed) {
      return;
    }

    this.clearFlushTimer();
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch(() => undefined);
    }, this.flushDelayMs);
  }

  private scheduleRetry(): void {
    if (!this.filePath || this.isDisposed) {
      return;
    }

    this.clearFlushTimer();

    const exponentialDelay =
      this.retryDelayMs * 2 ** Math.min(this.retryAttempt, MAX_RETRY_EXPONENT);
    const delay = Math.min(exponentialDelay, MAX_RETRY_DELAY_MS);

    this.retryAttempt += 1;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch(() => undefined);
    }, delay);
  }

  private clearFlushTimer(): void {
    if (!this.flushTimer) {
      return;
    }

    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  private hasPendingChanges(): boolean {
    return this.mutationRevision > this.persistedRevision;
  }

  private markMutated(): void {
    this.mutationRevision += 1;
    this.scheduleFlush();
  }
}

export function normalizeFileQuery(query: string): string | undefined {
  const normalized = query
    .normalize("NFKC")
    .replaceAll("\\", "/")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ");

  return normalized || undefined;
}

export function collectQuerySelectionForms(
  query: string,
  maxForms = DEFAULT_MAX_FORMS_PER_SELECTION,
): readonly QuerySelectionForm[] {
  const normalizedQuery = normalizeFileQuery(query);
  const formLimit = toPositiveInteger(maxForms, DEFAULT_MAX_FORMS_PER_SELECTION);

  if (!normalizedQuery) {
    return [];
  }

  const forms = new Map<string, number>();
  const addForm = (formQuery: string, weight: number): void => {
    if (forms.size >= formLimit || forms.has(formQuery)) {
      return;
    }

    forms.set(formQuery, weight);
  };

  addForm(normalizedQuery, 1);

  const tokens = collectMeaningfulTokens(normalizedQuery)
    .slice(-MAX_GENERATED_TOKEN_FORMS)
    .reverse();

  for (const token of tokens) {
    addForm(token, TOKEN_WEIGHT);
  }

  const queryCharacters = [...normalizedQuery];

  for (const prefixLength of PREFIX_LENGTHS) {
    if (prefixLength >= queryCharacters.length) {
      break;
    }

    const prefix = normalizeFileQuery(queryCharacters.slice(0, prefixLength).join(""));

    if (prefix) {
      addForm(prefix, PREFIX_WEIGHT);
    }
  }

  for (const token of tokens) {
    const tokenCharacters = [...token];

    for (const prefixLength of PREFIX_LENGTHS) {
      if (prefixLength >= tokenCharacters.length) {
        break;
      }

      addForm(tokenCharacters.slice(0, prefixLength).join(""), TOKEN_PREFIX_WEIGHT);
    }
  }

  return [...forms].map(([formQuery, weight]) => ({ query: formQuery, weight }));
}

function decayQuerySelectionScore(
  record: Pick<QuerySelectionRecord, "referenceTime" | "score">,
  now: number,
  halfLifeMs: number,
): number {
  if (record.score <= 0 || !Number.isFinite(record.score)) {
    return 0;
  }

  const elapsed = Math.max(0, now - record.referenceTime);

  return record.score * Math.pow(0.5, elapsed / halfLifeMs);
}

function getEffectiveQuerySelectionScore(
  record: QuerySelectionRecord,
  now: number,
  halfLifeMs: number,
): number {
  return record.pinned
    ? PINNED_QUERY_SELECTION_SCORE
    : decayQuerySelectionScore(record, now, halfLifeMs);
}

function recordQuerySelection(
  existing: QuerySelectionRecord | undefined,
  now: number,
  halfLifeMs: number,
  weight: number,
): QuerySelectionRecord {
  return {
    pinned: existing?.pinned,
    score: (existing ? decayQuerySelectionScore(existing, now, halfLifeMs) : 0) + weight,
    referenceTime: now,
    lastSelected: now,
    selectionCount: (existing?.selectionCount ?? 0) + 1,
  };
}

function mergeQuerySelectionRecords(
  left: QuerySelectionRecord,
  right: QuerySelectionRecord,
  halfLifeMs: number,
): QuerySelectionRecord {
  const referenceTime = Math.max(left.referenceTime, right.referenceTime);

  return {
    pinned: left.pinned === true || right.pinned === true,
    score:
      decayQuerySelectionScore(left, referenceTime, halfLifeMs) +
      decayQuerySelectionScore(right, referenceTime, halfLifeMs),
    referenceTime,
    lastSelected: Math.max(left.lastSelected, right.lastSelected),
    selectionCount: left.selectionCount + right.selectionCount,
  };
}

function mergeRecordMaps(
  target: Map<string, Map<string, QuerySelectionRecord>>,
  source: ReadonlyMap<string, ReadonlyMap<string, QuerySelectionRecord>>,
  halfLifeMs: number,
): void {
  for (const [query, sourceCandidates] of source) {
    const targetCandidates = target.get(query) ?? new Map<string, QuerySelectionRecord>();

    for (const [candidateIdentity, sourceRecord] of sourceCandidates) {
      const targetRecord = targetCandidates.get(candidateIdentity);

      targetCandidates.set(
        candidateIdentity,
        targetRecord
          ? mergeQuerySelectionRecords(targetRecord, sourceRecord, halfLifeMs)
          : sourceRecord,
      );
    }

    target.set(query, targetCandidates);
  }
}

function createSnapshot(
  recordsByQuery: ReadonlyMap<string, ReadonlyMap<string, QuerySelectionRecord>>,
  now: number,
  halfLifeMs: number,
): QuerySelectionSnapshot {
  const records = collectRecords(recordsByQuery, now, halfLifeMs)
    .sort(compareRecordsLexically)
    .map(({ candidateIdentity, currentScore, query, record }) => ({
      query,
      candidateIdentity,
      score: record.pinned ? decayQuerySelectionScore(record, now, halfLifeMs) : currentScore,
      referenceTime: now,
      lastSelected: record.lastSelected,
      selectionCount: record.selectionCount,
      pinned: record.pinned === true ? true : undefined,
    }));

  return {
    version: QUERY_SELECTION_SNAPSHOT_VERSION,
    halfLifeMs,
    records,
  };
}

function collectRecords(
  recordsByQuery: ReadonlyMap<string, ReadonlyMap<string, QuerySelectionRecord>>,
  now: number,
  halfLifeMs: number,
): RetainedRecord[] {
  const records: RetainedRecord[] = [];

  for (const [query, candidates] of recordsByQuery) {
    for (const [candidateIdentity, record] of candidates) {
      records.push({
        query,
        candidateIdentity,
        record,
        currentScore: getEffectiveQuerySelectionScore(record, now, halfLifeMs),
      });
    }
  }

  return records;
}

function cloneRecords(
  source: ReadonlyMap<string, ReadonlyMap<string, QuerySelectionRecord>>,
): Map<string, Map<string, QuerySelectionRecord>> {
  return new Map(
    [...source].map(
      ([query, candidates]) =>
        [query, new Map(candidates)] satisfies readonly [string, Map<string, QuerySelectionRecord>],
    ),
  );
}

function compareRecordsForRetention(left: RetainedRecord, right: RetainedRecord): number {
  return (
    right.currentScore - left.currentScore ||
    right.record.lastSelected - left.record.lastSelected ||
    right.record.selectionCount - left.record.selectionCount ||
    compareText(left.query, right.query) ||
    compareText(left.candidateIdentity, right.candidateIdentity)
  );
}

function compareRecordsLexically(left: RetainedRecord, right: RetainedRecord): number {
  return (
    compareText(left.query, right.query) ||
    compareText(left.candidateIdentity, right.candidateIdentity)
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function collectMeaningfulTokens(query: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];

  for (const token of query.split(/[\s/_.-]+/u)) {
    if (token.length < 2 || COMMON_FILE_EXTENSION_TOKENS.has(token) || seen.has(token)) {
      continue;
    }

    seen.add(token);
    tokens.push(token);
  }

  return tokens;
}

function normalizeCandidateIdentity(candidateIdentity: string): string | undefined {
  const normalized = candidateIdentity.normalize("NFC").trim();

  return normalized || undefined;
}

function toSelectionRecord(record: PersistedQuerySelectionRecord): QuerySelectionRecord {
  return {
    pinned: record.pinned === true,
    score: record.score,
    referenceTime: record.referenceTime,
    lastSelected: record.lastSelected,
    selectionCount: record.selectionCount,
  };
}

function isSnapshot(value: unknown): value is QuerySelectionSnapshot {
  if (!value || typeof value !== "object") {
    return false;
  }

  const snapshot = value as Partial<QuerySelectionSnapshot>;

  return (
    (snapshot.version === 1 || snapshot.version === QUERY_SELECTION_SNAPSHOT_VERSION) &&
    Number.isFinite(snapshot.halfLifeMs) &&
    (snapshot.halfLifeMs ?? 0) > 0 &&
    Array.isArray(snapshot.records)
  );
}

function isSelectionRecord(value: unknown): value is QuerySelectionRecord {
  if (!value || typeof value !== "object") {
    return false;
  }

  const record = value as Partial<QuerySelectionRecord>;

  return (
    typeof record.score === "number" &&
    Number.isFinite(record.score) &&
    record.score > 0 &&
    typeof record.referenceTime === "number" &&
    Number.isFinite(record.referenceTime) &&
    typeof record.lastSelected === "number" &&
    Number.isFinite(record.lastSelected) &&
    typeof record.selectionCount === "number" &&
    Number.isInteger(record.selectionCount) &&
    record.selectionCount > 0 &&
    (record.pinned === undefined || typeof record.pinned === "boolean")
  );
}

function isPersistedSelectionRecord(value: unknown): value is PersistedQuerySelectionRecord {
  if (!isSelectionRecord(value)) {
    return false;
  }

  const record = value as Partial<PersistedQuerySelectionRecord>;

  return typeof record.query === "string" && typeof record.candidateIdentity === "string";
}

function toPositiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function toPositiveNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function toNonNegativeNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function toFiniteNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
