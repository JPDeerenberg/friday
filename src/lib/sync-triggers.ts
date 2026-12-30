/**
 * Automatic sync triggers (Phase 1.3): watch every data source collectLocal
 * reads and schedule a sync after a quiet period, plus focus / hide flush and
 * rate-limit backoff. Start/stop with sync-service's scheduleAutoSync lifecycle.
 */
import { get } from "svelte/store";
import { userSettings, letterScan } from "./stores.ts";
import { friends } from "./friends-store.ts";
import { quests, xpLedger } from "./quests-store.ts";
import { casino } from "./casino-store.ts";
import { gradeRevealState } from "./grade-reveal.ts";
import { stockTrades } from "./stocks-store.ts";
import { todos, todosLoaded } from "./todos-store.ts";
import {
  collectSyncedSettings,
  mergeSyncCategories,
  SYNC_SETTINGS_KEY,
} from "./sync-types.ts";
import {
  classifySyncError,
  nextBackoffDelayMs,
  type SyncErrorInfo,
} from "./sync-health.ts";

export const SYNC_TRIGGER_DEBOUNCE_MS = 15_000;
export const SYNC_TRIGGER_MIN_INTERVAL_MS = 60_000;
export const SYNC_TRIGGER_FOCUS_MIN_AGE_MS = 60_000;

export type SyncTriggerReason = "change" | "focus" | "hidden" | "retry";

export interface SyncTriggerRecord {
  reason: SyncTriggerReason;
  at: number;
}

export interface SyncTriggerOptions {
  personId: number;
  run: (reason: SyncTriggerReason) => Promise<void> | void;
  /** False when offline / sync disabled / encrypted and locked. */
  canRun?: () => boolean;
  /** Last persisted successful sync timestamp, used for the focus threshold. */
  getLastSyncAt?: () => number | null;
  now?: () => number;
  /** Injectable RNG for deterministic backoff in tests. */
  random?: () => number;
  debounceMs?: number;
  minIntervalMs?: number;
  focusMinAgeMs?: number;
}

interface ActiveState {
  options: SyncTriggerOptions;
  unsubscribers: Array<() => void>;
  cleanups: Array<() => void>;
  win: Window | null;
  doc: Document | null;
}

const WATCHED_STORAGE_KEYS = new Set([
  "calendar_overrides",
  "grade_combinations",
  "bronnen_current_items",
  "bronnen_path_history",
  "grades_ui_state",
  "letter_grade_scan",
  SYNC_SETTINGS_KEY,
]);

const CHANGE_EVENTS: Array<[string, string]> = [
  ["friday:ai-schedule-changed", "plan"],
  ["friday:ai-notes-changed", "notes"],
  ["friday:ai-chats-changed", "chats"],
  ["friday:ai-config-changed", "ai"],
];

let active: ActiveState | null = null;
let suppressDepth = 0;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let pendingChanges = false;
let changeSeq = 0;
let lastRunAt: number | null = null;
let backoffUntil = 0;
let failures = 0;
let failureDuringRun = false;
let lastSyncSettingsSig: string | null = null;
let lastReason: SyncTriggerReason | null = null;
let triggerHistory: SyncTriggerRecord[] = [];

function now(): number {
  return active?.options.now?.() ?? Date.now();
}

function minIntervalMs(): number {
  return active?.options.minIntervalMs ?? SYNC_TRIGGER_MIN_INTERVAL_MS;
}

function debounceMs(): number {
  return active?.options.debounceMs ?? SYNC_TRIGGER_DEBOUNCE_MS;
}

function canRun(): boolean {
  return active?.options.canRun ? active.options.canRun() : true;
}

function clearDebounce(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
}

function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function readSyncSettingsSig(raw: string | null): string {
  try {
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const enabled =
      typeof parsed?.enabled === "boolean" ? parsed.enabled : true;
    return JSON.stringify({
      enabled,
      categories: mergeSyncCategories(
        parsed?.categories as Parameters<typeof mergeSyncCategories>[0],
      ),
    });
  } catch {
    return "invalid";
  }
}

function safeLocalStorage(): Storage | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // storage blocked
  }
  return null;
}

function armChangeDebounce(): void {
  if (!active || suppressDepth > 0) return;
  const nowMs = now();
  if (backoffUntil > nowMs) {
    clearDebounce();
    return;
  }
  clearDebounce();
  const last = lastRunAt ?? -Infinity;
  const due = Math.max(nowMs + debounceMs(), last + minIntervalMs());
  debounceTimer = setTimeout(
    () => {
      debounceTimer = null;
      void attemptRun("change", false);
    },
    Math.max(0, due - nowMs),
  );
}

function markChanged(_source: string): void {
  if (!active || suppressDepth > 0) return;
  changeSeq += 1;
  pendingChanges = true;
  // A change during an in-flight run is re-armed by runNow once it finishes;
  // arming now would only fire while `running` and be dropped.
  if (running) return;
  armChangeDebounce();
}

function armRetry(delayMs: number): void {
  clearRetry();
  retryTimer = setTimeout(
    () => {
      retryTimer = null;
      void attemptRun("retry", false);
    },
    Math.max(0, delayMs),
  );
}

function handleFailure(delayMs: number | null): void {
  if (!active) return;
  failureDuringRun = true;
  clearDebounce();
  if (delayMs == null) {
    // Non-retryable (unreadable remote, wrong password, too large): do not
    // leave a permanent pending flag that focus/hidden would retry forever.
    pendingChanges = false;
    backoffUntil = 0;
    clearRetry();
    return;
  }
  pendingChanges = true;
  failures += 1;
  backoffUntil = now() + delayMs;
  armRetry(delayMs);
}

function failureDelay(error: unknown): number | null {
  const info: SyncErrorInfo = classifySyncError(error);
  if (!info.retryable) return null;
  return nextBackoffDelayMs(Math.max(1, failures + 1), {
    random: active?.options.random,
  });
}

async function runNow(reason: SyncTriggerReason): Promise<void> {
  if (!active || running) return;
  running = true;
  failureDuringRun = false;
  clearDebounce();
  const startedAt = now();
  lastRunAt = startedAt;
  lastReason = reason;
  triggerHistory.push({ reason, at: startedAt });
  if (triggerHistory.length > 20) triggerHistory.shift();
  const seqAtStart = changeSeq;
  let succeeded = false;
  try {
    await active.options.run(reason);
    if (!failureDuringRun) {
      failures = 0;
      backoffUntil = 0;
      clearRetry();
      if (changeSeq === seqAtStart) pendingChanges = false;
      succeeded = true;
    }
  } catch (err) {
    handleFailure(failureDelay(err));
  } finally {
    if (active) lastRunAt = now();
    running = false;
    if (active && succeeded && (pendingChanges || changeSeq !== seqAtStart)) {
      armChangeDebounce();
    }
  }
}

async function attemptRun(
  reason: SyncTriggerReason,
  bypassMinInterval: boolean,
): Promise<void> {
  if (!active || running) return;
  const nowMs = now();
  if (backoffUntil > nowMs) {
    armRetry(backoffUntil - nowMs);
    return;
  }
  if (!canRun()) return;
  if (!bypassMinInterval && lastRunAt != null) {
    const wait = lastRunAt + minIntervalMs() - nowMs;
    if (wait > 0) {
      if (reason === "change") {
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void attemptRun("change", false);
        }, wait);
      } else {
        armRetry(wait);
      }
      return;
    }
  }
  await runNow(reason);
}

export function notifyLocalDataChanged(source = "local"): void {
  markChanged(source);
}

export function withSyncTriggersSuppressed<T>(
  fn: () => Promise<T> | T,
): Promise<T> {
  suppressDepth += 1;
  return (async () => {
    try {
      return await fn();
    } finally {
      suppressDepth = Math.max(0, suppressDepth - 1);
    }
  })();
}

/** Sync-service calls this when a run failed, to arm backoff/retry. */
export function noteSyncTriggerFailure(retryDelayMs: number | null): void {
  if (!active) return;
  handleFailure(retryDelayMs);
}

/** Sync-service calls this when any sync (manual or automatic) starts. */
export function noteSyncTriggerRunStarted(): void {
  if (!active) return;
  lastRunAt = now();
}

/** True while an automatic retry is pending; periodic auto-sync skips it. */
export function isSyncTriggerBackoffActive(): boolean {
  return !!active && (retryTimer != null || backoffUntil > now());
}

export function clearSyncTriggerBackoff(): void {
  clearRetry();
  backoffUntil = 0;
  failures = 0;
}

export function getLastSyncTriggerReason(): SyncTriggerReason | null {
  return lastReason;
}

export function getSyncTriggerHistory(): readonly SyncTriggerRecord[] {
  return triggerHistory;
}

function serializeStoreValue(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function watchStore<T>(
  store: { subscribe(fn: (value: T) => void): () => void },
  onChange: (value: T) => void,
): () => void {
  let first = true;
  let last: string | undefined;
  return store.subscribe((value) => {
    const serialized = serializeStoreValue(value);
    if (first) {
      first = false;
      last = serialized;
      return;
    }
    if (serialized !== undefined && serialized === last) return;
    last = serialized;
    onChange(value);
  });
}

function installStorageHooks(storage: Storage | null): (() => void) | null {
  if (!storage) return null;
  const target: any =
    typeof Storage !== "undefined" ? Storage.prototype : storage;
  const origSet = target.setItem as
    ((this: Storage, key: string, value: string) => void) | undefined;
  const origRemove = target.removeItem as
    ((this: Storage, key: string) => void) | undefined;
  const origGet = target.getItem as
    ((this: Storage, key: string) => string | null) | undefined;
  if (
    typeof origSet !== "function" ||
    typeof origRemove !== "function" ||
    typeof origGet !== "function"
  ) {
    return null;
  }
  const handle = (key: string, before: string | null, after: string | null) => {
    if (!WATCHED_STORAGE_KEYS.has(key)) return;
    if (key === SYNC_SETTINGS_KEY) {
      const sig = readSyncSettingsSig(after);
      if (sig === lastSyncSettingsSig) return;
      lastSyncSettingsSig = sig;
      if (suppressDepth > 0) return;
      markChanged("sync-settings");
      return;
    }
    if (before === after) return;
    if (suppressDepth > 0) return;
    markChanged(key);
  };
  const wrappedSet = function (this: Storage, key: string, value: string) {
    const local = safeLocalStorage();
    if (local && this !== local) return origSet.call(this, key, value);
    const k = String(key);
    let before: string | null = null;
    try {
      before = origGet.call(this, k);
    } catch {
      // unreadable storage
    }
    const result = origSet.call(this, k, String(value));
    handle(k, before, String(value));
    return result;
  };
  const wrappedRemove = function (this: Storage, key: string) {
    const local = safeLocalStorage();
    if (local && this !== local) return origRemove.call(this, key);
    const k = String(key);
    let before: string | null = null;
    try {
      before = origGet.call(this, k);
    } catch {
      // unreadable storage
    }
    const result = origRemove.call(this, k);
    handle(k, before, null);
    return result;
  };
  try {
    target.setItem = wrappedSet;
    target.removeItem = wrappedRemove;
  } catch {
    return null;
  }
  return () => {
    try {
      if (target.setItem === wrappedSet) target.setItem = origSet;
      if (target.removeItem === wrappedRemove) target.removeItem = origRemove;
    } catch {
      // nothing to restore
    }
  };
}

export function startSyncTriggers(options: SyncTriggerOptions): void {
  if (active) {
    active.options = options;
    return;
  }
  const win = typeof window !== "undefined" ? window : null;
  const doc = typeof document !== "undefined" ? document : null;
  const storage = safeLocalStorage();
  const unsubscribers: Array<() => void> = [];
  const cleanups: Array<() => void> = [];
  active = { options, unsubscribers, cleanups, win, doc };
  pendingChanges = false;
  failures = 0;
  backoffUntil = 0;
  changeSeq = 0;
  lastReason = null;
  triggerHistory = [];
  lastSyncSettingsSig = readSyncSettingsSig(
    storage ? storage.getItem(SYNC_SETTINGS_KEY) : null,
  );
  lastRunAt = options.getLastSyncAt?.() ?? null;

  let lastUserSettingsSig = JSON.stringify([
    collectSyncedSettings(
      get(userSettings) as unknown as Record<string, unknown>,
    ),
    (get(userSettings) as unknown as { aiSchedule?: unknown }).aiSchedule,
  ]);
  let userSettingsFirst = true;
  unsubscribers.push(
    userSettings.subscribe((value) => {
      if (userSettingsFirst) {
        userSettingsFirst = false;
        return;
      }
      const obj = value as unknown as Record<string, unknown>;
      const sig = JSON.stringify([collectSyncedSettings(obj), obj.aiSchedule]);
      if (sig === lastUserSettingsSig) return;
      lastUserSettingsSig = sig;
      markChanged("settings");
    }),
  );
  unsubscribers.push(watchStore(letterScan, () => markChanged("letter-scan")));
  unsubscribers.push(watchStore(friends, () => markChanged("friends")));
  unsubscribers.push(watchStore(quests, () => markChanged("quests")));
  unsubscribers.push(watchStore(xpLedger, () => markChanged("xp-ledger")));
  unsubscribers.push(watchStore(casino, () => markChanged("casino")));
  unsubscribers.push(
    watchStore(gradeRevealState, () => markChanged("grade-reveal")),
  );
  unsubscribers.push(watchStore(stockTrades, () => markChanged("stocks")));
  unsubscribers.push(
    watchStore(todos, () => {
      if (!get(todosLoaded)) return;
      markChanged("todos");
    }),
  );

  for (const [eventName, source] of CHANGE_EVENTS) {
    if (!win) continue;
    const handler = () => markChanged(source);
    win.addEventListener(eventName, handler);
    cleanups.push(() => win.removeEventListener(eventName, handler));
  }

  const restoreStorage = installStorageHooks(storage);
  if (restoreStorage) cleanups.push(restoreStorage);

  if (win) {
    const onFocus = () => {
      if (!active || running) return;
      const nowMs = now();
      if (backoffUntil > nowMs) return;
      const minAge =
        active.options.focusMinAgeMs ?? SYNC_TRIGGER_FOCUS_MIN_AGE_MS;
      if (lastRunAt != null && nowMs - lastRunAt < minAge) return;
      if (!canRun()) return;
      void attemptRun("focus", true);
    };
    const onStorage = (event: StorageEvent) => {
      const key = event?.key;
      if (!key || !WATCHED_STORAGE_KEYS.has(key)) return;
      handleStorageEvent(key, event.oldValue ?? null, event.newValue ?? null);
    };
    win.addEventListener("focus", onFocus);
    win.addEventListener("storage", onStorage);
    cleanups.push(() => win.removeEventListener("focus", onFocus));
    cleanups.push(() => win.removeEventListener("storage", onStorage));
  }

  if (doc) {
    const onVisibility = () => {
      if (!active || running) return;
      const hidden = doc.hidden === true || doc.visibilityState === "hidden";
      if (!hidden || !pendingChanges) return;
      const nowMs = now();
      if (backoffUntil > nowMs) return;
      if (!canRun()) return;
      clearDebounce();
      void attemptRun("hidden", true);
    };
    doc.addEventListener("visibilitychange", onVisibility);
    cleanups.push(() =>
      doc.removeEventListener("visibilitychange", onVisibility),
    );
  }

  function handleStorageEvent(
    key: string,
    oldValue: string | null,
    newValue: string | null,
  ): void {
    if (!active) return;
    if (key === SYNC_SETTINGS_KEY) {
      const sig = readSyncSettingsSig(newValue);
      if (sig === lastSyncSettingsSig) return;
      lastSyncSettingsSig = sig;
      if (suppressDepth > 0) return;
      markChanged("sync-settings");
      return;
    }
    if (oldValue === newValue) return;
    if (suppressDepth > 0) return;
    markChanged(key);
  }
}

export function stopSyncTriggers(): void {
  if (active) {
    for (const unsub of active.unsubscribers) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    for (const cleanup of active.cleanups) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
  }
  active = null;
  clearDebounce();
  clearRetry();
  running = false;
  pendingChanges = false;
  changeSeq = 0;
  lastRunAt = null;
  backoffUntil = 0;
  failures = 0;
  failureDuringRun = false;
  lastSyncSettingsSig = null;
  lastReason = null;
  triggerHistory = [];
  suppressDepth = 0;
}
