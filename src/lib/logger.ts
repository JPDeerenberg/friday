/**
 * Kleine logger voor de offline-opslag en andere achtergrondtaken.
 *
 * In de Tauri-app schrijft hij via `@tauri-apps/plugin-log` naar
 * `friday.log` (zodat een gemiste stap later terug te vinden is in het
 * logbestand); in de browser/PWA blijft het bij de console. De plugin wordt
 * pas dynamisch geladen als we echt in Tauri draaien, zodat de web-build en
 * tests geen Tauri-runtime nodig hebben.
 *
 * Nooit gooien: loggen mag een taak nooit laten mislukken.
 */

import { recordErrorLog, withConsoleCaptureSilenced } from "./error-log.ts";

type Level = "info" | "warn" | "error";
type Plugin = typeof import("@tauri-apps/plugin-log");

const MAX_META_CHARS = 800;
const MAX_PENDING = 50;

let plugin: Plugin | null = null;
let pluginLoading = false;
const pending: Array<{ level: Level; text: string }> = [];

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI__" in window || "__TAURI_INTERNALS__" in window)
  );
}

/** Meta mag nooit een logregel laten crashen (circulair, Error, BigInt, ...). */
function formatMeta(meta: unknown): string {
  if (meta === undefined || meta === null) return "";
  if (meta instanceof Error) return `${meta.name}: ${meta.message}`;
  if (typeof meta === "string") return meta;
  try {
    const seen = new WeakSet<object>();
    const json = JSON.stringify(meta, (_key, value) => {
      if (typeof value === "bigint") return value.toString();
      if (value instanceof Error) return `${value.name}: ${value.message}`;
      if (value && typeof value === "object") {
        if (seen.has(value)) return "[circular]";
        seen.add(value);
      }
      return value;
    });
    return json ?? String(meta);
  } catch {
    try {
      return String(meta);
    } catch {
      return "[meta]";
    }
  }
}

function format(scope: string, message: string, meta?: unknown): string {
  const text = `[${scope}] ${message}`;
  const extra = formatMeta(meta);
  if (!extra) return text;
  return `${text} ${extra.length > MAX_META_CHARS ? `${extra.slice(0, MAX_META_CHARS)}…` : extra}`;
}

function sendToPlugin(level: Level, text: string): void {
  if (!plugin) return;
  try {
    const fn = plugin[level];
    void fn(text).catch(() => {});
  } catch {
    // Plugin niet beschikbaar (bv. tijdens afsluiten): console volstaat.
  }
}

function ensurePlugin(): void {
  if (plugin || pluginLoading || !isTauriRuntime()) return;
  pluginLoading = true;
  void import("@tauri-apps/plugin-log")
    .then((mod) => {
      plugin = mod;
      for (const item of pending.splice(0)) sendToPlugin(item.level, item.text);
    })
    .catch(() => {
      // Geen plugin (web/preview of ontbrekende capability): console fallback.
    })
    .finally(() => {
      pluginLoading = false;
    });
}

function write(level: Level, text: string): void {
  try {
    const log =
      level === "info"
        ? console.info
        : level === "warn"
          ? console.warn
          : console.error;
    withConsoleCaptureSilenced(() => log.call(console, text));
  } catch {
    // Console kan ontbreken in een minimale runtime.
  }

  if (plugin) {
    sendToPlugin(level, text);
    return;
  }
  if (!isTauriRuntime()) return;
  if (pending.length >= MAX_PENDING) pending.shift();
  pending.push({ level, text });
  ensurePlugin();
}

export function logInfo(scope: string, message: string, meta?: unknown): void {
  try {
    write("info", format(scope, message, meta));
  } catch {
    // Nooit gooien.
  }
}

export function logWarn(scope: string, message: string, meta?: unknown): void {
  try {
    recordErrorLog("warn", scope, message, meta);
    write("warn", format(scope, message, meta));
  } catch {
    // Nooit gooien.
  }
}

export function logError(scope: string, message: string, meta?: unknown): void {
  try {
    recordErrorLog("error", scope, message, meta);
    write("error", format(scope, message, meta));
  } catch {
    // Nooit gooien.
  }
}
