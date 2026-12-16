/**
 * Pure Somtoday web-session helpers (Stage 3): school list parsing/search and
 * normalization of the camelCase token responses returned by
 * `POST /api/somtoday/login` and `POST /api/somtoday/refresh`.
 *
 * Secret-free by construction: only the browser-needed token fields and
 * non-secret metadata are kept; the server never returns `id_token`/password.
 */

import type { SessionTokens } from "./backend.ts";

export const SOMTODAY_NATIVE_CLIENT_ID = "somtoday-leerling-native";

export interface SomtodaySchool {
  uuid: string;
  naam: string;
  plaats: string;
}

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Numeric person id when the Somtoday student id is purely digits. */
export function studentIdToPersonId(
  studentId: string | null | undefined,
): number | null {
  const trimmed = typeof studentId === "string" ? studentId.trim() : "";
  if (!/^\d+$/.test(trimmed)) return null;
  const numeric = Number(trimmed);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null;
}

/** Parse `{ schools: [{ uuid, naam, plaats }] }` (or a raw array). */
export function normalizeSomtodaySchools(raw: unknown): SomtodaySchool[] {
  const root = raw as { schools?: unknown } | unknown[] | null | undefined;
  const list = Array.isArray(root)
    ? root
    : root && typeof root === "object"
      ? (root as { schools?: unknown }).schools
      : undefined;
  if (!Array.isArray(list)) return [];
  const out: SomtodaySchool[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const uuid = stringValue(record["uuid"]);
    const naam = stringValue(record["naam"]);
    if (!uuid || !naam || seen.has(uuid)) continue;
    seen.add(uuid);
    out.push({
      uuid,
      naam,
      plaats: stringValue(record["plaats"]) ?? "",
    });
  }
  return out;
}

/**
 * Case-insensitive filter on school name and place. All whitespace-separated
 * terms must match the combined `naam plaats` text, so `"vwo amsterdam"`
 * narrows down usefully.
 */
export function filterSomtodaySchools(
  schools: SomtodaySchool[],
  query: string,
): SomtodaySchool[] {
  const normalized = String(query ?? "")
    .trim()
    .toLocaleLowerCase("nl");
  if (!normalized) return schools;
  const terms = normalized.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return schools;
  return schools.filter((school) => {
    const haystack = `${school.naam} ${school.plaats}`
      .toLocaleLowerCase("nl")
      .trim();
    return terms.every((term) => haystack.includes(term));
  });
}

/**
 * Parse the login/refresh response:
 * `{ tokens: { accessToken, refreshToken, expiresAt, apiBaseUrl, clientId,
 * tenantUuid?, schoolName?, studentId? }, schoolName?, studentId? }`.
 * On refresh, omitted/null metadata is inherited from `previous` (Magister
 * refreshes also preserve browser-held metadata like personId).
 */
export function parseSomtodaySessionTokens(
  raw: unknown,
  previous?: SessionTokens | null,
): SessionTokens | null {
  if (!raw || typeof raw !== "object") return null;
  const top = raw as Record<string, unknown>;
  const tokenValue = top["tokens"];
  if (!tokenValue || typeof tokenValue !== "object") return null;
  const tokens = tokenValue as Record<string, unknown>;

  const accessToken = stringValue(tokens["accessToken"]);
  const refreshToken =
    stringValue(tokens["refreshToken"]) ??
    stringValue(previous?.refreshToken) ??
    null;
  const expiresAt = stringValue(tokens["expiresAt"]);
  if (!accessToken || !refreshToken || !expiresAt) return null;

  const apiBaseUrl =
    stringValue(tokens["apiBaseUrl"]) ??
    stringValue(previous?.apiBaseUrl) ??
    stringValue(previous?.apiEndpoint);
  if (!apiBaseUrl) return null;

  const clientId =
    stringValue(tokens["clientId"]) ??
    stringValue(previous?.clientId) ??
    SOMTODAY_NATIVE_CLIENT_ID;
  const tenantUuid =
    stringValue(tokens["tenantUuid"]) ??
    stringValue(previous?.tenantUuid ?? null);
  const schoolName =
    stringValue(tokens["schoolName"]) ??
    stringValue(top["schoolName"]) ??
    stringValue(previous?.schoolName ?? null);
  const studentId =
    stringValue(tokens["studentId"]) ??
    stringValue(top["studentId"]) ??
    stringValue(previous?.studentId ?? null);
  const personId = studentIdToPersonId(studentId) ?? previous?.personId ?? null;

  return {
    accessToken,
    refreshToken,
    expiresAt,
    apiEndpoint: apiBaseUrl,
    apiBaseUrl,
    clientId,
    tenantUuid,
    schoolName,
    studentId,
    personId,
    provider: "somtoday",
  };
}

/** User-facing text for a Somtoday web login error (server message verbatim). */
export function formatSomtodayWebError(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  if (typeof error === "string" && error.trim()) return error.trim();
  return "Somtoday-login is mislukt. Probeer het opnieuw.";
}
