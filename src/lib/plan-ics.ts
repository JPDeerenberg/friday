/**
 * Minimal RFC 5545 (.ics) export for plan items (Phase 4 wiring).
 *
 * Pure: no stores, no Tauri, no DOM — the caller downloads the returned
 * string (Blob + <a download> in the UI). Times are emitted in UTC
 * (`DTSTART:20260908T130000Z`): item ISO strings may be naive local wall
 * time or offset-bearing; `Date` parsing resolves both to an instant,
 * which is unambiguous for calendar imports. Items with unparseable
 * dates or `end <= start` are skipped.
 */

import type { AiScheduleItem } from "./ai-schedule-types.ts";

export const DEFAULT_ICS_PRODID = "-//Friday//Friday's Plan//NL";

const CRLF = "\r\n";

/** Escape an RFC 5545 TEXT value (SUMMARY/DESCRIPTION/LOCATION). */
export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

/** Format an instant as a UTC basic timestamp (`20260908T130000Z`). */
export function formatIcsUtc(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `T${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`
  );
}

function parseInstant(iso: string): Date | null {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function sanitizeUidId(id: string, fallback: string): string {
  const clean = id
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || fallback;
}

/**
 * Fold one content line to the RFC 5545 75-octet limit (continuation
 * lines start with a space, which counts towards their budget). Folds
 * between code points, never inside a multi-byte character.
 */
export function foldIcsLine(line: string): string {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let budget = 75;
  for (const ch of line) {
    const bytes = encoder.encode(ch).length;
    if (currentBytes + bytes > budget && current) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
      budget = 74; // continuation lines carry a leading space
    }
    current += ch;
    currentBytes += bytes;
  }
  chunks.push(current);
  return chunks.join(CRLF + " ");
}

/**
 * Serialize plan items to a complete VCALENDAR string (CRLF line endings,
 * trailing CRLF). `prodId` defaults to {@link DEFAULT_ICS_PRODID};
 * `dtstamp` defaults to now (injectable for tests).
 */
export function itemsToIcs(
  items: readonly AiScheduleItem[],
  prodId: string = DEFAULT_ICS_PRODID,
  dtstamp: Date = new Date(),
): string {
  const stamp = formatIcsUtc(dtstamp);
  const prod = prodId.replace(/[\r\n]/g, " ").trim() || DEFAULT_ICS_PRODID;
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${prod}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
  ];
  items.forEach((item, index) => {
    const start = parseInstant(item.start);
    const end = parseInstant(item.end);
    if (!start || !end || end <= start) return;
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${sanitizeUidId(item.id, `item-${index}`)}@friday`);
    lines.push(`DTSTAMP:${stamp}`);
    lines.push(`DTSTART:${formatIcsUtc(start)}`);
    lines.push(`DTEND:${formatIcsUtc(end)}`);
    lines.push(`SUMMARY:${escapeIcsText(item.title ?? "")}`);
    const description = (item.description ?? "").trim();
    if (description) lines.push(`DESCRIPTION:${escapeIcsText(description)}`);
    const subject = (item.related_subject ?? "").trim();
    if (subject) lines.push(`LOCATION:${escapeIcsText(subject)}`);
    lines.push("END:VEVENT");
  });
  lines.push("END:VCALENDAR");
  return lines.map(foldIcsLine).join(CRLF) + CRLF;
}
