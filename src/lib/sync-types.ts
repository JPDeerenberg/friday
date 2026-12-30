/** Cross-device sync stored in a hidden Magister personal appointment. */

export const SYNC_DESCRIPTION = "Friday Sync";
export const SYNC_LOCATION = "Friday";
export const SYNC_FORMAT = "FSY2";
export const SYNC_DB_KEY = "friday_sync_v1";
export const SYNC_SETTINGS_KEY = "friday_sync_settings_v1";
export const SYNC_META_KEY = "friday_sync_meta_v1";
export const SYNC_BACKUP_KEY = "friday_sync_backup_v1";
export const SYNC_ORPHANS_KEY = "friday_sync_orphans_v1";

export type SyncCategory =
  | "settings"
  | "plan"
  | "friends"
  | "notes"
  | "quests"
  | "casino"
  | "cards"
  | "ai"
  | "letterScan"
  | "calendar"
  | "grades"
  | "chats"
  | "todos"
  | "stocks";

export interface SyncCategoryState {
  enabled: boolean;
}

/**
 * Default per-category switches for a device that has no stored preference
 * yet. `todos` starts OFF: todos are local-only until the user explicitly
 * turns their sync category on. `stocks` is on by default like the other
 * school/game data categories (append-only trade events, see stocks-sync.ts).
 */
export const DEFAULT_SYNC_CATEGORIES: Record<SyncCategory, SyncCategoryState> =
  {
    settings: { enabled: true },
    plan: { enabled: true },
    friends: { enabled: true },
    notes: { enabled: true },
    quests: { enabled: true },
    casino: { enabled: true },
    cards: { enabled: true },
    ai: { enabled: true },
    letterScan: { enabled: true },
    calendar: { enabled: true },
    grades: { enabled: true },
    chats: { enabled: true },
    todos: { enabled: false },
    stocks: { enabled: true },
  };

/**
 * Settings sync allow-list (S-6). Only these keys from `userSettings` may
 * travel in the `settings.*` entries of the sync document. Everything that
 * is a secret, a per-device capability/scheduler/tray preference, or a
 * device-local storage choice is explicitly listed in DEVICE_LOCAL_SETTING_KEYS
 * below and is never collected or applied. New settings keys must be
 * classified (see sync-settings.test.ts) before they can sync.
 */
export const SYNCED_SETTING_KEYS = [
  // UI / display preferences
  "startPage",
  "dashboardLayout",
  "roundedGraphs",
  "showSummary",
  "decimalPoints",
  "compactView",
  "zoomGraph",
  "showWeekend",
  "weekView",
  "weekViewStyle",
  "themeColor",
  "backgroundMode",
  "motionStyle",
  "customThemeColor",
  "hideCancelled",
  "combineLessons",
  "showBreakSeparator",
  "breakThresholdMinutes",
  "showMinpunten",
  "highlightFailing",
  "restoreHiddenGrades",
  "gamesEnabled",
  // Grades configuration
  "letterGradeRules",
  "retakeRule",
  "gradeRounding",
  "judgeRounded",
  "lettersGetCards",
  "compensationEnabled",
  "compensation",
  "compensationExcluded",
  "gradeReveal",
  "cardIntensity",
  "insufficientThreshold",
  "seDetection",
  "grade_se_overrides",
  "teacherAliases",
  // User-facing notification preferences (not the device scheduler/engine keys)
  "notifyMessages",
  "notifyGrades",
  "notifyDeadlines",
  "notifyCalendar",
  "notifyAutoDnd",
  "notifyDndLeadMinutes",
  "notifyDndIncludeOther",
  // Update popup preference (owned by updates.ts, not always in DEFAULT_SETTINGS)
  "updateNotifications",
] as const;

export const DEVICE_LOCAL_SETTING_KEYS = [
  // Sensitive / local MCP server config: never leaves this device.
  "mcpEnabled",
  "mcpToken",
  "mcpAllowWrite",
  "mcpLanAccess",
  // Per-device notification engine / tray / scheduler preferences.
  "notifyEnabled",
  "notifyIntervalMinutes",
  "notifyNightSleep",
  "notifyNightSleepStart",
  "notifyNightSleepEnd",
  "notifyCloseToTray",
  "notifyStartAtLogin",
  // Notifications/sensors/capabilities that describe one device.
  "uiHaptics",
  "cardSound",
  "offlineStorage",
  "widgetLessons",
  "widgetHomework",
  "widgetTodos",
  "widgetXp",
  "widgetGrades",
  // Local filesystem / local AI chat storage choice.
  "downloadDir",
  "saveAiChats",
  "aiChatsRetentionDays",
  // Plan settings travel in the `plan` category as `plan.settings`.
  "aiSchedule",
] as const;

const SYNCED_SETTING_SET: ReadonlySet<string> = new Set(SYNCED_SETTING_KEYS);
const DEVICE_LOCAL_SETTING_SET: ReadonlySet<string> = new Set(
  DEVICE_LOCAL_SETTING_KEYS,
);

export function isSyncedSettingKey(key: string): boolean {
  return SYNCED_SETTING_SET.has(key);
}

export function isDeviceLocalSettingKey(key: string): boolean {
  return DEVICE_LOCAL_SETTING_SET.has(key);
}

/**
 * Pick only allow-listed, own settings keys for sync. Never includes
 * mcpToken/mcpAllowWrite or any other device-local key.
 */
export function collectSyncedSettings(
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SYNCED_SETTING_KEYS) {
    if (
      Object.prototype.hasOwnProperty.call(settings, key) &&
      settings[key] !== undefined
    ) {
      out[key] = settings[key];
    }
  }
  return out;
}

/** Apply only allow-listed remote settings keys; ignore everything else. */
export function filterSyncedSettingsPatch(
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (isSyncedSettingKey(key)) out[key] = value;
  }
  return out;
}

export type SyncErrorKind =
  | "offline"
  | "server_starting"
  | "rate_limited"
  | "auth"
  | "encrypted"
  | "too_large"
  | "invalid_config"
  | "disabled"
  | "busy"
  | "other";

export interface SyncStatus {
  state: "idle" | "syncing" | "ok" | "error";
  message: string;
  at: number | null;
  lastResult: SyncResult | null;
  errorKind?: SyncErrorKind | null;
  retryAt?: number | null;
  retryDelayMs?: number | null;
  consecutiveFailures?: number;
}

/**
 * Merge stored category switches over the defaults, honouring an explicit
 * stored `true` *and* an explicit stored `false` for every category.
 *
 * Regression note: the previous merge in `loadSyncSettings` only copied a
 * stored `false` over the defaults, so a stored `true` for a category whose
 * default is `false` (e.g. `todos`) was silently lost on every load. Any
 * non-boolean stored value falls back to the default. Returns fresh objects;
 * the defaults are never mutated.
 */
export function mergeSyncCategories(
  stored:
    | Partial<Record<SyncCategory, Partial<SyncCategoryState>>>
    | null
    | undefined,
): Record<SyncCategory, SyncCategoryState> {
  const out = {} as Record<SyncCategory, SyncCategoryState>;
  for (const key of Object.keys(DEFAULT_SYNC_CATEGORIES) as SyncCategory[]) {
    const enabled = stored?.[key]?.enabled;
    out[key] = {
      enabled:
        typeof enabled === "boolean"
          ? enabled
          : DEFAULT_SYNC_CATEGORIES[key].enabled,
    };
  }
  return out;
}

export interface SyncSettings {
  enabled: boolean;
  /** ISO date (YYYY-MM-DD) chosen by the user for the hidden sync appointment. */
  date: string;
  /** Date the remote document currently lives on (discovered via the index). */
  remoteDate: string | null;
  deviceId: string;
  /** Opt-in AES-GCM encryption of the sync document this device writes. */
  encrypted: boolean;
  /** Whether the document currently on the server is encrypted. */
  remoteEncrypted: boolean;
  categories: Record<SyncCategory, SyncCategoryState>;
  lastSyncAt: number | null;
  lastError: string | null;
}

export interface SyncEntry {
  key: string;
  category: SyncCategory;
  rev: number;
  updatedAt: number;
  device: string;
  /**
   * Hybrid/lamport logical clock (S-2): incremented for local edits and
   * advanced past every observed entry. When both sides of a same-rev
   * conflict carry a clock, it decides the winner instead of device wall time,
   * so a phone with a wrong clock cannot win every conflict.
   */
  clock?: number;
  deleted?: boolean;
  value?: unknown;
}

export interface SyncDoc {
  version: 2;
  docId: string;
  schoolYear: string;
  device: string;
  updatedAt: number;
  entries: SyncEntry[];
}

export interface SyncMetaEntry {
  rev: number;
  updatedAt: number;
  hash: string;
  clock?: number;
  /** True when the last known entry is a deletion tombstone that still needs re-emission. */
  deleted?: boolean;
}

export type SyncMeta = Record<string, SyncMetaEntry>;

export interface SyncChunk {
  docId: string;
  index: number;
  total: number;
  crc: number;
  data: string;
  encrypted?: boolean;
  iv?: string;
  eventId?: number;
  selfUrl?: string;
}

export interface SyncResult {
  pulled: number;
  pushed: number;
  conflicts: number;
  entries: number;
  /** Dutch labels of categories whose apply step failed this round. */
  failedSteps?: string[];
}
