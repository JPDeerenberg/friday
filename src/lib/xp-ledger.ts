/**
 * Append-only XP ledger: the single source of truth for the wallet and level.
 *
 * Pure logic, no `#lib` runtime imports, so it runs under plain Node tests
 * (same rule as `cards.ts` / `quests.ts`). Callers supply every timestamp
 * (trusted time, see `trusted-time.ts`); nothing here reads a clock, storage
 * or the network. Persistence and sync live in the store layer (wave 2).
 *
 * Model:
 *  - Balance is **derived**: `balanceOf(entries) === sum(delta)`. There is no
 *    stored `xp` number to edit independently of the entries that justify it.
 *  - `earned` (drives level, never decreases when entries are appended or
 *    merged) is the sum of the *earning* kinds only: mission, card, predict,
 *    migration. Game payouts and stock-sale proceeds go to the wallet but not
 *    to `earned`, so recycling a stake through push payouts cannot farm level,
 *    and losing a stake can never lower it.
 *  - `wallet` (`walletOf`) is the spendable balance, clamped at 0 for display
 *    and spend decisions. `appendEntry` rejects a local overspend outright;
 *    the clamp only matters when two devices spent concurrently and merged.
 *  - Ids are idempotency keys (`card:<gradeId>`, `mission:<quest>:<period>`,
 *    `homework:<lessonId>` …). Appending an id that already exists is a no-op;
 *    the same id with different content is a conflict and changes nothing.
 *
 * Per-device segments (the sync shape for wave 2): each device only appends
 * to its own segment (`device` + per-device `seq` starting at 1), so segments
 * merge by union (`mergeLedgers`) and never overwrite each other — unlike the
 * old last-writer-wins `quests.state` blob. `groupByDevice` / `segmentOf`
 * produce the per-device views a sync entry (`xp.ledger.<deviceId>`) carries.
 *
 * Tamper evidence — honest limits: each entry carries a synchronous FNV-based
 * hash chained over the previous entry *of the same device*
 * (`prevHash`/`hash`). This is dependency-free and synchronous on purpose (no
 * async WebCrypto in the pure core), and it is **tamper-evident, not secure**:
 * anyone can recompute the chain, so it catches accidental corruption and
 * casual edits, not a determined user editing their own client. PLAN 1.2's
 * keyed HMAC (OS keychain on native, non-extractable WebCrypto key on web)
 * is a wave-2 addition on top of this shape. A broken chain must surface as
 * "onbevestigd" (unverified), never as a wipe and never as shaming.
 */

export const LEDGER_KINDS = [
  "mission",
  "card",
  "predict",
  "game_stake",
  "game_payout",
  "stock_buy",
  "stock_sell",
  "migration",
] as const;

export type LedgerKind = (typeof LEDGER_KINDS)[number];

/** Kinds whose positive delta counts towards lifetime `earned` (level XP). */
export const EARNING_KINDS: ReadonlySet<LedgerKind> = new Set([
  "mission",
  "card",
  "predict",
  "migration",
]);

const KIND_SET: ReadonlySet<string> = new Set(LEDGER_KINDS);

export interface LedgerEntry {
  /** Idempotency key; globally unique per fact (e.g. `card:12345`). */
  id: string;
  /** Entry time in ms (caller's trusted clock, never read internally). */
  t: number;
  /** Owning device segment. Only that device writes these entries. */
  device: string;
  /** Per-device sequence number, starting at 1. */
  seq: number;
  kind: LedgerKind;
  /** Signed integer XP delta. Sign is constrained per kind (see validateEntry). */
  delta: number;
  /** Optional back-reference, e.g. the grade/quest/lesson the XP came from. */
  ref?: string;
  /** Optional small JSON metadata (ticker, prices, period keys, …). */
  meta?: Record<string, unknown>;
  /** Hash of the previous entry of the same device ("" for the genesis entry). */
  prevHash?: string;
  /** FNV-based chain hash over this entry (tamper-evident, not secure). */
  hash?: string;
}

/** Everything a caller must supply; `seq`/`prevHash`/`hash` are derived. */
export interface LedgerDraft {
  id: string;
  t: number;
  device: string;
  kind: LedgerKind;
  delta: number;
  ref?: string;
  meta?: Record<string, unknown>;
  /** Explicit seq overrides the per-device counter (repair flows only). */
  seq?: number;
  prevHash?: string;
}

export interface AppendResult {
  /** Ledger after the attempt (unchanged on duplicate/conflict/rejection). */
  entries: LedgerEntry[];
  added: boolean;
  /** The stored entry, or the existing entry on a duplicate. */
  entry: LedgerEntry | null;
  /** The pre-existing entry, when the id collided with different content. */
  conflict: LedgerEntry | null;
  /** Human-readable rejection reason, or null on success/duplicate. */
  error: string | null;
}

export interface LedgerConflict {
  id: string;
  kept: LedgerEntry;
  dropped: LedgerEntry;
}

export interface MergeResult {
  entries: LedgerEntry[];
  conflicts: LedgerConflict[];
}

export interface VerifyResult {
  ok: boolean;
  brokenAtId: string | null;
  reason: string | null;
}

export interface DerivedBalances {
  /** Raw sum of all deltas (= sumDelta). Negative only via merged/forged spends. */
  balance: number;
  /** Spendable wallet: balance clamped at 0. */
  wallet: number;
  /** Lifetime earning-kind XP this season; drives level, never decreases. */
  earned: number;
  /** Total XP spent (positive number): sum of negative deltas, negated. */
  spent: number;
}

// ------------------------------------------------------------------ hashing

/**
 * Deterministic JSON: object keys sorted recursively. Throws on values JSON
 * cannot represent exactly (undefined, functions, symbols, bigint, cycles,
 * non-finite numbers) so `meta` can never silently hash two ways.
 */
export function stableStringify(value: unknown): string {
  const seen = new Set<object>();
  const render = (v: unknown): string => {
    if (v === null) return "null";
    switch (typeof v) {
      case "string":
        return JSON.stringify(v);
      case "boolean":
        return v ? "true" : "false";
      case "number":
        if (!Number.isFinite(v)) throw new Error("stableStringify: non-finite");
        return JSON.stringify(v);
      case "object": {
        if (seen.has(v)) throw new Error("stableStringify: cycle");
        seen.add(v);
        try {
          if (Array.isArray(v)) return `[${v.map(render).join(",")}]`;
          const keys = Object.keys(v).sort();
          return `{${keys
            .map(
              (k) =>
                `${JSON.stringify(k)}:${render((v as Record<string, unknown>)[k])}`,
            )
            .join(",")}}`;
        } finally {
          seen.delete(v);
        }
      }
      default:
        throw new Error(`stableStringify: unsupported ${typeof v}`);
    }
  };
  return render(value);
}

function metaString(entry: LedgerEntry): string {
  if (entry.meta === undefined) return "null";
  try {
    return stableStringify(entry.meta);
  } catch {
    return "invalid-meta"; // validateEntry rejects these; hashing must not crash verify
  }
}

/** Canonical payload the chain hash covers (everything except `hash` itself). */
function hashPayload(entry: LedgerEntry): string {
  return [
    entry.id,
    entry.t,
    entry.device,
    entry.seq,
    entry.kind,
    entry.delta,
    entry.ref ?? "",
    metaString(entry),
    entry.prevHash ?? "",
  ].join("\u001f");
}

/**
 * Synchronous dependency-free chain hash: two FNV lanes (1a and 1, different
 * seeds) over the canonical payload, 16 hex chars. Tamper-evident only —
 * see the module header for what this does and does not stop.
 */
export function hashEntry(entry: LedgerEntry): string {
  const payload = hashPayload(entry);
  let a = 2166136261; // FNV offset basis
  let b = 2863311530; // second lane seed (arbitrary, fixed)
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b, 16777619) ^ c;
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return hex(a) + hex(b);
}

/** Full-content canonical string (incl. hash); merge conflicts compare this. */
export function canonicalEntry(entry: LedgerEntry): string {
  return stableStringify([
    entry.id,
    entry.t,
    entry.device,
    entry.seq,
    entry.kind,
    entry.delta,
    entry.ref ?? null,
    entry.meta === undefined ? null : metaString(entry),
    entry.prevHash ?? "",
    entry.hash ?? "",
  ]);
}

/** Return the entry with `prevHash` (default "") and `hash` filled in. */
export function sealEntry(entry: LedgerEntry): LedgerEntry {
  const sealed: LedgerEntry = { ...entry, prevHash: entry.prevHash ?? "" };
  return { ...sealed, hash: hashEntry(sealed) };
}

// ---------------------------------------------------------------- segments

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Deterministic ledger order: device-major, then seq — preserves chain order. */
export function sortLedger(entries: readonly LedgerEntry[]): LedgerEntry[] {
  return [...entries].sort(
    (x, y) =>
      cmpStr(x.device, y.device) ||
      x.seq - y.seq ||
      x.t - y.t ||
      cmpStr(x.id, y.id),
  );
}

/** One device's entries in chain order (seq ascending). */
export function segmentOf(
  entries: readonly LedgerEntry[],
  device: string,
): LedgerEntry[] {
  return entries
    .filter((e) => e.device === device)
    .sort((x, y) => x.seq - y.seq || x.t - y.t || cmpStr(x.id, y.id));
}

/** All per-device segments, keyed by device id (the wave-2 sync shape). */
export function groupByDevice(
  entries: readonly LedgerEntry[],
): Record<string, LedgerEntry[]> {
  const out: Record<string, LedgerEntry[]> = {};
  for (const e of sortLedger(entries)) (out[e.device] ??= []).push(e);
  return out;
}

/** Next per-device sequence number (1 for a device with no entries yet). */
export function nextSeq(
  entries: readonly LedgerEntry[],
  device: string,
): number {
  let max = 0;
  for (const e of entries) {
    if (e.device === device && Number.isInteger(e.seq) && e.seq > max)
      max = e.seq;
  }
  return max + 1;
}

/** Hash of a device segment's last entry, or "" when the segment is empty. */
export function segmentTailHash(
  entries: readonly LedgerEntry[],
  device: string,
): string {
  const seg = segmentOf(entries, device);
  const last = seg[seg.length - 1];
  return last?.hash ?? "";
}

// ---------------------------------------------------------------- validation

/**
 * Validate one entry structurally (not chain linkage — see verifyChain).
 * Returns an error string, or null when valid. Sign rules per kind keep
 * `earned` monotonic and the wallet meaningful: earning kinds only ever add,
 * stakes/buys only ever spend, payouts/sale proceeds never go negative.
 */
export function validateEntry(entry: LedgerEntry): string | null {
  if (!entry || typeof entry !== "object") return "entry is not an object";
  if (typeof entry.id !== "string" || !entry.id || entry.id.length > 200)
    return "id must be a non-empty string (max 200 chars)";
  if (
    typeof entry.device !== "string" ||
    !entry.device ||
    entry.device.length > 120
  )
    return "device must be a non-empty string (max 120 chars)";
  if (!Number.isInteger(entry.t) || entry.t < 0)
    return "t must be a non-negative integer timestamp (ms)";
  if (!Number.isInteger(entry.seq) || entry.seq < 1)
    return "seq must be an integer >= 1";
  if (!KIND_SET.has(entry.kind)) return `unknown kind: ${String(entry.kind)}`;
  if (!Number.isInteger(entry.delta)) return "delta must be an integer";
  if (EARNING_KINDS.has(entry.kind) && entry.delta <= 0)
    return `earning kind "${entry.kind}" must have delta > 0`;
  if (
    (entry.kind === "game_stake" || entry.kind === "stock_buy") &&
    entry.delta >= 0
  )
    return `"${entry.kind}" must have delta < 0`;
  if (
    (entry.kind === "game_payout" || entry.kind === "stock_sell") &&
    entry.delta < 0
  )
    return `"${entry.kind}" must have delta >= 0`;
  if (
    entry.ref !== undefined &&
    (typeof entry.ref !== "string" || !entry.ref || entry.ref.length > 500)
  )
    return "ref must be a non-empty string (max 500 chars) when present";
  if (
    entry.prevHash !== undefined &&
    (typeof entry.prevHash !== "string" || entry.prevHash.length > 128)
  )
    return "prevHash must be a string when present";
  if (
    entry.hash !== undefined &&
    (typeof entry.hash !== "string" || !entry.hash || entry.hash.length > 128)
  )
    return "hash must be a non-empty string when present";
  if (entry.meta !== undefined) {
    if (
      !entry.meta ||
      typeof entry.meta !== "object" ||
      Array.isArray(entry.meta)
    )
      return "meta must be a plain object when present";
    try {
      stableStringify(entry.meta);
    } catch {
      return "meta must be plain JSON data";
    }
  }
  return null;
}

export const isValidEntry = (entry: LedgerEntry): boolean =>
  validateEntry(entry) === null;

// ------------------------------------------------------------------- append

/** Build a sealed entry: derives seq/prevHash from the device segment tail. */
export function makeEntry(
  entries: readonly LedgerEntry[],
  draft: LedgerDraft,
): LedgerEntry {
  const entry: LedgerEntry = {
    id: draft.id,
    t: draft.t,
    device: draft.device,
    seq: draft.seq ?? nextSeq(entries, draft.device),
    kind: draft.kind,
    delta: draft.delta,
    prevHash: draft.prevHash ?? segmentTailHash(entries, draft.device),
  };
  if (draft.ref !== undefined) entry.ref = draft.ref;
  if (draft.meta !== undefined) entry.meta = draft.meta;
  return { ...entry, hash: hashEntry(entry) };
}

/**
 * Idempotently append one entry. Duplicate id + identical content is a no-op;
 * duplicate id + different content is a conflict (nothing changes); a spend
 * that would drive the (local, pre-merge) balance negative is rejected unless
 * `allowOverspend` is set (repair flows). An entry without `hash` is sealed
 * against its device segment tail; a provided hash is kept as-is so
 * `verifyChain` remains the judge.
 */
export function appendEntry(
  entries: readonly LedgerEntry[],
  entry: LedgerEntry,
  opts: { allowOverspend?: boolean } = {},
): AppendResult {
  const unchanged = (extra: Partial<AppendResult>): AppendResult => ({
    entries: entries as LedgerEntry[],
    added: false,
    entry: null,
    conflict: null,
    error: null,
    ...extra,
  });
  const err = validateEntry(entry);
  if (err) return unchanged({ error: err });

  const existing = findEntry(entries, entry.id);
  if (existing) {
    if (canonicalEntry(existing) === canonicalEntry(entry))
      return unchanged({ entry: existing });
    return unchanged({
      conflict: existing,
      error: `conflicting entry id "${entry.id}" already exists with different content`,
    });
  }

  if (
    entry.delta < 0 &&
    !opts.allowOverspend &&
    balanceOf(entries) + entry.delta < 0
  ) {
    return unchanged({
      error: `overspend: balance ${balanceOf(entries)} cannot cover delta ${entry.delta}`,
    });
  }

  const stored = entry.hash
    ? entry
    : sealEntry({
        ...entry,
        prevHash: entry.prevHash ?? segmentTailHash(entries, entry.device),
      });
  return {
    entries: [...entries, stored],
    added: true,
    entry: stored,
    conflict: null,
    error: null,
  };
}

// ------------------------------------------------------------------ derived

/** Raw sum of all deltas. The invariant is `balanceOf(entries) === sumDelta`. */
export function sumDelta(entries: readonly LedgerEntry[]): number {
  let total = 0;
  for (const e of entries)
    if (typeof e.delta === "number" && Number.isFinite(e.delta))
      total += e.delta;
  return total;
}

export const balanceOf = (entries: readonly LedgerEntry[]): number =>
  sumDelta(entries);

/** Lifetime earning-kind XP (mission/card/predict/migration). Level driver. */
export function earnedOf(entries: readonly LedgerEntry[]): number {
  let total = 0;
  for (const e of entries)
    if (EARNING_KINDS.has(e.kind) && e.delta > 0) total += e.delta;
  return total;
}

/** Spendable wallet: the derived balance, clamped at 0 (see header). */
export const walletOf = (entries: readonly LedgerEntry[]): number =>
  Math.max(0, balanceOf(entries));

export function deriveBalances(
  entries: readonly LedgerEntry[],
): DerivedBalances {
  const balance = balanceOf(entries);
  let spent = 0;
  for (const e of entries) if (e.delta < 0) spent -= e.delta;
  return {
    balance,
    wallet: Math.max(0, balance),
    earned: earnedOf(entries),
    spent,
  };
}

export function findEntry(
  entries: readonly LedgerEntry[],
  id: string,
): LedgerEntry | undefined {
  return entries.find((e) => e.id === id);
}

export const hasEntry = (
  entries: readonly LedgerEntry[],
  id: string,
): boolean => findEntry(entries, id) !== undefined;

// -------------------------------------------------------------------- merge

/**
 * Union two ledgers (or segments) by entry id — the two-device merge.
 * Identical ids with identical content dedupe to one. The same id with
 * different content (e.g. two devices minting the same migration, or a
 * tampered copy) resolves to a deterministic winner — the lexicographically
 * smaller canonical entry, independent of argument order — and is reported
 * in `conflicts` so the UI/sync layer can flag it, never silently drop it.
 */
export function mergeLedgers(
  local: readonly LedgerEntry[],
  remote: readonly LedgerEntry[],
): MergeResult {
  const byId = new Map<string, LedgerEntry>();
  const conflicts: LedgerConflict[] = [];
  const offer = (entry: LedgerEntry) => {
    const current = byId.get(entry.id);
    if (!current) {
      byId.set(entry.id, entry);
      return;
    }
    const a = canonicalEntry(current);
    const b = canonicalEntry(entry);
    if (a === b) return;
    const kept = a < b ? current : entry;
    const dropped = kept === current ? entry : current;
    byId.set(entry.id, kept);
    conflicts.push({ id: entry.id, kept, dropped });
  };
  for (const e of local) offer(e);
  for (const e of remote) offer(e);
  conflicts.sort((x, y) => cmpStr(x.id, y.id));
  return { entries: sortLedger([...byId.values()]), conflicts };
}

// ------------------------------------------------------------------- verify

function verifySegmentList(segment: LedgerEntry[]): VerifyResult {
  let expectedPrev = "";
  const seenSeq = new Set<number>();
  for (const e of segment) {
    const err = validateEntry(e);
    if (err) return { ok: false, brokenAtId: e.id ?? null, reason: err };
    if (seenSeq.has(e.seq))
      return {
        ok: false,
        brokenAtId: e.id,
        reason: `duplicate seq ${e.seq} for device "${e.device}"`,
      };
    seenSeq.add(e.seq);
    if ((e.prevHash ?? "") !== expectedPrev)
      return {
        ok: false,
        brokenAtId: e.id,
        reason: `prevHash does not match the previous entry of device "${e.device}"`,
      };
    if (!e.hash) return { ok: false, brokenAtId: e.id, reason: "missing hash" };
    if (e.hash !== hashEntry(e))
      return {
        ok: false,
        brokenAtId: e.id,
        reason: "hash mismatch (entry was altered)",
      };
    expectedPrev = e.hash;
  }
  return { ok: true, brokenAtId: null, reason: null };
}

/**
 * Verify every per-device hash chain in a (possibly merged) ledger, plus
 * global id uniqueness. Report-only: never throws, never mutates — the caller
 * decides what "broken" means (PLAN 1.2: mark unverified, keep the XP usable
 * locally, don't wipe).
 */
export function verifyChain(entries: readonly LedgerEntry[]): VerifyResult {
  const seenIds = new Set<string>();
  for (const e of entries) {
    if (seenIds.has(e.id))
      return {
        ok: false,
        brokenAtId: e.id,
        reason: `duplicate entry id "${e.id}"`,
      };
    seenIds.add(e.id);
  }
  for (const device of Object.keys(groupByDevice(entries)).sort()) {
    const r = verifySegmentList(segmentOf(entries, device));
    if (!r.ok) return r;
  }
  return { ok: true, brokenAtId: null, reason: null };
}

/** Verify a single device segment (an empty segment verifies trivially). */
export function verifySegment(
  entries: readonly LedgerEntry[],
  device: string,
): VerifyResult {
  return verifySegmentList(segmentOf(entries, device));
}

// ---------------------------------------------------------------- migration

/** Fixed id for the one migration entry per season (e.g. `migration:v1:2026-2027`). */
export function migrationEntryId(season?: string): string {
  const s = season && /^[A-Za-z0-9-]+$/.test(season) ? season : "default";
  return `migration:v1:${s}`;
}

/** Idempotency-key helper for opened-card XP, e.g. `cardEntryId(123)` → `card:123`. */
export const cardEntryId = (cardId: number | string): string =>
  `card:${cardId}`;

/**
 * Idempotency-key helper for stock XP effects: trade record ids are
 * `trade:<uuid>` (or a deterministic `trade:sell:<hash>` / `trade:legacy:<hash>`),
 * ledger ids are `stock:<tradeId>` with the `trade:` prefix stripped once, so
 * `stockEntryId("trade:abc")` → `stock:abc`. A trade can never pay or charge
 * twice, even when replayed/merged.
 */
export function stockEntryId(tradeId: string): string {
  const bare = tradeId.startsWith("trade:") ? tradeId.slice(6) : tradeId;
  return `stock:${bare}`;
}

export interface MigrationParams {
  device: string;
  /** Trusted timestamp (ms) supplied by the caller. */
  t: number;
  /** Old wallet XP from `friday_quests_v1` to fold in (floored, must be > 0). */
  amount: number;
  season?: string;
}

/** Build the sealed migration entry for `amount` (does not append it). */
export function makeMigrationEntry(
  entries: readonly LedgerEntry[],
  params: MigrationParams,
): LedgerEntry {
  const amount = Number.isFinite(params.amount)
    ? Math.floor(params.amount)
    : Number.NaN;
  return makeEntry(entries, {
    id: migrationEntryId(params.season),
    t: params.t,
    device: params.device,
    kind: "migration",
    delta: amount,
    ref: "friday_quests_v1",
  });
}

/**
 * Append the migration entry unless this ledger already has one for the
 * season — running it twice (or on every app start) mints the old XP once.
 * Zero/negative amounts are rejected by entry validation; callers should
 * skip migration entirely when the old balance is 0. Across devices, both
 * may mint it locally; `mergeLedgers` then keeps exactly one copy (flagged
 * as a conflict), so the merged balance still counts it once.
 */
export function appendMigration(
  entries: readonly LedgerEntry[],
  params: MigrationParams,
): AppendResult {
  const existing = findEntry(entries, migrationEntryId(params.season));
  if (existing)
    return {
      entries: entries as LedgerEntry[],
      added: false,
      entry: existing,
      conflict: null,
      error: null,
    };
  return appendEntry(entries, makeMigrationEntry(entries, params));
}

// ------------------------------------------------------------------ sanitize

/**
 * Defensive load boundary for stored/synced ledgers (same role as
 * `sanitizeQuestState`): drop anything invalid, dedupe by id (first wins),
 * return canonically sorted valid entries. Chain integrity is a separate
 * question (`verifyChain`) — a broken chain is flagged, not dropped here.
 */
export function sanitizeLedger(raw: unknown): LedgerEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LedgerEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const e = item as LedgerEntry;
    if (validateEntry(e) !== null) continue;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e.meta ? { ...e, meta: { ...e.meta } } : { ...e });
  }
  return sortLedger(out);
}
