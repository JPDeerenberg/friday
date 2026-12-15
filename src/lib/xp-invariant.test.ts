/**
 * X-1(g) property test + X-2 static invariant.
 *
 * Seeded-PRNG sequence of random operations {open card, reset, sync fail,
 * sell, buy, merge} must never push the wallet above the sum of unique
 * legitimate ledger entries: every ledger id is one we legitimately created,
 * its delta is the expected one, ids are unique, and `quests.xp` always equals
 * the derived wallet of the season-filtered ledger.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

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
const stocks = await import("./stocks-store.ts");
const stocksPure = await import("./stocks.ts");
const ledger = await import("./xp-ledger.ts");
const { get } = await import("svelte/store");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cardXp(cardId: number): number {
  return 10 + (cardId % 5) * 10;
}

describe("X-1(g) seeded property: ledger is the only source of truth", () => {
  it("random open/reset/sync-fail/sell/buy/merge never mints unbacked XP", () => {
    const rand = mulberry32(0xc0ffee);
    const expected = new Map<string, number>();
    expected.set("migration:test-seed", 1000);
    assert.equal(
      store.awardXp(1000, {
        kind: "migration",
        ref: "test",
        id: "migration:test-seed",
      }),
      true,
    );

    // Card open state for this property run (reset clears the visible set).
    const opened = new Set<number>();
    const euro = (n: number) => n * 1_000_000;
    const shares = (n: number) => n * 1_000_000;
    const tickers = ["ASML", "ING", "KPN"];
    let syncFailures = 0;

    const check = (step: number) => {
      const state = get(store.quests);
      const entries = get(store.xpLedger);
      const ids = entries.map((e) => e.id);
      assert.equal(
        new Set(ids).size,
        ids.length,
        `step ${step}: duplicate ledger id`,
      );
      const seasonEntries = store.entriesForSeason(entries, state.season);
      const derived = ledger.deriveBalances(seasonEntries);
      assert.equal(
        state.xp,
        derived.wallet,
        `step ${step}: wallet is not derived from ledger`,
      );
      assert.equal(
        ledger.balanceOf(entries),
        ledger.sumDelta(entries),
        `step ${step}: balance != sum(delta)`,
      );
      // Every entry is one we legitimately created with the expected delta.
      let legitPositiveSum = 0;
      for (const e of entries) {
        const want = expected.get(e.id);
        assert.notEqual(
          want,
          undefined,
          `step ${step}: unexpected ledger entry ${e.id}`,
        );
        assert.equal(e.delta, want, `step ${step}: wrong delta for ${e.id}`);
        if (e.delta > 0) legitPositiveSum += e.delta;
      }
      for (const [id, delta] of expected) {
        if (delta > 0) {
          // upper bound uses all planned positive legitimate entries once
          if (!entries.some((e) => e.id === id)) legitPositiveSum += delta;
        }
      }
      assert.ok(
        state.xp <= legitPositiveSum,
        `step ${step}: wallet ${state.xp} exceeds unique legitimate sum ${legitPositiveSum}`,
      );
      assert.equal(ledger.verifyChain(entries).ok, true, `step ${step}: chain`);
    };

    check(0);
    for (let step = 1; step <= 160; step++) {
      const roll = rand();
      if (roll < 0.22) {
        // Open a random card (maybe already opened / already credited).
        const cardId = 1 + Math.floor(rand() * 8);
        const amount = cardXp(cardId);
        if (!opened.has(cardId)) {
          opened.add(cardId);
          expected.set(`card:${cardId}`, amount);
        }
        const before = get(store.quests).xp;
        store.creditCardXpOnce(cardId, amount);
        const after = get(store.quests).xp;
        assert.ok(after >= before);
      } else if (roll < 0.32) {
        // Reset collection: hides cards, never changes XP.
        const before = get(store.quests).xp;
        reveal.resetCollection();
        opened.clear();
        assert.equal(get(store.quests).xp, before);
      } else if (roll < 0.44) {
        // Sync failure: force ledger rejection, nothing visible may change.
        const before = get(store.quests).xp;
        const entriesBefore = get(store.xpLedger).length;
        store.__setXpAppendGuardForTests(() => "simulated sync failure");
        const which = rand();
        if (which < 0.5) {
          const cardId = 1 + Math.floor(rand() * 8);
          const amount = cardXp(cardId);
          if (!opened.has(cardId)) {
            opened.add(cardId);
            expected.set(`card:${cardId}`, amount);
          }
          store.creditCardXpOnce(cardId, amount);
        } else {
          stocks.buyShares(
            { ticker: "KPN", priceMicro: euro(1), date: "2026-12-10" },
            shares(50),
            { t: step, device: "dev-prop" },
          );
        }
        store.__setXpAppendGuardForTests(null);
        assert.equal(
          get(store.quests).xp,
          before,
          `step ${step}: sync fail moved wallet`,
        );
        assert.ok(get(store.xpLedger).length >= entriesBefore);
        syncFailures++;
        // Retry queued durable credits (idempotent).
        store.flushPendingXpCredits();
      } else if (roll < 0.62) {
        // Buy a random ticker on DAY1 (may be rejected by limits/cash).
        const ticker = tickers[Math.floor(rand() * tickers.length)];
        const priceEuro = ticker === "ASML" ? 100 : ticker === "ING" ? 10 : 1;
        const qty = shares(ticker === "ASML" ? 1 : ticker === "ING" ? 5 : 60);
        const res = stocks.buyShares(
          { ticker, priceMicro: euro(priceEuro), date: "2026-12-10" },
          qty,
          { t: step, device: "dev-prop" },
        );
        if (res.ok) {
          const costXp = Math.ceil(res.trade.amountMicro / 1_000_000);
          expected.set(ledger.stockEntryId(res.trade.id), -costXp);
        }
      } else if (roll < 0.8) {
        // Sell some/all of a random held position at a later quote date.
        const portfolio = stocks.getStockPortfolio();
        const pos = stocksPure.positionSummaries(portfolio);
        if (pos.length > 0) {
          const p = pos[Math.floor(rand() * pos.length)];
          const qty =
            rand() < 0.5
              ? stocksPure.sellAllQtyMicro(portfolio, p.ticker)
              : Math.max(1, Math.floor(p.qtyMicro / 2));
          const res = stocks.sellShares(
            {
              ticker: p.ticker,
              priceMicro:
                p.ticker === "ASML"
                  ? euro(110)
                  : p.ticker === "ING"
                    ? euro(11)
                    : euro(1),
              date: "2026-12-11",
            },
            qty,
            { t: step, device: "dev-prop" },
          );
          if (res.ok) {
            const payoutXp = Math.floor(res.trade.amountMicro / 1_000_000);
            if (payoutXp > 0) {
              expected.set(ledger.stockEntryId(res.trade.id), payoutXp);
            }
          }
        }
      } else {
        // Merge a remote ledger segment (new unique id, sometimes replayed).
        const remoteId = `remote:mission:${step % 7}`;
        const remoteDelta = 25;
        if (!expected.has(remoteId)) expected.set(remoteId, remoteDelta);
        const entry = ledger.makeEntry(get(store.xpLedger), {
          id: remoteId,
          t: 1_700_000_000_000 + step,
          device: "dev-prop-remote",
          kind: "mission",
          delta: remoteDelta,
          ref: "property",
          meta: { season: get(store.quests).season },
        });
        store.mergeRemoteLedger([entry]);
      }
      check(step);
    }
    assert.ok(syncFailures > 0, "property run should exercise sync failures");
  });

  it("X-2 grep: no direct xp increment exists in the quest state/store", () => {
    for (const file of ["quests.ts", "quests-store.ts"]) {
      const src = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      assert.equal(
        /xp:\s*[^,\n}]*\+/.test(src),
        false,
        `${file} must not increment xp without appendEntry`,
      );
    }
  });
});
