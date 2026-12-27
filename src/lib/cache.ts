/**
 * Gecentraliseerd caching systeem voor Friday.
 *
 * Elke cache entry heeft een TTL (time-to-live) en wordt opgeslagen in IndexedDB
 * (via idb) — Part B 2A: replaced the previous localStorage backend, since
 * IndexedDB has async, non-blocking access and no ~5MB ceiling, which matters
 * once real datasets (grades, messages, calendar) start flowing through this.
 * Pagina's laden eerst uit cache (instant), starten dan een background refresh.
 *
 * The public API (cacheGet/cacheRefresh/cacheClear/cacheClearAll) is unchanged
 * from the localStorage version — every caller was already using these as
 * async functions, so this swap needed zero changes at any call site.
 *
 * Usage:
 *   const data = await cacheGet('dashboard', fetchDashboardData, 5 * 60 * 1000);
 *   // Eerste call: fetch + cache
 *   // Tweede call binnen 5 min: returns cached data (instant)
 *   // Na 5 min: returns cached data, maar start background refresh
 */

import { openDB, type IDBPDatabase } from "idb";
import { withLiveFirst } from "./offline.ts";
import { isDemoMode } from "./demo-mode.ts";

// How long a *failed* background refresh backs off before the next read
// of that key is allowed to retry it. Without this, a key that fails once
// stays "expired" forever and refires on literally every subsequent read.
const FAILED_REFRESH_BACKOFF_MS = 60 * 1000;

// In-flight background refreshes, keyed by cache key — so N reads of the
// same stale key while a refresh is already running share that one
// refresh instead of each firing their own.
const inFlightRefreshes = new Map<string, Promise<void>>();

const DB_NAME = "friday-cache";
const STORE_NAME = "cache";
const DB_VERSION = 1;

interface CacheEntry<T> {
  data: T;
  timestamp: number;
  ttl: number; // milliseconds
}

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
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      },
    });
  }
  return dbPromise;
}

/**
 * Get data from cache, or fetch if expired/missing.
 * When stale (expired but exists), returns cached data immediately
 * and triggers a background refresh.
 */
export async function cacheGet<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs: number = 5 * 60 * 1000, // default 5 minutes
  options?: { skipCache?: boolean },
): Promise<T> {
  // Demo: the fixtures are already in memory; no real IndexedDB cache is
  // read or written (and a reload intentionally starts fresh).
  if (isDemoMode()) return fetcher();
  const cached = await getFromCache<T>(key);

  // If cache hit and not expired, return immediately
  if (cached && !isExpired(cached) && !options?.skipCache) {
    return cached.data;
  }

  // If cache hit but expired, return stale data and refresh in background
  if (cached && !options?.skipCache) {
    if (!inFlightRefreshes.has(key)) {
      const p = refreshCache(key, fetcher, ttlMs).finally(() =>
        inFlightRefreshes.delete(key),
      );
      inFlightRefreshes.set(key, p);
    }
    return cached.data;
  }

  // No cache at all — fetch and wait. A forced refresh (skipCache) also
  // forces live-first so it never resolves with a stored offline copy.
  try {
    const data = options?.skipCache
      ? await withLiveFirst(fetcher)
      : await fetcher();
    await setCache(key, data, ttlMs);
    return data;
  } catch (e) {
    // If fetch fails but we have stale cache, return that
    if (cached) {
      console.warn(`[Cache] Fetch failed for "${key}", using stale cache`, e);
      return cached.data;
    }
    throw e;
  }
}

/**
 * Force refresh cache for a key (skips cache).
 */
export async function cacheRefresh<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs: number = 5 * 60 * 1000,
): Promise<T> {
  const data = await cacheGet(key, fetcher, ttlMs, { skipCache: true });
  return data;
}

/**
 * Clear a specific cache entry.
 */
export async function cacheClear(key: string): Promise<void> {
  if (isDemoMode()) return;
  try {
    const db = await getDb();
    await db.delete(STORE_NAME, key);
  } catch (e) {
    console.warn(`[Cache] Failed to clear "${key}":`, e);
  }
}

/**
 * Clear all Friday cache entries.
 */
export async function cacheClearAll(): Promise<void> {
  if (isDemoMode()) return;
  try {
    const db = await getDb();
    await db.clear(STORE_NAME);
  } catch (e) {
    console.warn("[Cache] Failed to clear all:", e);
  }
}

// ─── Internal helpers ──────────────────────────────────────────────

async function getFromCache<T>(key: string): Promise<CacheEntry<T> | null> {
  try {
    const db = await getDb();
    const entry: CacheEntry<T> | undefined = await db.get(STORE_NAME, key);
    if (!entry || typeof entry.timestamp !== "number") return null;
    return entry;
  } catch (e) {
    console.warn(`[Cache] Failed to read "${key}":`, e);
    return null;
  }
}

async function setCache<T>(key: string, data: T, ttlMs: number): Promise<void> {
  try {
    const db = await getDb();
    const entry: CacheEntry<T> = { data, timestamp: Date.now(), ttl: ttlMs };
    await db.put(STORE_NAME, entry, key);
  } catch (e) {
    console.warn(`[Cache] Failed to set "${key}":`, e);
  }
}

function isExpired(entry: CacheEntry<any>): boolean {
  return Date.now() - entry.timestamp > entry.ttl;
}

async function refreshCache<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs: number,
): Promise<void> {
  try {
    const data = await withLiveFirst(fetcher);
    await setCache(key, data, ttlMs);
  } catch (e) {
    console.warn(`[Cache] Background refresh failed for "${key}":`, e);
    // Back off instead of leaving the entry expired: re-stamp it with a
    // short TTL so the next read tries again in a minute, not immediately.
    const existing = await getFromCache<T>(key);
    if (existing) {
      await setCache(key, existing.data, FAILED_REFRESH_BACKOFF_MS);
    }
  }
}
