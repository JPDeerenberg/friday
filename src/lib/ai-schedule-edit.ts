/**
 * Pure wall-clock helpers for direct manipulation of Friday's Plan (lane P).
 *
 * Plan items store local wall-clock strings (`yyyy-MM-ddTHH:mm:ss`) without a
 * timezone. All arithmetic uses the timezone-independent wall-ms model from
 * `web-planner.ts` (`dt` / `isoToWall` / `fmtISO`), so drag, resize and copy
 * behave identically under every device timezone (tested via `pnpm test:tz`).
 */
import { addDays as addLocalDays, parseLocalDate } from "./local-date.ts";
import {
  dayKey,
  freeSlotsForDay,
  fmtISO,
  isoToWall,
  type PlanItem,
  type PlanLesson,
  type ScheduleSettings,
} from "./web-planner.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";

export const MIN = 60_000;
export const DAY_MS = 86_400_000;
export const SNAP_MINUTES = 5;
export const MIN_BLOCK_MINUTES = 10;
export const DEFAULT_CUTOFF_TIME = "21:00";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export interface WallParts {
  day: string; // yyyy-MM-dd
  year: number;
  month: number; // 1-12
  dayNum: number;
  hour: number;
  minute: number;
  second: number;
}

/** Parse a local wall-clock ISO string without constructing a Date. */
export function parseWallIso(value: string): WallParts | null {
  if (typeof value !== "string") return null;
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(
      value.trim(),
    );
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const dayNum = Number(m[3]);
  const hour = m[4] != null ? Number(m[4]) : 0;
  const minute = m[5] != null ? Number(m[5]) : 0;
  const second = m[6] != null ? Number(m[6]) : 0;
  if (
    month < 1 ||
    month > 12 ||
    dayNum < 1 ||
    dayNum > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  // Validate real calendar dates (e.g. reject 2026-02-30) via local-date.ts.
  try {
    parseLocalDate(day);
  } catch {
    return null;
  }
  return { day, year, month, dayNum, hour, minute, second };
}

/** Local calendar day part (`yyyy-MM-dd`) of a wall-clock ISO string. */
export function wallDayKey(iso: string): string | null {
  return parseWallIso(iso)?.day ?? null;
}

/** Minutes since local midnight of a wall-clock string. */
export function minutesOfDayFromIso(iso: string): number | null {
  const p = parseWallIso(iso);
  return p ? p.hour * 60 + p.minute : null;
}

/** `HH:MM` label from a wall-clock ISO string. */
export function labelHm(iso: string): string {
  const p = parseWallIso(iso);
  return p ? `${pad2(p.hour)}:${pad2(p.minute)}` : "";
}

/** `HH:MM` label from minutes since midnight (can exceed 1440). */
export function minutesLabel(totalMinutes: number): string {
  const m = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

/**
 * Wall-clock ISO for `day` + minutes since midnight. Values outside 0–1440
 * roll over to adjacent days using the timezone-neutral calendar addDays.
 */
export function isoFromDayMinutes(day: string, minutes: number): string {
  let m = Math.round(minutes);
  let targetDay = day;
  if (m < 0 || m >= 1440) {
    const shift = Math.floor(m / 1440);
    targetDay = addLocalDays(day, shift) as string;
    m -= shift * 1440;
  }
  return `${targetDay}T${pad2(Math.floor(m / 60))}:${pad2(m % 60)}:00`;
}

/** Round to a step (default 5 minutes); works for negative deltas. */
export function snapMinutes(
  value: number,
  step: number = SNAP_MINUTES,
): number {
  if (!Number.isFinite(value) || step <= 0) return 0;
  return Math.round(value / step) * step;
}

/** Duration in minutes of a wall-clock start/end pair. */
export function durationMinutesBetween(
  startIso: string,
  endIso: string,
): number | null {
  const s = isoToWall(startIso);
  const e = isoToWall(endIso);
  if (s == null || e == null || e <= s) return null;
  return Math.max(1, Math.round((e - s) / MIN));
}

export function blockDurationMinutes(
  item: Pick<AiScheduleItem, "start" | "end" | "estimated_minutes">,
): number {
  return (
    durationMinutesBetween(item.start, item.end) ??
    Math.max(1, item.estimated_minutes ?? 30)
  );
}

export interface DraggedTimes {
  start: string;
  end: string;
}

/**
 * New wall-clock times while dragging a block on `day`:
 * - `move`: shift the start by `deltaMinutes` (snapped to 5), keep duration.
 * - `resize`: move the end by `deltaMinutes` (snapped to 5), minimum 10 min.
 * The block stays on the same calendar day, clamped to 00:00–24:00.
 */
export function computeDraggedTimes(
  item: Pick<AiScheduleItem, "start" | "end" | "estimated_minutes">,
  day: string,
  deltaMinutes: number,
  mode: "move" | "resize",
): DraggedTimes {
  const duration = Math.max(1, blockDurationMinutes(item));
  const rawStart = minutesOfDayFromIso(item.start) ?? 0;
  if (mode === "move") {
    const snapped = snapMinutes(rawStart + deltaMinutes, SNAP_MINUTES);
    const maxStart = Math.max(0, 1440 - duration);
    const startMin = Math.min(maxStart, Math.max(0, snapped));
    return {
      start: isoFromDayMinutes(day, startMin),
      end: isoFromDayMinutes(day, startMin + duration),
    };
  }
  const minDuration = Math.max(MIN_BLOCK_MINUTES, 1);
  const origStart = Math.min(
    1440 - minDuration,
    Math.max(0, Math.round(rawStart)),
  );
  const snappedEnd = snapMinutes(
    origStart + duration + deltaMinutes,
    SNAP_MINUTES,
  );
  const endMin = Math.min(1440, Math.max(origStart + minDuration, snappedEnd));
  return {
    start: isoFromDayMinutes(day, origStart),
    end: isoFromDayMinutes(day, endMin),
  };
}

/** Resize a block on `day` to an exact duration (snapped, minimum 10 min). */
export function resizeItemToDuration(
  item: Pick<AiScheduleItem, "start" | "end" | "estimated_minutes">,
  day: string,
  durationMinutes: number,
): DraggedTimes {
  const startMin = minutesOfDayFromIso(item.start) ?? 0;
  const minutes = Math.max(
    MIN_BLOCK_MINUTES,
    snapMinutes(durationMinutes, SNAP_MINUTES),
  );
  const endMin = Math.min(1440, startMin + minutes);
  return {
    start: isoFromDayMinutes(day, startMin),
    end: isoFromDayMinutes(day, endMin),
  };
}

/** Parse `HH:MM` cutoff to minutes since midnight; invalid → default 21:00. */
export function parseCutoffMinutes(cutoffTime?: string | null): number {
  if (typeof cutoffTime === "string") {
    const m = /^(\d{1,2}):(\d{2})$/.exec(cutoffTime.trim());
    if (m) {
      const h = Number(m[1]);
      const mi = Number(m[2]);
      if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59) return h * 60 + mi;
    }
  }
  return 21 * 60;
}

export interface PlanConflict {
  kind: "lesson" | "item";
  id: number | string;
  label: string;
  start: string;
  end: string;
}

export interface PlanConflictCandidate {
  id?: string | null;
  start: string;
  end: string;
}

export function lessonDisplayLabel(lesson: PlanLesson): string {
  const oms = (lesson.omschrijving ?? "").trim();
  if (oms) return oms;
  const vak = lesson.vakken?.find((v) => v.naam)?.naam?.trim();
  return vak || `les ${lesson.id}`;
}

/**
 * Visual + blocking conflict detection against active lessons and other
 * plannable plan items (filler sleep/free_time and history never conflict).
 */
export function detectPlanConflicts(
  candidate: PlanConflictCandidate,
  lessons: readonly PlanLesson[],
  items: readonly {
    id: string;
    title: string;
    item_type: string;
    status: string;
    start: string;
    end: string;
  }[],
): PlanConflict[] {
  const cs = isoToWall(candidate.start);
  const ce = isoToWall(candidate.end);
  if (cs == null || ce == null || ce <= cs) return [];
  const out: PlanConflict[] = [];
  for (const lesson of lessons) {
    if (lesson.status === 4 || lesson.status === 5) continue;
    const s = isoToWall(lesson.start);
    const e = isoToWall(lesson.einde);
    if (s == null || e == null || e <= s) continue;
    if (cs < e && s < ce) {
      out.push({
        kind: "lesson",
        id: lesson.id,
        label: lessonDisplayLabel(lesson),
        start: lesson.start,
        end: lesson.einde,
      });
    }
  }
  for (const item of items) {
    if (candidate.id != null && item.id === candidate.id) continue;
    if (item.item_type === "free_time" || item.item_type === "sleep") continue;
    if (item.status === "completed" || item.status === "dismissed") continue;
    const s = isoToWall(item.start);
    const e = isoToWall(item.end);
    if (s == null || e == null || e <= s) continue;
    if (cs < e && s < ce) {
      out.push({
        kind: "item",
        id: item.id,
        label: item.title,
        start: item.start,
        end: item.end,
      });
    }
  }
  out.sort((a, b) => (isoToWall(a.start) ?? 0) - (isoToWall(b.start) ?? 0));
  return out;
}

/** Dutch conflict summary for banners / tooltips. */
export function describeConflicts(conflicts: readonly PlanConflict[]): string {
  if (conflicts.length === 0) return "";
  const parts = conflicts.map(
    (c) =>
      `${c.kind === "lesson" ? "les" : "blok"} '${c.label}' (${labelHm(c.start)}–${labelHm(c.end)})`,
  );
  return `Overlap met ${parts.join("; ")}`;
}

export interface PlanBusyLike {
  id?: string;
  title?: string;
  start: string;
  end: string;
  item_type?: string;
  status?: string;
}

/**
 * Convert plan items to planner-locked PlanItems: skip filler and history.
 * Used by free-slot / next-free helpers and tests.
 */
export function toLockedPlanItems(
  items: readonly PlanBusyLike[],
  ignoreId?: string | null,
): PlanItem[] {
  const out: PlanItem[] = [];
  let n = 0;
  for (const item of items) {
    if (ignoreId != null && item.id === ignoreId) continue;
    if (item.item_type === "free_time" || item.item_type === "sleep") continue;
    if (item.status === "completed" || item.status === "dismissed") continue;
    out.push({
      id: item.id ?? `busy-${n++}`,
      title: item.title ?? "",
      description: null,
      item_type: item.item_type ?? "custom",
      start: item.start,
      end: item.end,
      status: item.status ?? "planned",
      urgency: 3,
      related_assignment_id: null,
      related_calendar_event_id: null,
      related_subject: null,
      estimated_minutes: null,
      duration_source: null,
      source: "user",
      created_at: "",
      updated_at: "",
      completed_at: null,
    });
  }
  return out;
}

export interface FindNextFreeMomentInput {
  item: Pick<AiScheduleItem, "id" | "start" | "end" | "estimated_minutes">;
  /** Where the search may start (defaults to the item's start). */
  earliestStart?: string | null;
  lessons: readonly PlanLesson[];
  items: readonly AiScheduleItem[];
  settings: ScheduleSettings;
  cutoffTime?: string | null;
  /** Wall-ms "now" (clamped by freeSlotsForDay for today). */
  nowMs: number;
  searchDays?: number;
}

/**
 * First free slot at/after `earliestStart` where the item fits for its
 * duration, respecting lessons, existing blocks, blocked times, sleep/wake
 * and the daily cutoff. Returned times are wall-clock strings.
 */
export function findNextFreeMoment(
  input: FindNextFreeMomentInput,
): DraggedTimes | null {
  const duration = Math.max(1, blockDurationMinutes(input.item));
  const durationMs = duration * MIN;
  const earliestMs = isoToWall(input.earliestStart ?? input.item.start);
  if (earliestMs == null) return null;
  const cutoffMinutes = parseCutoffMinutes(
    input.cutoffTime ?? DEFAULT_CUTOFF_TIME,
  );
  const searchDays = Math.max(
    1,
    Math.min(60, Math.floor(input.searchDays ?? 14)),
  );
  const startDay = dayKey(earliestMs);
  const lessons = [...input.lessons];
  const locked = toLockedPlanItems(input.items, input.item.id);
  for (let d = startDay; d <= startDay + searchDays; d++) {
    const slots = freeSlotsForDay(
      d,
      lessons,
      locked,
      input.settings,
      input.nowMs,
    );
    const dayBase = d * DAY_MS;
    const cutoffMs = dayBase + cutoffMinutes * MIN;
    for (const slot of slots) {
      const slotEnd = Math.min(slot.end, cutoffMs);
      if (slotEnd - slot.start < durationMs) continue;
      let candidateStart = slot.start;
      if (d === startDay && earliestMs > candidateStart) {
        const earliestMin =
          Math.ceil((earliestMs - dayBase) / MIN / SNAP_MINUTES) * SNAP_MINUTES;
        candidateStart = Math.max(slot.start, dayBase + earliestMin * MIN);
      }
      if (candidateStart + durationMs <= slotEnd) {
        return {
          start: fmtISO(candidateStart),
          end: fmtISO(candidateStart + durationMs),
        };
      }
    }
  }
  return null;
}

export interface CopyItemOptions {
  startIso?: string;
  endIso?: string;
}

/**
 * Duplicate an item onto another calendar day, keeping its local start time
 * and duration unless explicit wall-clock overrides are supplied.
 */
export function copyItemToDay(
  item: AiScheduleItem,
  targetDay: string,
  nowIso: string,
  options: CopyItemOptions = {},
): AiScheduleItem {
  const duration = Math.max(1, blockDurationMinutes(item));
  const startMin = minutesOfDayFromIso(item.start) ?? 0;
  const start = options.startIso ?? isoFromDayMinutes(targetDay, startMin);
  let end = options.endIso;
  if (!end) {
    const s = isoToWall(start);
    const e =
      s != null
        ? s + duration * MIN
        : isoToWall(isoFromDayMinutes(targetDay, startMin + duration));
    end =
      e != null ? fmtISO(e) : isoFromDayMinutes(targetDay, startMin + duration);
  }
  return {
    ...item,
    id: "",
    start,
    end,
    status: "planned",
    source: "user",
    completed_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  };
}
