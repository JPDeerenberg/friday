/**
 * Persisted mission/XP state plus the small API the rest of the app calls:
 * `recordQuestEvent("homework_done", 1, homeworkKey(id))`,
 * `awardXp(card.xp)`, `spendXp(wager)` and `seedCardXpOnce(...)`.
 *
 * All mutations roll the state to today first. Dedupe keys are written even
 * when no mission is active, so repeated actions can never inflate progress.
 *
 * XP ledger is the ONLY source of truth (X-2):
 *  - The wallet (`quests.xp`) is always derived from the season-filtered
 *    ledger entries via `deriveBalances`. There is no code path that adds to
 *    `xp` when an `appendEntry` failed; the old fallback branches are gone.
 *  - On a transient ledger failure nothing visible changes: the failure is
 *    logged to a small diagnostics ring buffer and (for durable credits —
 *    cards, seeds, awards) the exact draft is persisted under
 *    `friday_xp_pending_v1` and retried on the next start / sync.
 *  - Card XP eligibility is the absence of ledger entry `card:<id>` (the
 *    ledger is append-only and never pruned), NOT the prunable `seen` map.
 *    `resetCollection()` hides cards again but never touches the ledger.
 *  - With sync enabled, card/seed XP is queued until the first successful
 *    sync of this session (`markXpSyncCompleted()` is called by the sync
 *    layer) so a fresh device cannot re-credit cards before merging the
 *    remote ledger.
 *
 * Season filtering: `rollState` zeroes the compat `xp` at the August season
 * roll, but ledger entries are never deleted. Every entry this store appends
 * carries `meta.season` (the rolled state's season at append time), and
 * derivations filter to the current season first — `deriveBalances` itself
 * has no season concept. Unstamped foreign entries fall back to the season of
 * their trusted timestamp (`trustedSeasonKey(t)`). Note the stamp deliberately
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
  findEntry,
  hasEntry,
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
export const XP_PENDING_KEY = "friday_xp_pending_v1";
/** Sync settings key (kept in sync-types.ts; read directly to avoid an import cycle). */
const SYNC_SETTINGS_KEY = "friday_sync_settings_v1";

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

// ------------------------------------------------------- diagnostics ring

export const XP_DIAG_LIMIT = 50;

export interface XpDiagEntry {
  /** Epoch millis. */
  ts: number;
  /** Operation that tried to write the ledger (e.g. "awardXp", "creditCardXpOnce"). */
  op: string;
  /** Entry id involved, when known (never a secret/content). */
  id?: string;
  /** Rejection reason from appendEntry. */
  error: string;
}

const xpDiag: XpDiagEntry[] = [];

/** Record one failed ledger mutation. Never throws; newest first on read. */
export function recordXpDiag(entry: Omit<XpDiagEntry, "ts">): void {
  try {
    xpDiag.push({ ...entry, ts: Date.now() });
    while (xpDiag.length > XP_DIAG_LIMIT) xpDiag.shift();
  } catch {
    // diagnostics must never break the wallet
  }
}

export function getXpDiagnostics(): XpDiagEntry[] {
  return [...xpDiag].reverse();
}

export function clearXpDiagnostics(): void {
  xpDiag.length = 0;
}

// ------------------------------------------------------- pending XP credits

interface PendingXpOp {
  /** Ledger entry id (also the queue key; first content wins). */
  id: string;
  t: number;
  kind: LedgerKind;
  delta: number;
  ref?: string;
  meta?: Record<string, unknown>;
  op: "card" | "seed" | "award" | "mission";
}

function sanitizePending(raw: unknown): PendingXpOp[] {
  if (!Array.isArray(raw)) return [];
  const ops: PendingXpOp[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.id !== "string" ||
      !r.id ||
      r.id.length > 200 ||
      seen.has(r.id)
    )
      continue;
    if (typeof r.t !== "number" || !Number.isInteger(r.t) || r.t < 0) continue;
    if (typeof r.delta !== "number" || !Number.isInteger(r.delta)) continue;
    if (
      r.kind !== "card" &&
      r.kind !== "mission" &&
      r.kind !== "predict" &&
      r.kind !== "game_payout" &&
      r.kind !== "migration"
    )
      continue;
    const opKind: PendingXpOp["op"] =
      r.op === "card" || r.op === "seed" || r.op === "mission" ? r.op : "award";
    const op: PendingXpOp = {
      id: r.id,
      t: r.t,
      kind: r.kind,
      delta: r.delta,
      op: opKind,
    };
    if (typeof r.ref === "string" && r.ref) op.ref = r.ref;
    if (r.meta && typeof r.meta === "object" && !Array.isArray(r.meta)) {
      try {
        const rendered = JSON.stringify(r.meta);
        if (rendered && rendered.length < 4000) {
          op.meta = JSON.parse(rendered) as Record<string, unknown>;
        }
      } catch {
        // skip invalid meta
      }
    }
    seen.add(op.id);
    ops.push(op);
  }
  return ops;
}

function loadPendingOps(): PendingXpOp[] {
  try {
    const raw = lsGet(XP_PENDING_KEY);
    return raw ? sanitizePending(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

let pendingOps: PendingXpOp[] = loadPendingOps();

function persistPendingOps(): void {
  if (pendingOps.length === 0) lsRemove(XP_PENDING_KEY);
  else lsSet(XP_PENDING_KEY, JSON.stringify(pendingOps));
}

/** Queue a durable draft for retry. The first draft for an id wins (content computed once). */
function enqueuePending(op: PendingXpOp): void {
  if (pendingOps.some((p) => p.id === op.id)) return;
  if (hasEntry(get(xpLedger), op.id)) return;
  pendingOps.push(op);
  persistPendingOps();
}

function removePendingOp(id: string): void {
  const before = pendingOps.length;
  pendingOps = pendingOps.filter((p) => p.id !== id);
  if (pendingOps.length !== before) persistPendingOps();
}

/** Pending durable card/seed/award drafts waiting for sync or a ledger retry. */
export function getPendingXpOps(): ReadonlyArray<Readonly<PendingXpOp>> {
  return pendingOps.map((p) => ({ ...p }));
}

// ------------------------------------------------------- sync gating (X-3)

/**
 * Whether sync is enabled for quests on this device. Mirrors the fallback in
 * sync-service `loadSyncSettings()`: missing settings mean enabled, and an
 * explicit `enabled: false` or `categories.quests.enabled: false` disables it.
 */
function isQuestSyncEnabled(): boolean {
  const raw = lsGet(SYNC_SETTINGS_KEY);
  if (!raw) return true;
  try {
    const parsed = JSON.parse(raw) as {
      enabled?: unknown;
      categories?: { quests?: { enabled?: unknown } };
    };
    if (parsed?.enabled === false) return false;
    if (parsed?.categories?.quests?.enabled === false) return false;
    return true;
  } catch {
    return true;
  }
}

/** True once this session has completed at least one successful sync. */
let xpSyncSessionReady = false;

/** True while card/seed XP must wait for the first successful sync of the session. */
export function isXpSyncGating(): boolean {
  return isQuestSyncEnabled() && !xpSyncSessionReady;
}

export function isXpSyncSessionReady(): boolean {
  return xpSyncSessionReady;
}

/**
 * Called by the sync layer after the first successful sync of this session.
 * Opens the card-XP gate and flushes queued credits idempotently.
 */
export function markXpSyncCompleted(): number {
  xpSyncSessionReady = true;
  return flushPendingXpCredits();
}

/** Test/toggle helper: clear the per-session "sync succeeded" flag. */
export function __resetXpSyncSessionForTests(): void {
  xpSyncSessionReady = false;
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

/** Wallet for a season from an arbitrary ledger list (sync join helper). */
export function ledgerWallet(
  entries: readonly LedgerEntry[],
  season: string,
): number {
  return seasonWallet(entries, season);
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
  } else {
    recordXpDiag({
      op: "migrate",
      id: migrationEntryId(season),
      error: res.error ?? "migration rejected",
    });
  }
}

// Derived compat: state.xp ALWAYS mirrors the current-season wallet from the
// ledger (0 with an empty ledger; the one-time migration above folded any
// pre-ledger wallet into an entry first).
initialState = {
  ...initialState,
  xp: seasonWallet(initialLedger, initialState.season),
};

export const quests = writable<QuestState>(initialState);

quests.subscribe((state) => {
  lsSet(KEY, JSON.stringify(state));
});

xpLedger.subscribe((entries) => {
  lsSet(XP_LEDGER_KEY, JSON.stringify(entries));
});

/** Optional test seam: force `buildAndAppend` to reject like a failed ledger write. */
let appendGuardForTests: ((entry: LedgerEntry) => string | null) | null = null;
export function __setXpAppendGuardForTests(
  guard: ((entry: LedgerEntry) => string | null) | null,
): void {
  appendGuardForTests = guard;
}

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
  if (appendGuardForTests) {
    const guarded = appendGuardForTests(entry);
    if (guarded) {
      return {
        entries: current,
        added: false,
        entry: null,
        conflict: null,
        error: guarded,
      };
    }
  }
  const res = appendEntry(current, entry);
  if (res.added) xpLedger.set(res.entries);
  return res;
}

/** True when an append result means "already recorded" (idempotent replay). */
function alreadyRecorded(res: ReturnType<typeof appendEntry>): boolean {
  return res.added || (res.entry !== null && res.conflict === null);
}

/**
 * Publish a mutated quest state with `xp` ALWAYS re-derived as the
 * current-season wallet from the ledger (the compat invariant).
 */
function publishXp(state: QuestState): void {
  const entries = get(xpLedger);
  ledgerVerified.set(verifyChain(entries).ok);
  quests.set({ ...state, xp: seasonWallet(entries, state.season) });
}

/** Forget ledger + pending credits + trusted-time marks — call on logout. */
export function clearXpLedger(): void {
  xpLedger.set([]);
  ledgerVerified.set(true);
  pendingOps = [];
  persistPendingOps();
  clearXpDiagnostics();
  clearTrustedTime();
  lsRemove(XP_LEDGER_KEY);
  quests.update((s) => ({ ...s, xp: 0 }));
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
 * local ledger already proves.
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
    // One deterministic ledger entry per completed mission/period so two
    // devices completing the same mission offline dedupe by entry id. Old
    // random-id mission entries remain valid and are never rewritten.
    for (const award of result.awards) {
      if (award.xp <= 0) continue;
      const id = `mission:${award.quest.id}:${award.periodKey}`;
      const res = buildAndAppend({
        id,
        t: now.getTime(),
        kind: "mission",
        delta: award.xp,
        ref: award.quest.id,
        meta: {
          season: result.state.season,
          event,
          day: result.state.day,
          week: result.state.week,
          quests: [award.quest.id],
        },
      });
      if (!alreadyRecorded(res)) {
        // Ledger rejected: nothing visible changes — no state mutation, no
        // toast, no unbacked XP. Log for diagnostics; the user action can be
        // retried normally later.
        recordXpDiag({
          op: "recordQuestEvent",
          id: `mission:${event}`,
          error: res.error ?? "ledger rejected mission XP",
        });
        return;
      }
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
  /**
   * Queue a durable retry on transient ledger failure (default true).
   * Stock trades set false: they only commit the trade after the XP entry
   * succeeded, so a queued payout must not be credited without the trade.
   */
  retryOnFailure?: boolean;
}

/**
 * Add XP outside the mission caps: opened cards, Blackjack payouts and stock
 * sales. Returns true when the entry is in the ledger (added or already
 * recorded), false when the ledger rejected it (balance never changes).
 */
export function awardXp(amount: number, opts: AwardXpOpts = {}): boolean {
  const gain = Math.max(0, Math.floor(amount));
  if (gain <= 0) return true;
  const now = trustedDate();
  const rolled = rollState(get(quests), now);
  const id = opts.id ?? `award:${now.getTime()}:${randIdPart()}`;
  if (opts.id && hasEntry(get(xpLedger), id)) {
    // Explicit id is an idempotency key: the fact is already recorded,
    // never add a fallback amount even when the call retries with new meta.
    publishXp(rolled);
    return true;
  }
  const draft = {
    id,
    t: now.getTime(),
    kind: opts.kind ?? ("mission" as LedgerKind),
    delta: gain,
    ...(opts.ref !== undefined ? { ref: opts.ref } : {}),
    meta: { season: rolled.season },
  };
  const res = buildAndAppend(draft);
  if (!alreadyRecorded(res)) {
    recordXpDiag({
      op: "awardXp",
      id,
      error: res.error ?? "ledger rejected award",
    });
    if (opts.retryOnFailure !== false && !res.conflict) {
      enqueuePending({ ...draft, op: "award" });
    }
    publishXp(rolled);
    return false;
  }
  publishXp(rolled);
  return true;
}

/** Try to spend XP. Returns false when the balance is not enough or the ledger rejects. */
export function spendXp(
  amount: number,
  opts: { kind?: "game_stake" | "stock_buy"; ref?: string; id?: string } = {},
): boolean {
  const stake = Math.max(0, Math.floor(amount));
  if (stake <= 0) return false;
  const now = trustedDate();
  const rolled = rollState(get(quests), now);
  const entries = get(xpLedger);
  const wallet = seasonWallet(entries, rolled.season);
  if (wallet < stake) {
    publishXp(rolled);
    return false;
  }
  const id = opts.id ?? `stake:${now.getTime()}:${randIdPart()}`;
  if (opts.id) {
    const existing = findEntry(entries, id);
    if (existing) {
      // Same explicit id replayed: a spend is already recorded. Different
      // content is a conflict, which still means the balance must not move.
      publishXp(rolled);
      return existing.kind === "stock_buy" || existing.kind === "game_stake";
    }
  }
  const res = buildAndAppend({
    id,
    t: now.getTime(),
    kind: opts.kind ?? "game_stake",
    delta: -stake,
    ...(opts.ref !== undefined ? { ref: opts.ref } : {}),
    meta: { season: rolled.season },
  });
  if (!alreadyRecorded(res)) {
    recordXpDiag({
      op: "spendXp",
      id,
      error: res.error ?? "ledger rejected spend",
    });
    publishXp(rolled);
    return false;
  }
  publishXp(rolled);
  return true;
}

/**
 * Credit a grade card exactly once. Eligibility is the permanent ledger
 * tombstone `card:<id>` (ledger entries are never pruned), not the `seen`
 * map. With sync enabled before the first successful sync of the session the
 * draft is queued idempotently and flushed after sync.
 */
export function creditCardXpOnce(
  cardId: number | string,
  amount: number,
): boolean {
  const gain = Math.max(0, Math.floor(amount));
  if (gain <= 0) return false;
  if (!isXpSyncGating() && pendingOps.length > 0) flushPendingXpCredits();
  const now = trustedDate();
  const rolled = rollState(get(quests), now);
  const id = cardEntryId(cardId);
  const entries = get(xpLedger);
  if (hasEntry(entries, id) || pendingOps.some((p) => p.id === id)) {
    publishXp(rolled);
    return false;
  }
  const draft = {
    id,
    t: now.getTime(),
    kind: "card" as const,
    delta: gain,
    ref: String(cardId),
    meta: { season: rolled.season },
  };
  const next: QuestState = {
    ...rolled,
    cardXpCredited: rolled.cardXpCredited + gain,
  };
  if (isXpSyncGating()) {
    enqueuePending({ ...draft, op: "card" });
    publishXp(next);
    return false;
  }
  const res = buildAndAppend(draft);
  if (!alreadyRecorded(res)) {
    recordXpDiag({
      op: "creditCardXpOnce",
      id,
      error: res.error ?? "ledger rejected card XP",
    });
    if (!res.conflict) {
      enqueuePending({ ...draft, op: "card" });
      publishXp(next);
    } else {
      publishXp(rolled);
    }
    return false;
  }
  publishXp(next);
  return true;
}

/**
 * One-time migration: fold XP from cards that were opened before the unified
 * wallet existed into the ledger. Deterministic id `seed:cards:<season>`;
 * content computed once into the pending queue / ledger and never re-seeded
 * after a collection reset (even if `missing` would differ).
 */
export function seedCardXpOnce(currentSeasonXp: number): void {
  const points = Math.max(0, Math.floor(currentSeasonXp));
  if (!isXpSyncGating() && pendingOps.length > 0) flushPendingXpCredits();
  const now = trustedDate();
  const rolled = rollState(get(quests), now);
  const season = rolled.season;
  const id = `seed:cards:${season}`;
  const entries = get(xpLedger);
  if (hasEntry(entries, id)) {
    // Permanent ledger tombstone: already seeded (even for another amount).
    publishXp(rolled.cardXpSeeded ? rolled : { ...rolled, cardXpSeeded: true });
    return;
  }
  if (rolled.cardXpSeeded) {
    publishXp(rolled);
    return;
  }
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
  const draft = {
    id,
    t: now.getTime(),
    kind: "card" as const,
    delta: missing,
    ref: "seedCardXpOnce",
    meta: { season },
  };
  if (isXpSyncGating() || pendingOps.some((p) => p.id === id)) {
    enqueuePending({ ...draft, op: "seed" });
    publishXp(next);
    return;
  }
  const res = buildAndAppend(draft);
  if (!alreadyRecorded(res)) {
    recordXpDiag({
      op: "seedCardXpOnce",
      id,
      error: res.error ?? "ledger rejected card seed",
    });
    if (!res.conflict) {
      enqueuePending({ ...draft, op: "seed" });
      publishXp(next);
    } else {
      // Same id already exists with different content: never re-seed/fallback.
      publishXp({ ...rolled, cardXpSeeded: true });
    }
    return;
  }
  publishXp(next);
}

/**
 * Retry queued durable XP credits (cards/seeds/awards) against the ledger.
 * No-op while the session sync gate is closed. Idempotent by entry id:
 * entries already in the ledger (including synced remote tombstones) are
 * dropped from the queue without crediting again.
 */
export function flushPendingXpCredits(): number {
  if (isXpSyncGating()) return 0;
  let applied = 0;
  for (const op of [...pendingOps]) {
    const current = get(xpLedger);
    if (hasEntry(current, op.id)) {
      removePendingOp(op.id);
      continue;
    }
    const draft = {
      id: op.id,
      t: op.t,
      kind: op.kind,
      delta: op.delta,
      ...(op.ref !== undefined ? { ref: op.ref } : {}),
      ...(op.meta !== undefined ? { meta: op.meta } : {}),
    };
    const res = buildAndAppend(draft);
    if (res.added || alreadyRecorded(res)) {
      if (res.added) applied += 1;
      removePendingOp(op.id);
    } else if (res.conflict) {
      recordXpDiag({
        op: `flush:${op.op}`,
        id: op.id,
        error: res.error ?? "ledger conflict while flushing pending XP",
      });
      removePendingOp(op.id);
    } else {
      recordXpDiag({
        op: `flush:${op.op}`,
        id: op.id,
        error: res.error ?? "ledger rejected pending XP",
      });
      // Keep the draft for the next start.
    }
  }
  publishXp(rollState(get(quests), trustedDate()));
  return applied;
}

// Retry durable credits left by a previous start (when sync is not gating).
if (!isXpSyncGating() && pendingOps.length > 0) flushPendingXpCredits();

// A successful sync dispatches SYNC_DB_KEY ("friday_sync_v1"); listen for it
// so the card-XP gate opens even before/without an explicit sync-service hook
// (sync-service may also call markXpSyncCompleted() directly).
try {
  const target = globalThis as unknown as {
    addEventListener?: (type: string, listener: () => void) => void;
  };
  target.addEventListener?.("friday_sync_v1", () => {
    markXpSyncCompleted();
  });
} catch {
  // non-browser test/runtime: the explicit hook still works
}
