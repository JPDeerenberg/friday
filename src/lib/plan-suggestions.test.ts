/**
 * Tests for the pure suggestion tray module (plan-suggestions.ts).
 * Run under the TZ matrix to keep every date computation wall-clock safe.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  buildPlanSuggestions,
  filterSuggestions,
  parseSuggestionDismissState,
  serializeSuggestionDismissState,
  SUGGESTION_DISMISS_STORAGE_KEY,
} from "./plan-suggestions.ts";
import {
  DEFAULT_PLAN_SETTINGS,
  dt,
  fmtISO,
  isoToWall,
  type AssignmentInput,
  type PlanLesson,
  type ScheduleSettings,
} from "./web-planner.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";

const DAY_MS = 86_400_000;
const D = (y: number, mo: number, d: number, h = 0, mi = 0): number =>
  dt(y, mo, d, h, mi);
// Tue 2026-09-08 06:00 — before wake-up.
const NOW = D(2026, 9, 8, 6, 0);
const TODAY = Math.floor(NOW / DAY_MS);
const NOW_ISO = fmtISO(NOW);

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
    vakken: [{ naam: "Frans" }],
    ...extra,
  };
}

function settings(over: Partial<ScheduleSettings> = {}): ScheduleSettings {
  return {
    ...DEFAULT_PLAN_SETTINGS,
    bedtime: "23:00",
    wakeTime: "07:00",
    afterSchoolBufferMin: 0,
    ...over,
  };
}

function assignment(over: Partial<AssignmentInput> = {}): AssignmentInput {
  return {
    id: 42,
    titel: "Werkblad",
    vak: "Wiskunde",
    inleveren_voor: "2026-09-09T08:00:00",
    omschrijving: null,
    ...over,
  };
}

function existingItem(over: Partial<AiScheduleItem> = {}): AiScheduleItem {
  return {
    id: "existing-1",
    title: "Bestaand blok",
    description: null,
    item_type: "study_block",
    start: "2026-09-08T13:00:00",
    end: "2026-09-08T14:00:00",
    status: "planned",
    urgency: 3,
    related_assignment_id: null,
    related_calendar_event_id: null,
    related_subject: "Frans",
    estimated_minutes: 60,
    duration_source: "user_entered",
    source: "user",
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    completed_at: null,
    ...over,
  };
}

test("test suggestion: 3 days ahead → 2 blocks of 30 min", () => {
  const testLesson = lesson("2026-09-11T09:00:00", "2026-09-11T10:00:00", {
    id: 11,
    info_type: 2,
    vakken: [{ naam: "Frans" }],
  });
  const suggestions = buildPlanSuggestions({
    lessons: [testLesson],
    existingItems: [],
    settings: settings(),
    nowMs: NOW,
    nowIso: NOW_ISO,
    cutoffTime: "21:00",
  });
  const testSuggestion = suggestions.find((s) => s.kind === "test");
  assert.ok(testSuggestion);
  assert.equal(
    testSuggestion!.text,
    "Toets Frans over 3 dagen — 2 blokken van 30 min inplannen",
  );
  assert.equal(testSuggestion!.items.length, 2);
  for (const item of testSuggestion!.items) {
    const s = isoToWall(item.start)!;
    const e = isoToWall(item.end)!;
    assert.equal(e - s, 30 * 60_000);
    assert.ok(s >= TODAY * DAY_MS);
    assert.ok(e <= isoToWall("2026-09-11T09:00:00")!);
    assert.equal(item.related_calendar_event_id, 11);
    assert.equal(item.related_subject, "Frans");
    assert.equal(item.source, "user");
    assert.equal(item.item_type, "study_block");
  }
  const [a, b] = testSuggestion!.items
    .map((i) => [isoToWall(i.start)!, isoToWall(i.end)!] as const)
    .sort((x, y) => x[0] - y[0]);
  assert.ok(a[1] <= b[0], "suggested blocks do not overlap each other");
});

test("test suggestion sees tests mentioned only in homework text", () => {
  const homeworkTest = lesson("2026-09-12T09:00:00", "2026-09-12T10:00:00", {
    id: 12,
    info_type: 1,
    inhoud: "Toets Frans hoofdstuk 3",
    vakken: [{ naam: "Frans" }],
  });
  const suggestions = buildPlanSuggestions({
    lessons: [homeworkTest],
    existingItems: [],
    settings: settings(),
    nowMs: NOW,
    nowIso: NOW_ISO,
    cutoffTime: "21:00",
  });
  const testSuggestion = suggestions.find((s) => s.kind === "test");
  assert.ok(testSuggestion);
  assert.equal(
    testSuggestion!.text,
    "Toets Frans over 4 dagen — 2 blokken van 30 min inplannen",
  );
  assert.equal(
    suggestions.some((s) => s.kind === "homework"),
    false,
    "a test detected in homework text must not also become a homework suggestion",
  );
});

test("test suggestion skips tests already covered by 2 study blocks", () => {
  const testLesson = lesson("2026-09-11T09:00:00", "2026-09-11T10:00:00", {
    id: 11,
    info_type: 2,
  });
  const existing = [
    existingItem({
      id: "s1",
      related_calendar_event_id: 11,
      start: "2026-09-09T13:00:00",
      end: "2026-09-09T13:30:00",
    }),
    existingItem({
      id: "s2",
      related_calendar_event_id: 11,
      start: "2026-09-10T13:00:00",
      end: "2026-09-10T13:30:00",
    }),
  ];
  const suggestions = buildPlanSuggestions({
    lessons: [testLesson],
    existingItems: existing,
    settings: settings(),
    nowMs: NOW,
    nowIso: NOW_ISO,
    cutoffTime: "21:00",
  });
  assert.equal(
    suggestions.some((s) => s.kind === "test"),
    false,
  );
});

test("homework assigned due tomorrow → estimated duration suggestion", () => {
  const suggestions = buildPlanSuggestions({
    lessons: [],
    assignments: [assignment()],
    existingItems: [],
    settings: settings(),
    nowMs: NOW,
    nowIso: NOW_ISO,
    cutoffTime: "21:00",
  });
  const hw = suggestions.find((s) => s.kind === "homework");
  assert.ok(hw);
  assert.equal(hw!.text, "Huiswerk Wiskunde (≈30 min) vóór morgen");
  assert.equal(hw!.items.length, 1);
  const block = hw!.items[0];
  const s = isoToWall(block.start)!;
  const e = isoToWall(block.end)!;
  assert.equal(e - s, 30 * 60_000);
  assert.ok(e <= isoToWall("2026-09-09T08:00:00")!);
  assert.equal(block.related_assignment_id, 42);
  assert.equal(block.related_subject, "Wiskunde");
  assert.equal(block.title, "Huiswerk Wiskunde");

  // A known duration overrides the 30-minute default.
  const longer = buildPlanSuggestions({
    lessons: [],
    assignments: [assignment()],
    existingItems: [],
    durationMap: new Map([[42, { minutes: 45, source: "user_entered" }]]),
    settings: settings(),
    nowMs: NOW,
    nowIso: NOW_ISO,
    cutoffTime: "21:00",
  });
  const hwLong = longer.find((s) => s.kind === "homework");
  assert.ok(hwLong);
  assert.equal(hwLong!.text, "Huiswerk Wiskunde (≈45 min) vóór morgen");
  assert.equal(
    isoToWall(hwLong!.items[0].end)! - isoToWall(hwLong!.items[0].start)!,
    45 * 60_000,
  );
});

test("homework lesson today → suggestion due before tomorrow", () => {
  const hwLesson = lesson("2026-09-08T14:00:00", "2026-09-08T15:00:00", {
    id: 21,
    info_type: 1,
    inhoud: "Maak opdracht 4",
    vakken: [{ naam: "Wiskunde" }],
  });
  const suggestions = buildPlanSuggestions({
    lessons: [hwLesson],
    existingItems: [],
    settings: settings(),
    nowMs: NOW,
    nowIso: NOW_ISO,
    cutoffTime: "21:00",
  });
  const hw = suggestions.find((s) => s.kind === "homework");
  assert.ok(hw);
  assert.equal(hw!.text, "Huiswerk Wiskunde (≈30 min) vóór morgen");
  assert.equal(hw!.items[0].related_calendar_event_id, 21);
  assert.ok(isoToWall(hw!.items[0].end)! <= isoToWall("2026-09-09T00:00:00")!);
});

test("long free gap suggests a game or break block", () => {
  const suggestions = buildPlanSuggestions({
    lessons: [],
    existingItems: [],
    settings: settings(),
    nowMs: NOW,
    nowIso: NOW_ISO,
    cutoffTime: "21:00",
  });
  const free = suggestions.find((s) => s.kind === "free");
  assert.ok(free);
  assert.equal(free!.text, "Vrij moment: game of pauze?");
  assert.equal(free!.items.length, 1);
  const block = free!.items[0];
  assert.equal(block.item_type, "custom");
  assert.equal(block.estimated_minutes, 45);
  assert.equal(block.source, "user");
  assert.ok(isoToWall(block.start)! >= D(2026, 9, 8, 7, 0));
  assert.ok(isoToWall(block.end)! <= D(2026, 9, 8, 21, 0));
});

test("no free suggestion when the day has no long free gap", () => {
  const packed = [
    lesson("2026-09-08T07:00:00", "2026-09-08T21:00:00", { id: 31 }),
    lesson("2026-09-09T07:00:00", "2026-09-09T21:00:00", { id: 32 }),
    lesson("2026-09-10T07:00:00", "2026-09-10T21:00:00", { id: 33 }),
  ];
  const suggestions = buildPlanSuggestions({
    lessons: packed,
    existingItems: [],
    settings: settings(),
    nowMs: NOW,
    nowIso: NOW_ISO,
    cutoffTime: "21:00",
  });
  assert.equal(
    suggestions.some((s) => s.kind === "free"),
    false,
  );
});

test("dismiss state is remembered per calendar day only", () => {
  assert.equal(
    SUGGESTION_DISMISS_STORAGE_KEY,
    "friday-plan-suggestions-dismissed",
  );
  const raw = serializeSuggestionDismissState("2026-12-15", ["a", "b", "a"]);
  assert.equal(raw, JSON.stringify({ day: "2026-12-15", ids: ["a", "b"] }));
  assert.deepEqual(parseSuggestionDismissState(raw, "2026-12-15"), ["a", "b"]);
  assert.deepEqual(parseSuggestionDismissState(raw, "2026-12-16"), []);
  assert.deepEqual(parseSuggestionDismissState("not json", "2026-12-15"), []);
  assert.deepEqual(parseSuggestionDismissState(null, "2026-12-15"), []);

  const suggestions = buildPlanSuggestions({
    lessons: [],
    existingItems: [],
    settings: settings(),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  const filtered = filterSuggestions(suggestions, [suggestions[0].id]);
  assert.equal(filtered.length, suggestions.length - 1);
  assert.equal(filterSuggestions(suggestions, []).length, suggestions.length);
});
