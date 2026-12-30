/**
 * Cross-device sync via one hidden Magister personal appointment per chunk.
 *
 * Magister is the only backend Friday has, so the sync document lives in
 * `Inhoud` of Type 1 / InfoType 6 appointments named "Friday Sync". These are
 * filtered out of every agenda view. Nothing is sent to a Friday server.
 *
 * Merge model: one entry per logical value (`settings.startPage`,
 * `plan.<itemId>`, `friends.state`, ...) with a logical revision, a hybrid
 * logical clock (S-2, so device clock skew cannot decide conflicts) and a
 * last-writer-wins timestamp. Deletions become persistent tombstones that are
 * re-emitted until a push succeeds and GC'd after 90 days. This survives
 * offline edits on two devices without a server clock.
 *
 * Quests/XP is the one exception to whole-blob LWW: alongside the legacy
 * `quests.state` blob, each device syncs its own append-only ledger segment
 * as `xp.ledger.<deviceId>` (see quests-store.ts). Stocks use the same shape
 * (`stocks.trades.<deviceId>`, see stocks-sync.ts). Segments merge by union,
 * and the locally derived wallet always wins over the blob's `xp` field after
 * a pull. Peers without ledger segments (old versions) still sync via the blob
 * alone, and a ledger-aware device re-derives its wallet locally after
 * applying such a blob.
 *
 * Failure semantics (S-6): remote entries are applied only after a successful
 * push (for push/both) or pull, and meta/lastSyncAt are saved only after the
 * whole round succeeded. A failed sync therefore never changes balances or
 * local state. Errors are mapped to calm Dutch messages; auto-sync retries
 * with exponential backoff + jitter.
 */
import { get, writable } from "svelte/store";
import {
  createCalendarEvent,
  deleteCalendarEvent,
  getCalendarEvents,
} from "./api.ts";
import { getAiConfig, setAiConfig, type AiConfig } from "./ai.ts";
import { userSettings, letterScan } from "./stores.ts";
import { friends } from "./friends-store.ts";
import { sanitizeState } from "./friends-state.ts";
import {
  deviceId as xpDeviceId,
  markXpSyncCompleted,
  mergeRemoteLedger,
  quests,
  rederiveQuestXp,
  trustedNowMs,
  xpLedger,
} from "./quests-store.ts";
import { sanitizeQuestState } from "./quests.ts";
import { segmentOf, type LedgerEntry } from "./xp-ledger.ts";
import { casino, sanitizeCasinoState } from "./casino-store.ts";
import { gradeRevealState, sanitizeGradeRevealState } from "./grade-reveal.ts";
import {
  getAllTodosIncludingTombstones,
  getTodosSnapshot,
  replaceTodosForSync,
} from "./todos-store.ts";
import {
  applySyncEntriesToTodos,
  partitionTodoSyncEntries,
  pruneTombstones,
  todosToSyncEntries,
} from "./todos.ts";
import {
  dbAddMessage,
  dbGetMessages,
  dbListConversations,
  dbPutConversation,
} from "./web-ai-chats-store.ts";
import { getNotes, saveNotes } from "./ai-notes.ts";
import {
  getAllAiScheduleItems,
  replaceAiScheduleItems,
} from "./ai-schedule.ts";
import { loadCombinations, saveCombinations } from "./grades/combinations.ts";
import {
  getStockSyncEntries,
  mergeRemoteStockEntries,
} from "./stocks-store.ts";
import {
  CHUNK_PAYLOAD,
  describeLargestSyncEntries,
  measureSyncBudget,
  decodeSyncChunks,
  deriveSyncKey,
  encodeSyncDoc,
  parseSyncChunk,
  stableHash,
  SYNC_HARD_BUDGET_CHARS,
  SYNC_HARD_CHUNKS,
} from "./sync-codec.ts";
import {
  compactCalendarOverrides,
  compactFriendsStateForSync,
  compactPlanItemsForSync,
  entriesEqual,
  maxLogicalClock,
  mergeEntries,
  pruneDeletedEntries,
  sanitizePlanSyncItem,
  TOMBSTONE_RETENTION_MS,
} from "./sync-merge.ts";
import {
  collectSyncedSettings,
  filterSyncedSettingsPatch,
  isSyncedSettingKey,
  mergeSyncCategories,
  SYNC_BACKUP_KEY,
  SYNC_DB_KEY,
  SYNC_DESCRIPTION,
  SYNC_LOCATION,
  SYNC_META_KEY,
  SYNC_SETTINGS_KEY,
  type SyncCategory,
  type SyncDoc,
  type SyncEntry,
  type SyncMeta,
  type SyncResult,
  type SyncSettings,
  type SyncStatus,
} from "./sync-types.ts";
import { classifySyncError, nextBackoffDelayMs } from "./sync-health.ts";
import type { Conversation, StoredMessage } from "./ai-chats.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";
import type { CalendarEvent } from "./types.ts";
import type { FriendsState } from "./friends-state.ts";
import type { QuestState } from "./quests.ts";
import type { AiNotes } from "./ai-notes.ts";
import type { GradeCombination } from "./grades/combinations.ts";

/**
 * Calendar transport used for sync appointments. Tests inject a fake Magister
 * calendar through `__setSyncCalendarApiForTests`; production keeps the real
 * `api.ts` functions.
 */
type SyncCalendarApi = {
  getCalendarEvents: typeof getCalendarEvents;
  createCalendarEvent: typeof createCalendarEvent;
  deleteCalendarEvent: typeof deleteCalendarEvent;
};
let calendarApi: SyncCalendarApi = {
  getCalendarEvents,
  createCalendarEvent,
  deleteCalendarEvent,
};

export function __setSyncCalendarApiForTests(
  overrides: Partial<SyncCalendarApi>,
): void {
  calendarApi = { ...calendarApi, ...overrides };
}

export function __resetSyncCalendarApiForTests(): void {
  calendarApi = { getCalendarEvents, createCalendarEvent, deleteCalendarEvent };
}

const MAX_CHUNKS = SYNC_HARD_CHUNKS;
/** Chunk sizes tried in order; Magister may reject long `Inhoud` values. */
const CHUNK_PAYLOAD_SIZES = [CHUNK_PAYLOAD, 800, 400, 200];
/** Local UI caches synced via the settings category (never via userSettings). */
const LOCAL_UI_CACHE_KEYS: Array<{ syncKey: string; storageKey: string }> = [
  { syncKey: "ui.bronnenCurrent", storageKey: "bronnen_current_items" },
  { syncKey: "ui.bronnenPath", storageKey: "bronnen_path_history" },
  { syncKey: "ui.gradesUi", storageKey: "grades_ui_state" },
];
/** Rough cap for one UI cache; larger values stay on this device. */
const MAX_UI_CACHE_CHARS = 12_000;
const MAX_SYNC_CHAT_CONVERSATIONS = 25;
const MAX_SYNC_CHAT_MESSAGES = 40;
/** Per-category cap (S-6): keep the sync document within Magister limits. */
const MAX_SYNC_CHAT_CHARS = 20_000;
/** Cross-tab singleflight lease (same localStorage across tabs). */
const SYNC_LEASE_KEY = "friday_sync_lease_v1";
const SYNC_LEASE_TTL_MS = 5 * 60_000;
const SYNC_LEASE_RETRY_MS = 250;
const SYNC_LEASE_WAIT_ATTEMPTS = 20;

export const syncStatus = writable<SyncStatus>({
  state: "idle",
  message: "",
  at: null,
  lastResult: null,
  errorKind: null,
  retryAt: null,
  retryDelayMs: null,
  consecutiveFailures: 0,
});

let running: Promise<SyncResult> | null = null;
let runningPerson: number | null = null;
let runningDirection: "both" | "push" | "pull" | null = null;
let syncKey: CryptoKey | null = null;

/** Unlock an encrypted remote document for this app session. */
export async function unlockSync(passphrase: string): Promise<void> {
  syncKey = await deriveSyncKey(passphrase);
}

export function lockSync(): void {
  syncKey = null;
}

export function isSyncUnlocked(): boolean {
  return syncKey != null;
}

function isoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Local wall-clock ISO without a timezone suffix, matching Calendar create. */
function localIso(d: Date): string {
  return `${isoDate(d)}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:00`;
}

function currentSchoolYear(now = new Date()): { year: number; date: string } {
  const year = now.getMonth() >= 7 ? now.getFullYear() : now.getFullYear() - 1;
  return { year, date: `${year}-09-01` };
}

function newDeviceId(): string {
  try {
    const c = globalThis.crypto as Crypto | undefined;
    if (c && typeof c.getRandomValues === "function") {
      return Array.from(c.getRandomValues(new Uint8Array(8)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
  } catch {
    // fall through
  }
  return `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** One stable fallback device id per JS realm when localStorage is blocked. */
let fallbackDeviceId: string | null = null;
function stableFallbackDeviceId(): string {
  if (!fallbackDeviceId) fallbackDeviceId = newDeviceId();
  return fallbackDeviceId;
}

/** Per-realm owner id for the cross-tab sync lease (unique per tab). */
const syncLeaseOwner = newDeviceId();

export function loadSyncSettings(): SyncSettings {
  const school = currentSchoolYear();
  const fallback: SyncSettings = {
    enabled: true,
    date: school.date,
    remoteDate: null,
    deviceId: stableFallbackDeviceId(),
    encrypted: false,
    remoteEncrypted: false,
    categories: mergeSyncCategories(undefined),
    lastSyncAt: null,
    lastError: null,
  };
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(SYNC_SETTINGS_KEY)
        : null;
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SyncSettings>;
    // Honour an explicit stored true/false per category (defaults only fill
    // in categories that were never stored). See mergeSyncCategories.
    const categories = mergeSyncCategories(parsed.categories);
    return {
      ...fallback,
      ...parsed,
      date: /^\d{4}-\d{2}-\d{2}$/.test(parsed.date ?? "")
        ? parsed.date!
        : fallback.date,
      remoteDate:
        typeof parsed.remoteDate === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(parsed.remoteDate)
          ? parsed.remoteDate
          : null,
      deviceId: parsed.deviceId || fallback.deviceId,
      encrypted: parsed.encrypted === true,
      remoteEncrypted: parsed.remoteEncrypted === true,
      categories,
    };
  } catch {
    return fallback;
  }
}

export function saveSyncSettings(settings: SyncSettings): void {
  try {
    localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // storage blocked; sync still works in memory for this session
  }
}

function loadMeta(): SyncMeta {
  try {
    const raw = localStorage.getItem(SYNC_META_KEY);
    return raw ? (JSON.parse(raw) as SyncMeta) : {};
  } catch {
    return {};
  }
}

function saveMeta(meta: SyncMeta): void {
  try {
    localStorage.setItem(SYNC_META_KEY, JSON.stringify(meta));
  } catch {
    // ignore
  }
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}

/** Only plain JSON objects/arrays travel; scalars are never a UI cache. */
function isUiCacheValue(value: unknown): boolean {
  return Array.isArray(value) || (!!value && typeof value === "object");
}

function serializeUiCache(value: unknown): string | null {
  if (!isUiCacheValue(value)) return null;
  try {
    const serialized = JSON.stringify(value);
    return serialized && serialized.length <= MAX_UI_CACHE_CHARS
      ? serialized
      : null;
  } catch {
    return null;
  }
}

/** Read a local UI cache, refusing values that are missing, scalar or too big. */
function readUiCache(storageKey: string): unknown | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw || raw.length > MAX_UI_CACHE_CHARS) return null;
    const value: unknown = JSON.parse(raw);
    return isUiCacheValue(value) ? value : null;
  } catch {
    return null;
  }
}

/** Apply a remote UI cache; invalid or oversized values keep the local copy. */
function applyUiCache(storageKey: string, value: unknown): void {
  const serialized = serializeUiCache(value);
  if (serialized === null) return;
  try {
    localStorage.setItem(storageKey, serialized);
  } catch {
    // Storage blocked; the next sync simply retries.
  }
}

// -------------------------------------------------- cross-tab singleflight

interface SyncLease {
  owner: string;
  expiresAt: number;
}

function readSyncLease(): SyncLease | null {
  try {
    const raw = localStorage.getItem(SYNC_LEASE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SyncLease>;
    if (
      typeof parsed.owner !== "string" ||
      typeof parsed.expiresAt !== "number" ||
      !Number.isFinite(parsed.expiresAt)
    )
      return null;
    return { owner: parsed.owner, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

function tryAcquireSyncLease(): boolean {
  try {
    if (typeof localStorage === "undefined") return true;
    const current = readSyncLease();
    const now = Date.now();
    if (
      current &&
      current.owner !== syncLeaseOwner &&
      current.expiresAt > now
    ) {
      return false;
    }
    localStorage.setItem(
      SYNC_LEASE_KEY,
      JSON.stringify({
        owner: syncLeaseOwner,
        expiresAt: now + SYNC_LEASE_TTL_MS,
      } satisfies SyncLease),
    );
    return readSyncLease()?.owner === syncLeaseOwner;
  } catch {
    // Storage blocked: fall back to the module-local singleflight only.
    return true;
  }
}

function touchSyncLease(): void {
  try {
    if (typeof localStorage === "undefined") return;
    const current = readSyncLease();
    if (current && current.owner !== syncLeaseOwner) return;
    localStorage.setItem(
      SYNC_LEASE_KEY,
      JSON.stringify({
        owner: syncLeaseOwner,
        expiresAt: Date.now() + SYNC_LEASE_TTL_MS,
      } satisfies SyncLease),
    );
  } catch {
    // ignore
  }
}

function releaseSyncLease(): void {
  try {
    if (typeof localStorage === "undefined") return;
    const current = readSyncLease();
    if (current && current.owner === syncLeaseOwner) {
      localStorage.removeItem(SYNC_LEASE_KEY);
    }
  } catch {
    // ignore
  }
}

async function acquireSyncLease(): Promise<boolean> {
  for (let attempt = 0; attempt < SYNC_LEASE_WAIT_ATTEMPTS; attempt++) {
    if (tryAcquireSyncLease()) return true;
    await new Promise((resolve) => setTimeout(resolve, SYNC_LEASE_RETRY_MS));
  }
  return false;
}

interface ChatsPayload {
  conversations: Array<{
    conversation: Conversation;
    messages: StoredMessage[];
  }>;
}

async function collectChats(): Promise<ChatsPayload> {
  // Chat history can grow far beyond what fits in a Magister appointment.
  // Sync only the most recent slice; older local messages stay on the device.
  const conversations = (await dbListConversations()).slice(
    0,
    MAX_SYNC_CHAT_CONVERSATIONS,
  );
  const out: ChatsPayload["conversations"] = [];
  let used = 0;
  for (const conversation of conversations) {
    const messages = await dbGetMessages(conversation.id);
    const recent = messages.slice(-MAX_SYNC_CHAT_MESSAGES);
    const size =
      JSON.stringify(recent).length + JSON.stringify(conversation).length;
    if (out.length > 0 && used + size > MAX_SYNC_CHAT_CHARS) break;
    out.push({ conversation, messages: recent });
    used += size;
  }
  return { conversations: out };
}

async function collectLocal(
  settings: SyncSettings,
  meta: SyncMeta,
  firstSync: boolean,
  now: number,
): Promise<{
  entries: SyncEntry[];
  meta: SyncMeta;
  unseen: Set<string>;
  droppedPlanIds: string[];
  pruneTodosRequested: boolean;
}> {
  const nextMeta: SyncMeta = { ...meta };
  const entries: SyncEntry[] = [];
  const unseen = new Set<string>();
  const device = settings.deviceId;
  let clockFloor = maxLogicalClock(Object.values(nextMeta));
  const allocateClock = (): number => {
    clockFloor += 1;
    return clockFloor;
  };

  const add = (key: string, category: SyncCategory, value: unknown) => {
    if (!settings.categories[category].enabled) return;
    const hash = stableHash(value);
    const prev = nextMeta[key];
    if (!prev) unseen.add(key);
    let rev = prev?.rev ?? 0;
    let updatedAt = prev?.updatedAt ?? 0;
    let clock = prev?.clock;
    const changed = !prev || prev.hash !== hash || prev.deleted === true;
    if (changed) {
      // A brand-new local entry on a device that has never synced must not
      // beat an existing remote document with default settings.
      rev = (prev?.rev ?? 0) + 1;
      updatedAt = firstSync && !prev ? 0 : now;
      clock = allocateClock();
    } else if (typeof clock !== "number") {
      clock = allocateClock();
    }
    nextMeta[key] = {
      rev,
      updatedAt,
      hash,
      ...(clock != null ? { clock } : {}),
    };
    entries.push({
      key,
      category,
      rev,
      updatedAt,
      device,
      ...(clock != null ? { clock } : {}),
      value,
    });
  };

  const remove = (key: string, category: SyncCategory) => {
    if (!settings.categories[category].enabled) return;
    const prev = nextMeta[key];
    if (!prev) return;
    // Tombstone GC: after the retention window both local meta and remote
    // entries are dropped (only after a full read of the remote doc).
    if (prev.deleted) {
      if (prev.updatedAt < now - TOMBSTONE_RETENTION_MS) {
        delete nextMeta[key];
        return;
      }
      // Re-emit the persisted tombstone until a push succeeds, even though
      // meta was saved earlier: a failed push must never lose a delete.
      entries.push({
        key,
        category,
        rev: prev.rev,
        updatedAt: prev.updatedAt,
        device,
        ...(prev.clock != null ? { clock: prev.clock } : {}),
        deleted: true,
      });
      return;
    }
    const rev = prev.rev + 1;
    const updatedAt = now;
    const clock = allocateClock();
    nextMeta[key] = { rev, updatedAt, hash: "", deleted: true, clock };
    entries.push({
      key,
      category,
      rev,
      updatedAt,
      device,
      clock,
      deleted: true,
    });
  };

  // Settings: explicit allow-list only (never mcp*, notify scheduler/tray
  // prefs, widget prefs, secrets or device capabilities).
  if (settings.categories.settings.enabled) {
    const s = get(userSettings) as unknown as Record<string, unknown>;
    const synced = collectSyncedSettings(s);
    for (const [key, value] of Object.entries(synced)) {
      add(`settings.${key}`, "settings", value);
    }
    for (const key of Object.keys(nextMeta)) {
      if (!key.startsWith("settings.")) continue;
      const settingKey = key.slice("settings.".length);
      if (
        !isSyncedSettingKey(settingKey) ||
        !Object.prototype.hasOwnProperty.call(s, settingKey) ||
        s[settingKey] === undefined
      ) {
        remove(key, "settings");
      }
    }
  }

  const s = get(userSettings);
  add("plan.settings", "plan", s.aiSchedule);
  const rawPlanItems = await getAllAiScheduleItems();
  const compactPlanItems = compactPlanItemsForSync(rawPlanItems, now);
  const compactIds = new Set(compactPlanItems.map((item) => item.id));
  // Deferred: only remove compacted local plan items after the sync round
  // succeeds, so a failed sync never changes local state.
  const droppedPlanIds = rawPlanItems
    .filter((item) => !compactIds.has(item.id))
    .map((item) => item.id);
  const planIds = new Set<string>();
  for (const raw of compactPlanItems) {
    const item = sanitizePlanSyncItem(raw);
    if (!item) {
      console.warn("[sync] plan: ongeldig lokaal item overgeslagen", raw?.id);
      continue;
    }
    planIds.add(`plan.${item.id}`);
    add(`plan.${item.id}`, "plan", item);
  }
  for (const key of Object.keys(nextMeta)) {
    if (
      key.startsWith("plan.") &&
      key !== "plan.settings" &&
      !planIds.has(key)
    ) {
      remove(key, "plan");
    }
  }

  add(
    "friends.state",
    "friends",
    compactFriendsStateForSync(get(friends)) ?? get(friends),
  );
  add("quests.state", "quests", get(quests));
  if (settings.categories.quests.enabled) {
    // Own XP-ledger segment only (`xp.ledger.<ledgerDeviceId>`); other
    // devices' segments travel back via the merged remote document, never
    // re-emitted from here.
    const xpSegment = segmentOf(get(xpLedger), xpDeviceId);
    if (xpSegment.length > 0) {
      add(`xp.ledger.${xpDeviceId}`, "quests", xpSegment);
    }
  }
  if (settings.categories.stocks.enabled) {
    // Own trade segment plus the deterministic legacy segment (X-4). Uses the
    // XP-ledger device id as the segment owner, same as the ledger.
    for (const entry of getStockSyncEntries(xpDeviceId)) {
      add(entry.key, "stocks", entry.value);
    }
  }
  add("casino.state", "casino", get(casino));
  add("cards.state", "cards", get(gradeRevealState));
  add("letterScan.state", "letterScan", get(letterScan));
  add(
    "calendar.overrides",
    "calendar",
    compactCalendarOverrides(
      readJson<Record<string, unknown>>("calendar_overrides", {}),
    ),
  );
  add("grades.combinations", "grades", loadCombinations());
  // UI caches live in localStorage, not in userSettings, but they travel in
  // the settings category so they never need a separate Settings switch.
  for (const { syncKey: key, storageKey } of LOCAL_UI_CACHE_KEYS) {
    if (!settings.categories.settings.enabled) break;
    const value = readUiCache(storageKey);
    if (value !== null) add(key, "settings", value);
    else if (nextMeta[key]) remove(key, "settings");
  }

  if (settings.categories.notes.enabled) {
    const notes = await getNotes();
    // Only content is synced. Revision/timestamp are device-local metadata;
    // syncing them would make every pull look like a new local edit and
    // trigger an endless revision ping-pong.
    add("notes.state", "notes", { content: notes.content });
  }
  if (settings.categories.ai.enabled) {
    const cfg = await getAiConfig();
    add("ai.state", "ai", {
      base_url: cfg.base_url,
      model: cfg.model,
      enabled: cfg.enabled,
      provider: cfg.provider,
      use_data_access: cfg.use_data_access,
      ai_notes_ai_can_edit: cfg.ai_notes_ai_can_edit,
      ai_notes_use_in_chats: cfg.ai_notes_use_in_chats,
    });
  }
  if (settings.categories.chats.enabled) {
    add("chats.state", "chats", await collectChats());
  }
  let pruneTodosRequested = false;
  if (settings.categories.todos.enabled) {
    const allTodos = await getAllTodosIncludingTombstones();
    const prunedTodos = pruneTombstones(allTodos, now);
    if (prunedTodos.length !== allTodos.length) {
      // Deferred until the sync round succeeds (see droppedPlanIds).
      pruneTodosRequested = true;
    }
    for (const entry of todosToSyncEntries(prunedTodos, device)) {
      // Mirror add(): a brand-new local entry on a device that has never
      // synced must not beat an existing remote document.
      if (firstSync && !nextMeta[entry.key]) entry.updatedAt = 0;
      const hash = entry.deleted ? "" : stableHash(entry.value);
      const prev = nextMeta[entry.key];
      if (!prev) unseen.add(entry.key);
      let clock = prev?.clock;
      if (
        !prev ||
        prev.deleted !== !!entry.deleted ||
        prev.hash !== hash ||
        prev.rev !== entry.rev ||
        prev.updatedAt !== entry.updatedAt ||
        typeof clock !== "number"
      ) {
        clock = allocateClock();
      }
      entry.clock = clock;
      nextMeta[entry.key] = {
        rev: entry.rev,
        updatedAt: entry.updatedAt,
        hash,
        clock,
        ...(entry.deleted ? { deleted: true } : {}),
      };
      entries.push(entry);
    }
  }

  return {
    entries,
    meta: nextMeta,
    unseen,
    droppedPlanIds,
    pruneTodosRequested,
  };
}

/** Keep the first set of local values a remote sync is about to replace. */
function saveSyncBackupIfMissing(
  replaced: Record<string, unknown>,
  now: number,
): void {
  if (Object.keys(replaced).length === 0) return;
  try {
    if (localStorage.getItem(SYNC_BACKUP_KEY)) return;
    writeJson(SYNC_BACKUP_KEY, { savedAt: now, values: replaced });
  } catch {
    // Backup is a safety net; a blocked storage must not stop the sync.
  }
}

async function applyEntries(entries: SyncEntry[]): Promise<{
  ledgerConflicts: number;
  stockConflicts: number;
  skippedPlan: number;
}> {
  let planSettings: unknown = null;
  const settingsPatchRaw: Record<string, unknown> = {};
  let friendsState: FriendsState | null = null;
  let questState: QuestState | null = null;
  let casinoState: unknown = null;
  let cardsState: unknown = null;
  let letterScanState: unknown = null;
  let aiState: AiConfig | null = null;
  let notesState: AiNotes | null = null;
  let chatsState: ChatsPayload | null = null;
  let calendar: Record<string, unknown> | null = null;
  let gradeCombos: GradeCombination[] | null = null;
  const uiCaches: Array<{ storageKey: string; value: unknown }> = [];
  let skippedPlan = 0;

  // runSync already drops disabled categories before calling applyEntries.
  const todoEntries = partitionTodoSyncEntries(entries);
  // XP ledger segments (`xp.ledger.<deviceId>`, quests category): gather the
  // raw entries now, merge them after the quests blob below. Deleted
  // segments are ignored — segments are append-only and collect never
  // emits a tombstone for one. Values are sanitized again inside
  // mergeRemoteLedger, so a malformed segment value cannot poison the store.
  const remoteLedgerEntries: LedgerEntry[] = [];
  let hasLedgerSegments = false;
  const stockEntries: SyncEntry[] = [];
  let ledgerConflicts = 0;
  let stockConflicts = 0;

  const planEntries = entries.filter(
    (entry) => entry.key.startsWith("plan.") && entry.key !== "plan.settings",
  );
  const planMap =
    planEntries.length > 0
      ? new Map((await getAllAiScheduleItems()).map((i) => [i.id, i]))
      : null;
  let planChanged = false;

  for (const entry of entries) {
    if (
      entry.category === "quests" &&
      entry.key.startsWith("xp.ledger.") &&
      !entry.deleted
    ) {
      hasLedgerSegments = true;
      if (Array.isArray(entry.value)) {
        remoteLedgerEntries.push(...(entry.value as LedgerEntry[]));
      }
    }
    if (entry.category === "stocks" && !entry.deleted) {
      stockEntries.push(entry);
    }
  }

  for (const entry of entries) {
    if (entry.deleted) {
      if (entry.key.startsWith("plan.") && entry.key !== "plan.settings") {
        if (planMap) {
          planMap.delete(entry.key.slice("plan.".length));
          planChanged = true;
        }
      }
      continue;
    }
    if (entry.key.startsWith("settings.")) {
      const key = entry.key.slice("settings.".length);
      if (isSyncedSettingKey(key)) settingsPatchRaw[key] = entry.value;
    } else if (entry.key === "plan.settings") {
      planSettings = entry.value;
    } else if (entry.key.startsWith("plan.")) {
      const clean = sanitizePlanSyncItem(entry.value);
      if (clean && planMap) {
        planMap.set(clean.id, clean);
        planChanged = true;
      } else if (!clean) {
        skippedPlan += 1;
        console.warn(
          "[sync] plan: ongeldig extern item overgeslagen",
          entry.key,
        );
      }
    } else if (entry.key === "friends.state") {
      friendsState = entry.value as FriendsState;
    } else if (entry.key === "quests.state") {
      questState = entry.value as QuestState;
    } else if (entry.key === "casino.state") {
      casinoState = entry.value;
    } else if (entry.key === "cards.state") {
      cardsState = entry.value;
    } else if (entry.key === "letterScan.state") {
      letterScanState = entry.value;
    } else if (entry.key === "ai.state") {
      aiState = entry.value as AiConfig;
    } else if (entry.key === "notes.state") {
      notesState = entry.value as AiNotes;
    } else if (entry.key === "chats.state") {
      chatsState = entry.value as ChatsPayload;
    } else if (entry.key === "calendar.overrides") {
      calendar =
        entry.value && typeof entry.value === "object"
          ? (entry.value as Record<string, unknown>)
          : null;
    } else if (entry.key === "grades.combinations") {
      gradeCombos = entry.value as GradeCombination[];
    } else {
      // Local UI caches (ui.bronnenCurrent, ui.bronnenPath, ui.gradesUi) are
      // written straight to localStorage; they are never part of userSettings.
      const uiCache = LOCAL_UI_CACHE_KEYS.find((c) => c.syncKey === entry.key);
      if (uiCache)
        uiCaches.push({ storageKey: uiCache.storageKey, value: entry.value });
    }
  }

  // Prepare/sanitize all values before mutating anything, so a malformed
  // remote value cannot throw halfway through the apply.
  const settingsPatch = filterSyncedSettingsPatch(settingsPatchRaw);
  const safeFriends = sanitizeState(friendsState);
  const safeQuest = questState
    ? sanitizeQuestState(questState, new Date(trustedNowMs()))
    : null;
  const safeCasino = casinoState ? sanitizeCasinoState(casinoState) : null;
  const safeCards = sanitizeGradeRevealState(cardsState);
  const safeLetterScan = Array.isArray(letterScanState)
    ? letterScanState.filter(
        (d): d is Record<string, unknown> =>
          !!d && typeof d === "object" && typeof (d as any).token === "string",
      )
    : null;

  let aiConfigApplied: {
    base_url: string;
    model: string;
    enabled: boolean;
    provider: AiConfig["provider"];
    use_data_access: boolean;
    ai_notes_ai_can_edit: boolean;
    ai_notes_use_in_chats: boolean;
  } | null = null;
  if (aiState && typeof aiState.model === "string" && aiState.model) {
    aiConfigApplied = {
      base_url: aiState.base_url || "",
      model: aiState.model,
      enabled: aiState.enabled === true,
      provider: aiState.provider,
      use_data_access: aiState.use_data_access !== false,
      ai_notes_ai_can_edit: aiState.ai_notes_ai_can_edit !== false,
      ai_notes_use_in_chats: aiState.ai_notes_use_in_chats !== false,
    };
  }

  let notesWrite: { content: string; revision: number } | null = null;
  if (notesState && typeof notesState.content === "string") {
    const current = await getNotes();
    if (current.content !== notesState.content) {
      notesWrite = { content: notesState.content, revision: current.revision };
    }
  }

  let chatsToWrite: ChatsPayload["conversations"] = [];
  if (chatsState && Array.isArray(chatsState.conversations)) {
    const localConversations = await dbListConversations();
    for (const { conversation, messages } of chatsState.conversations) {
      if (!conversation || !Array.isArray(messages)) continue;
      const local = localConversations.find((c) => c.id === conversation.id);
      if (!local || local.updated_at <= conversation.updated_at) {
        chatsToWrite.push({ conversation, messages });
      }
    }
  }

  const todoNext =
    todoEntries.length > 0
      ? applySyncEntriesToTodos(getTodosSnapshot(), todoEntries)
      : null;
  const planNext = planChanged && planMap ? [...planMap.values()] : null;

  // Non-balance mutations first.
  if (Object.keys(settingsPatch).length > 0 || planSettings) {
    userSettings.update((s) => ({
      ...s,
      ...(settingsPatch as Partial<typeof s>),
      ...(planSettings
        ? { aiSchedule: planSettings as typeof s.aiSchedule }
        : {}),
    }));
  }
  if (planNext) await replaceAiScheduleItems(planNext);
  if (safeFriends) friends.set(safeFriends);
  if (safeCasino) casino.set(safeCasino);
  if (safeCards) gradeRevealState.set(safeCards);
  if (safeLetterScan) {
    letterScan.set(safeLetterScan as any);
    try {
      localStorage.setItem("letter_grade_scan", JSON.stringify(safeLetterScan));
    } catch {}
  }
  if (aiConfigApplied) {
    // Never sync the API key: an empty key tells the store/backend to keep
    // the key that already exists on this device.
    await setAiConfig(
      "",
      aiConfigApplied.base_url,
      aiConfigApplied.model,
      aiConfigApplied.enabled,
      aiConfigApplied.provider,
      aiConfigApplied.use_data_access,
      aiConfigApplied.ai_notes_ai_can_edit,
      aiConfigApplied.ai_notes_use_in_chats,
    );
  }
  if (notesWrite) {
    await saveNotes(notesWrite.content, notesWrite.revision);
  }
  if (calendar) {
    writeJson("calendar_overrides", compactCalendarOverrides(calendar));
  }
  if (gradeCombos) saveCombinations(gradeCombos);
  for (const { conversation, messages } of chatsToWrite) {
    await dbPutConversation(conversation);
    for (const message of messages) await dbAddMessage(message);
  }
  if (todoNext) await replaceTodosForSync(todoNext);
  for (const cache of uiCaches) applyUiCache(cache.storageKey, cache.value);

  // Balance-affecting state last, synchronously, so an earlier I/O failure
  // cannot leave a changed wallet / stock portfolio behind.
  if (safeQuest) quests.set(safeQuest);
  if (hasLedgerSegments) {
    // Blob first, ledger second: mergeRemoteLedger publishes the union and
    // immediately re-derives state.xp, so the blob's (possibly stale) xp
    // never survives a pull that carried segments. Same-id collisions are
    // resolved deterministically inside mergeLedgers; surface their count
    // through the normal sync-conflict reporting in runSync.
    const merged = mergeRemoteLedger(remoteLedgerEntries);
    if (merged.conflicts.length > 0) {
      console.warn(
        "[sync] xp-ledger: conflicten samengevoegd",
        merged.conflicts.map((c) => c.id),
      );
      ledgerConflicts += merged.conflicts.length;
    }
    if (!merged.verified) {
      console.warn(
        "[sync] xp-ledger: keten niet bevestigd (entries zijn behouden)",
      );
    }
  } else if (safeQuest) {
    // Peer sent no segments (old version): the blob applied above, but the
    // wallet this device's own ledger already proves still wins locally.
    rederiveQuestXp();
  }
  if (stockEntries.length > 0) {
    // Union-merge stock trade events by trade id; XP effects are already
    // ledger entries (`stock:<tradeId>`), so replay never pays twice.
    const mergedStocks = mergeRemoteStockEntries(stockEntries);
    if (mergedStocks.conflicts.length > 0) {
      console.warn(
        "[sync] stocks: conflicten samengevoegd",
        mergedStocks.conflicts.map((c) => c.id),
      );
      stockConflicts += mergedStocks.conflicts.length;
    }
  }
  return { ledgerConflicts, stockConflicts, skippedPlan };
}

function syncEventRange(date: string): { start: string; end: string } {
  const base = new Date(`${date}T12:00:00`);
  const start = new Date(base);
  start.setDate(start.getDate() - 1);
  const end = new Date(base);
  end.setDate(end.getDate() + 1);
  return { start: isoDate(start), end: isoDate(end) };
}

function isSyncEvent(event: CalendarEvent): boolean {
  return event.Omschrijving === SYNC_DESCRIPTION;
}

const SYNC_INDEX_PREFIX = "FSYIDX1|";

interface SyncIndex {
  date: string;
  updatedAt: number;
  encrypted: boolean;
}

function syncIndexDates(now = new Date()): string[] {
  const year = currentSchoolYear(now).year;
  return [`${year}-09-01`, `${year - 1}-09-01`, `${year - 2}-09-01`];
}

function parseSyncIndex(value: string | null | undefined): SyncIndex | null {
  if (!value?.startsWith(SYNC_INDEX_PREFIX)) return null;
  const [, date, stamp, encrypted] = value.split("|");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) return null;
  const updatedAt = Number(stamp);
  if (!Number.isFinite(updatedAt)) return null;
  return { date, updatedAt, encrypted: encrypted === "1" };
}

/**
 * The chosen sync date is device-local. A tiny index at the start of the
 * current (or previous) school year tells a fresh device where the chunks are.
 */
async function readSyncIndex(personId: number): Promise<{
  index: SyncIndex | null;
  events: CalendarEvent[];
  prefetchedDate: string | null;
}> {
  // Check the current school year first. In the common case the profile has
  // exactly one index and scanning three years on every sync would be wasteful.
  for (const date of syncIndexDates()) {
    // The index lives at 03:30 and never overlaps the 04:00+ chunk events.
    // Query only that hour so a normal sync does not download every chunk
    // twice (once for discovery, once for the document itself).
    const start = `${date}T03:00:00`;
    const end = `${date}T03:59:00`;
    const found = await calendarApi.getCalendarEvents(
      personId,
      start,
      end,
      true,
      true,
    );
    const events = found.filter(isSyncEvent);
    const indexes = events
      .map((event) => parseSyncIndex(event.Inhoud))
      .filter((index): index is SyncIndex => index !== null);
    if (indexes.length > 0) {
      indexes.sort((a, b) => b.updatedAt - a.updatedAt);
      return { index: indexes[0], events, prefetchedDate: date };
    }
  }
  return { index: null, events: [], prefetchedDate: null };
}

async function writeSyncIndex(
  personId: number,
  date: string,
  encrypted: boolean,
  previous: CalendarEvent[],
  now: number,
): Promise<void> {
  const start = new Date(`${syncIndexDates()[0]}T03:30:00`);
  const end = new Date(start.getTime() + 60_000);
  const inhoud = `${SYNC_INDEX_PREFIX}${date}|${now}|${encrypted ? 1 : 0}`;
  await calendarApi.createCalendarEvent({
    personId,
    start: localIso(start),
    einde: localIso(end),
    duurtHeleDag: false,
    omschrijving: SYNC_DESCRIPTION,
    lokatie: SYNC_LOCATION,
    inhoud,
    eventType: 1,
  });
  for (const event of previous) {
    if (!parseSyncIndex(event.Inhoud) || event.Inhoud === inhoud) continue;
    const url = selfUrlOf(event);
    if (url) await calendarApi.deleteCalendarEvent(url).catch(() => {});
  }
}

async function deleteRemoteDocAt(
  personId: number,
  date: string,
): Promise<void> {
  const range = syncEventRange(date);
  const events = await calendarApi.getCalendarEvents(
    personId,
    range.start,
    range.end,
    true,
    true,
  );
  for (const event of events) {
    if (!isSyncEvent(event) || !parseSyncChunk(event.Inhoud ?? "")) continue;
    const url = selfUrlOf(event);
    if (url) await calendarApi.deleteCalendarEvent(url).catch(() => {});
  }
}

function selfUrlOf(event: CalendarEvent): string | null {
  return (
    event.self_url ||
    event.Links?.find((l) => l.Rel === "Self")?.Href?.replace("/api/", "") ||
    null
  );
}

async function decodeRemoteEventSet(events: CalendarEvent[]): Promise<{
  doc: SyncDoc | null;
  syncEvents: CalendarEvent[];
  failedEncrypted: boolean;
}> {
  const syncEvents = events.filter(
    (event) => isSyncEvent(event) && !!parseSyncChunk(event.Inhoud ?? ""),
  );
  const byDoc = new Map<string, ReturnType<typeof parseSyncChunk>[]>();
  for (const event of syncEvents) {
    const chunk = parseSyncChunk(event.Inhoud ?? "");
    if (!chunk) continue;
    const list = byDoc.get(chunk.docId) ?? [];
    list.push(chunk);
    byDoc.set(chunk.docId, list);
  }
  let best: SyncDoc | null = null;
  let failedEncrypted = false;
  for (const chunks of byDoc.values()) {
    const valid = chunks.filter((c): c is NonNullable<typeof c> => !!c);
    const total = valid[0]?.total;
    const complete =
      typeof total === "number" &&
      valid.length === total &&
      new Set(valid.map((c) => c.index)).size === total;
    const doc = await decodeSyncChunks(valid, syncKey);
    if (doc && (!best || doc.updatedAt > best.updatedAt)) best = doc;
    // A partially written encrypted generation is safe to ignore: the next
    // successful write replaces it. A *complete* one that does not decrypt is
    // a wrong password or corruption, and overwriting it could lose data.
    if (!doc && complete && chunks.some((c) => c?.encrypted))
      failedEncrypted = true;
  }
  return { doc: best, syncEvents, failedEncrypted };
}

const WRONG_PASSWORD_ERROR =
  "Sync-wachtwoord onjuist of het versleutelde document is onvolledig. Er is niets overschreven.";

async function readRemoteDoc(
  personId: number,
  settings: SyncSettings,
  prefetched?: { date: string; events: CalendarEvent[] } | null,
): Promise<{ doc: SyncDoc | null; events: CalendarEvent[] }> {
  // The index read often already returned the whole day's events because the
  // backend truncates datetime queries to dates. Reuse that day when it is
  // the remote document date (avoids the double full-day read of the audit).
  if (prefetched && prefetched.date === settings.date) {
    const attempt = await decodeRemoteEventSet(prefetched.events);
    if (attempt.failedEncrypted) throw new Error(WRONG_PASSWORD_ERROR);
    if (attempt.doc) return { doc: attempt.doc, events: attempt.syncEvents };
  }
  const range = syncEventRange(settings.date);
  const events = await calendarApi.getCalendarEvents(
    personId,
    range.start,
    range.end,
    true,
    true,
  );
  const decoded = await decodeRemoteEventSet(events);
  if (decoded.failedEncrypted) throw new Error(WRONG_PASSWORD_ERROR);
  return { doc: decoded.doc, events: decoded.syncEvents };
}

/**
 * Delete the chunks a failed write attempt managed to create.
 *
 * `createCalendarEvent` returns nothing, so the only handle is the exact
 * `Inhoud` string of every chunk. Chunks of the previous valid document carry
 * a different docId and can never match, so this cleanup leaves the old
 * document intact. A create that was accepted server-side but failed on the
 * response is missed here; the fresh docId per attempt keeps such an orphan
 * from corrupting the retried document.
 */
async function deleteAttemptedChunks(
  personId: number,
  date: string,
  contents: string[],
): Promise<void> {
  if (contents.length === 0) return;
  const attempted = new Set(contents);
  const range = syncEventRange(date);
  let events: CalendarEvent[];
  try {
    events = await calendarApi.getCalendarEvents(
      personId,
      range.start,
      range.end,
      true,
      true,
    );
  } catch {
    return;
  }
  for (const event of events) {
    if (!isSyncEvent(event) || !event.Inhoud || !attempted.has(event.Inhoud)) {
      continue;
    }
    const url = selfUrlOf(event);
    if (!url) continue;
    try {
      await calendarApi.deleteCalendarEvent(url);
    } catch {
      // Harmless: readers ignore an incomplete generation.
    }
  }
}

/** Only retry with smaller chunks when Magister rejected the chunk length. */
function isChunkSizeError(err: unknown): boolean {
  if (!err) return false;
  const status = (err as { status?: unknown }).status;
  if (status === 413) return true;
  const text = err instanceof Error ? err.message : String(err);
  return /inhoud|te lang|too long|payload|request entity|max(?:imum)?\s*(?:length|size)|te groot|\b413\b/i.test(
    text,
  );
}

function overBudgetError(
  chunks: string[],
  totalChars: number,
  entries: SyncEntry[],
): string {
  const largest = describeLargestSyncEntries(entries);
  return `Sync-data is te groot (${chunks.length} blokken, ${totalChars} tekens; budget ${SYNC_HARD_BUDGET_CHARS}).${largest ? ` Grootste onderdelen: ${largest}.` : ""} Zet AI-gesprekken of notities uit.`;
}

async function writeRemoteDoc(
  personId: number,
  settings: SyncSettings,
  doc: SyncDoc,
  existing: CalendarEvent[],
): Promise<number> {
  const key = settings.encrypted ? syncKey : null;
  const base = new Date(`${settings.date}T04:00:00`);
  let chunks: string[] = [];
  let lastError: unknown = null;

  for (let attempt = 0; attempt < CHUNK_PAYLOAD_SIZES.length; attempt++) {
    const payloadSize = CHUNK_PAYLOAD_SIZES[attempt];
    // Every attempt gets its own docId. If cleanup after a failed attempt
    // misses a chunk, the retry is still a separate generation instead of a
    // second `total` under the same docId (which would decode as corrupt).
    chunks = await encodeSyncDoc(
      { ...doc, docId: `${doc.docId}-${attempt}` },
      key,
      payloadSize,
    );
    // Preflight the ACTUAL encoded size (including encryption overhead)
    // before creating any appointment. Over budget never deletes the old doc.
    const budget = measureSyncBudget(chunks);
    if (budget.hardExceeded || chunks.length > MAX_CHUNKS) {
      throw new Error(overBudgetError(chunks, budget.totalChars, doc.entries));
    }
    if (budget.softExceeded) {
      console.warn(
        `[sync] document nadert het budget: ${chunks.length} blokken, ${budget.totalChars} tekens`,
      );
    }
    const created: string[] = [];
    try {
      for (let i = 0; i < chunks.length; i++) {
        touchSyncLease();
        const start = new Date(base.getTime() + i * 60_000);
        const end = new Date(start.getTime() + 60_000);
        await calendarApi.createCalendarEvent({
          personId,
          start: localIso(start),
          einde: localIso(end),
          duurtHeleDag: false,
          omschrijving: SYNC_DESCRIPTION,
          lokatie: SYNC_LOCATION,
          inhoud: chunks[i],
          eventType: 1,
        });
        created.push(chunks[i]);
      }
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      await deleteAttemptedChunks(personId, settings.date, created);
      // Do not amplify 429/offline/auth failures with four re-encodes.
      if (!isChunkSizeError(err)) throw err;
    }
  }
  if (lastError) throw lastError;

  // Only remove the previous generation after the new one is fully written.
  // A failed delete leaves an older, complete document behind; readers pick
  // the newest complete document, so no data is lost.
  for (const event of existing) {
    touchSyncLease();
    if (event.Inhoud && chunks.includes(event.Inhoud)) continue;
    const url = selfUrlOf(event);
    if (!url) continue;
    try {
      await calendarApi.deleteCalendarEvent(url);
    } catch {
      // Harmless: the older document is ignored once the new one is complete.
    }
  }
  return chunks.length;
}

let consecutiveFailures = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function clearRetryTimer(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleRetry(personId: number, delayMs: number): void {
  clearRetryTimer();
  retryTimer = setTimeout(
    () => {
      retryTimer = null;
      void autoSyncOnce(personId);
    },
    Math.max(0, delayMs),
  );
}

async function executeSync(
  personId: number,
  direction: "both" | "push" | "pull",
): Promise<SyncResult> {
  syncStatus.set({
    state: "syncing",
    message: "Synchroniseren…",
    at: null,
    lastResult: null,
    errorKind: null,
    retryAt: null,
    retryDelayMs: null,
    consecutiveFailures,
  });
  let leaseHeld = false;
  try {
    const settings = loadSyncSettings();
    if (!settings.enabled) throw new Error("Synchronisatie staat uit.");
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(settings.date) ||
      isNaN(new Date(`${settings.date}T04:00:00`).getTime())
    ) {
      throw new Error(
        "Kies een geldige sync-datum bij Instellingen → Synchronisatie.",
      );
    }
    if (!(await acquireSyncLease())) {
      throw new Error(
        "Synchronisatie loopt al op een ander tabblad of venster. Probeer het zo opnieuw.",
      );
    }
    leaseHeld = true;

    // Trusted time (S-2): server Date header + persisted high-water mark,
    // never raw device wall time. The logical clock handles conflicts.
    const now = trustedNowMs();
    const docPrefix = `friday-${personId}`;
    const docId = `${docPrefix}-${now}-${newDeviceId()}`;
    const meta = loadMeta();
    const firstSync = Object.keys(meta).length === 0;

    let indexInfo: Awaited<ReturnType<typeof readSyncIndex>> | null = null;
    let knownIndexDate = settings.remoteDate;
    indexInfo = await readSyncIndex(personId);
    if (indexInfo.index) {
      knownIndexDate = indexInfo.index.date;
      settings.remoteEncrypted = indexInfo.index.encrypted;
      if (
        direction !== "push" &&
        (!settings.remoteDate ||
          (settings.date === settings.remoteDate &&
            settings.date !== indexInfo.index.date))
      ) {
        // A fresh device has no idea which date the user picked. Follow the
        // index unless this device has an unsynced local date change.
        settings.date = indexInfo.index.date;
        settings.remoteDate = indexInfo.index.date;
      }
      // The index describes how the *remote* document is stored. Keep the
      // local write preference untouched so turning encryption off can
      // decrypt the old document and migrate it to plaintext.
    }
    if ((settings.encrypted || settings.remoteEncrypted) && !syncKey) {
      throw new Error(
        settings.remoteEncrypted && !settings.encrypted
          ? "Het bestaande sync-document is versleuteld. Voer je sync-wachtwoord in bij Instellingen → Synchronisatie om het te ontgrendelen."
          : "Deze sync is vergrendeld. Voer je sync-wachtwoord in bij Instellingen → Synchronisatie.",
      );
    }
    const local = await collectLocal(settings, meta, firstSync, now);
    const writeIndex =
      knownIndexDate !== settings.date ||
      !indexInfo?.index ||
      indexInfo.index.encrypted !== settings.encrypted;
    const remoteDate = settings.remoteDate || settings.date;
    const remote = await readRemoteDoc(
      personId,
      { ...settings, date: remoteDate },
      indexInfo?.prefetchedDate
        ? { date: indexInfo.prefetchedDate, events: indexInfo.events }
        : null,
    );
    const remoteDoc =
      remote.doc &&
      (remote.doc.docId === docPrefix ||
        remote.doc.docId.startsWith(`${docPrefix}-`))
        ? remote.doc
        : null;

    let merged = local.entries;
    let fromRemote: SyncEntry[] = [];
    let conflicts = 0;
    if (remoteDoc) {
      // Normalize remote plan values on the opaque boundary so an offset/Z
      // string from an old client is stored as wall-clock without timezone
      // reinterpretation and malformed items are dropped before validation.
      const normalizedRemoteEntries: SyncEntry[] = [];
      for (const entry of remoteDoc.entries) {
        if (
          !entry.deleted &&
          entry.category === "plan" &&
          entry.key.startsWith("plan.") &&
          entry.key !== "plan.settings"
        ) {
          const clean = sanitizePlanSyncItem(entry.value);
          if (!clean) continue;
          normalizedRemoteEntries.push({ ...entry, value: clean });
        } else {
          normalizedRemoteEntries.push(entry);
        }
      }
      // Push direction merges too: remote-only entries from other devices must
      // never be dropped by "Alleen versturen".
      const result = mergeEntries(
        local.entries,
        normalizedRemoteEntries,
        local.unseen,
      );
      merged = result.merged;
      fromRemote = result.fromRemote;
      conflicts = result.conflicts;
    }

    // Tombstone GC (90 days), only after a complete remote read. Recent
    // tombstones survive so stale offline upserts cannot resurrect items.
    const pruned = pruneDeletedEntries(merged, now, TOMBSTONE_RETENTION_MS);
    merged = pruned.entries;
    if (pruned.prunedKeys.size > 0) {
      fromRemote = fromRemote.filter(
        (entry) => !pruned.prunedKeys.has(entry.key),
      );
    }

    let pushed = 0;
    const unchanged =
      remoteDoc != null && entriesEqual(merged, remoteDoc.entries);
    if (direction !== "pull" && (!unchanged || writeIndex)) {
      const school = currentSchoolYear();
      const doc: SyncDoc = {
        version: 2,
        docId,
        schoolYear: String(school.year),
        device: settings.deviceId,
        updatedAt: now,
        entries: merged,
      };
      pushed = await writeRemoteDoc(personId, settings, doc, remote.events);
      if (writeIndex) {
        await writeSyncIndex(
          personId,
          settings.date,
          settings.encrypted,
          indexInfo?.events ?? [],
          now,
        );
      }
      // The user moved the sync date: leave no stale chunk behind.
      if (remoteDate !== settings.date) {
        await deleteRemoteDocAt(personId, remoteDate).catch(() => {});
      }
      settings.remoteDate = settings.date;
      settings.remoteEncrypted = settings.encrypted;
    }

    // Apply remote changes only after the push/pull round succeeded. A failed
    // push leaves local state, balances and meta untouched.
    let ledgerConflicts = 0;
    let stockConflicts = 0;
    let skippedPlan = 0;
    const entriesToApply = fromRemote.filter(
      (entry) => settings.categories[entry.category]?.enabled !== false,
    );
    if (entriesToApply.length > 0) {
      // Before the first remote-wins apply, keep the local values that are
      // about to be replaced so nothing is silently lost.
      const localByKey = new Map(local.entries.map((e) => [e.key, e]));
      const replaced: Record<string, unknown> = {};
      for (const entry of entriesToApply) {
        const previous = localByKey.get(entry.key);
        if (!previous) continue;
        replaced[entry.key] = previous.deleted ? null : previous.value;
      }
      saveSyncBackupIfMissing(replaced, now);
      const applied = await applyEntries(entriesToApply);
      ledgerConflicts = applied.ledgerConflicts;
      stockConflicts = applied.stockConflicts;
      skippedPlan = applied.skippedPlan;
      conflicts += ledgerConflicts + stockConflicts;
    }

    // Save meta only for values that are really in local state. A remote entry
    // that was not applied (disabled category or failed step) must not make
    // the local value look like a user edit on the next run.
    const fromRemoteKeys = new Set(fromRemote.map((entry) => entry.key));
    const appliedRemoteKeys = new Set(entriesToApply.map((entry) => entry.key));
    const nextMeta: SyncMeta = { ...local.meta };
    for (const key of pruned.prunedKeys) delete nextMeta[key];
    for (const entry of merged) {
      if (fromRemoteKeys.has(entry.key) && !appliedRemoteKeys.has(entry.key)) {
        if (meta[entry.key]) nextMeta[entry.key] = meta[entry.key];
        else delete nextMeta[entry.key];
        continue;
      }
      nextMeta[entry.key] = {
        rev: entry.rev,
        updatedAt: entry.updatedAt,
        hash: entry.deleted ? "" : stableHash(entry.value),
        ...(entry.clock != null ? { clock: entry.clock } : {}),
        ...(entry.deleted ? { deleted: true } : {}),
      };
    }

    // Deferred local compaction only after the sync round succeeded.
    if (local.droppedPlanIds.length > 0) {
      try {
        const dropped = new Set(local.droppedPlanIds);
        const current = await getAllAiScheduleItems();
        const kept = current.filter((item) => !dropped.has(item.id));
        if (kept.length !== current.length) await replaceAiScheduleItems(kept);
      } catch (e) {
        console.warn("[sync] plan opruimen na sync mislukt", e);
      }
    }
    if (local.pruneTodosRequested) {
      try {
        const allTodos = await getAllTodosIncludingTombstones();
        const pruned = pruneTombstones(allTodos, trustedNowMs());
        if (pruned.length !== allTodos.length)
          await replaceTodosForSync(pruned);
      } catch (e) {
        console.warn("[sync] todo-tombstones opruimen na sync mislukt", e);
      }
    }
    saveMeta(nextMeta);

    const result: SyncResult = {
      pulled: fromRemote.length,
      pushed,
      conflicts,
      entries: merged.length,
    };
    if (skippedPlan > 0) {
      console.warn(
        `[sync] ${skippedPlan} ongeldig(e) planitem(s) overgeslagen`,
      );
    }
    settings.lastSyncAt = trustedNowMs();
    settings.lastError = null;
    saveSyncSettings(settings);
    consecutiveFailures = 0;
    clearRetryTimer();
    syncStatus.set({
      state: "ok",
      message: `${
        pushed > 0
          ? `Bijgewerkt: ${result.pulled} ontvangen, sync-document van ${pushed} blokken opgeslagen.`
          : unchanged
            ? "Alles is al up-to-date."
            : `Bijgewerkt: ${result.pulled} ontvangen.`
      }${conflicts > 0 ? ` ${conflicts} item(s) overschreven op basis van de nieuwste wijziging.` : ""}`,
      at: settings.lastSyncAt,
      lastResult: result,
      errorKind: null,
      retryAt: null,
      retryDelayMs: null,
      consecutiveFailures: 0,
    });
    // S-3/S-5: open the card-XP gate and flush queued credits only after a
    // successful sync (idempotent; the SYNC_DB_KEY event also triggers it).
    try {
      markXpSyncCompleted();
    } catch (e) {
      console.warn("[sync] XP-sync-gate openen mislukt", e);
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(SYNC_DB_KEY));
      window.dispatchEvent(new CustomEvent("friday:ai-schedule-changed"));
    }
    return result;
  } catch (err) {
    const info = classifySyncError(err);
    const failedAt = Date.now();
    consecutiveFailures = info.retryable ? consecutiveFailures + 1 : 0;
    const retryDelayMs = info.retryable
      ? nextBackoffDelayMs(Math.max(1, consecutiveFailures))
      : null;
    const retryAt = retryDelayMs != null ? failedAt + retryDelayMs : null;
    const failedSettings = loadSyncSettings();
    failedSettings.lastError = info.message;
    if (info.kind === "encrypted") failedSettings.remoteEncrypted = true;
    saveSyncSettings(failedSettings);
    syncStatus.set({
      state: "error",
      message: info.message,
      at: failedAt,
      lastResult: null,
      errorKind: info.kind,
      retryAt,
      retryDelayMs,
      consecutiveFailures,
    });
    if (
      info.retryable &&
      retryDelayMs != null &&
      lastPerson != null &&
      failedSettings.enabled
    ) {
      scheduleRetry(lastPerson, retryDelayMs);
    }
    throw err;
  } finally {
    if (leaseHeld) releaseSyncLease();
  }
}

/** Pull remote changes, merge, apply and push the merged document. */
export async function runSync(
  personId: number,
  opts: { direction?: "both" | "push" | "pull" } = {},
): Promise<SyncResult> {
  const direction = opts.direction ?? "both";
  while (running) {
    if (runningPerson === personId && runningDirection === direction) {
      return running;
    }
    const current = running;
    try {
      await current;
    } catch {
      // The previous in-flight sync failed; continue with this request.
    }
    if (running === current) {
      running = null;
      runningPerson = null;
      runningDirection = null;
    }
  }
  const task = executeSync(personId, direction);
  running = task;
  runningPerson = personId;
  runningDirection = direction;
  task
    .finally(() => {
      if (running === task) {
        running = null;
        runningPerson = null;
        runningDirection = null;
      }
    })
    .catch(() => {});
  return task;
}

let autoTimer: ReturnType<typeof setTimeout> | null = null;
let autoInterval: ReturnType<typeof setInterval> | null = null;
let onlineListener: (() => void) | null = null;
let lastPerson: number | null = null;

function autoSyncAllowed(): boolean {
  if (lastPerson == null) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return false;
  }
  const settings = loadSyncSettings();
  if (!settings.enabled) return false;
  if ((settings.encrypted || settings.remoteEncrypted) && !syncKey) {
    return false;
  }
  return true;
}

async function autoSyncOnce(personId: number): Promise<void> {
  if (lastPerson !== personId) return;
  if (!autoSyncAllowed()) return;
  try {
    await runSync(personId);
  } catch {
    // syncStatus carries the mapped Dutch error; retry timer already armed.
  }
}

/** Debounced auto-sync after login/resume, plus a slow periodic backstop. */
export function scheduleAutoSync(personId: number | null): void {
  if (personId == null) return;
  lastPerson = personId;
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    if (lastPerson == null) return;
    void autoSyncOnce(lastPerson);
  }, 3000);
  if (!autoInterval) {
    autoInterval = setInterval(() => {
      if (lastPerson == null) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false)
        return;
      const settings = loadSyncSettings();
      if (!settings.enabled) return;
      if ((settings.encrypted || settings.remoteEncrypted) && !syncKey) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (retryTimer) return;
      void autoSyncOnce(lastPerson);
    }, 10 * 60_000);
  }
  if (typeof window !== "undefined" && !onlineListener) {
    onlineListener = () => {
      if (lastPerson == null) return;
      if (retryTimer) clearRetryTimer();
      if (autoTimer) clearTimeout(autoTimer);
      autoTimer = setTimeout(() => {
        if (lastPerson != null) void autoSyncOnce(lastPerson);
      }, 2000);
    };
    window.addEventListener("online", onlineListener);
  }
}

export function stopAutoSync(): void {
  lastPerson = null;
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = null;
  if (autoInterval) clearInterval(autoInterval);
  autoInterval = null;
  clearRetryTimer();
  if (onlineListener && typeof window !== "undefined") {
    window.removeEventListener("online", onlineListener);
    onlineListener = null;
  }
  lockSync();
}

/** Forget local sync bookkeeping (not the remote appointment). */
export function resetSyncMeta(): void {
  try {
    localStorage.removeItem(SYNC_META_KEY);
  } catch {
    // ignore
  }
  try {
    const settings = loadSyncSettings();
    settings.lastError = null;
    saveSyncSettings(settings);
  } catch {
    // ignore
  }
}
