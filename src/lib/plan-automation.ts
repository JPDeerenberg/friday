/**
 * Phase 4 plan automation — TS logic layer only (no persistence, no UI).
 *
 * Three automation levels gate what this module produces:
 * - `handmatig`    — produces nothing; everything stays as the user/AI chat left it.
 * - `voorstel`     — produces planner proposals (`proposeFromPlanner`) that a
 *                    caller must show and confirm before persisting.
 * - `automatisch`  — produces rule-based auto blocks (`buildAutoBlocks`,
 *                    `source: "auto"`) that a caller may persist directly.
 *                    Auto blocks never overwrite or displace `user`/`ai_chat`
 *                    items; the AI-chat planner path itself is untouched by
 *                    the level (it still runs through `generatePlan`).
 *
 * Reuse, don't duplicate: placement reuses `web-planner.ts`
 * (`generatePlan`, `extractUpcomingTests`, `computeFreeSlots`,
 * `planningWindow`); this module only adds level gating, the daily-cap /
 * cutoff-aware selection over those free slots, and the deep-link parser.
 * Pure-ish: no stores, no Tauri, no IndexedDB — relative imports only.
 *
 * NOTE on `"auto"` items: supported end-to-end — the Rust mirror
 * (`models/ai_schedule.rs` `AiScheduleSource::Auto`) round-trips `"auto"`,
 * and the command layer treats Auto like AiChat (rearrangeable on
 * regenerate, dead-homework reconciled, manual edit promotes Auto -> User).
 * Persisting auto items through Tauri commands / sync merges is safe.
 */

import {
  computeFreeSlots,
  dayKey,
  dt,
  extractUpcomingTests,
  fmtISO,
  generatePlan,
  isoToWall,
  planningWindow,
  wallNow,
  type AssignmentInput,
  type FreeSlot,
  type PlanItem,
  type PlanLesson,
  type ScheduleSettings,
} from "./web-planner.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";

// ─── Levels ────────────────────────────────────────────────────────────────

export type PlanAutomationLevel = "handmatig" | "voorstel" | "automatisch";

export const PLAN_AUTOMATION_LEVELS: readonly PlanAutomationLevel[] = [
  "handmatig",
  "voorstel",
  "automatisch",
] as const;

/** Unknown persisted values fall back to the safest level: do nothing. */
export function normalizeAutomationLevel(value: unknown): PlanAutomationLevel {
  return value === "voorstel" || value === "automatisch" ? value : "handmatig";
}

export function isAutomationLevel(
  value: unknown,
): value is PlanAutomationLevel {
  return (
    value === "handmatig" || value === "voorstel" || value === "automatisch"
  );
}

// ─── Settings ──────────────────────────────────────────────────────────────

export const DEFAULT_CUTOFF_TIME = "21:00";
export const DEFAULT_AUTO_BLOCKS_PER_TEST = 2;
export const DEFAULT_AUTO_BLOCK_MINUTES = 45;
export const DEFAULT_AUTO_LOOKAHEAD_DAYS = 7;

export interface PlanAutomationSettings {
  /** Existing planner settings (bedtime/wake/blocked times/daily caps). */
  schedule: ScheduleSettings;
  /** No auto block may end after this wall time ("HH:MM"). Default 21:00. */
  cutoffTime?: string;
  /** Study blocks per upcoming test. Default 2. */
  blocksPerTest?: number;
  /** Minutes per auto block. Default 45 (same as planner study blocks). */
  blockMinutes?: number;
  /**
   * Placement window: blocks land within this many days before the test.
   * Default 7. Tests are captured inside the planner window
   * (`planningWindow`), blocks only inside this prior window.
   */
  lookaheadDays?: number;
}

export interface ResolvedPlanAutomationSettings {
  schedule: ScheduleSettings;
  cutoffTime: string;
  cutoffMinutes: number;
  blocksPerTest: number;
  blockMinutes: number;
  lookaheadDays: number;
}

const MIN = 60_000;
const DAY_MS = 86_400_000;

function parseHmMinutes(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function resolvePlanAutomationSettings(
  settings: PlanAutomationSettings,
): ResolvedPlanAutomationSettings {
  const cutoffTime =
    settings.cutoffTime != null && parseHmMinutes(settings.cutoffTime) != null
      ? settings.cutoffTime.trim()
      : DEFAULT_CUTOFF_TIME;
  return {
    schedule: settings.schedule,
    cutoffTime,
    cutoffMinutes: parseHmMinutes(cutoffTime) ?? 21 * 60,
    blocksPerTest: clampInt(
      settings.blocksPerTest,
      DEFAULT_AUTO_BLOCKS_PER_TEST,
      0,
      10,
    ),
    blockMinutes: clampInt(
      settings.blockMinutes,
      DEFAULT_AUTO_BLOCK_MINUTES,
      5,
      240,
    ),
    lookaheadDays: clampInt(
      settings.lookaheadDays,
      DEFAULT_AUTO_LOOKAHEAD_DAYS,
      1,
      31,
    ),
  };
}

// ─── Shared item helpers ───────────────────────────────────────────────────

function toPlanItem(item: AiScheduleItem): PlanItem {
  return { ...item };
}

function isFiller(item: { item_type: string }): boolean {
  return item.item_type === "free_time" || item.item_type === "sleep";
}

function isHistory(item: { status: string }): boolean {
  return item.status === "completed" || item.status === "dismissed";
}

/**
 * Locked items for the planner, mirroring `ai-schedule.ts`: completed /
 * dismissed / in-progress / user-source items in scope block placement;
 * filler (sleep/free_time) never locks.
 */
function lockedFromExisting(existing: readonly AiScheduleItem[]): PlanItem[] {
  return existing
    .filter((item) => {
      if (isFiller(item)) return false;
      return (
        item.status === "completed" ||
        item.status === "dismissed" ||
        item.status === "in_progress" ||
        item.source === "user"
      );
    })
    .map(toPlanItem);
}

/** Drop filler, duplicate ids, and anything colliding with `existing`. */
function filterProposals(
  items: readonly PlanItem[],
  existing: readonly {
    id: string;
    start: string;
    end: string;
    status: string;
    item_type: string;
    related_assignment_id: number | null;
    related_calendar_event_id: number | null;
  }[],
): PlanItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (isFiller(item) || isHistory(item)) return false;
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    const s = isoToWall(item.start);
    const e = isoToWall(item.end);
    if (s == null || e == null || e <= s) return false;
    for (const ex of existing) {
      if (ex.id === item.id) return false;
      if (isFiller(ex) || isHistory(ex)) continue;
      const es = isoToWall(ex.start);
      const ee = isoToWall(ex.end);
      if (es == null || ee == null) continue;
      // Any overlap with an existing plannable item blocks the proposal
      // (including the same-assignment/same-test "already planned" case).
      if (es < e && s < ee) return false;
    }
    return true;
  });
}

// ─── proposeFromPlanner ────────────────────────────────────────────────────

export interface ProposeFromPlannerOptions {
  /** Items already persisted; proposals colliding with them are dropped. */
  existingItems?: readonly PlanItem[];
  /** `handmatig` returns no proposals; default `voorstel`. */
  level?: PlanAutomationLevel;
}

export interface ProposeFromPlannerInput {
  lessons: PlanLesson[];
  assignments?: AssignmentInput[];
  /** Persisted items (for duration averages + collision filtering). */
  existingItems?: readonly AiScheduleItem[];
  /** Planner-locked items; derived from existingItems when omitted. */
  lockedItems?: readonly PlanItem[];
  settings: ScheduleSettings;
  durationMap?: Map<number, { minutes: number; source: string }>;
  windowStartDay?: number;
  windowEndDay?: number;
  todayDay?: number;
  nowIso?: string;
  level?: PlanAutomationLevel;
}

export function proposeFromPlanner(
  items: readonly PlanItem[],
  options?: ProposeFromPlannerOptions,
): PlanItem[];
export function proposeFromPlanner(input: ProposeFromPlannerInput): PlanItem[];
/**
 * Deterministic planner proposals, level-gated and collision-filtered.
 * Array form filters an already-generated planner result (e.g. from
 * `generatePlan` / the Bijwerken flow); object form runs `generatePlan`
 * with sensible defaults. Proposals keep their planner `source`
 * (`ai_chat`) — confirming/persisting them is the caller's job, and
 * `handmatig` always yields `[]`.
 */
export function proposeFromPlanner(
  itemsOrInput: readonly PlanItem[] | ProposeFromPlannerInput,
  options?: ProposeFromPlannerOptions,
): PlanItem[] {
  if (Array.isArray(itemsOrInput)) {
    const level = normalizeAutomationLevel(options?.level ?? "voorstel");
    if (level === "handmatig") return [];
    return filterProposals(itemsOrInput, options?.existingItems ?? []);
  }
  const input = itemsOrInput as ProposeFromPlannerInput;
  const level = normalizeAutomationLevel(input.level ?? "voorstel");
  if (level === "handmatig") return [];
  const todayDay = input.todayDay ?? dayKey(wallNow());
  const [defStart, defEnd] = planningWindow(todayDay);
  const existing = input.existingItems ?? [];
  const generated = generatePlan({
    windowStartDay: input.windowStartDay ?? defStart,
    windowEndDay: input.windowEndDay ?? defEnd,
    lessons: input.lessons,
    lockedItems: input.lockedItems
      ? [...input.lockedItems]
      : lockedFromExisting(existing),
    assignments: input.assignments ?? [],
    existingItems: existing.map(toPlanItem),
    settings: input.settings,
    durationMap: input.durationMap ?? new Map(),
    todayDay,
    nowIso: input.nowIso,
  });
  return filterProposals(generated, existing);
}

// ─── findNextFreeSlot ──────────────────────────────────────────────────────

export interface SlotBusyItem {
  start: string;
  end: string;
  status?: string;
  item_type?: string;
}

export interface FindNextFreeSlotOptions {
  /** Search horizon (wall ms or ISO string). Default: earliest + 14 days. */
  latest?: number | string;
  /** No slot may end after this time on its start day ("HH:MM"). */
  cutoffTime?: string;
  /** Slots may not start before this time on a day ("HH:MM"). */
  dayStartTime?: string;
  /** Horizon in days when `latest` is omitted. Default 14. */
  searchDays?: number;
}

function parseSlotTime(value: number | string): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return isoToWall(value);
}

/**
 * First `[start, start+minutes)` gap at/after `earliest` that does not
 * overlap any busy item. Returned times are wall ms (the `web-planner`
 * date model — format with `fmtISO`). Filler (`sleep`/`free_time`) and
 * history (`completed`/`dismissed`) items are not busy, mirroring
 * `findScheduleOverlap`. Lessons are NOT considered here; callers with a
 * timetable should use `computeFreeSlots` (as `buildAutoBlocks` does).
 */
export function findNextFreeSlot(
  items: readonly SlotBusyItem[],
  earliest: number | string,
  minutes: number,
  options: FindNextFreeSlotOptions = {},
): FreeSlot | null {
  const durMin = Math.floor(minutes);
  if (!Number.isFinite(minutes) || durMin < 1 || durMin > 1440) return null;
  const duration = durMin * MIN;
  const startMs = parseSlotTime(earliest);
  if (startMs == null) return null;
  const searchDays = clampInt(options.searchDays, 14, 1, 366);
  const latestMs =
    options.latest != null
      ? parseSlotTime(options.latest)
      : startMs + searchDays * DAY_MS;
  if (latestMs == null || latestMs < startMs) return null;

  const cutoffMin =
    options.cutoffTime != null ? parseHmMinutes(options.cutoffTime) : null;
  const dayStartMin =
    options.dayStartTime != null ? parseHmMinutes(options.dayStartTime) : null;

  const busy: Array<[number, number]> = [];
  for (const item of items) {
    if (item.item_type != null && isFiller({ item_type: item.item_type }))
      continue;
    if (item.status != null && isHistory({ status: item.status })) continue;
    const s = isoToWall(item.start);
    const e = isoToWall(item.end);
    if (s == null || e == null || e <= s) continue;
    busy.push([s, e]);
  }
  busy.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of busy) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }

  let cursor = startMs;
  for (let iter = 0; iter < 10000; iter++) {
    if (cursor + duration > latestMs) return null;
    const dayBase = Math.floor(cursor / DAY_MS) * DAY_MS;
    if (dayStartMin != null && cursor < dayBase + dayStartMin * MIN) {
      cursor = dayBase + dayStartMin * MIN;
      continue;
    }
    if (cutoffMin != null && cursor >= dayBase + cutoffMin * MIN) {
      cursor = dayBase + DAY_MS + (dayStartMin ?? 0) * MIN;
      continue;
    }
    const limit =
      cutoffMin != null
        ? Math.min(latestMs, dayBase + cutoffMin * MIN)
        : latestMs;
    if (cursor + duration > limit) {
      if (cutoffMin != null && limit < latestMs) {
        cursor = dayBase + cutoffMin * MIN; // loop top jumps to next day
        continue;
      }
      return null;
    }
    const hit = merged.find(([s, e]) => s < cursor + duration && cursor < e);
    if (!hit) return { start: cursor, end: cursor + duration };
    cursor = hit[1];
  }
  return null;
}

// ─── Rule-based auto blocks ────────────────────────────────────────────────

export interface BuildAutoBlocksInput {
  lessons: readonly PlanLesson[];
  existingItems?: readonly AiScheduleItem[];
  settings: PlanAutomationSettings;
  /** Wall ms "now" for tests; default real now. */
  nowMs?: number;
  nowIso?: string;
  todayDay?: number;
}

function infoTypeLabel(t: number): string {
  // Mirrors the (private) label map in web-planner.ts.
  if (t === 2) return "Proefwerk";
  if (t === 3) return "Tentamen";
  if (t === 4) return "SO";
  if (t === 5) return "Mondeling";
  return "Toets";
}

function urgencyFor(testStartMs: number, todayDay: number): number {
  const days = dayKey(testStartMs) - todayDay;
  if (days <= 1) return 5;
  if (days <= 3) return 4;
  if (days <= 7) return 3;
  if (days <= 14) return 2;
  return 1;
}

function dayCapMinutes(day: number, settings: ScheduleSettings): number {
  // Same defaults as web-planner (150 school day / 240 free day).
  const weekday = new Date(day * DAY_MS).getUTCDay();
  const free = weekday === 0 || weekday === 6;
  return free
    ? (settings.maxStudyMinutesFreeDay ?? 240)
    : (settings.maxStudyMinutesPerDay ?? 150);
}

function itemMinutes(item: AiScheduleItem): number {
  const s = isoToWall(item.start);
  const e = isoToWall(item.end);
  if (s != null && e != null && e > s) return Math.round((e - s) / MIN);
  return item.estimated_minutes ?? 0;
}

/** Existing study blocks already covering a test (auto counts even dismissed). */
function coveredBlockCount(
  existing: readonly AiScheduleItem[],
  eventId: number,
): { count: number; nextIndex: number } {
  let count = 0;
  let nextIndex = 0;
  const prefix = `auto-study-${eventId}-`;
  for (const item of existing) {
    if (item.related_calendar_event_id !== eventId) continue;
    if (item.item_type !== "study_block") continue;
    if (item.source === "auto") {
      count++;
      const m = new RegExp(`^${prefix}(\\d+)$`).exec(item.id);
      if (m) nextIndex = Math.max(nextIndex, Number(m[1]) + 1);
    } else if (!isHistory(item)) {
      count++;
    }
  }
  return { count, nextIndex };
}

/**
 * Rule-based auto study blocks: for each upcoming test, enough blocks to
 * reach `blocksPerTest` in total (existing user/ai_chat/auto study blocks
 * for that test count), placed in the `lookaheadDays` before the test via
 * the planner free-slot computation, never ending after `cutoffTime`, and
 * never pushing a day over the planner daily study cap
 * (`maxStudyMinutesPerDay` / `maxStudyMinutesFreeDay`, defaults 150/240).
 * Ids are deterministic (`auto-study-<event>-<n>`), so a re-run against
 * the persisted result yields no new blocks.
 */
export function buildAutoBlocks(input: BuildAutoBlocksInput): AiScheduleItem[] {
  const resolved = resolvePlanAutomationSettings(input.settings);
  if (resolved.blocksPerTest <= 0) return [];
  const nowMs = input.nowMs ?? wallNow();
  const nowIso = input.nowIso ?? fmtISO(nowMs);
  const todayDay = input.todayDay ?? dayKey(nowMs);
  const existing = input.existingItems ?? [];
  const schedule = resolved.schedule;

  const [captureStart, captureEnd] = planningWindow(todayDay);
  const tests = extractUpcomingTests(
    [...input.lessons],
    captureStart,
    captureEnd,
  ).filter((t) => t.start > nowMs && dayKey(t.start) > todayDay);

  const loads = new Map<number, number>();
  const locked: PlanItem[] = [];
  for (const item of existing) {
    if (isFiller(item) || item.status === "dismissed") continue;
    locked.push(toPlanItem(item));
    const s = isoToWall(item.start);
    if (s == null) continue;
    const d = dayKey(s);
    loads.set(d, (loads.get(d) ?? 0) + itemMinutes(item));
  }

  const out: AiScheduleItem[] = [];
  for (const test of tests) {
    const testDay = dayKey(test.start);
    const earliestDay = Math.max(todayDay, testDay - resolved.lookaheadDays);
    const latestDay = testDay - 1;
    if (latestDay < earliestDay) continue;
    const { count, nextIndex: coveredNext } = coveredBlockCount(
      existing,
      test.event_id,
    );
    let needed = resolved.blocksPerTest - count;
    if (needed <= 0) continue;
    let nextIndex = coveredNext;
    const label = infoTypeLabel(test.info_type);
    const vak = test.vak ?? "Onbekend vak";

    for (
      let placedIdx = 0;
      needed > 0 && placedIdx < resolved.blocksPerTest;
      placedIdx++
    ) {
      // Recompute against everything locked so far (existing + new auto).
      const slots = computeFreeSlots(
        earliestDay,
        latestDay,
        [...input.lessons],
        locked,
        schedule,
        nowMs,
      );
      const idealDay = Math.max(
        earliestDay,
        testDay - (count + placedIdx + 1) * 2,
      );
      let best: FreeSlot | null = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const slot of slots) {
        const d = dayKey(slot.start);
        const dayBase = d * DAY_MS;
        const cappedEnd = Math.min(
          slot.end,
          dayBase + resolved.cutoffMinutes * MIN,
        );
        if (cappedEnd - slot.start < resolved.blockMinutes * MIN) continue;
        if (cappedEnd > test.start) continue;
        const used = loads.get(d) ?? 0;
        if (used + resolved.blockMinutes > dayCapMinutes(d, schedule)) continue;
        const score = used + Math.abs(d - idealDay) * 10;
        if (score < bestScore) {
          bestScore = score;
          best = { start: slot.start, end: cappedEnd };
        }
      }
      if (!best) break;
      const start = best.start;
      const end = start + resolved.blockMinutes * MIN;
      const d = dayKey(start);
      loads.set(d, (loads.get(d) ?? 0) + resolved.blockMinutes);
      const item: AiScheduleItem = {
        id: `auto-study-${test.event_id}-${nextIndex}`,
        title: `Leren voor ${label} ${vak}`,
        description:
          `Reden: automatisch leerblok voor ${label} ${vak} op ` +
          `${fmtISO(test.start)} — ${resolved.blockMinutes} min in de ` +
          `${resolved.lookaheadDays} dagen ervoor, uiterlijk tot ` +
          `${resolved.cutoffTime}. Automatische planning (niveau automatisch).` +
          (test.notes?.trim()
            ? ` Opmerking bij de toets: ${test.notes.trim()}`
            : ""),
        item_type: "study_block",
        start: fmtISO(start),
        end: fmtISO(end),
        status: "planned",
        urgency: urgencyFor(test.start, todayDay),
        related_assignment_id: null,
        related_calendar_event_id: test.event_id,
        related_subject: test.vak,
        estimated_minutes: resolved.blockMinutes,
        duration_source: "ai_estimated",
        source: "auto",
        created_at: nowIso,
        updated_at: nowIso,
        completed_at: null,
      };
      out.push(item);
      locked.push(toPlanItem(item));
      nextIndex++;
      needed--;
    }
  }
  return out;
}

/**
 * Merge candidate auto items into existing items without overwriting
 * anything: id collisions and overlaps with plannable existing items are
 * skipped (existing `user`/`ai_chat`/`auto` objects are kept as-is).
 */
export function applyAutoBlocks(
  existing: readonly AiScheduleItem[],
  candidates: readonly AiScheduleItem[],
): {
  items: AiScheduleItem[];
  added: AiScheduleItem[];
  skipped: AiScheduleItem[];
} {
  const items = [...existing];
  const added: AiScheduleItem[] = [];
  const skipped: AiScheduleItem[] = [];
  for (const cand of candidates) {
    const cs = isoToWall(cand.start);
    const ce = isoToWall(cand.end);
    if (cs == null || ce == null || ce <= cs) {
      skipped.push(cand);
      continue;
    }
    const collision = items.some((it) => {
      if (it.id === cand.id) return true;
      if (isFiller(it) || isHistory(it)) return false;
      const s = isoToWall(it.start);
      const e = isoToWall(it.end);
      return s != null && e != null && s < ce && cs < e;
    });
    if (collision) {
      skipped.push(cand);
    } else {
      items.push(cand);
      added.push(cand);
    }
  }
  return { items, added, skipped };
}

// ─── Level dispatcher ──────────────────────────────────────────────────────

export interface ApplyAutomationInput extends BuildAutoBlocksInput {
  level: PlanAutomationLevel;
  assignments?: AssignmentInput[];
  durationMap?: Map<number, { minutes: number; source: string }>;
  windowStartDay?: number;
  windowEndDay?: number;
  lockedItems?: readonly PlanItem[];
}

export interface AutomationResult {
  level: PlanAutomationLevel;
  /** Planner proposals (only in `voorstel`; never persisted by this layer). */
  proposals: PlanItem[];
  /** New auto blocks (only in `automatisch`). */
  autoItems: AiScheduleItem[];
  /** Existing items, with auto blocks merged in `automatisch` mode. */
  items: AiScheduleItem[];
  added: AiScheduleItem[];
  skipped: AiScheduleItem[];
}

/**
 * Level dispatcher. `handmatig` changes nothing; `voorstel` only proposes;
 * `automatisch` only adds rule-based auto blocks (the regular AI-chat
 * planner/`Bijwerken` flow remains the caller's separate step).
 */
export function applyAutomation(input: ApplyAutomationInput): AutomationResult {
  const level = normalizeAutomationLevel(input.level);
  const existing = [...(input.existingItems ?? [])];
  if (level === "handmatig") {
    return {
      level,
      proposals: [],
      autoItems: [],
      items: existing,
      added: [],
      skipped: [],
    };
  }
  if (level === "voorstel") {
    const proposals = proposeFromPlanner({
      lessons: [...input.lessons],
      assignments: input.assignments ?? [],
      existingItems: existing,
      lockedItems: input.lockedItems,
      settings: input.settings.schedule,
      durationMap: input.durationMap,
      windowStartDay: input.windowStartDay,
      windowEndDay: input.windowEndDay,
      todayDay:
        input.todayDay ??
        (input.nowMs != null ? dayKey(input.nowMs) : undefined),
      nowIso: input.nowIso,
      level,
    });
    return {
      level,
      proposals,
      autoItems: [],
      items: existing,
      added: [],
      skipped: [],
    };
  }
  const autoItems = buildAutoBlocks(input);
  const merged = applyAutoBlocks(existing, autoItems);
  return {
    level,
    proposals: [],
    autoItems,
    items: merged.items,
    added: merged.added,
    skipped: merged.skipped,
  };
}

// ─── Deep-link parser (friday://plan/add, friday://todo/add) ──────────────
// Pure parsing/sanitisation only — no handler wiring, no destructive
// actions: the only outcomes are the two `*_add` shapes below or `null`.

export interface PlanAddDeepLink {
  kind: "plan_add";
  title: string;
  description: string | null;
  subject: string | null;
  startIso: string;
  endIso: string;
  minutes: number;
}

export interface TodoAddDeepLink {
  kind: "todo_add";
  title: string;
  description: string | null;
  subject: string | null;
  startIso: string | null;
  endIso: string | null;
  minutes: number | null;
}

export type PlanDeepLink = PlanAddDeepLink | TodoAddDeepLink;

export const PLAN_LINK_CAPS = {
  url: 2048,
  title: 120,
  description: 500,
  subject: 60,
  minutesMax: 600,
} as const;

const LINK_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?(Z|[+-]\d{2}:?\d{2})?$/;

function daysInMonth(y: number, mo: number): number {
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
}

/**
 * Strict wall-time parse: anchored shape + real calendar validation
 * (rejects 2026-02-30, 24:00, month 13, years outside 2000–2100).
 * Offset-bearing values convert through the device timezone, like
 * `isoToWall`; naive values are wall time.
 */
function parseLinkDateTime(value: string): number | null {
  const m = LINK_DATE_RE.exec(value.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = m[4] ? Number(m[4]) : 0;
  const mi = m[5] ? Number(m[5]) : 0;
  const s = m[6] ? Number(m[6]) : 0;
  if (y < 2000 || y > 2100) return null;
  if (mo < 1 || mo > 12) return null;
  if (d < 1 || d > daysInMonth(y, mo)) return null;
  if (h > 23 || mi > 59 || s > 59) return null;
  if (m[7]) return isoToWall(value.trim());
  return dt(y, mo, d, h, mi, s);
}

function sanitizeLinkText(value: string): string {
  return value
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseLinkMinutes(value: string | null): number | null | undefined {
  // undefined = invalid (present but bad); null = absent.
  if (value == null) return null;
  const t = value.trim();
  if (!/^\d{1,4}$/.test(t)) return undefined;
  const n = Number(t);
  if (n < 1 || n > PLAN_LINK_CAPS.minutesMax) return undefined;
  return n;
}

/**
 * Parse `friday://plan/add?title&start&minutes…` and
 * `friday://todo/add?title&start&minutes…` (aliases: `titel` for title,
 * `end` for an explicit end). Returns `null` for anything else — other
 * schemes/hosts/paths (including any destructive verb), overlong input,
 * missing/oversized titles, invalid dates, or invalid/inconsistent
 * durations. Optional `description`/`subject` are truncated to their
 * caps; a required title over its cap rejects the whole link.
 */
export function parsePlanDeepLink(input: string): PlanDeepLink | null {
  if (typeof input !== "string" || input.length > PLAN_LINK_CAPS.url)
    return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "friday:") return null;
  if (url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (host !== "plan" && host !== "todo") return null;
  if (url.pathname !== "/add" && url.pathname !== "/add/") return null;

  const q = url.searchParams;
  const titleRaw = q.get("title") ?? q.get("titel");
  if (titleRaw == null) return null;
  const title = sanitizeLinkText(titleRaw);
  if (title.length === 0 || title.length > PLAN_LINK_CAPS.title) return null;

  const descriptionRaw = q.get("description");
  const description =
    descriptionRaw == null
      ? null
      : sanitizeLinkText(descriptionRaw).slice(0, PLAN_LINK_CAPS.description) ||
        null;
  const subjectRaw = q.get("subject") ?? q.get("vak");
  const subject =
    subjectRaw == null
      ? null
      : sanitizeLinkText(subjectRaw).slice(0, PLAN_LINK_CAPS.subject) || null;

  const minutes = parseLinkMinutes(q.get("minutes"));
  if (minutes === undefined) return null;

  const startRaw = q.get("start");
  const startMs = startRaw == null ? null : parseLinkDateTime(startRaw);
  if (startRaw != null && startMs == null) return null;

  const endRaw = q.get("end");
  const endMs = endRaw == null ? null : parseLinkDateTime(endRaw);
  if (endRaw != null && endMs == null) return null;

  if (host === "plan") {
    if (startMs == null) return null;
    let end = endMs;
    let mins = minutes;
    if (end != null) {
      const derived = Math.round((end - startMs) / MIN);
      if (derived < 1 || derived > PLAN_LINK_CAPS.minutesMax) return null;
      if (mins != null && mins !== derived) return null;
      mins = derived;
    }
    if (mins == null) mins = DEFAULT_AUTO_BLOCK_MINUTES;
    end ??= startMs + mins * MIN;
    if (end <= startMs) return null;
    return {
      kind: "plan_add",
      title,
      description,
      subject,
      startIso: fmtISO(startMs),
      endIso: fmtISO(end),
      minutes: mins,
    };
  }

  // todo_add: start/end/minutes all optional, but end needs a start and
  // a present minutes must agree with an explicit start–end span.
  if (endMs != null && startMs == null) return null;
  let mins = minutes;
  let end = endMs;
  if (startMs != null && end != null) {
    const derived = Math.round((end - startMs) / MIN);
    if (derived < 1 || derived > PLAN_LINK_CAPS.minutesMax) return null;
    if (mins != null && mins !== derived) return null;
    mins = derived;
  }
  if (startMs != null && end == null && mins != null) {
    end = startMs + mins * MIN;
  }
  return {
    kind: "todo_add",
    title,
    description,
    subject,
    startIso: startMs == null ? null : fmtISO(startMs),
    endIso: end == null ? null : fmtISO(end),
    minutes: mins,
  };
}

/**
 * Convert a parsed `plan_add` link into a schedule item for the existing
 * create flow. Source is `user` (the link is an explicit user action);
 * the id is deterministic so re-opening the same link is idempotent.
 */
export function planAddLinkToItem(
  link: PlanAddDeepLink,
  nowIso: string,
): AiScheduleItem {
  const startMs = isoToWall(link.startIso) ?? 0;
  const slug = sanitizeLinkText(link.title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return {
    id: `planlink-${startMs}${slug ? `-${slug}` : ""}`,
    title: link.title,
    description: link.description,
    item_type: "custom",
    start: link.startIso,
    end: link.endIso,
    status: "planned",
    urgency: 3,
    related_assignment_id: null,
    related_calendar_event_id: null,
    related_subject: link.subject,
    estimated_minutes: link.minutes,
    duration_source: null,
    source: "user",
    created_at: nowIso,
    updated_at: nowIso,
    completed_at: null,
  };
}
