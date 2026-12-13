/**
 * Persisted mission/XP state plus the small API the rest of the app calls:
 * `recordQuestEvent("homework_done", 1, homeworkKey(id))`,
 * `awardXp(card.xp)`, `spendXp(wager)` and `seedCardXpOnce(...)`.
 *
 * All mutations roll the state to today first. Dedupe keys are written even
 * when no mission is active, so repeated actions can never inflate progress.
 *
 * XP ledger (Phase 1 store integration): every XP-affecting mutation also
 * appends one entry to the append-only ledger in `xp-ledger.ts`, persisted
 * under `friday_xp_ledger_v1` on this device segment (`friday_device_id_v1`).
 * The ledger is the source of truth for balances; `state.xp` stays as the
 * derived compat field and always equals the *current-season wallet*
 * (`walletOf` of the season-filtered entries) after a store mutation.
 * Level feeds use `earnedXp(state, entriesForSeason(...))` instead, so
 * spending a stake can never lower a level (see quests.ts).
 *
 * Season filtering: `rollState` zeroes `xp` at the August season roll, but
 * ledger entries are never deleted. Every entry this store appends carries
 * `meta.season` (the rolled state's season at append time), and derivations
 * filter to the current season first — `deriveBalances` itself has no season
 * concept. Unstamped foreign entries fall back to the season of their
 * trusted timestamp (`trustedSeasonKey(t)`). Note the stamp deliberately
 * uses the rolled `state.season` rather than `trustedSeasonKey(nowMs)`:
 * they agree in Europe/Amsterdam, but `state.season` is what `rollState`
 * zeroes on, so stamping it guarantees a fresh entry is never filtered out
 * of the season it was just credited to on a non-Amsterdam device.
 *
 * Trusted time: mutations pass `new Date(trustedNowMs())` into the pure
 * quests.ts functions (their signatures are unchanged). `trustedNowMs`
 * corrects device time with the last web-api `Date` header captured in
 * web-session.ts (`friday_trusted_serverdate_v1`) and the persisted
 * high-water mark (`friday_trusted_highwater_v1`, only ever increases), so
 * setting the device clock ahead does not mint fresh daily/weekly missions.
 * On Tauri there is no web fetch seam yet, so it bootstraps from device
 * time + high-water mark only.
 *
 * Blackjack follow-up (BlackjackCard.svelte, not owned here): pass explicit
 * kinds so payouts do not count as earned level XP:
 *   `spendXp(stake)`                          (already defaults to game_stake)
 *   `awardXp(next.payout, { kind: "game_payout", ref: "blackjack" })`
 * Same for Spellen.svelte `awardXp(award.awarded)` → add
 * `{ kind: "game_payout", ref: game }`. Until then those payouts append as
 * kind `mission` (the awardXp default) and do count towards earned.
 */
import { writable, get } from "svelte/store";
import {
  applyQuestEvent,
  dayEventKey,
  dayKey,
  emptyQuestState,
  rollState,
  sanitizeQuestState,
  type QuestDef,
  type QuestEvent,
  type QuestState,
} from "./quests.ts";
import {
  appendEntry,
  canonicalEntry,
  cardEntryId,
  deriveBalances,
  makeEntry,
  mergeLedgers,
  migrationEntryId,
  sanitizeLedger,
  verifyChain,
  type LedgerConflict,
  type LedgerEntry,
  type LedgerKind,
} from "./xp-ledger.ts";
import { trustedNow, trustedSeasonKey } from "./trusted-time.ts";
import {
  clearTrustedTime,
  getLastServerDateMs,
  getTrustedHighWaterMs,
  persistTrustedHighWaterMs,
} from "./web-session.ts";

const KEY = "friday_quests_v1";
export const XP_LEDGER_KEY = "friday_xp_ledger_v1";
export const XP_DEVICE_KEY = "friday_device_id_v1";

/** Events that should count at most once per calendar day. */
const DAY_EVENTS: ReadonlySet<QuestEvent> = new Set([
  "app_open",
  "agenda_checked",
  "grades_checked",
  "messages_checked",
  "plan_checked",
  "assignments_checked",
]);

// ------------------------------------------------------------------ storage

function lsGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined"
      ? localStorage.getItem(key)
      : null;
  } catch {
    return null;
  }
}

function lsSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // storage full or blocked: the in-memory state still works
  }
}

function lsRemove(key: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key);
  } catch {
    // ignore: clearing must never fail logout
  }
}

function randIdPart(): string {
  try {
    const c = globalThis.crypto as Crypto | undefined;
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
  } catch {
    // fall through to Math.random (non-secure contexts, old webviews)
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Stable per-device ledger segment id, persisted across reloads/logins. */
function loadDeviceId(): string {
  const raw = lsGet(XP_DEVICE_KEY);
  if (raw && /^[A-Za-z0-9-]{1,120}$/.test(raw)) return raw;
  const fresh = randIdPart().slice(0, 120);
  lsSet(XP_DEVICE_KEY, fresh);
  return fresh;
}

export const deviceId: string = loadDeviceId();

// -------------------------------------------------------------- trusted time

/**
 * Current trusted time in ms: device time corrected by the last captured
 * server `Date` header and the persisted high-water mark. The new mark is
 * persisted (only ever increases) on every call.
 */
export function trustedNowMs(): number {
  const r = trustedNow({
    deviceNow: Date.now(),
    serverDateMs: getLastServerDateMs(),
    highWaterMs: getTrustedHighWaterMs(),
  });
  persistTrustedHighWaterMs(r.highWaterMs);
  return r.nowMs;
}

function trustedDate(): Date {
  return new Date(trustedNowMs());
}

// -------------------------------------------------------------------- ledger

/** Season an entry belongs to: its `meta.season` stamp, else its timestamp's season. */
export function entrySeason(entry: LedgerEntry): string {
  const s = entry.meta?.["season"];
  if (typeof s === "string" && s) return s;
  return trustedSeasonKey(entry.t);
}

/**
 * Entries belonging to one season. Derivations (`deriveBalances`,
 * `walletXp`/`earnedXp` in quests.ts) have no season concept, so callers
 * filter first and derive from the result.
 */
export function entriesForSeason(
  entries: readonly LedgerEntry[],
  season: string,
): LedgerEntry[] {
  return entries.filter((e) => entrySeason(e) === season);
}

function seasonWallet(entries: readonly LedgerEntry[], season: string): number {
  return deriveBalances(entriesForSeason(entries, season)).wallet;
}

function loadLedgerEntries(): LedgerEntry[] {
  try {
    const raw = lsGet(XP_LEDGER_KEY);
    return sanitizeLedger(raw ? JSON.parse(raw) : null);
  } catch {
    return [];
  }
}

function loadState(now: Date): QuestState {
  try {
    const raw = lsGet(KEY);
    return rollState(
      sanitizeQuestState(raw ? JSON.parse(raw) : null, now),
      now,
    );
  } catch {
    return emptyQuestState(now);
  }
}

const initialNow = trustedDate();
let initialState = loadState(initialNow);
let initialLedger = loadLedgerEntries();

/**
 * Chain integrity of the persisted ledger. False means "unverified":
 * entries are kept and stay usable locally, never wiped (see xp-ledger.ts).
 */
export const ledgerVerified = writable<boolean>(verifyChain(initialLedger).ok);

/** All ledger entries of every season, in canonical (device, seq) order. */
export const xpLedger = writable<LedgerEntry[]>(initialLedger);

// One-time migration: fold the pre-ledger wallet (`friday_quests_v1`.xp)
// into the ledger exactly once. Only on the very first ledger init (empty
// ledger) — a user who started after the ledger existed earns entries
// directly, and re-checking "no migration entry" on later loads would
// double-count that already-ledgered XP. Built via makeEntry/appendEntry
// (not appendMigration) so the entry carries the meta.season stamp the
// season filter relies on; the id is the same migrationEntryId.
if (initialLedger.length === 0 && initialState.xp > 0) {
  const season = initialState.season;
  const amount = Math.floor(initialState.xp);
  const res = appendEntry(
    initialLedger,
    makeEntry(initialLedger, {
      id: migrationEntryId(season),
      t: initialNow.getTime(),
      device: deviceId,
      kind: "migration",
      delta: amount,
      ref: "friday_quests_v1",
      meta: { season },
    }),
  );
  if (res.added) {
    initialLedger = res.entries;
    xpLedger.set(initialLedger);
    ledgerVerified.set(verifyChain(initialLedger).ok);
  }
}

// Derived compat: state.xp always mirrors the current-season wallet once a
// ledger exists (also repairs a stale xp left by an external quests.set).
if (initialLedger.length > 0) {
  const wallet = seasonWallet(initialLedger, initialState.season);
  if (wallet !== initialState.xp)
    initialState = { ...initialState, xp: wallet };
}

export const quests = writable<QuestState>(initialState);

quests.subscribe((state) => {
  lsSet(KEY, JSON.stringify(state));
});

xpLedger.subscribe((entries) => {
  lsSet(XP_LEDGER_KEY, JSON.stringify(entries));
});

/**
 * Append one entry to this device's segment and publish it. Returns the
 * append result; on duplicate/conflict/rejection nothing is published.
 */
function buildAndAppend(draft: {
  id: string;
  t: number;
  kind: LedgerKind;
  delta: number;
  ref?: string;
  meta?: Record<string, unknown>;
}): ReturnType<typeof appendEntry> {
  const current = get(xpLedger);
  const entry = makeEntry(current, { ...draft, device: deviceId });
  const res = appendEntry(current, entry);
  if (res.added) xpLedger.set(res.entries);
  return res;
}

/** True when an append result means "already recorded" (idempotent replay). */
function alreadyRecorded(res: ReturnType<typeof appendEntry>): boolean {
  return res.added || (res.entry !== null && res.conflict === null);
}

/**
 * Publish a mutated quest state with `xp` re-derived as the current-season
 * wallet from the ledger (the compat invariant). With an empty ledger there
 * is nothing to derive from, so the state's own xp is kept as-is.
 */
function publishXp(state: QuestState): void {
  const entries = get(xpLedger);
  ledgerVerified.set(verifyChain(entries).ok);
  quests.set(
    entries.length > 0
      ? { ...state, xp: seasonWallet(entries, state.season) }
      : state,
  );
}

/** Forget ledger + trusted-time marks — call on logout alongside the other stores. */
export function clearXpLedger(): void {
  xpLedger.set([]);
  ledgerVerified.set(true);
  clearTrustedTime();
  lsRemove(XP_LEDGER_KEY);
}

// ------------------------------------------------------- sync publish helpers

/**
 * Publish a whole ledger as the local one: sanitize at the boundary, set
 * `ledgerVerified` from the chain check, persist (via the xpLedger
 * subscriber) and immediately re-derive `state.xp` as the current-season
 * wallet. A broken chain is reported (`verified: false`), never wiped —
 * entries stay published and usable locally, per xp-ledger.ts semantics.
 */
function publishLedger(entries: LedgerEntry[]): boolean {
  xpLedger.set(entries);
  publishXp(rollState(get(quests), trustedDate()));
  return get(ledgerVerified);
}

/** Replace the local ledger with `entries` (sanitized), re-deriving `xp`. */
export function replaceXpLedger(entries: readonly LedgerEntry[]): {
  entries: LedgerEntry[];
  verified: boolean;
} {
  const clean = sanitizeLedger(entries);
  const verified = publishLedger(clean);
  return { entries: clean, verified };
}

export interface MergeRemoteLedgerResult {
  /** The merged ledger now published locally. */
  entries: LedgerEntry[];
  /** Whether the merged ledger differs (by content) from the previous local one. */
  changed: boolean;
  /** Same-id/different-content collisions `mergeLedgers` resolved deterministically. */
  conflicts: LedgerConflict[];
  /** Chain integrity of the merged ledger; false means "unverified", not wiped. */
  verified: boolean;
}

/**
 * Merge another device's segment(s) into the local ledger (sync apply path):
 * union by entry id via `mergeLedgers`, then publish — sanitize, verify,
 * persist and immediately re-derive `state.xp` for the current season, so a
 * stale `quests.state` blob applied just before cannot leave a wrong wallet
 * on screen until the next local mutation. Idempotent: replaying the same
 * remote segment yields `changed: false` and no conflicts. Publishing
 * happens even when nothing changed, precisely so the xp re-derivation runs.
 */
export function mergeRemoteLedger(
  remoteEntries: readonly LedgerEntry[],
): MergeRemoteLedgerResult {
  const local = get(xpLedger);
  const merged = mergeLedgers(local, sanitizeLedger(remoteEntries));
  const verified = publishLedger(merged.entries);
  const same =
    local.length === merged.entries.length &&
    local.every(
      (e, i) => canonicalEntry(e) === canonicalEntry(merged.entries[i]),
    );
  return {
    entries: merged.entries,
    changed: !same,
    conflicts: merged.conflicts,
    verified,
  };
}

/**
 * Re-derive `state.xp` from the local ledger right now (rolled to today).
 * Sync uses this after applying a `quests.state` blob from a peer that sent
 * no ledger segments, so the blob's xp field cannot clobber the wallet the
 * local ledger already proves. No-op on the xp value when the ledger is
 * empty (`publishXp` keeps the state's own xp).
 */
export function rederiveQuestXp(): void {
  publishXp(rollState(get(quests), trustedDate()));
}

// ------------------------------------------------------------------ mutaties

/** The mission(s) just completed, for the small "Missie voltooid" toast. */
export const questToast = writable<{
  id: number;
  defs: QuestDef[];
  awarded: number;
} | null>(null);
let toastId = 0;

export function recordQuestEvent(
  event: QuestEvent,
  amount = 1,
  key?: string,
): void {
  const now = trustedDate();
  const dedupeKey =
    key ?? (DAY_EVENTS.has(event) ? dayEventKey(event, now) : undefined);
  const result = applyQuestEvent(get(quests), event, now, amount, dedupeKey);
  if (result.awarded > 0) {
    // One mission entry per awarding event (total after caps). The state
    // dedupe keys above guard replay; the random id only needs uniqueness.
    const res = buildAndAppend({
      id: `mission:${now.getTime()}:${randIdPart()}`,
      t: now.getTime(),
      kind: "mission",
      delta: result.awarded,
      ref: result.completed.map((q) => q.id).join(",") || event,
      meta: {
        season: result.state.season,
        event,
        day: result.state.day,
        week: result.state.week,
        quests: result.completed.map((q) => q.id),
      },
    });
    if (!alreadyRecorded(res)) {
      // Ledger rejected unexpectedly: keep the pre-ledger behaviour rather
      // than silently dropping earned XP.
      console.warn(
        "quests-store: mission-XP niet in ledger geschreven",
        res.error,
      );
      quests.set(result.state);
      if (result.completed.length > 0)
        questToast.set({
          id: ++toastId,
          defs: result.completed,
          awarded: result.awarded,
        });
      return;
    }
  }
  publishXp(result.state);
  if (result.completed.length > 0) {
    questToast.set({
      id: ++toastId,
      defs: result.completed,
      awarded: result.awarded,
    });
  }
}

export interface AwardXpOpts {
  /** Ledger kind; default "mission" (legacy callers). Blackjack should pass "game_payout". */
  kind?: LedgerKind;
  ref?: string;
  /** Idempotency key; default is a fresh random id (non-idempotent, legacy paths). */
  id?: string;
}

/** Add XP outside the mission caps: opened cards and Blackjack payouts. */
export function awardXp(amount: number, opts: AwardXpOpts = {}): void {
  const gain = Math.max(0, Math.floor(amount));
  if (gain <= 0) return;
  const now = trustedDate();
  const rolled = rollState(get(quests), now);
  const res = buildAndAppend({
    id: opts.id ?? `award:${now.getTime()}:${randIdPart()}`,
    t: now.getTime(),
    kind: opts.kind ?? "mission",
    delta: gain,
    ...(opts.ref !== undefined ? { ref: opts.ref } : {}),
    meta: { season: rolled.season },
  });
  if (!alreadyRecorded(res)) {
    console.warn("quests-store: XP niet in ledger geschreven", res.error);
    quests.set({ ...rolled, xp: rolled.xp + gain });
    return;
  }
  publishXp(rolled);
}

/** Try to spend XP. Returns false when the balance is not enough. */
export function spendXp(
  amount: number,
  opts: { kind?: "game_stake" | "stock_buy"; ref?: string; id?: string } = {},
): boolean {
  const stake = Math.max(0, Math.floor(amount));
  if (stake <= 0) return false;
  const now = trustedDate();
  const rolled = rollState(get(quests), now);
  const entries = get(xpLedger);
  const wallet =
    entries.length > 0 ? seasonWallet(entries, rolled.season) : rolled.xp;
  if (wallet < stake) {
    publishXp(rolled);
    return false;
  }
  const res = buildAndAppend({
    id: opts.id ?? `stake:${now.getTime()}:${randIdPart()}`,
    t: now.getTime(),
    kind: opts.kind ?? "game_stake",
    delta: -stake,
    ...(opts.ref !== undefined ? { ref: opts.ref } : {}),
    meta: { season: rolled.season },
  });
  if (!alreadyRecorded(res)) {
    // appendEntry rejected (overspend vs derived balance or a conflicting
    // id): the spend did not happen, so the balance must not move either.
    publishXp(rolled);
    return false;
  }
  publishXp(rolled);
  return true;
}

/**
 * Credit a grade card exactly once. The dedupe key survives collection resets
 * and syncs, so re-opening an old card cannot be used to farm XP. The ledger
 * entry (`cardEntryId`) is the second, idempotent guard.
 */
export function creditCardXpOnce(
  cardId: number | string,
  amount: number,
): void {
  const gain = Math.max(0, Math.floor(amount));
  if (gain <= 0) return;
  const now = trustedDate();
  const rolled = rollState(get(quests), now);
  const key = `cardxp:${cardId}`;
  if (rolled.seen[key]) {
    publishXp(rolled);
    return;
  }
  const next: QuestState = {
    ...rolled,
    cardXpCredited: rolled.cardXpCredited + gain,
    seen: { ...rolled.seen, [key]: dayKey(now) },
  };
  const res = buildAndAppend({
    id: cardEntryId(cardId),
    t: now.getTime(),
    kind: "card",
    delta: gain,
    ref: String(cardId),
    meta: { season: rolled.season },
  });
  if (!alreadyRecorded(res)) {
    console.warn("quests-store: kaart-XP niet in ledger geschreven", res.error);
    quests.set({ ...next, xp: rolled.xp + gain });
    return;
  }
  publishXp(next);
}

/**
 * One-time migration: fold XP from cards that were opened before the unified
 * wallet existed into `xp`. A card opened before this runs is already in
 * `cardXpCredited`, so it is not counted twice. The folded amount is also
 * appended to the ledger once (kind `card`, id `seed:cards:<season>`).
 */
export function seedCardXpOnce(currentSeasonXp: number): void {
  const points = Math.max(0, Math.floor(currentSeasonXp));
  const now = trustedDate();
  const rolled = rollState(get(quests), now);
  if (rolled.cardXpSeeded) return;
  const missing = Math.max(0, points - rolled.cardXpCredited);
  const next: QuestState = {
    ...rolled,
    cardXpCredited: Math.max(rolled.cardXpCredited, points),
    cardXpSeeded: true,
  };
  if (missing <= 0) {
    publishXp(next);
    return;
  }
  const res = buildAndAppend({
    id: `seed:cards:${rolled.season}`,
    t: now.getTime(),
    kind: "card",
    delta: missing,
    ref: "seedCardXpOnce",
    meta: { season: rolled.season },
  });
  if (!alreadyRecorded(res)) {
    console.warn(
      "quests-store: kaart-seed niet in ledger geschreven",
      res.error,
    );
    quests.set({ ...next, xp: rolled.xp + missing });
    return;
  }
  publishXp(next);
}
