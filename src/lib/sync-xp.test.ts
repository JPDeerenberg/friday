/**
 * S-5: XP ledger segments over sync.
 * - repeated re-import of the same remote segment is idempotent;
 * - a failed sync (no markXpSyncCompleted, no remote merge) leaves the queued
 *   credit and balance untouched; the next success credits exactly once;
 * - a late first sync with a remote duplicate cancels the queued credit.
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
storage.setItem(
  "friday_sync_settings_v1",
  JSON.stringify({ enabled: true, categories: { quests: { enabled: true } } }),
);

const store = await import("./quests-store.ts");
const ledger = await import("./xp-ledger.ts");
const { get } = await import("svelte/store");

describe("S-5 XP over sync", () => {
  it("failed sync keeps queue intact, success credits once, re-import is idempotent", () => {
    assert.equal(store.isXpSyncGating(), true);
    assert.equal(store.creditCardXpOnce(101, 25), false);
    assert.equal(get(store.quests).xp, 0);
    assert.equal(store.getPendingXpOps().length, 1);

    // Simulated failed sync: nothing applied, gate stays closed.
    assert.equal(get(store.quests).xp, 0);
    assert.equal(store.getPendingXpOps().length, 1);
    assert.equal(get(store.xpLedger).length, 0);

    // Successful sync merges a remote ledger segment (another device's card).
    const season = get(store.quests).season;
    const remoteEntry = ledger.makeEntry([], {
      id: "card:202",
      t: 1_700_000_000_000,
      device: "device-b",
      kind: "card",
      delta: 10,
      ref: "202",
      meta: { season },
    });
    const merged = store.mergeRemoteLedger([remoteEntry]);
    assert.equal(merged.changed, true);
    assert.equal(get(store.quests).xp, 10);
    // Then success opens the gate and flushes queued card:101 exactly once.
    assert.equal(store.markXpSyncCompleted(), 1);
    assert.equal(get(store.quests).xp, 35);
    assert.equal(store.getPendingXpOps().length, 0);
    assert.equal(
      get(store.xpLedger).filter((e) => e.id === "card:101").length,
      1,
    );

    // Re-importing the same remote segment never credits again.
    store.mergeRemoteLedger([remoteEntry]);
    assert.equal(get(store.quests).xp, 35);
    assert.equal(get(store.xpLedger).length, 2);
    const again = store.mergeRemoteLedger([remoteEntry]);
    assert.equal(again.changed, false);
    assert.equal(get(store.quests).xp, 35);
    assert.equal(store.markXpSyncCompleted(), 0);
    assert.equal(get(store.quests).xp, 35);
    assert.equal(get(store.xpLedger).length, 2);
  });

  it("a late first sync with the same card id does not double-credit", () => {
    store.__resetXpSyncSessionForTests();
    assert.equal(store.creditCardXpOnce(303, 40), false);
    assert.equal(store.getPendingXpOps().length, 1);
    assert.equal(get(store.quests).xp, 35);
    const season = get(store.quests).season;
    const remoteEntry = ledger.makeEntry([], {
      id: "card:303",
      t: 1_700_000_100_000,
      device: "device-c",
      kind: "card",
      delta: 40,
      ref: "303",
      meta: { season },
    });
    store.mergeRemoteLedger([remoteEntry]);
    assert.equal(get(store.quests).xp, 75);
    assert.equal(store.markXpSyncCompleted(), 0);
    assert.equal(get(store.quests).xp, 75);
    assert.equal(store.getPendingXpOps().length, 0);
    assert.equal(
      get(store.xpLedger).filter((e) => e.id === "card:303").length,
      1,
    );
  });
});
