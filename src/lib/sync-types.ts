/** Cross-device sync stored in a hidden Magister personal appointment. */

export const SYNC_DESCRIPTION = "Friday Sync";
export const SYNC_LOCATION = "Friday";
export const SYNC_FORMAT = "FSY2";
export const SYNC_DB_KEY = "friday_sync_v1";
export const SYNC_SETTINGS_KEY = "friday_sync_settings_v1";
export const SYNC_META_KEY = "friday_sync_meta_v1";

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
  | "todos";

export interface SyncCategoryState {
  enabled: boolean;
}

/**
 * Default per-category switches for a device that has no stored preference
 * yet. `todos` starts OFF: todos are local-only until the user explicitly
 * turns their sync category on.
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
  };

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
}
