/**
 * Local calendar-date and wall-clock helpers (F13).
 *
 * Magister agenda values and AI plan fields are local wall-clock strings
 * (`yyyy-MM-dd` / `yyyy-MM-ddTHH:mm:ss`) without a timezone. Deriving them with
 * `Date#toISOString()` converts to UTC first and shifts the day backwards
 * around local midnight (for example 00:00 in Europe/Amsterdam becomes the
 * previous day). Use these helpers for local fields; when "today" means the
 * Amsterdam calendar day, use `todayAmsterdam()` from `ai-time.ts`.
 */
import { addDays as addCalendarDays, isValidDateStr } from "./ai-time.ts";

function pad2(n: number): string {
  return `${n}`.padStart(2, "0");
}

/** Calendar date `yyyy-MM-dd` from the Date's local fields. */
export function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local wall-clock ISO without timezone: `yyyy-MM-ddTHH:mm:ss`. */
export function localIsoNoTz(d: Date): string {
  return `${localDateKey(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/**
 * Parse a `yyyy-MM-dd` calendar date to local noon. Noon avoids DST gaps and
 * overlap edges (which happen around 02:00–03:00) shifting the day.
 */
export function parseLocalDate(key: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m || !isValidDateStr(key)) {
    throw new Error(`local-date: expected yyyy-MM-dd, got "${key}"`);
  }
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
}

/**
 * Shift a Date by whole days in local time (preserves wall-clock time).
 */
export function addDays(date: Date, days: number): Date;
/**
 * Shift a `yyyy-MM-dd` calendar date by whole days (timezone-neutral, same as
 * `addDays` in `ai-time.ts`).
 */
export function addDays(key: string, days: number): string;
export function addDays(value: Date | string, days: number): Date | string {
  if (typeof value === "string") return addCalendarDays(value, days);
  const out = new Date(value);
  out.setDate(out.getDate() + days);
  return out;
}
