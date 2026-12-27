/**
 * Offline-opslag voor Friday.
 *
 * Elke succesvolle leesactie (cijfers, agenda, berichten, opdrachten, ...)
 * wordt automatisch bewaard in IndexedDB. Lukt een leesactie niet — geen
 * internet, Magister is down of de school blokkeert tijdelijk — dan krijg je
 * de laatst bewaarde kopie terug, zodat alles geladen blijft.
 *
 * Eén instelling (`offlineStorage`, standaard aan) schakelt dit voor de héle
 * app in of uit. Uitzetten wist de opgeslagen kopie.
 *
 * Bewust een aparte database naast `cache.ts`: die cache heeft een TTL en is
 * bedoeld voor snelheid; deze opslag is bedoeld als vangnet en verloopt nooit.
 */

import { openDB, type IDBPDatabase } from "idb";
import { get, writable } from "svelte/store";
import { logWarn } from "./logger.ts";
import { SERVER_UNREACHABLE_MESSAGE, WebApiError } from "./backend.ts";
import { isWebServerDown } from "./web-circuit.ts";
import { isDemoMode } from "./demo-mode.ts";
import { activeProvider } from "./provider.ts";

/** Somtoday v1 has no offline save: every offline wrapper stays live-only. */
function offlineDisabledForProvider(): boolean {
  return get(activeProvider) === "somtoday";
}
import {
  ASSIGNMENT_DAYS_BACK,
  CALENDAR_DAYS_BACK,
  isConnectivityFailure as isConnectivityError,
  MAX_OFFLINE_FILE_BYTES,
  MAX_OFFLINE_FILES_BYTES,
  shiftDay,
  todayIso,
} from "./offline-policy.ts";

const DB_NAME = "friday-offline";
const DB_VERSION = 2;
const KV = "kv"; // key -> { data, savedAt }
const ITEMS = "items"; // `${kind}:${pid}:${id}` -> { date, data, savedAt }
const FILES = "files"; // url -> { blob, name, savedAt, size, owner, lastUsedAt }

// Bewaarbeleid staat in offline-policy.ts; hier alleen re-exports voor de
// bestaande aanroepers (api.ts, offline-sync.ts, tests).
export {
  ASSIGNMENT_DETAIL_LIMIT,
  ASSIGNMENT_DAYS_BACK,
  ASSIGNMENT_DAYS_AHEAD,
  ATTACHMENTS_PER_SYNC,
  CALENDAR_DAYS_AHEAD,
  CALENDAR_DAYS_BACK,
  MAX_CONSECUTIVE_CONNECTIVITY_FAILURES,
  MAX_OFFLINE_FILE_BYTES,
  MAX_OFFLINE_FILES_BYTES,
  MESSAGE_DETAIL_LIMIT,
  MESSAGE_LIST_LIMIT,
  MIN_SYNC_INTERVAL_MS,
  SYNC_MAX_ATTEMPTS,
  SYNC_RETRY_COOLDOWN_MS,
} from "./offline-policy.ts";
export type {
  AssignmentForDetails,
  AttachmentPrefetchAction,
  AttachmentPrefetchStatus,
} from "./offline-policy.ts";
/** Compatibiliteitsnaam: het beleid heet nu `isConnectivityFailure`. */
export { isConnectivityError };

/** Hoe lang we op een live antwoord wachten als er een bewaarde kopie is. */
export const LIVE_TIMEOUT_MS = 15_000;
/** Na een schrijfactie lezen we kort live-first (force refresh na opslaan). */
const POST_WRITE_LIVE_FIRST_MS = 3_000;
/** Na het sluiten van de breaker verversen pagina's met live-first lezingen. */
const RECOVERY_LIVE_FIRST_MS = 5_000;

interface KvEntry<T = unknown> {
  data: T;
  savedAt: number;
}
interface ItemEntry<T = unknown> {
  date: string; // YYYY-MM-DD
  data: T;
  savedAt: number;
}
interface FileEntry {
  blob: Blob;
  name: string;
  savedAt: number;
  size: number;
  /** Bv. `assignment:123` of `message:456`; leeg voor losse downloads. */
  owner?: string;
  /** Laatst gelezen (LRU); oudere bestanden worden als eerste opgeruimd. */
  lastUsedAt?: number;
}

let enabled = true;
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

function getDb(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      async upgrade(db, oldVersion, _newVersion, tx) {
        for (const name of [KV, ITEMS, FILES]) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
        }
        // v2: LRU metadata for attachments (owner + lastUsedAt).
        const files = tx.objectStore(FILES);
        if (!files.indexNames.contains("lastUsedAt")) {
          files.createIndex("lastUsedAt", "lastUsedAt");
        }
        if (!files.indexNames.contains("owner")) {
          files.createIndex("owner", "owner");
        }
        if (oldVersion > 0 && oldVersion < 2) {
          let cursor = await files.openCursor();
          while (cursor) {
            const value = cursor.value as Partial<FileEntry>;
            await cursor.update({
              ...value,
              owner: value.owner ?? "",
              lastUsedAt: value.lastUsedAt ?? value.savedAt ?? 0,
            } as FileEntry);
            cursor = await cursor.continue();
          }
        }
      },
    });
  }
  return dbPromise;
}

// ─── Status voor de UI ──────────────────────────────────────────────

export interface OfflineStatus {
  /** true zodra we door een storing/offline bewaarde gegevens tonen. */
  stale: boolean;
  /** Tijdstip (ms) van de oudste bewaarde kopie die we recent toonden. */
  savedAt: number | null;
  /** Per sectie (calendar, assignments, messages, ...) de laatst getoonde
   * bewaarde versie. De banner gebruikt de waarde van de huidige pagina. */
  pages: Record<string, number>;
  /** Tijdstip (ms) van de laatste complete opslagronde. */
  lastSyncAt: number | null;
}

export const offlineStatus = writable<OfflineStatus>({
  stale: false,
  savedAt: null,
  pages: {},
  lastSyncAt: null,
});

/** Sectienaam voor de per-pagina "laatst bijgewerkt"-tijd. */
export function offlineSectionForKey(key: string): string {
  const section = key.split(":")[0] ?? "";
  if (section.startsWith("calendar")) return "calendar";
  if (section.startsWith("assignment")) return "assignments";
  if (section.startsWith("message")) return "messages";
  if (
    section === "grades" ||
    section === "gradeinfo" ||
    section === "gradeinfo-bulk" ||
    section === "recent-grades" ||
    section === "schoolyears"
  )
    return "grades";
  if (
    section === "profile" ||
    section === "addresses_v2" ||
    section === "career" ||
    section === "authorization" ||
    section === "answers" ||
    section === "photo" ||
    section === "account" ||
    section === "personId"
  )
    return "profile";
  if (
    section === "activities" ||
    section === "activity" ||
    section === "studiewijzers" ||
    section === "studiewijzer" ||
    section === "studiewijzer-onderdeel" ||
    section === "bronnen" ||
    section === "bron-sources" ||
    section === "leermiddelen"
  )
    return "school";
  return section || "overig";
}

function recordPage(section: string, savedAt: number) {
  offlineStatus.update((s) => ({
    ...s,
    pages: { ...s.pages, [section]: savedAt },
  }));
}

function markStale(savedAt: number, section?: string) {
  offlineStatus.update((s) => ({
    ...s,
    stale: true,
    savedAt: s.stale && s.savedAt ? Math.min(s.savedAt, savedAt) : savedAt,
    pages: section ? { ...s.pages, [section]: savedAt } : s.pages,
  }));
}

function markLive(section?: string) {
  offlineStatus.update((s) => {
    if (section) {
      const pages = { ...s.pages };
      delete pages[section];
      return { ...s, stale: false, savedAt: null, pages };
    }
    return { ...s, stale: false, savedAt: null, pages: {} };
  });
}

export function setLastSyncAt(ts: number) {
  offlineStatus.update((s) => ({ ...s, lastSyncAt: ts }));
  if (enabled) void kvPut("meta:lastSyncAt", ts);
}

/** Staat er al een bewaarde kopie onder deze sleutel? */
export async function hasStored(key: string): Promise<boolean> {
  return (await kvGet(key)) !== null;
}

export async function loadLastSyncAt(): Promise<number | null> {
  const hit = await kvGet<number>("meta:lastSyncAt");
  if (hit) offlineStatus.update((s) => ({ ...s, lastSyncAt: hit.data }));
  return hit?.data ?? null;
}

/** Uitkomst van de laatste opslagronde, voor de melding in Instellingen. */
export interface OfflineLastRun {
  at: number;
  done: number;
  failed: string[];
  offline: boolean;
}

export async function saveLastRun(run: OfflineLastRun): Promise<void> {
  if (!enabled) return;
  await kvPut("meta:lastRun", run);
}

export async function loadLastRun(): Promise<OfflineLastRun | null> {
  if (!enabled) return null;
  const hit = await kvGet<OfflineLastRun>("meta:lastRun");
  if (!hit?.data || typeof hit.data.at !== "number") return null;
  return {
    at: hit.data.at,
    done: typeof hit.data.done === "number" ? hit.data.done : 0,
    failed: Array.isArray(hit.data.failed)
      ? hit.data.failed.filter((f): f is string => typeof f === "string")
      : [],
    offline: hit.data.offline === true,
  };
}

// ─── Aan/uit ────────────────────────────────────────────────────────

export function setOfflineEnabled(on: boolean) {
  enabled = on;
}

export function isOfflineEnabled(): boolean {
  return enabled;
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

// ─── Lage laag: key/value ───────────────────────────────────────────

async function kvGet<T>(key: string): Promise<KvEntry<T> | null> {
  try {
    const db = await getDb();
    const hit = (await db.get(KV, key)) as KvEntry<T> | undefined;
    return hit && typeof hit.savedAt === "number" ? hit : null;
  } catch (e) {
    logWarn("Offline", `read failed for "${key}"`, e);
    return null;
  }
}

async function putKvEntry<T>(key: string, data: T): Promise<void> {
  const db = await getDb();
  await db.put(KV, { data, savedAt: Date.now() } satisfies KvEntry<T>, key);
}

async function kvPut<T>(key: string, data: T): Promise<boolean> {
  if (offlineDisabledForProvider()) return false;
  try {
    await putKvEntry(key, data);
    offlineStorageState.update((s) =>
      s.full ? { ...s, full: false, message: null } : s,
    );
    return true;
  } catch (e) {
    logWarn("Offline", `write failed for "${key}"`, e);
    if (!isQuotaExceededError(e)) return false;
    markStorageFull("Opslag vol — oude offline-gegevens worden opgeruimd.");
    try {
      await pruneOfflineOnce();
      await putKvEntry(key, data);
      markStorageFull(null);
      return true;
    } catch (retryError) {
      logWarn(
        "Offline",
        `write still failed after pruning "${key}"`,
        retryError,
      );
      markStorageFull("Opslag vol — minder offline-gegevens worden bewaard.");
      return false;
    }
  }
}

async function kvDelete(key: string): Promise<boolean> {
  try {
    const db = await getDb();
    await db.delete(KV, key);
    return true;
  } catch (e) {
    logWarn("Offline", `delete failed for "${key}"`, e);
    return false;
  }
}

/**
 * Zelf-link van een bewaard item (`Links[Rel=Self].Href` of `links.self.href`).
 * Nodig om het detail (`assignment:<url>`, `message:<url>`) mee op te ruimen
 * wanneer het lijst-item verdwijnt.
 */
function selfHref(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  const links = rec["Links"] ?? rec["links"];
  if (Array.isArray(links)) {
    for (const raw of links) {
      if (!raw || typeof raw !== "object") continue;
      const link = raw as Record<string, unknown>;
      const rel = link["Rel"] ?? link["rel"];
      const href = link["Href"] ?? link["href"];
      if (rel === "Self" && typeof href === "string" && href) return href;
    }
    return null;
  }
  if (links && typeof links === "object") {
    const self = (links as Record<string, unknown>)["self"] as
      Record<string, unknown> | undefined;
    if (typeof self?.["href"] === "string") return self["href"] as string;
  }
  return null;
}

/** Verwijder het bewaarde detail dat bij een opgeruimd lijst-item hoorde. */
async function deleteStoredDetailsFor(
  kind: string,
  data: unknown,
): Promise<void> {
  const href = selfHref(data);
  if (!href) return;
  if (kind === "assignments") await kvDelete(`assignment:${href}`);
  else if (kind === "messages") await kvDelete(`message:${href}`);
}

/** Wacht op `p`, maar hooguit `ms`; ruimt de timer altijd op. */
function raceWithTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error("offline-timeout")), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

// ─── withOffline: live, anders bewaard ──────────────────────────────

export interface OfflineOptions<T> {
  /** Voeg een nieuw live resultaat samen met de bewaarde kopie. */
  merge?: (old: T, fresh: T) => T;
  /** Bewaar het resultaat niet (bv. zoekopdrachten). */
  skipStore?: boolean;
  /** Een "leeg" live antwoord telt niet als beter dan een bewaarde kopie. */
  isEmpty?: (v: T) => boolean;
  /**
   * Lees eerst live en wacht daarop (force refresh, na een schrijfactie of
   * voor kritieke gegevens). Zonder deze vlag tonen we een bewaarde kopie
   * meteen en verversen we die op de achtergrond.
   */
  liveFirst?: boolean;
}

let liveFirstDepth = 0;
let liveFirstUntil = 0;

/** Forceer binnen deze async aanroep live-first lezingen (cacheRefresh). */
export async function withLiveFirst<T>(fn: () => Promise<T>): Promise<T> {
  liveFirstDepth++;
  try {
    return await fn();
  } finally {
    liveFirstDepth--;
  }
}

/** Na een geslaagde schrijfactie: lees kort live-first, zodat de wijziging
 * meteen zichtbaar is en niet uit een oude bewaarde kopie komt. */
export function noteServerWrite(): void {
  liveFirstUntil = Date.now() + POST_WRITE_LIVE_FIRST_MS;
}

/** Na het sluiten van de breaker: ververs pagina's met live-first lezingen. */
export function noteServerRecovered(): void {
  liveFirstUntil = Date.now() + RECOVERY_LIVE_FIRST_MS;
}

function wantsLiveFirst<T>(opts: OfflineOptions<T>): boolean {
  return (
    opts.liveFirst === true || liveFirstDepth > 0 || Date.now() < liveFirstUntil
  );
}

/** Uitkomst van een leesactie: inclusief of het een bewaarde kopie is. */
export interface OfflineResult<T> {
  data: T;
  /**
   * True als live echt mislukte (offline, open breaker, time-out). Bij gewone
   * stale-while-revalidate is dit false: de kopie is dan een snelle start en
   * wordt op de achtergrond ververst.
   */
  stale: boolean;
  /** Tijdstip van de getoonde bewaarde kopie; null bij live data. */
  savedAt: number | null;
  /** Fout die tot de terugval leidde; null bij live/SWR. */
  error: unknown;
  /**
   * False als een bereik-lezing maar een deel van de lijst opleverde (web:
   * paginanummer k faalde). Zulke resultaten mogen nooit opruimen.
   */
  complete?: boolean;
}

const LIVE_RESULT = <T>(data: T): OfflineResult<T> => ({
  data,
  stale: false,
  savedAt: null,
  error: null,
});

/** Eén achtergrond-refresh per sleutel; nooit meerdere tegelijk. */
const revalidating = new Map<string, Promise<void>>();

async function saveFresh<T>(
  key: string,
  fresh: T,
  stored: KvEntry<T> | null,
  opts: OfflineOptions<T>,
): Promise<T> {
  if (opts.skipStore) return fresh;
  if (opts.isEmpty?.(fresh) && stored && !opts.isEmpty(stored.data)) {
    // Live antwoord is leeg terwijl we eerder wel iets hadden: bewaar
    // de oude kopie, maar toon wat live is (kan legitiem leeg zijn).
    return fresh;
  }
  const merged = opts.merge && stored ? opts.merge(stored.data, fresh) : fresh;
  await kvPut(key, merged);
  return merged;
}

function revalidateKey<T>(
  key: string,
  fetcher: () => Promise<T>,
  stored: KvEntry<T>,
  opts: OfflineOptions<T>,
  section: string,
): void {
  if (revalidating.has(key)) return;
  const task = (async () => {
    try {
      const fresh = await fetcher();
      await saveFresh(key, fresh, stored, opts);
      markLive(section);
    } catch (e) {
      if (isConnectivityError(e)) markStale(stored.savedAt, section);
      else logWarn("Offline", `background refresh failed for "${key}"`, e);
    }
  })().finally(() => revalidating.delete(key));
  revalidating.set(key, task);
}

/**
 * Voer `fetcher` uit. Lukt het: bewaar het resultaat en geef het terug.
 *
 * Standaard stale-while-revalidate zodra er een kopie is: de kopie komt
 * meteen terug en wordt op de achtergrond ververst. `liveFirst` wacht op
 * live (force refresh, na een schrijfactie of voor kritieke gegevens).
 * Bij een open breaker of browser-offline komt de kopie meteen terug zonder
 * de fetcher aan te roepen. Zonder kopie wordt de fout doorgegeven.
 */
export async function withOfflineMeta<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: OfflineOptions<T> = {},
): Promise<OfflineResult<T>> {
  // Demo and Somtoday: no offline copy and no real IndexedDB. The demo
  // backend keeps everything in memory; Somtoday v1 is read-only live data.
  if (!enabled || isDemoMode() || offlineDisabledForProvider())
    return LIVE_RESULT(await fetcher());

  const stored = await kvGet<T>(key);
  const section = offlineSectionForKey(key);

  // Geen verbinding volgens het apparaat of de server ligt eruit: meteen de
  // kopie, niet wachten op retries of time-outs.
  if (stored && (isBrowserOffline() || isWebServerDown())) {
    markStale(stored.savedAt, section);
    return {
      data: stored.data,
      stale: true,
      savedAt: stored.savedAt,
      error: isBrowserOffline()
        ? new Error("offline")
        : new WebApiError(503, SERVER_UNREACHABLE_MESSAGE),
    };
  }

  if (!stored && isWebServerDown()) {
    throw new WebApiError(503, SERVER_UNREACHABLE_MESSAGE);
  }

  // Snelle weergave: bewaarde kopie meteen, live op de achtergrond.
  if (stored && !wantsLiveFirst(opts)) {
    recordPage(section, stored.savedAt);
    revalidateKey(key, fetcher, stored, opts, section);
    return {
      data: stored.data,
      stale: false,
      savedAt: stored.savedAt,
      error: null,
    };
  }

  const live = fetcher().then(async (fresh) => {
    const out = await saveFresh(key, fresh, stored, opts);
    markLive(section);
    return out;
  });
  live.catch(() => {}); // fouten worden hieronder afgehandeld; nooit "unhandled"

  try {
    if (!stored) return LIVE_RESULT(await live);
    // Er is een kopie: wacht beperkt op live, daarna de kopie tonen. De
    // lopende aanvraag schrijft zichzelf alsnog weg als hij slaagt.
    return LIVE_RESULT(await raceWithTimeout(live, LIVE_TIMEOUT_MS));
  } catch (e) {
    if (stored) {
      logWarn("Offline", `using saved copy for "${key}"`, e);
      markStale(stored.savedAt, section);
      return {
        data: stored.data,
        stale: true,
        savedAt: stored.savedAt,
        error: e,
      };
    }
    throw e;
  }
}

/**
 * Zoals `withOffline`, maar geeft ook terug of de bewaarde kopie is gebruikt.
 * Bestaande aanroepers blijven `withOffline` gebruiken en merken hier niets van.
 */
export async function withOffline<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: OfflineOptions<T> = {},
): Promise<T> {
  return (await withOfflineMeta(key, fetcher, opts)).data;
}

/**
 * Echte verbindingsfout (offline, time-out, 502/503/504) versus een gewone
 * fout zoals 401/429. Alleen de eerste mag een opslagronde laten stoppen;
 * 429/401 betekenen hooguit dat dit ene onderdeel niet gelukt is.
 *
 * De implementatie staat in `offline-policy.ts`; `isConnectivityError` blijft
 * de oude naam voor bestaande aanroepers.
 */

/** Pas een bewaarde kopie aan (bv. een verwijderd verborgen cijfer eruit). */
export async function updateStored<T>(
  key: string,
  mutate: (v: T) => T,
): Promise<void> {
  if (offlineDisabledForProvider()) return;
  const hit = await kvGet<T>(key);
  if (hit) await kvPut(key, mutate(hit.data));
}

/** Handig voor wrappers: key bouwen uit delen. */
export function offlineKey(
  ...parts: Array<string | number | null | undefined>
) {
  return parts.map((p) => (p == null ? "" : String(p))).join(":");
}

export {
  orderAssignmentsForDetails,
  selectAssignmentTargets,
} from "./offline-policy.ts";

// ─── Items per datum (agenda, opdrachten) ───────────────────────────

function itemPrefix(kind: string, pid: number) {
  return `${kind}:${pid}:`;
}

/** Eigenaarssleutel van bijlagen die bij een opgeslagen item horen. */
function fileOwnerFor(kind: string, id: string): string {
  if (kind === "assignments") return `assignment:${id}`;
  if (kind === "messages") return `message:${id}`;
  return "";
}

/** Echte kalenderdatum-check (YYYY-MM-DD), niet alleen de vorm. */
function isDateOnly(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Alleen het datumdeel van een ISO-string, en alleen als het een echte
 * kalenderdatum is. Leeg/onparsebaar wordt "", zodat zulke records nooit
 * per ongeluk in een bereik vallen en bij de volgende opslag opgeruimd worden.
 */
function dateOnly(s: string | null | undefined): string {
  if (typeof s !== "string") return "";
  const d = s.slice(0, 10);
  return isDateOnly(d) ? d : "";
}

/** Ligt `date` (YYYY-MM-DD) in het geldige venster [start, end]? */
function isInRange(date: string, start: string, end: string): boolean {
  const from = dateOnly(start);
  const to = dateOnly(end);
  if (!from || !to || from > to) return false;
  return date >= from && date <= to;
}

/** Sleutel-deel voor een item-id; null als het id niet bruikbaar is. */
function usableId(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === "string") {
    const id = value.trim();
    return id === "" ? null : id;
  }
  return null;
}

/**
 * Vervang alles binnen [start, end] door `items`. Items buiten dat venster
 * blijven staan, zodat bladeren door verschillende weken de opslag opbouwt.
 *
 * Fail-safes:
 * - Eerst wordt de complete nieuwe set gevalideerd. Is de payload geen array,
 *   of heeft een item geen bruikbaar id, dan wordt er niets gewijzigd: liever
 *   een oude kopie dan data verliezen.
 * - Opruimen gebeurt op id (niet op datum): een record verdwijnt alleen als
 *   het niet meer in de verse set staat én in dit venster lag (of een lege/
 *   ongeldige datum had). Een item dat naar een andere datum verschoof blijft
 *   dus staan tot het daar opnieuw wordt opgeslagen; buiten het venster wordt
 *   nooit iets aangeraakt.
 * - Verwijderen en schrijven delen één readwrite-transactie. Bij een fout
 *   wordt die teruggedraaid, zodat het bereik nooit half leeg achterblijft.
 * - `prune: false` bewaart een gedeeltelijke lijst (web-paginering): nieuwe
 *   items worden bijgeschreven, maar niets binnen het venster verwijderd.
 *   Nooit massaal wissen op een half geslaagde fetch.
 */
export async function saveRange<T>(
  kind: string,
  pid: number,
  start: string,
  end: string,
  items: T[],
  idOf: (t: T) => string | number,
  dateOfItem: (t: T) => string | null | undefined,
  opts: { prune?: boolean } = {},
): Promise<void> {
  if (!enabled) return;
  const prune = opts.prune !== false;

  // Valideer de verse payload vóór we iets in de database aanraken.
  if (!Array.isArray(items)) {
    logWarn("Offline", `saveRange ${kind}: payload is not an array`);
    return;
  }
  const fresh: Array<{ id: string; date: string; data: T }> = [];
  try {
    for (const it of items) {
      const id = usableId(idOf(it));
      if (id === null) {
        logWarn(
          "Offline",
          `saveRange ${kind}: item without usable id; keeping stored data`,
        );
        return;
      }
      fresh.push({ id, date: dateOnly(dateOfItem(it)), data: it });
    }
  } catch (e) {
    logWarn("Offline", `saveRange ${kind}: invalid payload`, e);
    return;
  }

  const freshIds = new Set(fresh.map((it) => it.id));
  const removedIds: string[] = [];
  const removedDetails: Array<{ kind: string; data: unknown }> = [];
  try {
    const db = await getDb();
    const tx = db.transaction(ITEMS, "readwrite");
    // Als we hieronder moeten afbreken, hoort de afwijzing van `tx.done` bij
    // de afhandeling; zonder deze handler wordt het een unhandled rejection.
    void tx.done.catch(() => {});
    try {
      const store = tx.store;
      const prefix = itemPrefix(kind, pid);
      const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
      let cursor = await store.openCursor(range);
      while (cursor) {
        const key = String(cursor.key);
        const localId = key.slice(prefix.length);
        const stored = cursor.value as Partial<ItemEntry> | undefined;
        const storedDate =
          typeof stored?.date === "string" ? dateOnly(stored.date) : "";
        const stale = !freshIds.has(localId);
        // Alleen records die echt bij dit venster horen (of waarvan de datum
        // onbruikbaar is) mogen weg. Een opgeslagen buurweek blijft staan.
        if (
          prune &&
          stale &&
          (storedDate === "" || isInRange(storedDate, start, end))
        ) {
          await cursor.delete();
          removedIds.push(localId);
          removedDetails.push({ kind, data: stored?.data });
        }
        cursor = await cursor.continue();
      }
      const now = Date.now();
      for (const it of fresh) {
        await store.put(
          {
            date: it.date,
            data: it.data,
            savedAt: now,
          } satisfies ItemEntry<T>,
          `${prefix}${it.id}`,
        );
      }
      await tx.done;
    } catch (e) {
      // Expliciet terugdraaien: een eigen fout (geen IDB-requestfout) zou
      // anders de transactie alsnog kunnen laten committen.
      try {
        tx.abort();
      } catch {
        // Transactie was al afgelopen/afgebroken.
      }
      throw e;
    }
    // Bijlagen van verwijderde/verplaatste items horen niet meer in de opslag.
    for (const id of removedIds) {
      const owner = fileOwnerFor(kind, id);
      if (owner) await deleteFilesForOwner(owner);
    }
    for (const removed of removedDetails) {
      await deleteStoredDetailsFor(removed.kind, removed.data);
    }
  } catch (e) {
    logWarn("Offline", `saveRange failed for ${kind}`, e);
  }
}

export async function loadRange<T>(
  kind: string,
  pid: number,
  start: string,
  end: string,
): Promise<{ items: T[]; savedAt: number } | null> {
  try {
    const db = await getDb();
    const prefix = itemPrefix(kind, pid);
    const all = (await db.getAll(
      ITEMS,
      IDBKeyRange.bound(prefix, prefix + "\uffff"),
    )) as ItemEntry<T>[];
    const hits = all.filter((e) => e.date >= start && e.date <= end);
    if (hits.length === 0) return null;
    return {
      items: hits.map((h) => h.data),
      savedAt: Math.min(...hits.map((h) => h.savedAt)),
    };
  } catch (e) {
    logWarn("Offline", `loadRange failed for ${kind}`, e);
    return null;
  }
}

/** Eén bewaard item zoeken op id (voor detailschermen zonder eigen kopie). */
export async function loadItem<T>(
  kind: string,
  pid: number,
  id: string | number,
): Promise<{ item: T; savedAt: number } | null> {
  try {
    const db = await getDb();
    const hit = (await db.get(ITEMS, `${itemPrefix(kind, pid)}${id}`)) as
      ItemEntry<T> | undefined;
    return hit ? { item: hit.data, savedAt: hit.savedAt } : null;
  } catch {
    return null;
  }
}

/**
 * Verwijder bewaarde items die vóór `cutoff` (YYYY-MM-DD) vallen.
 * Een ongeldige cutoff wordt genegeerd: nooit per ongeluk alles wissen.
 * Geeft het aantal verwijderde items terug (0 bij een fout).
 */
export async function pruneItemsBefore(
  kind: string,
  pid: number,
  cutoff: string,
): Promise<number> {
  const before = dateOnly(cutoff);
  if (!before) {
    logWarn("Offline", `prune skipped for ${kind}: invalid cutoff`, cutoff);
    return 0;
  }
  const removedIds: string[] = [];
  const removedDetails: unknown[] = [];
  try {
    const db = await getDb();
    const tx = db.transaction(ITEMS, "readwrite");
    const prefix = itemPrefix(kind, pid);
    let cursor = await tx.store.openCursor(
      IDBKeyRange.bound(prefix, prefix + "\uffff"),
    );
    while (cursor) {
      const stored = cursor.value as Partial<ItemEntry> | undefined;
      const d = typeof stored?.date === "string" ? dateOnly(stored.date) : "";
      // Ook records zonder bruikbare datum kunnen nooit meer getoond worden
      // door loadRange; die ruimen we hier mee op.
      if (d === "" || d < before) {
        removedIds.push(String(cursor.key).slice(prefix.length));
        removedDetails.push(stored?.data);
        await cursor.delete();
      }
      cursor = await cursor.continue();
    }
    await tx.done;
  } catch (e) {
    logWarn("Offline", `prune failed for ${kind}`, e);
    return 0;
  }
  // Ruim de bijlagen en bewaarde details van opgeruimde items mee op.
  for (const id of removedIds) {
    const owner = fileOwnerFor(kind, id);
    if (owner) await deleteFilesForOwner(owner);
  }
  for (const data of removedDetails) {
    await deleteStoredDetailsFor(kind, data);
  }
  return removedIds.length;
}

/**
 * Reconcile: verwijder bewaarde items binnen [start, end] die niet meer in de
 * live lijst staan (verwijderd of verplaatst huiswerk). Alleen aanroepen als
 * het venster volledig is opgehaald; buiten het venster blijft alles staan.
 *
 * Geeft de verwijderde ids terug.
 */
export async function reconcileRange(
  kind: string,
  pid: number,
  start: string,
  end: string,
  liveIds: Iterable<string | number>,
): Promise<string[]> {
  const from = dateOnly(start);
  const to = dateOnly(end);
  if (!from || !to || from > to) {
    logWarn("Offline", `reconcile skipped for ${kind}: invalid window`);
    return [];
  }
  const keep = new Set<string>();
  for (const id of liveIds) {
    const usable = usableId(id);
    if (usable !== null) keep.add(usable);
  }
  const removedIds: string[] = [];
  const removedDetails: unknown[] = [];
  try {
    const db = await getDb();
    const tx = db.transaction(ITEMS, "readwrite");
    void tx.done.catch(() => {});
    const prefix = itemPrefix(kind, pid);
    let cursor = await tx.store.openCursor(
      IDBKeyRange.bound(prefix, prefix + "\uffff"),
    );
    while (cursor) {
      const key = String(cursor.key);
      const localId = key.slice(prefix.length);
      const stored = cursor.value as Partial<ItemEntry> | undefined;
      const storedDate =
        typeof stored?.date === "string" ? dateOnly(stored.date) : "";
      if (!keep.has(localId) && isInRange(storedDate, from, to)) {
        removedIds.push(localId);
        removedDetails.push(stored?.data);
        await cursor.delete();
      }
      cursor = await cursor.continue();
    }
    await tx.done;
  } catch (e) {
    logWarn("Offline", `reconcile failed for ${kind}`, e);
    return [];
  }
  for (const id of removedIds) {
    const owner = fileOwnerFor(kind, id);
    if (owner) await deleteFilesForOwner(owner);
  }
  for (const data of removedDetails) {
    await deleteStoredDetailsFor(kind, data);
  }
  return removedIds;
}

// ─── Voortgang van gedeeltelijke bereik-lezingen (web-paginering) ───

export interface RangeProgress {
  /** Skip van de eerste pagina die nog ontbreekt (hervatpunt). */
  nextSkip: number;
  complete: boolean;
  updatedAt: number;
}

function rangeProgressKey(
  kind: string,
  pid: number,
  start: string,
  end: string,
): string {
  return `rangeprogress:${kind}:${pid}:${dateOnly(start) || start}:${dateOnly(end) || end}`;
}

export async function saveRangeProgress(
  kind: string,
  pid: number,
  start: string,
  end: string,
  progress: RangeProgress,
): Promise<void> {
  if (!enabled) return;
  await kvPut(rangeProgressKey(kind, pid, start, end), progress);
}

export async function loadRangeProgress(
  kind: string,
  pid: number,
  start: string,
  end: string,
): Promise<RangeProgress | null> {
  if (!enabled) return null;
  const hit = await kvGet<RangeProgress>(
    rangeProgressKey(kind, pid, start, end),
  );
  if (!hit?.data || typeof hit.data.nextSkip !== "number") return null;
  return hit.data;
}

export async function clearRangeProgress(
  kind: string,
  pid: number,
  start: string,
  end: string,
): Promise<void> {
  await kvDelete(rangeProgressKey(kind, pid, start, end));
}

/**
 * Berichten: houd de details van de nieuwste lijst en verwijder bewaarde
 * details die daar niet meer in staan. Alleen aanroepen na een complete
 * lijst-lezing; een mislukte lijst laat de bestaande details staan.
 */
export async function reconcileStoredMessages(
  liveLinks: Iterable<string>,
): Promise<number> {
  const keep = new Set<string>();
  for (const link of liveLinks) {
    if (typeof link === "string" && link) keep.add(`message:${link}`);
  }
  if (keep.size === 0) return 0;
  try {
    const db = await getDb();
    const keys = (await db.getAllKeys(KV)) as IDBValidKey[];
    let removed = 0;
    for (const key of keys) {
      const name = String(key);
      if (!name.startsWith("message:") || keep.has(name)) continue;
      await db.delete(KV, key);
      removed++;
    }
    return removed;
  } catch (e) {
    logWarn("Offline", "message reconcile failed", e);
    return 0;
  }
}

export interface OfflineRangeOptions<T> {
  kind: string;
  pid: number;
  start: string;
  end: string;
  /**
   * Een gewone lijst, of een uitslag met `complete`. Web-paginering geeft
   * `complete: false` wanneer pagina k faalde: de pagina's 1..k-1 worden dan
   * bewaard zonder op te ruimen.
   */
  fetcher: () => Promise<T[] | OfflineRangeFetch<T>>;
  idOf: (t: T) => string | number;
  dateOf: (t: T) => string | null | undefined;
  /**
   * Bewaar dit bereik niet. Gebruikt voor live geschiedenis die buiten het
   * bewaarde venster valt (opdrachtenpagina): lezen en terugvallen mag, maar
   * de opslag mag niet opnieuw vollopen.
   */
  persist?: boolean;
  /** Wacht op live in plaats van meteen de bewaarde kopie te tonen. */
  liveFirst?: boolean;
}

/** Uitslag van een bereik-lezing met volledigheid (web-paginering). */
export interface OfflineRangeFetch<T> {
  items: T[];
  /** False als maar een deel van het bereik is opgehaald. */
  complete: boolean;
}

function normalizeRangeFetch<T>(
  fresh: T[] | OfflineRangeFetch<T>,
): OfflineRangeFetch<T> {
  return Array.isArray(fresh) ? { items: fresh, complete: true } : fresh;
}

const rangeRevalidating = new Map<string, Promise<void>>();

function revalidateRange<T>(
  opts: OfflineRangeOptions<T>,
  hit: { items: T[]; savedAt: number },
): void {
  const { kind, pid, start, end, fetcher, idOf, dateOf } = opts;
  const key = `range:${kind}:${pid}:${start}:${end}`;
  if (rangeRevalidating.has(key)) return;
  const task = (async () => {
    try {
      const fresh = normalizeRangeFetch(await fetcher());
      if (opts.persist !== false) {
        await saveRange(kind, pid, start, end, fresh.items, idOf, dateOf, {
          prune: fresh.complete,
        });
      }
      markLive(offlineSectionForKey(kind));
    } catch (e) {
      if (isConnectivityError(e)) {
        markStale(hit.savedAt, offlineSectionForKey(kind));
      } else {
        logWarn("Offline", `background ${kind} refresh failed`, e);
      }
    }
  })().finally(() => rangeRevalidating.delete(key));
  rangeRevalidating.set(key, task);
}

/**
 * Een bereik-lezing met terugval: live → bewaren; faalt het → bewaarde items.
 * Met een bewaarde kopie standaard eerst de kopie, live op de achtergrond
 * (tenzij `liveFirst`).
 */
export async function withOfflineRangeMeta<T>(
  opts: OfflineRangeOptions<T>,
): Promise<OfflineResult<T[]>> {
  const { kind, pid, start, end, fetcher, idOf, dateOf } = opts;
  if (!enabled || offlineDisabledForProvider()) {
    const fresh = normalizeRangeFetch(await fetcher());
    return { ...LIVE_RESULT(fresh.items), complete: fresh.complete };
  }
  const section = offlineSectionForKey(kind);

  const fromStore = () => loadRange<T>(kind, pid, start, end);
  const first = await fromStore();

  if (first && (isBrowserOffline() || isWebServerDown())) {
    markStale(first.savedAt, section);
    return {
      data: first.items,
      stale: true,
      savedAt: first.savedAt,
      error: isBrowserOffline()
        ? new Error("offline")
        : new WebApiError(503, SERVER_UNREACHABLE_MESSAGE),
      complete: true,
    };
  }

  if (!first && isWebServerDown()) {
    throw new WebApiError(503, SERVER_UNREACHABLE_MESSAGE);
  }

  if (first && !wantsLiveFirst(opts)) {
    recordPage(section, first.savedAt);
    revalidateRange(opts, first);
    return {
      data: first.items,
      stale: false,
      savedAt: first.savedAt,
      error: null,
      complete: true,
    };
  }

  const live = fetcher()
    .then((raw) => normalizeRangeFetch(raw))
    .then(async (fresh) => {
      if (opts.persist !== false) {
        await saveRange(kind, pid, start, end, fresh.items, idOf, dateOf, {
          prune: fresh.complete,
        });
      }
      markLive(section);
      return fresh;
    });
  live.catch(() => {});

  try {
    if (!first) {
      const fresh = await live;
      return { ...LIVE_RESULT(fresh.items), complete: fresh.complete };
    }
    const fresh = await raceWithTimeout(live, LIVE_TIMEOUT_MS);
    return { ...LIVE_RESULT(fresh.items), complete: fresh.complete };
  } catch (e) {
    const hit = await fromStore();
    if (hit) {
      logWarn("Offline", `using saved ${kind} for ${start}..${end}`, e);
      markStale(hit.savedAt, section);
      return {
        data: hit.items,
        stale: true,
        savedAt: hit.savedAt,
        error: e,
        complete: true,
      };
    }
    throw e;
  }
}

/** Zoals `withOfflineRange`, maar met de status van de gebruikte kopie. */
export async function withOfflineRange<T>(
  opts: OfflineRangeOptions<T>,
): Promise<T[]> {
  return (await withOfflineRangeMeta(opts)).data;
}

// ─── Bijlagen (alleen kleine bestanden) ─────────────────────────────

export async function saveFile(
  url: string,
  blob: Blob,
  name: string,
  owner = "",
): Promise<boolean> {
  if (
    !enabled ||
    offlineDisabledForProvider() ||
    blob.size > MAX_OFFLINE_FILE_BYTES
  )
    return false;
  const now = Date.now();
  try {
    const db = await getDb();
    await db.put(
      FILES,
      {
        blob,
        name,
        savedAt: now,
        size: blob.size,
        owner,
        lastUsedAt: now,
      } satisfies FileEntry,
      url,
    );
    offlineStorageState.update((s) =>
      s.full ? { ...s, full: false, message: null } : s,
    );
    await pruneFilesToLimit(MAX_OFFLINE_FILES_BYTES);
    return true;
  } catch (e) {
    logWarn("Offline", `saveFile failed`, e);
    if (isQuotaExceededError(e)) {
      markStorageFull("Opslag vol — oude bijlagen worden opgeruimd.");
      try {
        await pruneFilesToLimit(Math.floor(MAX_OFFLINE_FILES_BYTES / 2));
        const db = await getDb();
        await db.put(
          FILES,
          {
            blob,
            name,
            savedAt: now,
            size: blob.size,
            owner,
            lastUsedAt: now,
          } satisfies FileEntry,
          url,
        );
        markStorageFull(null);
        return true;
      } catch {
        markStorageFull(
          "Opslag vol — deze bijlage wordt niet offline bewaard.",
        );
      }
    }
    return false;
  }
}

/** Lees een bewaarde bijlage en werk de LRU-tijd bij. */
export async function loadFile(
  url: string,
): Promise<{ blob: Blob; name: string; savedAt: number } | null> {
  try {
    const db = await getDb();
    const hit = (await db.get(FILES, url)) as FileEntry | undefined;
    if (!hit) return null;
    const tx = db.transaction(FILES, "readwrite");
    void tx.done.catch(() => {});
    const entry = (await tx.store.get(url)) as FileEntry | undefined;
    if (entry) {
      await tx.store.put(
        { ...entry, lastUsedAt: Date.now(), owner: entry.owner ?? "" },
        url,
      );
    }
    await tx.done.catch(() => {});
    return { blob: hit.blob, name: hit.name, savedAt: hit.savedAt };
  } catch {
    return null;
  }
}

/**
 * Ruim bijlagen op tot `limit` bytes, oudst gelezen eerst. Geeft het aantal
 * verwijderde bestanden terug.
 */
export async function pruneFilesToLimit(
  limit = MAX_OFFLINE_FILES_BYTES,
): Promise<number> {
  try {
    const db = await getDb();
    const all = (await db.getAll(FILES)) as FileEntry[];
    const rows = all
      .map((entry, index) => ({
        entry,
        index,
        size:
          typeof entry?.size === "number"
            ? entry.size
            : (entry?.blob?.size ?? 0),
        used:
          typeof entry?.lastUsedAt === "number"
            ? entry.lastUsedAt
            : (entry?.savedAt ?? 0),
      }))
      .sort((a, b) => a.used - b.used);
    let total = rows.reduce((sum, row) => sum + row.size, 0);
    if (total <= limit) return 0;
    const keys = (await db.getAllKeys(FILES)) as IDBValidKey[];
    const keyFor = new Map<FileEntry, IDBValidKey>();
    for (let i = 0; i < all.length; i++) keyFor.set(all[i], keys[i]);
    let removed = 0;
    for (const row of rows) {
      if (total <= limit) break;
      const key = keyFor.get(row.entry);
      if (key === undefined) continue;
      await db.delete(FILES, key);
      total -= row.size;
      removed++;
    }
    return removed;
  } catch (e) {
    logWarn("Offline", "file prune failed", e);
    return 0;
  }
}

/** Verwijder alle bijlagen van één eigenaar (bv. na verwijderd huiswerk). */
export async function deleteFilesForOwner(owner: string): Promise<number> {
  if (!owner) return 0;
  try {
    const db = await getDb();
    const tx = db.transaction(FILES, "readwrite");
    void tx.done.catch(() => {});
    const keys = await tx.store.index("owner").getAllKeys(owner);
    for (const key of keys) await tx.store.delete(key);
    await tx.done;
    return keys.length;
  } catch (e) {
    logWarn("Offline", "delete files for owner failed", e);
    return 0;
  }
}

export async function hasFile(url: string): Promise<boolean> {
  try {
    // Raw lookup: an existence check must not refresh the LRU time.
    const db = await getDb();
    return (await db.get(FILES, url)) !== undefined;
  } catch {
    return false;
  }
}

/** Pad op schijf van een eerder gedownloade bijlage (desktop/Android). */
export async function saveDownloadedPath(url: string, path: string) {
  if (!enabled || offlineDisabledForProvider()) return;
  await kvPut(`filepath:${url}`, path);
}

export async function loadDownloadedPath(url: string): Promise<string | null> {
  if (offlineDisabledForProvider()) return null;
  return (await kvGet<string>(`filepath:${url}`))?.data ?? null;
}

// ─── Identiteit voor koud starten zonder internet ───────────────────

export interface OfflineIdentity {
  personId: number;
  account: unknown;
  picture: string | null;
}

export async function saveIdentity(id: OfflineIdentity): Promise<void> {
  if (!enabled || offlineDisabledForProvider()) return;
  await kvPut("identity", id);
  await kvPut("meta:lastPid", id.personId);
}

/** Bewaarbeleid toepassen zodra de app de identiteit kent (koude start). */
let startupPruneDone = false;

export async function loadIdentity(): Promise<OfflineIdentity | null> {
  if (!enabled || offlineDisabledForProvider()) return null;
  const id = (await kvGet<OfflineIdentity>("identity"))?.data ?? null;
  if (id?.personId && !startupPruneDone) {
    startupPruneDone = true;
    void pruneOfflineByPolicy(id.personId);
  }
  return id;
}

// ─── Opslagstatus, quota en persistentie ────────────────────────────

export interface OfflineStorageState {
  /** Een schrijfactie liep tegen de browserquota aan. */
  full: boolean;
  /** Korte Nederlandse uitleg voor Instellingen. */
  message: string | null;
  /** Of de browser de opslag mag bewaren (null = onbekend/niet gevraagd). */
  persisted: boolean | null;
}

export const offlineStorageState = writable<OfflineStorageState>({
  full: false,
  message: null,
  persisted: null,
});

function markStorageFull(message: string | null): void {
  offlineStorageState.update((s) => ({
    ...s,
    full: message !== null,
    message,
  }));
  if (message) logWarn("Offline", message);
}

export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: unknown; code?: unknown; message?: unknown };
  return (
    e.name === "QuotaExceededError" ||
    e.code === 22 ||
    (typeof e.message === "string" && /quota/i.test(e.message))
  );
}

/** Verwijder de oudste KV/items als de quota echt vol zit. */
async function pruneOldestEntries(fraction = 0.25): Promise<number> {
  let removed = 0;
  try {
    const db = await getDb();
    const kvKeys = (await db.getAllKeys(KV)) as IDBValidKey[];
    const kvValues = (await db.getAll(KV)) as KvEntry[];
    const kvRows = kvValues
      .map((value, i) => ({ key: kvKeys[i], savedAt: value?.savedAt ?? 0 }))
      .filter((row) => {
        const key = String(row.key);
        return !key.startsWith("meta:") && key !== "identity";
      })
      .sort((a, b) => a.savedAt - b.savedAt);
    for (const row of kvRows.slice(0, Math.ceil(kvRows.length * fraction))) {
      await db.delete(KV, row.key);
      removed++;
    }

    const itemKeys = (await db.getAllKeys(ITEMS)) as IDBValidKey[];
    const itemValues = (await db.getAll(ITEMS)) as ItemEntry[];
    const itemRows = itemValues
      .map((value, i) => ({ key: itemKeys[i], savedAt: value?.savedAt ?? 0 }))
      .sort((a, b) => a.savedAt - b.savedAt);
    for (const row of itemRows.slice(
      0,
      Math.ceil(itemRows.length * fraction),
    )) {
      await db.delete(ITEMS, row.key);
      removed++;
    }
  } catch (e) {
    logWarn("Offline", "oldest-entry prune failed", e);
  }
  return removed;
}

/**
 * Eén opruimronde na een quota-fout: het bewaarbeleid (oude agenda/opdrachten
 * en de LRU-bijlagen), en als dat weinig oplevert ook de oudste KV/items.
 * Daarna mag de schrijver het één keer opnieuw proberen.
 */
export async function pruneOfflineOnce(): Promise<number> {
  const lastPid = (await kvGet<number>("meta:lastPid"))?.data;
  const policy = lastPid ? await pruneOfflineByPolicy(lastPid) : 0;
  const files =
    policy > 0
      ? 0
      : await pruneFilesToLimit(Math.floor(MAX_OFFLINE_FILES_BYTES / 2));
  const entries = await pruneOldestEntries(0.2);
  return policy + files + entries;
}

/**
 * Bewaarbeleid toepassen: agenda en opdrachten vóór hun venster opruimen en
 * de bijlagen-LRU op 50 MB houden. Draait bij de start van de app, aan het
 * begin van een opslagronde en na een quota-fout.
 */
export async function pruneOfflineByPolicy(
  pid: number,
  today = todayIso(),
): Promise<number> {
  if (!enabled || !pid || offlineDisabledForProvider()) return 0;
  const calendar = await pruneItemsBefore(
    "calendar",
    pid,
    shiftDay(today, -CALENDAR_DAYS_BACK),
  );
  const assignments = await pruneItemsBefore(
    "assignments",
    pid,
    shiftDay(today, -ASSIGNMENT_DAYS_BACK),
  );
  const files = await pruneFilesToLimit(MAX_OFFLINE_FILES_BYTES);
  return calendar + assignments + files;
}

/** Handmatige knop "Opslag opruimen": alleen de LRU-bijlagen. */
export async function pruneOfflineFiles(): Promise<number> {
  return pruneFilesToLimit(MAX_OFFLINE_FILES_BYTES);
}

const PERSIST_KEY = "meta:persisted";
const PERSIST_ASKED_KEY = "meta:persistRequested";

/**
 * Vraag één keer `navigator.storage.persist()` aan (na de eerste geslaagde
 * offline-sync) en onthoud het antwoord. Safari mag de opslag anders na
 * ongeveer zeven dagen zonder gebruik wissen.
 */
export async function ensurePersistentStorage(
  force = false,
): Promise<boolean | null> {
  if (offlineDisabledForProvider()) return null;
  const storage =
    typeof navigator !== "undefined" ? navigator.storage : undefined;
  if (!storage?.persist) {
    offlineStorageState.update((s) => ({ ...s, persisted: null }));
    return null;
  }
  try {
    const asked = (await kvGet<boolean>(PERSIST_ASKED_KEY))?.data === true;
    if (asked && !force) {
      const persisted = (await kvGet<boolean>(PERSIST_KEY))?.data ?? null;
      offlineStorageState.update((s) => ({ ...s, persisted }));
      return persisted;
    }
    const already = storage.persisted ? await storage.persisted() : false;
    const persisted = already ? true : await storage.persist();
    await kvPut(PERSIST_ASKED_KEY, true);
    await kvPut(PERSIST_KEY, persisted);
    offlineStorageState.update((s) => ({ ...s, persisted }));
    return persisted;
  } catch (e) {
    logWarn("Offline", "persist request failed", e);
    return null;
  }
}

export interface OfflineStorageBreakdown {
  calendar: number;
  assignments: number;
  messages: number;
  files: number;
  kv: number;
  total: number;
}

export interface OfflineStorageInfo {
  breakdown: OfflineStorageBreakdown | null;
  /** Browser-schatting (alle IndexedDB van deze origin), fallback voor total. */
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
  full: boolean;
  message: string | null;
}

function approxBytes(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function addToBreakdown(
  out: OfflineStorageBreakdown,
  key: string,
  bytes: number,
) {
  if (key.startsWith("calendar")) out.calendar += bytes;
  else if (key.startsWith("assignment")) out.assignments += bytes;
  else if (key.startsWith("message")) out.messages += bytes;
  else out.kv += bytes;
}

export async function offlineBreakdown(): Promise<OfflineStorageBreakdown | null> {
  try {
    const db = await getDb();
    const out: OfflineStorageBreakdown = {
      calendar: 0,
      assignments: 0,
      messages: 0,
      files: 0,
      kv: 0,
      total: 0,
    };

    const kvKeys = (await db.getAllKeys(KV)) as IDBValidKey[];
    const kvValues = (await db.getAll(KV)) as KvEntry[];
    for (let i = 0; i < kvKeys.length; i++) {
      addToBreakdown(out, String(kvKeys[i]), approxBytes(kvValues[i]));
    }

    const itemKeys = (await db.getAllKeys(ITEMS)) as IDBValidKey[];
    const itemValues = (await db.getAll(ITEMS)) as ItemEntry[];
    for (let i = 0; i < itemKeys.length; i++) {
      addToBreakdown(out, String(itemKeys[i]), approxBytes(itemValues[i]));
    }

    let fileBytes = 0;
    let cursor = await db.transaction(FILES).store.openCursor();
    while (cursor) {
      const value = cursor.value as FileEntry;
      fileBytes += typeof value?.size === "number" ? value.size : 0;
      cursor = await cursor.continue();
    }
    out.files = fileBytes;
    out.total =
      out.calendar + out.assignments + out.messages + out.files + out.kv;
    return out;
  } catch (e) {
    logWarn("Offline", "storage breakdown failed", e);
    return null;
  }
}

export async function getOfflineStorageInfo(): Promise<OfflineStorageInfo> {
  const [breakdown, usage, quota] = await Promise.all([
    offlineBreakdown(),
    offlineUsageBytes(),
    (async () => {
      try {
        const est = await navigator.storage?.estimate?.();
        return typeof est?.quota === "number" ? est.quota : null;
      } catch {
        return null;
      }
    })(),
  ]);
  const storage =
    typeof navigator !== "undefined" ? navigator.storage : undefined;
  let persisted: boolean | null = null;

  try {
    if (storage?.persisted) persisted = await storage.persisted();
    else persisted = (await kvGet<boolean>(PERSIST_KEY))?.data ?? null;
  } catch {
    persisted = null;
  }
  const state = get(offlineStorageState);
  return {
    breakdown,
    usage,
    quota,
    persisted,
    full: state.full,
    message: state.message,
  };
}

// ─── Opruimen ───────────────────────────────────────────────────────

export async function clearOffline(): Promise<void> {
  try {
    const db = await getDb();
    await Promise.all([db.clear(KV), db.clear(ITEMS), db.clear(FILES)]);
  } catch (e) {
    logWarn("Offline", "clear failed", e);
  }
  offlineStatus.set({
    stale: false,
    savedAt: null,
    pages: {},
    lastSyncAt: null,
  });
  offlineStorageState.update((s) => ({ ...s, full: false, message: null }));
}

/** Ruwe schatting van het geheugengebruik, voor in de instellingen. */
export async function offlineUsageBytes(): Promise<number | null> {
  try {
    const est = await navigator.storage?.estimate?.();
    return typeof est?.usage === "number" ? est.usage : null;
  } catch {
    return null;
  }
}
