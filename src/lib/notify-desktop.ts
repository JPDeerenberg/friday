/**
 * Desktop notifier bridge (N-4/N-8): builds the `notify_prefs.json` payload the
 * standalone Rust notification service reads every tick and checks the
 * service's heartbeat so the in-app TS engine can stand down (single-writer
 * rule, never two notifiers on desktop).
 *
 * Pure helpers are exportable for node tests; Tauri calls go through the
 * global bridge (`window.__TAURI__` / `__TAURI_INTERNALS__`) so no extra
 * runtime import is needed in plain web builds.
 */

/** Service heartbeat is considered fresh for 3 minutes (N-8). */
export const NOTIFY_SERVICE_FRESH_MS = 3 * 60 * 1000;
const MAX_OPENED_IDS = 5000;

export interface DesktopNotifyPrefs {
  notifyEnabled: boolean;
  notifyIntervalMinutes: number;
  notifyMessages: boolean;
  notifyGrades: boolean;
  notifyDeadlines: boolean;
  notifyCalendar: boolean;
  notifyAutoDnd: boolean;
  notifyNightSleep: boolean;
  notifyNightSleepStart: number;
  notifyNightSleepEnd: number;
  /** Fail-closed when unknown: true means hide until grade id is opened. */
  gradeReveal: boolean;
  openedGradeIds: number[];
  updatedAt: number;
}

/** Structural subset of `userSettings` needed for prefs. */
export interface DesktopNotifySettingsSource {
  notifyEnabled?: boolean;
  notifyIntervalMinutes?: number;
  notifyMessages?: boolean;
  notifyGrades?: boolean;
  notifyDeadlines?: boolean;
  notifyCalendar?: boolean;
  notifyAutoDnd?: boolean;
  notifyNightSleep?: boolean;
  notifyNightSleepStart?: number;
  notifyNightSleepEnd?: number;
  gradeReveal?: boolean;
}

const GRADE_REVEAL_STORAGE_KEY = "friday_grade_reveal_v2";
const LEGACY_GRADE_REVEAL_KEY = "friday_grade_reveal";

function clampHour(value: unknown, fallback: number): number {
  const n =
    typeof value === "number" && Number.isFinite(value)
      ? Math.trunc(value)
      : fallback;
  return Math.min(23, Math.max(0, n));
}

/** Notifier service floor is 15 minutes (N-6); upper bound one day. */
export function clampNotifierIntervalMinutes(value: unknown): number {
  const n =
    typeof value === "number" && Number.isFinite(value)
      ? Math.trunc(value)
      : 15;
  return Math.min(24 * 60, Math.max(15, n));
}

export function sanitizeOpenedGradeIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const raw of value) {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n)) continue;
    const id = Math.trunc(n);
    if (id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_OPENED_IDS) break;
  }
  return out;
}

/** Read opened grade ids from the reveal state in localStorage, safely. */
export function readOpenedGradeIdsFromStorage(storage?: {
  getItem(key: string): string | null;
}): number[] {
  let store = storage;
  if (!store) {
    if (typeof localStorage === "undefined") return [];
    store = localStorage;
  }
  const parse = (raw: string | null): unknown => {
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };
  try {
    const modern = parse(store.getItem(GRADE_REVEAL_STORAGE_KEY)) as {
      opened?: unknown;
    } | null;
    if (modern && typeof modern === "object" && Array.isArray(modern.opened)) {
      return sanitizeOpenedGradeIds(modern.opened);
    }
    const legacy = parse(store.getItem(LEGACY_GRADE_REVEAL_KEY)) as {
      opened?: unknown;
    } | null;
    if (legacy && typeof legacy === "object" && Array.isArray(legacy.opened)) {
      return sanitizeOpenedGradeIds(legacy.opened);
    }
  } catch {
    // storage blocked/corrupt -> fail closed with no opened ids
  }
  return [];
}

export function buildDesktopNotifyPrefs(
  settings: DesktopNotifySettingsSource,
  gradeReveal: boolean | undefined,
  openedGradeIds: unknown,
  nowMs: number = Date.now(),
): DesktopNotifyPrefs {
  return {
    notifyEnabled: settings.notifyEnabled !== false,
    notifyIntervalMinutes: clampNotifierIntervalMinutes(
      settings.notifyIntervalMinutes,
    ),
    notifyMessages: settings.notifyMessages !== false,
    notifyGrades: settings.notifyGrades !== false,
    notifyDeadlines: settings.notifyDeadlines !== false,
    notifyCalendar: settings.notifyCalendar !== false,
    notifyAutoDnd: settings.notifyAutoDnd === true,
    notifyNightSleep: settings.notifyNightSleep === true,
    notifyNightSleepStart: clampHour(settings.notifyNightSleepStart, 22),
    notifyNightSleepEnd: clampHour(settings.notifyNightSleepEnd, 7),
    // Fail closed: missing/unknown reveal state hides grade details.
    gradeReveal: (gradeReveal ?? settings.gradeReveal) !== false,
    openedGradeIds: sanitizeOpenedGradeIds(openedGradeIds),
    updatedAt: nowMs,
  };
}

export interface NotifyHeartbeatLike {
  lastCheck?: unknown;
}

export function heartbeatIsFresh(
  heartbeat: NotifyHeartbeatLike | null | undefined,
  nowMs: number,
): boolean {
  if (!heartbeat || typeof heartbeat !== "object") return false;
  const lastCheck = heartbeat.lastCheck;
  if (typeof lastCheck !== "number" || !Number.isFinite(lastCheck)) {
    return false;
  }
  const age = nowMs - lastCheck;
  // Tolerate a little clock skew in the future, but not an ancient heartbeat.
  return age >= -60_000 && age < NOTIFY_SERVICE_FRESH_MS;
}

/** True inside a desktop Tauri webview (never web, Android or iOS). */
export function isDesktopTauriRuntime(host: unknown = globalThis): boolean {
  const w = host as {
    __TAURI__?: unknown;
    __TAURI_INTERNALS__?: unknown;
    navigator?: { userAgent?: string };
  };
  const hasTauri = !!w?.__TAURI__ || !!w?.__TAURI_INTERNALS__;
  if (!hasTauri) return false;
  const ua =
    w?.navigator?.userAgent ??
    (typeof navigator !== "undefined" ? navigator.userAgent : "");
  return !/Android|iPhone|iPad|iPod/i.test(ua);
}

type InvokeFn = (
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export function desktopInvokeFn(host: unknown = globalThis): InvokeFn | null {
  const w = host as {
    __TAURI__?: { core?: { invoke?: unknown } };
    __TAURI_INTERNALS__?: { invoke?: unknown };
  };
  const a = w?.__TAURI__?.core?.invoke;
  if (typeof a === "function") return a as InvokeFn;
  const b = w?.__TAURI_INTERNALS__?.invoke;
  if (typeof b === "function") return b as InvokeFn;
  return null;
}

export async function desktopInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>,
  host: unknown = globalThis,
): Promise<T> {
  const invoke = desktopInvokeFn(host);
  if (!invoke) throw new Error("Desktop bridge niet beschikbaar");
  return (await invoke(cmd, args)) as T;
}

export async function syncDesktopNotifyPrefs(
  settings: DesktopNotifySettingsSource,
  gradeReveal: boolean,
  openedGradeIds: number[],
  nowMs: number = Date.now(),
  host: unknown = globalThis,
): Promise<boolean> {
  if (!isDesktopTauriRuntime(host)) return false;
  const prefs = buildDesktopNotifyPrefs(
    settings,
    gradeReveal,
    openedGradeIds,
    nowMs,
  );
  try {
    await desktopInvoke("write_desktop_notify_prefs", { prefs }, host);
    return true;
  } catch (e) {
    console.warn("[Notify] could not write desktop prefs", e);
    return false;
  }
}

export async function getDesktopNotifierStatus(
  host: unknown = globalThis,
): Promise<Record<string, unknown> | null> {
  if (!isDesktopTauriRuntime(host)) return null;
  try {
    return await desktopInvoke<Record<string, unknown>>(
      "get_desktop_notifier_status",
      undefined,
      host,
    );
  } catch (e) {
    console.warn("[Notify] could not read desktop notifier status", e);
    return null;
  }
}

/** Service heartbeat <3 min old -> the service owns seen-state/polling. */
export async function isDesktopNotifyServiceActive(
  host: unknown = globalThis,
): Promise<boolean> {
  if (!isDesktopTauriRuntime(host)) return false;
  try {
    const status = await desktopInvoke<Record<string, unknown>>(
      "get_desktop_notifier_status",
      undefined,
      host,
    );
    return status?.active === true;
  } catch {
    return false;
  }
}
