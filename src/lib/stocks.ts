/**
 * Beurs (paper stock trading), as pure logic. No network, no clock, no
 * storage: the caller supplies quotes (ticker, integer price, quote date)
 * and this module supplies the trading rules.
 *
 * Units — floats never touch money:
 *  - Money is integer *micro-euros*: €1 = 1,000,000 micro. A price of
 *    €182,40 is therefore `182_400_000`, never `182.4`.
 *  - Quantities are integer *micro-shares*: 1 share = 1,000,000 micro-shares,
 *    so a €50 position in a €900 share is legal, and the UI can offer
 *    "invest an amount" instead of whole shares. All intermediate products
 *    are computed in BigInt; buys round the cost up, sells round the
 *    proceeds down (the fractions stay with the house, deterministically).
 *
 * Rules (Wave 1):
 *  - Only the ~30 tickers in {@link STOCK_WHITELIST} can be traded.
 *  - No short selling: selling more than held is rejected.
 *  - One position (per ticker, all its lots) may be at most 50% of the
 *    portfolio equity. Equity is cash + holdings valued at cost basis by
 *    default; a caller that has fresh prices for every holding may pass
 *    `opts.equityMicro` to value at market instead.
 *  - At most 5 distinct tickers held at once; adding to an existing ticker
 *    is always allowed by this rule.
 *  - Minimum buy is €50 of stock per lot.
 *  - Hold-until-next-close: a lot can only be sold at a quote whose date is
 *    *strictly later* than the lot's buy quote date. Settlement compares
 *    quote dates only — never the device clock — so setting the device
 *    clock forward cannot unlock a same-day sale (see tests).
 *  - Stale quotes: when the caller passes both `quote.fetchedAtMs` and
 *    `opts.nowMs`, quotes fetched more than 36 h before `nowMs` are
 *    rejected unless `opts.allowStale` is set.
 *  - No fees, spreads, tax or dividends in Wave 1.
 *
 * Lots are consumed FIFO on sale, per-lot eligibility first: a sale must be
 * fully covered by eligible lots or it is rejected as a whole.
 */
export const MICRO_PER_EURO = 1_000_000;
export const MICRO_PER_SHARE = 1_000_000;
/** Minimum buy per lot: €50. */
export const MIN_POSITION_MICRO = 50 * MICRO_PER_EURO;
/** Maximum distinct tickers held at once. */
export const MAX_POSITIONS = 5;
/** Maximum share of equity in one ticker, in basis points (5000 = 50%). */
export const MAX_POSITION_BPS = 5000;
/** Quotes older than this (by fetch stamp) are stale: 36 hours. */
export const STALE_QUOTE_MS = 36 * 60 * 60 * 1000;
/** Suggested play-money start: €10,000. Funding source is the caller's choice. */
export const DEFAULT_STARTING_CASH_MICRO = 10_000 * MICRO_PER_EURO;
/**
 * Leftover micro-shares at or below this are dust: a partial sale that would
 * leave less than this closes the lot completely (no 1-micro-share rows).
 */
export const DUST_QTY_MICRO = 1;

// ---------------------------------------------------------------- whitelist

export interface StockMeta {
  ticker: string;
  name: string;
  exchange: string;
}

/**
 * The tradable whitelist: 20 Euronext Amsterdam names, 7 large US names and
 * 3 UCITS ETFs. Tickers are plain symbols; mapping them to a provider's
 * symbol format (e.g. a `.AS` suffix) is the quote layer's job, not done here.
 */
export const STOCK_WHITELIST: ReadonlyArray<StockMeta> = [
  { ticker: "ASML", name: "ASML Holding", exchange: "Euronext Amsterdam" },
  { ticker: "SHEL", name: "Shell", exchange: "Euronext Amsterdam" },
  { ticker: "UNA", name: "Unilever", exchange: "Euronext Amsterdam" },
  { ticker: "ADYEN", name: "Adyen", exchange: "Euronext Amsterdam" },
  { ticker: "ING", name: "ING Groep", exchange: "Euronext Amsterdam" },
  { ticker: "ABN", name: "ABN AMRO", exchange: "Euronext Amsterdam" },
  { ticker: "KPN", name: "Koninklijke KPN", exchange: "Euronext Amsterdam" },
  { ticker: "EXOR", name: "Exor", exchange: "Euronext Amsterdam" },
  { ticker: "DSM", name: "DSM-Firmenich", exchange: "Euronext Amsterdam" },
  { ticker: "WKL", name: "Wolters Kluwer", exchange: "Euronext Amsterdam" },
  { ticker: "AD", name: "Ahold Delhaize", exchange: "Euronext Amsterdam" },
  { ticker: "PHIA", name: "Philips", exchange: "Euronext Amsterdam" },
  { ticker: "ASM", name: "ASM International", exchange: "Euronext Amsterdam" },
  { ticker: "BFIT", name: "Basic-Fit", exchange: "Euronext Amsterdam" },
  { ticker: "NN", name: "NN Group", exchange: "Euronext Amsterdam" },
  { ticker: "SBMO", name: "SBM Offshore", exchange: "Euronext Amsterdam" },
  { ticker: "ASR", name: "ASR Nederland", exchange: "Euronext Amsterdam" },
  { ticker: "AGN", name: "Aegon", exchange: "Euronext Amsterdam" },
  { ticker: "FLOW", name: "Flow Traders", exchange: "Euronext Amsterdam" },
  { ticker: "TKWY", name: "Just Eat Takeaway", exchange: "Euronext Amsterdam" },
  { ticker: "AAPL", name: "Apple", exchange: "NASDAQ" },
  { ticker: "MSFT", name: "Microsoft", exchange: "NASDAQ" },
  { ticker: "NVDA", name: "Nvidia", exchange: "NASDAQ" },
  { ticker: "AMZN", name: "Amazon", exchange: "NASDAQ" },
  { ticker: "GOOGL", name: "Alphabet (Google)", exchange: "NASDAQ" },
  { ticker: "META", name: "Meta Platforms", exchange: "NASDAQ" },
  { ticker: "TSLA", name: "Tesla", exchange: "NASDAQ" },
  {
    ticker: "VWCE",
    name: "Vanguard FTSE All-World UCITS ETF",
    exchange: "Euronext Amsterdam",
  },
  {
    ticker: "SXR8",
    name: "iShares S&P 500 UCITS ETF",
    exchange: "Euronext Amsterdam",
  },
  {
    ticker: "VUSA",
    name: "Vanguard S&P 500 UCITS ETF",
    exchange: "Euronext Amsterdam",
  },
];

export const TICKER_WHITELIST: ReadonlyArray<string> = STOCK_WHITELIST.map(
  (m) => m.ticker,
);

const WHITELIST_SET = new Set<string>(TICKER_WHITELIST);

/** Normalise a ticker for lookup: trim + uppercase. Non-strings become "". */
export function normalizeTicker(ticker: unknown): string {
  return typeof ticker === "string" ? ticker.trim().toUpperCase() : "";
}

export function isWhitelistedTicker(ticker: unknown): boolean {
  return WHITELIST_SET.has(normalizeTicker(ticker));
}

// ---------------------------------------------------------------- types

export interface StockQuote {
  ticker: string;
  /** Integer micro-euros per share (> 0). */
  priceMicro: number;
  /** Quote (close) date, "YYYY-MM-DD". This date — not the device date — settles trades. */
  date: string;
  /** When the quote was fetched (epoch ms); only used for the stale check. */
  fetchedAtMs?: number;
}

export interface ClosePoint {
  date: string;
  /** Integer micro-euros per share (> 0). */
  closeMicro: number;
}

export interface StockLot {
  ticker: string;
  qtyMicro: number;
  /** Price paid per share, integer micro-euros. */
  priceMicro: number;
  /** Total cost basis of the remaining lot quantity, integer micro-euros. */
  costMicro: number;
  /** Buy quote date "YYYY-MM-DD"; sales need a strictly later quote date. */
  date: string;
}

export interface PortfolioState {
  cashMicro: number;
  lots: StockLot[];
}

export type StockRejectReason =
  | "not-whitelisted"
  | "invalid-price"
  | "invalid-date"
  | "stale-quote"
  | "invalid-amount"
  | "below-min-position"
  | "insufficient-cash"
  | "too-many-positions"
  | "exceeds-position-limit"
  | "no-position"
  | "exceeds-holding"
  | "hold-until-next-close";

export interface TradeOptions {
  /** Caller's clock reading; only used together with `quote.fetchedAtMs` for the stale check. */
  nowMs?: number;
  /** Accept quotes older than {@link STALE_QUOTE_MS} anyway. */
  allowStale?: boolean;
  /** Buy-side only: portfolio equity at market (caller-valued). Falls back to cash + cost basis. */
  equityMicro?: number;
}

export type BuyResult =
  | {
      ok: true;
      state: PortfolioState;
      ticker: string;
      qtyMicro: number;
      /** Cost charged (rounded up to the nearest micro). */
      costMicro: number;
      lot: StockLot;
    }
  | { ok: false; reason: StockRejectReason };

export type SellResult =
  | {
      ok: true;
      state: PortfolioState;
      ticker: string;
      qtyMicro: number;
      /** Proceeds credited (rounded down to the nearest micro). */
      proceedsMicro: number;
      /** Cost basis removed by this sale (FIFO). */
      costBasisMicro: number;
      /** `proceedsMicro - costBasisMicro`; negative on a loss. */
      pnlMicro: number;
    }
  | { ok: false; reason: StockRejectReason };

// ---------------------------------------------------------------- validation

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True only for a real calendar date in strict "YYYY-MM-DD" form (rejects e.g. 2026-02-30). */
export function isValidQuoteDate(date: unknown): date is string {
  if (typeof date !== "string") return false;
  const m = DATE_RE.exec(date);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

const isSafePositiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const isSafeNonNegativeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * A quote is stale when it was fetched strictly more than 36 h before
 * `nowMs`. Without a fetch stamp the quote cannot be judged and is treated
 * as fresh (the check is opt-in via the stamps the caller supplies).
 */
export function isStaleQuote(
  fetchedAtMs: number | undefined,
  nowMs: number,
): boolean {
  if (fetchedAtMs === undefined || !Number.isFinite(fetchedAtMs)) return false;
  if (!Number.isFinite(nowMs)) return false;
  return nowMs - fetchedAtMs > STALE_QUOTE_MS;
}

/** Empty portfolio. Throws on a negative/fractional/non-finite cash amount. */
export function emptyPortfolio(cashMicro: number): PortfolioState {
  if (!isSafeNonNegativeInt(cashMicro)) {
    throw new Error(
      "Starting cash must be a non-negative integer (micro-euros)",
    );
  }
  return { cashMicro, lots: [] };
}

/**
 * Defensive load boundary for portfolios: drop malformed and zero/negative-qty
 * lots so an "empty" portfolio never renders phantom zero rows. Invalid cash
 * falls back to `fallbackCashMicro` (the starting cash) like before.
 */
export function sanitizePortfolio(
  value: unknown,
  fallbackCashMicro: number = DEFAULT_STARTING_CASH_MICRO,
): PortfolioState {
  const fallback = () => emptyPortfolio(fallbackCashMicro);
  if (!value || typeof value !== "object") return fallback();
  const parsed = value as Partial<PortfolioState>;
  const cash = parsed.cashMicro;
  if (typeof cash !== "number" || !Number.isSafeInteger(cash) || cash < 0)
    return fallback();
  const lots: StockLot[] = [];
  if (Array.isArray(parsed.lots)) {
    for (const lot of parsed.lots) {
      if (!lot || typeof lot.ticker !== "string") continue;
      if (!isWhitelistedTicker(lot.ticker)) continue;
      const date = lot.date;
      if (!isValidQuoteDate(date)) continue;
      if (
        typeof lot.qtyMicro !== "number" ||
        !Number.isSafeInteger(lot.qtyMicro) ||
        lot.qtyMicro <= 0
      )
        continue;
      if (
        typeof lot.priceMicro !== "number" ||
        !Number.isSafeInteger(lot.priceMicro) ||
        lot.priceMicro <= 0
      )
        continue;
      if (
        typeof lot.costMicro !== "number" ||
        !Number.isSafeInteger(lot.costMicro) ||
        lot.costMicro < 0
      )
        continue;
      lots.push({
        ticker: normalizeTicker(lot.ticker),
        qtyMicro: lot.qtyMicro,
        priceMicro: lot.priceMicro,
        costMicro: lot.costMicro,
        date,
      });
    }
  }
  return { cashMicro: cash, lots };
}

/** Total micro-shares held in `ticker` across all lots (0 when none). */
export function heldQtyMicro(state: PortfolioState, ticker: string): number {
  const want = normalizeTicker(ticker);
  let total = 0n;
  for (const lot of state.lots) {
    if (lot.ticker !== want || !isSafePositiveInt(lot.qtyMicro)) continue;
    total += BigInt(lot.qtyMicro);
  }
  return bigToSafeNumber(total);
}

/**
 * Exact quantity to sell for an "Alles" / sell-all action. Selling this exact
 * quantity removes every lot (no amount-to-shares rounding dust left behind).
 */
export function sellAllQtyMicro(state: PortfolioState, ticker: string): number {
  return heldQtyMicro(state, ticker);
}

/** Lots for one ticker in FIFO order that may settle at `quote`. */
export function eligibleSellQtyMicro(
  state: PortfolioState,
  ticker: string,
  quoteDate: string,
): number {
  const want = normalizeTicker(ticker);
  let total = 0n;
  for (const lot of state.lots) {
    if (lot.ticker !== want || !isSafePositiveInt(lot.qtyMicro)) continue;
    if (!isValidQuoteDate(lot.date) || lot.date >= quoteDate) continue;
    total += BigInt(lot.qtyMicro);
  }
  return bigToSafeNumber(total);
}

// ---------------------------------------------------------------- integer money math

const MICRO_PER_SHARE_BIG = BigInt(MICRO_PER_SHARE);

/** Ceiling of priceMicro * qtyMicro / MICRO_PER_SHARE, as BigInt (exact). */
function costBig(priceMicro: number, qtyMicro: number): bigint {
  const product = BigInt(priceMicro) * BigInt(qtyMicro);
  return (product + MICRO_PER_SHARE_BIG - 1n) / MICRO_PER_SHARE_BIG;
}

/** Floor of priceMicro * qtyMicro / MICRO_PER_SHARE, as BigInt (exact). */
function proceedsBig(priceMicro: number, qtyMicro: number): bigint {
  return (BigInt(priceMicro) * BigInt(qtyMicro)) / MICRO_PER_SHARE_BIG;
}

function bigToSafeNumber(v: bigint): number {
  return v > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : Number(v);
}

/** Cost of buying `qtyMicro` at `priceMicro` (rounded up). 0 for invalid inputs. */
export function costMicroFor(priceMicro: number, qtyMicro: number): number {
  if (!isSafePositiveInt(priceMicro) || !isSafePositiveInt(qtyMicro)) return 0;
  return bigToSafeNumber(costBig(priceMicro, qtyMicro));
}

/** Proceeds of selling `qtyMicro` at `priceMicro` (rounded down). 0 for invalid inputs. */
export function proceedsMicroFor(priceMicro: number, qtyMicro: number): number {
  if (!isSafePositiveInt(priceMicro) || !isSafePositiveInt(qtyMicro)) return 0;
  return bigToSafeNumber(proceedsBig(priceMicro, qtyMicro));
}

/**
 * Whole micro-shares affordable for `amountMicro` at `priceMicro`
 * (floored, so the resulting cost never exceeds the amount — modulo the
 * buy-side ceiling rounding of at most 1 micro). 0 for invalid inputs.
 * Note the cost can land up to one micro-share's value below the amount,
 * so an amount of exactly {@link MIN_POSITION_MICRO} may floor to just
 * under the minimum buy; amount-based UIs should ask for slightly more.
 */
export function qtyMicroForAmount(
  amountMicro: number,
  priceMicro: number,
): number {
  if (!isSafePositiveInt(priceMicro) || !isSafeNonNegativeInt(amountMicro)) {
    return 0;
  }
  const qty = (BigInt(amountMicro) * MICRO_PER_SHARE_BIG) / BigInt(priceMicro);
  return bigToSafeNumber(qty);
}

// ---------------------------------------------------------------- quote series

/**
 * Latest close on or before `date` ("YYYY-MM-DD"). The series may be in any
 * order; points with an invalid date or a non-positive/non-integer price
 * are ignored, and between duplicate dates the later array element wins.
 * Returns null when nothing qualifies (including for an invalid `date`).
 */
export function latestCloseOnOrBefore(
  series: readonly ClosePoint[],
  date: string,
): ClosePoint | null {
  if (!isValidQuoteDate(date) || !Array.isArray(series)) return null;
  let best: ClosePoint | null = null;
  for (const point of series) {
    if (!point || !isValidQuoteDate(point.date)) continue;
    if (!isSafePositiveInt(point.closeMicro)) continue;
    if (point.date > date) continue;
    if (best === null || point.date >= best.date) best = point;
  }
  return best === null
    ? null
    : { date: best.date, closeMicro: best.closeMicro };
}

/**
 * Held tickers that have no usable (valid, non-stale) quote on or before
 * `today`, sorted. Used to fetch quotes for holdings that arrived via sync
 * after the Beurs page mounted.
 */
export function heldTickersNeedingQuotes(
  heldTickers: Iterable<string>,
  quotes: Readonly<
    Record<string, readonly (ClosePoint & { fetchedAtMs?: number })[]>
  >,
  today: string,
  nowMs: number,
): string[] {
  const out: string[] = [];
  for (const ticker of new Set(heldTickers)) {
    const series = quotes[ticker] ?? [];
    const latest = latestCloseOnOrBefore(series, today);
    // Later duplicate date wins, matching latestCloseOnOrBefore.
    let point: (ClosePoint & { fetchedAtMs?: number }) | undefined;
    if (latest) {
      for (const candidate of series) {
        if (candidate && candidate.date === latest.date) point = candidate;
      }
    }
    const fetchedAtMs = point?.fetchedAtMs;
    // A quote without a fetch stamp cannot be judged fresh; refetch it.
    const usable =
      latest !== null &&
      typeof fetchedAtMs === "number" &&
      Number.isFinite(fetchedAtMs) &&
      !isStaleQuote(fetchedAtMs, nowMs);
    if (!usable) out.push(ticker);
  }
  return out.sort();
}

// ---------------------------------------------------------------- portfolio reads

function lotsOf(state: PortfolioState, ticker: string): StockLot[] {
  return state.lots.filter((lot) => lot.ticker === ticker);
}

function totalBasisMicro(state: PortfolioState): bigint {
  let total = 0n;
  for (const lot of state.lots) total += BigInt(lot.costMicro);
  return total;
}

function equityBasisMicro(state: PortfolioState, opts?: TradeOptions): bigint {
  if (
    opts?.equityMicro !== undefined &&
    isSafeNonNegativeInt(opts.equityMicro)
  ) {
    return BigInt(opts.equityMicro);
  }
  return BigInt(state.cashMicro) + totalBasisMicro(state);
}

export interface PositionSummary {
  ticker: string;
  qtyMicro: number;
  costBasisMicro: number;
  /** At the supplied price; tickers without a valid price are valued at cost basis. */
  valueMicro: number;
  pnlMicro: number;
  /** Profit/loss in basis points of cost basis, truncated toward zero. 0 when basis is 0. */
  pnlBps: number;
}

/** Per-ticker summary (lots grouped). Values use one floored conversion per ticker. */
export function positionSummaries(
  state: PortfolioState,
  pricesMicro: Readonly<Record<string, number>> = {},
): PositionSummary[] {
  const byTicker = new Map<string, { qty: bigint; basis: bigint }>();
  for (const lot of state.lots) {
    if (!isSafePositiveInt(lot.qtyMicro)) continue;
    const cur = byTicker.get(lot.ticker) ?? { qty: 0n, basis: 0n };
    cur.qty += BigInt(lot.qtyMicro);
    cur.basis += BigInt(lot.costMicro);
    byTicker.set(lot.ticker, cur);
  }

  const out: PositionSummary[] = [];
  for (const [ticker, agg] of byTicker) {
    if (agg.qty <= 0n) continue;
    const price = pricesMicro[ticker];
    const value =
      isSafePositiveInt(price) && agg.qty > 0n
        ? (BigInt(price) * agg.qty) / MICRO_PER_SHARE_BIG
        : agg.basis;
    const pnl = value - agg.basis;
    const pnlBps = agg.basis > 0n ? Number((pnl * 10_000n) / agg.basis) : 0;
    out.push({
      ticker,
      qtyMicro: bigToSafeNumber(agg.qty),
      costBasisMicro: bigToSafeNumber(agg.basis),
      valueMicro: bigToSafeNumber(value),
      pnlMicro: bigToSafeNumber(pnl),
      pnlBps,
    });
  }
  out.sort((a, b) => a.ticker.localeCompare(b.ticker));
  return out;
}

/** Cash + holdings value (missing prices fall back to cost basis, never NaN). */
export function portfolioEquityMicro(
  state: PortfolioState,
  pricesMicro: Readonly<Record<string, number>> = {},
): number {
  let total = BigInt(state.cashMicro);
  for (const s of positionSummaries(state, pricesMicro)) {
    total += BigInt(s.valueMicro);
  }
  return bigToSafeNumber(total);
}

/** Unrealised profit/loss across all positions at the supplied prices. */
export function totalPnlMicro(
  state: PortfolioState,
  pricesMicro: Readonly<Record<string, number>> = {},
): number {
  let total = 0n;
  for (const s of positionSummaries(state, pricesMicro)) {
    total += BigInt(s.pnlMicro);
  }
  return bigToSafeNumber(total);
}

// ---------------------------------------------------------------- trading

type QuoteCheck =
  { ok: true; ticker: string } | { ok: false; reason: StockRejectReason };

function validateQuote(quote: StockQuote, opts?: TradeOptions): QuoteCheck {
  const ticker = normalizeTicker(quote?.ticker);
  if (!WHITELIST_SET.has(ticker))
    return { ok: false, reason: "not-whitelisted" };
  if (!isSafePositiveInt(quote.priceMicro)) {
    return { ok: false, reason: "invalid-price" };
  }
  if (!isValidQuoteDate(quote.date)) {
    return { ok: false, reason: "invalid-date" };
  }
  if (
    !opts?.allowStale &&
    quote.fetchedAtMs !== undefined &&
    opts?.nowMs !== undefined &&
    isStaleQuote(quote.fetchedAtMs, opts.nowMs)
  ) {
    return { ok: false, reason: "stale-quote" };
  }
  return { ok: true, ticker };
}

/** Buy `qtyMicro` micro-shares at the quote price. See module header for the rules. */
export function buyStock(
  state: PortfolioState,
  quote: StockQuote,
  qtyMicro: number,
  opts?: TradeOptions,
): BuyResult {
  const checked = validateQuote(quote, opts);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  const ticker = checked.ticker;

  if (!isSafePositiveInt(qtyMicro))
    return { ok: false, reason: "invalid-amount" };

  const cost = costBig(quote.priceMicro, qtyMicro);
  if (cost < BigInt(MIN_POSITION_MICRO)) {
    return { ok: false, reason: "below-min-position" };
  }
  if (cost > BigInt(state.cashMicro)) {
    return { ok: false, reason: "insufficient-cash" };
  }

  const held = lotsOf(state, ticker);
  if (held.length === 0) {
    const distinct = new Set(state.lots.map((lot) => lot.ticker)).size;
    if (distinct >= MAX_POSITIONS) {
      return { ok: false, reason: "too-many-positions" };
    }
  }

  const existingBasis = held.reduce(
    (sum, lot) => sum + BigInt(lot.costMicro),
    0n,
  );
  const equity = equityBasisMicro(state, opts);
  const limit = (equity * BigInt(MAX_POSITION_BPS)) / 10_000n;
  if (existingBasis + cost > limit) {
    return { ok: false, reason: "exceeds-position-limit" };
  }

  const costMicro = Number(cost);
  const lot: StockLot = {
    ticker,
    qtyMicro,
    priceMicro: quote.priceMicro,
    costMicro,
    date: quote.date,
  };
  return {
    ok: true,
    state: {
      cashMicro: state.cashMicro - costMicro,
      lots: [...state.lots, lot],
    },
    ticker,
    qtyMicro,
    costMicro,
    lot,
  };
}

/** Sell `qtyMicro` micro-shares at the quote price. See module header for the rules. */
export function sellStock(
  state: PortfolioState,
  quote: StockQuote,
  qtyMicro: number,
  opts?: TradeOptions,
): SellResult {
  const checked = validateQuote(quote, opts);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  const ticker = checked.ticker;

  if (!isSafePositiveInt(qtyMicro))
    return { ok: false, reason: "invalid-amount" };

  const held = lotsOf(state, ticker);
  const heldQty = held.reduce((sum, lot) => sum + BigInt(lot.qtyMicro), 0n);
  if (heldQty === 0n) return { ok: false, reason: "no-position" };
  if (BigInt(qtyMicro) > heldQty) {
    return { ok: false, reason: "exceeds-holding" };
  }

  // Hold-until-next-close: only lots bought at a strictly earlier quote
  // date may settle this sale. Quote dates are compared as strings, which
  // is chronological for validated YYYY-MM-DD dates — the device clock
  // plays no part, so clock tampering cannot unlock a sale.
  const eligible = held.filter((lot) => lot.date < quote.date);
  const eligibleQty = eligible.reduce(
    (sum, lot) => sum + BigInt(lot.qtyMicro),
    0n,
  );
  if (eligibleQty < BigInt(qtyMicro)) {
    return { ok: false, reason: "hold-until-next-close" };
  }

  const proceeds = proceedsBig(quote.priceMicro, qtyMicro);

  let remaining = BigInt(qtyMicro);
  let basisRemoved = 0n;
  const nextLots: StockLot[] = [];
  const eligibleSet = new Set<StockLot>(eligible);

  for (const lot of state.lots) {
    if (lot.ticker !== ticker || !eligibleSet.has(lot) || remaining === 0n) {
      nextLots.push(lot);
      continue;
    }
    const lotQty = BigInt(lot.qtyMicro);
    const requestedTake = remaining < lotQty ? remaining : lotQty;
    const leftQty = lotQty - requestedTake;
    // A partial take that would leave only dust close the lot completely, so
    // "Alles" (or a rounded split) never leaves a 1-micro-share tombstone.
    const dustTake = leftQty > 0n && leftQty <= BigInt(DUST_QTY_MICRO);
    const take = dustTake ? lotQty : requestedTake;
    // Whole-lot takes remove the full remaining basis (no dust left behind);
    // partial takes remove a proportional, floored share of the basis.
    const basisPart =
      take === lotQty
        ? BigInt(lot.costMicro)
        : (BigInt(lot.costMicro) * take) / lotQty;
    basisRemoved += basisPart;
    remaining = dustTake ? 0n : remaining - take;
    if (leftQty > 0n && !dustTake) {
      nextLots.push({
        ...lot,
        qtyMicro: Number(leftQty),
        costMicro: Number(BigInt(lot.costMicro) - basisPart),
      });
    }
  }

  const proceedsMicro = bigToSafeNumber(proceeds);
  const costBasisMicro = bigToSafeNumber(basisRemoved);
  return {
    ok: true,
    state: {
      cashMicro: bigToSafeNumber(BigInt(state.cashMicro) + proceeds),
      lots: nextLots,
    },
    ticker,
    qtyMicro,
    proceedsMicro,
    costBasisMicro,
    pnlMicro: proceedsMicro - costBasisMicro,
  };
}
