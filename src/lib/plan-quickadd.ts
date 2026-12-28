/**
 * Pure slot-choice and item-building logic for the plan quick-add sheet.
 *
 * No UI imports: every function works on wall-clock plan strings and the
 * timezone-independent planner model, so the tests run green under the whole
 * TZ matrix (`pnpm test:tz`).
 */
import {
  dt,
  freeSlotsForDay,
  fmtISO,
  isoToWall,
  type FreeSlot,
  type PlanLesson,
  type ScheduleSettings,
} from "./web-planner.ts";
import type {
  AiScheduleItem,
  AiScheduleItemType,
} from "./ai-schedule-types.ts";
import { parseLocalDate } from "./local-date.ts";
import {
  DEFAULT_CUTOFF_TIME,
  MIN,
  DAY_MS,
  labelHm,
  minutesLabel,
  parseCutoffMinutes,
  toLockedPlanItems,
  type PlanBusyLike,
} from "./ai-schedule-edit.ts";

export type QuickAddKind =
  "study" | "homework" | "test_study" | "game" | "break" | "other";

export interface QuickAddTypeDef {
  id: QuickAddKind;
  label: string;
  itemType: AiScheduleItemType;
}

export const QUICK_ADD_TYPES: readonly QuickAddTypeDef[] = [
  { id: "study", label: "Leren", itemType: "study_block" },
  { id: "homework", label: "Huiswerk", itemType: "assignment_work" },
  { id: "test_study", label: "Toets leren", itemType: "study_block" },
  { id: "game", label: "Game/ontspanning", itemType: "custom" },
  { id: "break", label: "Pauze", itemType: "break" },
  { id: "other", label: "Anders", itemType: "custom" },
];

export const QUICK_ADD_DURATIONS = [15, 25, 45, 60, 90] as const;
export const DEFAULT_QUICK_ADD_DURATION = 45;
export const FREE_GAP_MIN_MINUTES = 20;

export function quickAddTypeDef(kind: QuickAddKind): QuickAddTypeDef {
  return QUICK_ADD_TYPES.find((t) => t.id === kind) ?? QUICK_ADD_TYPES[0];
}

function dayInfo(day: string): { dayNum: number; dayStartMs: number } {
  const parsed = parseLocalDate(day);
  const dayStartMs = dt(
    parsed.getFullYear(),
    parsed.getMonth() + 1,
    parsed.getDate(),
  );
  return { dayNum: Math.floor(dayStartMs / DAY_MS), dayStartMs };
}

export interface QuickAddStartChoice {
  startIso: string;
  endIso: string;
  startLabel: string;
  endLabel: string;
}

export interface QuickAddStartInput {
  day: string; // yyyy-MM-dd
  lessons: readonly PlanLesson[];
  existingItems: readonly PlanBusyLike[];
  settings: ScheduleSettings;
  durationMinutes: number;
  cutoffTime?: string | null;
  /** Wall-ms "now" (planner wall model), e.g. `wallNow()`. */
  nowMs: number;
  /** Optional preferred start (`HH:MM` or wall-clock ISO). */
  preferredStart?: string | null;
}

/**
 * Start-time chips for a day, derived from `freeSlotsForDay` (lessons,
 * blocked times, existing blocks, sleep/wake and the daily cutoff).
 * Each free slot contributes up to four starts at 30-minute steps; the first
 * choice is the earliest free start unless `preferredStart` still fits.
 */
export function computeQuickAddStartChoices(
  input: QuickAddStartInput,
): QuickAddStartChoice[] {
  const { dayNum, dayStartMs } = dayInfo(input.day);
  const duration = Math.max(1, Math.round(input.durationMinutes));
  const durationMs = duration * MIN;
  const cutoffMinutes = parseCutoffMinutes(
    input.cutoffTime ?? DEFAULT_CUTOFF_TIME,
  );
  const cutoffMs = dayStartMs + cutoffMinutes * MIN;
  const locked = toLockedPlanItems(input.existingItems);
  const slots = freeSlotsForDay(
    dayNum,
    [...input.lessons],
    locked,
    input.settings,
    input.nowMs,
  );
  const starts = new Set<number>();
  for (const slot of slots) {
    const slotEnd = Math.min(slot.end, cutoffMs);
    if (slotEnd - slot.start < durationMs) continue;
    const lastStart = slotEnd - durationMs;
    const count = Math.floor((lastStart - slot.start) / (30 * MIN)) + 1;
    const picked = new Set<number>([0, count - 1]);
    if (count > 2) {
      picked.add(Math.round((count - 1) / 3));
      picked.add(Math.round(((count - 1) * 2) / 3));
    }
    for (const k of picked) {
      starts.add(slot.start + k * 30 * MIN);
    }
  }
  if (input.preferredStart) {
    const preferredMs = preferredStartMs(
      input.preferredStart,
      dayStartMs,
      input.day,
    );
    if (preferredMs != null) {
      for (const slot of slots) {
        const slotEnd = Math.min(slot.end, cutoffMs);
        if (preferredMs >= slot.start && preferredMs + durationMs <= slotEnd) {
          starts.add(preferredMs);
          break;
        }
      }
    }
  }
  return [...starts]
    .sort((a, b) => a - b)
    .map((start) => {
      const end = start + durationMs;
      const startIso = fmtISO(start);
      const endIso = fmtISO(end);
      return {
        startIso,
        endIso,
        startLabel: labelHm(startIso),
        endLabel: labelHm(endIso),
      };
    });
}

function preferredStartMs(
  value: string,
  dayStartMs: number,
  day: string,
): number | null {
  const v = value.trim();
  const hm = /^(\d{1,2}):(\d{2})$/.exec(v);
  if (hm) {
    const h = Number(hm[1]);
    const mi = Number(hm[2]);
    if (h >= 0 && h < 24 && mi >= 0 && mi < 60) {
      return dayStartMs + (h * 60 + mi) * MIN;
    }
    return null;
  }
  if (v.startsWith(`${day}T`) || v.startsWith(`${day} `)) {
    const wall = isoToWall(v);
    return wall ?? null;
  }
  const wall = isoToWall(v);
  return wall;
}

export interface DayFreeGap {
  startIso: string;
  endIso: string;
  startLabel: string;
  endLabel: string;
  minutes: number;
}

export interface DayFreeGapInput {
  day: string;
  lessons: readonly PlanLesson[];
  existingItems: readonly PlanBusyLike[];
  settings: ScheduleSettings;
  cutoffTime?: string | null;
  nowMs: number;
  minMinutes?: number;
}

/** Tappable free gaps for the day timeline ("Vrij 15:30–17:00"). */
export function computeDayFreeGaps(input: DayFreeGapInput): DayFreeGap[] {
  const { dayNum, dayStartMs } = dayInfo(input.day);
  const cutoffMinutes = parseCutoffMinutes(
    input.cutoffTime ?? DEFAULT_CUTOFF_TIME,
  );
  const cutoffMs = dayStartMs + cutoffMinutes * MIN;
  const minMinutes = Math.max(5, input.minMinutes ?? FREE_GAP_MIN_MINUTES);
  const slots: FreeSlot[] = freeSlotsForDay(
    dayNum,
    [...input.lessons],
    toLockedPlanItems(input.existingItems),
    input.settings,
    input.nowMs,
  );
  const out: DayFreeGap[] = [];
  for (const slot of slots) {
    const end = Math.min(slot.end, cutoffMs);
    const minutes = Math.round((end - slot.start) / MIN);
    if (minutes < minMinutes) continue;
    const startIso = fmtISO(slot.start);
    const endIso = fmtISO(end);
    out.push({
      startIso,
      endIso,
      startLabel: labelHm(startIso),
      endLabel: labelHm(endIso),
      minutes,
    });
  }
  return out;
}

/** Preselect a sensible duration for a tapped gap (never longer than 45). */
export function preferredDurationForGap(gapMinutes: number): number {
  const fits = QUICK_ADD_DURATIONS.filter((d) => d <= gapMinutes);
  if (fits.length === 0) return QUICK_ADD_DURATIONS[0];
  return Math.min(DEFAULT_QUICK_ADD_DURATION, fits[fits.length - 1]);
}

export interface CalendarSubjectSource {
  Vakken?: Array<{ Naam?: string | null } | null> | null;
}

/** Unique subjects seen in calendar events, sorted Dutch-friendly. */
export function collectCalendarSubjects(
  events: readonly CalendarSubjectSource[],
): string[] {
  const seen = new Map<string, string>();
  for (const ev of events) {
    for (const vak of ev.Vakken ?? []) {
      const name = vak?.Naam?.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!seen.has(key)) seen.set(key, name);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, "nl"));
}

export function autoQuickAddTitle(
  kind: QuickAddKind,
  subject?: string | null,
): string {
  const s = subject?.trim() || null;
  switch (kind) {
    case "study":
      return s ? `Leren: ${s}` : "Leren";
    case "homework":
      return s ? `Huiswerk: ${s}` : "Huiswerk";
    case "test_study":
      return s ? `Toets leren: ${s}` : "Toets leren";
    case "game":
      return "Game/ontspanning";
    case "break":
      return "Pauze";
    case "other":
      return s ? `Anders: ${s}` : "Anders";
  }
}

export interface QuickAddItemInput {
  kind: QuickAddKind;
  subject?: string | null;
  title?: string | null;
  startIso: string;
  durationMinutes: number;
  nowIso: string;
  description?: string | null;
  location?: string | null;
  urgency?: number;
}

/**
 * Build a manual plan item from the quick-add sheet. Game blocks are normal
 * `custom` blocks (never filler sleep/free_time), so they participate in
 * conflicts, drag and "Bijwerken" like every manual block.
 */
export function buildQuickAddItem(input: QuickAddItemInput): AiScheduleItem {
  const startMs = isoToWall(input.startIso);
  if (startMs == null) throw new Error("Ongeldige starttijd.");
  const duration = Math.round(input.durationMinutes);
  if (!Number.isFinite(duration) || duration < 1 || duration > 1440) {
    throw new Error("Ongeldige duur.");
  }
  const endIso = fmtISO(startMs + duration * MIN);
  const def = quickAddTypeDef(input.kind);
  const subject = input.subject?.trim() || null;
  const title = input.title?.trim() || autoQuickAddTitle(input.kind, subject);
  const description = input.description?.trim() || null;
  const location = input.location?.trim() || null;
  const urgency =
    input.urgency ?? (input.kind === "game" || input.kind === "break" ? 1 : 3);
  return {
    id: "",
    title,
    description,
    location,
    item_type: def.itemType,
    start: input.startIso,
    end: endIso,
    status: "planned",
    urgency,
    related_assignment_id: null,
    related_calendar_event_id: null,
    related_subject: subject,
    estimated_minutes: duration,
    duration_source: "user_entered",
    source: "user",
    created_at: input.nowIso,
    updated_at: input.nowIso,
    completed_at: null,
  };
}

export interface DailyCapHintInput {
  day: string;
  existingItems: readonly AiScheduleItem[];
  durationMinutes: number;
  settings: ScheduleSettings;
  kind: QuickAddKind;
}

const STUDY_ITEM_TYPES = new Set([
  "assignment_work",
  "study_block",
  "homework_review",
]);

/**
 * Optional soft hint when the new study block pushes the day over the
 * planner's study guideline. Never blocking; returns null when under the cap.
 */
export function quickAddDailyCapHint(input: DailyCapHintInput): string | null {
  if (!["study", "homework", "test_study"].includes(input.kind)) return null;
  const { dayNum } = dayInfo(input.day);
  const weekday = new Date(dayNum * DAY_MS).getUTCDay();
  const isFreeDay = weekday === 0 || weekday === 6;
  const cap = isFreeDay
    ? (input.settings.maxStudyMinutesFreeDay ?? 240)
    : (input.settings.maxStudyMinutesPerDay ?? 150);
  let total = Math.round(input.durationMinutes);
  for (const item of input.existingItems) {
    if (item.item_type === "free_time" || item.item_type === "sleep") continue;
    if (item.status === "dismissed") continue;
    if (!STUDY_ITEM_TYPES.has(item.item_type)) continue;
    const s = isoToWall(item.start);
    const e = isoToWall(item.end);
    if (s == null || e == null || e <= s) continue;
    if (dayInfo(input.day).dayNum !== Math.floor(s / DAY_MS)) continue;
    total += Math.round((e - s) / MIN);
  }
  if (total <= cap) return null;
  return `Let op: je plant ${total} min studie op deze dag (richtlijn ${cap} min). Je kunt gewoon doorgaan.`;
}

export { minutesLabel, parseCutoffMinutes };
