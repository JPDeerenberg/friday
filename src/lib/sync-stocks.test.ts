import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SYNC_CATEGORIES, mergeSyncCategories } from "./sync-types.ts";
import { MICRO_PER_EURO, MICRO_PER_SHARE } from "./stocks.ts";
import {
  canonicalStockTrade,
  mergeStockTrades,
  planBuyTrade,
  planSellTrade,
  replayStockTrades,
  stocksToSyncEntries,
  syncEntriesToStocks,
  type StockTrade,
} from "./stocks-sync.ts";
import {
  makeEntry,
  mergeLedgers,
  stockEntryId,
  type LedgerEntry,
} from "./xp-ledger.ts";
import { mergeEntries, pruneDeletedEntries } from "./sync-merge.ts";
import type { SyncEntry } from "./sync-types.ts";

const euro = (n: number) => n * MICRO_PER_EURO;
const shares = (n: number) => n * MICRO_PER_SHARE;
const DAY1 = "2026-12-10";
const DAY2 = "2026-12-11";

interface SimDevice {
  id: string;
  trades: StockTrade[];
  ledger: LedgerEntry[];
  entries: SyncEntry[];
}

describe("S-3 stocks sync category + merge", () => {
  it("defaults the stocks category to enabled and merges missing stored keys on", () => {
    assert.equal(DEFAULT_SYNC_CATEGORIES.stocks.enabled, true);
    const merged = mergeSyncCategories({ todos: { enabled: true } });
    assert.equal(merged.stocks.enabled, true);
    assert.equal(merged.todos.enabled, true);
  });

  it("two simulated devices trade on both and merge to identical portfolios without double payout", () => {
    let now = 1_000;
    const devA: SimDevice = {
      id: "dev-a",
      trades: [],
      ledger: [],
      entries: [],
    };
    const devB: SimDevice = {
      id: "dev-b",
      trades: [],
      ledger: [],
      entries: [],
    };

    const buy = (
      dev: SimDevice,
      ticker: string,
      priceEuro: number,
      qtyEuro: number,
      id: string,
    ) => {
      const plan = planBuyTrade(
        dev.trades,
        { ticker, priceMicro: euro(priceEuro), date: DAY1 },
        shares(qtyEuro),
        {
          device: dev.id,
          t: now++,
          walletCashMicro: euro(10_000),
          id: `trade:${id}`,
        },
      );
      assert.equal(plan.ok, true);
      if (!plan.ok) return;
      dev.trades = mergeStockTrades(dev.trades, [plan.trade]).trades;
      const costXp = Math.ceil(plan.trade.amountMicro / MICRO_PER_EURO);
      dev.ledger = [
        ...dev.ledger,
        makeEntry(dev.ledger, {
          id: stockEntryId(plan.trade.id),
          t: now++,
          device: dev.id,
          kind: "stock_buy",
          delta: -costXp,
          ref: "beurs",
        }),
      ];
    };

    // Device A buys KPN and ASML; device B buys ING (both before syncing).
    buy(devA, "KPN", 1, 60, "a-kpn");
    buy(devA, "ASML", 100, 1, "a-asml");
    buy(devB, "ING", 10, 5, "b-ing");

    const syncDevice = (dev: SimDevice, remote: SyncEntry[]) => {
      const collected: SyncEntry[] = [];
      for (const e of stocksToSyncEntries(dev.trades, dev.id)) {
        collected.push({
          key: e.key,
          category: "stocks",
          rev: 1,
          updatedAt: e.updatedAt,
          device: dev.id,
          clock: 1,
          value: e.value,
        });
      }
      // Own ledger segment.
      const own = dev.ledger.filter((e) => e.device === dev.id);
      if (own.length) {
        collected.push({
          key: `xp.ledger.${dev.id}`,
          category: "quests",
          rev: 1,
          updatedAt: now,
          device: dev.id,
          clock: 1,
          value: own,
        });
      }
      const merged = mergeEntries(collected, remote).merged;
      // Apply union merges.
      const stockEntries = merged.filter(
        (e) => e.category === "stocks" && !e.deleted,
      );
      dev.trades = syncEntriesToStocks(dev.trades, stockEntries).trades;
      const ledgerEntries: LedgerEntry[] = [];
      for (const e of merged) {
        if (
          e.category === "quests" &&
          e.key.startsWith("xp.ledger.") &&
          !e.deleted &&
          Array.isArray(e.value)
        ) {
          ledgerEntries.push(...(e.value as LedgerEntry[]));
        }
      }
      dev.ledger = mergeLedgers(dev.ledger, ledgerEntries).entries;
      dev.entries = merged;
      return merged;
    };

    let remote: SyncEntry[] = [];
    remote = syncDevice(devA, remote);
    remote = syncDevice(devB, remote);
    remote = syncDevice(devA, remote);
    remote = syncDevice(devB, remote);

    // Both devices now have the same union trade set and portfolio.
    assert.deepEqual(
      devA.trades.map(canonicalStockTrade).sort(),
      devB.trades.map(canonicalStockTrade).sort(),
    );
    const portfolioA = replayStockTrades(devA.trades).portfolio;
    const portfolioB = replayStockTrades(devB.trades).portfolio;
    assert.deepEqual(portfolioA, portfolioB);
    assert.equal(
      portfolioA.lots.reduce((sum, lot) => sum + lot.qtyMicro, 0),
      shares(60) + shares(1) + shares(5),
    );
    assert.deepEqual(
      devA.ledger.map((e) => e.id).sort(),
      devB.ledger.map((e) => e.id).sort(),
    );

    // Both devices try to sell the same KPN lot before seeing each other's
    // sell. Deterministic sell ids + ledger ids collapse it to one payout.
    const qty = shares(60);
    const sellA = planSellTrade(
      devA.trades,
      { ticker: "KPN", priceMicro: euro(1.2), date: DAY2 },
      qty,
      { device: "dev-a", t: now++ },
    );
    const sellB = planSellTrade(
      devB.trades,
      { ticker: "KPN", priceMicro: euro(1.2), date: DAY2 },
      qty,
      { device: "dev-b", t: now++ },
    );
    assert.equal(sellA.ok && sellB.ok, true);
    if (!sellA.ok || !sellB.ok) return;
    assert.equal(sellA.trade.id, sellB.trade.id);

    const payout = Math.floor(sellA.trade.amountMicro / MICRO_PER_EURO);
    assert.equal(payout, 72);
    const ledgerId = stockEntryId(sellA.trade.id);
    const sellLedgerA = makeEntry(devA.ledger, {
      id: ledgerId,
      t: now++,
      device: "dev-a",
      kind: "stock_sell",
      delta: payout,
      ref: "beurs",
    });
    const sellLedgerB = makeEntry(devB.ledger, {
      id: ledgerId,
      t: now++,
      device: "dev-b",
      kind: "stock_sell",
      delta: payout,
      ref: "beurs",
    });
    devA.trades = mergeStockTrades(devA.trades, [sellA.trade]).trades;
    devB.trades = mergeStockTrades(devB.trades, [sellB.trade]).trades;
    devA.ledger = [...devA.ledger, sellLedgerA];
    devB.ledger = [...devB.ledger, sellLedgerB];

    remote = syncDevice(devA, remote);
    remote = syncDevice(devB, remote);
    remote = syncDevice(devA, remote);

    const finalLedger = devA.ledger;
    const stockSellEntries = finalLedger.filter((e) => e.id === ledgerId);
    assert.equal(stockSellEntries.length, 1);
    const balance = finalLedger.reduce((sum, e) => sum + e.delta, 0);
    const expected =
      -Math.ceil(euro(60) / MICRO_PER_EURO) -
      Math.ceil(euro(100) / MICRO_PER_EURO) -
      Math.ceil(euro(50) / MICRO_PER_EURO) +
      payout;
    assert.equal(balance, expected);
    assert.deepEqual(
      replayStockTrades(devA.trades).portfolio,
      replayStockTrades(devB.trades).portfolio,
    );
    assert.equal(
      replayStockTrades(devA.trades).lots.filter((l) => l.ticker === "KPN")
        .length,
      0,
    );
  });

  it("re-importing merged stock entries is idempotent and ignores tombstones", () => {
    const buy = planBuyTrade(
      [],
      { ticker: "KPN", priceMicro: euro(1), date: DAY1 },
      shares(50),
      {
        device: "dev-a",
        t: 10,
        walletCashMicro: euro(1000),
        id: "trade:idem",
      },
    );
    assert.equal(buy.ok, true);
    if (!buy.ok) return;
    const entries = stocksToSyncEntries([buy.trade], "dev-a");
    const first = syncEntriesToStocks([], entries);
    assert.equal(first.trades.length, 1);
    first.trades = mergeStockTrades(first.trades, [buy.trade]).trades;
    const second = syncEntriesToStocks(first.trades, entries);
    assert.equal(second.changed, false);
    assert.equal(second.trades.length, 1);
    const tombstoned = syncEntriesToStocks(first.trades, [
      {
        key: `stocks.trades.dev-a`,
        category: "stocks",
        deleted: true,
        value: undefined,
      },
    ]);
    assert.equal(tombstoned.changed, false);
    assert.equal(tombstoned.trades.length, 1);

    // Tombstone GC helper drops expired tombstones, keeps recent ones.
    const oldTomb = {
      key: "plan.x",
      category: "plan" as const,
      rev: 2,
      updatedAt: 1,
      device: "a",
      deleted: true,
    };
    const recentTomb = {
      ...oldTomb,
      key: "plan.y",
      updatedAt: 99 * 24 * 60 * 60 * 1000,
    };
    const pruned = pruneDeletedEntries(
      [oldTomb, recentTomb],
      100 * 24 * 60 * 60 * 1000,
    );
    assert.equal(pruned.entries.length, 1);
    assert.equal(pruned.entries[0].key, "plan.y");
    assert.ok(pruned.prunedKeys.has("plan.x"));
  });
});
