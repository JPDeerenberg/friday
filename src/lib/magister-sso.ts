/**
 * Magister web SSO helpers: PKCE start (same authorize URL as the Rust
 * `AuthFlow::generate_login_url(None, None)`), parsing of the pasted
 * `m6loapp://` callback and local helper-script generation.
 *
 * Secret-free by construction: errors never echo the pasted URL, code,
 * state or verifier.
 */

import MAGISTER_SSO_HELPER_CMD from "./sso-helper/friday-sso-login.cmd?raw";
import MAGISTER_SSO_HELPER_COMMAND from "./sso-helper/friday-sso-login.command?raw";
import MAGISTER_SSO_HELPER_SH from "./sso-helper/friday-sso-login.sh?raw";

export const MAGISTER_SSO_ATTEMPT_KEY = "friday-magister-sso-attempt";
export const MAGISTER_SSO_TTL_MS = 15 * 60 * 1000;

export interface MagisterSsoAttempt {
  verifier: string;
  state: string;
  nonce: string;
  createdAt: number;
}

export interface MagisterSsoStart {
  attempt: MagisterSsoAttempt;
  url: string;
}

export type MagisterSsoHelperKind = "cmd" | "sh" | "command";

export const MAGISTER_SSO_HELPER_FILENAMES: Record<
  MagisterSsoHelperKind,
  string
> = {
  cmd: "friday-sso-login.cmd",
  sh: "friday-sso-login.sh",
  command: "friday-sso-login.command",
};

const RANDOM_ALPHABET =
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

function randomAlphanumeric(length: number): string {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.getRandomValues) {
    throw new Error("Veilige willekeurige getallen zijn niet beschikbaar.");
  }
  const limit = 256 - (256 % RANDOM_ALPHABET.length);
  let out = "";
  while (out.length < length) {
    const bytes = new Uint8Array(Math.max(16, length - out.length));
    cryptoApi.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= limit) continue;
      out += RANDOM_ALPHABET[byte % RANDOM_ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function ssoCodeChallenge(verifier: string): Promise<string> {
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

export async function createMagisterSsoStart(
  now = Date.now(),
): Promise<MagisterSsoStart> {
  const verifier = randomAlphanumeric(64);
  const state = randomAlphanumeric(50);
  const nonce = randomAlphanumeric(32);
  const codeChallenge = await ssoCodeChallenge(verifier);
  // Kept as an exact string (not URLSearchParams) so it byte-matches Rust.
  const url =
    "https://accounts.magister.net/connect/authorize" +
    "?client_id=M6LOAPP" +
    "&redirect_uri=m6loapp%3A%2F%2Foauth2redirect%2F" +
    "&scope=openid%20profile%20offline_access%20magister.mobile%20magister.ecs" +
    "&response_type=code%20id_token" +
    `&state=${state}` +
    `&nonce=${nonce}` +
    `&code_challenge=${codeChallenge}` +
    "&code_challenge_method=S256";
  return {
    attempt: { verifier, state, nonce, createdAt: now },
    url,
  };
}

/**
 * Extract the `m6loapp://oauth2redirect/` callback from pasted text (bare URL,
 * Chrome console line or `location:` header) and validate its code/state.
 */
export function parseMagisterSsoPaste(
  text: string,
  expectedState: string,
): { code: string; state: string } {
  const input = String(text ?? "");
  const match = input.match(/m6loapp:\/\/oauth2redirect\/[^\s'"<>]+/i);
  if (!match) {
    throw new Error(
      "Geen Magister-loginlink gevonden. Plak de volledige link uit de adresbalk of console.",
    );
  }
  const rawUrl = match[0];
  if (/…|\.\.\./.test(rawUrl) || /[?&#=]$/.test(rawUrl)) {
    throw new Error(
      "De Magister-loginlink lijkt afgekapt. Kopieer de volledige link opnieuw en plak hem hier.",
    );
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(
      "Dit is geen geldige Magister-loginlink. Kopieer de volledige link opnieuw.",
    );
  }
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
  const queryParams = new URLSearchParams(url.search.replace(/^\?/, ""));
  const pick = (key: string): string | null =>
    hashParams.get(key) ?? queryParams.get(key);

  const oauthError = pick("error");
  if (oauthError && oauthError.trim()) {
    const safe =
      oauthError.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64) || "error";
    throw new Error(`Magister-login is geweigerd (${safe}).`);
  }
  const code = pick("code")?.trim() ?? "";
  const state = pick("state")?.trim() ?? "";
  if (!code) {
    throw new Error(
      "De link bevat geen inlogcode. Kopieer de volledige link uit de adresbalk of console.",
    );
  }
  if (!state) {
    throw new Error(
      "De link bevat geen controlecode. Start de Magister-login opnieuw en kopieer de volledige link.",
    );
  }
  if (state !== expectedState) {
    throw new Error(
      "Deze link hoort niet bij de huidige inlogpoging. Download het hulpprogramma opnieuw.",
    );
  }
  return { code, state };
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

function isMagisterSsoAttempt(value: unknown): value is MagisterSsoAttempt {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["verifier"] === "string" &&
    record["verifier"].length >= 43 &&
    typeof record["state"] === "string" &&
    record["state"].trim().length > 0 &&
    typeof record["nonce"] === "string" &&
    record["nonce"].trim().length > 0 &&
    typeof record["createdAt"] === "number" &&
    Number.isFinite(record["createdAt"])
  );
}

export function saveMagisterSsoAttempt(attempt: MagisterSsoAttempt): void {
  const storage = ssoStorage();
  if (!storage) return;
  try {
    storage.setItem(MAGISTER_SSO_ATTEMPT_KEY, JSON.stringify(attempt));
  } catch {
    // Storage can be unavailable (private mode); the in-memory flow still works.
  }
}

export function loadMagisterSsoAttempt(
  now = Date.now(),
): MagisterSsoAttempt | null {
  const storage = ssoStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(MAGISTER_SSO_ATTEMPT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      !isMagisterSsoAttempt(parsed) ||
      now - parsed.createdAt > MAGISTER_SSO_TTL_MS ||
      parsed.createdAt > now + 60_000
    ) {
      storage.removeItem(MAGISTER_SSO_ATTEMPT_KEY);
      return null;
    }
    return parsed;
  } catch {
    try {
      storage.removeItem(MAGISTER_SSO_ATTEMPT_KEY);
    } catch {}
    return null;
  }
}

export function clearMagisterSsoAttempt(): void {
  const storage = ssoStorage();
  if (!storage) return;
  try {
    storage.removeItem(MAGISTER_SSO_ATTEMPT_KEY);
  } catch {
    // Best-effort cleanup.
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceAnchorLine(
  source: string,
  anchor: string,
  replacement: string,
): string {
  const pattern = new RegExp(`(^|\\r?\\n)${escapeRegExp(anchor)}(?=\\r?\\n|$)`);
  const matches = source.match(new RegExp(pattern.source, "g"));
  if (!matches || matches.length !== 1) {
    throw new Error("Het hulpprogramma kon niet worden voorbereid.");
  }
  return source.replace(
    pattern,
    (_match: string, prefix: string) => `${prefix}${replacement}`,
  );
}

/**
 * Fill the login URL into a copy of the bundled helper script, leaving all
 * other bytes (including line endings and test-mode branches) untouched.
 */
export function buildMagisterSsoHelperScript(
  kind: MagisterSsoHelperKind,
  loginUrl: string,
): string {
  const url = String(loginUrl ?? "");
  if (!url || /[\s']/.test(url)) {
    throw new Error(
      "De Magister-loginlink is ongeldig voor het hulpprogramma.",
    );
  }
  if (kind === "cmd") {
    return replaceAnchorLine(
      MAGISTER_SSO_HELPER_CMD,
      "$LoginUrl = ''",
      `$LoginUrl = '${url}'`,
    );
  }
  if (kind === "command") {
    return replaceAnchorLine(
      MAGISTER_SSO_HELPER_COMMAND,
      "LOGIN_URL=''",
      `LOGIN_URL='${url}'`,
    );
  }
  return replaceAnchorLine(
    MAGISTER_SSO_HELPER_SH,
    "LOGIN_URL=''",
    `LOGIN_URL='${url}'`,
  );
}
