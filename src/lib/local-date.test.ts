/**
 * Unit tests for local calendar/wall-clock helpers (F13).
 *
 * Run under the TZ matrix (`pnpm test:tz`) to prove that a Date at local
 * midnight always maps back to that same local day, including Amsterdam,
 * UTC, America/Los_Angeles and Pacific/Auckland.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  addDays,
  localDateKey,
  localIsoNoTz,
  parseLocalDate,
} from "./local-date.ts";

test("localDateKey keeps the local calendar day at local midnight", () => {
  const midnight = new Date(2026, 11, 15, 0, 0, 0, 0);
  assert.equal(localDateKey(midnight), "2026-12-15");
  assert.equal(localDateKey(new Date(2026, 0, 1, 0, 0, 0, 0)), "2026-01-01");
  assert.equal(
    localDateKey(new Date(2026, 0, 9, 23, 59, 59, 999)),
    "2026-01-09",
  );
  assert.equal(localDateKey(new Date(2026, 8, 5, 23, 30, 0, 0)), "2026-09-05");
});

test("localIsoNoTz formats local wall-clock fields without a timezone", () => {
  assert.equal(
    localIsoNoTz(new Date(2026, 11, 15, 0, 0, 0, 0)),
    "2026-12-15T00:00:00",
  );
  assert.equal(
    localIsoNoTz(new Date(2026, 2, 9, 8, 5, 7, 999)),
    "2026-03-09T08:05:07",
  );
  // Wall-clock strings compare chronologically within the same local timeline.
  const morning = localIsoNoTz(new Date(2026, 11, 15, 9, 0, 0));
  const evening = localIsoNoTz(new Date(2026, 11, 15, 20, 30, 0));
  assert.ok(morning < evening);
});

test("parseLocalDate returns local noon and round-trips", () => {
  for (const key of ["2026-12-15", "2026-03-29", "2026-10-25", "2024-02-29"]) {
    const d = parseLocalDate(key);
    assert.equal(d.getHours(), 12);
    assert.equal(d.getMinutes(), 0);
    assert.equal(d.getSeconds(), 0);
    assert.equal(localDateKey(d), key);
  }
});

test("parseLocalDate rejects malformed and impossible dates", () => {
  assert.throws(() => parseLocalDate("2026-13-01"));
  assert.throws(() => parseLocalDate("2026-02-30"));
  assert.throws(() => parseLocalDate("15-12-2026"));
  assert.throws(() => parseLocalDate("volgende week"));
});

test("addDays shifts Date objects in local time across DST and boundaries", () => {
  const noon = new Date(2026, 2, 28, 12, 15, 30);
  const afterSpring = addDays(noon, 2);
  assert.equal(localDateKey(afterSpring), "2026-03-30");
  assert.equal(afterSpring.getHours(), 12);
  assert.equal(afterSpring.getMinutes(), 15);
  assert.equal(afterSpring.getSeconds(), 30);

  const localMidnight = new Date(2026, 11, 31, 0, 0, 0);
  assert.equal(localDateKey(addDays(localMidnight, 1)), "2027-01-01");
  assert.equal(localDateKey(addDays(localMidnight, -31)), "2026-11-30");
  assert.equal(localDateKey(addDays(new Date(2024, 1, 28), 1)), "2024-02-29");
});

test("addDays shifts yyyy-MM-dd keys timezone-neutrally", () => {
  assert.equal(addDays("2026-12-15", 1), "2026-12-16");
  assert.equal(addDays("2026-12-15", -1), "2026-12-14");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-01-01", -1), "2025-12-31");
  assert.equal(addDays("2024-02-28", 1), "2024-02-29");
  assert.equal(addDays("2026-10-25", 1), "2026-10-26");
});

test("local midnight never rolls back to the previous UTC day", () => {
  // Regression for F13: a UTC date slice of toISOString() returned the
  // previous day for a local-midnight Date in positive offsets (e.g. Amsterdam).
  const selected = new Date(2026, 11, 15);
  assert.equal(localDateKey(selected), "2026-12-15");
  const parsed = parseLocalDate("2026-12-15");
  assert.equal(localDateKey(parsed), "2026-12-15");
});
