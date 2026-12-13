/**
 * Tests for plan-ics.ts (Phase 4 wiring).
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/plan-ics.test.ts
 */
import test from "node:test";
import assert from "node:assert";

import {
  escapeIcsText,
  foldIcsLine,
  formatIcsUtc,
  itemsToIcs,
} from "./plan-ics.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";

const STAMP = new Date(Date.UTC(2026, 8, 8, 4, 0, 0)); // 2026-09-08T04:00:00Z

function item(overrides: Partial<AiScheduleItem> = {}): AiScheduleItem {
  return {
    id: "auto-study-42-0",
    title: "Leren voor Proefwerk Wiskunde",
    description: null,
    item_type: "study_block",
    start: "2026-09-10T15:00:00Z",
    end: "2026-09-10T15:45:00Z",
    status: "planned",
    urgency: 3,
    related_assignment_id: null,
    related_calendar_event_id: 42,
    related_subject: "Wiskunde",
    estimated_minutes: 45,
    duration_source: "ai_estimated",
    source: "auto",
    created_at: "2026-09-08T04:00:00Z",
    updated_at: "2026-09-08T04:00:00Z",
    completed_at: null,
    ...overrides,
  };
}

// ─── Escaping ──────────────────────────────────────────────────────────────

test("escapeIcsText escapes backslash, semicolon, comma and newlines", () => {
  assert.strictEqual(escapeIcsText("a;b,c\\d"), "a\\;b\\,c\\\\d");
  assert.strictEqual(escapeIcsText("regel1\nregel2"), "regel1\\nregel2");
  assert.strictEqual(escapeIcsText("a\r\nb\rc"), "a\\nb\\nc");
  assert.strictEqual(escapeIcsText("gewoon"), "gewoon");
});

// ─── Dates ─────────────────────────────────────────────────────────────────

test("formatIcsUtc formats UTC basic timestamps", () => {
  assert.strictEqual(
    formatIcsUtc(new Date(Date.UTC(2026, 0, 5, 9, 5, 3))),
    "20260105T090503Z",
  );
});

test("itemsToIcs emits UTC DTSTART/DTEND from offset-bearing ISO", () => {
  const ics = itemsToIcs(
    [
      item({
        start: "2026-09-10T17:00:00+02:00",
        end: "2026-09-10T17:45:00+02:00",
      }),
    ],
    undefined,
    STAMP,
  );
  assert.ok(ics.includes("DTSTART:20260910T150000Z\r\n"), ics);
  assert.ok(ics.includes("DTEND:20260910T154500Z\r\n"), ics);
  assert.ok(ics.includes("DTSTAMP:20260908T040000Z\r\n"), ics);
});

test("itemsToIcs treats naive ISO as local wall time (instant preserved)", () => {
  const naive = "2026-09-10T15:00:00";
  const withZ = "2026-09-10T15:00:00Z";
  const local = itemsToIcs(
    [item({ start: naive, end: "2026-09-10T15:45:00" })],
    undefined,
    STAMP,
  );
  const utc = itemsToIcs(
    [item({ start: withZ, end: "2026-09-10T15:45:00Z" })],
    undefined,
    STAMP,
  );
  // Local parsing: the instant equals Date(naive) in this timezone — and
  // must differ from the UTC reading unless the TZ offset happens to be 0.
  const expected = formatIcsUtc(new Date(naive));
  assert.ok(local.includes(`DTSTART:${expected}\r\n`), local);
  assert.ok(utc.includes("DTSTART:20260910T150000Z\r\n"), utc);
});

test("itemsToIcs skips invalid or inverted items", () => {
  const ics = itemsToIcs(
    [
      item({ id: "bad-1", start: "geen-datum", end: "2026-09-10T15:45:00Z" }),
      item({
        id: "bad-2",
        start: "2026-09-10T16:00:00Z",
        end: "2026-09-10T15:00:00Z",
      }),
      item({
        id: "bad-3",
        start: "2026-09-10T15:00:00Z",
        end: "2026-09-10T15:00:00Z",
      }),
      item({ id: "good" }),
    ],
    undefined,
    STAMP,
  );
  assert.ok(!ics.includes("bad-1"), ics);
  assert.ok(!ics.includes("bad-2"), ics);
  assert.ok(!ics.includes("bad-3"), ics);
  assert.ok(ics.includes("UID:good@friday\r\n"), ics);
});

// ─── Structure ─────────────────────────────────────────────────────────────

test("itemsToIcs builds a complete CRLF VCALENDAR with escaped fields", () => {
  const ics = itemsToIcs(
    [
      item({
        title: "Leren; hoofdstuk 1, deel A\\B",
        description: "Regel 1\nRegel 2",
      }),
    ],
    undefined,
    STAMP,
  );
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"), ics);
  assert.ok(ics.includes("PRODID:-//Friday//Friday's Plan//NL\r\n"), ics);
  assert.ok(ics.includes("CALSCALE:GREGORIAN\r\nMETHOD:PUBLISH\r\n"), ics);
  assert.ok(ics.includes("UID:auto-study-42-0@friday\r\n"), ics);
  assert.ok(
    ics.includes("SUMMARY:Leren\\; hoofdstuk 1\\, deel A\\\\B\r\n"),
    ics,
  );
  assert.ok(ics.includes("DESCRIPTION:Regel 1\\nRegel 2\r\n"), ics);
  assert.ok(ics.includes("LOCATION:Wiskunde\r\n"), ics);
  assert.ok(ics.endsWith("END:VEVENT\r\nEND:VCALENDAR\r\n"), ics);
  // No bare LF anywhere: every line ends CRLF.
  assert.ok(!/[^\r]\n/.test(ics), "bare LF found");
});

test("itemsToIcs omits empty DESCRIPTION/LOCATION", () => {
  const ics = itemsToIcs(
    [item({ description: "  ", related_subject: null })],
    undefined,
    STAMP,
  );
  assert.ok(!ics.includes("DESCRIPTION:"), ics);
  assert.ok(!ics.includes("LOCATION:"), ics);
});

test("itemsToIcs with no items is a valid empty calendar", () => {
  const ics = itemsToIcs([], undefined, STAMP);
  assert.strictEqual(
    ics,
    "BEGIN:VCALENDAR\r\n" +
      "VERSION:2.0\r\n" +
      "PRODID:-//Friday//Friday's Plan//NL\r\n" +
      "CALSCALE:GREGORIAN\r\n" +
      "METHOD:PUBLISH\r\n" +
      "END:VCALENDAR\r\n",
  );
  assert.ok(!ics.includes("VEVENT"), ics);
});

test("itemsToIcs honours a custom PRODID and falls back on blank", () => {
  assert.ok(
    itemsToIcs([], "-//X//Y//Z", STAMP).includes("PRODID:-//X//Y//Z\r\n"),
  );
  assert.ok(
    itemsToIcs([], "  ", STAMP).includes(
      "PRODID:-//Friday//Friday's Plan//NL\r\n",
    ),
  );
});

test("itemsToIcs sanitizes UID ids (controls stripped, fallback for empty)", () => {
  const ics = itemsToIcs(
    [item({ id: "a\nb\rc" }), item({ id: "  " })],
    undefined,
    STAMP,
  );
  assert.ok(ics.includes("UID:abc@friday\r\n"), ics);
  assert.ok(ics.includes("UID:item-1@friday\r\n"), ics);
});

// ─── Folding ───────────────────────────────────────────────────────────────

test("foldIcsLine leaves short lines untouched", () => {
  assert.strictEqual(foldIcsLine("SUMMARY:Kort"), "SUMMARY:Kort");
  assert.strictEqual(foldIcsLine("x".repeat(75)), "x".repeat(75));
});

test("foldIcsLine folds at 75 octets with space continuations", () => {
  const folded = foldIcsLine("SUMMARY:" + "x".repeat(100));
  const parts = folded.split("\r\n");
  assert.strictEqual(parts.length, 2);
  assert.strictEqual(new TextEncoder().encode(parts[0]).length, 75);
  assert.ok(parts[1].startsWith(" "), parts[1]);
  assert.ok(new TextEncoder().encode(parts[1]).length <= 75);
  // Unfolding restores the original line.
  assert.strictEqual(
    folded.replace(/\r\n /g, ""),
    "SUMMARY:" + "x".repeat(100),
  );
});

test("foldIcsLine never splits a multi-byte character", () => {
  const line = "SUMMARY:" + "é".repeat(60); // 2 bytes each
  const folded = foldIcsLine(line);
  for (const part of folded.split("\r\n")) {
    assert.ok(new TextEncoder().encode(part).length <= 75, part);
  }
  assert.strictEqual(folded.replace(/\r\n /g, ""), line);
});

test("itemsToIcs folds long summaries within the octet limit", () => {
  const ics = itemsToIcs(
    [item({ title: "Leren ".repeat(30) })],
    undefined,
    STAMP,
  );
  for (const line of ics.split("\r\n")) {
    assert.ok(new TextEncoder().encode(line).length <= 75, line);
  }
});
