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

const MICRO_PER_EURO = 1_000_000;
const MICRO_PER_SHARE = 1_000_000;
const euro = (n: number) => n * MICRO_PER_EURO;
const shares = (n: number) => n * MICRO_PER_SHARE;
const DAY1 = "2026-12-10";
const DAY2 = "2026-12-11";

// Legacy device-local portfolio before importing the event store.
storage.setItem(
  "friday_stocks_v1",
  JSON.stringify({
    portfolio: {
      cashMicro: 0,
      lots: [
        {
          ticker: "ASML",
          qtyMicro: shares(2),
          priceMicro: euro(100),
          costMicro: euro(200),
          date: DAY1,
        },
      ],
    },
    quotes: {},
    xpUnified: true,
  }),
);

const store = await import("./quests-store.ts");
const stocks = await import("./stocks-store.ts");
const ledger = await import("./xp-ledger.ts");
const stocksPure = await import("./stocks.ts");
const { get } = await import("svelte/store");

describe("X-4 stocks event store + XP ledger ids", () => {
  it("migrates legacy friday_stocks_v1 lots once with deterministic trade ids", () => {
    const trades = stocks.getStockTrades();
    const legacy = trades.filter((t) => t.device === "legacy");
    assert.equal(legacy.length, 1);
    assert.equal(legacy[0].kind, "buy");
    assert.equal(
      ledger.stockEntryId(legacy[0].id),
      `stock:${legacy[0].id.slice(6)}`,
    );
    assert.deepEqual(
      stocks.getStockPortfolio().lots,
      JSON.parse(storage.getItem("friday_stocks_v1")!).portfolio.lots,
    );
    // Re-importing legacy trades through a sync merge does not duplicate.
    const entries = stocks.stocksToSyncEntries(trades, "dev-local");
    const merged = stocks.mergeRemoteStockEntries(entries);
    assert.equal(merged.trades.length, trades.length);
    assert.equal(get(stocks.stockTrades).length, trades.length);
  });

  it("buy/sell spend and pay XP with stock:<tradeId> ledger ids; replay matches portfolio", () => {
    assert.equal(
      store.awardXp(1000, {
        kind: "migration",
        ref: "test-seed",
        id: "migration:test-seed",
      }),
      true,
    );
    assert.equal(get(store.quests).xp, 1000);

    const quoteBuy = { ticker: "ING", priceMicro: euro(10), date: DAY1 };
    const buy = stocks.buyShares(quoteBuy, shares(5), {
      t: 100,
      device: "dev-local",
      id: "trade:test-buy-1",
    });
    assert.equal(buy.ok, true);
    if (!buy.ok) return;
    assert.equal(get(store.quests).xp, 950);
    const buyEntry = ledger.findEntry(get(store.xpLedger), "stock:test-buy-1");
    assert.equal(buyEntry?.kind, "stock_buy");
    assert.equal(buyEntry?.delta, -50);
    assert.equal(buyEntry?.meta?.["season"], get(store.quests).season);
    assert.ok(stocks.getStockPortfolio().lots.some((l) => l.ticker === "ING"));

    // Sell the legacy ASML lot: exact sell-all leaves no lot and pays out once.
    const quoteSell = { ticker: "ASML", priceMicro: euro(110), date: DAY2 };
    const qty = stocksPure.sellAllQtyMicro(stocks.getStockPortfolio(), "ASML");
    const sell = stocks.sellShares(quoteSell, qty, {
      t: 200,
      device: "dev-local",
    });
    assert.equal(sell.ok, true);
    if (!sell.ok) return;
    assert.equal(sell.proceedsMicro, euro(220));
    assert.equal(get(store.quests).xp, 950 + 220);
    const sellEntry = ledger.findEntry(
      get(store.xpLedger),
      ledger.stockEntryId(sell.trade.id),
    );
    assert.equal(sellEntry?.kind, "stock_sell");
    assert.equal(sellEntry?.delta, 220);
    assert.equal(
      stocks.getStockPortfolio().lots.filter((l) => l.ticker === "ASML").length,
      0,
    );
    // Replaying the same sale is rejected (no double payout).
    const again = stocks.sellShares(quoteSell, qty, {
      t: 201,
      device: "dev-local",
    });
    assert.equal(again.ok, false);
    assert.equal(get(store.quests).xp, 1170);
  });

  it("a rejected ledger write changes neither the wallet nor the trade log", () => {
    const walletBefore = get(store.quests).xp;
    const tradesBefore = stocks.getStockTrades().length;

    store.__setXpAppendGuardForTests(() => "forced ledger failure");
    // Buy is rejected before spending: no trade and no wallet change.
    const buy = stocks.buyShares(
      { ticker: "KPN", priceMicro: euro(1), date: DAY1 },
      shares(50),
      { t: 300, device: "dev-local", id: "trade:test-fail-buy" },
    );
    assert.deepEqual(buy, { ok: false, reason: "ledger-rejected" });
    // Sell payout is rejected: no sell trade and no wallet change.
    const sell = stocks.sellShares(
      { ticker: "ING", priceMicro: euro(10), date: DAY2 },
      shares(1),
      { t: 301, device: "dev-local", id: "trade:test-fail-sell" },
    );
    assert.deepEqual(sell, { ok: false, reason: "ledger-rejected" });
    store.__setXpAppendGuardForTests(null);

    assert.equal(get(store.quests).xp, walletBefore);
    assert.equal(stocks.getStockTrades().length, tradesBefore);
    assert.equal(
      stocks.getStockPortfolio().lots.filter((l) => l.ticker === "ING")[0]
        .qtyMicro,
      shares(5),
    );
  });

  it("merges another device's stock segment deterministically", () => {
    const local = stocks.getStockTrades();
    const remoteTrade = {
      id: "trade:remote-buy",
      kind: "buy" as const,
      device: "dev-b",
      t: 400,
      ticker: "KPN",
      qtyMicro: shares(50),
      priceMicro: euro(1),
      date: DAY1,
      amountMicro: euro(50),
    };
    const remoteEntries = stocks.stocksToSyncEntries(
      [...local, remoteTrade],
      "dev-b",
    );
    assert.ok(remoteEntries.some((e) => e.key === "stocks.trades.dev-b"));
    const merged = stocks.mergeRemoteStockEntries(remoteEntries);
    assert.equal(merged.changed, true);
    assert.equal(merged.conflicts.length, 0);
    assert.ok(stocks.getStockTrades().some((t) => t.id === "trade:remote-buy"));
    const replay = stocks.replayStockTrades(stocks.getStockTrades());
    assert.equal(
      replay.portfolio.lots.some(
        (l) => l.ticker === "KPN" && l.qtyMicro === shares(50),
      ),
      true,
    );
    // Replay is idempotent.
    const again = stocks.mergeRemoteStockEntries(remoteEntries);
    assert.equal(again.changed, false);
  });
});
