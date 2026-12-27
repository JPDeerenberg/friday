/**
 * Pure helpers for the Magister web school picker. The web-api proxies
 * Magister's live tenant search and returns `{ schools: [{ id, name }] }`.
 */

export const MAGISTER_SCHOOL_QUERY_MIN = 3;

export interface MagisterSchool {
  id: string;
  name: string;
}

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Parse `{ schools: [{ id, name }] }` (or a raw array). */
export function normalizeMagisterSchools(raw: unknown): MagisterSchool[] {
  const root = raw as { schools?: unknown } | unknown[] | null | undefined;
  const list = Array.isArray(root)
    ? root
    : root && typeof root === "object"
      ? (root as { schools?: unknown }).schools
      : undefined;
  if (!Array.isArray(list)) return [];
  const out: MagisterSchool[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = stringValue(record["id"]);
    const name = stringValue(record["name"]);
    if (!id || !name) continue;
    // Different display names may share one tenant id; keep both like
    // Magister's own picker does.
    const key = `${id}\u0000${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, name });
  }
  return out;
}

/** Magister only searches from 3 characters (trimmed) onward. */
export function magisterSchoolQueryReady(query: string): boolean {
  return query.trim().length >= MAGISTER_SCHOOL_QUERY_MIN;
}

/** User-facing text for a school search error (server message first). */
export function formatMagisterSchoolError(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  if (typeof error === "string" && error.trim()) return error.trim();
  return "Scholen ophalen mislukt. Probeer het opnieuw.";
}
