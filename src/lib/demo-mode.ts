/**
 * Demo mode (D6).
 *
 * A visitor can open Friday with fictional data, without a Magister account.
 * Everything is isolated from real data:
 *
 * - the flag lives in `sessionStorage["demo:active"]` (and `?demo=1`), never in
 *   a normal storage key;
 * - `localStorage` is replaced by an in-memory Storage for the demo lifetime
 *   (nothing is written to the real localStorage);
 * - IndexedDB database names get a `demo-` prefix, so the real cache/session/
 *   AI stores are never opened. `resetDemo()`/`exitDemo()` delete those demo
 *   databases again;
 * - demo tokens are clearly fake and never come from the real token store.
 *
 * The module is deliberately tiny and dependency-free: `hooks.client.ts` calls
 * `initDemoMode()` before any route/store module is loaded.
 */

/** Prefixed sessionStorage key that marks this tab as a demo. */
export const DEMO_FLAG_KEY = "demo:active";
/** Prefix for demo IndexedDB database names. */
export const DEMO_DB_PREFIX = "demo-";
/** Fixed fake person id for the demo school. */
export const DEMO_PERSON_ID = 9001;

let demoActive = false;

/** True when the current runtime is a demo. Set by installDemoIsolation(). */
export function isDemoMode(): boolean {
  return demoActive;
}

/** Parse `?demo=1` (or `#demo=1`) out of a URL without needing a browser. */
export function isDemoUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const query = url.includes("?") ? url.slice(url.indexOf("?")) : "";
    const hash = url.includes("#") ? url.slice(url.indexOf("#")) : "";
    const params = new URLSearchParams(query.replace(/^#/, ""));
    const hashParams = new URLSearchParams(hash.replace(/^#/, ""));
    return params.get("demo") === "1" || hashParams.get("demo") === "1";
  } catch {
    return false;
  }
}

/** Fake tokens for the demo session. Never usable against Magister. */
export function demoSessionTokens() {
  return {
    accessToken: "demo-access-token-not-real",
    refreshToken: "demo-refresh-token-not-real",
    expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
    apiEndpoint: "https://demo.invalid",
    personId: DEMO_PERSON_ID,
  };
}

/** A tiny in-memory Storage implementation (same surface as localStorage). */
class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();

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
}

/** `friday-cache` → `demo-friday-cache`; already-prefixed names stay as-is. */
export function demoDbName(name: string): string {
  return name.startsWith(DEMO_DB_PREFIX) ? name : DEMO_DB_PREFIX + name;
}

type DemoHost = {
  localStorage?: Storage;
  indexedDB?: IDBFactory;
  location?: { href?: string; search?: string; hash?: string };
};

function setMemoryStorage(host: DemoHost): void {
  const memory = new MemoryStorage();
  try {
    Object.defineProperty(host, "localStorage", {
      configurable: true,
      get: () => memory,
    });
    return;
  } catch {
    // Some webviews refuse to redefine window.localStorage. Fall back to
    // shadowing the instance methods, which every caller in this app uses.
    const storage = host.localStorage;
    if (!storage) return;
    const patch = (key: string, value: unknown) => {
      try {
        Object.defineProperty(storage, key, {
          configurable: true,
          value,
        });
      } catch {
        // Last resort: a demo write may fail, but it can never reach the real
        // store through the methods that did get patched.
      }
    };
    patch("getItem", (key: string) => memory.getItem(key));
    patch("setItem", (key: string, value: string) =>
      memory.setItem(key, value),
    );
    patch("removeItem", (key: string) => memory.removeItem(key));
    patch("clear", () => memory.clear());
    patch("key", (index: number) => memory.key(index));
    try {
      Object.defineProperty(storage, "length", {
        configurable: true,
        get: () => memory.length,
      });
    } catch {
      // Non-fatal: no code in the app enumerates localStorage.
    }
  }
}

function prefixIndexedDb(host: DemoHost): void {
  const idb = host.indexedDB;
  if (!idb) return;
  const originalOpen = idb.open.bind(idb);
  const originalDelete = idb.deleteDatabase.bind(idb);
  const define = (key: "open" | "deleteDatabase", value: unknown) => {
    try {
      Object.defineProperty(idb, key, { configurable: true, value });
    } catch {
      // If this fails, demo mode can still run from memory; the demo backend
      // never needs IndexedDB to answer data requests.
    }
  };
  define("open", (name: string, version?: number) =>
    originalOpen(demoDbName(String(name)), version),
  );
  define("deleteDatabase", (name: string) =>
    originalDelete(demoDbName(String(name))),
  );
  // Some webviews expose a read-only IDBFactory instance; a wrapper keeps the
  // prefix guarantee even there.
  try {
    Object.defineProperty(host, "indexedDB", {
      configurable: true,
      value: {
        open: (name: string, version?: number) =>
          originalOpen(demoDbName(String(name)), version),
        deleteDatabase: (name: string) =>
          originalDelete(demoDbName(String(name))),
        databases: () => idb.databases?.(),
        cmp: (a: IDBKeyRange | unknown, b: IDBKeyRange | unknown) =>
          idb.cmp(a as never, b as never),
      },
    });
  } catch {
    // Method-level patching above is the primary path; this is best-effort.
  }
}

/**
 * Turn the current browser into demo mode. Call before any app module loads
 * (hooks.client.ts). Idempotent.
 */
export function installDemoIsolation(
  host: DemoHost = globalThis as never,
): void {
  if (demoActive) return;
  demoActive = true;
  setMemoryStorage(host);
  prefixIndexedDb(host);
}

function setDemoFlag(win: Window | undefined): void {
  try {
    win?.sessionStorage?.setItem(DEMO_FLAG_KEY, "1");
  } catch {
    // Private browsing may block sessionStorage; the URL parameter still works
    // for this load.
  }
}

function hasDemoFlag(win: Window | undefined): boolean {
  try {
    return win?.sessionStorage?.getItem(DEMO_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

function removeDemoFlag(win: Window | undefined): void {
  try {
    win?.sessionStorage?.removeItem(DEMO_FLAG_KEY);
  } catch {
    // ignore
  }
}

/**
 * Decide whether this load is a demo and prepare isolation. Returns true when
 * demo mode is active, so the caller can lazy-load and seed the fixtures.
 */
export function initDemoMode(
  win: Window | undefined = typeof window === "undefined" ? undefined : window,
): boolean {
  if (!win) return false;
  const url = win.location?.href ?? "";
  const fromUrl = isDemoUrl(url);
  if (fromUrl) setDemoFlag(win);
  if (!fromUrl && !hasDemoFlag(win)) return false;
  installDemoIsolation(win as unknown as DemoHost);
  return true;
}

const KNOWN_DEMO_DBS = [
  "friday-session",
  "friday-cache",
  "friday-offline",
  "friday-ai",
  "friday-ai-chats",
  "friday-ai-notes",
  "friday-ai-schedule",
  "friday-hidden-grades",
  "friday-notify",
];

function deleteDb(idb: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const req = idb.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Remove every demo database (known names + anything carrying the prefix). */
export async function clearDemoDatabases(host: DemoHost): Promise<void> {
  const idb = host.indexedDB;
  if (!idb) return;
  const names = new Set(KNOWN_DEMO_DBS.map(demoDbName));
  try {
    const listed = (await idb.databases?.()) ?? [];
    for (const db of listed) {
      if (db.name?.startsWith(DEMO_DB_PREFIX)) names.add(db.name);
    }
  } catch {
    // databases() is not available everywhere; the known list still works.
  }
  await Promise.all([...names].map((name) => deleteDb(idb, name)));
}

/** Clear demo state (memory storage + demo databases) without reloading. */
export async function resetDemoState(
  host: DemoHost = globalThis as never,
): Promise<void> {
  try {
    host.localStorage?.clear();
  } catch {
    // ignore
  }
  await clearDemoDatabases(host);
}

/** Clear demo state and reload; the next load seeds a fresh demo. */
export function resetDemo(): void {
  if (typeof window === "undefined") return;
  const win = window;
  void resetDemoState(win as unknown as DemoHost).finally(() => {
    win.location.reload();
  });
}

/** Leave demo mode permanently: clear demo data, flag and `?demo=1`, reload. */
export function exitDemo(): void {
  if (typeof window === "undefined") return;
  const win = window;
  removeDemoFlag(win);
  let cleanUrl: string | null = null;
  try {
    const url = new URL(win.location.href);
    url.searchParams.delete("demo");
    const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
    if (hash.has("demo")) {
      hash.delete("demo");
      url.hash = hash.toString() ? `#${hash.toString()}` : "";
    }
    cleanUrl = url.toString();
    win.history.replaceState(null, "", cleanUrl);
  } catch {
    // history may be unavailable in a native webview. The fallback below
    // navigates to the clean URL instead of reloading into `?demo=1` again.
  }
  void resetDemoState(win as unknown as DemoHost).finally(() => {
    if (cleanUrl && isDemoUrl(win.location.href)) {
      win.location.assign(cleanUrl);
    } else {
      win.location.reload();
    }
  });
}

/** Enter demo mode from a button: remember the flag, then reload into it. */
export function enterDemo(): void {
  if (typeof window === "undefined") return;
  setDemoFlag(window);
  window.location.reload();
}
