/**
 * Unit tests for the browser AI tool port (src/lib/web-ai-tools.ts).
 * Grade-math expectations mirror src-tauri/src/ai/grade_calc.rs unit tests.
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/web-ai-tools.test.ts
 * or: pnpm test
 */
import test from "node:test";
import assert from "node:assert";
import "fake-indexeddb/auto";

// Phase 7 tests run the web facade in Node: stub browser globals so
// isWeb() takes the IndexedDB path and loadSettings() falls back to defaults.
const g = globalThis as Record<string, unknown>;
g["window"] ??= {};
g["localStorage"] ??= {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

import {
  MAX_PLAN_WRITES_PER_TURN,
  PLAN_WRITE_TOOLS,
  WEB_TOOL_DEFS,
  averageForGrade,
  confirmWebPendingAction,
  executeWebTool,
  minGradeForPass,
  newOverallAverage,
  parseDutchGrade,
  paginateItems,
  predictedAverage,
  predictedEnd,
  redactDocent,
  redactTeacherNameStr,
  requiredGrade,
  resolveCalendarRange,
  slimCalendarEvent,
  stagePlanAddBatch,
  weightedSum,
  __clearCalendarUndoForTests,
  __clearPendingForTests,
  __pendingForTests,
} from "./web-ai-tools.ts";
import {
  __clearUndoForTests,
  __undoLogForTests,
  deleteAiScheduleItem,
} from "./ai-schedule.ts";
import {
  loadScheduleItems,
  reconcileHomeworkItems,
  saveScheduleItems,
} from "./web-ai-schedule-store.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";
import {
  addDays,
  getContextWindow,
  startOfWeek,
  todayAmsterdam,
} from "./ai-time.ts";
import type { TierA } from "./web-tier-b.ts";
import type { SessionTokens } from "./backend.ts";

const TOKENS = {
  accessToken: "t",
  refreshToken: "r",
  expiresAt: "",
  apiEndpoint: "https://x.magister.net",
  personId: 7,
} as SessionTokens;
const CTX = { be: {} as TierA, tokens: TOKENS, personId: 7 };

// ─── Redaction ─────────────────────────────────────────────────────────────

test("redactDocent prefers code, falls back to last name", () => {
  assert.deepStrictEqual(
    redactDocent({ Id: 1, Docentcode: "JNS", Naam: "Jan Jansen" }),
    {
      id: 1,
      code: "JNS",
      naam: "JNS",
    },
  );
  assert.deepStrictEqual(redactDocent({ Id: 2, Naam: "Piet Pietersen" }), {
    id: 2,
    naam: "Pietersen",
  });
  assert.deepStrictEqual(redactDocent(null), { id: null, naam: "" });
});

test("redactTeacherNameStr extracts parenthesised code", () => {
  assert.strictEqual(redactTeacherNameStr("Jansen (JNS)"), "JNS");
  assert.strictEqual(redactTeacherNameStr("Piet Pietersen"), "Piet Pietersen");
  assert.strictEqual(redactTeacherNameStr(""), "");
});

// ─── Grade math (vectors from grade_calc.rs tests) ─────────────────────────

test("weightedSum accumulates", () => {
  assert.deepStrictEqual(weightedSum([{ value: 6, weight: 1 }]), [6, 1]);
});

test("requiredGrade matches frontend examples", () => {
  // (6.5 * 5 - 24) / 1 = 8.5
  assert.strictEqual(requiredGrade(24, 4, 6.5, 1, [], 1), "8.5");
  assert.strictEqual(requiredGrade(2, 1, 9, 1, [], 1), "Onmogelijk (>10)");
  assert.strictEqual(requiredGrade(9.5 * 3 * 4, 12, 5.5, 1, [], 1), "1.0");
  assert.strictEqual(requiredGrade(0, 0, 6, 1, [], 1), "?");
});

test("predictedAverage adds simulation", () => {
  assert.strictEqual(
    predictedAverage(21, 3, [{ value: 5, weight: 1 }], true, 1),
    "6.5",
  );
  assert.strictEqual(
    predictedAverage(21, 3, [{ value: 5, weight: 1 }], false, 1),
    "7.0",
  );
});

test("minGradeForPass variants", () => {
  // 5.5 * 3 - 12 = 4.5
  assert.deepStrictEqual(minGradeForPass(12, 2, 5.5), {
    kind: "needed",
    value: "4.5",
  });
  assert.deepStrictEqual(minGradeForPass(27, 3, 5.5), {
    kind: "already_passing",
  });
  assert.deepStrictEqual(minGradeForPass(2, 2, 5.5), { kind: "impossible" });
  assert.deepStrictEqual(minGradeForPass(0, 0, 5.5), { kind: "impossible" });
});

test("averageForGrade is weighted", () => {
  assert.strictEqual(averageForGrade(7, 1, 5, 1, 1), "6.0");
});

test("newOverallAverage replaces subject", () => {
  // (9 + 8 + 6) / 3 = 7.67
  assert.strictEqual(
    newOverallAverage(
      [
        ["Wiskunde", 7],
        ["Nederlands", 8],
        ["Engels", 6],
      ],
      "Wiskunde",
      9,
      2,
    ),
    "7.67",
  );
});

test("predictedEnd projects", () => {
  assert.strictEqual(predictedEnd(12, 2, 2, 8), (12 + 16) / 4);
});

test("parseDutchGrade handles comma", () => {
  assert.strictEqual(parseDutchGrade("7,5"), 7.5);
  assert.strictEqual(parseDutchGrade("7.5"), 7.5);
  assert.strictEqual(parseDutchGrade("abc"), null);
});

// ─── Tool defs ─────────────────────────────────────────────────────────────

test("web tool set includes schedule tools (Phase 7 parity), keeps writes", () => {
  const names = WEB_TOOL_DEFS.map((t) => t.name);
  for (const needed of [
    "get_ai_schedule",
    "create_ai_schedule_item",
    "update_ai_schedule_item",
    "complete_ai_schedule_item",
    "dismiss_ai_schedule_item",
    "delete_ai_schedule_item",
    "move_ai_schedule_item",
    "get_plan_settings",
    "get_free_slots",
    "undo_last_ai_plan_change",
    "set_homework_duration",
    "run_update_ai_schedule",
  ]) {
    assert.ok(names.includes(needed), `missing schedule tool: ${needed}`);
  }
  for (const needed of [
    "get_calendar_events",
    "get_calendar_event_detail",
    "get_grades",
    "get_full_grade_overview",
    "get_schoolyears",
    "get_assignments",
    "get_assignment_detail",
    "get_messages",
    "get_message_content",
    "send_message",
    "mark_messages_read",
    "get_absences",
    "get_studiewijzers",
    "get_activities",
    "get_bronnen",
    "get_leermiddelen",
    "get_profile_info",
    "get_today_summary",
    "read_notes",
    "append_note",
    "edit_note",
    "replace_notes",
    "read_attachment_text",
    "calculate_grade_scenario",
    "create_calendar_event",
    "update_calendar_event",
    "delete_calendar_event",
    "delete_calendar_events",
    "undo_last_calendar_change",
    "download_file",
  ]) {
    assert.ok(names.includes(needed), `missing tool: ${needed}`);
  }
  assert.strictEqual(names.length, 54);
});

// ─── Executors (fake Tier-A) ───────────────────────────────────────────────

function fakeBe(routes: Record<string, unknown>): TierA {
  const entries = Object.entries(routes).sort(
    ([a], [b]) => b.length - a.length,
  );
  return {
    async magister<T>(_: SessionTokens, _m: string, path: string): Promise<T> {
      for (const [key, value] of entries) {
        if (path.includes(key)) return value as T;
      }
      throw new Error(`unexpected path: ${path}`);
    },
  };
}

test("unknown tool fails cleanly", async () => {
  const r = await executeWebTool(CTX, "nope", {});
  assert.strictEqual(r.success, false);
  assert.match(r.error ?? "", /Onbekende tool/);
});

test("get_calendar_events slims + redacts (no inhoud, huiswerk flag)", async () => {
  const be = fakeBe({
    afspraken: {
      Items: [
        {
          Id: 1,
          Start: "2026-09-21T08:30:00",
          Einde: "2026-09-21T09:20:00",
          Type: 13,
          Status: 1,
          Vakken: [{ Naam: "Wis" }],
          Docenten: [{ Id: 9, Docentcode: "JNS", Naam: "Jan Jansen" }],
          Lokalen: [{ Naam: "A1" }],
          LesuurVan: 1,
          Omschrijving: "o",
          Inhoud: null,
          Afgerond: false,
        },
      ],
    },
  });
  const r = await executeWebTool(
    { be, tokens: TOKENS, personId: 7 },
    "get_calendar_events",
    { start: "2026-09-21", end: "2026-09-27" },
  );
  assert.strictEqual(r.success, true);
  const data = r.data as {
    items: Array<Record<string, unknown>>;
    meta: Record<string, unknown>;
  };
  assert.strictEqual(data.items.length, 1);
  assert.strictEqual(data.items[0]["docent"], "JNS");
  assert.strictEqual(data.items[0]["vak"], "Wis");
  assert.strictEqual(data.items[0]["date"], "2026-09-21");
  assert.strictEqual(data.items[0]["huiswerk"], false);
  assert.ok(
    !("inhoud" in (data.items[0] as object)),
    "inhoud lives behind the detail tool",
  );
  assert.ok(
    !("lesuur" in (data.items[0] as object)),
    "slim shape drops lesuur",
  );
  assert.strictEqual(data.meta["truncated"] as boolean, false);
  assert.strictEqual(data.meta["total"] as number, 1);
});

// ─── Phase 2: windowing, pagination, budget ────────────────────────────────

function makeLesson(
  id: number,
  start: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    Id: id,
    Start: start,
    Einde: `${start.slice(0, 11)}09:20:00`,
    Type: 13,
    Status: 2,
    Vakken: [{ Naam: "Wiskunde" }],
    Docenten: [{ Id: 9, Docentcode: "JNS", Naam: "Jan Jansen" }],
    Lokalen: [{ Naam: "A101" }],
    LesuurVan: 1,
    Omschrijving: "Paragraaf 3.4",
    Inhoud: null,
    Afgerond: false,
    ...over,
  };
}

function captureBe(routes: Record<string, unknown>): {
  be: TierA;
  paths: string[];
} {
  const paths: string[] = [];
  const be: TierA = {
    async magister<T>(_t: SessionTokens, _m: string, path: string): Promise<T> {
      paths.push(path);
      for (const [key, value] of Object.entries(routes)) {
        if (path.includes(key)) return value as T;
      }
      throw new Error(`unexpected path: ${path}`);
    },
  };
  return { be, paths };
}

test("omitted range defaults to the 3-week window", async () => {
  const { be, paths } = captureBe({ afspraken: { Items: [] } });
  const r = await executeWebTool(
    { be, tokens: TOKENS, personId: 7 },
    "get_calendar_events",
    {},
  );
  assert.strictEqual(r.success, true);
  const win = getContextWindow(todayAmsterdam());
  assert.ok(
    paths[0].includes(`van=${win.start}`),
    `van uses window start: ${paths[0]}`,
  );
  assert.ok(
    paths[0].includes(`tot=${win.end}`),
    `tot uses window end: ${paths[0]}`,
  );
  const meta = (r.data as { meta: Record<string, unknown> }).meta;
  assert.deepStrictEqual(meta["window_default"], win);
  assert.strictEqual(meta["clamped"], false);
});

test("spans over 62 days are clamped, not rejected", () => {
  const range = resolveCalendarRange("2026-01-01", "2026-06-01", "2026-02-01");
  assert.strictEqual(range.clamped, true);
  assert.strictEqual(range.effectiveEnd, "2026-03-04"); // Jan 1 + 62 days
  assert.strictEqual(range.start, "2026-01-01");
  const exact = resolveCalendarRange("2026-01-01", "2026-03-04", "2026-02-01");
  assert.strictEqual(exact.clamped, false);
});

test("clamped fetch only requests the effective range", async () => {
  const { be, paths } = captureBe({ afspraken: { Items: [] } });
  const r = await executeWebTool(
    { be, tokens: TOKENS, personId: 7 },
    "get_calendar_events",
    { start: "2026-01-01", end: "2026-06-01" },
  );
  assert.strictEqual(r.success, true);
  assert.ok(paths[0].includes("tot=2026-03-04"), paths[0]);
  const meta = (r.data as { meta: Record<string, unknown> }).meta;
  assert.strictEqual(meta["clamped"], true);
  assert.deepStrictEqual(meta["requested"], {
    start: "2026-01-01",
    end: "2026-06-01",
  });
  assert.deepStrictEqual(meta["effective"], {
    start: "2026-01-01",
    end: "2026-03-04",
  });
});

test("invalid or reversed ranges fail with a hint", async () => {
  const bad = await executeWebTool(
    { be: fakeBe({}), tokens: TOKENS, personId: 7 },
    "get_calendar_events",
    { start: "volgende week", end: "2026-09-27" },
  );
  assert.strictEqual(bad.success, false);
  assert.match(bad.error ?? "", /Ongeldige datum/);
  const reversed = await executeWebTool(
    { be: fakeBe({}), tokens: TOKENS, personId: 7 },
    "get_calendar_events",
    { start: "2026-09-27", end: "2026-09-21" },
  );
  assert.strictEqual(reversed.success, false);
  assert.match(reversed.error ?? "", /voor startdatum/);
});

test("pagination round-trips via next_offset", async () => {
  const be = fakeBe({
    afspraken: {
      Items: [
        makeLesson(1, "2026-09-22T08:30:00"),
        makeLesson(2, "2026-09-21T08:30:00"),
        makeLesson(3, "2026-09-23T08:30:00"),
        makeLesson(4, "2026-09-21T10:30:00"),
        makeLesson(5, "2026-09-22T10:30:00"),
      ],
    },
  });
  const ctx = { be, tokens: TOKENS, personId: 7 };
  const seen: number[] = [];
  let offset: number | null = 0;
  for (;;) {
    const r = await executeWebTool(ctx, "get_calendar_events", {
      start: "2026-09-21",
      end: "2026-09-27",
      offset,
      limit: 2,
    });
    assert.strictEqual(r.success, true);
    const data = r.data as {
      items: Array<Record<string, unknown>>;
      days: Array<{ date: string; count: number }>;
      meta: Record<string, unknown>;
    };
    for (const item of data.items) seen.push(item["id"] as number);
    // Sorted by start: Sep 21 first, even though Sep 22 was stored first.
    if (offset === 0) {
      assert.deepStrictEqual(
        data.items.map((i) => i["id"]),
        [2, 4],
      );
      assert.deepStrictEqual(data.days, [{ date: "2026-09-21", count: 2 }]);
    }
    const next = data.meta["next_offset"];
    if (next === null) {
      assert.strictEqual(data.meta["truncated"], false);
      break;
    }
    assert.strictEqual(data.meta["truncated"], true);
    offset = next as number;
  }
  assert.deepStrictEqual(seen, [2, 4, 1, 5, 3]);
});

test("slim shape cuts long text, drops nulls, flags homework", () => {
  const slim = slimCalendarEvent(
    makeLesson(7, "2026-09-21T08:30:00", {
      Omschrijving: `x`.repeat(200),
      Inhoud: "Maak opgave 1 t/m 10",
      Lokalen: [],
      Docenten: [{ Id: 3, Naam: "Piet Pietersen" }],
      Afgerond: null,
      Status: null,
    }),
  );
  assert.strictEqual((slim["omschrijving"] as string).length, 121); // 120 + …
  assert.strictEqual(slim["huiswerk"], true);
  assert.strictEqual(slim["is_test"], false);
  assert.strictEqual(slim["aantekening"], undefined);
  assert.ok(!("inhoud" in slim));
  assert.ok(!("lokaal" in slim), "empty lokalen dropped");
  assert.ok(!("afgerond" in slim), "nulls dropped");
  assert.strictEqual(
    slim["docent"],
    "Pietersen",
    "last-name fallback still redacted",
  );
  const noHw = slimCalendarEvent(
    makeLesson(8, "2026-09-21T08:30:00", { Inhoud: "  " }),
  );
  assert.strictEqual(noHw["huiswerk"], false);
  // Test week lesson (InfoType 2 = proefwerk) is flagged for planning.
  const toets = slimCalendarEvent(
    makeLesson(9, "2026-09-21T08:30:00", {
      InfoType: 2,
      Aantekening: "herstelopgave",
    }),
  );
  assert.strictEqual(toets["is_test"], true);
  assert.strictEqual(toets["aantekening"], "herstelopgave");
  // Real toetsweek sample: the only signal is the Opmerking text.
  const extraTijd = slimCalendarEvent(
    makeLesson(6169391, "2026-10-05T14:00:00", {
      Omschrijving: "schk - rmn - bv4.schk2",
      Lokatie: "B017",
      InfoType: 0,
      Opmerking: "Toets: BV4 schk extra tijd",
      Aantekening: null,
    }),
  );
  assert.strictEqual(extraTijd["is_test"], true);
  assert.strictEqual(extraTijd["opmerking"], "Toets: BV4 schk extra tijd");
  assert.strictEqual(extraTijd["test_hint"], "Toets: BV4 schk extra tijd");
});

test("paginateItems honours offset/limit bounds", () => {
  const items = [1, 2, 3, 4, 5];
  assert.deepStrictEqual(paginateItems(items, 0, 2), {
    page: [1, 2],
    truncated: true,
    nextOffset: 2,
  });
  assert.deepStrictEqual(paginateItems(items, 4, 2), {
    page: [5],
    truncated: false,
    nextOffset: null,
  });
  assert.deepStrictEqual(paginateItems(items, 9, 2).page, []);
  assert.strictEqual(
    paginateItems(items, 0, 500).page.length,
    5,
    "limit capped, not rejected",
  );
});

test("default page stays bounded no matter the range size", async () => {
  const lessons = [];
  for (let i = 0; i < 100; i++) {
    const day = `2026-09-${String(21 + (i % 21)).padStart(2, "0")}`;
    lessons.push(
      makeLesson(1000 + i, `${day}T08:30:00`, {
        Omschrijving:
          "Paragraaf 3.4 opgaven 12 t/m 28 maken en leren voor het schriftelijk van volgende week",
        Inhoud: `Huiswerktekst die nooit in de lijst mag belanden. `.repeat(25),
      }),
    );
  }
  const be = fakeBe({ afspraken: { Items: lessons } });
  const r = await executeWebTool(
    { be, tokens: TOKENS, personId: 7 },
    "get_calendar_events",
    {},
  );
  assert.strictEqual(r.success, true);
  const data = r.data as { items: unknown[]; meta: Record<string, unknown> };
  assert.strictEqual(data.items.length, 60, "default limit enforced");
  assert.strictEqual(data.meta["total"], 100);
  assert.strictEqual(data.meta["truncated"], true);
  assert.strictEqual(data.meta["next_offset"], 60);
  assert.ok(
    JSON.stringify(r.data).length < 20000,
    `bounded page, got ${JSON.stringify(r.data).length} chars`,
  );
});

test("get_calendar_event_detail returns full text for one lesson", async () => {
  const be = fakeBe({
    afspraken: {
      Items: [
        makeLesson(42, "2026-09-21T08:30:00", {
          Inhoud: "Lees bladzijde 10 t/m 15",
        }),
        makeLesson(43, "2026-09-21T10:30:00"),
      ],
    },
  });
  const ctx = { be, tokens: TOKENS, personId: 7 };
  const r = await executeWebTool(ctx, "get_calendar_event_detail", {
    id: 42,
    date: "2026-09-21",
  });
  assert.strictEqual(r.success, true);
  const data = r.data as Record<string, unknown>;
  assert.strictEqual(data["inhoud"], "Lees bladzijde 10 t/m 15");
  assert.strictEqual(data["huiswerk"], true);
  assert.deepStrictEqual(data["docent"], [{ id: 9, code: "JNS", naam: "JNS" }]);
  const missing = await executeWebTool(ctx, "get_calendar_event_detail", {
    id: 999,
    date: "2026-09-21",
  });
  assert.strictEqual(missing.success, false);
  assert.match(missing.error ?? "", /niet gevonden op 2026-09-21/);
});

test("grades and messages report totals", async () => {
  const grades = await executeWebTool(
    {
      be: fakeBe({
        cijfers: { Items: [{ CijferId: 1, Id: 1, CijferStr: "7,0" }] },
      }),
      tokens: TOKENS,
      personId: 7,
      openedGradeIds: [1],
    },
    "get_grades",
    { top: 5 },
  );
  assert.strictEqual((grades.data as Record<string, unknown>)["total"], 1);
  const msgs = await executeWebTool(
    {
      be: fakeBe({
        "mappen/alle": {
          Items: [
            {
              Id: 1,
              Naam: "Postvak IN",
              Links: [{ Href: "berichten/mappen/1/berichten" }],
            },
          ],
        },
        "mappen/1/berichten": { Items: [{ Id: 2 }] },
      }),
      tokens: TOKENS,
      personId: 7,
    },
    "get_messages",
    {},
  );
  assert.strictEqual(msgs.success, true);
  assert.strictEqual((msgs.data as Record<string, unknown>)["total"], 1);
});

test("send_message stages (never sends) with confirmation payload", async () => {
  __clearPendingForTests();
  const be = fakeBe({});
  const r = await executeWebTool(
    { be, tokens: TOKENS, personId: 7 },
    "send_message",
    {
      subject: "Hallo",
      body: "Test",
      recipients: [{ id: 1, type: "leerling" }],
    },
  );
  assert.strictEqual(r.success, true);
  const data = r.data as Record<string, unknown>;
  assert.strictEqual(data["status"], "pending_user_confirmation");
  assert.match((data["action_id"] as string) ?? "", /^act-/);
  assert.strictEqual(__pendingForTests().size, 1);
});

test("send_message validates required fields", async () => {
  const r = await executeWebTool(CTX, "send_message", {
    subject: "",
    body: "x",
    recipients: [],
  });
  assert.strictEqual(r.success, false);
});

test("confirm replays the exact desktop endpoints", async () => {
  __clearPendingForTests();
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const be: TierA = {
    async magister<T>(
      _: SessionTokens,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<T> {
      calls.push({ method, path, body });
      return {} as T;
    },
  };
  const staged = await executeWebTool(
    { be, tokens: TOKENS, personId: 7 },
    "send_message",
    {
      subject: "S",
      body: "B",
      recipients: [{ id: 3 }],
    },
  );
  const actionId = (staged.data as Record<string, unknown>)[
    "action_id"
  ] as string;
  const out = (await confirmWebPendingAction(
    { be, tokens: TOKENS, personId: 7 },
    actionId,
  )) as Record<string, unknown>;
  assert.strictEqual(out["status"], "verzonden");
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, "POST");
  assert.strictEqual(calls[0].path, "berichten/verzenden");
  const body = calls[0].body as Record<string, unknown>;
  assert.strictEqual(body["onderwerp"], "S");
  assert.deepStrictEqual(body["ontvangers"], [{ id: 3, type: "leerling" }]);
  // Consumed: second confirm fails.
  await assert.rejects(
    confirmWebPendingAction({ be, tokens: TOKENS, personId: 7 }, actionId),
  );
});

test("mark_messages_read stages + replays PUT berichten/gelezen", async () => {
  __clearPendingForTests();
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const be: TierA = {
    async magister<T>(
      _: SessionTokens,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<T> {
      calls.push({ method, path, body });
      return {} as T;
    },
  };
  const ctx = { be, tokens: TOKENS, personId: 7 };
  const staged = await executeWebTool(ctx, "mark_messages_read", {
    message_ids: [11, 12],
  });
  const actionId = (staged.data as Record<string, unknown>)[
    "action_id"
  ] as string;
  await confirmWebPendingAction(ctx, actionId);
  assert.deepStrictEqual(calls[0], {
    method: "PUT",
    path: "berichten/gelezen",
    body: { BerichtIds: [11, 12] },
  });
});

test("calculate_grade_scenario with explicit grades", async () => {
  const be = fakeBe({});
  const r = await executeWebTool(
    { be, tokens: TOKENS, personId: 7 },
    "calculate_grade_scenario",
    {
      subject: "Wiskunde",
      grades: [
        { value: 6, weight: 1 },
        { value: 6, weight: 1 },
        { value: 6, weight: 1 },
        { value: 6, weight: 1 },
      ],
      target_average: 6.5,
      decimal_points: 1,
    },
  );
  assert.strictEqual(r.success, true);
  const data = r.data as Record<string, unknown>;
  assert.strictEqual(data["required_grade"], "8.5");
  assert.strictEqual(data["grade_count"], 4);
});

test("calculate_grade_scenario needs grades or schoolyear+subject", async () => {
  const r = await executeWebTool(
    { be: fakeBe({}), tokens: TOKENS, personId: 7 },
    "calculate_grade_scenario",
    {},
  );
  assert.strictEqual(r.success, false);
});

test("read_attachment_text reports images as unreadable", async () => {
  const r = await executeWebTool(
    { be: fakeBe({}), tokens: TOKENS, personId: 7 },
    "read_attachment_text",
    {
      url: "bijlagen/9",
      filename: "foto.png",
    },
  );
  assert.strictEqual(r.success, false);
  assert.strictEqual((r.data as Record<string, unknown>)["readable"], false);
  assert.match(
    (r.data as Record<string, unknown>)["reason"] as string,
    /afbeeldingen/,
  );
});

test("read_attachment_text pages text and caches", async () => {
  const body = new TextEncoder().encode("0123456789".repeat(2000)); // 20000 chars
  let fetches = 0;
  const be: TierA = {
    async magister<T>(): Promise<T> {
      return { location: "https://x.magister.net/contents/1" } as T;
    },
    async magisterBytes(): Promise<Uint8Array> {
      fetches += 1;
      return body;
    },
  };
  const ctx = { be, tokens: TOKENS, personId: 7 };
  const first = await executeWebTool(ctx, "read_attachment_text", {
    url: "bijlagen/1",
    filename: "blad.txt",
    offset: 5000,
    max_chars: 100,
  });
  assert.strictEqual(first.success, true, `read failed: ${first.error}`);
  const d1 = first.data as Record<string, unknown>;
  assert.strictEqual(d1["total_chars"], 20000);
  assert.strictEqual(d1["offset"], 5000);
  assert.strictEqual(d1["next_offset"], 5100);
  assert.strictEqual((d1["text"] as string).length, 100);
  assert.strictEqual(d1["cached"], undefined);
  const second = await executeWebTool(ctx, "read_attachment_text", {
    url: "bijlagen/1",
    filename: "blad.txt",
    offset: 0,
    max_chars: 10,
  });
  assert.strictEqual((second.data as Record<string, unknown>)["cached"], true);
  assert.strictEqual(fetches, 1);
  const over = await executeWebTool(ctx, "read_attachment_text", {
    url: "bijlagen/1",
    filename: "blad.txt",
    offset: 99999,
  });
  assert.strictEqual(over.success, false);
});

test("foreign urls are rejected before any fetch", async () => {
  let fetched = false;
  const be: TierA = {
    async magister<T>(): Promise<T> {
      fetched = true;
      throw new Error("must not fetch");
    },
  };
  for (const url of [
    "https://evil.example.com/bijlage.pdf",
    "file:///etc/passwd",
  ]) {
    const r = await executeWebTool(
      { be, tokens: TOKENS, personId: 7 },
      "read_attachment_text",
      {
        url,
        filename: "x.pdf",
      },
    );
    assert.strictEqual(r.success, false);
  }
  assert.strictEqual(fetched, false);
});

test("get_current_time returns the Amsterdam NOW block without network", async () => {
  const r = await executeWebTool(
    { be: fakeBe({}), tokens: TOKENS, personId: 7 },
    "get_current_time",
    {},
  );
  assert.strictEqual(r.success, true);
  const data = r.data as Record<string, unknown>;
  assert.match((data["date"] as string) ?? "", /^\d{4}-\d{2}-\d{2}$/);
  assert.strictEqual(data["tz"], "Europe/Amsterdam");
  assert.match((data["tekst"] as string) ?? "", /^NU: /);
  assert.deepStrictEqual(
    Object.keys(data["context_venster"] as object).sort(),
    ["end", "start"],
  );
});

test("download_file reports size without model payload bloat", async () => {
  const be = fakeBe({
    "bijlagen/1": { location: "https://x.magister.net/contents/1" },
  });
  const beBytes: TierA = {
    ...be,
    async magisterBytes(): Promise<Uint8Array> {
      return new Uint8Array(100);
    },
  };
  const r = await executeWebTool(
    { be: beBytes, tokens: TOKENS, personId: 7 },
    "download_file",
    { url: "bijlagen/1" },
  );
  assert.strictEqual(r.success, true);
  assert.strictEqual((r.data as Record<string, unknown>)["size_bytes"], 100);
});

// ─── Phase 4: notes tools ──────────────────────────────────────────────────

test("notes tools round-trip with revisions", async () => {
  const ctx = { be: fakeBe({}), tokens: TOKENS, personId: 7 };
  const read0 = await executeWebTool(ctx, "read_notes", {});
  assert.strictEqual(read0.success, true);
  const rev0 = (read0.data as Record<string, unknown>)["revision"] as number;
  assert.strictEqual(
    (read0.data as Record<string, unknown>)["max_chars"],
    6000,
  );

  const append = await executeWebTool(ctx, "append_note", {
    section: "Voorkeuren",
    text: "uitleg in stappen",
  });
  assert.strictEqual(append.success, true);
  assert.strictEqual(
    (append.data as Record<string, unknown>)["revision"],
    rev0 + 1,
  );

  const edit = await executeWebTool(ctx, "edit_note", {
    old_text: "uitleg in stappen",
    new_text: "korte uitleg",
  });
  assert.strictEqual(edit.success, true);

  const read1 = await executeWebTool(ctx, "read_notes", {});
  const content = (read1.data as Record<string, unknown>)["content"] as string;
  assert.ok(content.includes("## Voorkeuren"));
  assert.ok(content.includes("korte uitleg"));
  const rev1 = (read1.data as Record<string, unknown>)["revision"] as number;

  const replace = await executeWebTool(ctx, "replace_notes", {
    content: "## Over mij\n",
    expected_revision: rev1,
  });
  assert.strictEqual(replace.success, true);

  const stale = await executeWebTool(ctx, "replace_notes", {
    content: "x",
    expected_revision: rev1,
  });
  assert.strictEqual(stale.success, false);
  assert.match(stale.error ?? "", /Conflict/);

  const editMiss = await executeWebTool(ctx, "edit_note", {
    old_text: "bestaat niet xyz",
    new_text: "y",
  });
  assert.strictEqual(editMiss.success, false);
  assert.match(editMiss.error ?? "", /niet gevonden/);
});

test("notes cap errors instead of truncating", async () => {
  const ctx = { be: fakeBe({}), tokens: TOKENS, personId: 7 };
  const read = await executeWebTool(ctx, "read_notes", {});
  const rev = (read.data as Record<string, unknown>)["revision"] as number;
  const r = await executeWebTool(ctx, "replace_notes", {
    content: "x".repeat(6001),
    expected_revision: rev,
  });
  assert.strictEqual(r.success, false);
  assert.match(r.error ?? "", /Vat samen/);
});

test("disabled editing gates write tools, read stays", async () => {
  const { saveWebAiConfig } = await import("./web-ai-store.ts");
  await saveWebAiConfig({ notesAiCanEdit: false });
  const ctx = { be: fakeBe({}), tokens: TOKENS, personId: 7 };
  const blocked = await executeWebTool(ctx, "append_note", { text: "x" });
  assert.strictEqual(blocked.success, false);
  assert.match(blocked.error ?? "", /alleen lezen/i);
  const read = await executeWebTool(ctx, "read_notes", {});
  assert.strictEqual(read.success, true);
  await saveWebAiConfig({ notesAiCanEdit: true });
});

test("string args are parsed, junk fails gracefully", async () => {
  const ctx = { be: fakeBe({}), tokens: TOKENS, personId: 7 };
  const r = await executeWebTool(ctx, "read_notes", "{}");
  assert.strictEqual(r.success, true);
  const bad = await executeWebTool(ctx, "read_notes", "{oops");
  assert.strictEqual(bad.success, false);
  assert.match(bad.error ?? "", /Ongeldige argumenten/);
});

// ─── M-3: calendar update/delete/undo on web ───────────────────────────────

function calendarRaw(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    Id: 41,
    Start: "2026-12-15T15:00:00",
    Einde: "2026-12-15T16:00:00",
    DuurtHeleDag: false,
    Omschrijving: "Tandarts",
    Lokatie: "Thuis",
    Inhoud: null,
    Type: 1,
    Status: 2,
    InfoType: 0,
    Afgerond: false,
    ...over,
  };
}

test("web update_calendar_event stages, guards, confirms PUT and undo restores", async () => {
  __clearPendingForTests();
  __clearCalendarUndoForTests();
  const events: Record<number, Record<string, unknown>> = {
    41: calendarRaw(),
    42: calendarRaw({
      Id: 42,
      Omschrijving: "Wiskunde",
      Type: 13,
      Vakken: [{ Naam: "Wiskunde" }],
    }),
    43: calendarRaw({
      Id: 43,
      Omschrijving: "Friday Sync",
      Inhoud: "FSY2E|chunk",
      InfoType: 6,
    }),
  };
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const be: TierA = {
    async magister<T>(
      _: SessionTokens,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<T> {
      calls.push({ method, path, body });
      if (method === "GET") {
        const m = path.match(/afspraken\/(\d+)$/);
        if (m && events[Number(m[1])]) return events[Number(m[1])] as T;
        throw new Error("HTTP 404 Not Found");
      }
      return {} as T;
    },
  };
  const ctx = { be, tokens: TOKENS, personId: 7 };

  const staged = await executeWebTool(ctx, "update_calendar_event", {
    id: 41,
    omschrijving: "Nieuwe afspraak",
    inhoud: "Neem verwijsbrief mee",
    lokatie: "Praktijk",
    start: "2026-12-15T15:30:00",
    einde: "2026-12-15T16:30:00",
  });
  assert.strictEqual(staged.success, true, `update failed: ${staged.error}`);
  const sdata = staged.data as Record<string, unknown>;
  assert.strictEqual(sdata["status"], "pending_user_confirmation");
  assert.strictEqual(sdata["action_type"], "update_calendar_event");
  assert.strictEqual(
    (sdata["snapshot"] as Record<string, unknown>)["omschrijving"],
    "Tandarts",
  );
  assert.strictEqual(sdata["start"], "2026-12-15T15:30:00+01:00");
  assert.strictEqual(
    calls.some((c) => c.method === "PUT"),
    false,
    "update must wait for confirmation",
  );

  const out = (await confirmWebPendingAction(
    ctx,
    sdata["action_id"] as string,
  )) as Record<string, unknown>;
  assert.strictEqual(out["status"], "gewijzigd");
  assert.strictEqual(
    (out["snapshot"] as Record<string, unknown>)["omschrijving"],
    "Tandarts",
  );
  const firstPut = calls.find((c) => c.method === "PUT")!;
  assert.strictEqual(firstPut.path, "personen/7/afspraken/41");
  const putBody = firstPut.body as Record<string, unknown>;
  assert.strictEqual(putBody["Omschrijving"], "Nieuwe afspraak");
  assert.strictEqual(putBody["Inhoud"], "Neem verwijsbrief mee");
  assert.strictEqual(putBody["InfoType"], 6);
  assert.strictEqual(putBody["Lokatie"], "Praktijk");
  assert.strictEqual(putBody["Start"], "2026-12-15T15:30:00+01:00");
  assert.strictEqual(putBody["Einde"], "2026-12-15T16:30:00+01:00");
  assert.strictEqual(putBody["Type"], 1);

  const undoStaged = await executeWebTool(ctx, "undo_last_calendar_change", {});
  assert.strictEqual(
    undoStaged.success,
    true,
    `undo failed: ${undoStaged.error}`,
  );
  const undoData = undoStaged.data as Record<string, unknown>;
  assert.strictEqual(undoData["action_type"], "undo_last_calendar_change");
  assert.strictEqual(undoData["undo_action"], "update");
  const undo = (await confirmWebPendingAction(
    ctx,
    undoData["action_id"] as string,
  )) as Record<string, unknown>;
  assert.strictEqual(undo["action"], "update");
  const puts = calls.filter((c) => c.method === "PUT");
  assert.strictEqual(puts.length, 2);
  assert.strictEqual(
    (puts[1].body as Record<string, unknown>)["Omschrijving"],
    "Tandarts",
  );

  for (const [name, args, needle] of [
    ["update_calendar_event", { id: 42, omschrijving: "x" }, "les"],
    ["update_calendar_event", { id: 43, omschrijving: "x" }, "Friday Sync"],
    ["delete_calendar_event", { id: 42 }, "les"],
    ["delete_calendar_event", { id: 43 }, "Friday Sync"],
  ] as Array<[string, Record<string, unknown>, string]>) {
    const refused = await executeWebTool(ctx, name, args);
    assert.strictEqual(refused.success, false);
    assert.match(refused.error ?? "", new RegExp(needle));
  }
  assert.strictEqual(calls.filter((c) => c.method === "DELETE").length, 0);
});

test("web delete_calendar_event returns snapshot and undo recreates it", async () => {
  __clearPendingForTests();
  __clearCalendarUndoForTests();
  const events: Record<number, Record<string, unknown>> = {
    61: calendarRaw({
      Id: 61,
      Omschrijving: "Werken aan verslag",
      Inhoud: "Hoofdstuk 3 afmaken",
    }),
  };
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const be: TierA = {
    async magister<T>(
      _: SessionTokens,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<T> {
      calls.push({ method, path, body });
      if (method === "GET") {
        const m = path.match(/afspraken\/(\d+)$/);
        if (m && events[Number(m[1])]) return events[Number(m[1])] as T;
        throw new Error("HTTP 404 Not Found");
      }
      return {} as T;
    },
  };
  const ctx = { be, tokens: TOKENS, personId: 8 };
  const staged = await executeWebTool(ctx, "delete_calendar_event", { id: 61 });
  assert.strictEqual(staged.success, true, `delete failed: ${staged.error}`);
  const sdata = staged.data as Record<string, unknown>;
  assert.strictEqual(sdata["status"], "pending_user_confirmation");
  const snapshot = sdata["snapshot"] as Record<string, unknown>;
  assert.strictEqual(snapshot["id"], 61);
  assert.strictEqual(snapshot["omschrijving"], "Werken aan verslag");
  assert.strictEqual(snapshot["inhoud"], "Hoofdstuk 3 afmaken");
  assert.strictEqual(snapshot["start"], "2026-12-15T15:00:00+01:00");
  assert.strictEqual(
    calls.some((c) => c.method === "DELETE"),
    false,
    "delete must wait for confirmation",
  );

  const out = (await confirmWebPendingAction(
    ctx,
    sdata["action_id"] as string,
  )) as Record<string, unknown>;
  assert.strictEqual(out["status"], "verwijderd");
  assert.strictEqual(
    (out["snapshot"] as Record<string, unknown>)["omschrijving"],
    "Werken aan verslag",
  );
  assert.strictEqual(calls.filter((c) => c.method === "DELETE").length, 1);

  const undoStaged = await executeWebTool(ctx, "undo_last_calendar_change", {});
  assert.strictEqual(undoStaged.success, true);
  const undoData = undoStaged.data as Record<string, unknown>;
  assert.strictEqual(undoData["undo_action"], "delete");
  const undo = (await confirmWebPendingAction(
    ctx,
    undoData["action_id"] as string,
  )) as Record<string, unknown>;
  assert.strictEqual(undo["status"], "ongedaan_gemaakt");
  assert.strictEqual(undo["action"], "delete");
  assert.strictEqual(undo["count"], 1);
  const post = calls.find((c) => c.method === "POST")!;
  const body = post.body as Record<string, unknown>;
  assert.strictEqual(body["Start"], "2026-12-15T15:00:00");
  assert.strictEqual(body["Einde"], "2026-12-15T16:00:00");
  assert.strictEqual(body["Omschrijving"], "Werken aan verslag");
  assert.strictEqual(body["Inhoud"], "Hoofdstuk 3 afmaken");
  assert.strictEqual(body["InfoType"], 6);
  assert.strictEqual(body["Type"], 1);

  const empty = await executeWebTool(ctx, "undo_last_calendar_change", {});
  assert.strictEqual(empty.success, false);
  assert.match(empty.error ?? "", /Niets om ongedaan te maken/);
});

test("web delete_calendar_events previews first, guards and undoes bulk", async () => {
  __clearPendingForTests();
  __clearCalendarUndoForTests();
  const events: Record<number, Record<string, unknown>> = {
    81: calendarRaw({ Id: 81, Omschrijving: "Afspraak A" }),
    82: calendarRaw({ Id: 82, Omschrijving: "Afspraak B" }),
    83: calendarRaw({
      Id: 83,
      Omschrijving: "Wiskunde",
      Type: 13,
      Vakken: [{ Naam: "Wiskunde" }],
    }),
    84: calendarRaw({
      Id: 84,
      Omschrijving: "Friday Sync",
      Inhoud: "FSY2E|chunk",
      InfoType: 6,
    }),
  };
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const be: TierA = {
    async magister<T>(
      _: SessionTokens,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<T> {
      calls.push({ method, path, body });
      if (method === "GET") {
        const m = path.match(/afspraken\/(\d+)$/);
        if (m && events[Number(m[1])]) return events[Number(m[1])] as T;
        throw new Error("HTTP 404 Not Found");
      }
      return {} as T;
    },
  };
  const ctx = { be, tokens: TOKENS, personId: 9 };

  const preview = await executeWebTool(ctx, "delete_calendar_events", {
    ids: [81, 82],
  });
  assert.strictEqual(preview.success, true, `preview failed: ${preview.error}`);
  const pdata = preview.data as Record<string, unknown>;
  assert.strictEqual(pdata["status"], "preview");
  assert.strictEqual(pdata["count"], 2);
  assert.strictEqual((pdata["events"] as unknown[]).length, 2);
  assert.strictEqual(
    calls.some((c) => c.method === "DELETE"),
    false,
    "preview must not delete",
  );
  assert.strictEqual(__pendingForTests().size, 0);

  const staged = await executeWebTool(ctx, "delete_calendar_events", {
    ids: [81, 82],
    confirm: true,
  });
  assert.strictEqual(
    staged.success,
    true,
    `confirm stage failed: ${staged.error}`,
  );
  const sdata = staged.data as Record<string, unknown>;
  assert.strictEqual(sdata["status"], "pending_user_confirmation");
  assert.strictEqual(sdata["action_type"], "delete_calendar_events");
  assert.strictEqual(sdata["count"], 2);
  const out = (await confirmWebPendingAction(
    ctx,
    sdata["action_id"] as string,
  )) as Record<string, unknown>;
  assert.strictEqual(out["status"], "verwijderd");
  assert.strictEqual(out["count"], 2);
  assert.strictEqual((out["snapshots"] as unknown[]).length, 2);
  assert.strictEqual(calls.filter((c) => c.method === "DELETE").length, 2);

  const undoStaged = await executeWebTool(ctx, "undo_last_calendar_change", {});
  assert.strictEqual(undoStaged.success, true);
  const undoData = undoStaged.data as Record<string, unknown>;
  const undo = (await confirmWebPendingAction(
    ctx,
    undoData["action_id"] as string,
  )) as Record<string, unknown>;
  assert.strictEqual(undo["action"], "delete");
  assert.strictEqual(undo["count"], 2);
  const posts = calls.filter((c) => c.method === "POST");
  assert.strictEqual(posts.length, 2);
  assert.strictEqual(
    (posts[0].body as Record<string, unknown>)["Omschrijving"],
    "Afspraak A",
  );
  assert.strictEqual(
    (posts[1].body as Record<string, unknown>)["Omschrijving"],
    "Afspraak B",
  );

  const deletesBefore = calls.filter((c) => c.method === "DELETE").length;
  const mixed = await executeWebTool(ctx, "delete_calendar_events", {
    ids: [81, 83],
    confirm: true,
  });
  assert.strictEqual(mixed.success, false);
  assert.match(mixed.error ?? "", /Agenda-item 83/);
  assert.match(mixed.error ?? "", /les/);
  const sync = await executeWebTool(ctx, "delete_calendar_events", {
    ids: [84],
  });
  assert.strictEqual(sync.success, false);
  assert.match(sync.error ?? "", /Friday Sync/);
  assert.strictEqual(
    calls.filter((c) => c.method === "DELETE").length,
    deletesBefore,
    "refused batches must not delete anything",
  );
});

// ─── Phase 7: plan tools on web ────────────────────────────────────────────

async function resetPlanStore(): Promise<void> {
  await saveScheduleItems([]);
  __clearUndoForTests();
}

function planCtx(be: TierA) {
  return { be, tokens: TOKENS, personId: 7 };
}

async function createItem(
  be: TierA,
  over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const r = await executeWebTool(planCtx(be), "create_ai_schedule_item", {
    title: "Wiskunde maken",
    item_type: "assignment_work",
    start: "2026-09-21T10:30:00",
    end: "2026-09-21T11:20:00",
    ...over,
  });
  assert.strictEqual(r.success, true, `create failed: ${r.error}`);
  return r.data as Record<string, unknown>;
}

test("get_ai_schedule defaults to window with pagination meta", async () => {
  await resetPlanStore();
  const be = fakeBe({ afspraken: { Items: [] } });
  // Dates relative to today: fixed 2026-09 dates rotted once the default
  // 3-week window moved past them (time-bomb test).
  const today = todayAmsterdam();
  const day1 = addDays(today, 1);
  const day2 = addDays(today, 2);
  await createItem(be, {
    start: `${day1}T10:30:00`,
    end: `${day1}T11:20:00`,
  });
  await createItem(be, {
    start: `${day2}T10:30:00`,
    end: `${day2}T11:20:00`,
  });
  const r = await executeWebTool(planCtx(be), "get_ai_schedule", {});
  assert.strictEqual(r.success, true);
  const data = r.data as Record<string, unknown>;
  assert.strictEqual((data["items"] as unknown[]).length, 2);
  const meta = data["meta"] as Record<string, unknown>;
  assert.strictEqual(meta["clamped"], false);
  assert.strictEqual(meta["total"], 2);
  // Pagination round-trip.
  const p1 = await executeWebTool(planCtx(be), "get_ai_schedule", {
    limit: 1,
    offset: 0,
  });
  const d1 = p1.data as Record<string, unknown>;
  assert.strictEqual((d1["items"] as unknown[]).length, 1);
  assert.strictEqual((d1["meta"] as Record<string, unknown>)["next_offset"], 1);
  const p2 = await executeWebTool(planCtx(be), "get_ai_schedule", {
    limit: 1,
    offset: 1,
  });
  const d2 = p2.data as { items: unknown[]; meta: Record<string, unknown> };
  assert.strictEqual(d2.items.length, 1);
  assert.strictEqual(d2.meta["next_offset"], null);
});

test("create overlap with AI item rejected with suggestions", async () => {
  await resetPlanStore();
  const be = fakeBe({ afspraken: { Items: [] } });
  await createItem(be);
  const r = await executeWebTool(planCtx(be), "create_ai_schedule_item", {
    title: "Engels leren",
    item_type: "study_block",
    start: "2026-09-21T10:45:00",
    end: "2026-09-21T11:30:00",
  });
  assert.strictEqual(r.success, false);
  const data = r.data as Record<string, unknown>;
  assert.strictEqual(
    (data["conflict_with"] as Record<string, unknown>)["type"],
    "ai_item",
  );
  assert.ok(
    ((data["suggestions"] as unknown[]) ?? []).length > 0,
    "suggestions offered",
  );
  assert.match(r.error ?? "", /voorgestelde vrije plekken/);
});

test("create overlap with lesson rejected", async () => {
  await resetPlanStore();
  const be = fakeBe({
    afspraken: {
      Items: [
        {
          Id: 5,
          Start: "2026-09-21T08:30:00",
          Einde: "2026-09-21T09:20:00",
          Status: 1,
          Omschrijving: "Wiskunde",
        },
      ],
    },
  });
  const r = await executeWebTool(planCtx(be), "create_ai_schedule_item", {
    title: "Leren",
    item_type: "study_block",
    start: "2026-09-21T08:45:00",
    end: "2026-09-21T09:30:00",
  });
  assert.strictEqual(r.success, false);
  const data = r.data as Record<string, unknown>;
  assert.strictEqual(
    (data["conflict_with"] as Record<string, unknown>)["type"],
    "les",
  );
  assert.strictEqual(data["lessons_checked"], true);
});

test("move keeps duration and respects guardrail", async () => {
  await resetPlanStore();
  const be = fakeBe({ afspraken: { Items: [] } });
  const created = await createItem(be);
  const id = created["id"] as string;
  const moved = await executeWebTool(planCtx(be), "move_ai_schedule_item", {
    id,
    new_start: "2026-09-21T14:00:00",
  });
  assert.strictEqual(moved.success, true, `move failed: ${moved.error}`);
  const m = moved.data as Record<string, unknown>;
  assert.strictEqual(m["start"], "2026-09-21T14:00:00");
  assert.strictEqual(m["end"], "2026-09-21T14:50:00");
  // Moving onto itself-incompatible time: create a blocker, then move onto it.
  await createItem(be, {
    title: "Blokker",
    start: "2026-09-21T16:00:00",
    end: "2026-09-21T16:30:00",
  });
  const clash = await executeWebTool(planCtx(be), "move_ai_schedule_item", {
    id,
    new_start: "2026-09-21T16:10:00",
  });
  assert.strictEqual(clash.success, false);
  assert.ok(
    (
      ((clash.data as Record<string, unknown>)["suggestions"] as unknown[]) ??
      []
    ).length > 0,
  );
});

test("delete removes, dismiss keeps with status", async () => {
  await resetPlanStore();
  const be = fakeBe({ afspraken: { Items: [] } });
  const a = await createItem(be);
  const del = await executeWebTool(planCtx(be), "delete_ai_schedule_item", {
    id: a["id"],
  });
  assert.strictEqual(del.success, true);
  assert.strictEqual((await loadScheduleItems()).length, 0);
  const b = await createItem(be);
  const dis = await executeWebTool(planCtx(be), "dismiss_ai_schedule_item", {
    id: b["id"],
  });
  assert.strictEqual(dis.success, true);
  const items = await loadScheduleItems();
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].status, "dismissed");
  const done = await executeWebTool(planCtx(be), "complete_ai_schedule_item", {
    id: b["id"],
  });
  assert.strictEqual(done.success, true);
  assert.strictEqual((await loadScheduleItems())[0].status, "completed");
});

test("update patches fields", async () => {
  await resetPlanStore();
  const be = fakeBe({ afspraken: { Items: [] } });
  const created = await createItem(be);
  const r = await executeWebTool(planCtx(be), "update_ai_schedule_item", {
    id: created["id"],
    title: "Nieuwe titel",
    urgency: 5,
  });
  assert.strictEqual(r.success, true, `update failed: ${r.error}`);
  const data = r.data as Record<string, unknown>;
  assert.strictEqual(data["title"], "Nieuwe titel");
  assert.strictEqual(data["urgency"], 5);
});

test("undo restores create, delete and update", async () => {
  await resetPlanStore();
  const be = fakeBe({ afspraken: { Items: [] } });
  const ctx = planCtx(be);
  const created = await createItem(be);
  assert.strictEqual(__undoLogForTests().length, 1);
  const undoCreate = await executeWebTool(ctx, "undo_last_ai_plan_change", {});
  assert.strictEqual(undoCreate.success, true);
  assert.strictEqual((await loadScheduleItems()).length, 0);
  assert.strictEqual(
    (
      (undoCreate.data as Record<string, unknown>)["undone"] as Record<
        string,
        unknown
      >
    )["op"],
    "create_ai_schedule_item",
  );
  // Delete then undo brings it back.
  const c2 = await createItem(be);
  await executeWebTool(ctx, "delete_ai_schedule_item", { id: c2["id"] });
  assert.strictEqual((await loadScheduleItems()).length, 0);
  const undoDelete = await executeWebTool(ctx, "undo_last_ai_plan_change", {});
  assert.strictEqual(undoDelete.success, true);
  assert.strictEqual((await loadScheduleItems()).length, 1);
  // Update then undo restores the old title.
  await executeWebTool(ctx, "update_ai_schedule_item", {
    id: c2["id"],
    title: "X",
  });
  await executeWebTool(ctx, "undo_last_ai_plan_change", {});
  assert.strictEqual((await loadScheduleItems())[0].title, "Wiskunde maken");
  // Empty log fails cleanly.
  __clearUndoForTests();
  const empty = await executeWebTool(ctx, "undo_last_ai_plan_change", {});
  assert.strictEqual(empty.success, false);
  assert.match(empty.error ?? "", /Niets om ongedaan te maken/);
});

test("get_plan_settings mirrors app settings", async () => {
  const r = await executeWebTool(planCtx(fakeBe({})), "get_plan_settings", {});
  assert.strictEqual(r.success, true);
  const data = r.data as Record<string, unknown>;
  for (const k of [
    "bedtime",
    "wake_time",
    "blocked_times",
    "after_school_buffer_min",
    "plan_in_school_gaps",
  ]) {
    assert.ok(k in data, `missing ${k}`);
  }
  assert.strictEqual(typeof data["bedtime"], "string");
});

test("get_free_slots finds room around lessons", async () => {
  const be = fakeBe({
    afspraken: {
      Items: [
        {
          Id: 5,
          Start: "2026-09-21T08:30:00",
          Einde: "2026-09-21T09:20:00",
          Status: 1,
          Omschrijving: "Wiskunde",
        },
      ],
    },
  });
  const r = await executeWebTool(planCtx(be), "get_free_slots", {
    date: "2026-09-21",
  });
  assert.strictEqual(r.success, true, `free slots failed: ${r.error}`);
  const data = r.data as Record<string, unknown>;
  const slots = data["slots"] as Array<Record<string, unknown>>;
  assert.ok(slots.length > 0);
  for (const s of slots) {
    assert.match((s["start"] as string) ?? "", /^2026-09-21T/);
    assert.ok((s["minutes"] as number) >= 0);
  }
  assert.strictEqual(data["lessons_checked"], true);
  // min_minutes filters short gaps.
  const filtered = await executeWebTool(planCtx(be), "get_free_slots", {
    date: "2026-09-21",
    min_minutes: 240,
  });
  const fslots = (
    (filtered.data as Record<string, unknown>)["slots"] as unknown[]
  ).length;
  assert.ok(fslots <= slots.length);
  assert.strictEqual(
    (
      (filtered.data as Record<string, unknown>)["slots"] as Array<
        Record<string, unknown>
      >
    ).every((s) => (s["minutes"] as number) >= 240),
    true,
  );
  // Span guard + bad input.
  const wide = await executeWebTool(planCtx(be), "get_free_slots", {
    date: "2026-01-01",
    end: "2026-06-01",
  });
  assert.strictEqual(wide.success, false);
  const bad = await executeWebTool(planCtx(be), "get_free_slots", {
    date: "volgende week",
  });
  assert.strictEqual(bad.success, false);
});

test("set_homework_duration stores a placeholder duration", async () => {
  await resetPlanStore();
  const r = await executeWebTool(planCtx(fakeBe({})), "set_homework_duration", {
    assignment_id: 42,
    estimated_minutes: 45,
  });
  assert.strictEqual(r.success, true, `set duration failed: ${r.error}`);
  const data = r.data as Record<string, unknown>;
  assert.strictEqual(data["estimated_minutes"], 45);
  assert.strictEqual(data["related_assignment_id"], 42);
});

test("plan bulk-cap constants", async () => {
  assert.strictEqual(MAX_PLAN_WRITES_PER_TURN, 10);
  assert.deepStrictEqual(PLAN_WRITE_TOOLS, [
    "create_ai_schedule_item",
    "update_ai_schedule_item",
    "complete_ai_schedule_item",
    "dismiss_ai_schedule_item",
    "delete_ai_schedule_item",
    "move_ai_schedule_item",
    "set_homework_duration",
  ]);
});

test("list_files enumerates sources and registers for reads", async () => {
  const { __clearFileState } = await import("./ai-files.ts");
  __clearFileState();
  const routes: Record<string, unknown> = {
    "bijlagen/22": { location: "https://x.magister.net/contents/22" },
    opdrachten: {
      Items: [
        {
          Id: 7,
          Titel: "Verslag",
          Vak: "Nederlands",
          InleverenVoor: "2026-10-01",
          Bijlagen: [
            { Id: 9, Naam: "opdracht.txt", Url: "bijlagen/9", Grootte: 100 },
          ],
        },
      ],
    },
    "mappen/alle": {
      Items: [
        {
          Id: 1,
          Naam: "Postvak IN",
          Links: [{ Href: "berichten/mappen/1/berichten" }],
        },
      ],
    },
    "mappen/1/berichten": {
      Items: [
        {
          Id: 11,
          Onderwerp: "Huiswerk",
          DatumVerzonden: "2026-09-20T10:00:00",
          Bijlagen: [{ Id: 12, Naam: "info.txt", Url: "bijlagen/12" }],
        },
      ],
    },
    afspraken: {
      Items: [
        {
          Id: 21,
          Start: "2026-09-21T08:30:00",
          Vakken: [{ Naam: "Wiskunde" }],
          Omschrijving: "Wis",
          Bijlagen: [{ Id: 22, Naam: "blad.txt", Url: "bijlagen/22" }],
        },
      ],
    },
  };
  const be: TierA = {
    async magister<T>(_t: SessionTokens, _m: string, path: string): Promise<T> {
      for (const [key, value] of Object.entries(routes)) {
        if (path.includes(key)) return value as T;
      }
      throw new Error(`unexpected path: ${path}`);
    },
    async magisterBytes(): Promise<Uint8Array> {
      return new TextEncoder().encode("inhoud van het blad");
    },
  };
  const ctx = { be, tokens: TOKENS, personId: 7 };
  const r = await executeWebTool(ctx, "list_files", {});
  assert.strictEqual(r.success, true, `list failed: ${r.error}`);
  const files = (r.data as Record<string, unknown>)["files"] as Array<
    Record<string, unknown>
  >;
  assert.strictEqual(files.length, 3);
  assert.strictEqual(files[0]["file_id"], "a:7:9");
  assert.strictEqual(files[0]["source"], "assignment");
  assert.strictEqual(
    (files[0]["context"] as Record<string, unknown>)["subject"],
    "Nederlands",
  );
  assert.strictEqual(files[1]["file_id"], "m:11:12");
  assert.strictEqual(files[2]["file_id"], "l:21:22");
  for (const f of files) {
    assert.strictEqual(f["readable"], true);
    assert.ok(!("url" in f), "raw urls stay out of the model payload");
  }
  // Registry round-trip: read the lesson file by id (downloads once).
  const read = await executeWebTool(ctx, "read_attachment_text", {
    file_id: "l:21:22",
  });
  assert.strictEqual(read.success, true, `read failed: ${read.error}`);
  assert.strictEqual(
    (read.data as Record<string, unknown>)["text"],
    "inhoud van het blad",
  );
  // Scope + subject filters.
  const scoped = await executeWebTool(ctx, "list_files", { scope: "message" });
  assert.strictEqual(
    ((scoped.data as Record<string, unknown>)["files"] as unknown[]).length,
    1,
  );
  const filtered = await executeWebTool(ctx, "list_files", { subject: "wis" });
  const ff = (filtered.data as Record<string, unknown>)["files"] as Array<
    Record<string, unknown>
  >;
  assert.strictEqual(ff.length, 1);
  assert.strictEqual(ff[0]["source"], "lesson");
  __clearFileState();
});

// ─── E4.5: huiswerk-reconcile en idempotent verwijderen ─────────────────────

function planItem(over: Partial<AiScheduleItem>): AiScheduleItem {
  return {
    id: "ai-1",
    title: "Test",
    description: null,
    item_type: "assignment_work",
    start: "2026-09-21T16:00:00",
    end: "2026-09-21T16:30:00",
    status: "planned",
    urgency: 3,
    related_assignment_id: null,
    related_calendar_event_id: null,
    related_subject: null,
    estimated_minutes: 30,
    duration_source: "ai_estimated",
    source: "ai_chat",
    created_at: "2026-09-01T10:00:00",
    updated_at: "2026-09-01T10:00:00",
    completed_at: null,
    ...over,
  };
}

test("delete of a missing plan item is idempotent", async () => {
  await resetPlanStore();
  await deleteAiScheduleItem("hw-cal-does-not-exist");
  assert.strictEqual((await loadScheduleItems()).length, 0);
  // Deleting an existing item twice: second call is a no-op, no undo entry.
  await saveScheduleItems([
    planItem({ id: "hw-cal-7", related_calendar_event_id: 7 }),
  ]);
  await deleteAiScheduleItem("hw-cal-7");
  assert.strictEqual((await loadScheduleItems()).length, 0);
  await deleteAiScheduleItem("hw-cal-7");
  assert.strictEqual((await loadScheduleItems()).length, 0);
  assert.strictEqual(__undoLogForTests().length, 1);
});

test("homework reconcile drops only dead planned homework items", async () => {
  const items = [
    planItem({ id: "hw-cal-10", related_calendar_event_id: 10 }),
    planItem({ id: "hw-cal-99", related_calendar_event_id: 99 }),
    planItem({
      id: "hw-cal-98",
      related_calendar_event_id: 98,
      status: "completed",
    }),
    planItem({
      id: "hw-cal-97",
      related_calendar_event_id: 97,
      source: "user",
    }),
    planItem({ id: "work-5", related_assignment_id: 5 }),
    planItem({ id: "work-6", related_assignment_id: 6 }),
    planItem({
      id: "study-6",
      item_type: "study_block",
      related_assignment_id: 6,
    }),
  ];
  const result = reconcileHomeworkItems(items, {
    liveAssignmentIds: new Set([5]),
    liveHomeworkEventIds: new Set([10]),
  });
  assert.deepStrictEqual(result.removed.sort(), ["hw-cal-99", "work-6"]);
  assert.deepStrictEqual(
    result.items.map((i) => i.id),
    ["hw-cal-10", "hw-cal-98", "hw-cal-97", "work-5", "study-6"],
  );

  // A failed fetch (null) must never wipe the plan.
  assert.deepStrictEqual(
    reconcileHomeworkItems(items, {
      liveAssignmentIds: null,
      liveHomeworkEventIds: null,
    }).removed,
    [],
  );
});

// ─── M-4 completeness: schoolyears, search, convenience ───────────────────

test("get_schoolyears returns id/naam/start/einde/is_current", async () => {
  const be = fakeBe({
    aanmeldingen: {
      Items: [
        {
          Id: 77,
          Naam: "2025-2026",
          Begin: "2025-08-25T00:00:00",
          Einde: "2026-07-05T00:00:00",
          IsActief: true,
        },
        {
          Id: 88,
          Studie: { Omschrijving: "2024-2025" },
          Van: "2024-08-26",
          Tot: "2025-07-06",
          IsActief: false,
        },
      ],
    },
  });
  const r = await executeWebTool(
    { be, tokens: TOKENS, personId: 7 },
    "get_schoolyears",
    {},
  );
  assert.strictEqual(r.success, true);
  const data = r.data as {
    items: Array<Record<string, unknown>>;
    meta: Record<string, unknown>;
  };
  assert.strictEqual(data.items.length, 2);
  assert.deepStrictEqual(data.items[0], {
    id: 77,
    naam: "2025-2026",
    start: "2025-08-25",
    einde: "2026-07-05",
    is_current: true,
  });
  assert.strictEqual(data.items[1]["naam"], "2024-2025");
  assert.strictEqual(data.items[1]["is_current"], false);
  assert.strictEqual(data.meta["tz"], "Europe/Amsterdam");
});

test("get_grades supports schoolyear filters and hidden-grade filter", async () => {
  const be = fakeBe({
    aanmeldingen: {
      Items: [
        {
          Id: 77,
          Naam: "2025-2026",
          Begin: "2025-08-25",
          Einde: "2026-07-05",
          IsActief: true,
        },
      ],
    },
    cijferoverzichtvooraanmelding: {
      CijferVakken: [
        {
          Vak: { Id: 1, Omschrijving: "Wiskunde", Afkorting: "Wi" },
          Cijfers: [
            {
              CijferId: 11,
              CijferStr: "8,0",
              DatumIngevoerd: "2026-01-10",
              Weging: 2,
              CijferKolom: { Titel: "Toets 1" },
            },
            {
              CijferId: 424242,
              CijferStr: "9,9",
              DatumIngevoerd: "2026-01-11",
              Weging: 1,
              CijferKolom: { Titel: "Geheim" },
            },
          ],
        },
        {
          Vak: { Id: 2, Omschrijving: "Frans", Afkorting: "Fa" },
          Cijfers: [
            {
              CijferId: 22,
              CijferStr: "6,5",
              DatumIngevoerd: "2026-01-09",
              CijferKolom: { Titel: "SO" },
            },
          ],
        },
      ],
    },
  });
  const ctx = { be, tokens: TOKENS, personId: 7, openedGradeIds: [11, 22] };
  const all = await executeWebTool(ctx, "get_grades", {
    schoolyear_id: 77,
    top: 100,
  });
  assert.strictEqual(all.success, true);
  const data = all.data as {
    items: Array<Record<string, unknown>>;
    total: number;
    meta: Record<string, unknown>;
  };
  assert.strictEqual(data.total, 2);
  assert.strictEqual(data.meta["hidden_filtered"], 1);
  const json = JSON.stringify(data);
  assert.ok(!json.includes("9,9"), "hidden grade value leaked");
  assert.ok(!json.includes("424242"), "hidden grade id leaked");
  const filtered = await executeWebTool(ctx, "get_grades", {
    schoolyear_id: 77,
    vak: "wis",
    since: "2026-01-10",
  });
  const fdata = filtered.data as {
    items: Array<Record<string, unknown>>;
    total: number;
  };
  assert.strictEqual(fdata.total, 1);
  assert.strictEqual(fdata.items[0]["vak"], "Wiskunde");
  const overview = await executeWebTool(ctx, "get_full_grade_overview", {
    schoolyear_id: 77,
    einde: "2026-07-05",
  });
  const odata = overview.data as { vakken: Array<Record<string, unknown>> };
  const ojson = JSON.stringify(odata);
  assert.ok(!ojson.includes("9,9"), "overview leaked hidden grade");
  assert.ok(!ojson.includes("424242"));
  assert.ok(ojson.includes("8,0"));
  assert.strictEqual(odata.vakken[0]["gemiddelde"], null);
  const failClosed = await executeWebTool(
    { be, tokens: TOKENS, personId: 7, openedGradeIds: [] },
    "get_grades",
    { schoolyear_id: 77 },
  );
  const closed = failClosed.data as { items: unknown[]; hint: string };
  assert.strictEqual(closed.items.length, 0);
  assert.match(closed.hint, /verborgen cijfers/);
});

test("get_calendar_events schoolyear chunks, caches and hints when unavailable", async () => {
  const paths: string[] = [];
  const be: TierA = {
    async magister<T>(_t: SessionTokens, _m: string, path: string): Promise<T> {
      paths.push(path);
      if (path.includes("aanmeldingen")) {
        return {
          Items: [
            {
              Id: 77,
              Naam: "2025-2026",
              Begin: "2025-08-25",
              Einde: "2026-07-05",
              IsActief: true,
            },
          ],
        } as T;
      }
      if (path.includes("afspraken")) {
        return {
          Items: [
            {
              Id: 7,
              Start: "2026-01-12T08:30:00",
              Einde: "2026-01-12T09:20:00",
              Type: 13,
              Status: 2,
              Vakken: [{ Naam: "Wiskunde" }],
              Omschrijving: "Les",
              Afgerond: false,
            },
          ],
        } as T;
      }
      throw new Error(`unexpected path ${path}`);
    },
  };
  const ctx = { be, tokens: TOKENS, personId: 7 };
  const r = await executeWebTool(ctx, "get_calendar_events", {
    schoolyear_id: 77,
    limit: 10,
  });
  assert.strictEqual(r.success, true);
  const data = r.data as {
    items: Array<Record<string, unknown>>;
    meta: Record<string, unknown>;
  };
  assert.strictEqual(data.items.length, 1);
  assert.strictEqual(data.items[0]["date"], "2026-01-12");
  const chunks = data.meta["chunks"] as number;
  assert.ok(chunks >= 5, `chunks=${chunks}`);
  const before = paths.filter((p) => p.includes("afspraken")).length;
  assert.strictEqual(before, chunks);
  await executeWebTool(ctx, "get_calendar_events", {
    schoolyear_id: 77,
    limit: 10,
    offset: 0,
  });
  const after = paths.filter((p) => p.includes("afspraken")).length;
  assert.strictEqual(after, before, "calendar chunks are cached");
  const missing = await executeWebTool(ctx, "get_calendar_events", {
    schoolyear_id: 999,
  });
  const mdata = missing.data as { items: unknown[]; hint: string };
  assert.strictEqual(mdata.items.length, 0);
  assert.match(mdata.hint, /niet beschikbaar bij jouw school/);
});

test("search_calendar and search_messages return hits and searched metadata", async () => {
  const paths: string[] = [];
  const be: TierA = {
    async magister<T>(_t: SessionTokens, _m: string, path: string): Promise<T> {
      paths.push(path);
      if (path.includes("afspraken")) {
        return {
          Items: [
            {
              Id: 7,
              Start: "2026-01-12T08:30:00",
              Einde: "2026-01-12T09:20:00",
              Type: 13,
              Status: 2,
              InfoType: 2,
              Vakken: [{ Naam: "Wiskunde" }],
              Docenten: [{ Id: 9, Docentcode: "JNS", Naam: "Jan Jansen" }],
              Lokalen: [{ Naam: "A101" }],
              Omschrijving: "Wiskundetoets",
              Inhoud: null,
              Afgerond: false,
            },
          ],
        } as T;
      }
      if (path.includes("mappen/alle")) {
        return {
          Items: [
            {
              Id: 1,
              Naam: "Postvak IN",
              Links: [{ Href: "berichten/mappen/1/berichten" }],
            },
          ],
        } as T;
      }
      if (path.includes("mappen/1/berichten")) {
        return {
          Items: [
            {
              Id: 5,
              Onderwerp: "Wiskunde toets",
              Afzender: { Naam: "Mevrouw Janssen" },
              DatumVerzonden: "2026-01-11T10:00:00",
            },
          ],
        } as T;
      }
      throw new Error(`unexpected path ${path}`);
    },
  };
  const ctx = { be, tokens: TOKENS, personId: 7 };
  // Accent/case-insensitive + typo tolerance.
  const cal = await executeWebTool(ctx, "search_calendar", {
    query: "wiskuunde",
    start: "2026-01-01",
    end: "2026-01-31",
  });
  const cdata = cal.data as {
    hits: Array<Record<string, unknown>>;
    searched: Record<string, unknown>;
  };
  assert.strictEqual(cdata.hits.length, 1);
  assert.strictEqual(cdata.hits[0]["kind"], "calendar");
  assert.strictEqual(cdata.hits[0]["date"], "2026-01-12");
  assert.ok(typeof cdata.hits[0]["score"] === "number");
  assert.ok(Array.isArray(cdata.searched["sources"]));
  const cjson = JSON.stringify(cdata);
  assert.ok(!cjson.includes("Jan Jansen"), "teacher name leaked");

  const msg = await executeWebTool(ctx, "search_messages", {
    query: "wiskunde",
  });
  const mdata = msg.data as {
    hits: Array<Record<string, unknown>>;
    searched: Record<string, unknown>;
  };
  assert.strictEqual(mdata.hits.length, 1);
  assert.strictEqual(mdata.hits[0]["kind"], "message");
  assert.strictEqual(
    (mdata.searched["sources"] as Array<Record<string, unknown>>)[0][
      "server_side_search"
    ],
    true,
  );
  assert.ok(paths.some((p) => p.includes("trefwoorden=wiskunde")));
});

test("search_grades and search_everything filter hidden grades fail-closed", async () => {
  const be = fakeBe({
    aanmeldingen: {
      Items: [
        {
          Id: 77,
          Naam: "2025-2026",
          Begin: "2025-08-25",
          Einde: "2026-07-05",
          IsActief: true,
        },
      ],
    },
    cijferoverzichtvooraanmelding: {
      CijferVakken: [
        {
          Vak: { Id: 1, Omschrijving: "Wiskunde", Afkorting: "Wi" },
          Cijfers: [
            {
              CijferId: 11,
              CijferStr: "8,0",
              DatumIngevoerd: "2026-01-10",
              CijferKolom: { Titel: "Toets 1" },
            },
            {
              CijferId: 424242,
              CijferStr: "9,9",
              DatumIngevoerd: "2026-01-11",
              CijferKolom: { Titel: "Geheim" },
            },
          ],
        },
      ],
    },
    afspraken: {
      Items: [
        {
          Id: 7,
          Start: "2026-01-12T08:30:00",
          Einde: "2026-01-12T09:20:00",
          Type: 13,
          Status: 2,
          Vakken: [{ Naam: "Wiskunde" }],
          Omschrijving: "Wiskunde toets",
          Inhoud: null,
          Afgerond: false,
        },
      ],
    },
    "mappen/alle": {
      Items: [
        {
          Id: 1,
          Naam: "Postvak IN",
          Links: [{ Href: "berichten/mappen/1/berichten" }],
        },
      ],
    },
    "mappen/1/berichten": {
      Items: [
        {
          Id: 5,
          Onderwerp: "Wiskunde toets",
          Afzender: { Naam: "Janssen" },
          DatumVerzonden: "2026-01-11T10:00:00",
        },
      ],
    },
  });
  const ctx = { be, tokens: TOKENS, personId: 7, openedGradeIds: [11] };
  const sg = await executeWebTool(ctx, "search_grades", {
    vak: "wiskunde",
    schoolyear_id: 77,
    min: 7,
  });
  const sdata = sg.data as {
    hits: Array<Record<string, unknown>>;
    searched: Record<string, unknown>;
  };
  assert.strictEqual(sdata.hits.length, 1);
  assert.match(String(sdata.hits[0]["title"]), /8,0/);
  const sjson = JSON.stringify(sdata);
  assert.ok(!sjson.includes("9,9"));
  assert.ok(!sjson.includes("424242"));
  assert.strictEqual(
    (sdata.searched["sources"] as Array<Record<string, unknown>>)[0][
      "hidden_filtered"
    ],
    1,
  );

  const everything = await executeWebTool(ctx, "search_everything", {
    query: "wiskunde",
    scopes: ["calendar", "grades", "messages"],
    start: "2026-01-01",
    end: "2026-01-31",
    schoolyear_id: 77,
  });
  const edata = everything.data as {
    hits: Array<Record<string, unknown>>;
    searched: Record<string, unknown>;
  };
  const kinds = edata.hits.map((h) => h["kind"]);
  assert.ok(kinds.includes("calendar"));
  assert.ok(kinds.includes("grade"));
  assert.ok(kinds.includes("message"));
  const ejson = JSON.stringify(edata);
  assert.ok(!ejson.includes("9,9"));
  assert.ok(!ejson.includes("424242"));
  const empty = await executeWebTool(ctx, "search_everything", {
    query: "onvindbaarxyz",
    scopes: ["calendar", "grades"],
    start: "2026-01-01",
    end: "2026-01-31",
    schoolyear_id: 77,
  });
  const em = empty.data as { hits: unknown[]; hint: string };
  assert.strictEqual(em.hits.length, 0);
  assert.match(em.hint, /probeer een ruimer datumbereik/);

  const hidden = await executeWebTool(
    { be, tokens: TOKENS, personId: 7, openedGradeIds: [] },
    "search_grades",
    { vak: "wiskunde", schoolyear_id: 77 },
  );
  const hdata = hidden.data as { hits: unknown[]; hint: string };
  assert.strictEqual(hdata.hits.length, 0);
  assert.match(hdata.hint, /verborgen cijfers/);
});

test("convenience tools: day/week overview, tests, homework, subjects, teachers", async () => {
  const today = todayAmsterdam();
  const tomorrow = addDays(today, 1);
  const weekStart = startOfWeek(today);
  const be = fakeBe({
    afspraken: {
      Items: [
        {
          Id: 1,
          Start: "2026-01-12T08:30:00",
          Einde: "2026-01-12T09:20:00",
          Type: 13,
          Status: 2,
          InfoType: 1,
          Vakken: [{ Naam: "Wiskunde" }],
          Docenten: [{ Id: 1, Docentcode: "JNS", Naam: "Jan Jansen" }],
          Omschrijving: "Wiskunde les",
          Inhoud: "Lees blz 3",
          Afgerond: false,
        },
        {
          Id: 2,
          Start: "2026-01-12T10:00:00",
          Einde: "2026-01-12T10:50:00",
          Type: 13,
          Status: 2,
          InfoType: 2,
          Vakken: [{ Naam: "Frans" }],
          Docenten: [{ Id: 2, Naam: "Anna Bakker" }],
          Omschrijving: "Frans toets",
          Inhoud: null,
          Afgerond: false,
        },
        {
          Id: 3,
          Start: `${tomorrow}T08:30:00`,
          Einde: `${tomorrow}T09:20:00`,
          Type: 13,
          Status: 2,
          InfoType: 2,
          Vakken: [{ Naam: "Wiskunde" }],
          Docenten: [{ Id: 1, Docentcode: "JNS", Naam: "Jan Jansen" }],
          Omschrijving: "Wiskunde proefwerk",
          Inhoud: null,
          Afgerond: false,
        },
      ],
    },
    opdrachten: {
      Items: [
        {
          Id: 10,
          Titel: "Werkblad",
          Vak: "Wiskunde",
          InleverenVoor: "2026-01-12",
          Afgesloten: false,
          IngeleverdOp: null,
        },
        {
          Id: 11,
          Titel: "Verslag",
          Vak: "Frans",
          InleverenVoor: tomorrow,
          Afgesloten: false,
          IngeleverdOp: null,
        },
        {
          Id: 12,
          Titel: "Klaar",
          Vak: "Duits",
          InleverenVoor: tomorrow,
          Afgesloten: true,
          IngeleverdOp: null,
        },
      ],
    },
    aanmeldingen: {
      Items: [
        {
          Id: 77,
          Naam: "2026-2027",
          Begin: "2026-08-24",
          Einde: "2027-07-04",
          IsActief: true,
        },
      ],
    },
    cijferoverzichtvooraanmelding: {
      CijferVakken: [
        {
          Vak: { Id: 1, Omschrijving: "Wiskunde", Afkorting: "Wi" },
          Cijfers: [],
        },
        { Vak: { Id: 2, Omschrijving: "Frans", Afkorting: "Fa" }, Cijfers: [] },
      ],
    },
  });
  const ctx = { be, tokens: TOKENS, personId: 7 };
  const day = await executeWebTool(ctx, "get_day_overview", {
    date: "2026-01-12",
  });
  const d = day.data as Record<string, unknown>;
  assert.strictEqual(day.success, true);
  assert.strictEqual((d["lessons"] as unknown[]).length, 2);
  assert.strictEqual((d["tests"] as unknown[]).length, 1);
  assert.ok((d["homework"] as unknown[]).length >= 2);
  assert.ok(Array.isArray(d["free_slots"]));
  assert.strictEqual(
    (d["meta"] as Record<string, unknown>)["tz"],
    "Europe/Amsterdam",
  );

  const week = await executeWebTool(ctx, "get_week_overview", {
    week_start: "2026-01-12",
  });
  const w = week.data as { days: Array<Record<string, unknown>> };
  assert.strictEqual(w.days.length, 7);
  assert.strictEqual(w.days[0]["date"], "2026-01-12");
  assert.strictEqual((w.days[0]["lessons"] as unknown[]).length, 2);
  assert.ok(
    (w.days[0]["homework"] as unknown[]).some(
      (h) => (h as Record<string, unknown>)["id"] === 10,
    ),
  );

  const tests = await executeWebTool(ctx, "find_upcoming_tests", { weeks: 2 });
  const t = tests.data as { items: Array<Record<string, unknown>> };
  assert.ok(t.items.some((x) => x["omschrijving"] === "Wiskunde proefwerk"));

  const hw = await executeWebTool(ctx, "get_unfinished_homework", {});
  const h = hw.data as { items: Array<Record<string, unknown>> };
  assert.ok(h.items.some((x) => x["id"] === 11));
  assert.ok(!h.items.some((x) => x["id"] === 12));

  const subjects = await executeWebTool(ctx, "list_subjects", {});
  const names = (
    subjects.data as { items: Array<Record<string, unknown>> }
  ).items.map((x) => x["naam"]);
  assert.ok(names.includes("Wiskunde"));
  assert.ok(names.includes("Frans"));

  const teachers = await executeWebTool(ctx, "list_teachers", {});
  const tjson = JSON.stringify(teachers.data);
  assert.ok(tjson.includes("JNS"));
  assert.ok(tjson.includes("Bakker"));
  assert.ok(!tjson.includes("Jan Jansen"));
  assert.ok(!tjson.includes("Anna Bakker"));

  // Editable teacher names from userSettings.teacherAliases win over redaction.
  const originalGet = (globalThis as Record<string, any>)["localStorage"]
    .getItem;
  const originalSet = (globalThis as Record<string, any>)["localStorage"]
    .setItem;
  (globalThis as Record<string, any>)["localStorage"].getItem = (
    key: string,
  ) =>
    key === "user_settings"
      ? JSON.stringify({ teacherAliases: { "Jan Jansen": "Meneer J" } })
      : null;
  try {
    const aliased = await executeWebTool(ctx, "list_teachers", {});
    assert.ok(JSON.stringify(aliased.data).includes("Meneer J"));
  } finally {
    (globalThis as Record<string, any>)["localStorage"].getItem = originalGet;
    (globalThis as Record<string, any>)["localStorage"].setItem = originalSet;
  }
  assert.ok(weekStart <= today);
});

test("plan batch staging rejects lesson overlap before staging", async () => {
  await resetPlanStore();
  __clearPendingForTests();
  const be = fakeBe({
    afspraken: {
      Items: [
        {
          Id: 5,
          Start: "2026-09-21T08:30:00",
          Einde: "2026-09-21T09:20:00",
          Status: 1,
          Omschrijving: "Wiskunde",
        },
      ],
    },
  });
  const items = [0, 1, 2, 3].map((i) => ({
    title: `Blok ${i + 1}`,
    start: `2026-09-21T${String(8 + i).padStart(2, "0")}:45:00`,
    end: `2026-09-21T${String(8 + i).padStart(2, "0")}:55:00`,
  }));
  const r = await stagePlanAddBatch(planCtx(be), items);
  assert.strictEqual(r.success, false);
  assert.match(r.error ?? "", /ongeldige items/);
  assert.match(r.error ?? "", /item 1: Overlap met les 'Wiskunde'/);
  assert.strictEqual(__pendingForTests().size, 0);
  assert.strictEqual((await loadScheduleItems()).length, 0);
});

test("plan batch 25 items undoes as one entry even with full prior undo history", async () => {
  await resetPlanStore();
  __clearPendingForTests();
  const be = fakeBe({ afspraken: { Items: [] } });
  const ctx = planCtx(be);
  const today = todayAmsterdam();
  for (let i = 0; i < 20; i++) {
    const day = addDays(today, 10 + i);
    await createItem(be, {
      title: `Normaal ${i}`,
      start: `${day}T10:00:00`,
      end: `${day}T10:30:00`,
    });
  }
  assert.strictEqual(__undoLogForTests().length, 20);
  const items = Array.from({ length: 25 }, (_, i) => {
    const day = addDays(today, 1 + Math.floor(i / 8));
    const hour = String(8 + (i % 8)).padStart(2, "0");
    return {
      title: `Batch ${i}`,
      start: `${day}T${hour}:00:00`,
      end: `${day}T${hour}:30:00`,
    };
  });
  const staged = await stagePlanAddBatch(ctx, items);
  assert.strictEqual(staged.success, true, `stage failed: ${staged.error}`);
  const actionId = (staged.data as Record<string, unknown>)[
    "action_id"
  ] as string;
  const confirmed = (await confirmWebPendingAction(ctx, actionId)) as Record<
    string,
    unknown
  >;
  assert.strictEqual(confirmed["count"], 25);
  assert.strictEqual((await loadScheduleItems()).length, 45);
  assert.strictEqual(__undoLogForTests().length, 20);

  const undo1 = await executeWebTool(ctx, "undo_last_ai_plan_change", {});
  assert.strictEqual(undo1.success, true, `undo1 failed: ${undo1.error}`);
  const undone1 = (undo1.data as Record<string, unknown>)["undone"] as Record<
    string,
    unknown
  >;
  assert.strictEqual(undone1["op"], "plan_add_batch");
  assert.strictEqual(undone1["count"], 25);
  let stored = await loadScheduleItems();
  assert.strictEqual(stored.length, 20);
  assert.ok(stored.every((it) => it.title.startsWith("Normaal ")));

  const undo2 = await executeWebTool(ctx, "undo_last_ai_plan_change", {});
  assert.strictEqual(undo2.success, true, `undo2 failed: ${undo2.error}`);
  const undone2 = (undo2.data as Record<string, unknown>)["undone"] as Record<
    string,
    unknown
  >;
  assert.strictEqual(undone2["op"], "create_ai_schedule_item");
  stored = await loadScheduleItems();
  assert.strictEqual(stored.length, 19);
});

test("plan batch confirm failure rolls back with no partial write or undo entry", async () => {
  await resetPlanStore();
  __clearPendingForTests();
  const be = fakeBe({ afspraken: { Items: [] } });
  const ctx = planCtx(be);
  const day = addDays(todayAmsterdam(), 3);
  const items = [0, 1, 2, 3].map((i) => {
    const hour = String(8 + i).padStart(2, "0");
    return {
      title: `Batch ${i}`,
      start: `${day}T${hour}:00:00`,
      end: `${day}T${hour}:30:00`,
    };
  });
  const staged = await stagePlanAddBatch(ctx, items);
  assert.strictEqual(staged.success, true, `stage failed: ${staged.error}`);
  const actionId = (staged.data as Record<string, unknown>)[
    "action_id"
  ] as string;
  // Add a conflicting item after staging; confirm must fail atomically.
  await createItem(be, {
    title: "Bestaand",
    start: `${day}T09:15:00`,
    end: `${day}T09:45:00`,
  });
  assert.strictEqual(__undoLogForTests().length, 1);
  await assert.rejects(
    () => confirmWebPendingAction(ctx, actionId),
    /ongeldige items.*Overlap/,
  );
  const stored = await loadScheduleItems();
  assert.strictEqual(stored.length, 1);
  assert.strictEqual(stored[0].title, "Bestaand");
  assert.strictEqual(__undoLogForTests().length, 1);
});

test("plan batch lesson overlap label falls back to lesson id", async () => {
  await resetPlanStore();
  __clearPendingForTests();
  const be = fakeBe({
    afspraken: {
      Items: [
        {
          Id: 5,
          Start: "2026-09-21T08:30:00",
          Einde: "2026-09-21T09:20:00",
          Status: 1,
        },
      ],
    },
  });
  const items = [0, 1, 2, 3].map((i) => ({
    title: `Blok ${i + 1}`,
    start: `2026-09-21T${String(8 + i).padStart(2, "0")}:45:00`,
    end: `2026-09-21T${String(8 + i).padStart(2, "0")}:55:00`,
  }));
  const r = await stagePlanAddBatch(planCtx(be), items);
  assert.strictEqual(r.success, false);
  assert.match(r.error ?? "", /Overlap met les 'les 5'/);
});
