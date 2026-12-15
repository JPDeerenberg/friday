/**
 * X-3 sync gate: with sync enabled, card/seed XP is queued before the first
 * successful sync of the session and flushed idempotently afterwards.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

class MemStorage {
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
}

const storage = new MemStorage();
globalThis.localStorage = storage as unknown as Storage;
// Sync enabled with quests category enabled (the default).
storage.setItem(
  "friday_sync_settings_v1",
  JSON.stringify({ enabled: true, categories: { quests: { enabled: true } } }),
);

const store = await import("./quests-store.ts");
const ledger = await import("./xp-ledger.ts");
const { get } = await import("svelte/store");

describe("X-3 card XP waits for the first successful sync of the session", () => {
  it("queues card/seed credits without touching the balance until sync completes", () => {
    assert.equal(store.isXpSyncGating(), true);
    assert.equal(store.isXpSyncSessionReady(), false);
    assert.equal(store.creditCardXpOnce(777, 25), false);
    assert.equal(get(store.quests).xp, 0);
    assert.equal(get(store.xpLedger).length, 0);
    const queued = store.getPendingXpOps();
    assert.equal(queued.length, 1);
    assert.equal(queued[0].id, "card:777");
    assert.equal(queued[0].delta, 25);
    assert.ok(storage.getItem(store.XP_PENDING_KEY));
    // Re-opening same card before sync cannot overwrite the computed content.
    assert.equal(store.creditCardXpOnce(777, 99), false);
    assert.equal(store.getPendingXpOps().length, 1);
    assert.equal(store.getPendingXpOps()[0].delta, 25);

    // Still gated: flushing directly is a no-op.
    assert.equal(store.flushPendingXpCredits(), 0);
    assert.equal(get(store.quests).xp, 0);

    // Successful sync opens the gate and flushes idempotently.
    assert.equal(store.markXpSyncCompleted(), 1);
    assert.equal(get(store.quests).xp, 25);
    assert.equal(
      get(store.xpLedger).filter((e) => e.id === "card:777").length,
      1,
    );
    assert.equal(store.getPendingXpOps().length, 0);
    assert.equal(store.markXpSyncCompleted(), 0);
    assert.equal(get(store.quests).xp, 25);

    // New card credits are immediate once the session is synced.
    assert.equal(store.creditCardXpOnce(778, 10), true);
    assert.equal(get(store.quests).xp, 35);
  });

  it("a remote tombstone arriving before flush cancels the queued credit", () => {
    // Simulate a fresh session gate without re-importing the module.
    store.__resetXpSyncSessionForTests();
    assert.equal(store.creditCardXpOnce(779, 40), false);
    assert.equal(get(store.quests).xp, 35);
    const season = get(store.quests).season;
    // Remote ledger already has card:779 (e.g. opened on another device).
    const entry = ledger.makeEntry([], {
      id: "card:779",
      t: 1_700_000_000_000,
      device: "device-b",
      kind: "card",
      delta: 40,
      ref: "779",
      meta: { season },
    });
    store.mergeRemoteLedger([entry]);
    assert.equal(get(store.quests).xp, 75);
    // Flush after sync: pending card:779 is dropped, never credited twice.
    assert.equal(store.markXpSyncCompleted(), 0);
    assert.equal(get(store.quests).xp, 75);
    assert.equal(store.getPendingXpOps().length, 0);
  });
});
