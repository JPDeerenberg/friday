/**
 * Widget snapshot: the hard invariant is that an unrevealed grade's value
 * never reaches the (lock-screen) widget JSON, and the blob always stays
 * under the 50 KB ceiling with per-section caps.
 *
 * Plain Node test, like grade-reveal.test.ts — widget-snapshot.ts is pure
 * with zero imports, so no test-hooks shim is needed.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  buildWidgetSnapshot,
  serializeWidgetSnapshot,
  MAX_WIDGET_ITEMS_PER_SECTION,
  MAX_WIDGET_SNAPSHOT_BYTES,
  WIDGET_SNAPSHOT_VERSION,
  type WidgetSnapshotInput,
} from "./widget-snapshot.ts";

const NOW = new Date(2026, 10, 9, 10, 0, 0);
const at = (h: number, m = 0, dayOffset = 0) =>
  new Date(2026, 10, 9 + dayOffset, h, m, 0).toISOString();

function lesson(id: number, startH: number) {
  return {
    Id: id,
    Start: at(startH),
    Einde: at(startH, 50),
    LesuurVan: id,
    Vakken: [{ Id: 1, Naam: `Vak${id}` }],
    Lokalen: [{ Naam: `L${id}` }],
    Docenten: [{ Naam: "J. Jansen" }],
  };
}

function base(over: Partial<WidgetSnapshotInput> = {}): WidgetSnapshotInput {
  return { now: NOW, ...over };
}

test("hidden grade value never appears in the serialized snapshot", () => {
  const snap = buildWidgetSnapshot(
    base({
      showGradesInWidgets: true,
      openedGradeIds: [2],
      grades: [
        {
          CijferId: 1,
          CijferStr: "UNIQUEHIDDEN713",
          Vak: { Omschrijving: "Wiskunde" },
          DatumIngevoerd: at(9),
        },
        {
          CijferId: 2,
          CijferStr: "7,5",
          Vak: { Omschrijving: "Nederlands" },
          DatumIngevoerd: at(8),
        },
      ],
    }),
  );
  const json = serializeWidgetSnapshot(snap);
  assert.ok(!json.includes("UNIQUEHIDDEN713"), "unrevealed grade value leaked");
  assert.equal(snap.grades.length, 1);
  assert.equal(snap.grades[0].id, 2);
  assert.equal(snap.grades[0].value, "7,5");
  assert.equal(snap.grades[0].subject, "Nederlands");
});

test("opt-in off means no grades, even for opened ids", () => {
  const snap = buildWidgetSnapshot(
    base({
      showGradesInWidgets: false,
      openedGradeIds: [1],
      grades: [
        { CijferId: 1, CijferStr: "9,1", Vak: { Omschrijving: "Wiskunde" } },
      ],
    }),
  );
  assert.deepEqual(snap.grades, []);
  assert.ok(!serializeWidgetSnapshot(snap).includes("9,1"));
});

test("fail closed: opt-in on but no opened set means no grades", () => {
  for (const openedGradeIds of [
    undefined,
    null,
    [],
    new Set<number>(),
  ] as const) {
    const snap = buildWidgetSnapshot(
      base({
        showGradesInWidgets: true,
        openedGradeIds,
        grades: [
          { CijferId: 1, CijferStr: "9,1", Vak: { Omschrijving: "Wiskunde" } },
        ],
      }),
    );
    assert.deepEqual(snap.grades, []);
  }
});

test("whitelist only: secret/token/body-shaped extra fields are stripped", () => {
  const poisoned = {
    CijferId: 7,
    CijferStr: "8,0",
    Vak: { Omschrijving: "Scheikunde" },
    DatumIngevoerd: at(9),
    token: "TOPSECRETTOKEN",
    accessToken: "ACCESSTOKENSECRET",
    Inhoud: "MESSAGEBODYSECRET",
    inhoud: "MESSAGEBODYSECRET2",
    Omschrijving: "should-not-appear-as-subject",
  };
  const snap = buildWidgetSnapshot(
    base({
      showGradesInWidgets: true,
      openedGradeIds: [7],
      grades: [poisoned as never],
      nextLessons: [
        {
          ...lesson(1, 11),
          token: "LESSONTOKENSECRET",
          Inhoud: "LESSONBODYSECRET",
        } as never,
      ],
      // Top-level junk must not be accepted either.
      ...({ token: "TOPLEVELSECRET", messageBody: "TOPLEVELBODY" } as Record<string, string>),
    } as unknown as WidgetSnapshotInput),
  );
  const json = serializeWidgetSnapshot(snap);
  for (const leak of [
    "TOPSECRETTOKEN",
    "ACCESSTOKENSECRET",
    "MESSAGEBODYSECRET",
    "LESSONTOKENSECRET",
    "LESSONBODYSECRET",
    "TOPLEVELSECRET",
    "TOPLEVELBODY",
  ]) {
    assert.ok(!json.includes(leak), `leaked: ${leak}`);
  }
  assert.equal(snap.grades[0].value, "8,0");
});

test("sections are capped at 10 and sorted", () => {
  const lessons = Array.from({ length: 25 }, (_, i) =>
    lesson(i + 1, 8 + (i % 8)),
  );
  // Shuffled input must come out chronological.
  const snap = buildWidgetSnapshot(
    base({
      nextLessons: [...lessons].reverse(),
      todayTests: Array.from({ length: 25 }, (_, i) => ({
        title: `Toets ${i}`,
        Start: at(8 + (i % 8)),
      })),
      homeworkDue: Array.from({ length: 25 }, (_, i) => ({
        Titel: `Huiswerk ${i}`,
        InleverenVoor: at(23, 59, i % 3),
      })),
      todosDue: Array.from({ length: 25 }, (_, i) => ({
        title: `Todo ${i}`,
        due: `2026-11-${String(10 + (i % 5)).padStart(2, "0")}`,
      })),
      showGradesInWidgets: true,
      openedGradeIds: Array.from({ length: 25 }, (_, i) => i + 1),
      grades: Array.from({ length: 25 }, (_, i) => ({
        CijferId: i + 1,
        CijferStr: "6,5",
        Vak: { Omschrijving: `Vak${i}` },
        DatumIngevoerd: at(9, i),
      })),
    }),
  );
  for (const section of [
    snap.nextLessons,
    snap.todayTests,
    snap.homeworkDue,
    snap.todosDue,
    snap.grades,
  ]) {
    assert.equal(section.length, MAX_WIDGET_ITEMS_PER_SECTION);
  }
  const starts = snap.nextLessons.map((l) => l.start!);
  assert.deepEqual([...starts].sort(), starts);
  // Grades: newest first.
  const dates = snap.grades.map((g) => g.date!);
  assert.deepEqual([...dates].sort().reverse(), dates);
});

test("serialized size stays under 50 KB even with huge, numerous inputs", () => {
  const huge = "x".repeat(5_000);
  const snap = buildWidgetSnapshot(
    base({
      nextLessons: Array.from({ length: 100 }, (_, i) => ({
        ...lesson(i + 1, 11),
        Vakken: [{ Id: 1, Naam: huge }],
      })),
      homeworkDue: Array.from({ length: 100 }, () => ({
        Titel: huge,
        InleverenVoor: at(23),
      })),
      todosDue: Array.from({ length: 100 }, () => ({ title: huge })),
      showGradesInWidgets: true,
      openedGradeIds: [1],
      grades: [{ CijferId: 1, CijferStr: huge, Vak: { Omschrijving: huge } }],
    }),
  );
  const json = serializeWidgetSnapshot(snap);
  const bytes = new TextEncoder().encode(json).length;
  assert.ok(bytes < 50_000, `snapshot too big: ${bytes}`);
  assert.ok(bytes <= MAX_WIDGET_SNAPSHOT_BYTES);
  assert.ok(!json.includes(huge));
});

test("schema basics: version, generatedAt, level/xp sanitizing", () => {
  const snap = buildWidgetSnapshot(base({ level: 3, xp: 1234.9 }));
  assert.equal(snap.version, WIDGET_SNAPSHOT_VERSION);
  assert.equal(snap.generatedAt, NOW.toISOString());
  assert.equal(snap.level, 3);
  assert.equal(snap.xp, 1234);
  assert.deepEqual(snap.nextLessons, []);
  assert.equal(snap.nextPlanBlock, null);

  const bad = buildWidgetSnapshot(base({ level: -1, xp: Number.NaN }));
  assert.equal(bad.level, null);
  assert.equal(bad.xp, null);
});

test("nextPlanBlock passes through whitelisted; completed is dropped", () => {
  const snap = buildWidgetSnapshot(
    base({
      nextPlanBlock: {
        id: "p1",
        title: "Wiskunde hoofdstuk 4",
        item_type: "study_block",
        start: at(16),
        end: at(16, 45),
        status: "planned",
        description: "description must be stripped",
      } as never,
    }),
  );
  assert.deepEqual(snap.nextPlanBlock, {
    title: "Wiskunde hoofdstuk 4",
    itemType: "study_block",
    start: at(16),
    end: at(16, 45),
  });

  const done = buildWidgetSnapshot(
    base({
      nextPlanBlock: { title: "Klaar", status: "completed", start: at(16) },
    }),
  );
  assert.equal(done.nextPlanBlock, null);
});

test("Magister shapes map to clean entries; done todos are dropped", () => {
  const snap = buildWidgetSnapshot(
    base({
      nextLessons: [lesson(4, 11)],
      homeworkDue: [
        {
          Id: 9,
          Titel: "Opgave 12",
          Vak: "wi",
          InleverenVoor: at(23, 59),
          Omschrijving: "BODY",
        },
      ],
      todosDue: [
        {
          id: "t1",
          title: "Boek terugbrengen",
          due: "2026-11-10",
          done: false,
        },
        { id: "t2", title: "Al gedaan", due: "2026-11-10", done: true },
      ],
    }),
  );
  assert.equal(snap.nextLessons[0].subject, "Vak4");
  assert.equal(snap.nextLessons[0].room, "L4");
  assert.equal(snap.nextLessons[0].lessonHour, 4);
  assert.equal(snap.homeworkDue[0].title, "Opgave 12");
  assert.equal(snap.homeworkDue[0].subject, "wi");
  assert.deepEqual(
    snap.todosDue.map((t) => t.title),
    ["Boek terugbrengen"],
  );
});
