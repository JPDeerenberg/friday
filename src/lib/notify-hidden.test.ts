/**
 * Hidden-grade safety for notification diffing (N-3): while gradeReveal is on
 * an unrevealed grade must never leak its value or unrevealed course/column
 * detail into title, body, event payload or persisted seen-state. School-hidden
 * grade ids stay in the baseline for 10 days so a returning grade is not
 * announced twice.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { diffNotify, type NotifyBaseline } from "./notify-diff.ts";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const VALUE_SENTINEL = "SENTINEL-GRADE-9,87";
const COURSE_SENTINEL = "SENTINEL-COURSE";
const COLUMN_SENTINEL = "SENTINEL-COLUMN";

function sentinelGrade(id: number) {
  return {
    CijferId: id,
    CijferStr: VALUE_SENTINEL,
    CijferKolom: { KolomOmschrijving: COLUMN_SENTINEL },
    Vak: { Omschrijving: COURSE_SENTINEL, Afkorting: "SC" },
  };
}

function baseline(overrides: Partial<NotifyBaseline>): NotifyBaseline {
  return {
    version: 2,
    calendarSyncedAt: NOW - 3600_000,
    lastSync: NOW - 3600_000,
    ...overrides,
  };
}

function assertNoSentinels(payload: unknown) {
  const text = JSON.stringify(payload);
  for (const sentinel of [VALUE_SENTINEL, COURSE_SENTINEL, COLUMN_SENTINEL]) {
    assert.ok(!text.includes(sentinel), `leaked ${sentinel}: ${text}`);
  }
}

test("unrevealed grade (default options) carries no value or detail", () => {
  const result = diffNotify(
    baseline({ grades: [{ CijferId: 1 }] }),
    { grades: [{ CijferId: 1 }, sentinelGrade(2)] },
    NOW,
  );
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].title, "Nieuw cijfer");
  assert.equal(result.events[0].body, "Open Friday om je cijfer te bekijken");
  assertNoSentinels(result.events);
  // Persisted state keeps only grade ids, never values/course/column.
  assert.deepEqual(result.state.grades, [{ CijferId: 1 }, { CijferId: 2 }]);
  assertNoSentinels(result.state);
});

test("gradeReveal on with empty/irrelevant opened set stays value-less", () => {
  for (const openedGradeIds of [[], [1], [999], ["not-a-number"]]) {
    const result = diffNotify(
      baseline({ grades: [{ CijferId: 1 }] }),
      { grades: [{ CijferId: 1 }, sentinelGrade(2)] },
      NOW,
      { gradeReveal: true, openedGradeIds },
    );
    assert.equal(result.events[0].body, "Open Friday om je cijfer te bekijken");
    assertNoSentinels(result);
  }
});

test("batch of hidden grades hides value and course detail too", () => {
  const result = diffNotify(
    baseline({ grades: [{ CijferId: 1 }] }),
    { grades: [{ CijferId: 1 }, sentinelGrade(2), sentinelGrade(3)] },
    NOW,
    { gradeReveal: true, openedGradeIds: [2] },
  );
  assert.equal(result.events[0].title, "2 nieuwe cijfers");
  // First new grade (id 2) is opened; existing semantics show only it, but
  // unopened id 3 must not be in the event at all.
  assert.ok(result.events[0].body.includes(VALUE_SENTINEL));
  assert.ok(result.events[0].body.includes(COURSE_SENTINEL));
  // Now the first new grade is unopened -> zero detail.
  const hidden = diffNotify(
    baseline({ grades: [{ CijferId: 1 }] }),
    { grades: [{ CijferId: 1 }, sentinelGrade(2), sentinelGrade(3)] },
    NOW,
    { gradeReveal: true, openedGradeIds: [3] },
  );
  assert.equal(hidden.events[0].title, "2 nieuwe cijfers");
  assert.equal(
    hidden.events[0].body,
    "Open Friday om je nieuwe cijfers te bekijken",
  );
  assertNoSentinels(hidden.events);
});

test("opened grade or reveal-off shows the value", () => {
  const opened = diffNotify(
    baseline({ grades: [{ CijferId: 1 }] }),
    { grades: [{ CijferId: 1 }, sentinelGrade(2)] },
    NOW,
    { gradeReveal: true, openedGradeIds: [2] },
  );
  assert.equal(opened.events[0].body, `${COURSE_SENTINEL}: ${VALUE_SENTINEL}`);
  const revealOff = diffNotify(
    baseline({ grades: [{ CijferId: 1 }] }),
    { grades: [{ CijferId: 1 }, sentinelGrade(2)] },
    NOW,
    { gradeReveal: false },
  );
  assert.equal(
    revealOff.events[0].body,
    `${COURSE_SENTINEL}: ${VALUE_SENTINEL}`,
  );
});

test("school-hidden grade returning within 10 days never duplicates", () => {
  const first = diffNotify(
    baseline({ grades: [{ CijferId: 1 }] }),
    { grades: [] },
    NOW,
  );
  assert.equal(first.events.length, 0);
  assert.deepEqual(first.state.grades, []);
  assert.deepEqual(first.state.missingGrades, { "1": NOW });

  // Still hidden: marker age is preserved, no new notification.
  const stillHidden = diffNotify(first.state, { grades: [] }, NOW + DAY);
  assert.equal(stillHidden.events.length, 0);
  assert.deepEqual(stillHidden.state.missingGrades, { "1": NOW });

  // Comes back: not a new grade, marker cleared, value-less state.
  const returned = diffNotify(
    stillHidden.state,
    { grades: [sentinelGrade(1)] },
    NOW + DAY + 1000,
    { gradeReveal: true, openedGradeIds: [] },
  );
  assert.equal(returned.events.length, 0);
  assert.deepEqual(returned.state.grades, [{ CijferId: 1 }]);
  assert.equal(returned.state.missingGrades, undefined);
  assertNoSentinels(returned);
});

test("missing grade marker expires after 10 days and prunes", () => {
  const first = diffNotify(
    baseline({ grades: [{ CijferId: 1 }] }),
    { grades: [] },
    NOW,
  );
  const kept = diffNotify(first.state, { grades: [] }, NOW + 10 * DAY);
  assert.deepEqual(kept.state.missingGrades, { "1": NOW });
  const expired = diffNotify(kept.state, { grades: [] }, NOW + 10 * DAY + 1);
  assert.equal(expired.state.missingGrades, undefined);
  // Once forgotten, a later return counts as new (and stays value-less).
  const reAdded = diffNotify(
    expired.state,
    { grades: [sentinelGrade(1)] },
    NOW + 10 * DAY + 2,
    { gradeReveal: true, openedGradeIds: [] },
  );
  assert.equal(reAdded.events.length, 1);
  assert.equal(reAdded.events[0].body, "Open Friday om je cijfer te bekijken");
  assertNoSentinels(reAdded.events);
});

test("first run with hidden grades is silent and stores ids only", () => {
  const result = diffNotify(null, { grades: [sentinelGrade(5)] }, NOW, {
    gradeReveal: false,
  });
  assert.equal(result.events.length, 0);
  assert.deepEqual(result.state.grades, [{ CijferId: 5 }]);
  assertNoSentinels(result);
});

test("unrevealed fallback grade hides value and ignores numeric opened ids", () => {
  const valueSentinel = "SENTINEL-FALLBACK-8,76";
  const fallback = {
    CijferStr: valueSentinel,
    CijferKolom: { KolomOmschrijving: "toets 2" },
    Vak: { Omschrijving: "Wiskunde" },
    DatumIngevoerd: "2026-12-06",
  };
  const hidden = diffNotify(
    baseline({ grades: [] }),
    { grades: [fallback] },
    NOW,
    { gradeReveal: true, openedGradeIds: [2] },
  );
  assert.equal(hidden.events.length, 1);
  assert.equal(hidden.events[0].body, "Open Friday om je cijfer te bekijken");
  assert.ok(!JSON.stringify(hidden).includes(valueSentinel));
  assert.deepEqual(hidden.state.grades, [
    { Key: "k:Wiskunde|toets 2|2026-12-06" },
  ]);
  const revealed = diffNotify(
    hidden.state,
    { grades: [fallback] },
    NOW + 1000,
    { gradeReveal: false },
  );
  assert.equal(revealed.events.length, 0);
});
