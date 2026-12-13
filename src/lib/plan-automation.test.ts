/**
 * Tests for plan-automation.ts (Phase 4 logic layer).
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/plan-automation.test.ts
 */
import test from "node:test";
import assert from "node:assert";

import {
  applyAutomation,
  applyAutoBlocks,
  buildAutoBlocks,
  findNextFreeSlot,
  normalizeAutomationLevel,
  parsePlanDeepLink,
  planAddLinkToItem,
  proposeFromPlanner,
  resolvePlanAutomationSettings,
  PLAN_LINK_CAPS,
  type PlanAutomationSettings,
} from "./plan-automation.ts";
import {
  dt,
  fmtISO,
  isoToWall,
  DEFAULT_PLAN_SETTINGS,
  type PlanItem,
  type PlanLesson,
  type ScheduleSettings,
} from "./web-planner.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";

const DAY_MS = 86_400_000;
const D = (y: number, mo: number, d: number, h = 0, mi = 0): number =>
  dt(y, mo, d, h, mi);
// Tue 2026-09-08 06:00 — before wake-up, like web-planner.test.ts.
const NOW = D(2026, 9, 8, 6, 0);
const TODAY = Math.floor(NOW / DAY_MS);
const NOW_ISO = fmtISO(NOW);

function lesson(
  start: string,
  einde: string,
  extra: Partial<PlanLesson> = {},
): PlanLesson {
  return {
    id: 5,
    start,
    einde,
    status: 2,
    event_type: 16,
    info_type: 2,
    afgerond: false,
    omschrijving: "Proefwerk",
    inhoud: null,
    aantekening: null,
    opmerking: null,
    vakken: [{ naam: "Wiskunde" }],
    ...extra,
  };
}

// Test on Thu 2026-09-10 09:00 (2 days after "now").
const TEST_LESSON = lesson("2026-09-10T09:00:00", "2026-09-10T10:00:00");

function schedule(over: Partial<ScheduleSettings> = {}): ScheduleSettings {
  return { ...DEFAULT_PLAN_SETTINGS, ...over };
}

function automation(
  over: Partial<Omit<PlanAutomationSettings, "schedule">> = {},
  sched: ScheduleSettings = schedule(),
): PlanAutomationSettings {
  return { schedule: sched, ...over };
}

function item(over: Partial<AiScheduleItem> = {}): AiScheduleItem {
  return {
    id: "x",
    title: "Item",
    description: null,
    item_type: "assignment_work",
    start: "2026-09-08T07:00:00",
    end: "2026-09-08T08:00:00",
    status: "planned",
    urgency: 3,
    related_assignment_id: null,
    related_calendar_event_id: null,
    related_subject: null,
    estimated_minutes: 60,
    duration_source: null,
    source: "user",
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    completed_at: null,
    ...over,
  };
}

function planItem(over: Partial<PlanItem> = {}): PlanItem {
  return {
    ...item(over as Partial<AiScheduleItem>),
    source: (over.source as string) ?? "ai_chat",
  };
}

function dayOf(iso: string): number {
  return Math.floor((isoToWall(iso) as number) / DAY_MS);
}

// ─── Levels ────────────────────────────────────────────────────────────────

test("levels normalize unknown values to handmatig", () => {
  assert.strictEqual(normalizeAutomationLevel("voorstel"), "voorstel");
  assert.strictEqual(normalizeAutomationLevel("automatisch"), "automatisch");
  assert.strictEqual(normalizeAutomationLevel("handmatig"), "handmatig");
  assert.strictEqual(normalizeAutomationLevel("auto"), "handmatig");
  assert.strictEqual(normalizeAutomationLevel(undefined), "handmatig");
  assert.strictEqual(normalizeAutomationLevel(42), "handmatig");
});

test("handmatig produces nothing and leaves items untouched", () => {
  const existing = [item({ id: "keep-1" })];
  const result = applyAutomation({
    level: "handmatig",
    lessons: [TEST_LESSON],
    existingItems: existing,
    settings: automation(),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.deepStrictEqual(result.proposals, []);
  assert.deepStrictEqual(result.autoItems, []);
  assert.deepStrictEqual(result.items, existing);
  assert.deepStrictEqual(
    proposeFromPlanner([planItem()], { level: "handmatig" }),
    [],
  );
});

test("voorstel only proposes: items unchanged, no auto items", () => {
  const existing = [item({ id: "keep-1" })];
  const result = applyAutomation({
    level: "voorstel",
    lessons: [TEST_LESSON],
    existingItems: existing,
    settings: automation(),
    nowMs: NOW,
    nowIso: NOW_ISO,
    todayDay: TODAY,
  });
  assert.deepStrictEqual(result.items, existing);
  assert.deepStrictEqual(result.autoItems, []);
  assert.ok(
    result.proposals.some(
      (p) => p.item_type === "study_block" && p.related_calendar_event_id === 5,
    ),
    "planner study proposals present",
  );
  assert.ok(
    result.proposals.every(
      (p) => p.item_type !== "sleep" && p.item_type !== "free_time",
    ),
    "filler filtered out",
  );
  assert.ok(
    result.proposals.every((p) => p.source === "ai_chat"),
    "planner proposals keep ai_chat source (ai-chat untouched)",
  );
});

test("automatisch adds auto blocks and preserves existing items", () => {
  const existing = [item({ id: "keep-1" })];
  const result = applyAutomation({
    level: "automatisch",
    lessons: [TEST_LESSON],
    existingItems: existing,
    settings: automation(),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.deepStrictEqual(result.proposals, []);
  assert.ok(result.autoItems.length > 0);
  assert.ok(result.autoItems.every((i) => i.source === "auto"));
  assert.strictEqual(result.items[0], existing[0]);
  assert.deepStrictEqual(
    result.items.map((i) => i.id),
    [...existing.map((i) => i.id), ...result.autoItems.map((i) => i.id)],
  );
});

// ─── proposeFromPlanner ────────────────────────────────────────────────────

test("proposeFromPlanner(array) filters filler and collisions", () => {
  const work = planItem({
    id: "work-1",
    start: "2026-09-08T16:00:00",
    end: "2026-09-08T17:00:00",
  });
  const clash = planItem({
    id: "work-2",
    start: "2026-09-08T07:30:00",
    end: "2026-09-08T08:30:00",
  });
  const sleep = planItem({
    id: "sleep-x",
    item_type: "sleep",
    start: "2026-09-08T23:00:00",
    end: "2026-09-09T07:00:00",
  });
  const existing = [
    planItem({
      id: "mine",
      source: "user",
      start: "2026-09-08T07:00:00",
      end: "2026-09-08T08:00:00",
    }),
  ];
  const out = proposeFromPlanner([work, clash, sleep, work], {
    existingItems: existing,
    level: "voorstel",
  });
  assert.deepStrictEqual(
    out.map((i) => i.id),
    ["work-1"],
  );
});

// ─── Auto blocks: rules, cutoff, daily cap ─────────────────────────────────

test("auto blocks: 2x45min in the 7 days before the test, deterministic ids", () => {
  const blocks = buildAutoBlocks({
    lessons: [TEST_LESSON],
    existingItems: [],
    settings: automation(),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.strictEqual(blocks.length, 2);
  assert.deepStrictEqual(
    blocks.map((b) => b.id),
    ["auto-study-5-0", "auto-study-5-1"],
  );
  for (const b of blocks) {
    assert.strictEqual(b.source, "auto");
    assert.strictEqual(b.item_type, "study_block");
    assert.strictEqual(b.estimated_minutes, 45);
    assert.strictEqual(b.related_calendar_event_id, 5);
    assert.strictEqual(b.related_subject, "Wiskunde");
    const s = isoToWall(b.start) as number;
    const e = isoToWall(b.end) as number;
    assert.strictEqual(e - s, 45 * 60_000);
    // In the prior week, at/after today, strictly before the test day ends.
    assert.ok(dayOf(b.start) >= TODAY);
    assert.ok(dayOf(b.start) < dayOf("2026-09-10T09:00:00"));
    assert.ok(e <= D(2026, 9, dayOf(b.start) - TODAY + 8, 21, 0));
  }
  assert.notStrictEqual(dayOf(blocks[0].start), dayOf(blocks[1].start));
});

test("auto blocks respect the cutoff: ending exactly at cutoff fits, after does not", () => {
  const bigCaps = schedule({
    maxStudyMinutesPerDay: 100_000,
    maxStudyMinutesFreeDay: 100_000,
  });
  const blocker = (id: string, day: string, endMin: string): AiScheduleItem =>
    item({
      id,
      start: `2026-09-${day}T07:00:00`,
      end: `2026-09-${day}T${endMin}:00`,
    });

  const fits = buildAutoBlocks({
    lessons: [TEST_LESSON],
    existingItems: [blocker("b8", "08", "20:15"), blocker("b9", "09", "20:15")],
    settings: automation({}, bigCaps),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.strictEqual(fits.length, 2);
  for (const b of fits) assert.ok(b.end.endsWith("T21:00:00"), b.end);

  const tooLate = buildAutoBlocks({
    lessons: [TEST_LESSON],
    existingItems: [blocker("b8", "08", "20:16"), blocker("b9", "09", "20:16")],
    settings: automation({}, bigCaps),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.deepStrictEqual(tooLate, []);
});

test("custom cutoffTime moves the boundary", () => {
  const blocks = buildAutoBlocks({
    lessons: [TEST_LESSON],
    existingItems: [],
    settings: automation({ cutoffTime: "07:30", blocksPerTest: 1 }),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  // 07:00 wake + 45 min ends 07:45 > 07:30 cutoff, and no other gap can
  // end by 07:30, so nothing fits.
  assert.deepStrictEqual(blocks, []);
});

test("auto blocks respect the daily study cap from planner settings", () => {
  const capped = schedule({
    maxStudyMinutesPerDay: 45,
    maxStudyMinutesFreeDay: 45,
  });
  // 30 min already planned on Sep 8: +45 would exceed the 45-min cap there.
  const existing = [
    item({
      id: "half",
      source: "ai_chat",
      start: "2026-09-08T07:00:00",
      end: "2026-09-08T07:30:00",
      estimated_minutes: 30,
    }),
  ];
  const blocks = buildAutoBlocks({
    lessons: [TEST_LESSON],
    existingItems: existing,
    settings: automation({}, capped),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.ok(blocks.length >= 1, "same-day cap leaves other days available");
  assert.ok(
    blocks.every((b) => dayOf(b.start) !== TODAY),
    "no auto block on the capped day",
  );
});

test("invalid automation settings fall back to safe defaults", () => {
  const r = resolvePlanAutomationSettings({
    schedule: schedule(),
    cutoffTime: "25:99",
    blocksPerTest: Number.NaN,
    blockMinutes: 1,
    lookaheadDays: 999,
  });
  assert.strictEqual(r.cutoffTime, "21:00");
  assert.strictEqual(r.blocksPerTest, 2);
  assert.strictEqual(r.blockMinutes, 5); // clamped to minimum
  assert.strictEqual(r.lookaheadDays, 31); // clamped to maximum
  const none = buildAutoBlocks({
    lessons: [TEST_LESSON],
    existingItems: [],
    settings: automation({ blocksPerTest: 0 }),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.deepStrictEqual(none, []);
});

test("test today or far future gets no auto blocks", () => {
  const todayTest = lesson("2026-09-08T13:00:00", "2026-09-08T14:00:00", {
    id: 9,
  });
  const farTest = lesson("2026-10-20T09:00:00", "2026-10-20T10:00:00", {
    id: 10,
  });
  const blocks = buildAutoBlocks({
    lessons: [todayTest, farTest],
    existingItems: [],
    settings: automation(),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.deepStrictEqual(blocks, []);
});

// ─── Auto never overwrites user / ai_chat ──────────────────────────────────

test("applyAutoBlocks keeps existing objects and skips collisions", () => {
  const userItem = item({ id: "u1", source: "user" });
  const aiItem = item({
    id: "a1",
    source: "ai_chat",
    start: "2026-09-08T10:00:00",
    end: "2026-09-08T11:00:00",
  });
  const clash = item({
    id: "auto-x",
    source: "auto",
    start: "2026-09-08T07:30:00",
    end: "2026-09-08T08:15:00",
  });
  const dupId = item({
    id: "a1",
    source: "auto",
    start: "2026-09-08T12:00:00",
    end: "2026-09-08T12:45:00",
  });
  const fresh = item({
    id: "auto-y",
    source: "auto",
    start: "2026-09-08T12:00:00",
    end: "2026-09-08T12:45:00",
  });
  const { items, added, skipped } = applyAutoBlocks(
    [userItem, aiItem],
    [clash, dupId, fresh],
  );
  assert.deepStrictEqual(
    added.map((i) => i.id),
    ["auto-y"],
  );
  assert.deepStrictEqual(
    skipped.map((i) => i.id),
    ["auto-x", "a1"],
  );
  assert.strictEqual(items[0], userItem);
  assert.strictEqual(items[1], aiItem);
  assert.strictEqual(items[1].source, "ai_chat");
});

test("existing user study block counts toward the rule instead of being overwritten", () => {
  const userStudy = item({
    id: "mine-study",
    source: "user",
    item_type: "study_block",
    related_calendar_event_id: 5,
    start: "2026-09-08T07:00:00",
    end: "2026-09-08T07:45:00",
    estimated_minutes: 45,
  });
  const result = applyAutomation({
    level: "automatisch",
    lessons: [TEST_LESSON],
    existingItems: [userStudy],
    settings: automation(),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.strictEqual(
    result.autoItems.length,
    1,
    "only the missing block is added",
  );
  assert.strictEqual(result.items[0], userStudy);
  assert.ok(
    result.autoItems.every(
      (i) => dayOf(i.start) !== TODAY || i.start >= "2026-09-08T08:00:00",
    ),
  );
});

test("idempotent re-run: second build/apply adds nothing", () => {
  const first = buildAutoBlocks({
    lessons: [TEST_LESSON],
    existingItems: [],
    settings: automation(),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  const merged = applyAutoBlocks([], first);
  assert.strictEqual(merged.added.length, first.length);

  const secondBuild = buildAutoBlocks({
    lessons: [TEST_LESSON],
    existingItems: merged.items,
    settings: automation(),
    nowMs: NOW,
    nowIso: NOW_ISO,
  });
  assert.deepStrictEqual(secondBuild, []);

  const reapplied = applyAutoBlocks(merged.items, first);
  assert.deepStrictEqual(reapplied.added, []);
  assert.deepStrictEqual(
    reapplied.items.map((i) => i.id),
    merged.items.map((i) => i.id),
  );
});

// ─── findNextFreeSlot ──────────────────────────────────────────────────────

test("findNextFreeSlot finds the first gap and skips busy items", () => {
  const busy = [
    {
      start: "2026-09-08T07:00:00",
      end: "2026-09-08T09:00:00",
      status: "planned",
      item_type: "assignment_work",
    },
    {
      start: "2026-09-08T09:30:00",
      end: "2026-09-08T10:00:00",
      status: "planned",
      item_type: "assignment_work",
    },
  ];
  const slot = findNextFreeSlot(busy, D(2026, 9, 8, 7, 0), 60);
  assert.ok(slot);
  assert.strictEqual(fmtISO(slot.start), "2026-09-08T10:00:00");
  assert.strictEqual(fmtISO(slot.end), "2026-09-08T11:00:00");

  const byString = findNextFreeSlot([], "2026-09-08T16:00:00", 30);
  assert.deepStrictEqual(byString, {
    start: D(2026, 9, 8, 16, 0),
    end: D(2026, 9, 8, 16, 30),
  });
});

test("findNextFreeSlot ignores filler/history and rejects invalid input", () => {
  const ignored = [
    {
      start: "2026-09-08T16:00:00",
      end: "2026-09-08T17:00:00",
      status: "planned",
      item_type: "sleep",
    },
    {
      start: "2026-09-08T16:00:00",
      end: "2026-09-08T17:00:00",
      status: "completed",
      item_type: "assignment_work",
    },
  ];
  const slot = findNextFreeSlot(ignored, D(2026, 9, 8, 16, 0), 45);
  assert.strictEqual(slot?.start, D(2026, 9, 8, 16, 0));

  assert.strictEqual(findNextFreeSlot([], D(2026, 9, 8), 0), null);
  assert.strictEqual(findNextFreeSlot([], D(2026, 9, 8), -30), null);
  assert.strictEqual(findNextFreeSlot([], "not-a-date", 30), null);
  assert.strictEqual(
    findNextFreeSlot([], D(2026, 9, 8, 16, 0), 30, {
      latest: D(2026, 9, 8, 16, 15),
    }),
    null,
  );
});

test("findNextFreeSlot honours cutoff and day-start windows", () => {
  const busyLate = [
    {
      start: "2026-09-08T07:00:00",
      end: "2026-09-08T20:30:00",
      status: "planned",
      item_type: "assignment_work",
    },
  ];
  const withoutCutoff = findNextFreeSlot(busyLate, D(2026, 9, 8, 19, 0), 45);
  assert.strictEqual(withoutCutoff?.start, D(2026, 9, 8, 20, 30));

  const withCutoff = findNextFreeSlot(busyLate, D(2026, 9, 8, 19, 0), 45, {
    cutoffTime: "21:00",
    dayStartTime: "07:00",
  });
  assert.ok(withCutoff);
  // 20:30+45 = 21:15 > cutoff, so next morning at day start.
  assert.strictEqual(fmtISO(withCutoff.start), "2026-09-09T07:00:00");
  assert.strictEqual(fmtISO(withCutoff.end), "2026-09-09T07:45:00");
});

// ─── Deep links ────────────────────────────────────────────────────────────

test("deep link: valid plan/add with defaults and explicit end", () => {
  const link = parsePlanDeepLink(
    "friday://plan/add?title=Wiskunde%20leren&start=2026-09-08T16:00&minutes=30&subject=Wiskunde",
  );
  assert.deepStrictEqual(link, {
    kind: "plan_add",
    title: "Wiskunde leren",
    description: null,
    subject: "Wiskunde",
    startIso: "2026-09-08T16:00:00",
    endIso: "2026-09-08T16:30:00",
    minutes: 30,
  });

  const def = parsePlanDeepLink(
    "friday://plan/add?titel=Lezen&start=2026-09-08",
  );
  assert.strictEqual(def?.kind, "plan_add");
  if (def?.kind === "plan_add") {
    assert.strictEqual(def.minutes, 45);
    assert.strictEqual(def.startIso, "2026-09-08T00:00:00");
    assert.strictEqual(def.endIso, "2026-09-08T00:45:00");
  }

  const explicit = parsePlanDeepLink(
    "friday://plan/add?title=Sporten&start=2026-09-08T16:00&end=2026-09-08T17:00",
  );
  assert.strictEqual(
    explicit?.kind === "plan_add" ? explicit.minutes : null,
    60,
  );
});

test("deep link: valid todo/add variants", () => {
  assert.deepStrictEqual(
    parsePlanDeepLink("friday://todo/add?title=Boodschappen"),
    {
      kind: "todo_add",
      title: "Boodschappen",
      description: null,
      subject: null,
      startIso: null,
      endIso: null,
      minutes: null,
    },
  );
  const todo = parsePlanDeepLink(
    "friday://todo/add?title=Verslag&start=2026-09-09T15:00&minutes=60",
  );
  assert.strictEqual(todo?.kind, "todo_add");
  if (todo?.kind === "todo_add") {
    assert.strictEqual(todo.endIso, "2026-09-09T16:00:00");
    assert.strictEqual(todo.minutes, 60);
  }
});

test("deep link: invalid dates, minutes, and titles are rejected", () => {
  const bad = [
    "friday://plan/add?title=X&start=2026-02-30T10:00", // no such day
    "friday://plan/add?title=X&start=2026-13-01T10:00", // month 13
    "friday://plan/add?title=X&start=2026-09-08T24:00", // hour 24
    "friday://plan/add?title=X&start=garbage",
    "friday://plan/add?title=X", // plan needs start
    "friday://plan/add?title=X&start=2026-09-08T10:00&minutes=0",
    "friday://plan/add?title=X&start=2026-09-08T10:00&minutes=-5",
    "friday://plan/add?title=X&start=2026-09-08T10:00&minutes=abc",
    "friday://plan/add?title=X&start=2026-09-08T10:00&minutes=601",
    "friday://plan/add?title=X&start=2026-09-08T10:00&end=2026-09-08T09:00",
    "friday://plan/add?title=X&start=2026-09-08T10:00&minutes=30&end=2026-09-08T11:00", // inconsistent
    "friday://plan/add?start=2026-09-08T10:00", // no title
    "friday://plan/add?title=%20%20&start=2026-09-08T10:00", // blank title
    "friday://todo/add?title=X&end=2026-09-08T10:00", // todo end without start
    `friday://plan/add?title=${"a".repeat(PLAN_LINK_CAPS.title + 1)}&start=2026-09-08T10:00`,
  ];
  for (const url of bad) {
    assert.strictEqual(parsePlanDeepLink(url), null, url.slice(0, 80));
  }
  // Exactly at the title cap is fine.
  const atCap = parsePlanDeepLink(
    `friday://plan/add?title=${"a".repeat(PLAN_LINK_CAPS.title)}&start=2026-09-08T10:00`,
  );
  assert.strictEqual(atCap?.kind, "plan_add");
});

test("deep link: non-add schemes/hosts/verbs and smuggling are rejected", () => {
  const bad = [
    "friday://plan/delete?title=X&start=2026-09-08T10:00",
    "friday://todo/delete?id=1",
    "friday://plan/clear",
    "friday://evil/add?title=X&start=2026-09-08T10:00",
    "https://fridayapp.nl/plan/add?title=X&start=2026-09-08T10:00",
    "m6loapp://callback?code=abc",
    "friday://user@plan/add?title=X&start=2026-09-08T10:00",
    "friday://plan:8443/add?title=X&start=2026-09-08T10:00",
    "not a url",
    "",
    `friday://plan/add?title=X&start=2026-09-08T10:00&description=${"d".repeat(3000)}`,
  ];
  for (const url of bad) {
    assert.strictEqual(parsePlanDeepLink(url), null, url.slice(0, 80));
  }
});

test("deep link: text is sanitised and optional fields truncated to caps", () => {
  const link = parsePlanDeepLink(
    `friday://plan/add?title=${encodeURIComponent("  Leren\n\tvoor  toets ")}` +
      `&start=2026-09-08T10:00&description=${"d".repeat(600)}&subject=${"s".repeat(80)}`,
  );
  assert.strictEqual(link?.kind, "plan_add");
  if (link?.kind === "plan_add") {
    assert.strictEqual(link.title, "Leren voor toets");
    assert.strictEqual(link.description?.length, PLAN_LINK_CAPS.description);
    assert.strictEqual(link.subject?.length, PLAN_LINK_CAPS.subject);
  }
});

test("planAddLinkToItem is deterministic and user-sourced", () => {
  const link = parsePlanDeepLink(
    "friday://plan/add?title=Wiskunde%20leren&start=2026-09-08T16:00&minutes=30",
  );
  assert.ok(link?.kind === "plan_add");
  const a = planAddLinkToItem(link, NOW_ISO);
  const b = planAddLinkToItem(link, NOW_ISO);
  assert.strictEqual(a.id, b.id);
  assert.strictEqual(a.source, "user");
  assert.strictEqual(a.item_type, "custom");
  assert.strictEqual(a.start, "2026-09-08T16:00:00");
  assert.strictEqual(a.end, "2026-09-08T16:30:00");
  assert.strictEqual(a.estimated_minutes, 30);
});
