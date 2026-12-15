/**
 * Tests for plan-quickadd.ts and the pure direct-manipulation helpers in
 * ai-schedule-edit.ts. Run under the TZ matrix (`pnpm test:tz`) to prove the
 * wall-clock/date-key logic never shifts days.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  QUICK_ADD_TYPES,
  QUICK_ADD_DURATIONS,
  DEFAULT_QUICK_ADD_DURATION,
  autoQuickAddTitle,
  buildQuickAddItem,
  collectCalendarSubjects,
  computeDayFreeGaps,
  computeQuickAddStartChoices,
  preferredDurationForGap,
  quickAddDailyCapHint,
  quickAddTypeDef,
} from "./plan-quickadd.ts";
import {
  copyItemToDay,
  computeDraggedTimes,
  describeConflicts,
  detectPlanConflicts,
  findNextFreeMoment,
  isoFromDayMinutes,
  minutesOfDayFromIso,
  resizeItemToDuration,
  snapMinutes,
  toLockedPlanItems,
} from "./ai-schedule-edit.ts";
import {
  DEFAULT_PLAN_SETTINGS,
  dt,
  isoToWall,
  type PlanLesson,
  type ScheduleSettings,
} from "./web-planner.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";
import { localDateKey } from "./local-date.ts";

const D = (y: number, mo: number, d: number, h = 0, mi = 0): number =>
  dt(y, mo, d, h, mi);

function lesson(
  start: string,
  einde: string,
  extra: Partial<PlanLesson> = {},
): PlanLesson {
  return {
    id: 1,
    start,
    einde,
    status: 2,
    event_type: 16,
    info_type: 0,
    afgerond: false,
    omschrijving: "Les",
    inhoud: null,
    aantekening: null,
    opmerking: null,
    vakken: [{ naam: "Wiskunde" }],
    ...extra,
  };
}

function item(over: Partial<AiScheduleItem> = {}): AiScheduleItem {
  return {
    id: "item-1",
    title: "Leren: Wiskunde",
    description: null,
    item_type: "study_block",
    start: "2026-09-08T15:30:00",
    end: "2026-09-08T16:30:00",
    status: "planned",
    urgency: 3,
    related_assignment_id: null,
    related_calendar_event_id: null,
    related_subject: "Wiskunde",
    estimated_minutes: 60,
    duration_source: "user_entered",
    source: "user",
    created_at: "2026-09-08T06:00:00",
    updated_at: "2026-09-08T06:00:00",
    completed_at: null,
    ...over,
  };
}

function settings(over: Partial<ScheduleSettings> = {}): ScheduleSettings {
  return {
    ...DEFAULT_PLAN_SETTINGS,
    bedtime: "23:00",
    wakeTime: "07:00",
    afterSchoolBufferMin: 60,
    ...over,
  };
}

test("quick-add type chips and item types match the spec", () => {
  assert.deepEqual(
    QUICK_ADD_TYPES.map((t) => t.label),
    ["Leren", "Huiswerk", "Toets leren", "Game/ontspanning", "Pauze", "Anders"],
  );
  assert.deepEqual([...QUICK_ADD_DURATIONS], [15, 25, 45, 60, 90]);
  assert.equal(DEFAULT_QUICK_ADD_DURATION, 45);
  assert.equal(quickAddTypeDef("study").itemType, "study_block");
  assert.equal(quickAddTypeDef("homework").itemType, "assignment_work");
  assert.equal(quickAddTypeDef("test_study").itemType, "study_block");
  assert.equal(quickAddTypeDef("game").itemType, "custom");
  assert.equal(quickAddTypeDef("break").itemType, "break");
  assert.equal(quickAddTypeDef("other").itemType, "custom");
});

test("start choices respect lessons, buffer, blocked times, sleep and cutoff", () => {
  const day = "2026-09-08";
  const now = D(2026, 9, 8, 6, 0);
  const s = settings({
    blockedTimes: [{ day: "tuesday", start: "18:00", end: "19:00" }],
  });
  const lessons = [
    lesson("2026-09-08T09:00:00", "2026-09-08T10:00:00"),
    lesson("2026-09-08T11:00:00", "2026-09-08T12:00:00"),
  ];
  const choices = computeQuickAddStartChoices({
    day,
    lessons,
    existingItems: [],
    settings: s,
    durationMinutes: 45,
    cutoffTime: "21:00",
    nowMs: now,
  });
  assert.ok(choices.length > 0);
  assert.equal(choices[0].startLabel, "07:00");
  for (const c of choices) {
    const start = isoToWall(c.startIso)!;
    const end = isoToWall(c.endIso)!;
    assert.equal(end - start, 45 * 60_000);
    assert.ok(start >= D(2026, 9, 8, 7, 0));
    assert.ok(end <= D(2026, 9, 8, 21, 0), "no block ends after cutoff");
    // Not in the lesson block 09:00–12:00 (+60 min buffer) or blocked 18:00–19:00.
    const overlapsSchool =
      start < D(2026, 9, 8, 13, 0) && D(2026, 9, 8, 9, 0) < end;
    const overlapsBlocked =
      start < D(2026, 9, 8, 19, 0) && D(2026, 9, 8, 18, 0) < end;
    assert.equal(overlapsSchool, false, `${c.startLabel} overlaps school`);
    assert.equal(
      overlapsBlocked,
      false,
      `${c.startLabel} overlaps blocked time`,
    );
  }
  // After-school slot 13:00 exists; 18:00/18:30/19:00 blocked; 20:30 does not fit.
  assert.ok(choices.some((c) => c.startLabel === "13:00"));
  assert.equal(
    choices.some((c) => c.startLabel === "18:00"),
    false,
  );
  assert.equal(
    choices.some((c) => c.startLabel === "18:30"),
    false,
  );
  assert.equal(
    choices.some((c) => c.startLabel === "20:30"),
    false,
  );
});

test("today's start choices clamp to now (rounded to 5 min)", () => {
  const day = "2026-09-08";
  const now = D(2026, 9, 8, 16, 37);
  const choices = computeQuickAddStartChoices({
    day,
    lessons: [],
    existingItems: [],
    settings: settings(),
    durationMinutes: 45,
    cutoffTime: "21:00",
    nowMs: now,
  });
  assert.ok(choices.length > 0);
  assert.equal(choices[0].startLabel, "16:40");
});

test("preferred start is offered when it fits in a free gap and existing blocks block", () => {
  const day = "2026-09-08";
  const now = D(2026, 9, 8, 6, 0);
  const choices = computeQuickAddStartChoices({
    day,
    lessons: [],
    existingItems: [
      item({ start: "2026-09-08T14:00:00", end: "2026-09-08T15:30:00" }),
    ],
    settings: settings({ blockedTimes: [] }),
    durationMinutes: 45,
    cutoffTime: "17:00",
    nowMs: now,
    preferredStart: "15:30",
  });
  const preferred = choices.find((c) => c.startLabel === "15:30");
  assert.ok(preferred);
  assert.equal(preferred!.endLabel, "16:15");
  assert.equal(
    choices.some((c) => c.startIso === "2026-09-08T14:00:00"),
    false,
  );
});

test("free gaps are tappable slots respecting cutoff and minimum length", () => {
  const day = "2026-09-08";
  const now = D(2026, 9, 8, 6, 0);
  const gaps = computeDayFreeGaps({
    day,
    lessons: [lesson("2026-09-08T09:00:00", "2026-09-08T15:00:00")],
    existingItems: [],
    settings: settings({ afterSchoolBufferMin: 30 }),
    cutoffTime: "21:00",
    nowMs: now,
    minMinutes: 20,
  });
  assert.ok(gaps.length >= 2);
  assert.equal(gaps[0].startLabel, "07:00");
  assert.equal(gaps[0].endLabel, "09:00");
  const afternoon = gaps.find((g) => g.startLabel === "15:30");
  assert.ok(afternoon, "expected gap 15:30–21:00");
  assert.equal(afternoon!.endLabel, "21:00");
  for (const g of gaps) assert.ok(g.minutes >= 20);
  assert.equal(
    gaps.some((g) => g.endIso > "2026-09-08T21:00:00"),
    false,
  );
});

test("preferredDurationForGap picks a sensible chip (max 45)", () => {
  assert.equal(preferredDurationForGap(90), 45);
  assert.equal(preferredDurationForGap(60), 45);
  assert.equal(preferredDurationForGap(30), 25);
  assert.equal(preferredDurationForGap(20), 15);
});

test("calendar subjects are deduped and sorted", () => {
  const subjects = collectCalendarSubjects([
    { Vakken: [{ Naam: "Wiskunde" }, { Naam: "Frans" }] },
    { Vakken: [{ Naam: " wiskunde " }, { Naam: null }] },
    { Vakken: [{ Naam: "Biologie" }] },
  ]);
  assert.deepEqual(subjects, ["Biologie", "Frans", "Wiskunde"]);
});

test("titles auto-fill per type and subject", () => {
  assert.equal(autoQuickAddTitle("study", "Wiskunde"), "Leren: Wiskunde");
  assert.equal(autoQuickAddTitle("study", null), "Leren");
  assert.equal(autoQuickAddTitle("homework", "Frans"), "Huiswerk: Frans");
  assert.equal(autoQuickAddTitle("test_study", "Frans"), "Toets leren: Frans");
  assert.equal(autoQuickAddTitle("game", "Frans"), "Game/ontspanning");
  assert.equal(autoQuickAddTitle("break", "Frans"), "Pauze");
  assert.equal(autoQuickAddTitle("other", "Wiskunde"), "Anders: Wiskunde");
});

test("buildQuickAddItem produces normal user blocks (game is not filler)", () => {
  const startIso = "2026-12-15T15:30:00";
  const study = buildQuickAddItem({
    kind: "study",
    subject: "Wiskunde",
    startIso,
    durationMinutes: 45,
    nowIso: "2026-12-15T12:00:00",
  });
  assert.equal(study.title, "Leren: Wiskunde");
  assert.equal(study.item_type, "study_block");
  assert.equal(study.end, "2026-12-15T16:15:00");
  assert.equal(study.source, "user");
  assert.equal(study.estimated_minutes, 45);
  assert.equal(study.duration_source, "user_entered");
  assert.equal(study.related_subject, "Wiskunde");
  assert.equal(study.created_at, "2026-12-15T12:00:00");

  const game = buildQuickAddItem({
    kind: "game",
    startIso,
    durationMinutes: 60,
    nowIso: "2026-12-15T12:00:00",
  });
  assert.equal(game.title, "Game/ontspanning");
  assert.equal(game.item_type, "custom");
  assert.notEqual(game.item_type, "free_time");
  assert.notEqual(game.item_type, "sleep");
  assert.equal(game.urgency, 1);
  assert.equal(game.end, "2026-12-15T16:30:00");

  // Manual quick-add blocks (including game blocks) stay locked for "Bijwerken".
  const locked = toLockedPlanItems([
    { ...study, id: "study-1" },
    { ...game, id: "game-1" },
    item({ id: "sleep-1", item_type: "sleep" }),
    item({ id: "done-1", status: "completed" }),
  ]);
  assert.deepEqual(
    locked.map((i) => i.id),
    ["study-1", "game-1"],
  );
});

test("items created for a local-midnight date stay on that day under every TZ", () => {
  const midnight = new Date(2026, 11, 15, 0, 0, 0, 0);
  const day = localDateKey(midnight);
  assert.equal(day, "2026-12-15");
  const startIso = isoFromDayMinutes(day, 15 * 60 + 30);
  const built = buildQuickAddItem({
    kind: "study",
    subject: "Wiskunde",
    startIso,
    durationMinutes: 45,
    nowIso: `${day}T00:00:00`,
  });
  assert.equal(built.start.slice(0, 10), day);
  assert.equal(built.end.slice(0, 10), day);
  assert.equal(minutesOfDayFromIso(built.start), 15 * 60 + 30);
});

test("daily cap hint is soft and never returned for game/break", () => {
  const s = settings({ maxStudyMinutesPerDay: 150 });
  const existing = [
    item({
      id: "a",
      start: "2026-09-08T13:00:00",
      end: "2026-09-08T15:00:00",
      estimated_minutes: 120,
    }),
  ];
  const over = quickAddDailyCapHint({
    day: "2026-09-08",
    existingItems: existing,
    durationMinutes: 45,
    settings: s,
    kind: "study",
  });
  assert.ok(over && over.includes("165") && over.includes("150"));
  assert.equal(
    quickAddDailyCapHint({
      day: "2026-09-08",
      existingItems: existing,
      durationMinutes: 15,
      settings: s,
      kind: "study",
    }),
    null,
  );
  assert.equal(
    quickAddDailyCapHint({
      day: "2026-09-08",
      existingItems: existing,
      durationMinutes: 90,
      settings: s,
      kind: "game",
    }),
    null,
  );
});

test("snap, move and resize clamp to 5 minutes and the same day", () => {
  assert.equal(snapMinutes(17), 15);
  assert.equal(snapMinutes(18), 20);
  assert.equal(snapMinutes(-7), -5);
  const moved = computeDraggedTimes(item(), "2026-09-08", 17, "move");
  assert.deepEqual(moved, {
    start: "2026-09-08T15:45:00",
    end: "2026-09-08T16:45:00",
  });
  const clamped = computeDraggedTimes(item(), "2026-09-08", -2000, "move");
  assert.equal(clamped.start, "2026-09-08T00:00:00");
  assert.equal(clamped.end, "2026-09-08T01:00:00");
  const resized = computeDraggedTimes(item(), "2026-09-08", 22, "resize");
  assert.deepEqual(resized, {
    start: "2026-09-08T15:30:00",
    end: "2026-09-08T16:50:00",
  });
  const tooSmall = computeDraggedTimes(item(), "2026-09-08", -500, "resize");
  assert.equal(tooSmall.end, "2026-09-08T15:40:00");
  const exact = resizeItemToDuration(item(), "2026-09-08", 30);
  assert.deepEqual(exact, {
    start: "2026-09-08T15:30:00",
    end: "2026-09-08T16:00:00",
  });
});

test("conflict detection finds lessons and blocks, ignores filler/history/cancelled/self", () => {
  const candidate = {
    id: "item-1",
    start: "2026-09-08T09:00:00",
    end: "2026-09-08T10:00:00",
  };
  const lessons = [
    lesson("2026-09-08T09:30:00", "2026-09-08T10:30:00", { id: 7 }),
    lesson("2026-09-08T09:00:00", "2026-09-08T10:00:00", {
      id: 8,
      status: 4,
    }),
  ];
  const items = [
    item({
      id: "item-1",
      start: "2026-09-08T09:00:00",
      end: "2026-09-08T10:00:00",
    }),
    item({ id: "free", item_type: "free_time" }),
    item({ id: "done", status: "completed" }),
    item({
      id: "other",
      title: "Huiswerk Frans",
      item_type: "assignment_work",
      start: "2026-09-08T09:45:00",
      end: "2026-09-08T10:15:00",
    }),
  ];
  const conflicts = detectPlanConflicts(candidate, lessons, items);
  assert.equal(conflicts.length, 2);
  assert.deepEqual(
    conflicts.map((c) => `${c.kind}:${c.label}`),
    ["lesson:Les", "item:Huiswerk Frans"],
  );
  const text = describeConflicts(conflicts);
  assert.ok(text.startsWith("Overlap met les 'Les' (09:30–10:30)"));
  assert.ok(text.includes("blok 'Huiswerk Frans' (09:45–10:15)"));
  assert.equal(detectPlanConflicts(candidate, [], [items[0]]).length, 0);
});

test("findNextFreeMoment shifts a conflicting block to the next free slot", () => {
  const s = settings({
    afterSchoolBufferMin: 30,
    blockedTimes: [{ day: "tuesday", start: "17:00", end: "18:00" }],
  });
  const lessons = [lesson("2026-09-08T09:00:00", "2026-09-08T12:00:00")];
  const conflict = item({
    id: "mine",
    start: "2026-09-08T13:00:00",
    end: "2026-09-08T14:00:00",
  });
  const other = item({
    id: "other",
    title: "Ander blok",
    start: "2026-09-08T13:00:00",
    end: "2026-09-08T15:30:00",
  });
  const next = findNextFreeMoment({
    item: conflict,
    earliestStart: conflict.start,
    lessons,
    items: [conflict, other],
    settings: s,
    cutoffTime: "21:00",
    nowMs: D(2026, 9, 8, 6, 0),
  });
  assert.ok(next);
  assert.equal(next!.start, "2026-09-08T15:30:00");
  assert.equal(next!.end, "2026-09-08T16:30:00");
  // Afternoon gap is 12:30–17:00; 15:30–16:30 fits before blocked 17:00.
  // With too little time left before cutoff, it moves to the next day.
  const late = findNextFreeMoment({
    item: item({
      id: "late",
      start: "2026-09-08T20:30:00",
      end: "2026-09-08T21:30:00",
    }),
    earliestStart: "2026-09-08T20:30:00",
    lessons: [lesson("2026-09-08T07:00:00", "2026-09-08T21:00:00")],
    items: [],
    settings: settings({ afterSchoolBufferMin: 0 }),
    cutoffTime: "21:00",
    nowMs: D(2026, 9, 8, 6, 0),
  });
  assert.ok(late);
  assert.equal(late!.start, "2026-09-09T07:00:00");
});

test("copyItemToDay duplicates onto the target day preserving time and duration", () => {
  const copy = copyItemToDay(item(), "2026-09-10", "2026-09-08T06:00:00");
  assert.equal(copy.id, "");
  assert.equal(copy.start, "2026-09-10T15:30:00");
  assert.equal(copy.end, "2026-09-10T16:30:00");
  assert.equal(copy.source, "user");
  assert.equal(copy.status, "planned");
  assert.equal(copy.completed_at, null);
  assert.equal(copy.title, "Leren: Wiskunde");
  assert.equal(copy.created_at, "2026-09-08T06:00:00");
});
