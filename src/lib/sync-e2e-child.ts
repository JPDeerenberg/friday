/**
 * Child-process runner for the sync end-to-end harness (sync-e2e-harness.ts).
 *
 * One invocation = one simulated device step. App stores are module
 * singletons, so every step runs in a fresh Node process with its own
 * localStorage (backed by a JSON file) and fake-indexeddb (snapshot/restore
 * between steps). The fake Magister calendar also lives in a shared JSON file.
 */
import "fake-indexeddb/auto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [deviceDir, commandJson] = process.argv.slice(2);
if (!deviceDir || !commandJson) {
  console.error("usage: sync-e2e-child.ts <deviceDir> <commandJson>");
  process.exit(2);
}
const command = JSON.parse(commandJson) as {
  op: string;
  args?: Record<string, any>;
  calendarFile: string;
};
const args = command.args ?? {};

// ------------------------------------------------------------ localStorage

const LS_FILE = path.join(deviceDir, "localStorage.json");
const INDEXEDDB_FILE = path.join(deviceDir, "indexeddb.json");

function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

const lsMap = new Map<string, string>(
  Object.entries(readJsonFile<Record<string, string>>(LS_FILE, {})),
);

function persistLocalStorage(): void {
  writeFileSync(LS_FILE, JSON.stringify(Object.fromEntries(lsMap)));
}

const localStorageStub: Storage = {
  get length() {
    return lsMap.size;
  },
  clear() {
    lsMap.clear();
    persistLocalStorage();
  },
  getItem(key: string) {
    return lsMap.get(String(key)) ?? null;
  },
  key(index: number) {
    return [...lsMap.keys()][index] ?? null;
  },
  removeItem(key: string) {
    lsMap.delete(String(key));
    persistLocalStorage();
  },
  setItem(key: string, value: string) {
    lsMap.set(String(key), String(value));
    persistLocalStorage();
  },
};
(globalThis as any).localStorage = localStorageStub;

// -------------------------------------------------------------------- window

if (typeof (globalThis as any).CustomEvent === "undefined") {
  (globalThis as any).CustomEvent = class CustomEvent extends Event {
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      super(type);
      this.detail = init?.detail;
    }
  };
}
(globalThis as any).window = {
  localStorage: localStorageStub,
  indexedDB: (globalThis as any).indexedDB,
  dispatchEvent: () => true,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  location: { href: "http://localhost/", origin: "http://localhost" },
};

// ------------------------------------------------------- IndexedDB snapshot

interface IdbIndexSnap {
  name: string;
  keyPath: string | string[];
  unique: boolean;
  multiEntry: boolean;
}
interface IdbStoreSnap {
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: IdbIndexSnap[];
  records: Array<{ key: unknown; value: unknown }>;
}
interface IdbDbSnap {
  name: string;
  version: number;
  stores: Record<string, IdbStoreSnap>;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request"));
  });
}

function openIdb(
  name: string,
  version?: number,
  upgrade?: (db: IDBDatabase) => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req =
      version === undefined
        ? indexedDB.open(name)
        : indexedDB.open(name, version);
    req.onupgradeneeded = () => upgrade?.(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open"));
    req.onblocked = () => reject(new Error(`IndexedDB blocked: ${name}`));
  });
}

async function snapshotIndexedDb(): Promise<IdbDbSnap[]> {
  const listed =
    typeof indexedDB.databases === "function"
      ? await indexedDB.databases()
      : [];
  const out: IdbDbSnap[] = [];
  for (const info of listed) {
    if (!info.name) continue;
    const db = await openIdb(info.name, info.version);
    const stores: Record<string, IdbStoreSnap> = {};
    for (const storeName of Array.from(db.objectStoreNames)) {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const indexes: IdbIndexSnap[] = [];
      for (const indexName of Array.from(store.indexNames)) {
        const index = store.index(indexName);
        indexes.push({
          name: indexName,
          keyPath: index.keyPath as string | string[],
          unique: index.unique,
          multiEntry: index.multiEntry,
        });
      }
      const keys = await idbRequest(store.getAllKeys());
      const values = await idbRequest(store.getAll());
      stores[storeName] = {
        keyPath: store.keyPath as string | string[] | null,
        autoIncrement: store.autoIncrement,
        indexes,
        records: keys.map((key, i) => ({
          key: JSON.parse(JSON.stringify(key)),
          value:
            values[i] === undefined
              ? null
              : JSON.parse(JSON.stringify(values[i])),
        })),
      };
    }
    db.close();
    out.push({ name: info.name, version: info.version ?? 1, stores });
  }
  return out;
}

async function restoreIndexedDb(snapshot: IdbDbSnap[]): Promise<void> {
  for (const dbSnap of snapshot) {
    const db = await openIdb(dbSnap.name, dbSnap.version, (database) => {
      for (const [storeName, storeSnap] of Object.entries(dbSnap.stores)) {
        const store = database.createObjectStore(storeName, {
          ...(storeSnap.keyPath != null ? { keyPath: storeSnap.keyPath } : {}),
          autoIncrement: storeSnap.autoIncrement,
        });
        for (const idx of storeSnap.indexes) {
          store.createIndex(idx.name, idx.keyPath, {
            unique: idx.unique,
            multiEntry: idx.multiEntry,
          });
        }
      }
    });
    const storeNames = Object.keys(dbSnap.stores);
    if (storeNames.length > 0) {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeNames, "readwrite");
        for (const [storeName, storeSnap] of Object.entries(dbSnap.stores)) {
          const store = tx.objectStore(storeName);
          for (const rec of storeSnap.records) {
            if (storeSnap.keyPath == null)
              store.put(rec.value, rec.key as IDBValidKey);
            else store.put(rec.value);
          }
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB restore"));
      });
    }
    db.close();
  }
}

// ------------------------------------------------------- fake Magister calendar

type FakeCalEvent = {
  Id: number;
  Start: string;
  Einde: string;
  Omschrijving: string;
  Inhoud: string;
  Links: Array<{ Rel: string; Href: string }>;
};

function readCalendar(): FakeCalEvent[] {
  return readJsonFile<FakeCalEvent[]>(command.calendarFile, []);
}

function writeCalendar(events: FakeCalEvent[]): void {
  writeFileSync(command.calendarFile, JSON.stringify(events));
}

type CalendarFault = {
  /** Store the event server-side but fail the response (lost ack). */
  storeThenFailCreate?: boolean;
  failDelete?: boolean;
};

function makeCalendarApi(failOps: string[], fault: CalendarFault = {}) {
  const fail = (op: string) => {
    if (failOps.includes(op)) throw new Error("network error");
  };
  return {
    async getCalendarEvents(
      _personId: number,
      start: string,
      end: string,
    ): Promise<any[]> {
      fail("get");
      const startDate = String(start).slice(0, 10);
      const endDate = String(end).slice(0, 10);
      return readCalendar().filter((event) => {
        const date = String(event.Start ?? "").slice(0, 10);
        return date >= startDate && date <= endDate;
      });
    },
    async createCalendarEvent(params: {
      personId: number;
      start: string;
      einde: string;
      omschrijving: string;
      inhoud?: string;
    }): Promise<void> {
      fail("create");
      const events = readCalendar();
      const id = events.reduce((max, e) => Math.max(max, e.Id), 0) + 1;
      events.push({
        Id: id,
        Start: params.start,
        Einde: params.einde,
        Omschrijving: params.omschrijving,
        Inhoud: params.inhoud ?? "",
        Links: [
          {
            Rel: "Self",
            Href: `/api/personen/${params.personId}/afspraken/${id}`,
          },
        ],
      });
      writeCalendar(events);
      if (fault.storeThenFailCreate) throw new Error("network error");
    },
    async deleteCalendarEvent(selfUrl: string): Promise<void> {
      if (fault.failDelete) throw new Error("network error");
      fail("delete");
      const id = Number(String(selfUrl).match(/afspraken\/(\d+)$/)?.[1]);
      const events = readCalendar();
      const next = events.filter((event) => {
        if (Number.isFinite(id) && event.Id === id) return false;
        const href = event.Links?.find((l) => l.Rel === "Self")?.Href ?? "";
        return href.replace("/api/", "") !== selfUrl.replace(/^\/?api\//, "");
      });
      writeCalendar(next);
    },
  };
}

// ------------------------------------------------------------------- actions

async function runAction(): Promise<unknown> {
  switch (command.op) {
    case "sync": {
      const sync = await import("./sync-service.ts");
      sync.__setSyncCalendarApiForTests(
        makeCalendarApi(
          args.failCalendar ?? [],
          args.calendarFault ?? {},
        ) as any,
      );
      const { get } = await import("svelte/store");
      let logAtOk: boolean | null = null;
      const unsubscribe = sync.syncStatus.subscribe((status) => {
        if (status.state !== "ok") return;
        try {
          const raw = localStorage.getItem("friday_sync_log_v1");
          const runs = raw ? JSON.parse(raw) : [];
          logAtOk = Array.isArray(runs) && runs.length > 0;
        } catch {
          logAtOk = false;
        }
      });
      try {
        const result = await sync.runSync(args.personId ?? 1, {
          direction: args.direction ?? "both",
        });
        return {
          ok: true,
          result,
          status: get(sync.syncStatus),
          logAtOk,
          meta: JSON.parse(localStorage.getItem("friday_sync_meta_v1") ?? "{}"),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: get(sync.syncStatus),
          logAtOk,
          meta: JSON.parse(localStorage.getItem("friday_sync_meta_v1") ?? "{}"),
        };
      } finally {
        unsubscribe();
      }
    }
    case "updateSettings": {
      const { userSettings } = await import("./stores.ts");
      const { get } = await import("svelte/store");
      userSettings.update((s: any) => ({ ...s, ...(args.patch ?? {}) }));
      return get(userSettings);
    }
    case "saveNotes": {
      const notes = await import("./ai-notes.ts");
      const current = await notes.getNotes();
      await notes.saveNotes(String(args.content ?? ""), current.revision);
      return await notes.getNotes();
    }
    case "awardXp": {
      const store = await import("./quests-store.ts");
      const { get } = await import("svelte/store");
      const ok = store.awardXp(args.amount, args.opts ?? {});
      return { ok, xp: get(store.quests).xp, ledger: get(store.xpLedger) };
    }
    case "buyStock": {
      const store = await import("./stocks-store.ts");
      const outcome = store.buyShares(
        {
          ticker: args.ticker,
          priceMicro: args.priceMicro,
          date: args.date,
          fetchedAtMs: args.fetchedAtMs,
        },
        args.qtyMicro,
        {
          ...(args.id !== undefined ? { id: args.id } : {}),
          ...(args.t !== undefined ? { t: args.t } : {}),
          ...(args.device !== undefined ? { device: args.device } : {}),
          ...(args.allowStale !== undefined
            ? { allowStale: args.allowStale }
            : {}),
          ...(args.nowMs !== undefined ? { nowMs: args.nowMs } : {}),
        },
      );
      return outcome;
    }
    case "sellStock": {
      const store = await import("./stocks-store.ts");
      const outcome = store.sellShares(
        {
          ticker: args.ticker,
          priceMicro: args.priceMicro,
          date: args.date,
          fetchedAtMs: args.fetchedAtMs,
        },
        args.qtyMicro,
        {
          ...(args.id !== undefined ? { id: args.id } : {}),
          ...(args.t !== undefined ? { t: args.t } : {}),
          ...(args.device !== undefined ? { device: args.device } : {}),
          ...(args.allowStale !== undefined
            ? { allowStale: args.allowStale }
            : {}),
          ...(args.nowMs !== undefined ? { nowMs: args.nowMs } : {}),
        },
      );
      return outcome;
    }
    case "friendOp": {
      const store = await import("./friends-store.ts");
      const pure = await import("./friends-state.ts");
      const now = args.now as number | undefined;
      let status: unknown = null;
      store.friends.update((s: any) => {
        switch (args.op) {
          case "import": {
            const res = pure.importFriend(s, args.snapshot, now);
            status = res.status;
            return res.state;
          }
          case "adopt":
            return pure.adoptSnapshot(s, args.id, args.snapshot, now);
          case "remove":
            return pure.removeFriend(s, args.id, now);
          case "rename":
            return pure.renameFriend(s, args.id, args.nickname, now);
          case "enable":
            return pure.setEnabled(s, args.id, args.enabled, now);
          case "setMyName":
            return pure.setMyName(s, args.name, now);
          case "markShared":
            return pure.markShared(s, args.snapshot, args.signature, now);
          default:
            throw new Error(`unknown friend op: ${args.op}`);
        }
      });
      return { status };
    }
    case "cardsOp": {
      const reveal = await import("./grade-reveal.ts");
      const { get } = await import("svelte/store");
      switch (args.op) {
        case "open":
          return reveal.recordOpen(args.card, args.ctx);
        case "reset":
          reveal.resetCollection(args.now);
          return get(reveal.gradeRevealState);
        case "showcase":
          reveal.toggleShowcase(args.id);
          return get(reveal.gradeRevealState);
        default:
          throw new Error(`unknown cards op: ${args.op}`);
      }
    }
    case "casinoOp": {
      const store = await import("./casino-store.ts");
      const { get } = await import("svelte/store");
      for (const hand of args.hands ?? [args]) {
        store.recordHand(hand.result, hand.totalWager, hand.payout);
      }
      return {
        casino: get(store.casino),
        own: store.getCasinoOwnSegment(),
        base: store.getCasinoBase(),
      };
    }
    case "questOp": {
      const store = await import("./quests-store.ts");
      const { get } = await import("svelte/store");
      if (args.op === "event") {
        store.recordQuestEvent(args.event, args.amount, args.key);
      } else if (args.op === "award") {
        store.awardXp(args.amount, args.opts ?? {});
      } else {
        throw new Error(`unknown quest op: ${args.op}`);
      }
      return {
        quests: get(store.quests),
        ledger: get(store.xpLedger),
      };
    }
    case "snapshot": {
      const { userSettings } = await import("./stores.ts");
      const { get } = await import("svelte/store");
      const notes = await import("./ai-notes.ts");
      const questsStore = await import("./quests-store.ts");
      const stocksStore = await import("./stocks-store.ts");
      const friendsStore = await import("./friends-store.ts");
      const reveal = await import("./grade-reveal.ts");
      const casinoStore = await import("./casino-store.ts");
      const settings = get(userSettings) as Record<string, unknown>;
      const keys = args.settingsKeys as string[] | undefined;
      const pickedSettings: Record<string, unknown> = {};
      for (const key of keys ?? ["startPage", "compactView", "themeColor"]) {
        pickedSettings[key] = settings[key];
      }
      const note = await notes.getNotes();
      const rawMeta = localStorage.getItem("friday_sync_meta_v1");
      const rawSettings = localStorage.getItem("friday_sync_settings_v1");
      const rawBackup = localStorage.getItem("friday_sync_backup_v1");
      const rawOrphans = localStorage.getItem("friday_sync_orphans_v1");
      const rawSyncLog = localStorage.getItem("friday_sync_log_v1");
      return {
        settings: pickedSettings,
        notes: note.content,
        notesRevision: note.revision,
        xp: get(questsStore.quests).xp,
        ledger: get(questsStore.xpLedger),
        trades: stocksStore.getStockTrades(),
        friends: get(friendsStore.friends),
        cards: get(reveal.gradeRevealState),
        ownCardsMeta: reveal.getOwnCardsMeta(),
        casino: get(casinoStore.casino),
        casinoOwn: casinoStore.getCasinoOwnSegment(),
        casinoBase: casinoStore.getCasinoBase(),
        questState: get(questsStore.quests),
        meta: rawMeta ? JSON.parse(rawMeta) : {},
        syncSettings: rawSettings ? JSON.parse(rawSettings) : null,
        backup: rawBackup ? JSON.parse(rawBackup) : null,
        orphans: rawOrphans ? JSON.parse(rawOrphans) : null,
        syncLog: rawSyncLog ? JSON.parse(rawSyncLog) : [],
      };
    }
    default:
      throw new Error(`unknown op: ${command.op}`);
  }
}

let resultFile = path.join(deviceDir, "result.json");
try {
  await restoreIndexedDb(readJsonFile<IdbDbSnap[]>(INDEXEDDB_FILE, []));
  const result = await runAction();
  writeFileSync(INDEXEDDB_FILE, JSON.stringify(await snapshotIndexedDb()));
  writeFileSync(resultFile, JSON.stringify({ ok: true, result }));
} catch (err) {
  try {
    writeFileSync(INDEXEDDB_FILE, JSON.stringify(await snapshotIndexedDb()));
  } catch {
    // keep original error
  }
  writeFileSync(
    resultFile,
    JSON.stringify({
      ok: false,
      error:
        err instanceof Error
          ? `${err.message}\n${err.stack ?? ""}`
          : String(err),
    }),
  );
  process.exitCode = 1;
}
