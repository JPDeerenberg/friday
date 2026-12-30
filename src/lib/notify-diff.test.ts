/**
 * Golden cases for the shared notification diff. These mirror
 * `SyncStateManager.detectChanges` + `CalendarChanges.diff` on Android.
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/notify-diff.test.ts
 */
import test from "node:test";
import assert from "node:assert";

import {
  calculateRelevanceScore,
  calendarNotificationText,
  diffNotify,
  emptyBaseline,
  isNightSleepActive,
  parseMagisterDate,
  type NotifyBaseline,
  type RawAssignment,
  type RawCalendarEvent,
  type RawGrade,
  type RawMessage,
} from "./notify-diff.ts";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function msg(id: number, subject = `onderwerp ${id}`): RawMessage {
  return {
    id,
    onderwerp: subject,
    van: { voornaam: "Test", achternaam: "Sender" },
    verzondenOp: "2026-12-06T10:00:00Z",
  };
}

function grade(id: number, value = "7,5"): RawGrade {
  return {
    CijferId: id,
    CijferStr: value,
    CijferKolom: { KolomOmschrijving: `toets ${id}` },
    Vak: { Omschrijving: "Wiskunde", Afkorting: "WI" },
  };
}

function assignment(
  id: number,
  deadline: string,
  title = `opdracht ${id}`,
): RawAssignment {
  return { Id: id, Titel: title, InleverenVoor: deadline };
}

function event(
  id: number,
  start: string,
  extra: Partial<RawCalendarEvent> = {},
): RawCalendarEvent {
  return {
    Id: id,
    Start: start,
    Einde: start.replace("T09:", "T10:"),
    Omschrijving: `les ${id}`,
    Status: 0,
    Lokatie: "A1",
    Docenten: [{ Naam: "Jansen" }],
    ...extra,
  };
}

function baselineWith(
  overrides: Partial<NotifyBaseline>,
  now = NOW - 60 * 60 * 1000,
): NotifyBaseline {
  return {
    version: 2,
    ...overrides,
    calendarSyncedAt: overrides.calendarSyncedAt ?? now,
    lastSync: now,
  };
}

test("first run records a baseline without a notification flood", () => {
  const result = diffNotify(
    null,
    {
      messages: [msg(1), msg(2)],
      grades: [grade(10)],
      assignments: [assignment(20, "2026-12-10T23:59:00Z")],
      calendar: [event(30, "2026-12-06T09:00:00Z")],
    },
    NOW,
  );
  assert.equal(result.events.length, 0);
  assert.equal(result.state.messages?.length, 2);
  assert.equal(result.state.grades?.length, 1);
  assert.equal(result.state.assignments?.length, 1);
  assert.equal(result.state.calendar?.length, 1);
  assert.equal(result.state.calendarSyncedAt, NOW);
});

test("messages: only unseen ids notify; texts match Android", () => {
  const previous = baselineWith({ messages: [msg(1), msg(2)] });
  const result = diffNotify(
    previous,
    { messages: [msg(1), msg(2), msg(3, "Roosterwijziging")] },
    NOW,
  );
  assert.equal(result.events.length, 1);
  const event = result.events[0];
  assert.equal(event.type, "message");
  assert.equal(event.page, "messages");
  assert.equal(event.title, "Nieuw bericht");
  assert.equal(event.body, "Test Sender: Roosterwijziging");

  const batch = diffNotify(
    baselineWith({ messages: [msg(1)] }),
    { messages: [msg(1), msg(2, "A"), msg(3, "B")] },
    NOW,
  );
  assert.equal(batch.events[0].title, "2 nieuwe berichten");
  assert.equal(batch.events[0].body, "Van: Test Sender en 1 andere(n)");
  assert.equal(batch.events[0].relevance, 20);
});

test("messages: sender falls back to afzender and onbekend", () => {
  const previous = baselineWith({ messages: [{ id: 1, onderwerp: "oud" }] });
  const result = diffNotify(
    previous,
    {
      messages: [
        { id: 1, onderwerp: "oud" },
        { id: 2, onderwerp: "a", afzender: { naam: "Mentor" } },
      ],
    },
    NOW,
  );
  assert.equal(result.events[0].body, "Mentor: a");
});

test("grades: only unseen ids notify; texts match Android", () => {
  const previous = baselineWith({ grades: [grade(1)] });
  const result = diffNotify(
    previous,
    { grades: [grade(1), grade(2, "9,1")] },
    NOW,
    { gradeReveal: false },
  );
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].type, "grade");
  assert.equal(result.events[0].title, "Nieuw cijfer");
  assert.equal(result.events[0].body, "Wiskunde: 9,1");

  const batch = diffNotify(
    baselineWith({ grades: [grade(1)] }),
    { grades: [grade(1), grade(2, "9,1"), grade(3, "4,0")] },
    NOW,
    { gradeReveal: false },
  );
  assert.equal(batch.events[0].title, "2 nieuwe cijfers");
  assert.equal(batch.events[0].body, "Laatste: Wiskunde (9,1)");
});

test("grades without CijferId use the same identity fallback as Android", () => {
  const fallback = {
    CijferStr: "9,1",
    CijferKolom: { KolomOmschrijving: "toets 2" },
    Vak: { Omschrijving: "Wiskunde", Afkorting: "WI" },
    DatumIngevoerd: "2026-12-06",
  };
  const previous = baselineWith({ grades: [grade(1)] });
  const first = diffNotify(previous, { grades: [grade(1), fallback] }, NOW);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].type, "grade");
  assert.equal(first.events[0].id, "k:Wiskunde|toets 2|2026-12-06");
  assert.equal(first.events[0].body, "Open Friday om je cijfer te bekijken");
  assert.deepEqual(first.state.grades, [
    { CijferId: 1 },
    { Key: "k:Wiskunde|toets 2|2026-12-06" },
  ]);

  // Same identity on the next run, even if the grade value changed.
  const second = diffNotify(
    first.state,
    { grades: [grade(1), { ...fallback, CijferStr: "9,5" }] },
    NOW + 1000,
  );
  assert.equal(second.events.length, 0);
  assert.deepEqual(second.state.grades, first.state.grades);
});

test("grades without CijferId fall back to vakNaam and omschrijving", () => {
  const fallback = {
    CijferId: 0,
    CijferStr: "6,0",
    vakNaam: "Frans",
    omschrijving: "mondeling",
    DatumIngevoerd: "2026-12-06",
  };
  const result = diffNotify(
    baselineWith({ grades: [] }),
    { grades: [fallback] },
    NOW,
    { gradeReveal: false },
  );
  assert.equal(result.events[0].id, "k:Frans|mondeling|2026-12-06");
  assert.equal(result.events[0].body, "Frans: 6,0");
  assert.deepEqual(result.state.grades, [
    { Key: "k:Frans|mondeling|2026-12-06" },
  ]);
});

test("v1 state seeds only the grade baseline silently on migration", () => {
  const previous = baselineWith({
    version: 1,
    messages: [msg(1)],
    grades: [grade(1)],
  });
  const fallback = {
    CijferStr: "9,1",
    CijferKolom: { KolomOmschrijving: "toets 3" },
    Vak: { Omschrijving: "Wiskunde" },
    DatumIngevoerd: "2026-12-06",
  };
  const migrated = diffNotify(
    previous,
    {
      messages: [msg(1), msg(2, "Nieuw")],
      grades: [grade(1), grade(2), fallback],
    },
    NOW,
  );
  assert.equal(migrated.state.version, 2);
  assert.equal(migrated.events.length, 1);
  assert.equal(migrated.events[0].type, "message");
  assert.deepEqual(migrated.state.grades, [
    { CijferId: 1 },
    { CijferId: 2 },
    { Key: "k:Wiskunde|toets 3|2026-12-06" },
  ]);

  const next = diffNotify(
    migrated.state,
    {
      messages: [msg(1), msg(2, "Nieuw")],
      grades: [grade(1), grade(2), fallback],
    },
    NOW + 1000,
  );
  assert.equal(next.events.length, 0);

  const newFallback = {
    ...fallback,
    CijferKolom: { KolomOmschrijving: "toets 4" },
  };
  const afterMigration = diffNotify(
    migrated.state,
    {
      grades: [grade(1), grade(2), fallback, newFallback],
    },
    NOW + 1000,
  );
  assert.equal(afterMigration.events.length, 1);
  assert.equal(afterMigration.events[0].id, "k:Wiskunde|toets 4|2026-12-06");
});

test("assignments: a new item notifies once and is marked as seen", () => {
  const previous = baselineWith({
    assignments: [assignment(1, "2026-12-10T23:59:00Z")],
  });
  const current = [
    assignment(1, "2026-12-10T23:59:00Z"),
    assignment(2, "2026-12-20T23:59:00Z", "Werkstuk"),
  ];
  const first = diffNotify(previous, { assignments: current }, NOW);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].type, "deadline");
  assert.equal(first.events[0].body, "Nieuwe opdracht: Werkstuk");
  assert.ok(first.state.notifiedDeadlines?.["2"]);

  const second = diffNotify(first.state, { assignments: current }, NOW + 1000);
  assert.equal(second.events.length, 0);
});

test("assignments: deadline within 24h notifies once, outside does not", () => {
  const soon = new Date(NOW + 5 * 60 * 60 * 1000).toISOString();
  const current = [assignment(1, soon, "Huiswerk")];
  const previous = baselineWith({ assignments: current });
  const first = diffNotify(previous, { assignments: current }, NOW);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].title, "Deadline over 5 uur");
  assert.equal(first.events[0].body, "Deadline nabij: Huiswerk");

  const second = diffNotify(first.state, { assignments: current }, NOW + 1000);
  assert.equal(second.events.length, 0);

  const far = [
    assignment(1, new Date(NOW + 30 * 60 * 60 * 1000).toISOString()),
  ];
  const farResult = diffNotify(
    baselineWith({ assignments: far }),
    { assignments: far },
    NOW,
  );
  assert.equal(farResult.events.length, 0);
});

test("assignments: malformed deadline is skipped without crashing", () => {
  const current = [assignment(1, "geen-datum")];
  const result = diffNotify(
    baselineWith({ assignments: current }),
    { assignments: current },
    NOW,
  );
  assert.equal(result.events.length, 0);
});

test("calendar: new, removed, cancelled, moved, room and teacher changes", () => {
  const previous = baselineWith({
    calendar: [
      event(1, "2026-12-06T09:00:00Z"),
      event(2, "2026-12-06T09:00:00Z", { Omschrijving: "verplaatst" }),
      event(3, "2026-12-06T09:00:00Z", {
        Omschrijving: "lokaal",
        Lokatie: "A1",
      }),
      event(4, "2026-12-06T09:00:00Z", {
        Omschrijving: "docent",
        Docenten: [{ Naam: "Jansen" }],
      }),
      event(5, "2026-12-06T09:00:00Z", { Omschrijving: "vervalt" }),
      event(6, "2026-12-07T09:00:00Z", { Omschrijving: "verwijderd" }),
      event(8, "2026-12-06T09:00:00Z", {
        Omschrijving: "al vervallen",
        Status: 4,
      }),
    ],
  });
  const current = [
    event(1, "2026-12-06T09:00:00Z"),
    event(2, "2026-12-06T10:00:00Z", { Omschrijving: "verplaatst" }),
    event(3, "2026-12-06T09:00:00Z", {
      Omschrijving: "lokaal",
      Lokatie: "B2",
    }),
    event(4, "2026-12-06T09:00:00Z", {
      Omschrijving: "docent",
      Docenten: [{ Naam: "De Vries" }],
    }),
    event(5, "2026-12-06T09:00:00Z", {
      Omschrijving: "vervalt",
      Status: 4,
    }),
    event(7, "2026-12-06T14:00:00Z", { Omschrijving: "nieuw" }),
    event(8, "2026-12-06T09:00:00Z", {
      Omschrijving: "al vervallen",
      Status: 4,
    }),
  ];

  const result = diffNotify(previous, { calendar: current }, NOW);
  assert.equal(result.events.length, 1);
  const cal = result.events[0];
  assert.equal(cal.type, "calendar");
  assert.equal(cal.title, "6 agendawijzigingen");
  const byId = new Map((cal.changes ?? []).map((c) => [c.id, c]));
  assert.deepEqual(byId.get(1), undefined);
  assert.deepEqual(byId.get(2)?.kinds, ["moved"]);
  assert.deepEqual(byId.get(3)?.kinds, ["room"]);
  assert.deepEqual(byId.get(4)?.kinds, ["teacher"]);
  assert.deepEqual(byId.get(5)?.kinds, ["cancelled"]);
  assert.deepEqual(byId.get(6)?.kinds, ["removed"]);
  assert.deepEqual(byId.get(7)?.kinds, ["new"]);
  assert.deepEqual(byId.get(8), undefined);
});

test("calendar: midnight window only compares the overlapping day", () => {
  const previousSync = Date.UTC(2026, 11, 5, 22, 55); // 23:55 Amsterdam
  const midnightNow = Date.UTC(2026, 11, 5, 23, 5); // 00:05 Amsterdam, next day
  const previous = baselineWith(
    {
      calendar: [event(1, "2026-12-06T09:00:00Z", { Omschrijving: "vandaag" })],
    },
    previousSync,
  );
  const current = [
    event(1, "2026-12-06T09:00:00Z", { Omschrijving: "vandaag" }),
    event(2, "2026-12-07T09:00:00Z", { Omschrijving: "morgen nieuw" }),
    event(3, "2026-12-06T11:00:00Z", { Omschrijving: "vandaag nieuw" }),
  ];
  const result = diffNotify(previous, { calendar: current }, midnightNow);
  const ids = (result.events[0]?.changes ?? []).map((c) => c.id).sort();
  assert.deepEqual(ids, [3]);
});

test("calendar: a failed section keeps its baseline", () => {
  const previous = baselineWith({
    messages: [msg(1)],
    grades: [grade(1)],
    calendar: [event(1, "2026-12-06T09:00:00Z")],
  });
  const result = diffNotify(
    previous,
    {
      messages: null,
      grades: null,
      calendar: null,
    },
    NOW,
  );
  assert.equal(result.events.length, 0);
  assert.deepEqual(result.state.messages, previous.messages);
  assert.deepEqual(result.state.grades, previous.grades);
  assert.deepEqual(result.state.calendar, previous.calendar);
  assert.equal(result.state.calendarSyncedAt, previous.calendarSyncedAt);
});

test("calendar: malformed dates and ids do not throw", () => {
  const previous = baselineWith({
    calendar: [
      { Id: 1, Start: "kapot", Einde: "ook kapot", Omschrijving: "x" },
      { Id: 0, Start: "2026-12-06T09:00:00Z", Omschrijving: "geen id" },
    ],
  });
  const current = [
    { Id: 1, Start: "kapot", Einde: "ook kapot", Omschrijving: "x" },
    { Id: 2, Start: "2026-12-06T09:00:00Z", Omschrijving: "geldig" },
  ];
  const result = diffNotify(previous, { calendar: current }, NOW);
  assert.equal(result.events.length, 1);
  assert.deepEqual(
    (result.events[0].changes ?? []).map((c) => c.id),
    [2],
  );
});

test("an empty successful list replaces the baseline", () => {
  const previous = baselineWith({ messages: [msg(1)] });
  const empty = diffNotify(previous, { messages: [] }, NOW);
  assert.equal(empty.events.length, 0);
  assert.deepEqual(empty.state.messages, []);

  const later = diffNotify(empty.state, { messages: [msg(2)] }, NOW + 1000);
  assert.equal(later.events.length, 1);
  assert.equal(later.events[0].id, "2");
});

test("a partial first run records only the fetched sections", () => {
  const result = diffNotify(
    null,
    { messages: null, grades: [grade(1)], assignments: null, calendar: null },
    NOW,
  );
  assert.equal(result.events.length, 0);
  assert.deepEqual(result.state.messages, undefined);
  // Persisted baseline strips grade values/course detail (N-10).
  assert.deepEqual(result.state.grades, [{ CijferId: 1 }]);
  assert.equal(result.state.calendarSyncedAt, undefined);
});

test("night sleep wraps across midnight (22 → 7)", () => {
  for (const hour of [22, 23, 0, 3, 6]) {
    assert.equal(isNightSleepActive(true, 22, 7, hour), true, `hour ${hour}`);
  }
  for (const hour of [7, 12, 21]) {
    assert.equal(isNightSleepActive(true, 22, 7, hour), false, `hour ${hour}`);
  }
  assert.equal(isNightSleepActive(false, 22, 7, 23), false);
  assert.equal(isNightSleepActive(true, 8, 17, 9), true);
  assert.equal(isNightSleepActive(true, 8, 17, 18), false);
});

test("calendar notification text matches Android", () => {
  assert.equal(
    calendarNotificationText([
      {
        id: 1,
        title: "Nederlands",
        start: "",
        end: "",
        kinds: ["cancelled"],
      },
    ]).body,
    "Nederlands vervalt",
  );
  assert.equal(
    calendarNotificationText([
      { id: 1, title: "A", start: "", end: "", kinds: ["new"] },
      { id: 2, title: "B", start: "", end: "", kinds: ["room"] },
    ]).title,
    "2 agendawijzigingen",
  );
});

test("relevance score is the Android port", () => {
  assert.equal(calculateRelevanceScore(1, 1, 1, 1), 50);
  assert.equal(calculateRelevanceScore(10, 10, 10, 10), 100);
  assert.equal(calculateRelevanceScore(0, 0, 0, 0), 0);
});

test("parseMagisterDate handles fractions, Z and offsets", () => {
  assert.equal(
    parseMagisterDate("2026-12-06T17:00:00.0000000Z"),
    Date.UTC(2026, 11, 6, 17, 0, 0),
  );
  assert.equal(
    parseMagisterDate("2026-12-06T18:00:00+01:00"),
    Date.UTC(2026, 11, 6, 17, 0, 0),
  );
  assert.equal(parseMagisterDate("nope"), null);
  assert.equal(parseMagisterDate(""), null);
});

test("emptyBaseline is a valid first-run state", () => {
  const state = emptyBaseline(NOW);
  assert.equal(state.version, 2);
  assert.deepEqual(state.notifiedDeadlines, {});
  assert.equal(state.lastSync, NOW);
  assert.ok(NOW > 0);
  assert.ok(DAY > 0);
});
