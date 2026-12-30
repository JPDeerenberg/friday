import { stableHash } from "./sync-codec.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";
import type { FriendsState } from "./friends-state.ts";
import type { SyncEntry } from "./sync-types.ts";

/** Deletion tombstones stay long enough for every device to see them, then GC. */
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/** Plan history kept in sync (completed/dismissed older than this are compacted). */
export const PLAN_SYNC_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_SYNC_FRIENDS = 20;
export const MAX_SHARED_LESSONS_SYNC = 200;
export const MAX_CALENDAR_OVERRIDES = 500;
export const MAX_CALENDAR_OVERRIDES_CHARS = 12_000;

function validClock(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

export function entryNewer(a: SyncEntry, b: SyncEntry | undefined): boolean {
  if (!b) return true;
  if (a.rev !== b.rev) return a.rev > b.rev;
  const ac = validClock(a.clock);
  const bc = validClock(b.clock);
  if (ac !== null && bc !== null) {
    // Both entries carry the logical clock: prefer the later causal write and
    // ignore device wall clocks completely on a tie (rev+clock equal). A
    // clock-skewed device can therefore never win by having a later timestamp.
    if (ac !== bc) return ac > bc;
    return a.device > b.device;
  }
  // Legacy entries without a clock: keep the old behaviour.
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt;
  return a.device > b.device;
}

/** Highest logical clock known across entries/meta values. */
export function maxLogicalClock(
  values: Iterable<{ clock?: number } | null | undefined>,
): number {
  let max = 0;
  for (const value of values) {
    const c = validClock(value?.clock);
    if (c !== null && c > max) max = c;
  }
  return max;
}

function samePayload(a: SyncEntry, b: SyncEntry): boolean {
  return (
    a.category === b.category &&
    !!a.deleted === !!b.deleted &&
    stableHash(a.value) === stableHash(b.value)
  );
}

/** Higher rev/clock (and updatedAt for legacy entries), ignoring device id. */
function higherMeta(a: SyncEntry, b: SyncEntry): boolean {
  if (a.rev !== b.rev) return a.rev > b.rev;
  const ac = validClock(a.clock);
  const bc = validClock(b.clock);
  if (ac !== null && bc !== null && ac !== bc) return ac > bc;
  return a.updatedAt > b.updatedAt;
}

export interface MergeJoinContext {
  now: number;
  /** True when the local (side a) entry wins LWW over the remote entry. */
  aNewer: boolean;
  aFallbackAt: number;
  bFallbackAt: number;
  localEntry: SyncEntry;
  remoteEntry: SyncEntry;
  /** Full local/remote entry maps (for sidecar lookups). */
  localEntries: ReadonlyMap<string, SyncEntry>;
  remoteEntries: ReadonlyMap<string, SyncEntry>;
}

export type MergeJoinFn = (
  a: unknown,
  b: unknown,
  ctx: MergeJoinContext,
) => unknown;

export interface MergeEntriesOptions {
  now?: number;
  joinFor?: (key: string) => MergeJoinFn | undefined;
  /** Previously applied per-key meta; skips re-applying unchanged remote-only keys. */
  meta?: Record<
    string,
    {
      rev: number;
      updatedAt: number;
      hash: string;
      clock?: number;
      deleted?: boolean;
    }
  >;
}

export function mergeEntries(
  local: SyncEntry[],
  remote: SyncEntry[],
  unseen: ReadonlySet<string> = new Set(),
  opts: MergeEntriesOptions = {},
): { merged: SyncEntry[]; fromRemote: SyncEntry[]; conflicts: number } {
  const map = new Map<string, SyncEntry>();
  for (const entry of local) map.set(entry.key, entry);
  const localMap = new Map(map);
  const remoteMap = new Map<string, SyncEntry>();
  for (const entry of remote) remoteMap.set(entry.key, entry);
  let conflicts = 0;
  const fromRemote: SyncEntry[] = [];
  for (const entry of remote) {
    const current = map.get(entry.key);
    if (!current) {
      map.set(entry.key, entry);
      const known = opts.meta?.[entry.key];
      const hash = entry.deleted ? "" : stableHash(entry.value);
      const entryClock = validClock(entry.clock);
      const knownClock = validClock(known?.clock);
      const alreadyApplied =
        !!known &&
        known.rev === entry.rev &&
        known.updatedAt === entry.updatedAt &&
        known.hash === hash &&
        !!known.deleted === !!entry.deleted &&
        (knownClock ?? null) === (entryClock ?? null);
      if (!alreadyApplied) fromRemote.push(entry);
      continue;
    }
    // Same value/deleted/category: nothing to apply or report as a conflict,
    // even when the device id would break a rev+clock tie or the local key is
    // an unseen fresh default that matches the remote value. Keep the higher
    // rev/clock in meta so the document converges without a rewrite loop.
    if (samePayload(entry, current)) {
      if (higherMeta(entry, current)) map.set(entry.key, entry);
      continue;
    }
    // A local key with no meta entry is a fresh default (or a newly added
    // setting), not a user edit: an existing remote value always wins.
    if (unseen.has(entry.key)) {
      map.set(entry.key, entry);
      fromRemote.push(entry);
      continue;
    }
    const join = opts.joinFor?.(entry.key);
    if (join && !current.deleted && !entry.deleted) {
      const remoteNewer = entryNewer(entry, current);
      const aNewer = !remoteNewer;
      const winner = aNewer ? current : entry;
      const joined = join(current.value, entry.value, {
        now: opts.now ?? Date.now(),
        aNewer,
        aFallbackAt: current.updatedAt,
        bFallbackAt: entry.updatedAt,
        localEntry: current,
        remoteEntry: entry,
        localEntries: localMap,
        remoteEntries: remoteMap,
      });
      if (joined !== undefined && joined !== null) {
        const joinedHash = stableHash(joined);
        const winnerHash = stableHash(winner.value);
        const localHash = stableHash(current.value);
        if (joinedHash === winnerHash) {
          // The union is exactly the LWW winner: keep that entry unchanged.
          if (!aNewer) {
            map.set(entry.key, entry);
            fromRemote.push(entry);
            if (current.rev > 0 && entry.rev > 0) conflicts += 1;
          }
          continue;
        }
        const synthetic: SyncEntry = {
          key: entry.key,
          category: winner.category,
          rev: Math.max(current.rev, entry.rev) + 1,
          updatedAt: Math.max(current.updatedAt, entry.updatedAt),
          device: winner.device,
          clock:
            Math.max(
              validClock(current.clock) ?? 0,
              validClock(entry.clock) ?? 0,
            ) + 1,
          value: joined,
        };
        map.set(entry.key, synthetic);
        // A pure union is not reported as an overwrite conflict. Apply it
        // locally only when the local store does not already hold the union.
        if (joinedHash !== localHash) fromRemote.push(synthetic);
        continue;
      }
    }
    if (entryNewer(entry, current)) {
      map.set(entry.key, entry);
      fromRemote.push(entry);
      if (current.rev > 0 && entry.rev > 0) conflicts += 1;
    }
  }
  return { merged: [...map.values()], fromRemote, conflicts };
}

export function comparableEntry(entry: SyncEntry): string {
  // `device` is only a tie-breaker for genuinely different writes; the local
  // collector re-stamps unchanged remote entries with its own device id.
  return stableHash({
    key: entry.key,
    category: entry.category,
    rev: entry.rev,
    updatedAt: entry.updatedAt,
    clock: validClock(entry.clock),
    deleted: entry.deleted ?? false,
    value: entry.value,
  });
}

export function entriesEqual(a: SyncEntry[], b: SyncEntry[]): boolean {
  if (a.length !== b.length) return false;
  const remote = new Map(b.map((entry) => [entry.key, comparableEntry(entry)]));
  return a.every((entry) => remote.get(entry.key) === comparableEntry(entry));
}

export function isTombstoneExpired(
  entry: { deleted?: boolean; updatedAt: number },
  now: number,
  retentionMs: number = TOMBSTONE_RETENTION_MS,
): boolean {
  if (!entry.deleted) return false;
  const cutoff = now - Math.max(0, retentionMs);
  return entry.updatedAt < cutoff;
}

/**
 * Drop tombstones older than the retention window from a merged entry list.
 * Only call after a complete remote read; recent tombstones are preserved so
 * a delete keeps winning over stale upserts from an offline device.
 */
export function pruneDeletedEntries(
  entries: SyncEntry[],
  now: number,
  retentionMs: number = TOMBSTONE_RETENTION_MS,
): { entries: SyncEntry[]; prunedKeys: Set<string> } {
  const prunedKeys = new Set<string>();
  const kept: SyncEntry[] = [];
  for (const entry of entries) {
    if (isTombstoneExpired(entry, now, retentionMs)) {
      prunedKeys.add(entry.key);
      continue;
    }
    kept.push(entry);
  }
  return { entries: kept, prunedKeys };
}

// ------------------------------------------------------- wall-clock plan date

const WALL_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;

function validDateParts(
  y: number,
  mo: number,
  d: number,
  h = 0,
  mi = 0,
  s = 0,
): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  if (h > 23 || mi > 59 || s > 59) return false;
  // Check the calendar day without constructing a timezone-sensitive instant.
  const probe = new Date(Date.UTC(y, mo - 1, d));
  return (
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === mo - 1 &&
    probe.getUTCDate() === d
  );
}

/**
 * Normalize a plan timestamp to a naive local wall-clock string
 * (`YYYY-MM-DDTHH:mm:ss`). Never calls `new Date(value)` on the input and never
 * applies a timezone conversion: an offset/Z suffix is stripped as opaque wall
 * components, so all devices/timezones round-trip the same string byte-for-byte.
 */
export function normalizeWallClockString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  const m = raw.match(WALL_RE);
  if (!m) return null;
  const [, date, hh, mm, ss] = m;
  const y = Number(date.slice(0, 4));
  const mo = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  if (!validDateParts(y, mo, d, Number(hh), Number(mm), ss ? Number(ss) : 0))
    return null;
  // Preserve an already-naive string byte-for-byte (including a missing
  // seconds field) when it has no offset suffix or fractional seconds.
  const naive = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(raw);
  if (naive) return raw;
  return `${date}T${hh}:${mm}:${ss ?? "00"}`;
}

const ITEM_TYPES = new Set([
  "assignment_work",
  "study_block",
  "homework_review",
  "custom",
  "break",
  "free_time",
  "sleep",
]);
const ITEM_STATUSES = new Set([
  "planned",
  "in_progress",
  "completed",
  "dismissed",
]);
const ITEM_SOURCES = new Set(["ai_chat", "user", "auto"]);
const DURATION_SOURCES = new Set([
  "user_entered",
  "ai_estimated",
  "subject_average",
]);

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nullableInt(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  return undefined;
}

/**
 * Defensive sync boundary for a plan item (S-4/S-7). Keeps
 * related_assignment_id / estimated_minutes / duration_source / status /
 * completed_at intact, normalizes wall-clock strings without timezone
 * reinterpretation, and rejects only structurally invalid items so one corrupt
 * remote value can never block the desktop `replace_ai_schedule_items`.
 */
export function sanitizePlanSyncItem(raw: unknown): AiScheduleItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id.trim() || r.id.length > 200)
    return null;
  if (typeof r.title !== "string" || !r.title.trim()) return null;
  if (typeof r.item_type !== "string" || !ITEM_TYPES.has(r.item_type))
    return null;
  if (typeof r.status !== "string" || !ITEM_STATUSES.has(r.status)) return null;
  if (typeof r.source !== "string" || !ITEM_SOURCES.has(r.source)) return null;
  const urgency = r.urgency;
  if (
    typeof urgency !== "number" ||
    !Number.isInteger(urgency) ||
    urgency < 1 ||
    urgency > 5
  )
    return null;
  const start = normalizeWallClockString(r.start);
  const end = normalizeWallClockString(r.end);
  if (!start || !end || end <= start) return null;
  const createdAt =
    normalizeWallClockString(r.created_at) ?? normalizeWallClockString(start);
  const updatedAt =
    normalizeWallClockString(r.updated_at) ?? normalizeWallClockString(start);
  if (!createdAt || !updatedAt) return null;
  const completedRaw = r.completed_at;
  const completedAt =
    completedRaw === null || completedRaw === undefined
      ? null
      : normalizeWallClockString(completedRaw);
  if (
    completedRaw !== null &&
    completedRaw !== undefined &&
    completedAt === null
  )
    return null;
  const relatedAssignment = nullableInt(r.related_assignment_id);
  const relatedCalendar = nullableInt(r.related_calendar_event_id);
  if (relatedAssignment === undefined || relatedCalendar === undefined)
    return null;
  const estimated = nullableInt(r.estimated_minutes);
  if (estimated === undefined || (estimated !== null && estimated < 0))
    return null;
  let durationSource: AiScheduleItem["duration_source"] = null;
  if (r.duration_source !== null && r.duration_source !== undefined) {
    if (
      typeof r.duration_source !== "string" ||
      !DURATION_SOURCES.has(r.duration_source)
    )
      return null;
    durationSource = r.duration_source as AiScheduleItem["duration_source"];
  }
  return {
    id: r.id,
    title: r.title,
    description: nullableString(r.description),
    location: nullableString(r.location),
    item_type: r.item_type as AiScheduleItem["item_type"],
    start,
    end,
    status: r.status as AiScheduleItem["status"],
    urgency,
    related_assignment_id: relatedAssignment,
    related_calendar_event_id: relatedCalendar,
    related_subject: nullableString(r.related_subject),
    estimated_minutes: estimated,
    duration_source: durationSource,
    source: r.source as AiScheduleItem["source"],
    created_at: createdAt,
    updated_at: updatedAt,
    completed_at: completedAt,
  };
}

function localWallStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * Keep active plan items plus completed/dismissed items from the last N days
 * (compared as opaque local wall-clock strings).
 */
export function compactPlanItemsForSync<
  T extends {
    status?: unknown;
    end?: unknown;
    completed_at?: unknown;
    updated_at?: unknown;
  },
>(
  items: readonly T[],
  nowMs: number,
  retentionMs: number = PLAN_SYNC_RETENTION_MS,
): T[] {
  const cutoff = localWallStamp(nowMs - Math.max(0, retentionMs));
  return items.filter((item) => {
    const status = item.status;
    if (status !== "completed" && status !== "dismissed") return true;
    const end = normalizeWallClockString(item.end);
    const completed = normalizeWallClockString(item.completed_at);
    const updated = normalizeWallClockString(item.updated_at);
    const stamp = end ?? completed ?? updated;
    return !stamp || stamp >= cutoff;
  });
}

/** Bound the friends blob sent to Magister without mutating local state. */
export function compactFriendsStateForSync(
  state: FriendsState | null | undefined,
): FriendsState | null {
  if (!state || typeof state !== "object") return null;
  const friends = Array.isArray(state.friends)
    ? [...state.friends]
        .sort((a, b) => {
          if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
          if (a.importedAt !== b.importedAt) return b.importedAt - a.importedAt;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .slice(0, MAX_SYNC_FRIENDS)
    : [];
  let lastShared = state.lastShared ?? null;
  if (
    lastShared &&
    Array.isArray(lastShared.lessons) &&
    lastShared.lessons.length > MAX_SHARED_LESSONS_SYNC
  ) {
    lastShared = {
      ...lastShared,
      lessons: lastShared.lessons.slice(0, MAX_SHARED_LESSONS_SYNC),
    };
  }
  return { ...state, friends, lastShared };
}

/** Bound the local calendar-overrides blob (500 entries / 12k chars). */
export function compactCalendarOverrides(
  raw: unknown,
  maxEntries: number = MAX_CALENDAR_OVERRIDES,
  maxChars: number = MAX_CALENDAR_OVERRIDES_CHARS,
): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>).sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  const out: Record<string, unknown> = {};
  let chars = 2;
  let count = 0;
  for (const [key, value] of entries) {
    if (count >= maxEntries) break;
    let piece: string;
    try {
      piece = JSON.stringify({ [key]: value });
    } catch {
      continue;
    }
    const added = piece.length - 2 + (count > 0 ? 1 : 0);
    if (chars + added > maxChars) continue;
    out[key] = value;
    chars += added;
    count += 1;
  }
  return out;
}
