import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DUST_QTY_MICRO,
  MICRO_PER_EURO,
  MICRO_PER_SHARE,
  emptyPortfolio,
  qtyMicroForAmount,
  sellAllQtyMicro,
  type PortfolioState,
  type StockQuote,
} from "./stocks.ts";
import {
  LEGACY_TRADE_DEVICE,
  canonicalStockTrade,
  legacyLotTradeId,
  legacyPortfolioToTrades,
  mergeStockTrades,
  planBuyTrade,
  planSellTrade,
  replayStockTrades,
  stockTradeSegmentKey,
  stocksToSyncEntries,
  syncEntriesToStocks,
  type StockTrade,
} from "./stocks-sync.ts";
import {
  balanceOf,
  makeEntry,
  mergeLedgers,
  stockEntryId,
  verifyChain,
  type LedgerEntry,
} from "./xp-ledger.ts";

const euro = (n: number) => n * MICRO_PER_EURO;
const shares = (n: number) => n * MICRO_PER_SHARE;
const DAY1 = "2026-12-10";
const DAY2 = "2026-12-11";
const DAY3 = "2026-12-14";

function quote(ticker: string, priceEuros: number, date: string): StockQuote {
  return { ticker, priceMicro: euro(priceEuros), date };
}

function legacyPortfolio(qty = shares(2), cost = euro(200)): PortfolioState {
  return {
    cashMicro: 0,
    lots: [
      {
        ticker: "ASML",
        qtyMicro: qty,
        priceMicro: euro(100),
        costMicro: cost,
        date: DAY1,
      },
    ],
  };
}

describe("X-4 trade replay", () => {
  it("replays buy/sell trades into the same lots as stocks.ts and is order-independent", () => {
    const buyPlan = planBuyTrade([], quote("ASML", 100, DAY1), shares(2), {
      device: "dev-a",
      t: 1,
      walletCashMicro: euro(10_000),
      id: "trade:buy-1",
    });
    assert.equal(buyPlan.ok, true);
    if (!buyPlan.ok) return;
    const sellPlan = planSellTrade(
      [buyPlan.trade],
      quote("ASML", 120, DAY2),
      shares(1),
      { device: "dev-a", t: 2 },
    );
    assert.equal(sellPlan.ok, true);
    if (!sellPlan.ok) return;
    assert.equal(sellPlan.proceedsMicro, euro(120));
    assert.equal(sellPlan.costBasisMicro, euro(100));
    assert.equal(sellPlan.trade.lotIds.length, 1);
    assert.equal(sellPlan.trade.lotIds[0], "trade:buy-1");
    assert.equal(
      stockEntryId(sellPlan.trade.id),
      `stock:${sellPlan.trade.id.slice(6)}`,
    );

    const replayed = replayStockTrades([sellPlan.trade, buyPlan.trade]);
    assert.equal(replayed.rejectedIds.length, 0);
    assert.equal(replayed.lots.length, 1);
    assert.equal(replayed.lots[0].id, "trade:buy-1");
    assert.equal(replayed.lots[0].qtyMicro, shares(1));
    assert.equal(replayed.lots[0].costMicro, euro(100));
    // Shuffling input order cannot change derived lots.
    const again = replayStockTrades([buyPlan.trade, sellPlan.trade]);
    assert.deepEqual(again.portfolio, replayed.portfolio);
  });

  it("skips a sell whose lots were already consumed (deterministic replay)", () => {
    const legacy = legacyPortfolioToTrades(legacyPortfolio());
    const sell = planSellTrade(legacy, quote("ASML", 110, DAY2), shares(2), {
      device: "dev-a",
      t: 10,
    });
    assert.equal(sell.ok, true);
    if (!sell.ok) return;
    const duplicate: StockTrade = {
      ...sell.trade,
      id: "trade:sell:zzzz",
      device: "dev-b",
      t: 11,
    };
    const replay = replayStockTrades([...legacy, sell.trade, duplicate]);
    assert.equal(replay.rejectedIds.length, 1);
    assert.equal(replay.lots.length, 0);
  });
});

describe("X-4 legacy migration", () => {
  it("creates deterministic ids from ticker+date+qty+cost and dedupes two devices", () => {
    const lot = legacyPortfolio().lots[0];
    assert.equal(
      legacyLotTradeId(lot),
      legacyLotTradeId({ ...lot, ticker: " asml " }),
    );
    assert.notEqual(
      legacyLotTradeId(lot),
      legacyLotTradeId({ ...lot, qtyMicro: shares(3) }),
    );
    const a = legacyPortfolioToTrades(legacyPortfolio());
    assert.equal(a.length, 1);
    assert.equal(a[0].device, LEGACY_TRADE_DEVICE);
    assert.equal(a[0].kind, "buy");
    assert.equal(a[0].amountMicro, euro(200));

    // Same legacy lots in another array order (and with a duplicate lot)
    // produce the same id set; merging two devices dedupes identical ids.
    const p2: PortfolioState = {
      cashMicro: 0,
      lots: [
        legacyPortfolio().lots[0],
        {
          ...legacyPortfolio().lots[0],
          ticker: "ING",
          priceMicro: euro(10),
          costMicro: euro(50),
          qtyMicro: shares(5),
        },
        legacyPortfolio().lots[0],
      ],
    };
    const b = legacyPortfolioToTrades(p2);
    assert.equal(b.length, 3);
    assert.equal(new Set(b.map((t) => t.id)).size, 3);
    const reordered = legacyPortfolioToTrades({
      lots: [...p2.lots].reverse(),
    });
    assert.deepEqual(
      reordered.map((t) => t.id).sort(),
      b.map((t) => t.id).sort(),
    );
    const merged = mergeStockTrades(
      a,
      legacyPortfolioToTrades(legacyPortfolio()),
    );
    assert.equal(merged.trades.length, 1);
    assert.deepEqual(merged.conflicts, []);
  });

  it("replay of migrated legacy lots matches the old portfolio", () => {
    const trades = legacyPortfolioToTrades(legacyPortfolio());
    const replay = replayStockTrades(trades);
    assert.deepEqual(replay.portfolio.lots, legacyPortfolio().lots);
  });
});

describe("X-1(e) two devices sell the same legacy lot -> only one payout", () => {
  it("deterministic sell id + ledger id make the merged payout idempotent", () => {
    const legacy = legacyPortfolioToTrades(legacyPortfolio());
    const sellA = planSellTrade(legacy, quote("ASML", 110, DAY2), shares(2), {
      device: "dev-a",
      t: 100,
    });
    const sellB = planSellTrade(legacy, quote("ASML", 110, DAY2), shares(2), {
      device: "dev-b",
      t: 200,
    });
    assert.equal(sellA.ok, true);
    assert.equal(sellB.ok, true);
    if (!sellA.ok || !sellB.ok) return;
    assert.equal(sellA.trade.id, sellB.trade.id);

    const payoutXp = Math.floor(sellA.trade.amountMicro / MICRO_PER_EURO);
    assert.equal(payoutXp, 220);
    const ledgerId = stockEntryId(sellA.trade.id);
    const ledgerA: LedgerEntry[] = [
      makeEntry([], {
        id: ledgerId,
        t: 100,
        device: "dev-a",
        kind: "stock_sell",
        delta: payoutXp,
        ref: "beurs",
      }),
    ];
    const ledgerB: LedgerEntry[] = [
      makeEntry([], {
        id: ledgerId,
        t: 200,
        device: "dev-b",
        kind: "stock_sell",
        delta: payoutXp,
        ref: "beurs",
      }),
    ];
    const mergedLedger = mergeLedgers(ledgerA, ledgerB);
    assert.equal(mergedLedger.entries.length, 1);
    assert.equal(balanceOf(mergedLedger.entries), payoutXp);
    assert.equal(verifyChain(mergedLedger.entries).ok, true);
    assert.equal(mergedLedger.conflicts.length, 1);

    const mergedTrades = mergeStockTrades(
      [...legacy, sellA.trade],
      [...legacy, sellB.trade],
    );
    assert.equal(mergedTrades.trades.length, 2); // one legacy buy + one sell
    assert.equal(mergedTrades.conflicts.length, 1);
    const replay = replayStockTrades(mergedTrades.trades);
    assert.equal(replay.lots.length, 0);
  });

  it("also collapses a concurrent sell at a different price/date to one payout id", () => {
    const legacy = legacyPortfolioToTrades(legacyPortfolio());
    const sellA = planSellTrade(legacy, quote("ASML", 110, DAY2), shares(2), {
      device: "dev-a",
      t: 100,
    });
    const sellB = planSellTrade(legacy, quote("ASML", 130, DAY3), shares(2), {
      device: "dev-b",
      t: 200,
    });
    assert.equal(sellA.ok, true);
    assert.equal(sellB.ok, true);
    if (!sellA.ok || !sellB.ok) return;
    assert.equal(sellA.trade.id, sellB.trade.id);

    const id = stockEntryId(sellA.trade.id);
    const a: LedgerEntry[] = [
      makeEntry([], {
        id,
        t: 100,
        device: "dev-a",
        kind: "stock_sell",
        delta: 220,
        ref: "beurs",
      }),
    ];
    const b: LedgerEntry[] = [
      makeEntry([], {
        id,
        t: 200,
        device: "dev-b",
        kind: "stock_sell",
        delta: 260,
        ref: "beurs",
      }),
    ];
    const merged = mergeLedgers(a, b);
    assert.equal(merged.entries.length, 1);
    assert.ok(
      balanceOf(merged.entries) === 220 || balanceOf(merged.entries) === 260,
    );
    assert.notEqual(balanceOf(merged.entries), 480);
  });
});

describe("X-4 sync entries (stocks category segments)", () => {
  it("converts own + legacy segments, unions remote segments idempotently", () => {
    const legacy = legacyPortfolioToTrades(legacyPortfolio());
    const buyA = planBuyTrade(legacy, quote("ING", 10, DAY1), shares(5), {
      device: "dev-a",
      t: 1,
      walletCashMicro: euro(10_000),
      id: "trade:buy-a",
    });
    const buyB = planBuyTrade([], quote("ING", 10, DAY1), shares(5), {
      device: "dev-b",
      t: 2,
      walletCashMicro: euro(10_000),
      id: "trade:buy-b",
    });
    assert.equal(buyA.ok, true);
    assert.equal(buyB.ok, true);
    if (!buyA.ok || !buyB.ok) return;
    const all = [...legacy, buyA.trade, buyB.trade];

    const entriesA = stocksToSyncEntries(all, "dev-a");
    assert.deepEqual(
      entriesA.map((e) => e.key).sort(),
      [
        stockTradeSegmentKey("dev-a"),
        stockTradeSegmentKey(LEGACY_TRADE_DEVICE),
      ].sort(),
    );
    assert.equal(
      entriesA.every((e) => e.category === "stocks"),
      true,
    );
    const entryB = stocksToSyncEntries(all, "dev-b");
    assert.equal(
      entryB.some((e) => e.key === stockTradeSegmentKey("dev-b")),
      true,
    );
    assert.equal(
      entryB.some((e) => e.key === stockTradeSegmentKey("dev-a")),
      false,
    );

    const merged = syncEntriesToStocks([...legacy, buyA.trade], entryB);
    assert.equal(merged.changed, true);
    assert.equal(merged.trades.length, 3);
    assert.deepEqual(
      replayStockTrades(merged.trades).portfolio,
      replayStockTrades(all).portfolio,
    );
    const again = syncEntriesToStocks(merged.trades, entryB);
    assert.equal(again.changed, false);
    assert.deepEqual(again.conflicts, []);
    // Ignore unrelated / deleted entries.
    const ignored = syncEntriesToStocks(merged.trades, [
      { key: "todo:x", category: "todos" as never, value: null },
      {
        key: stockTradeSegmentKey("dev-b"),
        category: "stocks",
        value: [],
        deleted: true,
      },
    ]);
    assert.equal(ignored.changed, false);
    assert.equal(ignored.trades.length, 3);
  });

  it("handles same-id conflicts deterministically independent of merge order", () => {
    const t1: StockTrade = {
      id: "trade:x",
      kind: "buy",
      device: "dev-a",
      t: 1,
      ticker: "ING",
      qtyMicro: shares(1),
      priceMicro: euro(10),
      date: DAY1,
      amountMicro: euro(10),
    };
    const t2: StockTrade = {
      ...t1,
      device: "dev-b",
      t: 9,
      amountMicro: euro(11),
    };
    const m1 = mergeStockTrades([t1], [t2]);
    const m2 = mergeStockTrades([t2], [t1]);
    assert.equal(m1.trades.length, 1);
    assert.equal(m1.conflicts.length, 1);
    assert.deepEqual(m1.trades, m2.trades);
    assert.equal(
      canonicalStockTrade(m1.trades[0]),
      canonicalStockTrade(m1.conflicts[0].kept),
    );
  });
});

describe("X-5 sell-all via event replay leaves no dust", () => {
  it("sells the exact replayed quantity so summaries are empty", () => {
    const qty = qtyMicroForAmount(euro(100), euro(900));
    const buy = planBuyTrade([], quote("ASML", 900, DAY1), qty, {
      device: "dev-a",
      t: 1,
      walletCashMicro: euro(10_000),
      id: "trade:fractional",
    });
    assert.equal(buy.ok, true);
    if (!buy.ok) return;
    const replay = replayStockTrades([buy.trade]);
    const allQty = sellAllQtyMicro(replay.portfolio, "ASML");
    assert.equal(allQty, qty);
    const sell = planSellTrade([buy.trade], quote("ASML", 900, DAY2), allQty, {
      device: "dev-a",
      t: 2,
    });
    assert.equal(sell.ok, true);
    if (!sell.ok) return;
    const after = replayStockTrades([buy.trade, sell.trade]);
    assert.equal(after.lots.length, 0);
    assert.equal(after.portfolio.lots.length, 0);
  });

  it("a sell leaving only dust closes the lot", () => {
    const legacy = legacyPortfolioToTrades(legacyPortfolio());
    const sell = planSellTrade(
      legacy,
      quote("ASML", 110, DAY2),
      shares(2) - DUST_QTY_MICRO,
      { device: "dev-a", t: 5 },
    );
    assert.equal(sell.ok, true);
    if (!sell.ok) return;
    assert.equal(sell.trade.lotTakes[0].qtyMicro, shares(2));
    const after = replayStockTrades([...legacy, sell.trade]);
    assert.equal(after.lots.length, 0);
  });
});

describe("legacy portfolio empty is a no-op", () => {
  it("ignores empty/invalid lots", () => {
    assert.deepEqual(legacyPortfolioToTrades(emptyPortfolio(0)), []);
    assert.deepEqual(legacyPortfolioToTrades(null), []);
  });
});
