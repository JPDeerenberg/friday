/**
 * Beurs (stocks) as append-only synced events (X-4).
 *
 * Pure logic: no storage, no Svelte store, no clock. Callers supply every
 * timestamp/device and quotes; `stocks-store.ts` persists and wires XP.
 *
 * Model:
 *  - Every buy/sell is a `StockTrade` record with a globally unique id
 *    (`trade:<uuid>` for new buys, `trade:sell:<hash>` for deterministic
 *    sells, `trade:legacy:<hash>` for migrated legacy lots).
 *  - Trades are grouped in per-device sync segments
 *    (`stocks.trades.<deviceId>`, value = StockTrade[]), union-merged by id
 *    like the XP ledger segments. Same-id/different-content conflicts resolve
 *    deterministically (lexicographically smaller canonical record wins).
 *  - The portfolio is derived by replaying trades in `(quoteDate, id)` order;
 *    a sell references the lots it consumed (`lotTakes`/`lotIds`) so replay is
 *    exact across devices. Invalid sells (lots already gone/insufficient) are
 *    skipped during replay.
 *  - XP effects use ledger ids `stock:<tradeId>` (`stockEntryId` in
 *    xp-ledger.ts), so a merged/replayed trade can never charge or pay twice.
 *  - Legacy `friday_stocks_v1` lots migrate into deterministic buy trades
 *    (hash of ticker+date+qty+cost, plus occurrence index for duplicates), so
 *    two devices with the same legacy lots dedupe on merge.
 */
import {
  DUST_QTY_MICRO,
  buyStock,
  isWhitelistedTicker,
  isValidQuoteDate,
  normalizeTicker,
  sellStock,
  type PortfolioState,
  type StockLot,
  type StockQuote,
  type StockRejectReason,
} from "./stocks.ts";
import type { SyncEntry } from "./sync-types.ts";
import { stableStringify } from "./xp-ledger.ts";

export const STOCK_SYNC_CATEGORY = "stocks" as const;
export const STOCK_TRADES_PREFIX = "stocks.trades.";
/** Device segment for deterministic migrated legacy lots (same on all devices). */
export const LEGACY_TRADE_DEVICE = "legacy";

export interface StockLotTake {
  lotId: string;
  qtyMicro: number;
}

export interface StockBuyTrade {
  id: string;
  kind: "buy";
  device: string;
  /** Creation/trusted timestamp (ms). */
  t: number;
  ticker: string;
  qtyMicro: number;
  priceMicro: number;
  /** Quote close date "YYYY-MM-DD"; settlement compares these dates only. */
  date: string;
  /** Cost charged (rounded up micro-XP), matching buyStock. */
  amountMicro: number;
}

export interface StockSellTrade {
  id: string;
  kind: "sell";
  device: string;
  t: number;
  ticker: string;
  /** Requested quantity (proceeds are for this quantity). */
  qtyMicro: number;
  priceMicro: number;
  date: string;
  /** Proceeds credited (rounded down micro-XP), matching sellStock. */
  amountMicro: number;
  /** Lots consumed in FIFO order, including dust-close quantities. */
  lotTakes: StockLotTake[];
  /** Convenience view of the consumed lot ids (same order as lotTakes). */
  lotIds: string[];
}

export type StockTrade = StockBuyTrade | StockSellTrade;

export interface StockTradeConflict {
  id: string;
  kept: StockTrade;
  dropped: StockTrade;
}

export interface StocksSyncEntry extends Omit<SyncEntry, "category"> {
  category: typeof STOCK_SYNC_CATEGORY;
}

/**
 * Structural input shape accepted from sync-service entries. `category` is a
 * plain string until lane S adds `"stocks"` to the `SyncCategory` union; real
 * `SyncEntry` values are assignable to this shape.
 */
export interface StockSyncEntryInput {
  key: string;
  category: string;
  value?: unknown;
  deleted?: boolean;
}

export interface OwnedStockLot extends StockLot {
  id: string;
}

export interface TradeReplay {
  /** Portfolio with cashMicro 0 (the XP ledger is the wallet). */
  portfolio: PortfolioState;
  /** Remaining lots including their owning trade/lot id. */
  lots: OwnedStockLot[];
  appliedIds: Set<string>;
  /** Sells skipped because their referenced lots were already consumed/invalid. */
  rejectedIds: string[];
}

// --------------------------------------------------------------- normalize

const ID_RE = /^trade:[A-Za-z0-9:._-]{1,180}$/;
const DEVICE_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const isSafePos = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isSafeNonNeg = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Defensive boundary for a single stored/synced trade. Null = drop. */
export function sanitizeStockTrade(raw: unknown): StockTrade | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return null;
  if (r.kind !== "buy" && r.kind !== "sell") return null;
  if (typeof r.device !== "string" || !DEVICE_RE.test(r.device)) return null;
  if (typeof r.t !== "number" || !Number.isSafeInteger(r.t) || r.t < 0)
    return null;
  const ticker = normalizeTicker(r.ticker);
  if (!isWhitelistedTicker(ticker)) return null;
  if (!isValidQuoteDate(r.date)) return null;
  if (!isSafePos(r.qtyMicro) || !isSafePos(r.priceMicro)) return null;
  if (!isSafeNonNeg(r.amountMicro)) return null;
  if (r.kind === "buy") {
    return {
      id: r.id,
      kind: "buy",
      device: r.device,
      t: r.t,
      ticker,
      qtyMicro: r.qtyMicro,
      priceMicro: r.priceMicro,
      date: r.date,
      amountMicro: r.amountMicro,
    };
  }
  if (!Array.isArray(r.lotTakes) || r.lotTakes.length === 0) return null;
  const takes: StockLotTake[] = [];
  for (const item of r.lotTakes) {
    if (!item || typeof item !== "object") return null;
    const take = item as Record<string, unknown>;
    if (typeof take.lotId !== "string" || !ID_RE.test(take.lotId)) return null;
    if (!isSafePos(take.qtyMicro)) return null;
    takes.push({ lotId: take.lotId, qtyMicro: take.qtyMicro });
  }
  return {
    id: r.id,
    kind: "sell",
    device: r.device,
    t: r.t,
    ticker,
    qtyMicro: r.qtyMicro,
    priceMicro: r.priceMicro,
    date: r.date,
    amountMicro: r.amountMicro,
    lotTakes: takes,
    lotIds: takes.map((t) => t.lotId),
  };
}

/** Drop invalid trades, dedupe by id (first wins), return deterministic id order. */
export function sanitizeStockTrades(raw: unknown): StockTrade[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, StockTrade>();
  for (const item of raw) {
    const clean = sanitizeStockTrade(item);
    if (!clean || byId.has(clean.id)) continue;
    byId.set(clean.id, clean);
  }
  return [...byId.values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}

/** Deterministic canonical string for conflict resolution/comparison. */
export function canonicalStockTrade(trade: StockTrade): string {
  const base = {
    id: trade.id,
    kind: trade.kind,
    device: trade.device,
    t: trade.t,
    ticker: trade.ticker,
    qtyMicro: trade.qtyMicro,
    priceMicro: trade.priceMicro,
    date: trade.date,
    amountMicro: trade.amountMicro,
  };
  return stableStringify(
    trade.kind === "sell"
      ? { ...base, lotTakes: trade.lotTakes, lotIds: trade.lotIds }
      : base,
  );
}

// --------------------------------------------------------------- hashing/ids

function hashHex(text: string): string {
  let a = 2166136261;
  let b = 2863311530;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = (Math.imul(b ^ c, 16777619) + i) >>> 0;
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return hex(a) + hex(b);
}

export function newStockTradeId(): string {
  try {
    const c = globalThis.crypto as Crypto | undefined;
    if (c && typeof c.randomUUID === "function") {
      return `trade:${c.randomUUID()}`;
    }
  } catch {
    // fall through
  }
  return `trade:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Deterministic id for a legacy lot buy trade: hash of ticker+date+qty+cost
 * (plus occurrence index only for identical duplicate lots). Two devices with
 * the same legacy lots produce the same ids and dedupe on merge.
 */
export function legacyLotTradeId(
  lot: Pick<StockLot, "ticker" | "date" | "qtyMicro" | "costMicro">,
  occurrence = 0,
): string {
  const key = `${normalizeTicker(lot.ticker)}|${lot.date}|${lot.qtyMicro}|${lot.costMicro}`;
  const payload = occurrence > 0 ? `${key}#${occurrence}` : key;
  return `trade:legacy:${hashHex(payload)}`;
}

function legacyLotSortKey(lot: StockLot): string {
  return [
    normalizeTicker(lot.ticker),
    lot.date,
    String(lot.qtyMicro).padStart(20, "0"),
    String(lot.costMicro).padStart(20, "0"),
    String(lot.priceMicro).padStart(20, "0"),
  ].join("|");
}

/**
 * Turn the old device-local `friday_stocks_v1` portfolio lots into buy trades
 * with deterministic ids on the shared `legacy` device segment. Cash is not a
 * trade: the old fake-cash-to-XP migration stays a single ledger entry
 * (`migration:beurs-xp-unification`). Idempotent: re-running merges to the
 * exact same trades.
 */
export function legacyPortfolioToTrades(
  portfolio: Pick<PortfolioState, "lots"> | null | undefined,
): StockTrade[] {
  if (!portfolio || !Array.isArray(portfolio.lots)) return [];
  const lots = portfolio.lots
    .filter(
      (lot) =>
        lot &&
        isWhitelistedTicker(lot.ticker) &&
        isValidQuoteDate(lot.date) &&
        isSafePos(lot.qtyMicro) &&
        isSafePos(lot.priceMicro) &&
        isSafeNonNeg(lot.costMicro),
    )
    .map((lot) => ({
      ticker: normalizeTicker(lot.ticker),
      date: lot.date,
      qtyMicro: lot.qtyMicro,
      priceMicro: lot.priceMicro,
      costMicro: lot.costMicro,
    }));
  lots.sort((a, b) => {
    const ka = legacyLotSortKey({ ...a });
    const kb = legacyLotSortKey({ ...b });
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const occurrences = new Map<string, number>();
  const out: StockTrade[] = [];
  for (const lot of lots) {
    const key = legacyLotSortKey({ ...lot });
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    const t = Date.parse(`${lot.date}T00:00:00Z`);
    out.push({
      id: legacyLotTradeId(lot, occurrence),
      kind: "buy",
      device: LEGACY_TRADE_DEVICE,
      t: Number.isFinite(t) && t >= 0 ? t : 0,
      ticker: lot.ticker,
      qtyMicro: lot.qtyMicro,
      priceMicro: lot.priceMicro,
      date: lot.date,
      amountMicro: lot.costMicro,
    });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ------------------------------------------------------------------ replay

function dustCloses(leftQty: bigint): boolean {
  return leftQty > 0n && leftQty <= BigInt(DUST_QTY_MICRO);
}

/**
 * Derive remaining lots by replaying trades in `(quoteDate, id)` order.
 * Deterministic across devices; depends only on the union trade set.
 */
export function replayStockTrades(trades: readonly StockTrade[]): TradeReplay {
  const clean = sanitizeStockTrades(trades);
  const sorted = [...clean].sort((a, b) => {
    const byDate = a.date.localeCompare(b.date);
    if (byDate !== 0) return byDate;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  let lots: OwnedStockLot[] = [];
  const appliedIds = new Set<string>();
  const rejectedIds: string[] = [];
  for (const trade of sorted) {
    if (trade.kind === "buy") {
      const lot: OwnedStockLot = {
        id: trade.id,
        ticker: trade.ticker,
        qtyMicro: trade.qtyMicro,
        priceMicro: trade.priceMicro,
        costMicro: trade.amountMicro,
        date: trade.date,
      };
      lots = [...lots, lot];
      appliedIds.add(trade.id);
      continue;
    }
    // Sell: verify every referenced lot still has enough quantity.
    const snapshot = new Map(lots.map((lot) => [lot.id, lot]));
    const checks = new Map<string, number>();
    let valid = true;
    for (const take of trade.lotTakes) {
      const lot = snapshot.get(take.lotId);
      if (!lot || lot.ticker !== trade.ticker) {
        valid = false;
        break;
      }
      const used = (checks.get(take.lotId) ?? 0) + take.qtyMicro;
      if (used > lot.qtyMicro) {
        valid = false;
        break;
      }
      checks.set(take.lotId, used);
    }
    if (!valid) {
      rejectedIds.push(trade.id);
      continue;
    }
    const next = new Map(lots.map((lot) => [lot.id, { ...lot }]));
    for (const take of trade.lotTakes) {
      const lot = next.get(take.lotId);
      if (!lot) {
        valid = false;
        break;
      }
      const lotQty = BigInt(lot.qtyMicro);
      const takeQty = BigInt(take.qtyMicro);
      if (takeQty === lotQty || dustCloses(lotQty - takeQty)) {
        next.delete(take.lotId);
      } else {
        const costPart = (BigInt(lot.costMicro) * takeQty) / lotQty;
        lot.qtyMicro = Number(lotQty - takeQty);
        lot.costMicro = Number(BigInt(lot.costMicro) - costPart);
      }
    }
    if (!valid) {
      rejectedIds.push(trade.id);
      continue;
    }
    lots = [...next.values()];
    appliedIds.add(trade.id);
  }
  return {
    portfolio: {
      cashMicro: 0,
      lots: lots.map(({ id: _id, ...lot }) => lot),
    },
    lots,
    appliedIds,
    rejectedIds,
  };
}

// ----------------------------------------------------------- trade planning

function takesForSale(
  lots: readonly OwnedStockLot[],
  ticker: string,
  qtyMicro: number,
  quoteDate: string,
): StockLotTake[] | null {
  let remaining = BigInt(qtyMicro);
  const takes: StockLotTake[] = [];
  for (const lot of lots) {
    if (remaining <= 0n) break;
    if (lot.ticker !== ticker || !(lot.date < quoteDate)) continue;
    const lotQty = BigInt(lot.qtyMicro);
    const requested = remaining < lotQty ? remaining : lotQty;
    const left = lotQty - requested;
    const dust = dustCloses(left);
    const take = dust ? lotQty : requested;
    takes.push({ lotId: lot.id, qtyMicro: Number(take) });
    remaining = dust ? 0n : remaining - take;
  }
  return remaining === 0n && takes.length > 0 ? takes : null;
}

/**
 * Deterministic sell id from the consumed lots, quantities and how many prior
 * sell trades already touched each lot. Two devices that sell the same lot
 * from the same state compute the same id (one trade/one payout after merge);
 * sequential partial sales touch the lot again and get a fresh id.
 */
export function deterministicSellTradeId(
  ticker: string,
  qtyMicro: number,
  takes: readonly StockLotTake[],
  priorTouches: ReadonlyMap<string, number>,
): string {
  const payload = JSON.stringify([
    normalizeTicker(ticker),
    qtyMicro,
    takes.map((t) => [t.lotId, t.qtyMicro, priorTouches.get(t.lotId) ?? 0]),
  ]);
  return `trade:sell:${hashHex(payload)}`;
}

function priorLotTouches(
  trades: readonly StockTrade[],
  lotIds: readonly string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  const wanted = new Set(lotIds);
  for (const trade of trades) {
    if (trade.kind !== "sell") continue;
    for (const take of trade.lotTakes) {
      if (wanted.has(take.lotId))
        counts.set(take.lotId, (counts.get(take.lotId) ?? 0) + 1);
    }
  }
  return counts;
}

export type TradePlanResult<T> =
  | {
      ok: true;
      trade: T;
      state: PortfolioState;
      proceedsMicro?: number;
      costBasisMicro?: number;
      pnlMicro?: number;
    }
  | { ok: false; reason: StockRejectReason };

export interface BuyPlanOpts {
  device: string;
  t: number;
  /** Real XP wallet in micro-XP (buyStock checks cash and 50% cap). */
  walletCashMicro: number;
  id?: string;
  nowMs?: number;
  allowStale?: boolean;
  equityMicro?: number;
}

/** Validate a buy against the replayed portfolio and build its trade record. */
export function planBuyTrade(
  trades: readonly StockTrade[],
  quote: StockQuote,
  qtyMicro: number,
  opts: BuyPlanOpts,
): TradePlanResult<StockBuyTrade> {
  const replay = replayStockTrades(trades);
  const wallet: PortfolioState = {
    ...replay.portfolio,
    cashMicro: opts.walletCashMicro,
  };
  const result = buyStock(wallet, quote, qtyMicro, {
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    ...(opts.allowStale !== undefined ? { allowStale: opts.allowStale } : {}),
    ...(opts.equityMicro !== undefined
      ? { equityMicro: opts.equityMicro }
      : {}),
  });
  if (!result.ok) return { ok: false, reason: result.reason };
  const trade: StockBuyTrade = {
    id: opts.id ?? newStockTradeId(),
    kind: "buy",
    device: opts.device,
    t: opts.t,
    ticker: result.ticker,
    qtyMicro: result.qtyMicro,
    priceMicro: quote.priceMicro,
    date: quote.date,
    amountMicro: result.costMicro,
  };
  return { ok: true, trade, state: { ...result.state, cashMicro: 0 } };
}

export interface SellPlanOpts {
  device: string;
  t: number;
  id?: string;
  nowMs?: number;
  allowStale?: boolean;
}

/** Validate a sell against replayed lots and build its trade record. */
export function planSellTrade(
  trades: readonly StockTrade[],
  quote: StockQuote,
  qtyMicro: number,
  opts: SellPlanOpts,
): TradePlanResult<StockSellTrade> {
  const replay = replayStockTrades(trades);
  const result = sellStock(replay.portfolio, quote, qtyMicro, {
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    ...(opts.allowStale !== undefined ? { allowStale: opts.allowStale } : {}),
  });
  if (!result.ok) return { ok: false, reason: result.reason };
  const takes = takesForSale(replay.lots, result.ticker, qtyMicro, quote.date);
  if (!takes) {
    return { ok: false, reason: "hold-until-next-close" };
  }
  const prior = priorLotTouches(
    trades,
    takes.map((t) => t.lotId),
  );
  const id =
    opts.id ?? deterministicSellTradeId(result.ticker, qtyMicro, takes, prior);
  const trade: StockSellTrade = {
    id,
    kind: "sell",
    device: opts.device,
    t: opts.t,
    ticker: result.ticker,
    qtyMicro: result.qtyMicro,
    priceMicro: quote.priceMicro,
    date: quote.date,
    amountMicro: result.proceedsMicro,
    lotTakes: takes,
    lotIds: takes.map((t) => t.lotId),
  };
  return {
    ok: true,
    trade,
    state: result.state,
    proceedsMicro: result.proceedsMicro,
    costBasisMicro: result.costBasisMicro,
    pnlMicro: result.pnlMicro,
  };
}

// ------------------------------------------------------------------- merge

/**
 * Union two trade sets by id. Identical ids dedupe; conflicting content
 * resolves deterministically to the lexicographically smaller canonical
 * record, independent of argument order, and is reported.
 */
export function mergeStockTrades(
  local: readonly StockTrade[],
  remote: readonly StockTrade[],
): { trades: StockTrade[]; conflicts: StockTradeConflict[] } {
  const byId = new Map<string, StockTrade>();
  const conflicts: StockTradeConflict[] = [];
  const offer = (raw: StockTrade) => {
    const trade = sanitizeStockTrade(raw);
    if (!trade) return;
    const current = byId.get(trade.id);
    if (!current) {
      byId.set(trade.id, trade);
      return;
    }
    const a = canonicalStockTrade(current);
    const b = canonicalStockTrade(trade);
    if (a === b) return;
    const kept = a < b ? current : trade;
    const dropped = kept === current ? trade : current;
    byId.set(trade.id, kept);
    conflicts.push({ id: trade.id, kept, dropped });
  };
  for (const t of local) offer(t);
  for (const t of remote) offer(t);
  conflicts.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return {
    trades: [...byId.values()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ),
    conflicts,
  };
}

// -------------------------------------------------------------------- sync

export function stockTradeSegmentKey(device: string): string {
  return `${STOCK_TRADES_PREFIX}${device}`;
}

export function stockTradeSegmentDevice(key: string): string | null {
  if (!key.startsWith(STOCK_TRADES_PREFIX)) return null;
  const device = key.slice(STOCK_TRADES_PREFIX.length);
  return DEVICE_RE.test(device) ? device : null;
}

/** Own device segment plus the deterministic legacy segment (if non-empty). */
function segmentTrades(
  trades: readonly StockTrade[],
): Array<{ device: string; trades: StockTrade[] }> {
  const byDevice = new Map<string, StockTrade[]>();
  for (const trade of trades) {
    const list = byDevice.get(trade.device) ?? [];
    list.push(trade);
    byDevice.set(trade.device, list);
  }
  return [...byDevice.entries()]
    .map(([device, list]) => ({
      device,
      trades: [...list].sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      ),
    }))
    .sort((a, b) => (a.device < b.device ? -1 : a.device > b.device ? 1 : 0));
}

/**
 * Convert local trades into per-device sync entries for `stocks` category.
 * Only this device's own segment and the shared deterministic `legacy`
 * segment are emitted (same rule as the XP ledger: never re-emit another
 * device's segment). Keys are `stocks.trades.<deviceId>`; value is the
 * sanitized trade array for that segment.
 */
export function stocksToSyncEntries(
  trades: readonly StockTrade[],
  device: string,
  opts: { rev?: number; updatedAt?: number } = {},
): StocksSyncEntry[] {
  const clean = sanitizeStockTrades(trades);
  const entries: StocksSyncEntry[] = [];
  for (const seg of segmentTrades(clean)) {
    if (seg.device !== device && seg.device !== LEGACY_TRADE_DEVICE) continue;
    if (seg.trades.length === 0) continue;
    const updatedAt =
      opts.updatedAt ?? Math.max(0, ...seg.trades.map((t) => t.t));
    entries.push({
      key: stockTradeSegmentKey(seg.device),
      category: STOCK_SYNC_CATEGORY,
      rev: opts.rev ?? 1,
      updatedAt,
      device: seg.device,
      value: seg.trades,
    });
  }
  return entries;
}

/**
 * Fold remote `stocks` sync entries into the local trade set (union merge,
 * deterministic conflict resolution). Deleted/unknown entries are ignored —
 * segments are append-only. Returns the merged trades, whether anything
 * changed, and conflicts for sync reporting.
 */
export function syncEntriesToStocks(
  local: readonly StockTrade[],
  entries: readonly StockSyncEntryInput[],
): {
  trades: StockTrade[];
  changed: boolean;
  conflicts: StockTradeConflict[];
} {
  const cleanLocal = sanitizeStockTrades(local);
  const remote: StockTrade[] = [];
  for (const entry of entries) {
    if (
      entry.category !== STOCK_SYNC_CATEGORY ||
      entry.deleted ||
      !stockTradeSegmentDevice(entry.key)
    ) {
      continue;
    }
    if (Array.isArray(entry.value)) {
      remote.push(...sanitizeStockTrades(entry.value));
    }
  }
  const merged = mergeStockTrades(cleanLocal, remote);
  const changed =
    merged.trades.length !== cleanLocal.length ||
    merged.trades.some((t, i) => {
      const before = cleanLocal[i];
      return !before || canonicalStockTrade(before) !== canonicalStockTrade(t);
    });
  return { trades: merged.trades, changed, conflicts: merged.conflicts };
}

/** Convenience: trades from entries with no local base. */
export function stockTradesFromSyncEntries(
  entries: readonly StockSyncEntryInput[],
): StockTrade[] {
  return syncEntriesToStocks([], entries).trades;
}
