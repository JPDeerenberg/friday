/**
 * Pure suggestion engine for Friday's Plan tray (lane P).
 *
 * Proposals are always shown as suggestions — nothing here persists them.
 * Accepting creates the proposed items (the UI/API layer does that); the
 * logic itself has no UI, store or Tauri imports and runs under every TZ.
 */
import {
  computeFreeSlots,
  dayKey,
  extractOpenHomework,
  extractUpcomingTests,
  fmtISO,
  fmtYMD,
  freeSlotsForDay,
  isoToWall,
  subjectAverageMinutes,
  wallNow,
  type AssignmentInput,
  type PlanItem,
  type PlanLesson,
  type ScheduleSettings,
} from "./web-planner.ts";
import { detectTest } from "./test-detection.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";
import {
  DAY_MS,
  MIN,
  toLockedPlanItems,
  parseCutoffMinutes,
  DEFAULT_CUTOFF_TIME,
} from "./ai-schedule-edit.ts";

export type SuggestionKind = "test" | "homework" | "free";

export interface PlanSuggestion {
  id: string;
  kind: SuggestionKind;
  /** Dutch one-line proposal shown in the tray. */
  text: string;
  /** Items to create when the user accepts this suggestion. */
  items: AiScheduleItem[];
}

export const LONG_FREE_GAP_MINUTES = 90;
export const DEFAULT_QUICK_GAME_MINUTES = 45;
export const TEST_BLOCK_MINUTES = 30;
export const TEST_BLOCKS_PER_TEST = 2;
export const DEFAULT_HOMEWORK_MINUTES = 30;
export const TEST_LOOKAHEAD_DAYS = 21;
export const SUGGESTION_DISMISS_STORAGE_KEY =
  "friday-plan-suggestions-dismissed";

export interface PlanSuggestionInput {
  lessons: readonly PlanLesson[];
  existingItems?: readonly AiScheduleItem[];
  assignments?: readonly AssignmentInput[];
  durationMap?: Map<number, { minutes: number; source: string }>;
  settings: ScheduleSettings;
  cutoffTime?: string | null;
  /** Wall-ms "now" in the planner wall model; defaults to `wallNow()`. */
  nowMs?: number;
  nowIso?: string;
  todayDay?: number;
  lookaheadDays?: number;
}

function infoTypeLabel(t: number): string {
  if (t === 2) return "Proefwerk";
  if (t === 3) return "Tentamen";
  if (t === 4) return "SO";
  if (t === 5) return "Mondeling";
  return "Toets";
}

function urgencyFor(deadlineMs: number, todayDay: number): number {
  const days = dayKey(deadlineMs) - todayDay;
  if (days <= 1) return 5;
  if (days <= 3) return 4;
  if (days <= 7) return 3;
  if (days <= 14) return 2;
  return 1;
}

function whenLabel(days: number): string {
  if (days < 0) return "geweest";
  if (days === 0) return "vandaag";
  if (days === 1) return "morgen";
  return `over ${days} dagen`;
}

function dayCapMinutes(day: number, settings: ScheduleSettings): number {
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
  return Math.max(0, Math.round(item.estimated_minutes ?? 0));
}

function isActive(item: AiScheduleItem): boolean {
  return item.status === "planned" || item.status === "in_progress";
}

function activeMinutes(
  items: readonly AiScheduleItem[],
  predicate: (item: AiScheduleItem) => boolean,
): number {
  let total = 0;
  for (const item of items) {
    if (!isActive(item) || !predicate(item)) continue;
    total += itemMinutes(item);
  }
  return total;
}

function asPlanItems(items: readonly AiScheduleItem[]): PlanItem[] {
  return items as unknown as PlanItem[];
}

function emptyDraft(nowIso: string): AiScheduleItem {
  return {
    id: "",
    title: "",
    description: null,
    item_type: "custom",
    start: "",
    end: "",
    status: "planned",
    urgency: 3,
    related_assignment_id: null,
    related_calendar_event_id: null,
    related_subject: null,
    estimated_minutes: null,
    duration_source: "ai_estimated",
    source: "user",
    created_at: nowIso,
    updated_at: nowIso,
    completed_at: null,
  };
}

interface PlacementInput {
  minutes: number;
  earliestDay: number;
  latestDay: number;
  preferredDay: number;
  deadlineMs?: number | null;
  lessons: readonly PlanLesson[];
  busyItems: readonly AiScheduleItem[];
  settings: ScheduleSettings;
  cutoffMinutes: number;
  nowMs: number;
  loads: Map<number, number>;
}

function placeChunk(
  input: PlacementInput,
): { start: number; end: number } | null {
  if (input.latestDay < input.earliestDay) return null;
  const locked = toLockedPlanItems(input.busyItems);
  const slots = computeFreeSlots(
    input.earliestDay,
    input.latestDay,
    [...input.lessons],
    locked,
    input.settings,
    input.nowMs,
  );
  const durationMs = input.minutes * MIN;
  let best: { start: number; end: number } | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const slot of slots) {
    const d = dayKey(slot.start);
    const dayBase = d * DAY_MS;
    const cutoffEnd = dayBase + input.cutoffMinutes * MIN;
    const limit =
      input.deadlineMs != null
        ? Math.min(cutoffEnd, input.deadlineMs)
        : cutoffEnd;
    if (slot.end < slot.start + durationMs) continue;
    if (slot.start + durationMs > Math.min(slot.end, limit)) continue;
    const used = input.loads.get(d) ?? 0;
    if (used + input.minutes > dayCapMinutes(d, input.settings)) continue;
    const score = used + Math.abs(d - input.preferredDay) * 10;
    if (score < bestScore) {
      bestScore = score;
      best = { start: slot.start, end: slot.start + durationMs };
    }
  }
  if (!best) return null;
  const d = dayKey(best.start);
  input.loads.set(d, (input.loads.get(d) ?? 0) + input.minutes);
  return best;
}

/**
 * Build the suggestion tray content: upcoming tests (next 3 weeks, detected
 * via test-detection incl. homework-text signals), homework due soon with an
 * estimated duration, and long free gaps.
 */
export function buildPlanSuggestions(
  input: PlanSuggestionInput,
): PlanSuggestion[] {
  const nowMs = input.nowMs ?? wallNow();
  const nowIso = input.nowIso ?? fmtISO(nowMs);
  const todayDay = input.todayDay ?? dayKey(nowMs);
  const lookaheadDays = Math.max(
    1,
    Math.floor(input.lookaheadDays ?? TEST_LOOKAHEAD_DAYS),
  );
  const cutoffMinutes = parseCutoffMinutes(
    input.cutoffTime ?? DEFAULT_CUTOFF_TIME,
  );
  const lessons = [...input.lessons];
  const existing = [...(input.existingItems ?? [])];
  const settings = input.settings;
  const working: AiScheduleItem[] = [...existing];
  const loads = new Map<number, number>();
  for (const item of existing) {
    if (item.item_type === "free_time" || item.item_type === "sleep") continue;
    if (item.status === "dismissed") continue;
    const s = isoToWall(item.start);
    if (s == null) continue;
    const d = dayKey(s);
    loads.set(d, (loads.get(d) ?? 0) + itemMinutes(item));
  }

  const suggestions: PlanSuggestion[] = [];
  const usedIds = new Set(working.map((i) => i.id));
  const uniqueDraftId = (base: string): string => {
    let id = base;
    let n = 1;
    while (usedIds.has(id)) {
      id = `${base}-${n++}`;
    }
    usedIds.add(id);
    return id;
  };

  // ── Tests in the next 3 weeks ──────────────────────────────────────────
  const tests = extractUpcomingTests(
    lessons,
    todayDay,
    todayDay + lookaheadDays,
  ).filter((t) => {
    if (t.start <= nowMs) return false;
    const d = dayKey(t.start);
    return d >= todayDay && d <= todayDay + lookaheadDays;
  });
  for (const test of tests) {
    const testDay = dayKey(test.start);
    const days = testDay - todayDay;
    const subject = test.vak?.trim() || "Onbekend vak";
    const label = infoTypeLabel(test.info_type);
    const activeCount = existing.filter(
      (item) =>
        item.related_calendar_event_id === test.event_id &&
        item.item_type === "study_block" &&
        isActive(item),
    ).length;
    let needed = Math.max(0, TEST_BLOCKS_PER_TEST - activeCount);
    if (needed <= 0) continue;
    const drafts: AiScheduleItem[] = [];
    let blockIndex = 0;
    for (let i = 0; i < needed; i++) {
      const preferredDay = Math.max(todayDay, testDay - 1 - blockIndex * 2);
      const placed = placeChunk({
        minutes: TEST_BLOCK_MINUTES,
        earliestDay: todayDay,
        latestDay: testDay,
        preferredDay,
        deadlineMs: test.start,
        lessons,
        busyItems: working,
        settings,
        cutoffMinutes,
        nowMs,
        loads,
      });
      if (!placed) break;
      const draft = {
        ...emptyDraft(nowIso),
        id: uniqueDraftId(`suggest-study-${test.event_id}-${blockIndex}`),
        title: `Leren voor ${label} ${subject}`,
        description:
          `Voorgesteld door Friday's Plan — ${TEST_BLOCK_MINUTES} min voorbereiding voor ${label} ${subject} op ${fmtISO(test.start).slice(0, 16).replace("T", " ")}.` +
          (test.notes?.trim() ? ` Opmerking: ${test.notes.trim()}` : ""),
        item_type: "study_block" as const,
        start: fmtISO(placed.start),
        end: fmtISO(placed.end),
        urgency: urgencyFor(test.start, todayDay),
        related_calendar_event_id: test.event_id,
        related_subject: test.vak,
        estimated_minutes: TEST_BLOCK_MINUTES,
        duration_source: "ai_estimated" as const,
      };
      drafts.push(draft);
      working.push(draft);
      blockIndex++;
    }
    if (drafts.length === 0) continue;
    const n = drafts.length;
    const blocksLabel = n === 1 ? "1 blok" : `${n} blokken`;
    suggestions.push({
      id: `suggest-test-${test.event_id}`,
      kind: "test",
      text: `Toets ${subject} ${whenLabel(days)} — ${blocksLabel} van ${TEST_BLOCK_MINUTES} min inplannen`,
      items: drafts,
    });
  }

  // ── Homework due soon ──────────────────────────────────────────────────
  interface HomeworkCandidate {
    id: string;
    text: string;
    name: string;
    deadlineMs: number;
    estMinutes: number;
    relatedAssignmentId: number | null;
    relatedCalendarEventId: number | null;
    subject: string | null;
    existingActiveMinutes: number;
    description: string | null;
  }
  const homeworkCandidates: HomeworkCandidate[] = [];
  for (const assignment of input.assignments ?? []) {
    const deadlineMs = isoToWall(assignment.inleveren_voor);
    if (deadlineMs == null || deadlineMs <= nowMs) continue;
    const dueDay = dayKey(deadlineMs);
    const days = dueDay - todayDay;
    if (days < 0 || days > 2) continue;
    const vak = assignment.vak?.trim() || null;
    const est =
      input.durationMap?.get(assignment.id)?.minutes ??
      (vak ? subjectAverageMinutes(asPlanItems(existing), vak) : null) ??
      DEFAULT_HOMEWORK_MINUTES;
    if (est <= 0) continue;
    const active = activeMinutes(
      existing,
      (i) => i.related_assignment_id === assignment.id,
    );
    if (active >= est) continue;
    const name = vak || assignment.titel?.trim() || "Algemeen";
    homeworkCandidates.push({
      id: `suggest-homework-a-${assignment.id}`,
      text: `Huiswerk ${name} (≈${est} min) vóór ${whenLabel(days)}`,
      name,
      deadlineMs,
      estMinutes: est,
      relatedAssignmentId: assignment.id,
      relatedCalendarEventId: null,
      subject: assignment.vak ?? null,
      existingActiveMinutes: active,
      description: assignment.omschrijving,
    });
  }
  const testLessonIds = new Set(
    lessons
      .filter(
        (ev) =>
          detectTest({
            Type: ev.event_type ?? 0,
            InfoType: ev.info_type,
            Opmerking: ev.opmerking ?? null,
            Aantekening: ev.aantekening ?? null,
            Inhoud: ev.inhoud ?? null,
            Omschrijving: ev.omschrijving ?? null,
          }).isTest,
      )
      .map((ev) => ev.id),
  );
  for (const hw of extractOpenHomework(lessons)) {
    if (testLessonIds.has(hw.event_id)) continue;
    const lessonDay = dayKey(hw.les_start);
    if (lessonDay < todayDay) continue;
    const dueDay = lessonDay + 1;
    const days = dueDay - todayDay;
    if (days < 1 || days > 2) continue;
    const deadlineMs = dueDay * DAY_MS;
    if (deadlineMs <= nowMs) continue;
    const vak = hw.vak?.trim() || null;
    const est =
      (vak ? subjectAverageMinutes(asPlanItems(existing), vak) : null) ??
      DEFAULT_HOMEWORK_MINUTES;
    if (est <= 0) continue;
    const active = activeMinutes(
      existing,
      (i) => i.related_calendar_event_id === hw.event_id,
    );
    if (active >= est) continue;
    const name = vak || "Algemeen";
    homeworkCandidates.push({
      id: `suggest-homework-l-${hw.event_id}`,
      text: `Huiswerk ${name} (≈${est} min) vóór ${whenLabel(days)}`,
      name,
      deadlineMs,
      estMinutes: est,
      relatedAssignmentId: null,
      relatedCalendarEventId: hw.event_id,
      subject: hw.vak ?? null,
      existingActiveMinutes: active,
      description: hw.omschrijving,
    });
  }
  homeworkCandidates.sort((a, b) => a.deadlineMs - b.deadlineMs);
  for (const hw of homeworkCandidates) {
    let remaining = Math.max(1, hw.estMinutes - hw.existingActiveMinutes);
    const deadlineDay = dayKey(hw.deadlineMs);
    const preferredDay = Math.max(todayDay, deadlineDay - 1);
    const drafts: AiScheduleItem[] = [];
    let chunkIndex = 0;
    while (remaining > 0 && chunkIndex < 6) {
      const chunk = Math.min(60, remaining);
      const placed = placeChunk({
        minutes: chunk,
        earliestDay: todayDay,
        latestDay: Math.max(todayDay, deadlineDay),
        preferredDay,
        deadlineMs: hw.deadlineMs,
        lessons,
        busyItems: working,
        settings,
        cutoffMinutes,
        nowMs,
        loads,
      });
      if (!placed) break;
      const draft = {
        ...emptyDraft(nowIso),
        id: uniqueDraftId(`${hw.id}-${chunkIndex}`),
        title: `Huiswerk ${hw.name}`,
        description:
          `Voorgesteld door Friday's Plan — ${chunk} min huiswerk ${hw.name}.` +
          (hw.description?.trim() ? ` ${hw.description.trim()}` : ""),
        item_type: "assignment_work" as const,
        start: fmtISO(placed.start),
        end: fmtISO(placed.end),
        urgency: urgencyFor(hw.deadlineMs, todayDay),
        related_assignment_id: hw.relatedAssignmentId,
        related_calendar_event_id: hw.relatedCalendarEventId,
        related_subject: hw.subject,
        estimated_minutes: chunk,
        duration_source: "ai_estimated" as const,
      };
      drafts.push(draft);
      working.push(draft);
      remaining -= chunk;
      chunkIndex++;
    }
    if (drafts.length === 0) continue;
    suggestions.push({
      id: hw.id,
      kind: "homework",
      text: hw.text,
      items: drafts,
    });
  }

  // ── Long free gaps ─────────────────────────────────────────────────────
  let freeSuggestions = 0;
  for (let d = todayDay; d <= todayDay + 2 && freeSuggestions < 1; d++) {
    const alreadyHasLeisure = working.some((it) => {
      if (it.status === "dismissed" || it.status === "completed") return false;
      if (it.item_type !== "break" && it.item_type !== "custom") return false;
      const s = isoToWall(it.start);
      if (s == null || dayKey(s) !== d) return false;
      return (
        it.item_type === "break" || it.title.toLowerCase().includes("game")
      );
    });
    if (alreadyHasLeisure) continue;
    const slots = freeSlotsForDay(
      d,
      lessons,
      toLockedPlanItems(working),
      settings,
      nowMs,
    );
    const dayBase = d * DAY_MS;
    const cutoffEnd = dayBase + cutoffMinutes * MIN;
    for (const slot of slots) {
      const end = Math.min(slot.end, cutoffEnd);
      if (end - slot.start < LONG_FREE_GAP_MINUTES * MIN) continue;
      const blockMs = DEFAULT_QUICK_GAME_MINUTES * MIN;
      if (slot.start + blockMs > end) continue;
      const draft: AiScheduleItem = {
        ...emptyDraft(nowIso),
        id: uniqueDraftId(`suggest-free-${fmtYMD(d * DAY_MS)}`),
        title: "Game/ontspanning",
        description: "Vrij moment — game of pauze?",
        item_type: "custom",
        start: fmtISO(slot.start),
        end: fmtISO(slot.start + blockMs),
        urgency: 1,
        estimated_minutes: DEFAULT_QUICK_GAME_MINUTES,
        duration_source: "user_entered",
      };
      working.push(draft);
      suggestions.push({
        id: `suggest-free-${fmtYMD(d * DAY_MS)}`,
        kind: "free",
        text: "Vrij moment: game of pauze?",
        items: [draft],
      });
      freeSuggestions++;
      break;
    }
  }

  return suggestions;
}

/** Pure helper: filter suggestions dismissed for the current day. */
export function filterSuggestions(
  suggestions: readonly PlanSuggestion[],
  dismissedIds: readonly string[],
): PlanSuggestion[] {
  if (dismissedIds.length === 0) return [...suggestions];
  const dismissed = new Set(dismissedIds);
  return suggestions.filter((s) => !dismissed.has(s.id));
}

export interface SuggestionDismissState {
  day: string;
  ids: string[];
}

/** Parse persisted per-day dismissal state; a new day starts fresh. */
export function parseSuggestionDismissState(
  raw: string | null,
  todayKey: string,
): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Partial<SuggestionDismissState>;
    if (parsed?.day !== todayKey || !Array.isArray(parsed.ids)) return [];
    return parsed.ids.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

export function serializeSuggestionDismissState(
  day: string,
  ids: readonly string[],
): string {
  const unique = [...new Set(ids.filter((id) => typeof id === "string"))];
  return JSON.stringify({ day, ids: unique } satisfies SuggestionDismissState);
}
