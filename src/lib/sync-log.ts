/**
 * Local sync run log (Phase 1.6).
 *
 * Keeps the last 20 sync attempts in localStorage for troubleshooting. Only
 * metadata, keys and counts are stored — never values (no grades, tokens,
 * messages, notes, ...). Keys are validated to a strict character set so a
 * value can never slip into a key entry.
 */
import type { SyncCategory } from "./sync-types.ts";

export const SYNC_LOG_KEY = "friday_sync_log_v1";
export const SYNC_LOG_LIMIT = 20;
export const SYNC_LOG_MAX_KEYS_PER_CATEGORY = 100;
export const SYNC_LOG_SHORT_DEVICE_ID = 8;

export const SYNC_LOG_TRIGGERS = [
  "manual",
  "change",
  "focus",
  "hidden",
  "retry",
  "auto",
] as const;

export type SyncLogTrigger = (typeof SYNC_LOG_TRIGGERS)[number];
export type SyncLogDirection = "both" | "push" | "pull";

export interface SyncLogKeyGroup {
  count: number;
  keys: string[];
}

export interface SyncLogRun {
  at: number;
  trigger: SyncLogTrigger;
  direction: SyncLogDirection;
  docFound: boolean;
  sent: Record<string, SyncLogKeyGroup>;
  received: Record<string, SyncLogKeyGroup>;
  failedSteps: string[];
  deviceId: string;
  appVersion: string;
}

type LogStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): LogStorage | null {
  try {
    if (typeof localStorage !== "undefined" && localStorage)
      return localStorage;
  } catch {
    // storage blocked
  }
  return null;
}

function cleanKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  if (key.length === 0 || key.length > 160) return null;
  return /^[A-Za-z0-9_.:-]+$/.test(key) ? key : null;
}

function cleanCategory(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const category = raw.trim();
  if (category.length === 0 || category.length > 40) return null;
  return /^[A-Za-z][A-Za-z0-9]*$/.test(category) ? category : null;
}

function cleanLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const label = raw.trim();
  if (label.length === 0 || label.length > 80) return null;
  return /^[A-Za-z0-9 _.:/-]+$/.test(label) ? label : null;
}

function cleanDeviceId(raw: unknown): string {
  if (typeof raw !== "string") return "onbekend";
  const id = raw.trim().replace(/[^A-Za-z0-9_-]/g, "");
  if (!id) return "onbekend";
  return id.slice(0, SYNC_LOG_SHORT_DEVICE_ID);
}

export function shortDeviceId(raw: unknown): string {
  return cleanDeviceId(raw);
}

function cleanAppVersion(raw: unknown): string {
  if (typeof raw !== "string") return "onbekend";
  const version = raw.trim();
  if (!version || version.length > 32) return "onbekend";
  return /^[A-Za-z0-9.+-]+$/.test(version) ? version : "onbekend";
}

function sanitizeGroups(raw: unknown): Record<string, SyncLogKeyGroup> {
  const out: Record<string, SyncLogKeyGroup> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [rawCategory, rawGroup] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    const category = cleanCategory(rawCategory);
    if (!category) continue;
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) {
      continue;
    }
    const group = rawGroup as { keys?: unknown; count?: unknown };
    const keys: string[] = [];
    if (Array.isArray(group.keys)) {
      for (const rawKey of group.keys) {
        const key = cleanKey(rawKey);
        if (key && !keys.includes(key)) keys.push(key);
        if (keys.length >= SYNC_LOG_MAX_KEYS_PER_CATEGORY) break;
      }
    }
    let count =
      typeof group.count === "number" &&
      Number.isFinite(group.count) &&
      group.count >= 0
        ? Math.floor(group.count)
        : keys.length;
    if (count < keys.length) count = keys.length;
    out[category] = { count, keys };
  }
  return out;
}

/** Group sync entries into per-category key lists with counts (no values). */
export function groupSyncKeys(
  entries: Iterable<{ key: string; category: SyncCategory | string }>,
): Record<string, SyncLogKeyGroup> {
  const byCategory = new Map<string, Set<string>>();
  for (const entry of entries) {
    const key = cleanKey(entry?.key);
    const category = cleanCategory(entry?.category);
    if (!key || !category) continue;
    let set = byCategory.get(category);
    if (!set) {
      set = new Set<string>();
      byCategory.set(category, set);
    }
    set.add(key);
  }
  const out: Record<string, SyncLogKeyGroup> = {};
  for (const category of [...byCategory.keys()].sort()) {
    const allKeys = [...(byCategory.get(category) ?? [])].sort();
    out[category] = {
      count: allKeys.length,
      keys: allKeys.slice(0, SYNC_LOG_MAX_KEYS_PER_CATEGORY),
    };
  }
  return out;
}

export function sanitizeSyncLogRun(raw: unknown): SyncLogRun | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  if (typeof src.at !== "number" || !Number.isFinite(src.at)) return null;
  if (!SYNC_LOG_TRIGGERS.includes(src.trigger as SyncLogTrigger)) return null;
  if (
    src.direction !== "both" &&
    src.direction !== "push" &&
    src.direction !== "pull"
  ) {
    return null;
  }
  const failedSteps: string[] = [];
  if (Array.isArray(src.failedSteps)) {
    for (const step of src.failedSteps) {
      const label = cleanLabel(step);
      if (label && !failedSteps.includes(label)) failedSteps.push(label);
      if (failedSteps.length >= 20) break;
    }
  }
  return {
    at: Math.floor(src.at),
    trigger: src.trigger as SyncLogTrigger,
    direction: src.direction,
    docFound: src.docFound === true,
    sent: sanitizeGroups(src.sent),
    received: sanitizeGroups(src.received),
    failedSteps,
    deviceId: cleanDeviceId(src.deviceId),
    appVersion: cleanAppVersion(src.appVersion),
  };
}

/** Newest first, capped at SYNC_LOG_LIMIT; unreadable/corrupt entries dropped. */
export function loadSyncLog(
  storage: LogStorage | null = defaultStorage(),
): SyncLogRun[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(SYNC_LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const runs: SyncLogRun[] = [];
    for (const item of parsed) {
      const run = sanitizeSyncLogRun(item);
      if (run) runs.push(run);
      if (runs.length >= SYNC_LOG_LIMIT) break;
    }
    return runs;
  } catch {
    return [];
  }
}

export function appendSyncLogRun(
  run: SyncLogRun,
  storage: LogStorage | null = defaultStorage(),
): SyncLogRun | null {
  const clean = sanitizeSyncLogRun(run);
  if (!clean) return null;
  const runs = [clean, ...loadSyncLog(storage)].slice(0, SYNC_LOG_LIMIT);
  try {
    storage?.setItem(SYNC_LOG_KEY, JSON.stringify(runs));
  } catch {
    // Storage full/blocked: the log is diagnostic only, never block a sync.
  }
  return clean;
}

export function clearSyncLog(
  storage: LogStorage | null = defaultStorage(),
): void {
  try {
    storage?.removeItem(SYNC_LOG_KEY);
  } catch {
    // ignore
  }
}

function formatGroups(groups: Record<string, SyncLogKeyGroup>): string {
  const categories = Object.keys(groups).sort();
  if (categories.length === 0) return "geen";
  return categories
    .map((category) => {
      const { count, keys } = groups[category];
      const list = keys.join(", ");
      const extra = count > keys.length ? ` (+${count - keys.length})` : "";
      return list
        ? `${category} (${count}): ${list}${extra}`
        : `${category} (${count})${extra}`;
    })
    .join("; ");
}

function safeLogDate(at: number): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "ongeldige datum";
  try {
    return date.toISOString();
  } catch {
    return "ongeldige datum";
  }
}

/** Plain-text log for "Kopieer logboek": keys and counts only, no values. */
export function formatSyncLog(runs: readonly SyncLogRun[]): string {
  const safe = runs
    .map((run) => sanitizeSyncLogRun(run))
    .filter((run): run is SyncLogRun => run !== null)
    .slice(0, SYNC_LOG_LIMIT);
  const lines = [
    `Friday sync-logboek (${safe.length} ${safe.length === 1 ? "ronde" : "rondes"}; alleen sleutels en aantallen, geen inhoud).`,
  ];
  for (const run of safe) {
    lines.push(
      `[${safeLogDate(run.at)}] trigger=${run.trigger} direction=${run.direction} docFound=${run.docFound ? "ja" : "nee"} device=${run.deviceId} app=${run.appVersion}`,
    );
    lines.push(`  verzonden: ${formatGroups(run.sent)}`);
    lines.push(`  ontvangen: ${formatGroups(run.received)}`);
    lines.push(
      `  mislukt: ${run.failedSteps.length > 0 ? run.failedSteps.join(", ") : "geen"}`,
    );
  }
  return lines.join("\n");
}
