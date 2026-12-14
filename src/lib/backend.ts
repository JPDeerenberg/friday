/**
 * Backend transport seam for the Friday web/iOS plan (plan v2, §3).
 *
 * ADDITIVE ONLY: this module is not imported anywhere yet, so the running
 * Tauri app cannot be affected by it. It declares the contract the future
 * `WebBackend` (fetch → web-api) must satisfy, alongside the current
 * `TauriBackend` (invoke → Rust commands, unchanged behavior).
 *
 * Tier mapping (plan v2, §1):
 * - Tier A (pure passthrough): `magister(path, init)` forwards to the
 *   generic proxy; no per-endpoint code on either side.
 * - Tier B (aggregation): implemented here in TypeScript on top of
 *   `magister()`, operating on the same raw JSON the proxy passes through.
 * - Tier C (auth/AI/export): dedicated methods below.
 */

import {
  isWebServerDown,
  noteWebServerFailure,
  noteWebServerSuccess,
  probeServerHealth,
} from "./web-circuit.ts";
import { demoSessionTokens, isDemoMode } from "./demo-mode.ts";
import { noteServerDateHeader } from "./web-session.ts";

// Tokens live in the browser (IndexedDB via cache.ts patterns). The backend
// never sees them except as a per-request Authorization header.
export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string; // ISO-8601
  apiEndpoint: string;
  personId: number | null;
}

export interface PasswordLoginResult {
  tokens: SessionTokens;
  accountId: string;
}

export type MagisterMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** HTTP failure from web-api. `status` drives refresh/logout decisions. */
export class WebApiError extends Error {
  readonly status: number;
  /** Server correlation ID — matches a line in the Render logs. */
  ref?: string;
  /** Honoured `Retry-After` (ms), when the server sent one. */
  retryAfterMs?: number;
  constructor(
    status: number,
    message: string,
    ref?: string,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = "WebApiError";
    this.status = status;
    this.ref = ref;
    this.retryAfterMs = retryAfterMs;
  }
  /** Display string with the ref appended when present. */
  withRef(): string {
    return this.ref ? `${this.message} (ref: ${this.ref})` : this.message;
  }
}

function errorRef(data: unknown): string | undefined {
  if (
    data &&
    typeof data === "object" &&
    typeof (data as Record<string, unknown>)["ref"] === "string"
  ) {
    return (data as Record<string, unknown>)["ref"] as string;
  }
  return undefined;
}

/** Throw a WebApiError preferring the server's Dutch message + ref. */
async function throwApiError(res: Response, fallback: string): Promise<never> {
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const message =
    typeof data["error"] === "string" ? (data["error"] as string) : fallback;
  throw new WebApiError(res.status, message, errorRef(data), retryAfterMs(res));
}

/**
 * Parse a successful response body as JSON, without ever leaking the raw
 * `SyntaxError: JSON.parse: unexpected end of data` to the UI. 204 (and
 * other empty successes, e.g. Magister DELETEs during sync cleanup) parse
 * as `undefined`; an empty or malformed 200 body means the waking edge
 * answered garbage, so it becomes a retryable 503 "server starting".
 */
export async function parseJsonResponse(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const text = await res.text();
  if (!text.trim()) throw new WebApiError(503, SERVER_STARTING_MESSAGE);
  try {
    return JSON.parse(text);
  } catch {
    throw new WebApiError(503, SERVER_STARTING_MESSAGE);
  }
}

/** Parse `Retry-After` (seconds or HTTP-date) into ms, if present. */
function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

// --- Render free-tier cold start -------------------------------------------
// The free web service sleeps after ~15 min without traffic and Render's edge
// answers 502/503/504 while the instance wakes (~30-60 s). A refused/dropped
// connection surfaces here as status 0. All of those mean "the server is
// (re)starting", never "the user did something wrong".

/** Dutch message shown while the free-tier instance wakes up. */
export const SERVER_STARTING_MESSAGE =
  "De server wordt opgestart, even geduld…";

/** Dutch message when the circuit breaker says the API is unreachable. */
export const SERVER_UNREACHABLE_MESSAGE =
  "Server niet bereikbaar. Probeer het over een minuut opnieuw.";

/** 502/503/504 from the API origin, or no response at all (status 0). */
export function isServerStartingStatus(status: number): boolean {
  return status === 0 || status === 502 || status === 503 || status === 504;
}

export function isServerStartingError(e: unknown): boolean {
  return e instanceof WebApiError && isServerStartingStatus(e.status);
}

/**
 * Faal meteen (Dutch 503) wanneer de breaker open staat. Schrijfacties
 * gebruiken dit zodat niets stil in een wachtrij belandt; leesacties vallen
 * in `withOffline` terug op hun bewaarde kopie.
 */
export function assertServerOnline(): void {
  if (isWebServerDown()) {
    throw new WebApiError(503, SERVER_UNREACHABLE_MESSAGE);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  try {
    return typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
      ? AbortSignal.timeout(ms)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every web-api fetch goes through here so the circuit breaker sees one
 * failure per attempt. A 401/429 (or any non-5xx response) proves the server
 * is reachable and resets the failure count; only network errors, timeouts and
 * status 0/502/503/504 count as failures. External aborts (user pressed stop)
 * are never counted.
 */
async function apiFetch(
  input: Parameters<typeof fetch>[0],
  init: RequestInit = {},
  opts: { timeoutMs?: number | null; bypassBreaker?: boolean } = {},
): Promise<Response> {
  // Login is an explicit user action and keeps its own cold-start retries;
  // every other call fails fast while the breaker is open.
  if (!opts.bypassBreaker) assertServerOnline();
  const external = init.signal ?? undefined;
  // Only the short JSON calls get a timeout; uploads/downloads and the AI
  // stream keep their old no-total-timeout behavior.
  const timeout =
    external || !opts.timeoutMs ? undefined : timeoutSignal(opts.timeoutMs);
  try {
    const res = await fetch(input, { ...init, signal: external ?? timeout });
    // Trusted-time anchor: remember this response's server Date (see
    // web-session.ts). Fire-and-forget — capture must never break a call.
    // (Static import cycle backend <-> web-session is safe: the function is
    // only invoked at request time, never during module evaluation.)
    try {
      noteServerDateHeader(res.headers?.get("date"));
    } catch {}
    if (isServerStartingStatus(res.status)) {
      noteWebServerFailure(
        new WebApiError(res.status, SERVER_UNREACHABLE_MESSAGE),
      );
    } else {
      noteWebServerSuccess();
    }
    return res;
  } catch (e) {
    // A user/provider abort says nothing about server reachability.
    if (!external?.aborted) noteWebServerFailure(e);
    throw e;
  }
}

/** `GET <base>/health`, without auth and without the cold-start retry loop. */
export function apiHealthUrl(): string {
  return `${apiBase().replace(/\/$/, "")}/health`;
}

/** Probeer de API-origin; sluit de breaker bij een bereikbare server. */
export function probeWebServerHealth(): Promise<boolean> {
  return probeServerHealth(apiHealthUrl());
}

/** Backoff steps (~3-5 s) totalling ~60 s of sleep; with request time on top
 *  the whole wait lands at ~60-90 s, enough for a Render cold start. */
const COLD_START_DELAYS_MS = [
  3000, 3000, 4000, 4000, 5000, 5000, 5000, 5000, 5000, 5000, 5000, 5000,
];

/**
 * Run `fn`, retrying "server starting" failures (502/503/504 + network
 * failure) with backoff up to ~60-90 s total. Anything else throws
 * immediately. On exhaustion the final error carries
 * SERVER_STARTING_MESSAGE so the UI can show it verbatim.
 */
export async function withServerStartingRetry<T>(
  fn: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    // Open breaker: do not keep hammering a sleeping instance. Reads fall back
    // to their saved copy; login/refresh keep their own semantics (the caller
    // gets a clear Dutch 503 and can retry when the user asks).
    assertServerOnline();
    try {
      return await fn();
    } catch (e) {
      if (!isServerStartingError(e)) throw e;
      // Two consecutive connectivity failures trip the breaker inside
      // `apiFetch`; stop the cold-start loop immediately.
      if (isWebServerDown()) {
        throw new WebApiError(
          503,
          SERVER_UNREACHABLE_MESSAGE,
          e instanceof WebApiError ? e.ref : undefined,
        );
      }
      const wait = COLD_START_DELAYS_MS.at(attempt);
      if (wait === undefined) {
        if (e instanceof WebApiError && e.message !== SERVER_STARTING_MESSAGE)
          throw new WebApiError(e.status, SERVER_STARTING_MESSAGE, e.ref);
        throw e;
      }
      await sleep(wait);
    }
  }
}

export interface SseFrame {
  event: string;
  /** JSON-parsed payload, or the raw string when it isn't JSON. */
  data: unknown;
}

/**
 * Pull complete SSE frames off the front of `buffer` (mirrors the proxy's
 * `split_sse_frames`). Comment-only frames are dropped; the remainder stays
 * buffered for the next chunk. Never throws.
 */
export function extractSseEvents(buffer: string): {
  events: SseFrame[];
  rest: string;
} {
  const events: SseFrame[] = [];
  let rest = buffer.replace(/\r\n/g, "\n");
  for (;;) {
    const idx = rest.indexOf("\n\n");
    if (idx < 0) break;
    const frame = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    let event = "message";
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const field = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value.trim() || "message";
      else if (field === "data") dataLines.push(value);
    }
    if (dataLines.length === 0) continue;
    const raw = dataLines.join("\n");
    let data: unknown = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      // Keep the raw string.
    }
    events.push({ event, data });
  }
  return { events, rest };
}

export interface Backend {
  readonly kind: "tauri" | "web";
  /** Password-form login (school + username + password). No browser redirect. */
  login(
    school: string,
    username: string,
    password: string,
  ): Promise<PasswordLoginResult>;
  /** Tier-A passthrough: one authenticated Magister call. */
  magister<T>(
    tokens: SessionTokens,
    method: MagisterMethod,
    path: string,
    body?: unknown,
  ): Promise<T>;
  /** Refresh an expiring session. Returns fresh tokens. */
  refresh(tokens: SessionTokens): Promise<SessionTokens>;
  logout(tokens: SessionTokens): Promise<void>;
}

/** Current behavior, unchanged: delegates to src/lib/api.ts (Tauri invoke). */
export class TauriBackend implements Backend {
  readonly kind = "tauri" as const;

  async login(
    _school: string,
    _username: string,
    _password: string,
  ): Promise<PasswordLoginResult> {
    // Desktop keeps the OAuth system-browser flow (startLoginFlow +
    // deep-link callback in +layout.svelte). Password login is web-only.
    throw new Error(
      "Password login is only available in the web build; use Magister login in this app.",
    );
  }

  async magister<T>(
    _tokens: SessionTokens,
    _method: MagisterMethod,
    _path: string,
    _body?: unknown,
  ): Promise<T> {
    // Tier-A calls on desktop stay as the existing per-command invoke()
    // wrappers in api.ts (they add Tier-B shaping in Rust today).
    throw new Error("Use the existing api.ts command wrappers on desktop.");
  }

  async refresh(tokens: SessionTokens): Promise<SessionTokens> {
    const api = await import("./api");
    const status = await api.restoreSession();
    if (status !== "restored")
      throw new Error(`Session refresh failed: ${status}`);
    return tokens;
  }

  async logout(_tokens: SessionTokens): Promise<void> {
    const api = await import("./api");
    await api.logout();
  }
}

function apiBase(): string {
  const env = (
    import.meta as unknown as { env?: Record<string, string | undefined> }
  ).env;
  return env?.["VITE_API_URL"] ?? "/api";
}

/** Web build: stateless fetch against web-api. Tokens stay in the browser. */
export class WebBackend implements Backend {
  readonly kind = "web" as const;
  private readonly base: string;

  constructor(base?: string) {
    this.base = (base ?? apiBase()).replace(/\/$/, "");
  }

  async login(
    school: string,
    username: string,
    password: string,
  ): Promise<PasswordLoginResult> {
    // Cold start: the free-tier instance may be asleep, so this POST can meet
    // a 502/503/504 from Render's edge or a refused connection while the
    // instance wakes (~30-60 s).
    // - No response received (network failure): nothing was submitted, so
    //   retry with backoff up to ~60-90 s total.
    // - A 502/503/504 response WAS received: the POST may have reached the
    //   app, and login is rate-limited (5/min) — retry at most ONCE, then
    //   surface the "server wordt opgestart" message.
    let respondedRetryUsed = false;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await apiFetch(
          `${this.base}/auth/login`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ school, username, password }),
          },
          { timeoutMs: 30_000, bypassBreaker: true },
        );
      } catch (e) {
        const wait = COLD_START_DELAYS_MS.at(attempt);
        if (wait === undefined)
          throw e instanceof WebApiError
            ? new WebApiError(0, SERVER_STARTING_MESSAGE)
            : e;
        await sleep(wait);
        continue;
      }
      if (isServerStartingStatus(res.status)) {
        if (!respondedRetryUsed) {
          respondedRetryUsed = true;
          await sleep(4000);
          continue;
        }
        throw new WebApiError(res.status, SERVER_STARTING_MESSAGE);
      }
      if (!res.ok) {
        if (res.status === 429) {
          const data = (await res.json().catch(() => ({}))) as Record<
            string,
            unknown
          >;
          throw new WebApiError(
            429,
            "Te vaak geprobeerd, wacht een minuut.",
            errorRef(data),
          );
        }
        await throwApiError(res, `Inloggen mislukt (HTTP ${res.status})`);
      }
      return (await parseJsonResponse(res)) as PasswordLoginResult;
    }
  }

  /** Raw-bytes GET (photos, files). 404 → null (no photo set). */
  async magisterBytes(
    tokens: SessionTokens,
    path: string,
  ): Promise<Uint8Array | null> {
    let res: Response;
    try {
      res = await apiFetch(
        `${this.base}/magister/${path.replace(/^\//, "")}`,
        {
          headers: {
            Authorization: `Bearer ${tokens.accessToken}`,
            "X-Magister-Endpoint": tokens.apiEndpoint,
          },
        },
        { timeoutMs: null },
      );
    } catch {
      // No response at all: waking free-tier instance or offline. The
      // caller (web-session) retries these with backoff.
      throw new WebApiError(0, SERVER_STARTING_MESSAGE);
    }
    if (res.status === 404) return null;
    if (isServerStartingStatus(res.status))
      throw new WebApiError(res.status, SERVER_STARTING_MESSAGE);
    if (!res.ok)
      await throwApiError(res, `Verzoek mislukt (HTTP ${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /**
   * BYO-key AI forward (`chat` | `validate` | `models`). The API key travels
   * per-request in memory only — the server never logs, stores, or caches it.
   */
  async aiProxy<T>(
    op: "chat" | "validate" | "models",
    body: unknown,
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    let res: Response;
    try {
      res = await apiFetch(`${this.base}/ai/${op}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: opts?.signal,
      });
    } catch (e) {
      // Abort must stay an abort (classifyAiError maps it to "stopped"),
      // never a faux offline error.
      if (
        opts?.signal?.aborted ||
        (e instanceof Error && e.name === "AbortError")
      ) {
        throw new DOMException("Aborted", "AbortError");
      }
      throw new WebApiError(0, "Geen verbinding met de server.");
    }
    if (!res.ok)
      await throwApiError(res, `AI-verzoek mislukt (HTTP ${res.status})`);
    return (await res.json().catch(() => ({}))) as T;
  }

  /**
   * Streaming AI forward: same `chat` op with `stream: true`. The proxy
   * emits unified SSE (`text` deltas + final `done`); anything else
   * (older server, fallback path) arrives as plain JSON and is handled
   * the same way. Aborts stay aborts.
   */
  async aiProxyStreamChat(
    body: unknown,
    opts: { signal?: AbortSignal; onText: (delta: string) => void },
  ): Promise<{
    content: string;
    toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
  }> {
    let res: Response;
    try {
      res = await apiFetch(`${this.base}/ai/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(body as Record<string, unknown>),
          stream: true,
        }),
        signal: opts?.signal,
      });
    } catch (e) {
      if (
        opts?.signal?.aborted ||
        (e instanceof Error && e.name === "AbortError")
      ) {
        throw new DOMException("Aborted", "AbortError");
      }
      throw new WebApiError(0, "Geen verbinding met de server.");
    }
    if (!res.ok)
      await throwApiError(res, `AI-verzoek mislukt (HTTP ${res.status})`);
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream") || !res.body) {
      // Fallback: full JSON body (older proxy or provider fallback path).
      const data = (await res.json().catch(() => ({}))) as {
        content?: string;
        toolCalls?: Array<{ id: string; name: string; arguments: unknown }>;
      };
      const content = data.content ?? "";
      if (content) opts.onText(content);
      return { content, toolCalls: data.toolCalls ?? [] };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    for (;;) {
      const { done, value } = await reader.read().catch((e: unknown) => {
        if (
          opts?.signal?.aborted ||
          (e instanceof Error && e.name === "AbortError")
        ) {
          throw new DOMException("Aborted", "AbortError");
        }
        throw new WebApiError(0, "AI-verbinding verbroken.");
      });
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { events, rest } = extractSseEvents(buffer);
      buffer = rest;
      for (const ev of events) {
        const payload = (ev.data ?? {}) as Record<string, unknown>;
        if (ev.event === "text") {
          const delta = payload["delta"];
          if (typeof delta === "string" && delta) {
            content += delta;
            opts.onText(delta);
          }
        } else if (ev.event === "done") {
          const data = payload["content"];
          const calls = payload["toolCalls"];
          reader.cancel().catch(() => {});
          return {
            content: typeof data === "string" ? data : content,
            toolCalls: Array.isArray(calls)
              ? (calls as Array<{
                  id: string;
                  name: string;
                  arguments: unknown;
                }>)
              : [],
          };
        } else if (ev.event === "error") {
          throw new Error(
            typeof payload["message"] === "string" && payload["message"]
              ? (payload["message"] as string)
              : "AI-verzoek mislukt.",
          );
        }
      }
    }
    return { content, toolCalls: [] };
  }

  async magister<T>(
    tokens: SessionTokens,
    method: MagisterMethod,
    path: string,
    body?: unknown,
  ): Promise<T> {
    let res: Response;
    try {
      res = await apiFetch(
        `${this.base}/magister/${path.replace(/^\//, "")}`,
        {
          method,
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${tokens.accessToken}`,
            "X-Magister-Endpoint": tokens.apiEndpoint,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        { timeoutMs: 30_000 },
      );
    } catch {
      // No response at all: waking free-tier instance or offline. The
      // caller (web-session) retries these with backoff.
      throw new WebApiError(0, SERVER_STARTING_MESSAGE);
    }
    if (isServerStartingStatus(res.status))
      throw new WebApiError(res.status, SERVER_STARTING_MESSAGE);
    if (res.status === 429) {
      const data = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      throw new WebApiError(
        429,
        "Te veel verzoeken, probeer het later opnieuw",
        errorRef(data),
      );
    }
    if (!res.ok)
      await throwApiError(res, `Magister-verzoek mislukt (HTTP ${res.status})`);
    return (await parseJsonResponse(res)) as T;
  }

  /**
   * Tier-A multipart passthrough (message attachments). The browser sets the
   * multipart boundary itself, so Content-Type is deliberately omitted.
   */
  async magisterForm<T>(
    tokens: SessionTokens,
    path: string,
    form: FormData,
  ): Promise<T> {
    let res: Response;
    try {
      res = await apiFetch(
        `${this.base}/magister/${path.replace(/^\//, "")}`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${tokens.accessToken}`,
            "X-Magister-Endpoint": tokens.apiEndpoint,
          },
          body: form,
        },
        { timeoutMs: null },
      );
    } catch {
      throw new WebApiError(0, SERVER_STARTING_MESSAGE);
    }
    if (isServerStartingStatus(res.status))
      throw new WebApiError(res.status, SERVER_STARTING_MESSAGE);
    if (res.status === 429) {
      const data = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      throw new WebApiError(
        429,
        "Te veel verzoeken, probeer het later opnieuw",
        errorRef(data),
      );
    }
    if (!res.ok)
      await throwApiError(res, `Upload mislukt (HTTP ${res.status})`);
    return (await parseJsonResponse(res)) as T;
  }

  async refresh(tokens: SessionTokens): Promise<SessionTokens> {
    let res: Response;
    try {
      res = await apiFetch(
        `${this.base}/auth/refresh`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            refreshToken: tokens.refreshToken,
            apiEndpoint: tokens.apiEndpoint,
          }),
        },
        { timeoutMs: 30_000 },
      );
    } catch {
      // No response at all: waking free-tier instance or offline. The
      // caller (web-session) retries these with backoff. (A 502/503/504
      // from Render's edge never reached the app, so retrying this grant
      // cannot burn the single-use refresh token.)
      throw new WebApiError(0, SERVER_STARTING_MESSAGE);
    }
    if (isServerStartingStatus(res.status))
      throw new WebApiError(res.status, SERVER_STARTING_MESSAGE);
    if (!res.ok)
      await throwApiError(res, `Verversen mislukt (HTTP ${res.status})`);
    const fresh = (await parseJsonResponse(res)) as SessionTokens;
    // The server never learns personId on refresh; keep the browser's own.
    if (fresh.personId == null) fresh.personId = tokens.personId;
    return fresh;
  }

  async logout(tokens: SessionTokens): Promise<void> {
    // Stateless server: nothing to invalidate. Best-effort notify only.
    try {
      await apiFetch(
        `${this.base}/auth/logout`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refreshToken: tokens.refreshToken }),
        },
        { timeoutMs: 10_000 },
      );
    } catch {
      // Logout must succeed locally even when offline.
    }
  }
}

/**
 * Demo backend (D6): the third implementation of the backend contract.
 *
 * It extends `WebBackend` so it structurally satisfies every caller, but all
 * Magister/AI methods answer from the lazy-loaded fixture chunk. No method ever
 * reaches `fetch` or the web-api; tokens are fake and only drive the same code
 * path as the web build. The fixture import is dynamic so normal app starts
 * never load the demo chunk.
 */
export class DemoBackend extends WebBackend {
  override readonly kind = "web" as const;

  override async login(): Promise<PasswordLoginResult> {
    return { tokens: demoSessionTokens(), accountId: "demo-account" };
  }

  override async magister<T>(
    _tokens: SessionTokens,
    method: MagisterMethod,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const { demoMagister } = await import("./demo/fixtures.ts");
    return demoMagister<T>(method, path, body);
  }

  override async magisterBytes(): Promise<Uint8Array | null> {
    // No fake photos: the profile avatar shows the initial instead.
    return null;
  }

  override async magisterForm<T>(
    _tokens: SessionTokens,
    path: string,
    _form: FormData,
  ): Promise<T> {
    const { demoMagister } = await import("./demo/fixtures.ts");
    return demoMagister<T>("POST", path);
  }

  override async aiProxy<T>(op: string, body: unknown): Promise<T> {
    const { demoAiProxy } = await import("./demo/fixtures.ts");
    return demoAiProxy(op, body) as T;
  }

  override async aiProxyStreamChat(
    body: unknown,
    opts: {
      signal?: AbortSignal;
      onText: (delta: string) => void;
    },
  ): Promise<{
    content: string;
    toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
  }> {
    const { demoAiAnswerFor } = await import("./demo/fixtures.ts");
    if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const content = demoAiAnswerFor(body);
    // Plain scripted answer: no tools, no key, no network.
    opts.onText(content);
    return { content, toolCalls: [] };
  }

  override async refresh(tokens: SessionTokens): Promise<SessionTokens> {
    return tokens;
  }

  override async logout(): Promise<void> {
    // Stateless demo: nothing to invalidate.
  }
}

// ─── Platform detection ─────────────────────────────────────────────────────

/** Host shape accepted by the platform helpers (real window/globalThis, or a fake in tests). */
interface PlatformHost {
  __TAURI__?: unknown;
  __TAURI_INTERNALS__?: {
    metadata?: { currentPlatform?: unknown };
  };
  navigator?: {
    userAgent?: string;
    maxTouchPoints?: number;
  };
}

function platformNavigator(
  host: unknown,
): PlatformHost["navigator"] | undefined {
  const w = host as PlatformHost | undefined;
  return (
    w?.navigator ?? (typeof navigator !== "undefined" ? navigator : undefined)
  );
}

function isTauriHost(host: unknown): boolean {
  const w = host as PlatformHost | undefined;
  return !!w?.__TAURI__ || !!w?.__TAURI_INTERNALS__;
}

/**
 * True on an iOS device (iPhone/iPad/iPod), in the Tauri app as well as in
 * Safari — deliberately NOT gated on Tauri. For the app-only check use
 * `isIOSApp` (the mirror of `isAndroidTauri` in notify-adapters.ts).
 *
 * Detection, in order:
 * 1. Tauri platform metadata (`__TAURI_INTERNALS__.metadata.currentPlatform`,
 *    e.g. "ios") when the runtime exposes it — this app has no synchronous
 *    OS plugin (`@tauri-apps/plugin-os` is not a dependency), so this is a
 *    best-effort string read, never a call into the plugin.
 * 2. UA regex /iPad|iPhone|iPod/.
 * 3. iPadOS 13+ "desktop UA": the UA says Macintosh, but the device reports
 *    touch points (`navigator.maxTouchPoints > 1`).
 *
 * Caveat for step 3: it would also match a hypothetical touchscreen Mac.
 * Apple sells none and macOS reports `maxTouchPoints` 0, so in practice this
 * only fires for iPads requesting desktop sites — accepted on purpose.
 */
export function isIOSDevice(host: unknown = globalThis): boolean {
  const w = host as PlatformHost | undefined;
  const tauriPlatform = w?.__TAURI_INTERNALS__?.metadata?.currentPlatform;
  if (typeof tauriPlatform === "string" && tauriPlatform) {
    return /ios/i.test(tauriPlatform);
  }
  const nav = platformNavigator(host);
  const ua = nav?.userAgent ?? "";
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  return /Macintosh/i.test(ua) && (nav?.maxTouchPoints ?? 0) > 1;
}

/**
 * True for the iOS app (Tauri webview on iPhone/iPad), never for Safari —
 * mirrors `isAndroidTauri` in notify-adapters.ts, which likewise requires
 * the Tauri runtime so Chrome on Android does not count as the Android app.
 */
export function isIOSApp(host: unknown = globalThis): boolean {
  return isTauriHost(host) && isIOSDevice(host);
}

/** Feature-detect the Tauri runtime (same check +layout.svelte already uses). */
export function currentBackend(): Backend {
  if (isDemoMode()) return new DemoBackend();
  if (
    typeof window !== "undefined" &&
    (window as unknown as { __TAURI__?: unknown }).__TAURI__
  ) {
    return new TauriBackend();
  }
  return new WebBackend();
}
