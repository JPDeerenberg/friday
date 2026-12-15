/**
 * X-1 regression tests: the XP ledger is the only source of truth.
 *  (a) open card -> resetCollection -> re-open never rises the balance
 *  (b) a rejected appendEntry never rises the balance
 *  (c) pruning/clearing the seen map cannot enable a re-credit
 *  (d) seedCardXpOnce after a reset with another amount changes nothing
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
storage.setItem("friday_sync_settings_v1", JSON.stringify({ enabled: false }));

const store = await import("./quests-store.ts");
const reveal = await import("./grade-reveal.ts");
const ledger = await import("./xp-ledger.ts");
const questsPure = await import("./quests.ts");
const { get } = await import("svelte/store");

function wallet(): number {
  return get(store.quests).xp;
}

function assertLedgerOnly(): void {
  const state = get(store.quests);
  const entries = get(store.xpLedger);
  const seasonEntries = store.entriesForSeason(entries, state.season);
  const derived = ledger.deriveBalances(seasonEntries);
  assert.equal(state.xp, derived.wallet, "wallet must be derived from ledger");
  assert.equal(
    ledger.balanceOf(entries),
    ledger.sumDelta(entries),
    "balance is sum(delta)",
  );
  assert.equal(
    new Set(entries.map((e) => e.id)).size,
    entries.length,
    "ledger ids are unique",
  );
  assert.equal(ledger.verifyChain(entries).ok, true);
}

describe("X regressions — ledger is the only source of truth", () => {
  it("X-1(a): resetCollection hides cards but re-opening never rises the balance", () => {
    const before = wallet();
    assert.equal(store.creditCardXpOnce(101, 30), true);
    assert.equal(wallet(), before + 30);

    reveal.resetCollection();
    assert.deepEqual(reveal.getGradeRevealState().opened, []);
    assert.equal(reveal.getGradeRevealState().tally.total, 0);
    assert.equal(get(reveal.resetCollectionNotice), "Je XP blijft behouden");

    const afterFirst = wallet();
    assert.equal(store.creditCardXpOnce(101, 30), false);
    // Even with a different amount, the permanent `card:101` entry blocks it.
    assert.equal(store.creditCardXpOnce(101, 999), false);
    assert.equal(wallet(), afterFirst);
    const entries = get(store.xpLedger).filter((e) => e.id === "card:101");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].delta, 30);
    assertLedgerOnly();
  });

  it("X-1(b): a rejected appendEntry leaves the balance unchanged and retries later", () => {
    const before = wallet();
    store.__setXpAppendGuardForTests(() => "simulated ledger write failure");
    assert.equal(
      store.awardXp(25, { kind: "game_payout", ref: "test" }),
      false,
    );
    assert.equal(wallet(), before);
    const diag = store.getXpDiagnostics();
    assert.ok(diag.length > 0);
    assert.equal(diag[0].op, "awardXp");
    assert.match(diag[0].error, /simulated ledger write failure/);
    assert.ok(store.getPendingXpOps().some((p) => p.op === "award"));

    store.__setXpAppendGuardForTests(null);
    assert.ok(store.flushPendingXpCredits() >= 1);
    assert.equal(wallet(), before + 25);
    assert.equal(store.flushPendingXpCredits(), 0);
    assert.equal(wallet(), before + 25);

    // Card credit forced to fail: still no visible wallet change.
    const beforeCard = wallet();
    store.__setXpAppendGuardForTests(() => "simulated card write failure");
    assert.equal(store.creditCardXpOnce(102, 40), false);
    assert.equal(wallet(), beforeCard);
    assert.ok(store.getPendingXpOps().some((p) => p.id === "card:102"));
    store.__setXpAppendGuardForTests(null);
    assert.equal(store.flushPendingXpCredits(), 1);
    assert.equal(wallet(), beforeCard + 40);
    // Idempotent after flush.
    assert.equal(store.creditCardXpOnce(102, 40), false);
    assert.equal(wallet(), beforeCard + 40);
    assertLedgerOnly();
  });

  it("X-1(c): filling seen past the prune threshold cannot enable a re-credit", () => {
    assert.equal(store.creditCardXpOnce(200, 20), true);
    const afterCredit = wallet();
    const day = questsPure.dayKey(new Date());
    const seen: Record<string, string> = { "cardxp:200": "2026-01-01" };
    for (let i = 0; i < questsPure.MAX_PRESERVED_SEEN + 10; i++) {
      seen[`cardxp:filler-${i}`] = day;
    }
    const rolled = questsPure.rollState(
      { ...get(store.quests), seen },
      new Date(),
    );
    // The old seen-based guard sliced the oldest preserved key away.
    assert.equal(rolled.seen["cardxp:200"], undefined);
    store.quests.update((s) => ({ ...rolled }));
    assert.equal(store.creditCardXpOnce(200, 20), false);
    assert.equal(store.creditCardXpOnce(200, 50), false);
    assert.equal(wallet(), afterCredit);
    assertLedgerOnly();
  });

  it("X-1(d): seedCardXpOnce after a reset with a different missing amount changes nothing", () => {
    const before = wallet();
    store.seedCardXpOnce(1000);
    const seededDelta = wallet() - before;
    assert.ok(seededDelta > 0);
    const season = get(store.quests).season;
    const seedId = `seed:cards:${season}`;
    const seedEntries = () =>
      get(store.xpLedger).filter((e) => e.id === seedId);
    assert.equal(seedEntries().length, 1);
    assert.equal(seedEntries()[0].delta, seededDelta);
    const afterSeed = wallet();

    reveal.resetCollection();
    // Simulate any reset that also clears the legacy seed flags: the ledger
    // entry `seed:cards:<season>` is the permanent tombstone.
    store.quests.update((s) => ({
      ...s,
      cardXpSeeded: false,
      cardXpCredited: 0,
    }));
    store.seedCardXpOnce(5000);
    store.seedCardXpOnce(123);
    assert.equal(wallet(), afterSeed);
    assert.equal(seedEntries().length, 1);
    assert.equal(seedEntries()[0].delta, seededDelta);
    assertLedgerOnly();
  });

  it("X-1(+): card tombstone wins over a conflicting synced entry and seed conflict never falls back", () => {
    const season = get(store.quests).season;
    const remote = {
      entries: [
        ledger.makeEntry([], {
          id: "card:300",
          t: 1_700_000_000_000,
          device: "remote-dev",
          kind: "card" as const,
          delta: 7,
          ref: "300",
          meta: { season },
        }),
      ],
    };
    store.mergeRemoteLedger(remote.entries);
    const before = wallet();
    assert.equal(store.creditCardXpOnce(300, 50), false);
    assert.equal(wallet(), before);
    assert.equal(
      get(store.xpLedger).filter((e) => e.id === "card:300").length,
      1,
    );

    // Explicit award id replay with a different amount never adds a fallback.
    store.awardXp(10, { kind: "game_payout", id: "award:fixed" });
    const afterFixed = wallet();
    store.awardXp(99, { kind: "game_payout", id: "award:fixed" });
    assert.equal(wallet(), afterFixed);
    assertLedgerOnly();
  });
});
