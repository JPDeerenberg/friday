/**
 * Argument repair before a tool call executes (Phase 3, T3.7).
 *
 * Small models send `"5"` for numbers, `"True"` for booleans, `01-12-2026`
 * or "morgen" for dates, and misspell tool names. Repairing here keeps the
 * turn alive instead of failing on a schema mismatch.
 *
 * Mirrors `src-tauri/src/ai/args.rs`.
 */

import {
  addDays,
  isValidDateStr,
  todayAmsterdam,
  weekdayIndex,
} from "./ai-time.ts";

export interface RepairedArgs {
  ok: boolean;
  args: Record<string, unknown>;
  /** Dutch instruction for the model when repair failed. */
  error?: string;
  /** Exact call shape that would work next time. */
  example?: Record<string, unknown>;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  januari: 1,
  feb: 2,
  februari: 2,
  mrt: 3,
  maart: 3,
  mar: 3,
  apr: 4,
  april: 4,
  mei: 5,
  may: 5,
  jun: 6,
  juni: 6,
  jul: 7,
  juli: 7,
  aug: 8,
  augustus: 8,
  sep: 9,
  sept: 9,
  september: 9,
  okt: 10,
  oktober: 10,
  oct: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const WEEKDAYS: Record<string, number> = {
  maandag: 1,
  dinsdag: 2,
  woensdag: 3,
  donderdag: 4,
  vrijdag: 5,
  zaterdag: 6,
  zondag: 7,
};

const DATE_KEYS =
  /^(date|datum|start|end|eind|van|tot|deadline|when|day|dag)$/i;
const TIME_KEYS = /^(time|tijd|starttijd|eindtijd|when)$/i;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Accepts ISO, 01-12-2026, "1 dec", "morgen", "maandag". */
export function parseDateInput(
  value: string,
  today: string = todayAmsterdam(),
): string | null {
  const s = value.trim().toLowerCase();
  if (isValidDateStr(s)) return s;

  const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
  if (dmy) {
    const iso = `${dmy[3]}-${pad(Number(dmy[2]))}-${pad(Number(dmy[1]))}`;
    return isValidDateStr(iso) ? iso : null;
  }

  if (s === "vandaag" || s === "today") return today;
  if (s === "morgen" || s === "tomorrow") return addDays(today, 1);
  if (s === "overmorgen") return addDays(today, 2);
  if (s === "gisteren" || s === "yesterday") return addDays(today, -1);

  if (WEEKDAYS[s] !== undefined) {
    const target = WEEKDAYS[s];
    const current = weekdayIndex(today);
    let delta = (target - current + 7) % 7;
    if (delta === 0) delta = 7;
    return addDays(today, delta);
  }

  const dm = /^(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?$/.exec(s);
  if (dm) {
    const month = MONTHS[dm[2]];
    if (!month) return null;
    const day = Number(dm[1]);
    let year = dm[3] ? Number(dm[3]) : Number(today.slice(0, 4));
    let iso = `${year}-${pad(month)}-${pad(day)}`;
    if (!isValidDateStr(iso)) return null;
    if (!dm[3] && iso < today) {
      year += 1;
      iso = `${year}-${pad(month)}-${pad(day)}`;
    }
    return isValidDateStr(iso) ? iso : null;
  }
  return null;
}

/** Accepts 16:00, 16.00, 16u, "4 uur 's middags". */
export function parseTimeInput(value: string): string | null {
  const s = value.trim().toLowerCase();
  const hm = /^(\d{1,2})[:.u](\d{2})$/.exec(s);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    return h <= 23 && m <= 59 ? `${pad(h)}:${pad(m)}` : null;
  }
  const hourOnly = /^(\d{1,2})\s*u(?:ur)?(?:\s*(.*))?$/.exec(s);
  if (hourOnly) {
    let h = Number(hourOnly[1]);
    const rest = hourOnly[2] ?? "";
    const pm = /middag|avond|pm/.test(rest);
    const am = /ochtend|nacht|am/.test(rest);
    if (pm && h < 12) h += 12;
    if (am && h === 12) h = 0;
    return h <= 23 ? `${pad(h)}:00` : null;
  }
  return null;
}

function coerceScalar(
  value: unknown,
  schema: Record<string, unknown> | undefined,
): unknown {
  if (schema?.["enum"] && Array.isArray(schema["enum"])) {
    const opts = schema["enum"] as unknown[];
    if (opts.includes(value)) return value;
    if (typeof value === "string") {
      const hit = opts.find(
        (o) => typeof o === "string" && o.toLowerCase() === value.toLowerCase(),
      );
      if (hit !== undefined) return hit;
    }
  }
  if (typeof value === "string") {
    const s = value.trim();
    const type = schema?.["type"];
    if (type === "integer" || type === "number") {
      const n = Number(s.replace(",", "."));
      if (Number.isFinite(n)) return n;
    }
    if (type === "boolean") {
      if (/^(true|ja|1)$/i.test(s)) return true;
      if (/^(false|nee|0)$/i.test(s)) return false;
    }
    if (type === "array" || type === "object") {
      try {
        return JSON.parse(s);
      } catch {
        return value;
      }
    }
    return s;
  }
  return value;
}

/**
 * Repair one call. Unknown dates/times keep their original value when the
 * model may have meant something the app cannot infer; enums and scalars are
 * coerced from their schema.
 */
export function repairToolArgs(
  args: Record<string, unknown>,
  schema?: unknown,
  today: string = todayAmsterdam(),
): RepairedArgs {
  const props =
    (schema as { properties?: Record<string, Record<string, unknown>> })
      ?.properties ?? {};
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(args)) {
    let value = coerceScalar(raw, props[key]);
    if (typeof value === "string") {
      if (DATE_KEYS.test(key)) {
        const parsed = parseDateInput(value, today);
        if (parsed) value = parsed;
      } else if (TIME_KEYS.test(key)) {
        const parsed = parseTimeInput(value);
        if (parsed) value = parsed;
      }
    }
    out[key] = value;
  }
  return { ok: true, args: out };
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(
        dp[j] + 1,
        dp[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return dp[b.length];
}

/** Fix `get_calender_events` → `get_calendar_events` (distance ≤ 2). */
export function resolveToolName(
  name: string,
  known: string[],
): { name: string; corrected: boolean } | null {
  const lowered = name.toLowerCase();
  const exact = known.find((k) => k.toLowerCase() === lowered);
  if (exact) return { name: exact, corrected: exact !== name };
  let best: string | null = null;
  let bestDist = 3;
  for (const candidate of known) {
    const d = editDistance(lowered, candidate.toLowerCase());
    if (d < bestDist) {
      best = candidate;
      bestDist = d;
    }
  }
  return best && bestDist <= 2 ? { name: best, corrected: true } : null;
}

/** Dutch hint for an invalid call; the loop appends tool-specific context. */
export function toolRepairHint(tool: string, error: string): string {
  return `De aanroep van ${tool} klopte niet: ${error}. Probeer het opnieuw met geldige argumenten; raad geen id's.`;
}
