import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buyStock,
  costMicroFor,
  DEFAULT_STARTING_CASH_MICRO,
  DUST_QTY_MICRO,
  eligibleSellQtyMicro,
  emptyPortfolio,
  heldQtyMicro,
  heldTickersNeedingQuotes,
  isStaleQuote,
  isValidQuoteDate,
  isWhitelistedTicker,
  latestCloseOnOrBefore,
  MAX_POSITIONS,
  MICRO_PER_EURO,
  MIN_POSITION_MICRO,
  positionSummaries,
  portfolioEquityMicro,
  proceedsMicroFor,
  qtyMicroForAmount,
  sanitizePortfolio,
  sellAllQtyMicro,
  sellStock,
  STOCK_WHITELIST,
  STALE_QUOTE_MS,
  TICKER_WHITELIST,
  totalPnlMicro,
  type PortfolioState,
  type StockQuote,
} from "./stocks.ts";

const euro = (n: number) => n * MICRO_PER_EURO;
const shares = (n: number) => n * 1_000_000;

const quote = (
  ticker: string,
  priceEuros: number,
  date: string,
  extra: Partial<StockQuote> = {},
): StockQuote => ({
  ticker,
  priceMicro: euro(priceEuros),
  date,
  ...extra,
});

function buyOk(
  state: PortfolioState,
  q: StockQuote,
  qtyMicro: number,
  opts?: Parameters<typeof buyStock>[3],
) {
  const r = buyStock(state, q, qtyMicro, opts);
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) throw new Error("unreachable");
  return r;
}

function sellOk(
  state: PortfolioState,
  q: StockQuote,
  qtyMicro: number,
  opts?: Parameters<typeof sellStock>[3],
) {
  const r = sellStock(state, q, qtyMicro, opts);
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) throw new Error("unreachable");
  return r;
}

const DAY1 = "2026-12-10";
const DAY2 = "2026-12-11";
const DAY3 = "2026-12-14"; // Monday after a Friday DAY2

describe("whitelist", () => {
  it("has ~30 unique tickers including the Dutch heavyweights", () => {
    assert.equal(STOCK_WHITELIST.length, 30);
    assert.equal(TICKER_WHITELIST.length, 30);
    assert.equal(new Set(TICKER_WHITELIST).size, 30);
    for (const t of ["ASML", "SHEL", "UNA", "ADYEN", "ING", "AAPL", "VWCE"]) {
      assert.ok(TICKER_WHITELIST.includes(t), t);
    }
    assert.equal(
      STOCK_WHITELIST.find((s) => s.ticker === "ASML")?.name,
      "ASML Holding",
    );
  });

  it("lookup is case/whitespace tolerant and rejects strangers", () => {
    assert.equal(isWhitelistedTicker("asml"), true);
    assert.equal(isWhitelistedTicker("  SHEL "), true);
    assert.equal(isWhitelistedTicker("BTC"), false);
    assert.equal(isWhitelistedTicker(""), false);
    assert.equal(isWhitelistedTicker(undefined), false);
    assert.equal(isWhitelistedTicker(42), false);
  });
});

describe("integer money math", () => {
  it("buy cost rounds up, sell proceeds round down", () => {
    // 3 micro-euros per share, 1 micro-share: cost 1 micro, proceeds 0.
    assert.equal(costMicroFor(3, 1), 1);
    assert.equal(proceedsMicroFor(3, 1), 0);
    // 2 shares at €900 → exactly €1,800.
    assert.equal(costMicroFor(euro(900), shares(2)), euro(1800));
    assert.equal(proceedsMicroFor(euro(900), shares(2)), euro(1800));
    assert.equal(costMicroFor(0, 5), 0);
    assert.equal(costMicroFor(euro(10), -1), 0);
    assert.equal(proceedsMicroFor(10.5, 5), 0);
  });

  it("qtyMicroForAmount floors so the amount is never overspent (bar 1 micro)", () => {
    const qty = qtyMicroForAmount(euro(100), euro(900));
    assert.equal(qty, 111111); // floor(100/900 * 1e6), remainder discarded
    assert.ok(
      qtyMicroForAmount(euro(100), euro(900)) * 900 <= euro(100) * 1_000_000,
    );
    const cost = costMicroFor(euro(900), qty);
    assert.ok(cost <= euro(100), `cost ${cost}`);
    assert.equal(cost, 99_999_900);
    assert.equal(qtyMicroForAmount(euro(100), 0), 0);
    assert.equal(qtyMicroForAmount(-5, euro(10)), 0);
  });
});

describe("emptyPortfolio", () => {
  it("accepts non-negative integer micro cash and rejects junk", () => {
    assert.deepEqual(emptyPortfolio(euro(10000)), {
      cashMicro: euro(10000),
      lots: [],
    });
    assert.equal(DEFAULT_STARTING_CASH_MICRO, euro(10_000));
    assert.throws(() => emptyPortfolio(-1));
    assert.throws(() => emptyPortfolio(1.5));
    assert.throws(() => emptyPortfolio(Number.NaN));
  });
});

describe("buying", () => {
  it("buys whole shares: cash drops by the exact integer cost, lot recorded", () => {
    const s0 = emptyPortfolio(euro(10_000));
    const r = buyOk(s0, quote("ASML", 900, DAY1), shares(2));
    assert.equal(r.costMicro, euro(1800));
    assert.equal(r.state.cashMicro, euro(8200));
    assert.equal(r.state.lots.length, 1);
    assert.deepEqual(r.lot, {
      ticker: "ASML",
      qtyMicro: shares(2),
      priceMicro: euro(900),
      costMicro: euro(1800),
      date: DAY1,
    });
    // lowercase tickers normalise onto the whitelist entry
    const r2 = buyOk(s0, quote(" asml ", 900, DAY1), shares(1));
    assert.equal(r2.ticker, "ASML");
    // original state untouched
    assert.equal(s0.cashMicro, euro(10_000));
    assert.equal(s0.lots.length, 0);
  });

  it("buys fractional micro-shares for a €100 amount", () => {
    const s0 = emptyPortfolio(euro(10_000));
    const qty = qtyMicroForAmount(euro(100), euro(900));
    const r = buyOk(s0, quote("ASML", 900, DAY1), qty);
    assert.ok(r.costMicro >= MIN_POSITION_MICRO);
    assert.ok(r.costMicro <= euro(100));
    assert.equal(r.state.lots[0].qtyMicro, qty);
    // Edge pinned for the UI layer: flooring an amount of exactly the €50
    // minimum can land just below it (cost €49.9995), so an amount-based UI
    // must ask for slightly more than the minimum.
    const minQty = qtyMicroForAmount(euro(50), euro(900));
    assert.deepEqual(buyStock(s0, quote("ASML", 900, DAY1), minQty), {
      ok: false,
      reason: "below-min-position",
    });
  });

  it("rejects unknown tickers, bad prices, bad dates and bad quantities", () => {
    const s0 = emptyPortfolio(euro(10_000));
    assert.deepEqual(buyStock(s0, quote("DOGE", 1, DAY1), 10), {
      ok: false,
      reason: "not-whitelisted",
    });
    for (const priceMicro of [0, -5, 1.5, Number.NaN]) {
      const r = buyStock(
        s0,
        { ticker: "ASML", priceMicro, date: DAY1 },
        shares(1),
      );
      assert.deepEqual(r, { ok: false, reason: "invalid-price" });
    }
    for (const date of ["2026-13-01", "2026-02-30", "10-12-2026", ""]) {
      assert.deepEqual(buyStock(s0, quote("ASML", 10, date), shares(10)), {
        ok: false,
        reason: "invalid-date",
      });
    }
    for (const qty of [0, -1, 1.5]) {
      assert.deepEqual(buyStock(s0, quote("ASML", 10, DAY1), qty), {
        ok: false,
        reason: "invalid-amount",
      });
    }
  });

  it("enforces the €50 minimum position per lot", () => {
    const s0 = emptyPortfolio(euro(10_000));
    // €49,99 of stock: 4999 shares of €0.01
    assert.deepEqual(buyStock(s0, quote("ING", 0.01, DAY1), shares(4999)), {
      ok: false,
      reason: "below-min-position",
    });
    // exactly €50 passes the minimum (and the 50% rule)
    assert.equal(buyStock(s0, quote("ING", 0.01, DAY1), shares(5000)).ok, true);
  });

  it("enforces cash: cannot spend money that is not there", () => {
    const s0 = emptyPortfolio(euro(100));
    // €200 of ING, but only €100 cash (also >50% of equity, cash checked first)
    assert.deepEqual(buyStock(s0, quote("ING", 10, DAY1), shares(20)), {
      ok: false,
      reason: "insufficient-cash",
    });
  });

  it("enforces the 50%-of-equity cap per ticker, existing lots included", () => {
    const s0 = emptyPortfolio(euro(10_000));
    // €6,000 in one buy exceeds 50% of €10,000 equity.
    assert.deepEqual(buyStock(s0, quote("ASML", 1000, DAY1), shares(6)), {
      ok: false,
      reason: "exceeds-position-limit",
    });
    // Exactly €5,000 is allowed.
    const r1 = buyOk(s0, quote("ASML", 1000, DAY1), shares(5));
    // Adding another €100 (min position) to ASML breaches the cap: 5100 > 5000.
    const add = buyStock(r1.state, quote("ASML", 100, DAY1), shares(1)); // €100 → 5100 total
    assert.deepEqual(add, { ok: false, reason: "exceeds-position-limit" });
    // ...but €100 of a *different* ticker is fine.
    assert.equal(
      buyStock(r1.state, quote("ING", 10, DAY1), shares(10)).ok,
      true,
    );
  });

  it("opts.equityMicro values the cap at market instead of cost basis", () => {
    const s0 = emptyPortfolio(euro(10_000));
    // Caller says equity is really €20,000 → a €6,000 buy fits under 50%.
    const qty = qtyMicroForAmount(euro(6000), euro(1000));
    const r = buyStock(s0, quote("ASML", 1000, DAY1), qty, {
      equityMicro: euro(20_000),
    });
    assert.equal(r.ok, true);
    // Without the override the same buy breaches the cost-basis cap.
    assert.deepEqual(buyStock(s0, quote("ASML", 1000, DAY1), qty), {
      ok: false,
      reason: "exceeds-position-limit",
    });
  });

  it("enforces at most 5 distinct tickers; topping up an existing one is fine", () => {
    let s = emptyPortfolio(euro(10_000));
    const five = ["ASML", "SHEL", "UNA", "ING", "KPN"];
    for (const t of five) {
      s = buyOk(s, quote(t, 10, DAY1), shares(5)).state; // €50 each
    }
    assert.equal(MAX_POSITIONS, 5);
    assert.deepEqual(buyStock(s, quote("ADYEN", 10, DAY1), shares(5)), {
      ok: false,
      reason: "too-many-positions",
    });
    assert.equal(buyStock(s, quote("ING", 10, DAY1), shares(5)).ok, true);
  });
});

describe("selling and hold-until-next-close", () => {
  it("same-day sale is blocked; next trading day's quote settles it", () => {
    const s0 = buyOk(
      emptyPortfolio(euro(10_000)),
      quote("ASML", 100, DAY1),
      shares(5),
    ).state;
    assert.deepEqual(sellStock(s0, quote("ASML", 110, DAY1), shares(5)), {
      ok: false,
      reason: "hold-until-next-close",
    });
    const r = sellOk(s0, quote("ASML", 110, DAY2), shares(5));
    assert.equal(r.proceedsMicro, euro(550));
    assert.equal(r.costBasisMicro, euro(500));
    assert.equal(r.pnlMicro, euro(50));
    assert.equal(r.state.lots.length, 0);
    assert.equal(r.state.cashMicro, euro(10_000) - euro(500) + euro(550));
  });

  it("clock tampering cannot unlock a sale: settlement uses quote dates only", () => {
    const bought = buyOk(
      emptyPortfolio(euro(10_000)),
      quote("ASML", 100, DAY1),
      shares(2),
    ).state;
    const deviceFarFuture = Date.parse("2099-01-01T00:00:00Z");
    // Device clock a year/set far ahead, but the only available quote is
    // still DAY1's close → still blocked.
    const blocked = sellStock(bought, quote("ASML", 100, DAY1), shares(2), {
      nowMs: deviceFarFuture,
    });
    assert.deepEqual(blocked, { ok: false, reason: "hold-until-next-close" });
    // Device clock back at the buy moment, but a DAY2 quote exists → settles.
    const ok = sellStock(bought, quote("ASML", 100, DAY2), shares(2), {
      nowMs: Date.parse("2026-12-10T09:00:00Z"),
    });
    assert.equal(ok.ok, true);
  });

  it("per-lot eligibility: yesterday's lot sells today, today's lot does not", () => {
    let s = emptyPortfolio(euro(10_000));
    s = buyOk(s, quote("ASML", 100, DAY1), shares(2)).state;
    s = buyOk(s, quote("ASML", 120, DAY2), shares(2)).state;
    // Selling 3 shares at DAY2's close: only the DAY1 lot (2) is eligible.
    assert.deepEqual(sellStock(s, quote("ASML", 120, DAY2), shares(3)), {
      ok: false,
      reason: "hold-until-next-close",
    });
    // Selling exactly the DAY1 lot at DAY2 works, FIFO basis = €200.
    const r = sellOk(s, quote("ASML", 130, DAY2), shares(2));
    assert.equal(r.costBasisMicro, euro(200));
    assert.equal(r.pnlMicro, euro(60)); // 260 - 200
    assert.equal(r.state.lots.length, 1);
    assert.equal(r.state.lots[0].date, DAY2);
    // And the remaining lot can go at DAY3.
    assert.equal(
      sellStock(r.state, quote("ASML", 130, DAY3), shares(2)).ok,
      true,
    );
  });

  it("partial sales consume FIFO and split the cost basis proportionally", () => {
    let s = emptyPortfolio(euro(10_000));
    s = buyOk(s, quote("ING", 10, DAY1), shares(10)).state; // basis €100
    s = buyOk(s, quote("ING", 20, DAY2), shares(10)).state; // basis €200
    const r = sellOk(s, quote("ING", 30, DAY3), shares(15));
    // 10 shares from lot 1 (€100) + 5 from lot 2 (half of €200 = €100).
    assert.equal(r.costBasisMicro, euro(200));
    assert.equal(r.proceedsMicro, euro(450));
    assert.equal(r.pnlMicro, euro(250));
    assert.equal(r.state.lots.length, 1);
    assert.equal(r.state.lots[0].qtyMicro, shares(5));
    assert.equal(r.state.lots[0].costMicro, euro(100));
  });

  it("no short selling: selling more than held, or nothing, is rejected", () => {
    const s = buyOk(
      emptyPortfolio(euro(10_000)),
      quote("ING", 10, DAY1),
      shares(10),
    ).state;
    assert.deepEqual(sellStock(s, quote("ING", 10, DAY2), shares(20)), {
      ok: false,
      reason: "exceeds-holding",
    });
    assert.deepEqual(sellStock(s, quote("KPN", 10, DAY2), shares(1)), {
      ok: false,
      reason: "no-position",
    });
    assert.deepEqual(
      sellStock(emptyPortfolio(euro(100)), quote("KPN", 10, DAY2), shares(1)),
      {
        ok: false,
        reason: "no-position",
      },
    );
  });

  it("a loss-making sale reports negative P/L and credits the lower proceeds", () => {
    const s = buyOk(
      emptyPortfolio(euro(10_000)),
      quote("TSLA", 200, DAY1),
      shares(2),
    ).state;
    const r = sellOk(s, quote("TSLA", 150, DAY2), shares(2));
    assert.equal(r.pnlMicro, euro(-100));
    assert.equal(r.state.cashMicro, euro(10_000) - euro(400) + euro(300));
  });

  it("selling does not mutate the previous portfolio", () => {
    const s = buyOk(
      emptyPortfolio(euro(10_000)),
      quote("ING", 10, DAY1),
      shares(10),
    ).state;
    const snapshot = structuredClone(s);
    sellOk(s, quote("ING", 12, DAY2), shares(1));
    assert.deepEqual(s, snapshot);
  });
});

describe("stale quotes", () => {
  const fetched = Date.parse("2026-12-10T18:00:00Z");

  it("isStaleQuote triggers strictly after 36 h", () => {
    assert.equal(isStaleQuote(fetched, fetched + STALE_QUOTE_MS), false);
    assert.equal(isStaleQuote(fetched, fetched + STALE_QUOTE_MS + 1), true);
    assert.equal(isStaleQuote(fetched, fetched), false);
    assert.equal(isStaleQuote(undefined, fetched + 10 ** 12), false);
  });

  it("stale quotes are rejected on buy and sell unless allowStale", () => {
    const q: StockQuote = {
      ticker: "ING",
      priceMicro: euro(10),
      date: DAY1,
      fetchedAtMs: fetched,
    };
    const late = fetched + STALE_QUOTE_MS + 60_000;
    const s0 = emptyPortfolio(euro(10_000));
    assert.deepEqual(buyStock(s0, q, shares(5), { nowMs: late }), {
      ok: false,
      reason: "stale-quote",
    });
    const bought = buyOk(s0, q, shares(5), { nowMs: fetched + 1000 });
    const q2: StockQuote = { ...q, date: DAY2 };
    assert.deepEqual(sellStock(bought.state, q2, shares(5), { nowMs: late }), {
      ok: false,
      reason: "stale-quote",
    });
    assert.equal(
      sellStock(bought.state, q2, shares(5), { nowMs: late, allowStale: true })
        .ok,
      true,
    );
    // Without nowMs the check is opt-in and does not fire.
    assert.equal(buyStock(s0, q, shares(5)).ok, true);
  });
});

describe("latestCloseOnOrBefore", () => {
  const series = [
    { date: DAY3, closeMicro: euro(30) },
    { date: "2026-12-07", closeMicro: euro(10) },
    { date: DAY1, closeMicro: euro(20) },
    { date: DAY2, closeMicro: euro(25) },
  ];

  it("finds the latest close ≤ date in an unsorted series", () => {
    assert.deepEqual(latestCloseOnOrBefore(series, DAY2), {
      date: DAY2,
      closeMicro: euro(25),
    });
    assert.deepEqual(latestCloseOnOrBefore(series, "2026-12-12"), {
      date: DAY2,
      closeMicro: euro(25),
    });
    assert.deepEqual(latestCloseOnOrBefore(series, "2027-01-01"), {
      date: DAY3,
      closeMicro: euro(30),
    });
    assert.equal(latestCloseOnOrBefore(series, "2026-12-06"), null);
  });

  it("ignores junk points and an invalid target date", () => {
    const messy = [
      ...series,
      { date: "2026-13-40", closeMicro: euro(999) },
      { date: DAY2, closeMicro: 0 },
      { date: DAY2, closeMicro: 1.5 },
    ];
    assert.deepEqual(latestCloseOnOrBefore(messy, DAY3), {
      date: DAY3,
      closeMicro: euro(30),
    });
    assert.equal(latestCloseOnOrBefore(series, "not-a-date"), null);
    assert.equal(latestCloseOnOrBefore([], DAY1), null);
  });

  it("isValidQuoteDate accepts real dates only", () => {
    assert.equal(isValidQuoteDate("2026-12-13"), true);
    assert.equal(isValidQuoteDate("2024-02-29"), true); // leap year
    assert.equal(isValidQuoteDate("2026-02-29"), false);
    assert.equal(isValidQuoteDate("2026-2-9"), false);
    assert.equal(isValidQuoteDate(20261213), false);
  });
});

describe("position summaries and equity", () => {
  it("values positions at supplied prices, missing price falls back to basis", () => {
    let s = emptyPortfolio(euro(10_000));
    s = buyOk(s, quote("ASML", 100, DAY1), shares(10)).state; // €1,000 basis
    s = buyOk(s, quote("ING", 10, DAY1), shares(100)).state; // €1,000 basis

    const summaries = positionSummaries(s, { ASML: euro(120) });
    const asml = summaries.find((x) => x.ticker === "ASML");
    const ing = summaries.find((x) => x.ticker === "ING");
    assert.deepEqual(asml, {
      ticker: "ASML",
      qtyMicro: shares(10),
      costBasisMicro: euro(1000),
      valueMicro: euro(1200),
      pnlMicro: euro(200),
      pnlBps: 2000, // +20%
    });
    assert.equal(ing?.pnlMicro, 0); // no price → valued at basis
    assert.equal(ing?.pnlBps, 0);

    assert.equal(totalPnlMicro(s, { ASML: euro(120) }), euro(200));
    assert.equal(portfolioEquityMicro(s, { ASML: euro(120) }), euro(10_200));
    assert.equal(portfolioEquityMicro(s), euro(10_000)); // cash + basis
  });

  it("negative P/L is reported in truncating basis points", () => {
    const s = buyOk(
      emptyPortfolio(euro(10_000)),
      quote("ASML", 100, DAY1),
      shares(10),
    ).state;
    const [summary] = positionSummaries(s, { ASML: euro(75) });
    assert.equal(summary.pnlMicro, euro(-250));
    assert.equal(summary.pnlBps, -2500);
  });
});

describe("heldTickersNeedingQuotes", () => {
  it("returns held tickers with no valid, unstamped, or only stale quotes, sorted", () => {
    const nowMs = 1_000_000_000;
    const fresh = nowMs;
    const stale = nowMs - STALE_QUOTE_MS - 1;
    const quotes = {
      ASML: [
        { date: DAY1, closeMicro: euro(100), fetchedAtMs: fresh },
        { date: "2026-12-12", closeMicro: euro(110), fetchedAtMs: fresh },
      ],
      SHEL: [{ date: DAY1, closeMicro: euro(30), fetchedAtMs: stale }],
      // Legacy quote without a fetch stamp cannot be judged fresh.
      UNA: [{ date: DAY1, closeMicro: euro(20) }],
      // Later duplicate date wins: stale after fresh -> needs a refetch.
      KPN: [
        { date: DAY1, closeMicro: euro(5), fetchedAtMs: fresh },
        { date: DAY1, closeMicro: euro(5), fetchedAtMs: stale },
      ],
      // Later duplicate date wins: fresh after stale -> usable.
      ING: [
        { date: DAY1, closeMicro: euro(15), fetchedAtMs: stale },
        { date: DAY1, closeMicro: euro(15), fetchedAtMs: fresh },
      ],
    };
    assert.deepEqual(
      heldTickersNeedingQuotes(
        ["SHEL", "ASML", "ING", "UNA", "KPN", "AD", "ASML"],
        quotes,
        DAY2,
        nowMs,
      ),
      ["AD", "KPN", "SHEL", "UNA"],
    );
    assert.deepEqual(heldTickersNeedingQuotes([], quotes, DAY2, nowMs), []);
  });
});

describe("X-5 sell-all, dust and zero-qty cleanup (F10)", () => {
  it("sell-all uses the exact held quantity and leaves no remainder", () => {
    // Buy a fractional position from an XP amount (€900 share, €100 budget).
    const qty = qtyMicroForAmount(euro(100), euro(900));
    let s = buyOk(
      emptyPortfolio(euro(10_000)),
      quote("ASML", 900, DAY1),
      qty,
    ).state;
    assert.equal(heldQtyMicro(s, "ASML"), qty);
    assert.equal(sellAllQtyMicro(s, "ASML"), qty);
    assert.equal(eligibleSellQtyMicro(s, "ASML", DAY1), 0);
    assert.equal(eligibleSellQtyMicro(s, "ASML", DAY2), qty);
    const r = sellOk(s, quote("ASML", 900, DAY2), sellAllQtyMicro(s, "ASML"));
    assert.equal(r.state.lots.length, 0);
    assert.deepEqual(positionSummaries(r.state, { ASML: euro(900) }), []);
    assert.deepEqual(sanitizePortfolio(r.state).lots, []);
  });

  it("a partial sale leaving only dust closes the lot instead of leaving a micro-share", () => {
    const s = buyOk(
      emptyPortfolio(euro(10_000)),
      quote("ASML", 100, DAY1),
      shares(10),
    ).state;
    const qty = shares(10) - DUST_QTY_MICRO;
    const r = sellOk(s, quote("ASML", 110, DAY2), qty);
    assert.equal(r.state.lots.length, 0);
    assert.deepEqual(positionSummaries(r.state), []);
    // No zero-qty rows ever appear from a manually crafted/legacy portfolio.
    const withZero: PortfolioState = {
      ...s,
      lots: [...s.lots, { ...s.lots[0], qtyMicro: 0 }],
    };
    assert.equal(positionSummaries(withZero).length, 1);
    assert.deepEqual(sanitizePortfolio(withZero).lots.length, 1);
    assert.deepEqual(
      sanitizePortfolio({
        cashMicro: euro(100),
        lots: [
          { ...s.lots[0], qtyMicro: 0 },
          { ...s.lots[0], qtyMicro: -5 },
          s.lots[0],
        ],
      }).lots,
      s.lots,
    );
  });
});
