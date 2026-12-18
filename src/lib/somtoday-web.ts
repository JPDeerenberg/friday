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
export const SOMTODAY_WEB_CLIENT_ID = "somtoday-leerling-web";
export const SOMTODAY_WEB_REDIRECT_URI =
  "https://leerling.somtoday.nl/oauth/callback";
export const SOMTODAY_AUTHORIZE_URL =
  "https://inloggen.somtoday.nl/oauth2/authorize";
export const SOMTODAY_WEB_CLAIMS =
  '{"id_token":{"given_name":null,"leerlingen":null,"orgname":null,"affiliation":{"values":["student","parent/guardian"]}}}';
export const SOMTODAY_SSO_ATTEMPT_KEY = "friday-somtoday-sso-attempt";
export const SOMTODAY_SSO_TTL_MS = 15 * 60 * 1000;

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

// ------------------------------------------------------------------ web SSO

export interface SomtodaySsoAttempt {
  schoolUuid: string;
  schoolName: string;
  verifier: string;
  state: string;
  createdAt: number;
}

export interface SomtodaySsoStart {
  attempt: SomtodaySsoAttempt;
  url: string;
}

export interface SomtodaySsoCallbackParams {
  code: string;
  state: string;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function randomBase64Url(byteLength: number): string {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.getRandomValues) {
    throw new Error("Veilige willekeurige getallen zijn niet beschikbaar.");
  }
  const bytes = new Uint8Array(byteLength);
  cryptoApi.getRandomValues(bytes);
  return base64Url(bytes);
}

/** RFC 7636 verifier (43-128 unreserved chars); 48 random bytes => 64 chars. */
export function createSomtodaySsoVerifier(): string {
  return randomBase64Url(48);
}

export async function somtodaySsoCodeChallenge(
  verifier: string,
): Promise<string> {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle) {
    throw new Error("PKCE is niet beschikbaar in deze browser.");
  }
  const digest = await cryptoApi.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64Url(new Uint8Array(digest));
}

/** Authorize URL for the public web learner client, returning the code in #. */
export function buildSomtodayWebSsoUrl(options: {
  schoolUuid: string;
  state: string;
  codeChallenge: string;
  authorizeUrl?: string;
}): string {
  const url = new URL(options.authorizeUrl ?? SOMTODAY_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", SOMTODAY_WEB_CLIENT_ID);
  url.searchParams.set("redirect_uri", SOMTODAY_WEB_REDIRECT_URI);
  url.searchParams.set("scope", "openid");
  url.searchParams.set("code_challenge", options.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", options.state);
  url.searchParams.set("response_mode", "fragment");
  url.searchParams.set("tenant_uuid", options.schoolUuid.trim());
  url.searchParams.set("claims", SOMTODAY_WEB_CLAIMS);
  return url.toString();
}

export async function createSomtodaySsoStart(
  schoolUuid: string,
  schoolName: string,
  now = Date.now(),
  authorizeUrl = SOMTODAY_AUTHORIZE_URL,
): Promise<SomtodaySsoStart> {
  const trimmedUuid = schoolUuid.trim();
  if (!trimmedUuid) throw new Error("Kies eerst je school.");
  const verifier = createSomtodaySsoVerifier();
  const codeChallenge = await somtodaySsoCodeChallenge(verifier);
  const state = randomBase64Url(24);
  return {
    attempt: {
      schoolUuid: trimmedUuid,
      schoolName,
      verifier,
      state,
      createdAt: now,
    },
    url: buildSomtodayWebSsoUrl({
      schoolUuid: trimmedUuid,
      state,
      codeChallenge,
      authorizeUrl,
    }),
  };
}

function ssoStorage(): Storage | null {
  try {
    const storage = (globalThis as unknown as { sessionStorage?: Storage })
      .sessionStorage;
    return storage ?? null;
  } catch {
    return null;
  }
}

function isSomtodaySsoAttempt(value: unknown): value is SomtodaySsoAttempt {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["schoolUuid"] === "string" &&
    record["schoolUuid"].trim().length > 0 &&
    typeof record["schoolName"] === "string" &&
    typeof record["verifier"] === "string" &&
    record["verifier"].length >= 43 &&
    typeof record["state"] === "string" &&
    record["state"].trim().length > 0 &&
    typeof record["createdAt"] === "number" &&
    Number.isFinite(record["createdAt"])
  );
}

export function saveSomtodaySsoAttempt(attempt: SomtodaySsoAttempt): void {
  const storage = ssoStorage();
  if (!storage) return;
  try {
    storage.setItem(SOMTODAY_SSO_ATTEMPT_KEY, JSON.stringify(attempt));
  } catch {
    // Storage can be unavailable (private mode); the in-memory flow still works.
  }
}

export function loadSomtodaySsoAttempt(
  now = Date.now(),
): SomtodaySsoAttempt | null {
  const storage = ssoStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(SOMTODAY_SSO_ATTEMPT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      !isSomtodaySsoAttempt(parsed) ||
      now - parsed.createdAt > SOMTODAY_SSO_TTL_MS ||
      parsed.createdAt > now + 60_000
    ) {
      storage.removeItem(SOMTODAY_SSO_ATTEMPT_KEY);
      return null;
    }
    return parsed;
  } catch {
    try {
      storage.removeItem(SOMTODAY_SSO_ATTEMPT_KEY);
    } catch {}
    return null;
  }
}

export function clearSomtodaySsoAttempt(): void {
  const storage = ssoStorage();
  if (!storage) return;
  try {
    storage.removeItem(SOMTODAY_SSO_ATTEMPT_KEY);
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Parse the URL copied from Somtoday's callback tab. Accepts the full HTTPS
 * URL or just `#code=...&state=...`. The authorization code normally lives in
 * the fragment (response_mode=fragment), which Somtoday's own page does not
 * strip. Error messages never echo the pasted URL/code.
 */
export function parseSomtodaySsoCallback(
  input: string,
  expectedState?: string,
): SomtodaySsoCallbackParams {
  const raw = String(input ?? "")
    .trim()
    .replace(/\s+/g, "");
  if (!raw) {
    throw new Error("Plak de link uit de adresbalk van het Somtoday-tabblad.");
  }
  let candidate = raw;
  if (candidate.startsWith("#") || candidate.startsWith("?")) {
    candidate = SOMTODAY_WEB_REDIRECT_URI + candidate;
  } else if (/^leerling\.somtoday\.nl\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error("Dit is geen geldige Somtoday-link.");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "leerling.somtoday.nl" ||
    url.pathname.replace(/\/+$/, "") !== "/oauth/callback"
  ) {
    throw new Error(
      "Dit is geen Somtoday-loginlink. Kopieer de volledige link uit de adresbalk.",
    );
  }
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
  const pick = (key: string): string | null =>
    hashParams.get(key) ?? url.searchParams.get(key);
  const oauthError = pick("error");
  if (oauthError && oauthError.trim()) {
    const safe =
      oauthError.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64) || "error";
    throw new Error(`Somtoday-login is geweigerd (${safe}).`);
  }
  const code = pick("code")?.trim() ?? "";
  const state = pick("state")?.trim() ?? "";
  if (!code) {
    throw new Error(
      "De link bevat geen inlogcode. Kopieer de volledige link uit de adresbalk (met #code=...).",
    );
  }
  if (!state) {
    throw new Error(
      "De link bevat geen controlecode. Open de Somtoday-login opnieuw en kopieer de volledige link.",
    );
  }
  if (expectedState !== undefined && state !== expectedState) {
    throw new Error(
      "Deze link hoort niet bij de huidige inlogpoging. Klik op 'Nieuwe loginlink' en probeer het opnieuw.",
    );
  }
  return { code, state };
}
