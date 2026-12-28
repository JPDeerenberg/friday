/**
 * Privacy-safe error log for tester reports ("Kopieer foutlog").
 *
 * In-memory ring buffer (max 250 entries) of important web-app events and
 * errors. Every string is redacted before it enters the buffer: URLs are
 * reduced to origin+path, query strings / key=value secrets / tokens /
 * passwords / cookies / OAuth params / e-mails / JWTs / HTML are removed and
 * long values are truncated. The copyable report never contains credentials
 * or raw response bodies.
 *
 * Safe in plain Node (tests): no DOM globals are required.
 */

import { get } from "svelte/store";
import { activeProvider } from "./provider.ts";
import { APP_VERSION } from "./updates.ts";

export type ErrorLogLevel = "info" | "warn" | "error";

export interface ErrorLogMeta {
  status?: number;
  ref?: string;
  op?: string;
  durationMs?: number;
  page?: string;
  path?: string;
  source?: string;
  method?: string;
  error?: string;
  stack?: string;
  provider?: string;
}

export interface ErrorLogEntry {
  ts: number;
  level: ErrorLogLevel;
  scope: string;
  message: string;
  meta?: ErrorLogMeta;
}

export type ErrorLogListener = (entries: ErrorLogEntry[]) => void;

export const ERROR_LOG_LIMIT = 250;
const MAX_MESSAGE_CHARS = 800;
const MAX_META_CHARS = 500;
const MAX_SCOPE_CHARS = 80;
const MAX_REPORT_CHARS = 64_000;

const entries: ErrorLogEntry[] = [];
const listeners = new Set<ErrorLogListener>();

// ---------------------------------------------------------------- redaction

const HTML_DOCUMENT_RE =
  /<!doctype\s+html|<html[\s>]|<\/html\s*>|<body[\s>]|<\/body\s*>|<head[\s>]|<\/head\s*>|<script[\s>]|<\/script\s*>/i;
const HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(\s[^<>]*)?\/?>/;
const URL_RE = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>)\]}]+/g;
const DATA_URL_RE = /\bdata:[^\s"'<>]+/gi;
const QUERY_PARAM_RE = /([?&])[^\s&"'<>#=]+=[^\s&"'<>#]*/g;
const QUERY_TAIL_RE = /([/\w.-])\?[^\s"'<>#]+/g;
const HASH_TAIL_RE = /([/\w.-])#[^\s"'<>#]+/g;
const HEADER_SECRET_RE =
  /\b(authorization|proxy-authorization|cookie|set-cookie)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\r\n]+)/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const SENSITIVE_KEY_SOURCE =
  "password|passwd|pwd|wachtwoord|access[_-]?token|refresh[_-]?token|id[_-]?token|token|authorization|proxy-authorization|cookie|set-cookie|session(?:id)?|code(?:[_-]?challenge|[_-]?verifier)?|state|client[_-]?secret|secret|api[_-]?key|apikey|otp|email|e-mail|gebruikersnaam|username|schooluuid|tenantuuid|studentid|personid|pasted|redirect[_-]?uri";
const SENSITIVE_KV_RE = new RegExp(
  `(["']?\\b(?:${SENSITIVE_KEY_SOURCE})\\b["']?\\s*[:=]\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;&}\\]]+)`,
  "gi",
);
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,})?\b/g;
// Long opaque base64url/hex tokens. Do not include `/` or `=` in the token
// body: `external_redirect=accounts.google.com/...` must keep its host/path
// detail instead of matching `external_redirect=accounts`. Base64 padding is
// consumed separately.
const TOKEN_LIKE_RE = /\b[A-Za-z0-9_+-]{24,}={0,2}(?![A-Za-z0-9_+-])/g;

/** Plain code identifiers/values (slugs, camelCase) are diagnostic detail, not tokens. */
function isPlainIdentifier(value: string): boolean {
  if (/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+$/.test(value)) {
    return value.split(/[-_]/).every((part) => part.length <= 16);
  }
  if (/^[a-z]{24,}$/.test(value)) return true;
  if (/^[A-Za-z][A-Za-z0-9]*$/.test(value) && value.length <= 32) {
    const humps = value.split(/(?=[A-Z])/).filter(Boolean);
    return humps.length >= 2 && humps.every((part) => part.length <= 14);
  }
  return false;
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

function redactUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname || "/";
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.origin}${path}`;
    }
    return `${parsed.protocol}//${parsed.host}${path}`;
  } catch {
    return raw
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1")
      .replace(/[?#].*$/, "");
  }
}

/** Redact secrets, URLs, query strings, e-mails, tokens and HTML from text. */
export function redactText(input: unknown): string {
  let text = "";
  try {
    if (input instanceof Error) {
      text = `${input.name}: ${input.message}`;
    } else if (typeof input === "string") {
      text = input;
    } else {
      text = String(input ?? "");
    }
  } catch {
    return "[onleesbaar]";
  }
  if (!text) return "";
  try {
    if (HTML_DOCUMENT_RE.test(text) || HTML_TAG_RE.test(text)) {
      return "[html inhoud weggelaten]";
    }
    text = text.replace(URL_RE, (url) => redactUrl(url));
    text = text.replace(DATA_URL_RE, "[data-url]");
    text = text.replace(QUERY_PARAM_RE, "$1[verwijderd]");
    text = text.replace(QUERY_TAIL_RE, "$1?[verwijderd]");
    text = text.replace(HASH_TAIL_RE, "$1#[verwijderd]");
    text = text.replace(
      HEADER_SECRET_RE,
      (_match, key: string) => `${key}: [verwijderd]`,
    );
    text = text.replace(AUTH_SCHEME_RE, "$1 [verwijderd]");
    text = text.replace(SENSITIVE_KV_RE, "$1[verwijderd]");
    text = text.replace(EMAIL_RE, "[email]");
    text = text.replace(JWT_RE, "[jwt]");
    text = text.replace(TOKEN_LIKE_RE, (match) =>
      isPlainIdentifier(match) ? match : "[token]",
    );
    return text;
  } catch {
    return "[inhoud weggelaten]";
  }
}

function sanitizeText(value: unknown, max: number): string {
  return truncate(redactText(value).trim(), max);
}

function sanitizePath(value: unknown): string {
  let text = typeof value === "string" ? value.trim() : String(value ?? "");
  if (!text) return "";
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      const parsed = new URL(text);
      text = parsed.pathname || "/";
    }
  } catch {
    // Fall through to the query/hash strip below.
  }
  const cut = text.search(/[?#]/);
  if (cut >= 0) text = text.slice(0, cut);
  return sanitizeText(text, 200);
}

function sanitizeMeta(input: unknown): ErrorLogMeta | undefined {
  if (!input || typeof input !== "object") return undefined;
  let source: Record<string, unknown>;
  if (input instanceof Error) {
    source = { error: input.message, stack: input.stack };
  } else {
    source = input as Record<string, unknown>;
  }
  const out: ErrorLogMeta = {};

  for (const key of ["status", "durationMs"] as const) {
    const value = source[key];
    let numeric: number | null = null;
    if (typeof value === "number" && Number.isFinite(value)) numeric = value;
    else if (typeof value === "string" && /^\d+$/.test(value.trim()))
      numeric = Number(value.trim());
    if (numeric === null) continue;
    out[key] =
      key === "status" ? Math.trunc(numeric) : Math.max(0, Math.round(numeric));
  }

  for (const key of [
    "ref",
    "op",
    "source",
    "method",
    "error",
    "stack",
    "provider",
  ] as const) {
    const value = source[key];
    if (typeof value !== "string" || !value.trim()) continue;
    const max =
      key === "ref"
        ? 120
        : key === "op" || key === "provider"
          ? 80
          : key === "method"
            ? 16
            : MAX_META_CHARS;
    let text = sanitizeText(value, max);
    if (key === "method") text = text.toUpperCase();
    if (text) out[key] = text;
  }

  for (const key of ["path", "page"] as const) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) {
      const path = sanitizePath(value);
      if (path) out[key] = path;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

// ---------------------------------------------------------------- buffer

function snapshotEntries(): ErrorLogEntry[] {
  return entries
    .slice()
    .reverse()
    .map((entry) => ({
      ...entry,
      ...(entry.meta ? { meta: { ...entry.meta } } : {}),
    }));
}

function notifyListeners(): void {
  if (listeners.size === 0) return;
  const snapshot = snapshotEntries();
  for (const listener of [...listeners]) {
    try {
      listener(snapshot);
    } catch {
      // A listener must never break logging.
    }
  }
}

/** Record one safe event/error. Never throws. */
export function recordErrorLog(
  level: ErrorLogLevel,
  scope: string,
  message: string,
  meta?: unknown,
): void {
  try {
    const safeLevel: ErrorLogLevel =
      level === "info" || level === "warn" || level === "error"
        ? level
        : "error";
    const messageValue: unknown = message;
    const rawMessage =
      messageValue instanceof Error
        ? `${messageValue.name}: ${messageValue.message}${messageValue.stack ? `\n${messageValue.stack}` : ""}`
        : String(messageValue ?? "");
    const entry: ErrorLogEntry = {
      ts: Date.now(),
      level: safeLevel,
      scope: sanitizeText(scope || "app", MAX_SCOPE_CHARS) || "app",
      message: sanitizeText(rawMessage, MAX_MESSAGE_CHARS),
    };
    const safeMeta = sanitizeMeta(meta);
    if (safeMeta) entry.meta = safeMeta;
    entries.push(entry);
    while (entries.length > ERROR_LOG_LIMIT) entries.shift();
    notifyListeners();
  } catch {
    // Error logging must never throw.
  }
}

/** Safe error text for operation failures (no stack, redacted on record). */
function plainErrorText(error: unknown): string {
  try {
    if (typeof error === "string") return error;
    if (error instanceof Error) return error.message || error.name;
    if (error && typeof error === "object" && "message" in error) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string") return message;
    }
    return String(error);
  } catch {
    return "onbekende fout";
  }
}

export interface SomtodayRequestOutcome {
  method?: string;
  path: string;
  status?: number;
  ok?: boolean;
  durationMs?: number;
  error?: string;
  ref?: string;
  op?: string;
  source?: string;
}

function inferSomtodayOp(path: string): string | undefined {
  const parts = path.split("/").filter(Boolean);
  const index = parts.indexOf("somtoday");
  if (index < 0) return undefined;
  const rest = parts.slice(index + 1);
  if (rest.length === 0) return "somtoday";
  if (rest[0] === "probe" && rest[1]) return `probe-${rest[1]}`;
  return rest[0];
}

/** Record one Somtoday API call (method + path only; no query/body/tokens). */
export function recordSomtodayRequest(outcome: SomtodayRequestOutcome): void {
  try {
    const method =
      String(outcome.method || "GET")
        .trim()
        .toUpperCase() || "GET";
    const path = sanitizePath(outcome.path) || "/somtoday";
    const op = outcome.op?.trim() || inferSomtodayOp(path);
    const status =
      typeof outcome.status === "number" && Number.isFinite(outcome.status)
        ? Math.trunc(outcome.status)
        : undefined;
    const ok =
      outcome.ok ??
      (status !== undefined && status >= 200 && status < 400 && !outcome.error);
    const durationMs =
      typeof outcome.durationMs === "number" &&
      Number.isFinite(outcome.durationMs)
        ? Math.max(0, Math.round(outcome.durationMs))
        : undefined;
    const ref =
      typeof outcome.ref === "string" && outcome.ref.trim()
        ? outcome.ref.trim()
        : undefined;
    const error =
      typeof outcome.error === "string" && outcome.error.trim()
        ? outcome.error.trim()
        : undefined;
    const baseMeta = {
      status,
      ref,
      op,
      durationMs,
      path,
      source: outcome.source ?? "somtoday",
      method,
      error,
    };
    if (ok && !error) {
      recordErrorLog(
        "info",
        "somtoday",
        `${method} ${path} → ${status ?? "OK"}${durationMs !== undefined ? ` (${durationMs} ms)` : ""}`,
        baseMeta,
      );
      return;
    }
    const level: ErrorLogLevel =
      status !== undefined && status >= 400 && status < 500 ? "warn" : "error";
    const detail = error ? `: ${error}` : "";
    recordErrorLog(
      level,
      "somtoday",
      `${method} ${path} → ${status ?? "netwerkfout"}${detail}`,
      baseMeta,
    );
  } catch {
    // Logging must never break a request.
  }
}

/** Record a failed Somtoday operation (scope + op + status/ref + safe message). */
export function recordSomtodayOperationError(
  scope: string,
  op: string,
  error: unknown,
  extra: Partial<Pick<ErrorLogMeta, "source" | "status" | "ref">> = {},
): void {
  try {
    let status = extra.status;
    let ref = extra.ref;
    if (error && typeof error === "object") {
      const record = error as { status?: unknown; ref?: unknown };
      if (
        status === undefined &&
        typeof record.status === "number" &&
        Number.isFinite(record.status)
      ) {
        status = Math.trunc(record.status);
      }
      if (
        ref === undefined &&
        typeof record.ref === "string" &&
        record.ref.trim()
      ) {
        ref = record.ref.trim();
      }
    }
    const message = plainErrorText(error);
    recordErrorLog("error", scope, `${op} mislukt: ${message}`, {
      op,
      status,
      ref,
      error: message,
      source: extra.source ?? "operation",
      provider: scope === "somtoday" ? "somtoday" : undefined,
    });
  } catch {
    // Never throw.
  }
}

/** Newest-first snapshot of the ring buffer. */
export function getErrorLogEntries(): ErrorLogEntry[] {
  return snapshotEntries();
}

export function clearErrorLogEntries(): void {
  entries.length = 0;
  lastCapturedKey = "";
  lastCapturedAt = 0;
  notifyListeners();
}

/** Subscribe to buffer changes (called immediately with the current list). */
export function subscribeErrorLog(listener: ErrorLogListener): () => void {
  listeners.add(listener);
  try {
    listener(getErrorLogEntries());
  } catch {
    // Ignore listener errors.
  }
  return () => {
    listeners.delete(listener);
  };
}

// ---------------------------------------------------------------- capture

let captureInstalled = false;
let consoleCapturePaused = 0;
let lastCapturedKey = "";
let lastCapturedAt = 0;

interface CaptureWindow {
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  location?: { pathname?: string };
}

interface CaptureConsole {
  error?: (...args: unknown[]) => unknown;
  warn?: (...args: unknown[]) => unknown;
}

export interface ErrorLogCaptureHost {
  window?: CaptureWindow;
  console?: CaptureConsole;
}

function safeJson(value: unknown): string {
  try {
    const seen = new WeakSet<object>();
    return (
      JSON.stringify(value, (_key, item) => {
        if (typeof item === "bigint") return item.toString();
        if (item instanceof Error) return `${item.name}: ${item.message}`;
        if (item && typeof item === "object") {
          if (seen.has(item)) return "[circular]";
          seen.add(item);
        }
        return item;
      }) ?? String(value)
    );
  } catch {
    try {
      return String(value);
    } catch {
      return "[waarde]";
    }
  }
}

function capturedValueText(
  value: unknown,
  includeStack = true,
): { message: string; stack?: string } {
  if (value instanceof Error) {
    return {
      message: `${value.name}: ${value.message}`,
      stack: includeStack && value.stack ? value.stack : undefined,
    };
  }
  if (typeof value === "string") return { message: value };
  if (value && typeof value === "object") {
    return { message: safeJson(value).slice(0, 2000) };
  }
  return { message: String(value) };
}

function pathFromWindow(win: CaptureWindow | undefined): string | undefined {
  try {
    const pathname = win?.location?.pathname;
    if (typeof pathname === "string" && pathname) return sanitizePath(pathname);
  } catch {
    // ignore
  }
  return undefined;
}

function captureRecord(
  level: ErrorLogLevel,
  scope: string,
  message: string,
  meta?: unknown,
): void {
  const now = Date.now();
  const key = `${level}|${scope}|${message.slice(0, 300)}`;
  if (key === lastCapturedKey && now - lastCapturedAt < 1000) return;
  lastCapturedKey = key;
  lastCapturedAt = now;
  recordErrorLog(level, scope, message, meta);
}

/**
 * Install global capture once: window error/unhandledrejection and
 * console.error/console.warn (wrapped without changing their behavior).
 * Idempotent and safe when window/console are absent (SSR/Node tests).
 */
export function installErrorLogCapture(host?: ErrorLogCaptureHost): void {
  if (captureInstalled) return;
  try {
    const win =
      host?.window ??
      (typeof window !== "undefined"
        ? (window as unknown as CaptureWindow)
        : undefined);
    const con =
      host?.console ??
      (typeof console !== "undefined"
        ? (console as unknown as CaptureConsole)
        : undefined);
    if (!win && !con) return;
    captureInstalled = true;

    if (typeof win?.addEventListener === "function") {
      win.addEventListener("error", (event: unknown) => {
        try {
          const e = (event ?? {}) as {
            error?: unknown;
            message?: unknown;
          };
          const errorValue = e.error;
          if (errorValue !== undefined && errorValue !== null) {
            const captured = capturedValueText(errorValue);
            captureRecord(
              "error",
              "window.error",
              captured.stack
                ? `${captured.message}\n${captured.stack}`
                : captured.message,
              { source: "window.error", path: pathFromWindow(win) },
            );
          } else {
            captureRecord("error", "window.error", String(e.message ?? ""), {
              source: "window.error",
              path: pathFromWindow(win),
            });
          }
        } catch {
          // ignore
        }
      });
      win.addEventListener("unhandledrejection", (event: unknown) => {
        try {
          const reason = (event as { reason?: unknown } | null)?.reason;
          const captured = capturedValueText(reason);
          captureRecord(
            "error",
            "unhandledrejection",
            captured.stack
              ? `${captured.message}\n${captured.stack}`
              : captured.message,
            { source: "unhandledrejection", path: pathFromWindow(win) },
          );
        } catch {
          // ignore
        }
      });
    }

    if (con) {
      for (const level of ["error", "warn"] as const) {
        const original = con[level];
        if (typeof original !== "function") continue;
        const wrapped = function (
          this: CaptureConsole,
          ...args: unknown[]
        ): unknown {
          if (consoleCapturePaused === 0) {
            try {
              const parts: string[] = [];
              let stack = "";
              for (const arg of args) {
                const captured = capturedValueText(arg);
                parts.push(captured.message);
                if (!stack && captured.stack) stack = captured.stack;
              }
              const text = parts.join(" ");
              captureRecord(
                level === "warn" ? "warn" : "error",
                `console.${level}`,
                stack ? `${text}\n${stack}` : text,
                { source: `console.${level}` },
              );
            } catch {
              // ignore
            }
          }
          return original.apply(this, args);
        };
        con[level] = wrapped;
      }
    }
  } catch {
    // Capture is best-effort only.
  }
}

/** Let logger.ts write its own console line without double-recording it. */
export function withConsoleCaptureSilenced<T>(fn: () => T): T {
  consoleCapturePaused += 1;
  try {
    return fn();
  } finally {
    consoleCapturePaused = Math.max(0, consoleCapturePaused - 1);
  }
}

// ---------------------------------------------------------------- report

export interface ErrorLogReportOptions {
  version?: string;
  provider?: string;
  now?: Date | number;
  userAgent?: string;
  online?: boolean;
  mode?: string;
  pathname?: string;
}

function pad2(n: number): string {
  return `${n}`.padStart(2, "0");
}

function formatLocalDateTime(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatEntryTimestamp(ts: number): string {
  const date = new Date(ts);
  return `${formatLocalDateTime(date)}.${String(date.getMilliseconds()).padStart(3, "0")}`;
}

function currentProviderSafe(): string {
  try {
    return get(activeProvider) === "somtoday" ? "somtoday" : "magister";
  } catch {
    return "onbekend";
  }
}

function currentPathnameSafe(): string {
  try {
    if (
      typeof location !== "undefined" &&
      typeof location.pathname === "string" &&
      location.pathname
    ) {
      return sanitizePath(location.pathname) || "/";
    }
  } catch {
    // ignore
  }
  return "onbekend";
}

function currentUserAgentSafe(): string {
  try {
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.userAgent === "string" &&
      navigator.userAgent
    ) {
      return truncate(redactText(navigator.userAgent), 300);
    }
  } catch {
    // ignore
  }
  return "onbekend";
}

function currentOnlineSafe(): string {
  try {
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.onLine === "boolean"
    ) {
      return navigator.onLine ? "ja" : "nee";
    }
  } catch {
    // ignore
  }
  return "onbekend";
}

function currentBuildModeSafe(): string {
  try {
    const env = (import.meta as unknown as { env?: Record<string, unknown> })
      .env;
    if (env) {
      if (typeof env.MODE === "string" && env.MODE) return env.MODE;
      if (env.DEV === true) return "development";
      if (env.PROD === true) return "production";
    }
  } catch {
    // ignore
  }
  return "onbekend";
}

function formatEntryMeta(meta: ErrorLogMeta | undefined): string {
  if (!meta) return "";
  const parts: string[] = [];
  if (meta.status !== undefined) parts.push(`status=${meta.status}`);
  if (meta.ref) parts.push(`ref=${meta.ref}`);
  if (meta.op) parts.push(`op=${meta.op}`);
  if (meta.durationMs !== undefined)
    parts.push(`durationMs=${meta.durationMs}`);
  if (meta.method) parts.push(`method=${meta.method}`);
  if (meta.page) parts.push(`page=${meta.page}`);
  if (meta.path) parts.push(`path=${meta.path}`);
  if (meta.source) parts.push(`source=${meta.source}`);
  if (meta.provider) parts.push(`provider=${meta.provider}`);
  if (meta.error) parts.push(`error=${meta.error}`);
  if (meta.stack)
    parts.push(`stack=${truncate(meta.stack.replace(/\s+/g, " "), 500)}`);
  return parts.length > 0 ? ` | ${parts.join(" ")}` : "";
}

/** Build the copyable text report (newest-first, redacted, bounded size). */
export function buildErrorLogReport(
  options: ErrorLogReportOptions = {},
): string {
  const now =
    options.now instanceof Date
      ? options.now
      : new Date(options.now ?? Date.now());
  const version = options.version ?? (APP_VERSION || "onbekend");
  const provider = options.provider ?? currentProviderSafe();
  const pathname = options.pathname ?? currentPathnameSafe();
  const userAgent = options.userAgent ?? currentUserAgentSafe();
  const online =
    options.online === undefined
      ? currentOnlineSafe()
      : options.online
        ? "ja"
        : "nee";
  const mode = options.mode ?? currentBuildModeSafe();
  const list = getErrorLogEntries();

  const lines: string[] = [
    "Friday foutlog (web)",
    `Gegenereerd: ${formatLocalDateTime(now)}`,
    `Versie: ${version || "onbekend"}`,
    `Provider: ${provider || "onbekend"}`,
    `Pagina: ${pathname || "onbekend"}`,
    `Browser: ${userAgent || "onbekend"}`,
    `Online: ${online}`,
    `Modus: ${mode || "onbekend"}`,
    `Regels: ${list.length}`,
    "Geen wachtwoorden/tokens meegestuurd.",
    "",
    "--- Foutlog (nieuwste eerst) ---",
  ];

  if (list.length === 0) {
    lines.push("(nog geen gebeurtenissen vastgelegd)");
  } else {
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      const line = `[${formatEntryTimestamp(entry.ts)}] ${entry.level.toUpperCase()} ${entry.scope}: ${entry.message}${formatEntryMeta(entry.meta)}`;
      const nextLength =
        lines.reduce((sum, item) => sum + item.length + 1, 0) + line.length + 1;
      if (nextLength > MAX_REPORT_CHARS) {
        lines.push(
          `… (${list.length - i} oudere regels weggelaten wegens lengtelimiet)`,
        );
        break;
      }
      lines.push(line);
    }
  }

  return lines.join("\n");
}

export interface CopyErrorLogResult {
  ok: boolean;
  text: string;
}

/** Copy the report to the clipboard with a legacy fallback; never throws. */
export async function copyErrorLogReport(): Promise<CopyErrorLogResult> {
  let text = "";
  try {
    text = buildErrorLogReport();
  } catch {
    text = "Friday foutlog (web)\nGeen wachtwoorden/tokens meegestuurd.";
  }
  try {
    const clipboard =
      typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clipboard && typeof clipboard.writeText === "function") {
      await clipboard.writeText(text);
      return { ok: true, text };
    }
  } catch {
    // Fall back to the legacy selection copy below.
  }
  try {
    if (
      typeof document !== "undefined" &&
      typeof document.createElement === "function" &&
      typeof document.execCommand === "function"
    ) {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body?.appendChild(textarea);
      try {
        textarea.select();
        if (document.execCommand("copy")) return { ok: true, text };
      } finally {
        textarea.remove();
      }
    }
  } catch {
    // Ignore; caller shows the manual-copy panel.
  }
  return { ok: false, text };
}
