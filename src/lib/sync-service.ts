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
import { mergeFriendsStates, sanitizeState } from "./friends-state.ts";
import {
  deviceId as xpDeviceId,
  ledgerWallet,
  markXpSyncCompleted,
  mergeRemoteLedger,
  quests,
  rederiveQuestXp,
  trustedNowMs,
  xpLedger,
} from "./quests-store.ts";
import { mergeQuestStates } from "./quests.ts";
import { mergeLedgers, segmentOf, type LedgerEntry } from "./xp-ledger.ts";
import {
  casino,
  getCasinoBase,
  getCasinoOwnSegment,
  setCasinoBase,
} from "./casino-store.ts";
import {
  casinoStatsNonZero,
  emptyCasinoBase,
  mergeCasinoBases,
  mergeCasinoSegmentsForKey,
  mergeCasinoStates,
  sanitizeCasinoBase,
  sanitizeCasinoSegment,
  type CasinoBase,
  type CasinoSegment,
} from "./casino-merge.ts";
import {
  getOwnCardsMeta,
  gradeRevealState,
  sanitizeGradeRevealState,
} from "./grade-reveal.ts";
import {
  emptyCardsMeta,
  mergeCardsMetaSegments,
  mergeGradeRevealStates,
  sanitizeCardsMetaSegment,
  type CardsMetaSegment,
} from "./cards-merge.ts";
import {
  pruneTombstones as pruneBlobTombstones,
  unionTombstones,
} from "./blob-merge.ts";
import {
  getAllTodosIncludingTombstones,
  getTodosSnapshot,
  replaceTodosForSync,
} from "./todos-store.ts";
import {
  applySyncEntriesToTodos,
  partitionTodoSyncEntries,
  pruneTombstones,
  syncEntryToTodo,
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
  entryNewer,
  maxLogicalClock,
  mergeEntries,
  pruneDeletedEntries,
  sanitizePlanSyncItem,
  TOMBSTONE_RETENTION_MS,
  type MergeJoinFn,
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
  SYNC_ORPHANS_KEY,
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
import {
  clearSyncTriggerBackoff,
  getLastSyncTriggerReason,
  isSyncTriggerBackoffActive,
  noteSyncTriggerFailure,
  noteSyncTriggerRunStarted,
  startSyncTriggers,
  stopSyncTriggers,
  withSyncTriggersSuppressed,
} from "./sync-triggers.ts";
import {
  appendSyncLogRun,
  groupSyncKeys,
  shortDeviceId,
  type SyncLogTrigger,
} from "./sync-log.ts";
import { APP_VERSION } from "./updates.ts";
import type { Conversation, StoredMessage } from "./ai-chats.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";
import type { CalendarEvent } from "./types.ts";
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

  const friendsState = get(friends);
  add(
    "friends.state",
    "friends",
    compactFriendsStateForSync(friendsState) ?? friendsState,
  );
  const friendTombstones = pruneBlobTombstones(friendsState.tombstones, now);
  if (Object.keys(friendTombstones).length > 0) {
    add("friends.tombstones", "friends", friendTombstones);
  }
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
  const casinoBase = getCasinoBase();
  if (casinoStatsNonZero(casinoBase.stats)) {
    add("casino.base", "casino", casinoBase);
  }
  const ownCasino = getCasinoOwnSegment();
  if (casinoStatsNonZero(ownCasino) || ownCasino.lastHandAt > 0) {
    add(`casino.stats.${xpDeviceId}`, "casino", {
      ...ownCasino,
      version: 1,
      device: xpDeviceId,
    });
  }
  add("cards.state", "cards", get(gradeRevealState));
  const ownCards = getOwnCardsMeta();
  const cardsRemoved = pruneBlobTombstones(ownCards.removed, now);
  if (
    Object.keys(ownCards.opens).length > 0 ||
    Object.keys(cardsRemoved).length > 0
  ) {
    add(`cards.meta.${xpDeviceId}`, "cards", {
      version: 1,
      opens: ownCards.opens,
      removed: cardsRemoved,
    });
  }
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

interface SyncApplyResult {
  ledgerConflicts: number;
  stockConflicts: number;
  skippedPlan: number;
  failedKeys: Set<string>;
  skippedKeys: Set<string>;
  failedSteps: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isValidTombstoneMap(value: unknown): value is Record<string, number> {
  return (
    isPlainObject(value) &&
    Object.values(value).every(
      (at) => typeof at === "number" && Number.isFinite(at) && at >= 0,
    )
  );
}

const CASINO_STAT_KEYS = [
  "hands",
  "wins",
  "losses",
  "pushes",
  "blackjacks",
  "net",
  "bestWin",
  "streak",
  "bestStreak",
] as const;

const CASINO_NONNEGATIVE_KEYS = new Set([
  "hands",
  "wins",
  "losses",
  "pushes",
  "blackjacks",
  "bestWin",
  "bestStreak",
]);

function isValidCasinoStatsShape(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (!CASINO_STAT_KEYS.some((key) => key in value)) return false;
  return CASINO_STAT_KEYS.every((key) => {
    if (!(key in value)) return true;
    const field = value[key];
    if (typeof field !== "number" || !Number.isFinite(field)) return false;
    return !CASINO_NONNEGATIVE_KEYS.has(key) || field >= 0;
  });
}

function isValidCasinoStateShape(value: unknown): boolean {
  return isPlainObject(value) && isValidCasinoStatsShape(value.stats);
}

function isValidCasinoSegmentShape(value: unknown): boolean {
  if (!isPlainObject(value) || !isValidCasinoStatsShape(value)) return false;
  if (value.device !== undefined && typeof value.device !== "string")
    return false;
  if (
    value.lastHandAt !== undefined &&
    (typeof value.lastHandAt !== "number" || !Number.isFinite(value.lastHandAt))
  ) {
    return false;
  }
  return true;
}

function isValidCardsMetaShape(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.opens !== undefined && !isPlainObject(value.opens)) return false;
  if (value.removed !== undefined && !isPlainObject(value.removed))
    return false;
  const clean = sanitizeCardsMetaSegment(value);
  const rawOpens = value.opens ? Object.keys(value.opens).length : 0;
  const rawRemoved = value.removed ? Object.keys(value.removed).length : 0;
  return (
    Object.keys(clean.opens).length === rawOpens &&
    Object.keys(clean.removed).length === rawRemoved
  );
}

function isValidGradeCombinations(value: unknown): value is GradeCombination[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isPlainObject(item) &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        Array.isArray(item.subjectNames) &&
        item.subjectNames.every((s) => typeof s === "string"),
    )
  );
}

async function applyEntries(entries: SyncEntry[]): Promise<SyncApplyResult> {
  const failedKeys = new Set<string>();
  const skippedKeys = new Set<string>();
  const appliedKeys = new Set<string>();
  const failedSteps: string[] = [];
  const markSkipped = (...stepEntries: SyncEntry[]) => {
    for (const entry of stepEntries) skippedKeys.add(entry.key);
  };
  const markApplied = (...stepEntries: SyncEntry[]) => {
    for (const entry of stepEntries) appliedKeys.add(entry.key);
  };
  const failStep = (label: string, stepEntries: SyncEntry[], err: unknown) => {
    for (const entry of stepEntries) failedKeys.add(entry.key);
    if (!failedSteps.includes(label)) failedSteps.push(label);
    console.warn(
      `[sync] onderdeel niet toegepast (${label}):`,
      err instanceof Error ? err.message : "onbekende fout",
    );
  };

  let ledgerConflicts = 0;
  let stockConflicts = 0;
  let skippedPlan = 0;

  // Balance-affecting state first, each step isolated so one failure cannot
  // leave the wallet / stock portfolio behind.
  const questEntry = entries.find(
    (entry) => !entry.deleted && entry.key === "quests.state",
  );
  let questApplied = false;
  if (questEntry) {
    if (!isPlainObject(questEntry.value)) {
      markSkipped(questEntry);
    } else {
      try {
        const nowMs = trustedNowMs();
        const merged = mergeQuestStates(get(quests), questEntry.value, {
          now: nowMs,
          aNewer: false,
          aFallbackAt: questEntry.updatedAt,
          bFallbackAt: questEntry.updatedAt,
          xp: 0,
        });
        const wallet = ledgerWallet(get(xpLedger), merged.season);
        quests.set({ ...merged, xp: wallet });
        questApplied = true;
        markApplied(questEntry);
      } catch (err) {
        failStep("quests", [questEntry], err);
      }
    }
  }

  const ledgerEntries = entries.filter(
    (entry) =>
      !entry.deleted &&
      entry.category === "quests" &&
      entry.key.startsWith("xp.ledger."),
  );
  const validLedgerEntries = ledgerEntries.filter((entry) => {
    if (Array.isArray(entry.value)) return true;
    markSkipped(entry);
    return false;
  });
  if (validLedgerEntries.length > 0) {
    try {
      const remoteLedgerEntries: LedgerEntry[] = [];
      for (const entry of validLedgerEntries) {
        remoteLedgerEntries.push(...(entry.value as LedgerEntry[]));
      }
      // Blob first, ledger second: mergeRemoteLedger publishes the union and
      // immediately re-derives state.xp, so the blob's (possibly stale) xp
      // never survives a pull that carried segments.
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
      markApplied(...validLedgerEntries);
    } catch (err) {
      failStep("XP", validLedgerEntries, err);
    }
  }
  if (questApplied && questEntry && validLedgerEntries.length === 0) {
    try {
      // Peer sent no segments (old version): the blob applied above, but the
      // wallet this device's own ledger already proves still wins locally.
      rederiveQuestXp();
    } catch (err) {
      failStep("quests", [questEntry], err);
    }
  }

  const stockCandidates = entries.filter(
    (entry) => !entry.deleted && entry.category === "stocks",
  );
  const stockEntries = stockCandidates.filter((entry) => {
    if (Array.isArray(entry.value)) return true;
    markSkipped(entry);
    return false;
  });
  if (stockEntries.length > 0) {
    try {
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
      markApplied(...stockEntries);
    } catch (err) {
      failStep("aandelen", stockEntries, err);
    }
  }

  const isBalanceEntry = (entry: SyncEntry): boolean =>
    entry.key === "quests.state" ||
    (entry.category === "quests" && entry.key.startsWith("xp.ledger.")) ||
    entry.category === "stocks";
  const others = entries.filter(
    (entry) =>
      !isBalanceEntry(entry) &&
      (!entry.deleted ||
        entry.key.startsWith("plan.") ||
        entry.category === "todos"),
  );

  const runStep = async (
    label: string,
    stepEntries: SyncEntry[],
    fn: () => Promise<void> | void,
  ) => {
    if (stepEntries.length === 0) return;
    try {
      await fn();
    } catch (err) {
      failStep(label, stepEntries, err);
    }
  };

  // Settings + local UI caches (one category).
  const settingsEntries = others.filter(
    (entry) =>
      !entry.deleted &&
      (entry.key.startsWith("settings.") ||
        LOCAL_UI_CACHE_KEYS.some((cache) => cache.syncKey === entry.key)),
  );
  await runStep("instellingen", settingsEntries, () => {
    const patchRaw: Record<string, unknown> = {};
    const appliedSettings: SyncEntry[] = [];
    const uiCaches: Array<{
      entry: SyncEntry;
      storageKey: string;
      value: unknown;
    }> = [];
    for (const entry of settingsEntries) {
      if (entry.key.startsWith("settings.")) {
        const key = entry.key.slice("settings.".length);
        if (isSyncedSettingKey(key)) {
          patchRaw[key] = entry.value;
          appliedSettings.push(entry);
        } else {
          markSkipped(entry);
        }
      } else {
        const uiCache = LOCAL_UI_CACHE_KEYS.find(
          (cache) => cache.syncKey === entry.key,
        );
        if (!uiCache) {
          markSkipped(entry);
        } else if (serializeUiCache(entry.value) === null) {
          // applyUiCache ignores scalars / oversized values; do not mark meta.
          markSkipped(entry);
        } else {
          uiCaches.push({
            entry,
            storageKey: uiCache.storageKey,
            value: entry.value,
          });
        }
      }
    }
    const settingsPatch = filterSyncedSettingsPatch(patchRaw);
    if (Object.keys(settingsPatch).length > 0) {
      userSettings.update((s) => ({
        ...s,
        ...(settingsPatch as Partial<typeof s>),
      }));
    }
    for (const cache of uiCaches) {
      applyUiCache(cache.storageKey, cache.value);
    }
    markApplied(...appliedSettings, ...uiCaches.map((cache) => cache.entry));
  });

  // Plan items + plan.settings.
  const planEntries = others.filter((entry) => entry.key.startsWith("plan."));
  await runStep("plan", planEntries, async () => {
    const planSettingsEntry = planEntries.find(
      (entry) => !entry.deleted && entry.key === "plan.settings",
    );
    const itemEntries = planEntries.filter(
      (entry) => entry.key !== "plan.settings",
    );
    const planMap =
      itemEntries.length > 0
        ? new Map(
            (await getAllAiScheduleItems()).map((item) => [item.id, item]),
          )
        : null;
    let planChanged = false;
    const appliedPlanEntries: SyncEntry[] = [];
    if (planSettingsEntry) {
      if (isPlainObject(planSettingsEntry.value)) {
        userSettings.update((s) => ({
          ...s,
          aiSchedule: planSettingsEntry.value as typeof s.aiSchedule,
        }));
        appliedPlanEntries.push(planSettingsEntry);
      } else {
        markSkipped(planSettingsEntry);
      }
    }
    for (const entry of itemEntries) {
      if (entry.deleted) {
        if (planMap) {
          planMap.delete(entry.key.slice("plan.".length));
          planChanged = true;
          appliedPlanEntries.push(entry);
        } else {
          markSkipped(entry);
        }
        continue;
      }
      const clean = sanitizePlanSyncItem(entry.value);
      if (clean && planMap) {
        planMap.set(clean.id, clean);
        planChanged = true;
        appliedPlanEntries.push(entry);
      } else if (!clean) {
        skippedPlan += 1;
        console.warn(
          "[sync] plan: ongeldig extern item overgeslagen",
          entry.key,
        );
        markSkipped(entry);
      } else {
        markSkipped(entry);
      }
    }
    if (planChanged && planMap) {
      await replaceAiScheduleItems([...planMap.values()]);
    }
    markApplied(...appliedPlanEntries);
  });

  const singleValue = (key: string): SyncEntry | undefined =>
    others.find((entry) => !entry.deleted && entry.key === key);

  const friendsEntries = others.filter(
    (entry) =>
      entry.key === "friends.state" || entry.key === "friends.tombstones",
  );
  await runStep("vrienden", friendsEntries, () => {
    if (friendsEntries.length === 0) return;
    const friendsEntry = friendsEntries.find(
      (entry) => entry.key === "friends.state",
    );
    let validFriendsEntry: SyncEntry | undefined;
    if (friendsEntry) {
      if (sanitizeState(friendsEntry.value)) validFriendsEntry = friendsEntry;
      else markSkipped(friendsEntry);
    }
    const validTombstoneEntries: SyncEntry[] = [];
    const tombstoneMaps: Array<Record<string, number>> = [];
    for (const entry of friendsEntries.filter(
      (candidate) => candidate.key === "friends.tombstones",
    )) {
      if (isValidTombstoneMap(entry.value)) {
        validTombstoneEntries.push(entry);
        tombstoneMaps.push(entry.value);
      } else {
        markSkipped(entry);
      }
    }
    if (!validFriendsEntry && validTombstoneEntries.length === 0) return;
    const tombstones = unionTombstones(...tombstoneMaps);
    const nowMs = trustedNowMs();
    const current = get(friends);
    const merged = mergeFriendsStates(
      current,
      validFriendsEntry ? validFriendsEntry.value : current,
      {
        now: nowMs,
        aNewer: false,
        aFallbackAt: validFriendsEntry?.updatedAt ?? nowMs,
        bFallbackAt: validFriendsEntry?.updatedAt ?? nowMs,
        tombstones,
      },
    );
    if (merged) {
      friends.set(merged);
      if (validFriendsEntry) markApplied(validFriendsEntry);
      markApplied(...validTombstoneEntries);
    }
  });

  const casinoEntries = others.filter(
    (entry) =>
      !entry.deleted &&
      (entry.key === "casino.state" ||
        entry.key === "casino.base" ||
        entry.key.startsWith("casino.stats.")),
  );
  await runStep("casino", casinoEntries, () => {
    if (casinoEntries.length === 0) return;
    const nowMs = trustedNowMs();
    const stateEntry = casinoEntries.find(
      (entry) => entry.key === "casino.state",
    );
    let validStateEntry: SyncEntry | undefined;
    if (stateEntry) {
      if (isValidCasinoStateShape(stateEntry.value))
        validStateEntry = stateEntry;
      else markSkipped(stateEntry);
    }
    const baseEntries = casinoEntries.filter(
      (candidate) => candidate.key === "casino.base",
    );
    const validBaseEntries = baseEntries.filter((entry) => {
      if (isValidCasinoStateShape(entry.value)) return true;
      markSkipped(entry);
      return false;
    });
    const segmentEntries = casinoEntries.filter((candidate) =>
      candidate.key.startsWith("casino.stats."),
    );
    const validSegmentEntries = segmentEntries.filter((entry) => {
      const device = entry.key.slice("casino.stats.".length);
      if (device && isValidCasinoSegmentShape(entry.value)) return true;
      markSkipped(entry);
      return false;
    });
    if (
      !validStateEntry &&
      validBaseEntries.length === 0 &&
      validSegmentEntries.length === 0
    ) {
      return;
    }
    let base = getCasinoBase();
    for (const entry of validBaseEntries) {
      base = mergeCasinoBases(base, sanitizeCasinoBase(entry.value), {
        now: nowMs,
        aNewer: false,
        aFallbackAt: entry.updatedAt,
        bFallbackAt: entry.updatedAt,
      });
    }
    const segmentsByKey = new Map<string, CasinoSegment>();
    const own = getCasinoOwnSegment();
    segmentsByKey.set(`casino.stats.${xpDeviceId}`, {
      ...own,
      version: 1,
      device: xpDeviceId,
    });
    for (const entry of validSegmentEntries) {
      const device = entry.key.slice("casino.stats.".length);
      const segment = sanitizeCasinoSegment(entry.value, device);
      const existing = segmentsByKey.get(entry.key);
      segmentsByKey.set(
        entry.key,
        existing
          ? mergeCasinoSegmentsForKey(
              existing,
              segment,
              {
                now: nowMs,
                aNewer: false,
                aFallbackAt: entry.updatedAt,
                bFallbackAt: entry.updatedAt,
              },
              device,
            )
          : segment,
      );
    }
    const current = get(casino);
    const merged = mergeCasinoStates(
      current,
      validStateEntry ? validStateEntry.value : current,
      {
        now: nowMs,
        aNewer: false,
        aFallbackAt: validStateEntry?.updatedAt ?? nowMs,
        bFallbackAt: validStateEntry?.updatedAt ?? nowMs,
        base,
        segments: [...segmentsByKey.values()],
      },
    );
    setCasinoBase(base);
    casino.set(merged);
    if (validStateEntry) markApplied(validStateEntry);
    markApplied(...validBaseEntries, ...validSegmentEntries);
  });

  const cardsEntries = others.filter(
    (entry) =>
      !entry.deleted &&
      (entry.key === "cards.state" || entry.key.startsWith("cards.meta.")),
  );
  await runStep("kaarten", cardsEntries, () => {
    if (cardsEntries.length === 0) return;
    const nowMs = trustedNowMs();
    const stateEntry = cardsEntries.find(
      (entry) => entry.key === "cards.state",
    );
    let validStateEntry: SyncEntry | undefined;
    if (stateEntry) {
      if (sanitizeGradeRevealState(stateEntry.value))
        validStateEntry = stateEntry;
      else markSkipped(stateEntry);
    }
    const validMetaEntries: SyncEntry[] = [];
    let meta = emptyCardsMeta();
    for (const entry of cardsEntries.filter((candidate) =>
      candidate.key.startsWith("cards.meta."),
    )) {
      if (!isValidCardsMetaShape(entry.value)) {
        markSkipped(entry);
        continue;
      }
      validMetaEntries.push(entry);
      meta = mergeCardsMetaSegments(
        meta,
        sanitizeCardsMetaSegment(entry.value),
        {
          now: nowMs,
          aNewer: false,
          aFallbackAt: entry.updatedAt,
          bFallbackAt: entry.updatedAt,
        },
      );
    }
    if (!validStateEntry && validMetaEntries.length === 0) return;
    const current = get(gradeRevealState);
    const merged = mergeGradeRevealStates(
      current,
      validStateEntry ? validStateEntry.value : current,
      {
        now: nowMs,
        aNewer: false,
        aFallbackAt: validStateEntry?.updatedAt ?? nowMs,
        bFallbackAt: validStateEntry?.updatedAt ?? nowMs,
        meta: { opens: meta.opens, removed: meta.removed },
      },
    );
    if (merged) {
      gradeRevealState.set(merged);
      if (validStateEntry) markApplied(validStateEntry);
      markApplied(...validMetaEntries);
    }
  });

  const letterScanEntry = singleValue("letterScan.state");
  await runStep("cijferlijst", letterScanEntry ? [letterScanEntry] : [], () => {
    if (!letterScanEntry) return;
    const safeLetterScan = Array.isArray(letterScanEntry.value)
      ? letterScanEntry.value.filter(
          (d): d is Record<string, unknown> =>
            !!d &&
            typeof d === "object" &&
            !Array.isArray(d) &&
            typeof (d as any).token === "string",
        )
      : null;
    if (
      !safeLetterScan ||
      safeLetterScan.length !== (letterScanEntry.value as unknown[]).length
    ) {
      markSkipped(letterScanEntry);
      return;
    }
    letterScan.set(safeLetterScan as any);
    try {
      localStorage.setItem("letter_grade_scan", JSON.stringify(safeLetterScan));
    } catch {
      // Blocked storage: the in-memory store still applies.
    }
    markApplied(letterScanEntry);
  });

  const aiEntry = singleValue("ai.state");
  await runStep("AI-instellingen", aiEntry ? [aiEntry] : [], async () => {
    if (!aiEntry) return;
    const aiState = aiEntry.value as AiConfig | null;
    if (!aiState || typeof aiState.model !== "string" || !aiState.model) {
      markSkipped(aiEntry);
      return;
    }
    // Never sync the API key: an empty key tells the store/backend to keep
    // the key that already exists on this device.
    await setAiConfig(
      "",
      aiState.base_url || "",
      aiState.model,
      aiState.enabled === true,
      aiState.provider,
      aiState.use_data_access !== false,
      aiState.ai_notes_ai_can_edit !== false,
      aiState.ai_notes_use_in_chats !== false,
    );
    markApplied(aiEntry);
  });

  const notesEntry = singleValue("notes.state");
  await runStep("notities", notesEntry ? [notesEntry] : [], async () => {
    if (!notesEntry) return;
    const notesState = notesEntry.value as AiNotes | null;
    if (!notesState || typeof notesState.content !== "string") {
      markSkipped(notesEntry);
      return;
    }
    const current = await getNotes();
    if (current.content !== notesState.content) {
      await saveNotes(notesState.content, current.revision);
    }
    markApplied(notesEntry);
  });

  const chatsEntry = singleValue("chats.state");
  await runStep("AI-gesprekken", chatsEntry ? [chatsEntry] : [], async () => {
    if (!chatsEntry) return;
    const chatsState = chatsEntry.value as ChatsPayload | null;
    if (!chatsState || !Array.isArray(chatsState.conversations)) {
      markSkipped(chatsEntry);
      return;
    }
    const localConversations = await dbListConversations();
    let hadInvalid = false;
    for (const item of chatsState.conversations) {
      const { conversation, messages } = item ?? ({} as any);
      if (!conversation || !Array.isArray(messages)) {
        hadInvalid = true;
        continue;
      }
      const local = localConversations.find((c) => c.id === conversation.id);
      if (!local || local.updated_at <= conversation.updated_at) {
        await dbPutConversation(conversation);
        for (const message of messages) await dbAddMessage(message);
      }
    }
    if (hadInvalid) markSkipped(chatsEntry);
    else markApplied(chatsEntry);
  });

  const calendarEntry = singleValue("calendar.overrides");
  await runStep(
    "agenda-aanpassingen",
    calendarEntry ? [calendarEntry] : [],
    () => {
      if (!calendarEntry) return;
      if (!isPlainObject(calendarEntry.value)) {
        markSkipped(calendarEntry);
        return;
      }
      writeJson(
        "calendar_overrides",
        compactCalendarOverrides(calendarEntry.value),
      );
      markApplied(calendarEntry);
    },
  );

  const gradesEntry = singleValue("grades.combinations");
  await runStep("cijfercombinaties", gradesEntry ? [gradesEntry] : [], () => {
    if (!gradesEntry) return;
    if (!isValidGradeCombinations(gradesEntry.value)) {
      markSkipped(gradesEntry);
      return;
    }
    saveCombinations(gradesEntry.value);
    markApplied(gradesEntry);
  });

  // Todos (opt-in category, including deletion tombstones).
  const todoCandidates = entries.filter((entry) => entry.category === "todos");
  const todoEntries = partitionTodoSyncEntries(todoCandidates);
  const validTodoEntries = todoEntries.filter((entry) => {
    if (syncEntryToTodo(entry)) return true;
    markSkipped(entry);
    return false;
  });
  for (const entry of todoCandidates) {
    if (!todoEntries.includes(entry)) markSkipped(entry);
  }
  await runStep("taken", validTodoEntries, async () => {
    if (validTodoEntries.length === 0) return;
    const todoNext = applySyncEntriesToTodos(
      getTodosSnapshot(),
      validTodoEntries,
    );
    await replaceTodosForSync(todoNext);
    markApplied(...validTodoEntries);
  });

  // Any entry not explicitly applied (unknown key, unsupported tombstone,
  // ignored value) must not save meta as if it were in local state.
  for (const entry of entries) {
    if (
      !failedKeys.has(entry.key) &&
      !skippedKeys.has(entry.key) &&
      !appliedKeys.has(entry.key)
    ) {
      skippedKeys.add(entry.key);
    }
  }

  return {
    ledgerConflicts,
    stockConflicts,
    skippedPlan,
    failedKeys,
    skippedKeys,
    failedSteps,
  };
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
  unreadable: boolean;
}> {
  const syncEvents = events.filter(
    (event) => isSyncEvent(event) && !!parseSyncChunk(event.Inhoud ?? ""),
  );
  const hasSyncData = events.some(
    (event) =>
      isSyncEvent(event) &&
      !parseSyncIndex(event.Inhoud) &&
      (event.Inhoud ?? "").trim().length > 0,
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
  return {
    doc: best,
    syncEvents,
    failedEncrypted,
    unreadable: !best && hasSyncData,
  };
}

interface SyncOrphanRecord {
  at: number;
  date: string;
  docIds: string[];
  contents: string[];
}

const SYNC_ORPHAN_MAX_RECORDS = 20;

function loadSyncOrphans(): SyncOrphanRecord[] {
  try {
    const raw = localStorage.getItem(SYNC_ORPHANS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { records?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.records))
      return [];
    const out: SyncOrphanRecord[] = [];
    for (const item of parsed.records) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      if (
        typeof r.at !== "number" ||
        !Number.isFinite(r.at) ||
        typeof r.date !== "string" ||
        !Array.isArray(r.docIds) ||
        !Array.isArray(r.contents)
      ) {
        continue;
      }
      const docIds = r.docIds.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
      const contents = r.contents.filter(
        (value): value is string => typeof value === "string",
      );
      if (docIds.length === 0 && contents.length === 0) continue;
      out.push({ at: r.at, date: r.date, docIds, contents });
    }
    return out.slice(-SYNC_ORPHAN_MAX_RECORDS);
  } catch {
    return [];
  }
}

function saveSyncOrphans(records: SyncOrphanRecord[]): void {
  try {
    if (records.length === 0) {
      localStorage.removeItem(SYNC_ORPHANS_KEY);
      return;
    }
    writeJson(SYNC_ORPHANS_KEY, {
      version: 1,
      records: records.slice(-SYNC_ORPHAN_MAX_RECORDS),
    });
  } catch {
    // Diagnostics/safety record only; storage failure must not block sync.
  }
}

/** Record an attempted chunk generation before creating its calendar events. */
function recordSyncOrphan(
  date: string,
  docId: string,
  contents: string[],
): void {
  const records = loadSyncOrphans().filter(
    (record) => !record.docIds.includes(docId),
  );
  records.push({
    at: Date.now(),
    date,
    docIds: [docId],
    contents: [...contents],
  });
  saveSyncOrphans(records);
}

function forgetSyncOrphanDocId(docId: string): void {
  const records = loadSyncOrphans();
  const kept = records.filter((record) => !record.docIds.includes(docId));
  if (kept.length !== records.length) saveSyncOrphans(kept);
}

function orphanMatchesEvent(
  event: CalendarEvent,
  records: readonly SyncOrphanRecord[],
): boolean {
  const inhoud = event.Inhoud ?? "";
  if (!inhoud) return false;
  const chunk = parseSyncChunk(inhoud);
  return records.some(
    (record) =>
      record.contents.includes(inhoud) ||
      (!!chunk && record.docIds.includes(chunk.docId)),
  );
}

async function deleteOrphanEvents(
  events: CalendarEvent[],
): Promise<Set<string>> {
  const failed = new Set<string>();
  for (const event of events) {
    const key = event.Inhoud ?? "";
    const url = selfUrlOf(event);
    if (!url) {
      failed.add(key);
      continue;
    }
    try {
      await calendarApi.deleteCalendarEvent(url);
    } catch {
      failed.add(key);
    }
  }
  return failed;
}

function pruneSyncOrphanRecords(
  date: string,
  events: readonly CalendarEvent[],
  failedContents: ReadonlySet<string>,
  validDocIds: ReadonlySet<string>,
): void {
  const records = loadSyncOrphans();
  const kept: SyncOrphanRecord[] = [];
  for (const record of records) {
    if (record.docIds.some((id) => validDocIds.has(id))) continue;
    if (record.date !== date) {
      kept.push(record);
      continue;
    }
    const matching = events.filter((event) =>
      orphanMatchesEvent(event, [record]),
    );
    if (matching.some((event) => failedContents.has(event.Inhoud ?? ""))) {
      kept.push(record);
    }
    // Otherwise the chunks were deleted successfully or are no longer on the
    // server: the record has served its purpose.
  }
  const before = JSON.stringify(records);
  if (JSON.stringify(kept) !== before) saveSyncOrphans(kept);
}

async function resolveRemoteDoc(
  events: CalendarEvent[],
  date: string,
  allowPrune: boolean = true,
): Promise<{ doc: SyncDoc | null; syncEvents: CalendarEvent[] }> {
  const records = loadSyncOrphans();
  const decoded = await decodeRemoteEventSet(events);
  if (decoded.failedEncrypted) throw new Error(WRONG_PASSWORD_ERROR);

  if (decoded.doc) {
    const validDocId = decoded.doc.docId;
    const orphanEvents = events.filter(
      (event) =>
        isSyncEvent(event) &&
        !parseSyncIndex(event.Inhoud) &&
        orphanMatchesEvent(event, records) &&
        parseSyncChunk(event.Inhoud ?? "")?.docId !== validDocId,
    );
    const failedContents =
      orphanEvents.length > 0
        ? await deleteOrphanEvents(orphanEvents)
        : new Set<string>();
    if (allowPrune) {
      pruneSyncOrphanRecords(
        date,
        events,
        failedContents,
        new Set([validDocId]),
      );
    }
    return { doc: decoded.doc, syncEvents: decoded.syncEvents };
  }

  const syncChunkLike = events.filter(
    (event) =>
      isSyncEvent(event) &&
      !parseSyncIndex(event.Inhoud) &&
      (event.Inhoud ?? "").trim().length > 0,
  );
  const orphanEvents = syncChunkLike.filter((event) =>
    orphanMatchesEvent(event, records),
  );
  const remaining = syncChunkLike.filter(
    (event) => !orphanMatchesEvent(event, records),
  );
  const failedContents =
    orphanEvents.length > 0
      ? await deleteOrphanEvents(orphanEvents)
      : new Set<string>();
  if (allowPrune) {
    pruneSyncOrphanRecords(date, events, failedContents, new Set());
  }
  if (remaining.length > 0) throw new Error(UNREADABLE_REMOTE_ERROR);
  return {
    doc: null,
    syncEvents: orphanEvents.filter(
      (event) =>
        failedContents.has(event.Inhoud ?? "") &&
        isSyncEvent(event) &&
        !!parseSyncChunk(event.Inhoud ?? ""),
    ),
  };
}

const WRONG_PASSWORD_ERROR =
  "Sync-wachtwoord onjuist of het versleutelde document is onvolledig. Er is niets overschreven.";
const UNREADABLE_REMOTE_ERROR =
  "Het sync-document op de agenda is onleesbaar of onvolledig. Er is niets overschreven; controleer de Friday Sync-afspraken op de gekozen datum.";

async function readRemoteDoc(
  personId: number,
  settings: SyncSettings,
  prefetched?: { date: string; events: CalendarEvent[] } | null,
): Promise<{ doc: SyncDoc | null; events: CalendarEvent[] }> {
  // The index read often already returned the whole day's events because the
  // backend truncates datetime queries to dates. Reuse that day when it is
  // the remote document date (avoids the double full-day read of the audit).
  if (prefetched && prefetched.date === settings.date) {
    const attempt = await resolveRemoteDoc(
      prefetched.events,
      settings.date,
      false,
    );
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
  const resolved = await resolveRemoteDoc(events, settings.date);
  return { doc: resolved.doc, events: resolved.syncEvents };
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
    const attemptDocId = `${doc.docId}-${attempt}`;
    chunks = await encodeSyncDoc(
      { ...doc, docId: attemptDocId },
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
    // Persist before creating anything: a server-accepted create whose
    // response is lost (or a crash) must not look like foreign corruption on
    // the next sync.
    recordSyncOrphan(settings.date, attemptDocId, chunks);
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
      forgetSyncOrphanDocId(attemptDocId);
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

function ledgerEntriesFromMaps(
  maps: ReadonlyArray<ReadonlyMap<string, SyncEntry>>,
): LedgerEntry[] {
  const all: LedgerEntry[] = [];
  for (const map of maps) {
    for (const [key, entry] of map) {
      if (
        key.startsWith("xp.ledger.") &&
        !entry.deleted &&
        Array.isArray(entry.value)
      ) {
        all.push(...(entry.value as LedgerEntry[]));
      }
    }
  }
  return mergeLedgers([], all).entries;
}

function friendTombstonesFromMaps(
  maps: ReadonlyArray<ReadonlyMap<string, SyncEntry>>,
): Record<string, number> {
  const values: Array<Record<string, number> | undefined> = [];
  for (const map of maps) {
    const entry = map.get("friends.tombstones");
    if (
      entry &&
      !entry.deleted &&
      entry.value &&
      typeof entry.value === "object"
    )
      values.push(entry.value as Record<string, number>);
  }
  return unionTombstones(...values);
}

function cardsMetaFromMaps(
  maps: ReadonlyArray<ReadonlyMap<string, SyncEntry>>,
  now: number,
): CardsMetaSegment {
  let acc = emptyCardsMeta();
  const [localMap, remoteMap] = maps;
  const keys = new Set<string>();
  for (const map of maps) {
    for (const key of map.keys())
      if (key.startsWith("cards.meta.")) keys.add(key);
  }
  for (const key of [...keys].sort()) {
    const le = localMap?.get(key);
    const re = remoteMap?.get(key);
    const lv =
      le && !le.deleted ? sanitizeCardsMetaSegment(le.value) : emptyCardsMeta();
    const rv =
      re && !re.deleted ? sanitizeCardsMetaSegment(re.value) : emptyCardsMeta();
    const seg = mergeCardsMetaSegments(lv, rv, {
      now,
      aNewer: le && re ? entryNewer(le, re) : true,
      aFallbackAt: le?.updatedAt ?? 0,
      bFallbackAt: re?.updatedAt ?? 0,
    });
    acc = mergeCardsMetaSegments(acc, seg, {
      now,
      aNewer: true,
      aFallbackAt: 0,
      bFallbackAt: 0,
    });
  }
  return acc;
}

function casinoBaseFromMaps(
  maps: ReadonlyArray<ReadonlyMap<string, SyncEntry>>,
  now: number,
): CasinoBase {
  const [localMap, remoteMap] = maps;
  const le = localMap?.get("casino.base");
  const re = remoteMap?.get("casino.base");
  const lv =
    le && !le.deleted ? sanitizeCasinoBase(le.value) : emptyCasinoBase();
  const rv =
    re && !re.deleted ? sanitizeCasinoBase(re.value) : emptyCasinoBase();
  return mergeCasinoBases(lv, rv, {
    now,
    aNewer: le && re ? entryNewer(le, re) : true,
    aFallbackAt: le?.updatedAt ?? 0,
    bFallbackAt: re?.updatedAt ?? 0,
  });
}

function casinoSegmentsFromMaps(
  maps: ReadonlyArray<ReadonlyMap<string, SyncEntry>>,
  now: number,
): CasinoSegment[] {
  const [localMap, remoteMap] = maps;
  const keys = new Set<string>();
  for (const map of maps) {
    for (const key of map.keys())
      if (key.startsWith("casino.stats.")) keys.add(key);
  }
  const out: CasinoSegment[] = [];
  for (const key of [...keys].sort()) {
    const device = key.slice("casino.stats.".length);
    const le = localMap?.get(key);
    const re = remoteMap?.get(key);
    if ((!le || le.deleted) && (!re || re.deleted)) continue;
    if (le && !le.deleted && re && !re.deleted) {
      out.push(
        mergeCasinoSegmentsForKey(
          le.value,
          re.value,
          {
            now,
            aNewer: entryNewer(le, re),
            aFallbackAt: le.updatedAt,
            bFallbackAt: re.updatedAt,
          },
          device,
        ),
      );
    } else {
      out.push(
        sanitizeCasinoSegment(le && !le.deleted ? le.value : re?.value, device),
      );
    }
  }
  return out;
}

function syncJoinFor(key: string): MergeJoinFn | undefined {
  if (key === "friends.state") {
    return (a, b, ctx) =>
      mergeFriendsStates(a, b, {
        ...ctx,
        tombstones: friendTombstonesFromMaps([
          ctx.localEntries,
          ctx.remoteEntries,
        ]),
      }) ?? undefined;
  }
  if (key === "quests.state") {
    return (a, b, ctx) => {
      const merged = mergeQuestStates(a, b, { ...ctx, xp: 0 });
      const ledger = ledgerEntriesFromMaps([
        ctx.localEntries,
        ctx.remoteEntries,
      ]);
      return { ...merged, xp: ledgerWallet(ledger, merged.season) };
    };
  }
  if (key === "cards.state") {
    return (a, b, ctx) => {
      const meta = cardsMetaFromMaps(
        [ctx.localEntries, ctx.remoteEntries],
        ctx.now,
      );
      return (
        mergeGradeRevealStates(a, b, {
          ...ctx,
          meta: { opens: meta.opens, removed: meta.removed },
        }) ?? undefined
      );
    };
  }
  if (key === "casino.state") {
    return (a, b, ctx) => {
      const base = casinoBaseFromMaps(
        [ctx.localEntries, ctx.remoteEntries],
        ctx.now,
      );
      const segments = casinoSegmentsFromMaps(
        [ctx.localEntries, ctx.remoteEntries],
        ctx.now,
      );
      return mergeCasinoStates(a, b, { ...ctx, base, segments });
    };
  }
  if (key === "friends.tombstones") {
    return (a, b, ctx) =>
      pruneBlobTombstones(
        unionTombstones(
          a as Record<string, number> | undefined,
          b as Record<string, number> | undefined,
        ),
        ctx.now,
      );
  }
  if (key === "casino.base") {
    return (a, b, ctx) => mergeCasinoBases(a, b, ctx);
  }
  if (key.startsWith("cards.meta.")) {
    return (a, b, ctx) => mergeCardsMetaSegments(a, b, ctx);
  }
  if (key.startsWith("casino.stats.")) {
    const device = key.slice("casino.stats.".length);
    return (a, b, ctx) => mergeCasinoSegmentsForKey(a, b, ctx, device);
  }
  return undefined;
}

let consecutiveFailures = 0;

async function executeSync(
  personId: number,
  direction: "both" | "push" | "pull",
  trigger: SyncLogTrigger,
): Promise<SyncResult> {
  noteSyncTriggerRunStarted();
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
  const startedAt = Date.now();
  const logDeviceId = shortDeviceId(loadSyncSettings().deviceId);
  let leaseHeld = false;
  let logged = false;
  let docFound = false;
  let sentEntries: SyncEntry[] = [];
  let receivedEntries: SyncEntry[] = [];
  let failedSteps: string[] = [];
  const recordLog = (steps: string[]) => {
    if (logged) return;
    logged = true;
    appendSyncLogRun({
      at: startedAt,
      trigger,
      direction,
      docFound,
      sent: groupSyncKeys(sentEntries),
      received: groupSyncKeys(receivedEntries),
      failedSteps: steps,
      deviceId: logDeviceId,
      appVersion: APP_VERSION,
    });
  };
  let pushedEntries: SyncEntry[] = [];
  let appliedEntries: SyncEntry[] = [];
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
    docFound = remoteDoc != null;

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
        { now, joinFor: syncJoinFor, meta },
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
      if (pushed > 0) pushedEntries = merged;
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
    let failedKeys = new Set<string>();
    let skippedKeys = new Set<string>();
    failedSteps = [];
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
      const applied = await withSyncTriggersSuppressed(() =>
        applyEntries(entriesToApply),
      );
      ledgerConflicts = applied.ledgerConflicts;
      stockConflicts = applied.stockConflicts;
      skippedPlan = applied.skippedPlan;
      failedKeys = applied.failedKeys;
      skippedKeys = applied.skippedKeys;
      failedSteps = applied.failedSteps;
      conflicts += ledgerConflicts + stockConflicts;
    }

    // Save meta only for values that are really in local state. A remote entry
    // that was not applied (disabled category, failed or ignored value) must
    // not make the local value look like a user edit on the next run.
    const fromRemoteKeys = new Set(fromRemote.map((entry) => entry.key));
    const notAppliedKeys = new Set([...failedKeys, ...skippedKeys]);
    const appliedEntriesList = entriesToApply.filter(
      (entry) => !notAppliedKeys.has(entry.key),
    );
    const appliedRemoteKeys = new Set(
      appliedEntriesList.map((entry) => entry.key),
    );
    appliedEntries = appliedEntriesList;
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
    await withSyncTriggersSuppressed(async () => {
      if (local.droppedPlanIds.length > 0) {
        try {
          const dropped = new Set(local.droppedPlanIds);
          const current = await getAllAiScheduleItems();
          const kept = current.filter((item) => !dropped.has(item.id));
          if (kept.length !== current.length)
            await replaceAiScheduleItems(kept);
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
    });
    saveMeta(nextMeta);

    const result: SyncResult = {
      pulled: fromRemote.length,
      pushed,
      conflicts,
      entries: merged.length,
      ...(failedSteps.length > 0 ? { failedSteps } : {}),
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
    clearSyncTriggerBackoff();
    // Persist the run log before publishing the ok status: SyncLogCard
    // reloads localStorage when syncStatus.state changes to "ok".
    sentEntries = pushedEntries;
    receivedEntries = appliedEntries;
    recordLog(failedSteps);
    syncStatus.set({
      state: "ok",
      message: `${
        pushed > 0
          ? `Bijgewerkt: ${result.pulled} ontvangen, sync-document van ${pushed} blokken opgeslagen.`
          : unchanged
            ? "Alles is al up-to-date."
            : `Bijgewerkt: ${result.pulled} ontvangen.`
      }${conflicts > 0 ? ` ${conflicts} item(s) overschreven op basis van de nieuwste wijziging.` : ""}${
        failedSteps.length > 0
          ? ` Niet toegepast: ${failedSteps.join(", ")}.`
          : ""
      }`,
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
      await withSyncTriggersSuppressed(() => {
        window.dispatchEvent(new CustomEvent(SYNC_DB_KEY));
        window.dispatchEvent(new CustomEvent("friday:ai-schedule-changed"));
      });
    }
    return result;
  } catch (err) {
    const info = classifySyncError(err);
    recordLog(
      failedSteps.includes(info.kind)
        ? failedSteps
        : [...failedSteps, info.kind],
    );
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
    if (failedSettings.enabled) {
      noteSyncTriggerFailure(info.retryable ? retryDelayMs : null);
    }
    throw err;
  } finally {
    if (leaseHeld) releaseSyncLease();
  }
}

/** Pull remote changes, merge, apply and push the merged document. */
export async function runSync(
  personId: number,
  opts: { direction?: "both" | "push" | "pull"; trigger?: SyncLogTrigger } = {},
): Promise<SyncResult> {
  const direction = opts.direction ?? "both";
  const trigger = opts.trigger ?? getLastSyncTriggerReason() ?? "manual";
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
  const task = executeSync(personId, direction, trigger);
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

async function autoSyncOnce(
  personId: number,
  trigger: SyncLogTrigger = "auto",
): Promise<void> {
  if (lastPerson !== personId) return;
  if (!autoSyncAllowed()) return;
  try {
    await runSync(personId, { trigger });
  } catch {
    // syncStatus carries the mapped Dutch error; triggers armed the retry.
  }
}

/** Debounced auto-sync after login/resume, plus a slow periodic backstop. */
export function scheduleAutoSync(personId: number | null): void {
  if (personId == null) return;
  lastPerson = personId;
  startSyncTriggers({
    personId,
    run: (reason) => autoSyncOnce(personId, reason),
    canRun: () => autoSyncAllowed(),
    getLastSyncAt: () => loadSyncSettings().lastSyncAt,
  });
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    if (lastPerson == null) return;
    void autoSyncOnce(lastPerson, "auto");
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
      if (isSyncTriggerBackoffActive()) return;
      void autoSyncOnce(lastPerson, "auto");
    }, 10 * 60_000);
  }
  if (typeof window !== "undefined" && !onlineListener) {
    onlineListener = () => {
      if (lastPerson == null) return;
      clearSyncTriggerBackoff();
      if (autoTimer) clearTimeout(autoTimer);
      autoTimer = setTimeout(() => {
        if (lastPerson != null) void autoSyncOnce(lastPerson, "auto");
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
  stopSyncTriggers();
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
