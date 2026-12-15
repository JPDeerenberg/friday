/**
 * Persisted Beurs (stocks) event store. Wraps the pure event-sourcing logic
 * in `stocks-sync.ts` behind a Svelte writable and localStorage:
 *
 *  - `friday_stocks_trades_v1` holds the union of all known `StockTrade`
 *    records (own device + merged remote segments). Every device only writes
 *    its own segment (`stocks.trades.<deviceId>`), merged by id like the XP
 *    ledger; the deterministic `legacy` segment carries migrated
 *    `friday_stocks_v1` lots.
 *  - The portfolio is derived by replaying trades in `(quoteDate, id)` order.
 *  - XP effects go through `spendXp`/`awardXp` with ledger ids
 *    `stock:<tradeId>` (`stockEntryId`), so a trade can never charge or pay
 *    twice. A failed ledger write leaves both the wallet and trade set
 *    unchanged (no trade without its XP movement).
 *
 * Sync wiring (lane S): in collectLocal call
 *   `for (const e of stocksToSyncEntries(getStockTrades(), deviceId)) add(e.key, "stocks", e.value)`
 * and on apply feed the stocks-category entries to
 * `mergeRemoteStockEntries(entries)`. Both helpers are exported here too.
 */
import { derived, get, writable } from "svelte/store";
import {
  MICRO_PER_EURO,
  type PortfolioState,
  type StockLot,
  type StockQuote,
  type StockRejectReason,
} from "./stocks.ts";
import {
  canonicalStockTrade,
  legacyPortfolioToTrades,
  mergeStockTrades,
  planBuyTrade,
  planSellTrade,
  replayStockTrades,
  sanitizeStockTrades,
  stockTradeSegmentDevice,
  stocksToSyncEntries,
  syncEntriesToStocks,
  type StockBuyTrade,
  type StockSellTrade,
  type StockSyncEntryInput,
  type StockTrade,
  type StockTradeConflict,
  type StocksSyncEntry,
} from "./stocks-sync.ts";
import {
  deviceId,
  awardXp,
  quests,
  spendXp,
  trustedNowMs,
} from "./quests-store.ts";
import { stockEntryId } from "./xp-ledger.ts";

export const STOCK_TRADES_KEY = "friday_stocks_trades_v1";
export const LEGACY_STOCKS_KEY = "friday_stocks_v1";
export const STOCK_LEGACY_IMPORTED_KEY = "friday_stocks_legacy_imported_v1";

export {
  stocksToSyncEntries,
  syncEntriesToStocks,
  stockTradeSegmentKey,
  stockTradeSegmentDevice,
  replayStockTrades,
  legacyPortfolioToTrades,
  legacyLotTradeId,
  canonicalStockTrade,
} from "./stocks-sync.ts";

function lsGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined"
      ? localStorage.getItem(key)
      : null;
  } catch {
    return null;
  }
}

function lsSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // storage blocked/full: the in-memory store still works this session
  }
}

function loadInitialTrades(): StockTrade[] {
  let trades: StockTrade[] = [];
  try {
    const raw = lsGet(STOCK_TRADES_KEY);
    trades = sanitizeStockTrades(raw ? JSON.parse(raw) : null);
  } catch {
    trades = [];
  }
  // One-time legacy import (X-4): deterministic buy-trade ids (hash of
  // ticker+date+qty+cost) also make two devices with the same legacy lots
  // dedupe if both import before their first sync.
  try {
    if (lsGet(STOCK_LEGACY_IMPORTED_KEY) !== "1") {
      const legacyRaw = lsGet(LEGACY_STOCKS_KEY);
      if (legacyRaw) {
        const parsed = JSON.parse(legacyRaw) as { portfolio?: unknown };
        const migrated = legacyPortfolioToTrades(
          parsed?.portfolio as { lots: StockLot[] } | null | undefined,
        );
        if (migrated.length > 0) {
          trades = mergeStockTrades(trades, migrated).trades;
        }
      }
      lsSet(STOCK_LEGACY_IMPORTED_KEY, "1");
    }
  } catch {
    // corrupt legacy blob: keep the event store as-is (retry next start)
  }
  return trades;
}

/** All known stock trades (own + merged remote + deterministic legacy buys). */
export const stockTrades = writable<StockTrade[]>(loadInitialTrades());

stockTrades.subscribe((trades) => {
  lsSet(STOCK_TRADES_KEY, JSON.stringify(trades));
});

/** Derived portfolio (cashMicro stays 0: the XP ledger is the wallet). */
export const stockPortfolio = derived(
  stockTrades,
  ($trades) => replayStockTrades($trades).portfolio,
);

export function getStockTrades(): StockTrade[] {
  return get(stockTrades);
}

export function getStockPortfolio(): PortfolioState {
  return replayStockTrades(getStockTrades()).portfolio;
}

export type StockTradeError =
  StockRejectReason | "ledger-rejected" | "conflict";

export type BuyOutcome =
  | {
      ok: true;
      trade: StockBuyTrade;
      /** Cost charged in micro-XP (same as trade.amountMicro). */
      costMicro: number;
      state: PortfolioState;
    }
  | { ok: false; reason: StockTradeError };

export type SellOutcome =
  | {
      ok: true;
      trade: StockSellTrade;
      proceedsMicro: number;
      costBasisMicro: number;
      pnlMicro: number;
      qtyMicro: number;
      state: PortfolioState;
    }
  | { ok: false; reason: StockTradeError };

export interface TradeCallOpts {
  nowMs?: number;
  allowStale?: boolean;
  equityMicro?: number;
  /** Test/seam overrides; production uses trustedNowMs() and deviceId. */
  t?: number;
  device?: string;
  id?: string;
}

/**
 * Buy micro-shares at `quote`: validate against the replayed portfolio and
 * the real XP wallet, spend XP via ledger id `stock:<tradeId>`, then append
 * the trade event. Nothing changes when either step is rejected.
 */
export function buyShares(
  quote: StockQuote,
  qtyMicro: number,
  opts: TradeCallOpts = {},
): BuyOutcome {
  const trades = getStockTrades();
  const walletMicro = get(quests).xp * MICRO_PER_EURO;
  const plan = planBuyTrade(trades, quote, qtyMicro, {
    device: opts.device ?? deviceId,
    t: opts.t ?? trustedNowMs(),
    walletCashMicro: walletMicro,
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    ...(opts.allowStale !== undefined ? { allowStale: opts.allowStale } : {}),
    ...(opts.equityMicro !== undefined
      ? { equityMicro: opts.equityMicro }
      : {}),
  });
  if (!plan.ok) return { ok: false, reason: plan.reason };
  const { trade } = plan;

  const existing = trades.find((t) => t.id === trade.id);
  if (existing) {
    if (canonicalStockTrade(existing) !== canonicalStockTrade(trade)) {
      return { ok: false, reason: "conflict" };
    }
    return {
      ok: true,
      trade,
      costMicro: trade.amountMicro,
      state: replayStockTrades(trades).portfolio,
    };
  }

  const costXp = Math.ceil(trade.amountMicro / MICRO_PER_EURO);
  const spent = spendXp(costXp, {
    kind: "stock_buy",
    ref: "beurs",
    id: stockEntryId(trade.id),
  });
  if (!spent) return { ok: false, reason: "ledger-rejected" };

  const merged = mergeStockTrades(trades, [trade]).trades;
  stockTrades.set(merged);
  return {
    ok: true,
    trade,
    costMicro: trade.amountMicro,
    state: replayStockTrades(merged).portfolio,
  };
}

/**
 * Sell micro-shares at `quote`: validate against replayed lots, pay out XP
 * via ledger id `stock:<tradeId>` (idempotent across devices/merges), then
 * append the trade event. With sync off/offline retries the deterministic
 * sell id keeps a subsequent retry from paying twice.
 */
export function sellShares(
  quote: StockQuote,
  qtyMicro: number,
  opts: TradeCallOpts = {},
): SellOutcome {
  const trades = getStockTrades();
  const plan = planSellTrade(trades, quote, qtyMicro, {
    device: opts.device ?? deviceId,
    t: opts.t ?? trustedNowMs(),
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    ...(opts.allowStale !== undefined ? { allowStale: opts.allowStale } : {}),
  });
  if (!plan.ok) return { ok: false, reason: plan.reason };
  const { trade } = plan;

  const existing = trades.find((t) => t.id === trade.id);
  if (existing) {
    if (canonicalStockTrade(existing) !== canonicalStockTrade(trade)) {
      return { ok: false, reason: "conflict" };
    }
    return {
      ok: true,
      trade,
      proceedsMicro: trade.amountMicro,
      costBasisMicro: plan.costBasisMicro ?? 0,
      pnlMicro: plan.pnlMicro ?? 0,
      qtyMicro: trade.qtyMicro,
      state: replayStockTrades(trades).portfolio,
    };
  }

  const proceedsXp = Math.floor(trade.amountMicro / MICRO_PER_EURO);
  if (proceedsXp > 0) {
    const paid = awardXp(proceedsXp, {
      kind: "stock_sell",
      ref: "beurs",
      id: stockEntryId(trade.id),
      retryOnFailure: false,
    });
    if (!paid) return { ok: false, reason: "ledger-rejected" };
  }
  const merged = mergeStockTrades(trades, [trade]).trades;
  stockTrades.set(merged);
  return {
    ok: true,
    trade,
    proceedsMicro: trade.amountMicro,
    costBasisMicro: plan.costBasisMicro ?? 0,
    pnlMicro: plan.pnlMicro ?? 0,
    qtyMicro: trade.qtyMicro,
    state: replayStockTrades(merged).portfolio,
  };
}

export interface MergeRemoteStocksResult {
  trades: StockTrade[];
  changed: boolean;
  conflicts: StockTradeConflict[];
}

/**
 * Sync apply path: fold remote `stocks` category entries into the local
 * event log (union by trade id, deterministic conflict winner), persist and
 * return the merged set. Idempotent on replay.
 */
export function mergeRemoteStockEntries(
  entries: readonly StockSyncEntryInput[],
): MergeRemoteStocksResult {
  const local = getStockTrades();
  const res = syncEntriesToStocks(local, entries);
  if (res.changed) stockTrades.set(res.trades);
  return res;
}

/** Collect this device's sync entries (own + deterministic legacy segment). */
export function getStockSyncEntries(
  device: string = deviceId,
): StocksSyncEntry[] {
  return stocksToSyncEntries(getStockTrades(), device);
}

export { stockTradeSegmentDevice as parseStockTradeSegmentKey };
