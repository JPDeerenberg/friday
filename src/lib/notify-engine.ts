/**
 * Desktop/web notification engine.
 *
 * Polls the same four Magister sections as the Android background sync
 * (`SyncWorker` / `SyncStateManager.detectChanges`), sequentially and with a
 * little jitter, compares them with the persisted seen-state and hands the
 * resulting events to a Notification adapter.
 *
 * Android never runs this engine: Kotlin remains the only Android notifier.
 * Web notifications only work while the tab/PWA is open. There is deliberately
 * no server push: `crates/web-api` stays stateless and never sees tokens.
 */

import { openDB, type IDBPDatabase } from "idb";
import { addDays, todayAmsterdam } from "./ai-time.ts";
import {
  amsterdamHour,
  diffNotify,
  isNightSleepActive,
  type NotifyBaseline,
  type NotifyEvent,
  type NotifySections,
} from "./notify-diff.ts";
import type { NotifyAdapter, NotifyPermission } from "./notify-adapters.ts";
import {
  isDesktopNotifyServiceActive,
  readOpenedGradeIdsFromStorage,
} from "./notify-desktop.ts";

export const NOTIFY_INTERVAL_OPTIONS = [5, 10, 15, 30, 60] as const;
export const DEFAULT_NOTIFY_INTERVAL_MINUTES = 15;

export interface NotifyEngineSettings {
  /** Master switch. */
  enabled: boolean;
  intervalMinutes: number;
  notifyMessages: boolean;
  notifyGrades: boolean;
  notifyDeadlines: boolean;
  notifyCalendar: boolean;
  nightSleepEnabled: boolean;
  nightSleepStartHour: number;
  nightSleepEndHour: number;
  /** Grade reveal setting; fail-closed default is true (hide). */
  gradeReveal: boolean;
  /** Opened grade ids when grade reveal is on (from localStorage). */
  openedGradeIds: number[];
}

/** Shape of the relevant `userSettings` keys (kept structural for tests). */
export interface NotificationUserSettings {
  notifyEnabled?: boolean;
  notifyIntervalMinutes?: number;
  notifyMessages?: boolean;
  notifyGrades?: boolean;
  notifyDeadlines?: boolean;
  notifyCalendar?: boolean;
  notifyNightSleep?: boolean;
  notifyNightSleepStart?: number;
  notifyNightSleepEnd?: number;
  gradeReveal?: boolean;
}

export const DEFAULT_NOTIFY_ENGINE_SETTINGS: NotifyEngineSettings = {
  enabled: true,
  intervalMinutes: DEFAULT_NOTIFY_INTERVAL_MINUTES,
  notifyMessages: true,
  notifyGrades: true,
  notifyDeadlines: true,
  notifyCalendar: true,
  nightSleepEnabled: false,
  nightSleepStartHour: 22,
  nightSleepEndHour: 7,
  gradeReveal: true,
  openedGradeIds: [],
};

function clampHour(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? Math.trunc(value) : fallback;
  return Math.min(23, Math.max(0, Number.isFinite(n) ? n : fallback));
}

function clampInterval(value: unknown): number {
  const n =
    typeof value === "number" && Number.isFinite(value)
      ? Math.trunc(value)
      : DEFAULT_NOTIFY_INTERVAL_MINUTES;
  return (NOTIFY_INTERVAL_OPTIONS as readonly number[]).includes(n)
    ? n
    : DEFAULT_NOTIFY_INTERVAL_MINUTES;
}

/** Map the persisted `userSettings` (with defaults) to engine settings. */
export function notifySettingsFromUserSettings(
  settings: NotificationUserSettings,
  openedGradeIds?: number[],
): NotifyEngineSettings {
  return {
    enabled: settings.notifyEnabled !== false,
    intervalMinutes: clampInterval(settings.notifyIntervalMinutes),
    notifyMessages: settings.notifyMessages !== false,
    notifyGrades: settings.notifyGrades !== false,
    notifyDeadlines: settings.notifyDeadlines !== false,
    notifyCalendar: settings.notifyCalendar !== false,
    nightSleepEnabled: settings.notifyNightSleep === true,
    nightSleepStartHour: clampHour(settings.notifyNightSleepStart, 22),
    nightSleepEndHour: clampHour(settings.notifyNightSleepEnd, 7),
    // Fail closed when the setting is missing/corrupt.
    gradeReveal: settings.gradeReveal !== false,
    openedGradeIds: openedGradeIds ?? readOpenedGradeIdsFromStorage(),
  };
}

// ─── Seen-state in IndexedDB `friday-notify` ────────────────────────────────

const NOTIFY_DB = "friday-notify";
const NOTIFY_STORE = "state";
let dbPromise: Promise<IDBPDatabase> | null = null;

/** Close this module's cached IndexedDB connection (full wipe/logout). */
export async function closeFridayDb(): Promise<void> {
  const pending = dbPromise;
  dbPromise = null;
  if (!pending) return;
  try {
    const db = await pending;
    db?.close();
  } catch {
    // Connection already closed/unavailable; nothing to do.
  }
}

function notifyDb(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(NOTIFY_DB, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(NOTIFY_STORE)) {
          db.createObjectStore(NOTIFY_STORE);
        }
      },
    });
  }
  return dbPromise;
}

export function notifyStateKey(personId: number): string {
  return `person:${personId}`;
}

export async function loadNotifyState(
  personId: number,
): Promise<NotifyBaseline | null> {
  try {
    const db = await notifyDb();
    const raw = (await db.get(NOTIFY_STORE, notifyStateKey(personId))) as
      NotifyBaseline | undefined;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw;
  } catch (e) {
    console.warn("[Notify] could not read seen-state", e);
    return null;
  }
}

export async function saveNotifyState(
  personId: number,
  state: NotifyBaseline,
): Promise<void> {
  const db = await notifyDb();
  await db.put(NOTIFY_STORE, state, notifyStateKey(personId));
}

/**
 * Remove the seen-state on logout. Without a person id every stored baseline
 * is cleared, so the next account can never inherit the previous one.
 */
export async function clearNotifyState(personId?: number): Promise<void> {
  try {
    const db = await notifyDb();
    if (typeof personId === "number") {
      await db.delete(NOTIFY_STORE, notifyStateKey(personId));
    } else {
      await db.clear(NOTIFY_STORE);
    }
  } catch (e) {
    console.warn("[Notify] could not clear seen-state", e);
  }
}

// ─── Engine ─────────────────────────────────────────────────────────────────

export type NotifySectionName =
  "calendar" | "grades" | "messages" | "assignments";

export const NOTIFY_SECTION_ORDER: NotifySectionName[] = [
  "calendar",
  "grades",
  "messages",
  "assignments",
];

export type NotifySkipReason =
  | "android"
  | "logged-out"
  | "offline"
  | "disabled"
  | "night-sleep"
  | "permission"
  | "throttled"
  | "unsupported"
  | "service";

export interface NotifyTickResult {
  status: "ok" | "skipped" | "error";
  reason?: NotifySkipReason;
  events: NotifyEvent[];
  shown: number;
  failedSections: NotifySectionName[];
  baseline: boolean;
  permission?: NotifyPermission;
  error?: string;
}

export interface NotifyEngineDeps {
  adapter: NotifyAdapter;
  /** One section at a time, so the engine stays polite. */
  fetchSection: (section: NotifySectionName) => Promise<unknown[]>;
  loadState?: (personId: number) => Promise<NotifyBaseline | null>;
  saveState?: (personId: number, state: NotifyBaseline) => Promise<void>;
  personId: () => number | null;
  isLoggedIn: () => boolean;
  isOffline?: () => boolean;
  isAndroid?: () => boolean;
  /**
   * True when the standalone desktop notification service has a fresh
   * heartbeat (<3 min): it owns seen-state, so the TS engine stands down.
   */
  isServiceActive?: () => Promise<boolean> | boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  log?: (message: string, error?: unknown) => void;
}

function skipped(
  reason: NotifySkipReason,
  extra: Partial<NotifyTickResult> = {},
): NotifyTickResult {
  return {
    status: "skipped",
    reason,
    events: [],
    shown: 0,
    failedSections: [],
    baseline: false,
    ...extra,
  };
}

function eventEnabled(
  event: NotifyEvent,
  settings: NotifyEngineSettings,
): boolean {
  switch (event.type) {
    case "message":
      return settings.notifyMessages;
    case "grade":
      return settings.notifyGrades;
    case "deadline":
      return settings.notifyDeadlines;
    case "calendar":
      return settings.notifyCalendar;
    case "test":
      return true;
    default:
      return false;
  }
}

export class NotifyEngine {
  private readonly deps: NotifyEngineDeps;
  private readonly settings: () => NotifyEngineSettings;
  private inFlight: Promise<NotifyTickResult> | null = null;
  private lastAttemptAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: NotifyEngineDeps, settings: () => NotifyEngineSettings) {
    this.deps = deps;
    this.settings = settings;
  }

  /**
   * Run one poll. `force` bypasses the interval throttle (tray "sync now",
   * settings test, resume). Two overlapping calls share one run.
   */
  tick(force = false): Promise<NotifyTickResult> {
    if (this.inFlight) return this.inFlight;
    const settings = this.settings();
    const now = this.deps.now?.() ?? Date.now();
    if (!force) {
      const intervalMs = settings.intervalMinutes * 60_000;
      if (this.lastAttemptAt > 0 && now - this.lastAttemptAt < intervalMs) {
        return Promise.resolve(skipped("throttled"));
      }
    }
    const run = this.run(settings, now)
      .catch((e): NotifyTickResult => ({
        status: "error",
        events: [],
        shown: 0,
        failedSections: [],
        baseline: false,
        error: String(e),
      }))
      .finally(() => {
        this.inFlight = null;
      });
    this.inFlight = run;
    return run;
  }

  /** Web timer; on desktop the Rust `notify-tick` event is the real driver. */
  start(intervalMs = 60_000): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async run(
    settings: NotifyEngineSettings,
    now: number,
  ): Promise<NotifyTickResult> {
    const deps = this.deps;
    const log =
      deps.log ??
      ((message: string, error?: unknown) => {
        if (error) console.warn(`[Notify] ${message}`, error);
        else console.debug(`[Notify] ${message}`);
      });
    const sleep =
      deps.sleep ??
      ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const random = deps.random ?? Math.random;

    if (deps.isAndroid?.()) return skipped("android");
    if (!deps.isLoggedIn()) return skipped("logged-out");
    const personId = deps.personId();
    if (!personId) return skipped("logged-out");
    if (deps.isOffline?.()) return skipped("offline");
    // Single-writer rule (N-8): when the background service is healthy it
    // owns seen-state for every category, so never poll/notify twice.
    if (deps.isServiceActive) {
      try {
        if (await deps.isServiceActive()) return skipped("service");
      } catch (e) {
        log("service heartbeat check failed", e);
      }
    }
    if (!settings.enabled) return skipped("disabled");
    if (
      isNightSleepActive(
        settings.nightSleepEnabled,
        settings.nightSleepStartHour,
        settings.nightSleepEndHour,
        amsterdamHour(now),
      )
    ) {
      return skipped("night-sleep");
    }

    let permission: NotifyPermission;
    try {
      permission = await deps.adapter.permission();
    } catch (e) {
      log("permission check failed", e);
      return skipped("permission");
    }
    if (permission !== "granted") {
      // Warn-level on purpose: a non-granted desktop permission makes every
      // tick a silent no-op (no polling, no baseline), which is exactly how
      // "notifications don't work" used to stay invisible in the logs.
      log(
        `meldingen overgeslagen: geen toestemming (${permission})`,
        permission,
      );
      return skipped("permission", { permission });
    }

    this.lastAttemptAt = now;
    let previous: NotifyBaseline | null = null;
    try {
      previous = deps.loadState
        ? await deps.loadState(personId)
        : await loadNotifyState(personId);
    } catch (e) {
      log("seen-state read failed", e);
      return {
        status: "error",
        reason: "unsupported",
        events: [],
        shown: 0,
        failedSections: [],
        baseline: false,
        error: String(e),
      };
    }

    const sections: NotifySections = {};
    const failedSections: NotifySectionName[] = [];
    const order = NOTIFY_SECTION_ORDER;
    for (let i = 0; i < order.length; i++) {
      const section = order[i];
      if (i > 0) {
        // Polite spacing between calls; jitter avoids a fixed rhythm.
        await sleep(250 + Math.floor(random() * 500));
      }
      try {
        const items = await deps.fetchSection(section);
        if (!Array.isArray(items)) {
          failedSections.push(section);
          sections[section] = null;
        } else {
          (sections as Record<string, unknown[]>)[section] = items;
        }
      } catch (e) {
        failedSections.push(section);
        sections[section] = null;
        log(`${section} fetch failed`, e);
      }
    }

    if (failedSections.length === order.length) {
      return {
        status: "error",
        events: [],
        shown: 0,
        failedSections,
        baseline: false,
        error: "alle secties mislukt",
      };
    }

    const diff = diffNotify(previous, sections, now, {
      gradeReveal: settings.gradeReveal !== false,
      openedGradeIds: settings.openedGradeIds ?? [],
    });

    const events = diff.events.filter((event) => eventEnabled(event, settings));
    let shown = 0;
    let showFailures = 0;
    for (const event of events) {
      try {
        const result = await deps.adapter.show(event);
        if (result.shown) shown++;
        else {
          showFailures++;
          log(
            `adapter did not show ${event.type}: ${result.reason ?? "unknown"}` +
              (result.error ? ` (${result.error})` : ""),
            result.error ?? result.reason,
          );
        }
      } catch (e) {
        showFailures++;
        log(`could not show ${event.type}`, e);
      }
    }
    if (showFailures > 0) {
      log(
        `${showFailures}/${events.length} meldingen niet getoond`,
        showFailures,
      );
    }

    // Persist the baseline only after delivery was attempted, so a failed
    // show (or a crash mid-loop) does not silently swallow the events.
    try {
      if (deps.saveState) await deps.saveState(personId, diff.state);
      else await saveNotifyState(personId, diff.state);
    } catch (e) {
      log("seen-state write failed", e);
      return {
        status: "error",
        events,
        shown,
        failedSections,
        baseline: !previous,
        error: String(e),
      };
    }

    return {
      status: "ok",
      events,
      shown,
      failedSections,
      baseline: !previous,
      permission,
    };
  }
}

/**
 * Live fetchers for the four sections. Deliberately bypasses `withOffline`:
 * a saved copy must never look like a new item (or make a deleted item look
 * removed), so a failed section stays failed and keeps its baseline.
 */
export function createLiveNotifyFetcher(
  now: () => number = Date.now,
): (section: NotifySectionName) => Promise<unknown[]> {
  return async (section) => {
    const api = await import("./api.ts");
    const today = todayAmsterdam(new Date(now()));
    switch (section) {
      case "calendar": {
        const pid = await api.getPersonIdLiveOnly();
        return api.getCalendarEventsLiveOnly(pid, today, addDays(today, 1));
      }
      case "grades": {
        const pid = await api.getPersonIdLiveOnly();
        return api.getRecentGradesLiveOnly(pid, 50);
      }
      case "messages": {
        const folders = await api.getMessageFoldersLiveOnly();
        if (folders.length === 0) return [];
        const folder = folders.find((f) => f.id === 1) ?? folders[0];
        const href = folder.links?.berichten?.href;
        if (!href) throw new Error("eerste berichtenmap heeft geen link");
        return api.getMessagesLiveOnly(href, 50, 0);
      }
      case "assignments": {
        const pid = await api.getPersonIdLiveOnly();
        return api.getAssignmentsLiveOnly(pid, today, addDays(today, 14));
      }
      default:
        return [];
    }
  };
}

export interface LiveEngineOptions {
  adapter: NotifyAdapter;
  personId: () => number | null;
  isLoggedIn: () => boolean;
  isOffline?: () => boolean;
  isAndroid?: () => boolean;
  isServiceActive?: () => Promise<boolean> | boolean;
  now?: () => number;
}

export function createLiveNotifyEngine(
  opts: LiveEngineOptions,
  settings: () => NotifyEngineSettings,
): NotifyEngine {
  return new NotifyEngine(
    {
      adapter: opts.adapter,
      fetchSection: createLiveNotifyFetcher(opts.now),
      personId: opts.personId,
      isLoggedIn: opts.isLoggedIn,
      isOffline: opts.isOffline,
      isAndroid: opts.isAndroid,
      isServiceActive: opts.isServiceActive ?? isDesktopNotifyServiceActive,
      now: opts.now,
    },
    settings,
  );
}
