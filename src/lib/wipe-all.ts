/**
 * Full wipe of Friday's local browser/app data.
 *
 * Used by Stage 6 (Somtoday integration) on logout and "Alles wissen". It
 * removes:
 *
 *  - every IndexedDB database owned by Friday (`friday-*` / `friday_*`),
 *    including the explicit known list below (so it also works where
 *    `indexedDB.databases()` is unavailable);
 *  - every Friday `localStorage` and `sessionStorage` key (prefixed keys plus
 *    the explicit unprefixed keys used by the app);
 *  - Friday Cache Storage entries (the PWA shell cache `friday-<version>`);
 *  - in-memory store state through the modules' own reset/direct writable
 *    resets, without opening IndexedDB connections.
 *
 * Server-side logout/revoke and desktop keyring cleanup are platform concerns:
 * pass `beforeWipe` / `afterWipe` callbacks so they run best-effort around the
 * browser wipe. A single failure never aborts the wipe; the caller gets a
 * structured result with `failures` and `blocked` entries.
 *
 * Note on IndexedDB connections: opening a database keeps it connected, and
 * `deleteDatabase()` waits until all connections close (`blocked`). This
 * utility resolves on `blocked`/timeout instead of hanging; the deletion stays
 * queued and completes when open connections close (reload/navigation). We do
 * not call IDB-opening clear helpers here on purpose, because opening a DB
 * would itself block the delete. In-memory stores are reset directly instead.
 */

/** Known IndexedDB database names owned by Friday (from the codebase). */
export const FRIDAY_DB_NAMES: readonly string[] = Object.freeze([
  "friday-ai", // web-ai-store.ts
  "friday-ai-chats", // web-ai-chats-store.ts
  "friday-ai-notes", // web-ai-notes-store.ts
  "friday-ai-schedule", // web-ai-schedule-store.ts
  "friday-cache", // cache.ts
  "friday-grade-memory", // hidden-grades.ts
  "friday-hidden-grades", // legacy/planned name (demo-mode.ts / Somtoday plan)
  "friday-notify", // notify-engine.ts
  "friday-offline", // offline.ts
  "friday-session", // web-session.ts
  "friday-todos", // todos-store.ts
  "friday-token-refresh", // lock/legacy name from the Somtoday plan
]);

/** Unprefixed localStorage keys that still belong to Friday. */
export const FRIDAY_EXPLICIT_STORAGE_KEYS: readonly string[] = Object.freeze([
  "user_settings", // stores.ts (includes theme, dashboardLayout, mcpToken, ...)
  "letter_grade_scan", // stores.ts
  "grade_combinations", // grades/combinations.ts
  "calendar_overrides", // Calendar.svelte / AiSchedule.svelte
  "bronnen_current_items", // Bronnen.svelte
  "bronnen_path_history", // Bronnen.svelte
  "grades_ui_state", // Grades.svelte
  "grade_snapshots", // Grades.svelte (legacy)
]);

/** All discovered Friday localStorage keys (prefixed + explicit). */
export const FRIDAY_KNOWN_STORAGE_KEYS: readonly string[] = Object.freeze([
  ...FRIDAY_EXPLICIT_STORAGE_KEYS,
  "friday_quests_v1", // quests-store.ts
  "friday_xp_ledger_v1", // quests-store.ts
  "friday_device_id_v1", // quests-store.ts
  "friday_xp_pending_v1", // quests-store.ts
  "friday_sync_settings_v1", // sync-types.ts / quests-store.ts
  "friday_sync_meta_v1", // sync-types.ts / sync-service.ts
  "friday_sync_backup_v1", // sync-service.ts (replaced local values)
  "friday_sync_orphans_v1", // sync-service.ts (failed write attempts)
  "friday_sync_lease_v1", // sync-service.ts
  "friday_sync_log_v1", // sync-log.ts
  "friday_casino_v1", // casino-store.ts
  "friday_blackjack_hand_v1", // casino-store.ts
  "friday_stocks_trades_v1", // stocks-store.ts
  "friday_stocks_v1", // stocks-store.ts / Spellen.svelte
  "friday_stocks_legacy_imported_v1", // stocks-store.ts
  "friday_casino_own_v1", // casino-store.ts (own sync segment)
  "friday_casino_base_v1", // casino-store.ts (migrated baseline)
  "friday_cards_meta_v1", // grade-reveal.ts (own cards sync metadata)
  "friday_trusted_highwater_v1", // web-session.ts
  "friday_trusted_serverdate_v1", // web-session.ts
  "friday_notification_prefs", // stores.ts (Android mirror)
  "friday_friends_v1", // friends-store.ts
  "friday_teachers_seen", // teachers.ts
  "friday_onboarding_done", // Onboarding.svelte
  "friday_seen_changelog", // WhatsNewSheet.svelte
  "friday_install_dismissed", // InstallPrompt.svelte
  "friday_pending_todo_add", // Todos.svelte / +layout.svelte
  "friday_pending_plan_add", // AiSchedule.svelte / +layout.svelte
  "friday_grade_reveal_v2", // grade-reveal.ts
  "friday_grade_reveal", // grade-reveal.ts (legacy)
  "friday_widget_snapshot_v1", // widget-snapshot-writer.ts
  "friday_effects_tier", // effects-tier.ts
  "friday-ai-mode", // ai-profile.ts
  "friday-ai-last-conversation", // ai-chats.ts
  "friday-plan-suggestions-dismissed", // plan-suggestions.ts
  "friday-update-check", // updates.ts
  "friday-update-dismissed", // updates.ts
]);

/** Friday sessionStorage keys (per-tab). */
export const FRIDAY_SESSION_STORAGE_KEYS: readonly string[] = Object.freeze([
  "demo:active", // demo-mode.ts
]);

export interface WipeFailure {
  what: string;
  reason: string;
}

export interface WipeEnvironment {
  indexedDB?: IDBFactory | null;
  localStorage?: Pick<Storage, "length" | "key" | "removeItem"> | null;
  sessionStorage?: Pick<Storage, "length" | "key" | "removeItem"> | null;
  caches?: Pick<CacheStorage, "keys" | "delete"> | null;
}

export interface WipeAllOptions {
  /**
   * Best-effort platform hook run before the local wipe (server revoke,
   * desktop keyring logout, etc.). Failures are recorded and do not stop
   * the local wipe.
   */
  beforeWipe?: () => Promise<void> | void;
  /**
   * Platform hook run after the local wipe (even if a single step failed),
   * e.g. closing a native session or navigating.
   */
  afterWipe?: () => Promise<void> | void;
  /** Override browser globals (tests / SSR). Missing fields use globals. */
  env?: WipeEnvironment;
  /** Max time to wait for one `deleteDatabase()` before resolving. */
  deleteTimeoutMs?: number;
  /** Reset in-memory Svelte stores/writables (default true). */
  clearMemoryStores?: boolean;
}

export interface WipeResult {
  /** True only when there are no failures and no blocked deletions. */
  ok: boolean;
  failures: WipeFailure[];
  /** Delete requests that reported `blocked` (queued until connections close). */
  blocked: WipeFailure[];
  deletedDatabases: string[];
  deletedCaches: string[];
  removedLocalStorageKeys: string[];
  removedSessionStorageKeys: string[];
}

export type DeleteDatabaseOutcome =
  | { status: "deleted" }
  | { status: "blocked" }
  | { status: "error"; reason: string }
  | { status: "timeout"; reason: string };

function errorMessage(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { name?: unknown; message?: unknown };
    const msg = typeof e.message === "string" ? e.message : "";
    const name = typeof e.name === "string" ? e.name : "";
    if (msg && name && !msg.includes(name)) return `${name}: ${msg}`;
    if (msg) return msg;
    if (name) return name;
  }
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}

function readGlobal(name: string): unknown {
  try {
    return (globalThis as Record<string, unknown>)[name] ?? null;
  } catch {
    return null;
  }
}

function resolveEnv(options: WipeAllOptions | undefined): {
  indexedDB: IDBFactory | null;
  localStorage: Pick<Storage, "length" | "key" | "removeItem"> | null;
  sessionStorage: Pick<Storage, "length" | "key" | "removeItem"> | null;
  caches: Pick<CacheStorage, "keys" | "delete"> | null;
} {
  const env = options?.env;
  const pick = <T>(
    key: keyof WipeEnvironment,
    globalName: string,
  ): T | null => {
    if (env && Object.prototype.hasOwnProperty.call(env, key)) {
      return (env[key] as T | null | undefined) ?? null;
    }
    return (readGlobal(globalName) as T | null | undefined) ?? null;
  };
  return {
    indexedDB: pick<IDBFactory>("indexedDB", "indexedDB"),
    localStorage: pick<Pick<Storage, "length" | "key" | "removeItem">>(
      "localStorage",
      "localStorage",
    ),
    sessionStorage: pick<Pick<Storage, "length" | "key" | "removeItem">>(
      "sessionStorage",
      "sessionStorage",
    ),
    caches: pick<Pick<CacheStorage, "keys" | "delete">>("caches", "caches"),
  };
}

/** True when a database name belongs to Friday. */
export function isFridayDatabaseName(name: string): boolean {
  return (
    typeof name === "string" &&
    (name.startsWith("friday-") || name.startsWith("friday_"))
  );
}

/** True when a localStorage key belongs to Friday. */
export function isFridayStorageKey(key: string): boolean {
  if (typeof key !== "string") return false;
  return (
    FRIDAY_EXPLICIT_STORAGE_KEYS.includes(key) ||
    key.startsWith("friday_") ||
    key.startsWith("friday-")
  );
}

/** True when a sessionStorage key belongs to Friday. */
export function isFridaySessionStorageKey(key: string): boolean {
  if (typeof key !== "string") return false;
  return (
    FRIDAY_SESSION_STORAGE_KEYS.includes(key) ||
    key.startsWith("friday_") ||
    key.startsWith("friday-")
  );
}

/** True when a Cache Storage entry belongs to Friday. */
export function isFridayCacheName(name: string): boolean {
  return (
    typeof name === "string" &&
    (name.startsWith("friday-") || name.startsWith("friday_"))
  );
}

/**
 * Known Friday DBs plus anything from `indexedDB.databases()` carrying a
 * Friday prefix. Safe when `databases()` is missing or rejects.
 */
export async function collectFridayDatabaseNames(
  idb: IDBFactory | null | undefined,
): Promise<string[]> {
  if (!idb) return [];
  const names = new Set<string>(FRIDAY_DB_NAMES);
  try {
    if (typeof idb.databases === "function") {
      const listed = (await idb.databases()) ?? [];
      for (const db of listed) {
        if (
          db &&
          typeof db.name === "string" &&
          isFridayDatabaseName(db.name)
        ) {
          names.add(db.name);
        }
      }
    }
  } catch {
    // databases() is not available everywhere; the known list still works.
  }
  return [...names].sort();
}

/** Enumerate Friday keys from a Storage implementation (collect first). */
export function collectFridayStorageKeys(
  storage: Pick<Storage, "length" | "key"> | null | undefined,
  kind: "local" | "session" = "local",
): string[] {
  if (!storage) return [];
  const predicate =
    kind === "session" ? isFridaySessionStorageKey : isFridayStorageKey;
  const keys = new Set<string>();
  const length = storage.length;
  for (let i = 0; i < length; i++) {
    let key: string | null = null;
    try {
      key = storage.key(i);
    } catch {
      key = null;
    }
    if (key !== null && predicate(key)) keys.add(key);
  }
  return [...keys];
}

/**
 * Delete one IndexedDB database, resolving on success/error/blocked and with a
 * timeout so a stuck request can never hang the wipe.
 */
export function deleteIndexedDatabase(
  idb: IDBFactory,
  name: string,
  timeoutMs = 2000,
): Promise<DeleteDatabaseOutcome> {
  const waitMs =
    typeof timeoutMs === "number" &&
    Number.isFinite(timeoutMs) &&
    timeoutMs >= 0
      ? timeoutMs
      : 2000;
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: DeleteDatabaseOutcome) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(outcome);
    };
    try {
      const req = idb.deleteDatabase(name);
      req.onsuccess = () => finish({ status: "deleted" });
      req.onerror = () =>
        finish({
          status: "error",
          reason: errorMessage(req.error ?? "delete failed"),
        });
      req.onblocked = () => finish({ status: "blocked" });
      timer = setTimeout(
        () =>
          finish({
            status: "timeout",
            reason: `timeout after ${waitMs}ms`,
          }),
        waitMs,
      );
    } catch (e) {
      finish({ status: "error", reason: errorMessage(e) });
    }
  });
}

function cloneValue<T>(value: T): T {
  try {
    if (typeof structuredClone === "function") return structuredClone(value);
  } catch {
    // fall through to JSON clone
  }
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

async function clearStorageKeys(
  storage: Pick<Storage, "length" | "key" | "removeItem"> | null,
  kind: "local" | "session",
  result: {
    keys: string[];
    failures: WipeFailure[];
  },
): Promise<void> {
  if (!storage) return;
  let keys: string[] = [];
  try {
    keys = collectFridayStorageKeys(storage, kind);
  } catch (e) {
    result.failures.push({
      what: kind === "local" ? "localStorage" : "sessionStorage",
      reason: errorMessage(e),
    });
    // Fallback: at least remove known well-known keys directly.
    keys =
      kind === "session"
        ? [...FRIDAY_SESSION_STORAGE_KEYS]
        : [...FRIDAY_KNOWN_STORAGE_KEYS];
  }
  for (const key of keys) {
    try {
      storage.removeItem(key);
      result.keys.push(key);
    } catch (e) {
      result.failures.push({
        what: `${kind === "local" ? "localStorage" : "sessionStorage"}[${key}]`,
        reason: errorMessage(e),
      });
    }
  }
}

async function clearFridayCaches(
  cacheStorage: Pick<CacheStorage, "keys" | "delete"> | null,
  result: WipeResult,
): Promise<void> {
  if (!cacheStorage || typeof cacheStorage.keys !== "function") return;
  let keys: string[] = [];
  try {
    keys = (await cacheStorage.keys()) ?? [];
  } catch (e) {
    result.failures.push({ what: "caches.keys", reason: errorMessage(e) });
    return;
  }
  for (const key of keys) {
    if (!isFridayCacheName(key)) continue;
    try {
      const removed = await cacheStorage.delete(key);
      if (removed === false) {
        result.failures.push({
          what: `cache:${key}`,
          reason: "delete returned false",
        });
      } else {
        result.deletedCaches.push(key);
      }
    } catch (e) {
      result.failures.push({ what: `cache:${key}`, reason: errorMessage(e) });
    }
  }
}

async function closeFridayDbConnections(): Promise<void> {
  const loaders = [
    () => import("./cache.ts"),
    () => import("./offline.ts"),
    () => import("./web-ai-store.ts"),
    () => import("./web-ai-chats-store.ts"),
    () => import("./web-ai-notes-store.ts"),
    () => import("./web-ai-schedule-store.ts"),
    () => import("./hidden-grades.ts"),
    () => import("./notify-engine.ts"),
    () => import("./todos-store.ts"),
    () => import("./web-session.ts"),
  ];
  for (const load of loaders) {
    try {
      const mod = (await load()) as { closeFridayDb?: () => Promise<void> };
      await mod.closeFridayDb?.();
    } catch {
      // A missing/broken module must never stop the wipe.
    }
  }
}

async function clearInMemoryStores(failures: WipeFailure[]): Promise<void> {
  const run = async (what: string, fn: () => void | Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      failures.push({ what: `memory:${what}`, reason: errorMessage(e) });
    }
  };

  // Settings + effects (localStorage-writing subscribers are harmless: the
  // storage keys are removed after this phase).
  await run("settings", async () => {
    const stores = await import("./stores.ts");
    stores.userSettings.set(cloneValue(stores.DEFAULT_SETTINGS));
    stores.letterScan.set([]);
  });
  await run("effects", async () => {
    const effects = await import("./effects-tier.ts");
    effects.setEffectsPreference("auto");
    effects.resetAutoLite();
  });

  // Grade reveal collection state (localStorage written; cleared afterwards).
  await run("grade-reveal", async () => {
    const reveal = await import("./grade-reveal.ts");
    reveal.resetCollection();
    reveal.resetCardsSyncMeta();
    reveal.resetCollectionNotice.set(null);
    reveal.gradePeek.set(false);
    reveal.openPackIntent.set(false);
  });

  // Quests / XP ledger / trusted time.
  await run("quests", async () => {
    const quests = await import("./quests-store.ts");
    quests.clearXpLedger();
    const pure = await import("./quests.ts");
    quests.quests.set(pure.emptyQuestState(new Date()));
  });
  await run("trusted-time", async () => {
    const session = await import("./web-session.ts");
    session.clearTrustedTime();
  });

  // Todos: reset the writables directly so no IndexedDB connection is opened.
  await run("todos", async () => {
    const todos = await import("./todos-store.ts");
    todos.todos.set([]);
    todos.todosLoaded.set(false);
  });

  // AI chat fallback maps only matter when IndexedDB persistence failed.
  await run("ai-chats", async () => {
    const chats = await import("./ai-chats.ts");
    if (!chats.isChatStoragePersistent()) {
      await chats.clearAllConversations();
    }
  });

  // Friends, games, stocks.
  await run("friends", async () => {
    const friends = await import("./friends-store.ts");
    const state = await import("./friends-state.ts");
    const share = await import("./friends-share.ts");
    friends.friends.set(state.emptyState(share.newSenderId()));
    friends.pendingFriendLink.set(null);
  });
  await run("casino", async () => {
    const casino = await import("./casino-store.ts");
    casino.casino.set({
      version: 1,
      stats: casino.emptyCasinoStats(),
    });
    casino.resetCasinoSyncMeta();
    casino.activeHand.set(null);
  });
  await run("stocks", async () => {
    const stocks = await import("./stocks-store.ts");
    stocks.stockTrades.set([]);
  });

  // Offline status stores (DB contents are removed via deleteDatabase).
  await run("offline-status", async () => {
    const offline = await import("./offline.ts");
    offline.offlineStatus.set({
      stale: false,
      savedAt: null,
      pages: {},
      lastSyncAt: null,
    });
    offline.offlineStorageState.set({
      full: false,
      message: null,
      persisted: null,
    });
  });

  // In-memory diagnostics / AI helper caches.
  await run("ai-diagnostics", async () => {
    const diag = await import("./ai-diagnostics.ts");
    diag.clearAiDiagnostics();
  });
  await run("ai-files", async () => {
    const files = await import("./ai-files.ts");
    files.__clearFileState();
  });
  await run("ai-context", async () => {
    const ctx = await import("./ai-context.ts");
    ctx.aiPageContext.set(null);
  });
  await run("web-circuit", async () => {
    const circuit = await import("./web-circuit.ts");
    circuit.resetWebCircuit();
  });

  // Browser-only in-memory resets that pull larger/runtime-heavy modules.
  if (typeof window !== "undefined") {
    await run("sync", async () => {
      const sync = await import("./sync-service.ts");
      sync.stopAutoSync();
    });
    await run("ai-pending", async () => {
      const tools = await import("./web-ai-tools.ts");
      tools.__clearPendingForTests();
      tools.__clearCalendarUndoForTests();
    });
    await run("ai-schedule-undo", async () => {
      const schedule = await import("./ai-schedule.ts");
      schedule.__clearUndoForTests();
    });
  }
}

/**
 * Wipe every piece of Friday's local browser/app data. Best-effort: single
 * failures are collected in the result and never throw. Platform cleanup
 * (server revoke, desktop keyring) can be plugged in via `beforeWipe` /
 * `afterWipe`.
 */
export async function wipeAllLocalData(
  options: WipeAllOptions = {},
): Promise<WipeResult> {
  const env = resolveEnv(options);
  const result: WipeResult = {
    ok: true,
    failures: [],
    blocked: [],
    deletedDatabases: [],
    deletedCaches: [],
    removedLocalStorageKeys: [],
    removedSessionStorageKeys: [],
  };

  // Platform-specific best-effort hook first (e.g. revoke + keyring logout).
  if (typeof options.beforeWipe === "function") {
    try {
      await options.beforeWipe();
    } catch (e) {
      result.failures.push({ what: "beforeWipe", reason: errorMessage(e) });
    }
  }

  if (options.clearMemoryStores !== false) {
    await clearInMemoryStores(result.failures);
  }

  // Close cached IndexedDB connections first so deleteDatabase() is not
  // blocked by an open module connection.
  await closeFridayDbConnections();

  // IndexedDB: delete in parallel so one blocked/timeout never serializes.
  if (env.indexedDB) {
    const idb = env.indexedDB;
    const names = await collectFridayDatabaseNames(idb);
    const timeoutMs = options.deleteTimeoutMs ?? 2000;
    const outcomes = await Promise.all(
      names.map(async (name) => ({
        name,
        outcome: await deleteIndexedDatabase(idb, name, timeoutMs),
      })),
    );
    for (const { name, outcome } of outcomes) {
      switch (outcome.status) {
        case "deleted":
          result.deletedDatabases.push(name);
          break;
        case "blocked":
          result.blocked.push({ what: `indexeddb:${name}`, reason: "blocked" });
          break;
        case "error":
          result.failures.push({
            what: `indexeddb:${name}`,
            reason: outcome.reason,
          });
          break;
        case "timeout":
          result.failures.push({
            what: `indexeddb:${name}`,
            reason: outcome.reason,
          });
          break;
      }
    }
  }

  await clearFridayCaches(env.caches, result);

  // Clear storage last: importing/resetting the stores above can write their
  // initial values back to localStorage through module subscriptions.
  await clearStorageKeys(env.localStorage, "local", {
    keys: result.removedLocalStorageKeys,
    failures: result.failures,
  });
  await clearStorageKeys(env.sessionStorage, "session", {
    keys: result.removedSessionStorageKeys,
    failures: result.failures,
  });

  if (typeof options.afterWipe === "function") {
    try {
      await options.afterWipe();
    } catch (e) {
      result.failures.push({ what: "afterWipe", reason: errorMessage(e) });
    }
  }

  result.ok = result.failures.length === 0 && result.blocked.length === 0;
  return result;
}
