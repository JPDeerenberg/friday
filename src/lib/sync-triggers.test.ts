/**
 * Unit tests for automatic sync triggers (Phase 1.3).
 *
 * Uses node:test fake timers and a minimal window/document/localStorage stub
 * so store changes, focus, visibility and backoff behave like the browser.
 */
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

const BASE_NOW = Date.UTC(2026, 11, 10, 12, 0, 0);

type Listener = (event: any) => void;
const winListeners = new Map<string, Set<Listener>>();
const docListeners = new Map<string, Set<Listener>>();
const lsMap = new Map<string, string>();

function addListener(
  map: Map<string, Set<Listener>>,
  type: string,
  fn: Listener,
) {
  let set = map.get(type);
  if (!set) {
    set = new Set();
    map.set(type, set);
  }
  set.add(fn);
}
function removeListener(
  map: Map<string, Set<Listener>>,
  type: string,
  fn: Listener,
) {
  map.get(type)?.delete(fn);
}
function dispatch(map: Map<string, Set<Listener>>, event: any) {
  for (const fn of [...(map.get(event.type) ?? [])]) fn(event);
}

const localStorageStub = {
  get length() {
    return lsMap.size;
  },
  clear() {
    lsMap.clear();
  },
  getItem(key: string) {
    return lsMap.has(String(key)) ? (lsMap.get(String(key)) ?? null) : null;
  },
  key(index: number) {
    return [...lsMap.keys()][index] ?? null;
  },
  removeItem(key: string) {
    lsMap.delete(String(key));
  },
  setItem(key: string, value: string) {
    lsMap.set(String(key), String(value));
  },
};

const windowStub: any = {
  localStorage: localStorageStub,
  addEventListener: (type: string, fn: Listener) =>
    addListener(winListeners, type, fn),
  removeEventListener: (type: string, fn: Listener) =>
    removeListener(winListeners, type, fn),
  dispatchEvent: (event: any) => {
    dispatch(winListeners, event);
    return true;
  },
  location: { href: "http://localhost/", origin: "http://localhost" },
};

const documentStub: any = {
  hidden: false,
  visibilityState: "visible",
  addEventListener: (type: string, fn: Listener) =>
    addListener(docListeners, type, fn),
  removeEventListener: (type: string, fn: Listener) =>
    removeListener(docListeners, type, fn),
  dispatchEvent: (event: any) => {
    dispatch(docListeners, event);
    return true;
  },
};

(globalThis as any).window = windowStub;
(globalThis as any).document = documentStub;
(globalThis as any).localStorage = localStorageStub;

const triggers = await import("./sync-triggers.ts");
const stores = await import("./stores.ts");
const questsStore = await import("./quests-store.ts");
const stocksStore = await import("./stocks-store.ts");
const stocksMod = await import("./stocks.ts");

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function tick(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await settle();
}

function fireWindow(type: string): void {
  dispatch(winListeners, { type });
}

function fireVisibility(hidden: boolean): void {
  documentStub.hidden = hidden;
  documentStub.visibilityState = hidden ? "hidden" : "visible";
  dispatch(docListeners, { type: "visibilitychange" });
}

function start(
  run: (reason: string) => Promise<void> | void,
  extra: Partial<Parameters<typeof triggers.startSyncTriggers>[0]> = {},
): string[] {
  const calls: string[] = [];
  triggers.startSyncTriggers({
    personId: 1,
    run: (reason) => {
      calls.push(reason);
      return run(reason);
    },
    random: () => 0.5,
    ...extra,
  });
  return calls;
}

function changeScan(token: string): void {
  stores.letterScan.set([{ token } as any]);
}

beforeEach(() => {
  triggers.stopSyncTriggers();
  lsMap.clear();
  winListeners.clear();
  docListeners.clear();
  documentStub.hidden = false;
  documentStub.visibilityState = "visible";
  mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: BASE_NOW,
  });
});

afterEach(() => {
  triggers.stopSyncTriggers();
  mock.timers.reset();
});

describe("sync triggers (Phase 1.3)", () => {
  it("debounces changes until 15 s of quiet", async () => {
    const calls = start(() => {});
    changeScan("A");
    await tick(10_000);
    changeScan("B");
    await tick(14_000);
    assert.equal(calls.length, 0);
    await tick(1_000);
    assert.equal(calls.length, 1);
    assert.equal(triggers.getLastSyncTriggerReason(), "change");
    await tick(120_000);
    assert.equal(calls.length, 1);
  });

  it("keeps at least 60 s between automatic runs", async () => {
    const calls = start(() => {});
    changeScan("A");
    await tick(15_000);
    assert.equal(calls.length, 1);
    changeScan("B");
    await tick(59_000);
    assert.equal(calls.length, 1);
    await tick(1_000);
    assert.equal(calls.length, 2);
  });

  it("ignores changes made while sync is applying remote entries", async () => {
    const calls = start(() => {});
    await triggers.withSyncTriggersSuppressed(async () => {
      changeScan("suppressed");
      localStorageStub.setItem(
        "calendar_overrides",
        JSON.stringify({ 1: "x" }),
      );
      await Promise.resolve();
    });
    await tick(30_000);
    assert.equal(calls.length, 0);
  });

  it("syncs on window focus only when the last sync is over 60 s old", async () => {
    const calls = start(() => {});
    fireWindow("focus");
    await settle();
    assert.equal(calls.length, 1);
    fireWindow("focus");
    await settle();
    assert.equal(calls.length, 1);
    await tick(30_000);
    fireWindow("focus");
    await settle();
    assert.equal(calls.length, 1);
    await tick(31_000);
    fireWindow("focus");
    await settle();
    assert.equal(calls.length, 2);
  });

  it("flushes pending changes at once when the app becomes hidden", async () => {
    const calls = start(() => {});
    changeScan("A");
    await tick(5_000);
    assert.equal(calls.length, 0);
    fireVisibility(true);
    await settle();
    assert.equal(calls.length, 1);
    assert.equal(triggers.getLastSyncTriggerReason(), "hidden");
  });

  it("backs off after a 429 and retries later", async () => {
    let attempt = 0;
    const calls = start(async () => {
      attempt += 1;
      if (attempt === 1) {
        const err: any = new Error("te veel verzoeken");
        err.status = 429;
        throw err;
      }
    });
    changeScan("A");
    await tick(15_000);
    assert.equal(attempt, 1);
    changeScan("B");
    await tick(14_000);
    assert.equal(attempt, 1);
    await tick(45_000);
    assert.equal(attempt, 1);
    await tick(1_000);
    assert.equal(attempt, 2);
    assert.deepEqual(
      triggers.getSyncTriggerHistory().map((r) => r.reason),
      ["change", "retry"],
    );
    assert.equal(calls.length, 2);
  });

  it("buying a stock pushes exactly once after 15 s of quiet", async () => {
    await questsStore.awardXp(1000, { id: "trigger-test-seed" });
    const calls = start(() => {});
    const outcome = stocksStore.buyShares(
      {
        ticker: "KPN",
        priceMicro: 1 * stocksMod.MICRO_PER_EURO,
        date: "2026-12-10",
      },
      60 * stocksMod.MICRO_PER_SHARE,
      {
        id: "trade:trigger-test",
        t: BASE_NOW,
        device: "trigger-test-device",
        allowStale: true,
      },
    );
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    await tick(14_999);
    assert.equal(calls.length, 0);
    await tick(1);
    assert.equal(calls.length, 1);
    await tick(120_000);
    assert.equal(calls.length, 1);
  });

  it("watches same-tab localStorage writes for calendar overrides", async () => {
    const calls = start(() => {});
    localStorageStub.setItem(
      "calendar_overrides",
      JSON.stringify({ 1: "aangepast" }),
    );
    await tick(15_000);
    assert.equal(calls.length, 1);
  });
});
