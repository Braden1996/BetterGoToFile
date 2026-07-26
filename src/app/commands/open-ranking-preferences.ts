import { normalizeFileQuery } from "../../search/query-selection-store";

const DEFAULT_VISIBLE_PREFERENCE_LIMIT = 500;

export interface RankingPreferenceRecord {
  readonly candidateIdentity: string;
  readonly lastSelected?: number;
  readonly pinned?: boolean;
  readonly query: string;
  readonly score: number;
  readonly selectionCount?: number;
}

export interface RankingPreferenceTarget {
  readonly candidateIdentity: string;
  readonly query: string;
}

/**
 * Deliberately narrow adapter for QuerySelectionStore. Keeping the command
 * behind this interface lets activation stay lazy and keeps persistence,
 * pruning, and atomic writes owned by the store rather than the UI.
 */
interface RankingPreferencesDataSource {
  readonly listRankingPreferences: () =>
    | readonly RankingPreferenceRecord[]
    | Promise<readonly RankingPreferenceRecord[]>;
  readonly removeRankingPreference: (
    query: string,
    candidateIdentity: string,
  ) => void | Promise<void>;
  readonly resetRankingPreferences: () => void | Promise<void>;
  readonly setRankingPreferencePinned: (
    query: string,
    candidateIdentity: string,
    pinned: boolean,
  ) => void | Promise<void>;
}

interface RankingPreferenceRecordPickerItem {
  readonly description: string;
  readonly detail: string;
  readonly itemType: "record";
  readonly label: string;
  readonly preference: RankingPreferenceRecord;
}

interface RankingPreferenceTargetPickerItem {
  readonly description: string;
  readonly itemType: "target";
  readonly label: string;
  readonly pinned: boolean;
  readonly target: RankingPreferenceTarget;
}

interface RankingPreferenceResetPickerItem {
  readonly description: string;
  readonly itemType: "reset";
  readonly label: string;
}

type RankingPreferencePickerItem =
  | RankingPreferenceRecordPickerItem
  | RankingPreferenceTargetPickerItem
  | RankingPreferenceResetPickerItem;

export function normalizeRankingPreferenceTarget(
  target: RankingPreferenceTarget | undefined,
): RankingPreferenceTarget | undefined {
  const query = target ? normalizeFileQuery(target.query) : undefined;
  const candidateIdentity = target?.candidateIdentity.normalize("NFC").trim();

  if (!query || !candidateIdentity) {
    return undefined;
  }

  return Object.freeze({
    candidateIdentity,
    query,
  });
}

/**
 * Produces a bounded, detached, deterministic view. Mutations or score decay
 * after this call cannot reorder an already-visible picker.
 */
export function captureRankingPreferences(
  records: readonly RankingPreferenceRecord[],
  limit = DEFAULT_VISIBLE_PREFERENCE_LIMIT,
): readonly RankingPreferenceRecord[] {
  const boundedLimit =
    Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_VISIBLE_PREFERENCE_LIMIT;
  const normalized: RankingPreferenceRecord[] = [];

  for (const record of records) {
    const query = normalizeFileQuery(record.query);
    const candidateIdentity = record.candidateIdentity.normalize("NFC").trim();

    if (!query || !candidateIdentity || !Number.isFinite(record.score) || record.score < 0) {
      continue;
    }

    normalized.push(
      Object.freeze({
        candidateIdentity,
        lastSelected:
          record.lastSelected !== undefined && Number.isFinite(record.lastSelected)
            ? record.lastSelected
            : undefined,
        pinned: record.pinned === true,
        query,
        score: record.score,
        selectionCount:
          record.selectionCount !== undefined &&
          Number.isInteger(record.selectionCount) &&
          record.selectionCount >= 0
            ? record.selectionCount
            : undefined,
      }),
    );
  }

  normalized.sort(compareRankingPreferences);

  return Object.freeze(normalized.slice(0, boundedLimit));
}

export function createRankingPreferencePickerItems(
  snapshot: readonly RankingPreferenceRecord[],
  target?: RankingPreferenceTarget,
): readonly RankingPreferencePickerItem[] {
  const normalizedTarget = normalizeRankingPreferenceTarget(target);
  const items: RankingPreferencePickerItem[] = [];

  if (normalizedTarget) {
    const existing = snapshot.find(
      (record) =>
        record.query === normalizedTarget.query &&
        record.candidateIdentity === normalizedTarget.candidateIdentity,
    );
    const pinned = existing?.pinned === true;

    items.push({
      description: `${normalizedTarget.query} → ${normalizedTarget.candidateIdentity}`,
      itemType: "target",
      label: pinned ? "$(pinned) Unpin current result" : "$(pin) Pin current result",
      pinned,
      target: normalizedTarget,
    });
  }

  if (snapshot.length > 0) {
    items.push({
      description: "Delete every learned query association",
      itemType: "reset",
      label: "$(trash) Reset all selection learning",
    });
  }

  for (const preference of snapshot) {
    items.push({
      description: preference.candidateIdentity,
      detail: formatRankingPreferenceDetail(preference),
      itemType: "record",
      label: `${preference.pinned ? "$(pinned) " : ""}${preference.query}`,
      preference,
    });
  }

  return Object.freeze(items);
}

export function formatRankingPreferenceDetail(preference: RankingPreferenceRecord): string {
  const segments = [`score ${formatScore(preference.score)}`];

  if (preference.selectionCount !== undefined) {
    segments.push(
      `${preference.selectionCount.toLocaleString("en-US")} selection${
        preference.selectionCount === 1 ? "" : "s"
      }`,
    );
  }

  if (preference.lastSelected !== undefined) {
    const formattedTimestamp = formatTimestamp(preference.lastSelected);

    if (formattedTimestamp) {
      segments.push(`last selected ${formattedTimestamp}`);
    }
  }

  if (preference.pinned) {
    segments.push("pinned");
  }

  return segments.join(" · ");
}

/**
 * Opens fixed-snapshot pickers. A list is recaptured only after the user
 * explicitly performs a mutation, so background persistence or score changes
 * never reshuffle a picker while it is open.
 */
export async function showRankingPreferences(
  dataSource: RankingPreferencesDataSource,
  target?: RankingPreferenceTarget,
): Promise<void> {
  const vscode = await import("vscode");
  const normalizedTarget = normalizeRankingPreferenceTarget(target);

  while (true) {
    const snapshot = captureRankingPreferences(await dataSource.listRankingPreferences());
    const items = createRankingPreferencePickerItems(snapshot, normalizedTarget);

    if (!items.length) {
      void vscode.window.showInformationMessage(
        "Better Go To File has not learned any query selections yet.",
      );
      return;
    }

    const selected = await vscode.window.showQuickPick(items, {
      matchOnDescription: true,
      matchOnDetail: true,
      placeHolder: "Select a learned query association to manage",
      title: "Better Go To File: Ranking Preferences",
    });

    if (!selected) {
      return;
    }

    if (selected.itemType === "target") {
      await dataSource.setRankingPreferencePinned(
        selected.target.query,
        selected.target.candidateIdentity,
        !selected.pinned,
      );
      continue;
    }

    if (selected.itemType === "reset") {
      const confirmation = await vscode.window.showWarningMessage(
        "Reset all learned Better Go To File query selections?",
        { modal: true },
        "Reset",
      );

      if (confirmation === "Reset") {
        await dataSource.resetRankingPreferences();
      }

      continue;
    }

    const action = await vscode.window.showQuickPick(
      [
        {
          actionType: "pin" as const,
          label: selected.preference.pinned
            ? "$(pinned) Unpin association"
            : "$(pin) Pin association",
        },
        {
          actionType: "remove" as const,
          label: "$(trash) Remove learned association",
        },
      ],
      {
        placeHolder: `${selected.preference.query} → ${selected.preference.candidateIdentity}`,
        title: "Better Go To File: Ranking Preference",
      },
    );

    if (!action) {
      continue;
    }

    if (action.actionType === "pin") {
      await dataSource.setRankingPreferencePinned(
        selected.preference.query,
        selected.preference.candidateIdentity,
        selected.preference.pinned !== true,
      );
    } else {
      await dataSource.removeRankingPreference(
        selected.preference.query,
        selected.preference.candidateIdentity,
      );
    }
  }
}

function compareRankingPreferences(
  left: RankingPreferenceRecord,
  right: RankingPreferenceRecord,
): number {
  return (
    Number(right.pinned === true) - Number(left.pinned === true) ||
    right.score - left.score ||
    (right.lastSelected ?? 0) - (left.lastSelected ?? 0) ||
    left.query.localeCompare(right.query) ||
    left.candidateIdentity.localeCompare(right.candidateIdentity)
  );
}

function formatScore(score: number): string {
  return score < 10 ? score.toFixed(2) : Math.round(score).toLocaleString("en-US");
}

function formatTimestamp(timestamp: number): string | undefined {
  const date = new Date(timestamp);

  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
