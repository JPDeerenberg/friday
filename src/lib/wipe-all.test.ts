/**
 * Full local wipe tests (Stage 6 prep).
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/wipe-all.test.ts
 * (or plain `node src/lib/wipe-all.test.ts`; this file imports
 * `fake-indexeddb/auto` itself and does not need the DOM hook.)
 */
import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";

import {
  FRIDAY_DB_NAMES,
  FRIDAY_EXPLICIT_STORAGE_KEYS,
  FRIDAY_KNOWN_STORAGE_KEYS,
  FRIDAY_SESSION_STORAGE_KEYS,
  collectFridayDatabaseNames,
  collectFridayStorageKeys,
  deleteIndexedDatabase,
  isFridayCacheName,
  isFridayDatabaseName,
  isFridaySessionStorageKey,
  isFridayStorageKey,
  wipeAllLocalData,
  type WipeEnvironment,
} from "./wipe-all.ts";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(String(key)) ?? null;
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(String(key));
  }

  setItem(key: string, value: string): void {
    this.map.set(String(key), String(value));
  }

  keys(): string[] {
    return [...this.map.keys()];
  }
}

function seedKey(storage: MemoryStorage, key: string, value = "1"): void {
  storage.setItem(key, value);
}

function seedDb(name: string, value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("store")) {
        db.createObjectStore("store");
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("store", "readwrite");
      tx.objectStore("store").put(value, "key");
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

function readDbValue(name: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("store", "readonly");
      const get = tx.objectStore("store").get("key");
      get.onsuccess = () => {
        const value = get.result;
        db.close();
        resolve(value);
      };
      get.onerror = () => {
        db.close();
        reject(get.error);
      };
    };
  });
}

function deleteDbRaw(name: string): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

async function listDbNames(): Promise<string[]> {
  const listed = (await indexedDB.databases?.()) ?? [];
  return listed
    .map((db) => db.name)
    .filter((name): name is string => typeof name === "string");
}

function mockCaches(initial: string[]) {
  const map = new Map(initial.map((name) => [name, name]));
  const api: Pick<CacheStorage, "keys" | "delete"> = {
    async keys() {
      return [...map.keys()];
    },
    async delete(key: string) {
      return map.delete(String(key));
    },
  };
  return { map, api };
}

test("blocked/error/timeout deleteDatabase resolves quickly and does not hang", async () => {
  const calls: string[] = [];
  const stub = {
    async databases() {
      return [
        { name: "friday-blocked", version: 1 },
        { name: "friday-error", version: 1 },
        { name: "friday-hang", version: 1 },
        { name: "other-app", version: 1 },
      ];
    },
    deleteDatabase(name: string) {
      calls.push(name);
      const req = {} as IDBOpenDBRequest;
      if (name === "friday-blocked") {
        queueMicrotask(() =>
          req.onblocked?.(new Event("blocked") as IDBVersionChangeEvent),
        );
      } else if (name === "friday-error") {
        queueMicrotask(() => {
          Object.defineProperty(req, "error", {
            configurable: true,
            value: new Error("boom"),
          });
          req.onerror?.(new Event("error"));
        });
      } else if (name === "friday-hang") {
        // Deliberately never fires any event -> timeout path.
      } else {
        queueMicrotask(() => req.onsuccess?.(new Event("success")));
      }
      return req;
    },
  } as unknown as IDBFactory;

  const started = Date.now();
  const result = await wipeAllLocalData({
    env: {
      indexedDB: stub,
      localStorage: null,
      sessionStorage: null,
      caches: null,
    },
    clearMemoryStores: false,
    deleteTimeoutMs: 25,
  });
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1000, `wipe must not hang (took ${elapsed}ms)`);
  assert.equal(result.ok, false);
  assert.ok(result.blocked.some((b) => b.what === "indexeddb:friday-blocked"));
  assert.ok(
    result.failures.some(
      (f) => f.what === "indexeddb:friday-error" && /boom/.test(f.reason),
    ),
  );
  assert.ok(
    result.failures.some(
      (f) => f.what === "indexeddb:friday-hang" && /timeout/.test(f.reason),
    ),
  );
  assert.ok(result.deletedDatabases.includes("friday-cache"));
  assert.ok(!calls.includes("other-app"), "non-Friday DB must not be deleted");
});

test("wipe removes all Friday IndexedDBs, storage keys and caches, keeps other app data", async () => {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const caches = mockCaches(["friday-2.27.0", "friday-old", "other-cache"]);

  // Seed every documented Friday DB + an unknown prefixed DB + another app.
  for (const name of [...FRIDAY_DB_NAMES, "friday-custom-db"]) {
    await seedDb(name, `data:${name}`);
  }
  await seedDb("other-app", "keep-me");

  for (const key of FRIDAY_KNOWN_STORAGE_KEYS) {
    seedKey(local, key, `value:${key}`);
  }
  seedKey(local, "friday_future_key", "future");
  seedKey(local, "other-app", "keep-me");
  seedKey(local, "other_settings", "keep-me-too");

  for (const key of FRIDAY_SESSION_STORAGE_KEYS) {
    seedKey(session, key, "1");
  }
  seedKey(session, "friday_tab_state", "1");
  seedKey(session, "other-session", "keep");

  const savedLocalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: local,
  });

  try {
    const result = await wipeAllLocalData({
      env: {
        indexedDB,
        localStorage: local,
        sessionStorage: session,
        caches: caches.api,
      },
    });

    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.blocked, []);

    const dbNames = await listDbNames();
    for (const name of [...FRIDAY_DB_NAMES, "friday-custom-db"]) {
      assert.ok(!dbNames.includes(name), `Friday DB still exists: ${name}`);
      assert.ok(
        result.deletedDatabases.includes(name),
        `expected delete report for ${name}`,
      );
    }
    assert.ok(dbNames.includes("other-app"), "other-app DB must survive");
    assert.equal(await readDbValue("other-app"), "keep-me");

    for (const key of [...FRIDAY_KNOWN_STORAGE_KEYS, "friday_future_key"]) {
      assert.equal(local.getItem(key), null, `Friday key survived: ${key}`);
    }
    assert.equal(local.getItem("other-app"), "keep-me");
    assert.equal(local.getItem("other_settings"), "keep-me-too");

    for (const key of [...FRIDAY_SESSION_STORAGE_KEYS, "friday_tab_state"]) {
      assert.equal(session.getItem(key), null, `session key survived: ${key}`);
    }
    assert.equal(session.getItem("other-session"), "keep");

    assert.deepEqual([...caches.map.keys()], ["other-cache"]);
    assert.ok(result.deletedCaches.includes("friday-2.27.0"));
    assert.ok(result.deletedCaches.includes("friday-old"));
    assert.ok(!result.deletedCaches.includes("other-cache"));
  } finally {
    if (savedLocalDescriptor) {
      Object.defineProperty(globalThis, "localStorage", savedLocalDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
    await deleteDbRaw("other-app");
  }
});

test("documented name lists and pure predicates cover all discovered Friday keys/dbs", () => {
  // Keep this explicit test list in sync with the source grep (see comments
  // in wipe-all.ts for file references).
  const discoveredKeys = [
    "user_settings",
    "letter_grade_scan",
    "grade_combinations",
    "calendar_overrides",
    "bronnen_current_items",
    "bronnen_path_history",
    "grades_ui_state",
    "grade_snapshots",
    "friday_quests_v1",
    "friday_xp_ledger_v1",
    "friday_device_id_v1",
    "friday_xp_pending_v1",
    "friday_sync_settings_v1",
    "friday_sync_meta_v1",
    "friday_sync_backup_v1",
    "friday_sync_orphans_v1",
    "friday_sync_lease_v1",
    "friday_sync_log_v1",
    "friday_casino_v1",
    "friday_blackjack_hand_v1",
    "friday_stocks_trades_v1",
    "friday_stocks_v1",
    "friday_stocks_legacy_imported_v1",
    "friday_casino_own_v1",
    "friday_casino_base_v1",
    "friday_cards_meta_v1",
    "friday_trusted_highwater_v1",
    "friday_trusted_serverdate_v1",
    "friday_notification_prefs",
    "friday_friends_v1",
    "friday_teachers_seen",
    "friday_onboarding_done",
    "friday_seen_changelog",
    "friday_install_dismissed",
    "friday_pending_todo_add",
    "friday_pending_plan_add",
    "friday_grade_reveal_v2",
    "friday_grade_reveal",
    "friday_widget_snapshot_v1",
    "friday_effects_tier",
    "friday-ai-mode",
    "friday-ai-last-conversation",
    "friday-plan-suggestions-dismissed",
    "friday-update-check",
    "friday-update-dismissed",
  ];
  for (const key of discoveredKeys) {
    assert.ok(FRIDAY_KNOWN_STORAGE_KEYS.includes(key), `missing key: ${key}`);
    assert.equal(isFridayStorageKey(key), true, `not a Friday key: ${key}`);
  }
  assert.deepEqual(
    [...FRIDAY_KNOWN_STORAGE_KEYS].sort(),
    [...discoveredKeys].sort(),
  );
  assert.deepEqual([...FRIDAY_EXPLICIT_STORAGE_KEYS].sort(), [
    "bronnen_current_items",
    "bronnen_path_history",
    "calendar_overrides",
    "grade_combinations",
    "grade_snapshots",
    "grades_ui_state",
    "letter_grade_scan",
    "user_settings",
  ]);

  assert.equal(isFridayStorageKey("other-app"), false);
  assert.equal(isFridayStorageKey("other_settings"), false);
  assert.equal(isFridayStorageKey("theme"), false);
  assert.equal(isFridayStorageKey("friday_future"), true);

  const discoveredDbs = [
    "friday-ai",
    "friday-ai-chats",
    "friday-ai-notes",
    "friday-ai-schedule",
    "friday-cache",
    "friday-grade-memory",
    "friday-hidden-grades",
    "friday-notify",
    "friday-offline",
    "friday-session",
    "friday-todos",
    "friday-token-refresh",
  ];
  for (const name of discoveredDbs) {
    assert.ok(FRIDAY_DB_NAMES.includes(name), `missing db: ${name}`);
    assert.equal(isFridayDatabaseName(name), true);
  }
  assert.equal(isFridayDatabaseName("other-app"), false);
  assert.equal(isFridayDatabaseName("friday_custom"), true);
  assert.equal(isFridayCacheName("friday-2.27.0"), true);
  assert.equal(isFridayCacheName("other-cache"), false);
  assert.equal(isFridaySessionStorageKey("demo:active"), true);
  assert.equal(isFridaySessionStorageKey("friday_tab_state"), true);
  assert.equal(isFridaySessionStorageKey("other-session"), false);

  const storage = new MemoryStorage();
  for (const key of ["friday_a", "user_settings", "other", "theme"]) {
    seedKey(storage, key);
  }
  assert.deepEqual(collectFridayStorageKeys(storage, "local").sort(), [
    "friday_a",
    "user_settings",
  ]);
  assert.deepEqual(collectFridayStorageKeys(null), []);
});

test("collectFridayDatabaseNames falls back to known list when databases() is missing or rejects", async () => {
  const missing = { deleteDatabase: () => ({}) } as unknown as IDBFactory;
  const names = await collectFridayDatabaseNames(missing);
  assert.deepEqual([...names].sort(), [...FRIDAY_DB_NAMES].sort());

  const rejecting = {
    async databases() {
      throw new Error("not supported");
    },
  } as unknown as IDBFactory;
  assert.deepEqual(
    [...(await collectFridayDatabaseNames(rejecting))].sort(),
    [...FRIDAY_DB_NAMES].sort(),
  );

  const listing = {
    async databases() {
      return [
        { name: "friday-extra", version: 1 },
        { name: "friday_extra2", version: 1 },
        { name: "other-app", version: 1 },
      ];
    },
  } as unknown as IDBFactory;
  const listed = await collectFridayDatabaseNames(listing);
  assert.ok(listed.includes("friday-extra"));
  assert.ok(listed.includes("friday_extra2"));
  assert.ok(!listed.includes("other-app"));
  assert.deepEqual(await collectFridayDatabaseNames(null), []);
});

test("wipe is idempotent on an empty environment and supports null/absent globals", async () => {
  const env: WipeEnvironment = {
    indexedDB,
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
    caches: mockCaches([]).api,
  };
  const first = await wipeAllLocalData({ env, clearMemoryStores: false });
  const second = await wipeAllLocalData({ env, clearMemoryStores: false });
  assert.equal(first.ok, true, JSON.stringify(first.failures));
  assert.equal(second.ok, true, JSON.stringify(second.failures));
  assert.deepEqual(first.removedLocalStorageKeys, []);
  assert.deepEqual(second.removedLocalStorageKeys, []);
  assert.deepEqual(first.deletedCaches, []);

  const empty: WipeEnvironment = {
    indexedDB: null,
    localStorage: null,
    sessionStorage: null,
    caches: null,
  };
  const r = await wipeAllLocalData({ env: empty, clearMemoryStores: false });
  assert.equal(r.ok, true);
  assert.deepEqual(r.deletedDatabases, []);
  assert.deepEqual(r.deletedCaches, []);
});

test("hooks run best-effort around the wipe and single failures do not stop it", async () => {
  const storage = {
    length: 4,
    key(index: number) {
      return ["friday_a", "friday_b", "user_settings", "other"][index] ?? null;
    },
    removeItem(key: string) {
      if (key === "friday_a") throw new Error("storage blocked");
      this.values.delete(key);
    },
    values: new Set(["friday_a", "friday_b", "user_settings", "other"]),
  };
  const order: string[] = [];
  const result = await wipeAllLocalData({
    env: {
      indexedDB: null,
      localStorage: storage,
      sessionStorage: null,
      caches: null,
    },
    clearMemoryStores: false,
    beforeWipe() {
      order.push("before");
      throw new Error("revoke failed");
    },
    afterWipe() {
      order.push("after");
    },
  });

  assert.deepEqual(order, ["before", "after"]);
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.what === "beforeWipe"));
  assert.ok(result.failures.some((f) => f.what === "localStorage[friday_a]"));
  assert.equal(result.removedLocalStorageKeys.includes("friday_b"), true);
  assert.equal(result.removedLocalStorageKeys.includes("user_settings"), true);
  assert.equal(storage.values.has("friday_a"), true);
  assert.equal(storage.values.has("friday_b"), false);
  assert.equal(storage.values.has("other"), true);
});

test("deleteIndexedDatabase directly resolves success/blocked/error", async () => {
  const makeStub = (mode: "success" | "blocked" | "error") =>
    ({
      deleteDatabase() {
        const req = {} as IDBOpenDBRequest;
        queueMicrotask(() => {
          if (mode === "success") req.onsuccess?.(new Event("success"));
          else if (mode === "blocked")
            req.onblocked?.(new Event("blocked") as IDBVersionChangeEvent);
          else req.onerror?.(new Event("error"));
        });
        return req;
      },
    }) as unknown as IDBFactory;

  assert.deepEqual(
    await deleteIndexedDatabase(makeStub("success"), "friday-x", 50),
    { status: "deleted" },
  );
  assert.deepEqual(
    await deleteIndexedDatabase(makeStub("blocked"), "friday-x", 50),
    { status: "blocked" },
  );
  const err = await deleteIndexedDatabase(makeStub("error"), "friday-x", 50);
  assert.equal(err.status, "error");
});

test("Node environment without browser globals is a safe no-op with a result", async () => {
  const names = ["indexedDB", "localStorage", "sessionStorage", "caches"];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const name of names) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    try {
      delete (globalThis as Record<string, unknown>)[name];
    } catch {
      // ignore: test still covers null env below
    }
  }
  try {
    const result = await wipeAllLocalData();
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.blocked, []);
    assert.deepEqual(result.deletedDatabases, []);
    assert.deepEqual(result.deletedCaches, []);
    assert.deepEqual(result.removedLocalStorageKeys, []);
    assert.deepEqual(result.removedSessionStorageKeys, []);
  } finally {
    for (const name of names) {
      const desc = saved.get(name);
      if (desc) Object.defineProperty(globalThis, name, desc);
      else {
        try {
          delete (globalThis as Record<string, unknown>)[name];
        } catch {
          // ignore
        }
      }
    }
  }
});
