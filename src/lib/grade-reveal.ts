/**
 * Grade reveal + card collection state.
 *
 * With the setting `gradeReveal` on, EVERY grade is hidden until the user opens
 * it (as a card, see cards.ts). Opened-state lives on this device only
 * (localStorage), so a fresh device starts with everything hidden.
 *
 * "Peek" mode (`gradePeek`) shows all grades without marking anything as opened,
 * for when you actually need to check or calculate. It is deliberately
 * session-only: restart the app and everything is hidden again.
 *
 * Hidden grades are filtered out of the data (see `splitGrades`) before averages,
 * charts or lists are built, so nothing can leak a value early.
 *
 * Keep this module free of `#lib` runtime imports so it stays importable from
 * plain Node tests.
 */
import { writable, get } from "svelte/store";
import type { Grade } from "#lib/types.ts";
import {
  emptyTally,
  tallyAfterOpening,
  earnedAchievementIds,
  type AchievementContext,
  type CardData,
  parseGradeNumber,
  type Tally,
} from "./cards.ts";
import {
  cardOpenMetaFromCard,
  pruneCardsMetaSegment,
  pruneGradeRevealState,
  sanitizeCardsMetaSegment,
  sanitizeGradeRevealSyncState,
  type CardOpenMeta,
  type CardsMetaSegment,
} from "./cards-merge.ts";

const STORAGE_KEY = "friday_grade_reveal_v2";
/** v1 stored `{ since, opened }`; we only carry the opened ids over. */
const LEGACY_KEY = "friday_grade_reveal";
const CARDS_META_KEY = "friday_cards_meta_v1";
const MAX_OPENED = 5000;
const MAX_SHOWCASE = 3;

export interface GradeRevealState {
  /** CijferId of every grade the user has opened. */
  opened: number[];
  /** Achievement id → unlock timestamp. */
  unlocked: Record<string, number>;
  /** Up to 3 favourite card ids pinned in the album. */
  showcase: number[];
  tally: Tally;
  /** Optional merge metadata (old 2.27.0 strips it from the blob). */
  openedAt?: Record<string, number>;
  tombstones?: Record<string, number>;
  /** All known card open metadata folded from sidecars. */
  opens?: Record<string, CardOpenMeta>;
  showcaseAt?: number;
}

function hasStorage(): boolean {
  try {
    return typeof localStorage !== "undefined";
  } catch {
    return false;
  }
}

function isNumberArray(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.every((n) => typeof n === "number" && Number.isFinite(n))
  );
}

/** Validate a state coming from sync before putting it in the live store. */
export function sanitizeGradeRevealState(
  value: unknown,
): GradeRevealState | null {
  return sanitizeGradeRevealSyncState(value);
}

let ownCardsMeta: CardsMetaSegment | null = null;

function readOwnCardsMeta(): CardsMetaSegment {
  if (ownCardsMeta) return ownCardsMeta;
  let parsed: unknown = null;
  try {
    const raw = hasStorage() ? localStorage.getItem(CARDS_META_KEY) : null;
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  ownCardsMeta = sanitizeCardsMetaSegment(parsed);
  return ownCardsMeta;
}

function writeOwnCardsMeta(): void {
  if (!ownCardsMeta || !hasStorage()) return;
  try {
    localStorage.setItem(CARDS_META_KEY, JSON.stringify(ownCardsMeta));
  } catch {
    /* storage full / blocked */
  }
}

/** This device's own cards.meta.<deviceId> segment (own opens + removals). */
export function getOwnCardsMeta(now: number = Date.now()): CardsMetaSegment {
  const pruned = pruneCardsMetaSegment(readOwnCardsMeta(), now);
  ownCardsMeta = pruned;
  return {
    version: 1,
    opens: { ...pruned.opens },
    removed: { ...pruned.removed },
  };
}

/** Wipe-all hook: forget the cached own cards.meta segment. */
export function resetCardsSyncMeta(): void {
  ownCardsMeta = null;
}

export function loadGradeRevealState(): GradeRevealState {
  const fresh = (): GradeRevealState => ({
    opened: [],
    unlocked: {},
    showcase: [],
    tally: emptyTally(),
  });
  if (!hasStorage()) return fresh();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const clean = sanitizeGradeRevealState(JSON.parse(raw));
      if (clean) return pruneGradeRevealState(clean, Date.now());
    }
    const legacy = localStorage.getItem(LEGACY_KEY);
    if (legacy) {
      const p = JSON.parse(legacy);
      if (isNumberArray(p?.opened)) return { ...fresh(), opened: p.opened };
    }
  } catch {
    /* corrupt value: start fresh */
  }
  return fresh();
}

export const gradeRevealState = writable<GradeRevealState>(
  loadGradeRevealState(),
);

gradeRevealState.subscribe((value) => {
  if (!hasStorage()) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    /* storage full / blocked: the collection simply won't be remembered */
  }
});

/** Session-only: show everything without opening it. */
export const gradePeek = writable(false);

/** Set by the dashboard; the grades page opens a pack when it sees this. */
export const openPackIntent = writable(false);

// ---------------------------------------------------------------- hiding

function isHiddenGrade(
  grade: Grade,
  opened: ReadonlySet<number>,
  includeLetters = false,
): boolean {
  if (!grade.CijferStr) return false;
  // Letters have no card unless the user asked for them, so nothing to open.
  if (!includeLetters && parseGradeNumber(grade.CijferStr) === null)
    return false;
  // Only real grade columns; average/period columns are never held back.
  if (grade.CijferKolom?.KolomSoort !== 1) return false;
  return !opened.has(grade.CijferId);
}

/** True when this grade should currently be held back. */
export function isGradeHidden(
  grade: Grade,
  enabled: boolean,
  state: Pick<GradeRevealState, "opened">,
  peek = false,
  includeLetters = false,
): boolean {
  if (!enabled || peek) return false;
  return isHiddenGrade(grade, new Set(state.opened), includeLetters);
}

/**
 * Split grades into the ones to show and the ones still hidden. `hidden` is
 * sorted newest → oldest, so the newest grades go into the first pack.
 */
export function splitGrades(
  grades: Grade[],
  enabled: boolean,
  state: Pick<GradeRevealState, "opened">,
  peek = false,
  includeLetters = false,
): { visible: Grade[]; hidden: Grade[] } {
  if (!enabled || peek) return { visible: grades, hidden: [] };
  const opened = new Set(state.opened);
  const visible: Grade[] = [];
  const hidden: Grade[] = [];
  for (const grade of grades) {
    (isHiddenGrade(grade, opened, includeLetters) ? hidden : visible).push(
      grade,
    );
  }
  hidden.sort((a, b) =>
    (b.DatumIngevoerd ?? "").localeCompare(a.DatumIngevoerd ?? ""),
  );
  return { visible, hidden };
}

// ---------------------------------------------------------------- collection

/**
 * Mark a card as opened: updates the opened list, XP/streak tally and any newly
 * earned achievements in one step. Idempotent per card id.
 * Returns the ids of achievements unlocked by this card, plus whether this call
 * actually opened it (so callers can credit XP exactly once).
 */
export function recordOpen(
  card: CardData,
  ctx: AchievementContext = { completeSets: 0 },
): { newlyUnlocked: string[]; openedNow: boolean } {
  let newlyUnlocked: string[] = [];
  let openedNow = false;
  const own = readOwnCardsMeta();
  const key = String(card.id);
  const baseNow = Date.now();
  gradeRevealState.update((state) => {
    if (state.opened.includes(card.id)) return state;
    openedNow = true;
    const removedExisting = Math.max(
      state.tombstones?.[key] ?? 0,
      own.removed[key] ?? 0,
    );
    const openAt = Math.max(baseNow, removedExisting + 1);
    const meta = cardOpenMetaFromCard(card, openAt);
    const tally = tallyAfterOpening(state.tally, card);
    const opened = [...state.opened, card.id];
    const earned = earnedAchievementIds(tally, ctx).filter(
      (id) => !(id in state.unlocked),
    );
    newlyUnlocked = earned;
    const now = Date.now();
    const unlocked = { ...state.unlocked };
    for (const id of earned) unlocked[id] = now;
    own.opens[key] = meta;
    delete own.removed[key];
    const tombstones = { ...(state.tombstones ?? {}) };
    delete tombstones[key];
    const next: GradeRevealState = pruneGradeRevealState(
      {
        ...state,
        opened: opened.length > MAX_OPENED ? opened.slice(-MAX_OPENED) : opened,
        tally,
        unlocked,
        openedAt: { ...(state.openedAt ?? {}), [key]: openAt },
        opens: { ...(state.opens ?? {}), [key]: meta },
        ...(Object.keys(tombstones).length > 0 ? { tombstones } : {}),
      },
      Date.now(),
    );
    return next;
  });
  if (openedNow) {
    ownCardsMeta = pruneCardsMetaSegment(own, Date.now());
    writeOwnCardsMeta();
  }
  return { newlyUnlocked, openedNow };
}

/** Pin / unpin a card in the showcase (max 3, oldest pin drops off first). */
export function toggleShowcase(id: number): void {
  gradeRevealState.update((state) => {
    const showcase = state.showcase.includes(id)
      ? state.showcase.filter((x) => x !== id)
      : [...state.showcase, id].slice(-MAX_SHOWCASE);
    return { ...state, showcase, showcaseAt: Date.now() };
  });
}

/** Dutch note shown after a collection reset: XP already earned is kept. */
export const RESET_COLLECTION_NOTE = "Je XP blijft behouden";

/**
 * Last reset notice for the UI (null until a reset happened; a component can
 * render it as a short snackbar/note and dismiss it). The ledger entries
 * `card:<id>` are permanent tombstones and are never touched by a reset.
 */
export const resetCollectionNotice = writable<string | null>(null);

export function dismissResetCollectionNotice(): void {
  resetCollectionNotice.set(null);
}

/**
 * Hide every grade again and empty the visible collection (opened, tally,
 * achievements, showcase). Credited card XP lives in the append-only ledger
 * (`card:<id>`) and is deliberately kept: re-opening the same grades can
 * never farm XP again, and the UI note says "Je XP blijft behouden".
 */
export function resetCollection(now: number = Date.now()): void {
  const current = get(gradeRevealState);
  const own = readOwnCardsMeta();
  const tombstones = { ...(current.tombstones ?? {}) };
  for (const id of current.opened) {
    const key = String(id);
    tombstones[key] = Math.max(tombstones[key] ?? 0, now);
    own.removed[key] = Math.max(own.removed[key] ?? 0, now);
  }
  // Resetting drops all open details immediately; a later re-open records
  // fresh metadata. Tombstones remain until the 90-day retention prune.
  own.opens = {};
  ownCardsMeta = pruneCardsMetaSegment(own, now);
  writeOwnCardsMeta();
  const next: GradeRevealState = pruneGradeRevealState(
    {
      opened: [],
      unlocked: {},
      showcase: [],
      tally: emptyTally(),
      ...(Object.keys(tombstones).length > 0 ? { tombstones } : {}),
    },
    now,
  );
  gradeRevealState.set(next);
  resetCollectionNotice.set(RESET_COLLECTION_NOTE);
}

export function getGradeRevealState(): GradeRevealState {
  return get(gradeRevealState);
}
