<script lang="ts">
  /**
   * Spellen: Dutch hub for Blackjack and the paper stock market ("Beurs").
   * Pure game/trading logic lives in `#lib/games/*`, `#lib/stocks.ts`; the
   * portfolio is derived from synced append-only trade events in
   * `#lib/stocks-store.ts` and every XP change goes through the quests ledger.
   * This page owns only UI state, the quotes cache and the one-time legacy
   * fake-cash -> XP migration marker.
   */
  import { onDestroy, onMount, untrack } from "svelte";
  import Button from "#lib/components/Button.svelte";
  import Chip from "#lib/components/Chip.svelte";
  import Icon from "#lib/components/Icon.svelte";
  import BlackjackCard from "#lib/components/BlackjackCard.svelte";
  import { currentPage, userSettings } from "#lib/stores.ts";
  import { awardXp, quests } from "#lib/quests-store.ts";
  import { isDemoMode } from "#lib/demo-mode.ts";
  import {
    getMotionMode,
    prefersReducedMotion,
    springIn,
  } from "#lib/motion.ts";
  import {
    DEFAULT_STARTING_CASH_MICRO,
    MICRO_PER_EURO,
    MICRO_PER_SHARE,
    STOCK_WHITELIST,
    emptyPortfolio,
    heldTickersNeedingQuotes,
    isStaleQuote,
    isValidQuoteDate,
    latestCloseOnOrBefore,
    positionSummaries,
    qtyMicroForAmount,
    sanitizePortfolio,
    sellAllQtyMicro,
    type ClosePoint,
    type PortfolioState,
    type StockQuote,
  } from "#lib/stocks.ts";
  import { fetchQuotes } from "#lib/stocks-quotes.ts";
  import {
    buyShares,
    sellShares,
    stockPortfolio,
    type StockTradeError,
  } from "#lib/stocks-store.ts";
  import { SYNC_DB_KEY } from "#lib/sync-types.ts";

  const STOCKS_KEY = "friday_stocks_v1";
  const BEURS_DISCLAIMER =
    "Je handelt met je echte Friday-XP — hetzelfde saldo als bij Blackjack en cijferkaarten. Koersen (in euro's) tellen 1-op-1 als XP per aandeel en komen automatisch binnen als slotkoers van de vorige beursdag; handelen kan alleen tegen zo'n opgehaalde koers — zelf een koers invoeren kan niet. Kopen rondt af naar hele XP omhoog, verkopen naar beneden.";

  function localTodayKey(date = new Date()): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function readLocal(key: string): string | null {
    try {
      return typeof localStorage === "undefined"
        ? null
        : localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeLocal(key: string, value: string): void {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
    } catch {
      // storage blocked/full: unsaved state still works this session
    }
  }

  // ------------------------------------------------------------------ beurs

  type StoredQuote = ClosePoint & { fetchedAtMs?: number };

  interface StoredStocks {
    /**
     * Legacy local portfolio (kept only for the one-time fake-cash -> XP
     * migration and as input for the stocks event-store migration). The live
     * portfolio is derived from synced trade events in `stocks-store.ts`.
     */
    legacyPortfolio: PortfolioState;
    quotes: Record<string, StoredQuote[]>;
    /** One-time migration marker: fake Beurs-cash converted to real XP. */
    xpUnified: boolean;
  }

  function sanitizeQuotes(value: unknown): Record<string, StoredQuote[]> {
    const out: Record<string, StoredQuote[]> = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return out;
    for (const [ticker, series] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (!Array.isArray(series)) continue;
      const points: StoredQuote[] = [];
      for (const point of series) {
        if (!point || typeof point !== "object") continue;
        const parsed = point as Partial<StoredQuote>;
        const date = parsed.date;
        if (!isValidQuoteDate(date)) continue;
        if (
          typeof parsed.closeMicro !== "number" ||
          !Number.isSafeInteger(parsed.closeMicro) ||
          parsed.closeMicro <= 0
        )
          continue;
        points.push({
          date,
          closeMicro: parsed.closeMicro,
          ...(typeof parsed.fetchedAtMs === "number" &&
          Number.isFinite(parsed.fetchedAtMs)
            ? { fetchedAtMs: parsed.fetchedAtMs }
            : {}),
        });
      }
      if (points.length > 0) {
        points.sort((a, b) => a.date.localeCompare(b.date));
        out[ticker] = points;
      }
    }
    return out;
  }

  function defaultStocks(): StoredStocks {
    return {
      legacyPortfolio: emptyPortfolio(DEFAULT_STARTING_CASH_MICRO),
      quotes: {},
      xpUnified: false,
    };
  }

  function loadStocks(): StoredStocks {
    try {
      const raw = readLocal(STOCKS_KEY);
      if (!raw) return defaultStocks();
      const parsed = JSON.parse(raw) as {
        portfolio?: unknown;
        quotes?: unknown;
        xpUnified?: unknown;
      };
      return {
        legacyPortfolio: sanitizePortfolio(parsed.portfolio),
        quotes: sanitizeQuotes(parsed.quotes),
        xpUnified: parsed.xpUnified === true,
      };
    } catch {
      return defaultStocks();
    }
  }

  function persistStoredStocks(value: StoredStocks): void {
    writeLocal(
      STOCKS_KEY,
      JSON.stringify({
        portfolio: value.legacyPortfolio,
        quotes: value.quotes,
        xpUnified: value.xpUnified,
      }),
    );
  }

  // One-time XP unification: the Beurs used to keep a separate fake cash
  // wallet. Trades now spend/award the REAL Friday XP (same ledger as
  // Blackjack and grade cards), so convert the stored fake cash into real
  // XP exactly once (kind "migration" counts as earned), then zero it.
  // Fresh installs get the same 10.000 XP starting stake as before, as XP.
  //
  // The grant MUST be idempotent: a fixed entry id makes appendEntry dedupe
  // it globally (ledger sync merges by id), so a second device, a storage
  // clear, or a re-login can never mint it again. If the ledger rejects the
  // append, the flag stays false so the next start retries (X-2: no fallback).
  function runLegacyXpUnification(initial: StoredStocks): StoredStocks {
    if (initial.xpUnified) return initial;
    const grantXp = Math.floor(
      initial.legacyPortfolio.cashMicro / MICRO_PER_EURO,
    );
    let unified = true;
    if (grantXp > 0 && !isDemoMode()) {
      unified = awardXp(grantXp, {
        kind: "migration",
        ref: "beurs-start",
        id: "migration:beurs-xp-unification",
      });
    }
    if (!unified) return initial;
    const next: StoredStocks = {
      ...initial,
      xpUnified: true,
      legacyPortfolio: { ...initial.legacyPortfolio, cashMicro: 0 },
    };
    persistStoredStocks(next);
    return next;
  }

  const initialStocks = runLegacyXpUnification(loadStocks());
  let stocks = $state<StoredStocks>(initialStocks);

  function updateStocks(patch: Partial<StoredStocks>): void {
    stocks = { ...stocks, ...patch };
    persistStoredStocks(stocks);
  }

  /** Live portfolio derived by replaying append-only stock trades. */
  const portfolio = $derived($stockPortfolio);

  /** Real Friday XP balance (micro-XP) — the Beurs wallet IS this balance. */
  const xpBalanceMicro = $derived(($quests.xp ?? 0) * MICRO_PER_EURO);

  /**
   * Beurs amounts are XP, not euros: fetched EUR closes are taken 1-op-1 as
   * XP per share (see BEURS_DISCLAIMER), so the micro math is unchanged —
   * only the displayed unit is XP. Large totals render without decimals,
   * per-share prices keep cents precision.
   */
  function formatXp(micro: number): string {
    const value = micro / MICRO_PER_EURO;
    const decimals = Math.abs(value) >= 10000 ? 0 : 2;
    const formatted = new Intl.NumberFormat("nl-NL", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    }).format(value);
    return `${formatted} XP`;
  }

  function formatShares(qtyMicro: number): string {
    return new Intl.NumberFormat("nl-NL", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 6,
    }).format(qtyMicro / MICRO_PER_SHARE);
  }

  function formatPercent(bps: number): string {
    return `${(bps / 100).toLocaleString("nl-NL", {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    })}%`;
  }

  function signedPercent(bps: number): string {
    return `${bps > 0 ? "+" : ""}${formatPercent(bps)}`;
  }

  function pnlArrow(micro: number): string {
    return micro > 0 ? "▲" : micro < 0 ? "▼" : "";
  }

  function formatDateKey(key: string): string {
    const [year, month, day] = key.split("-").map(Number);
    if (!year || !month || !day) return key;
    return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString(
      "nl-NL",
      { day: "numeric", month: "numeric", year: "numeric", timeZone: "UTC" },
    );
  }

  /** Parse a Dutch euro amount ("182,40", "1.234,56", "100") to micro-euros. */
  function parseEuroToMicro(text: string): number | null {
    const cleaned = text.trim().replace("€", "").replace(/\s/g, "");
    if (!cleaned) return null;
    const normalized = cleaned.includes(",")
      ? cleaned.replace(/\./g, "").replace(",", ".")
      : cleaned;
    const value = Number(normalized);
    if (!Number.isFinite(value) || value <= 0) return null;
    const micro = Math.round(value * MICRO_PER_EURO);
    return micro > 0 ? micro : null;
  }

  /** Micro-euros → a Dutch amount string for the amount input ("100", "182,40"). */
  function amountInputValue(micro: number): string {
    const text = (micro / MICRO_PER_EURO).toFixed(2).replace(".", ",");
    return text.endsWith(",00") ? text.slice(0, -3) : text;
  }

  function withQuote(
    quotes: Record<string, StoredQuote[]>,
    quote: StockQuote & { fetchedAtMs: number },
  ): Record<string, StoredQuote[]> {
    const list = (quotes[quote.ticker] ?? []).filter(
      (point) => point.date !== quote.date,
    );
    list.push({
      date: quote.date,
      closeMicro: quote.priceMicro,
      fetchedAtMs: quote.fetchedAtMs,
    });
    list.sort((a, b) => a.date.localeCompare(b.date));
    return { ...quotes, [quote.ticker]: list };
  }

  const stockReasonText: Record<StockTradeError, string> = {
    "not-whitelisted": "Dit aandeel staat niet op de toegestane lijst.",
    "invalid-price":
      "Er is geen geldige koers beschikbaar. Vernieuw eerst de koersen.",
    "invalid-date": "Er is geen geldige koersdatum. Vernieuw eerst de koersen.",
    "stale-quote": "Deze koers is te oud. Vernieuw eerst de koersen.",
    "invalid-amount": "Vul een geldig bedrag in.",
    "below-min-position": "Kopen kan vanaf 50 XP per keer.",
    "insufficient-cash":
      "Niet genoeg XP. Verdien eerst meer XP met cijfers of Blackjack.",
    "too-many-positions":
      "Je hebt al 5 verschillende aandelen. Verkoop er eerst een.",
    "exceeds-position-limit":
      "Dit aandeel zou meer dan de helft van je portefeuille worden.",
    "no-position": "Je hebt geen aandelen van dit ticker in bezit.",
    "exceeds-holding": "Je hebt niet zoveel van dit aandeel in bezit.",
    "hold-until-next-close":
      "Verkopen kan pas bij een koers van een latere dag dan je aankoop.",
    "ledger-rejected": "Je XP-saldo bijwerken lukte niet. Probeer het opnieuw.",
    conflict:
      "Deze transactie bestaat al met andere gegevens. Vernieuw de koersen en probeer opnieuw.",
  };

  let stockTicker = $state(STOCK_WHITELIST[0].ticker);
  let stockAmount = $state("");
  let tradeKind = $state<"buy" | "sell">("buy");
  /** Exact share fraction chosen by a sell shortcut (25/50/Alles); null = amount input. */
  let sellFraction = $state<number | null>(null);
  let stockMessage = $state<string | null>(null);
  let stockError = $state<string | null>(null);
  let tradePanelEl = $state<HTMLDivElement | null>(null);

  /**
   * The only quote a trade may settle at: the latest close actually fetched
   * from the quote source (stored by refreshLiveQuotes). There is deliberately
   * NO way to type your own price — that would let anyone buy at 0,01 XP or sell
   * at an invented high price and farm XP/P&L.
   */
  function tradeQuote(): (StockQuote & { fetchedAtMs?: number }) | null {
    const latest = latestQuoteInfo(stockTicker);
    if (!latest) {
      stockError =
        "Nog geen opgehaalde koers voor dit aandeel. Tik op Vernieuwen om de koersen op te halen.";
      return null;
    }
    const point = (stocks.quotes[stockTicker] ?? []).find(
      (candidate) => candidate.date === latest.date,
    );
    return {
      ticker: stockTicker,
      priceMicro: latest.closeMicro,
      date: latest.date,
      fetchedAtMs: point?.fetchedAtMs,
    };
  }

  function nextDayKey(key: string): string {
    const [year, month, day] = key.split("-").map(Number);
    if (!year || !month || !day) return key;
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`;
  }

  function lotsForTicker(ticker: string) {
    return portfolio.lots.filter((lot) => lot.ticker === ticker);
  }

  /**
   * Earliest quote date from which the whole position can be sold. Null when
   * every lot can settle at today's latest fetched close.
   */
  function positionLockedUntil(ticker: string): string | null {
    const lots = lotsForTicker(ticker);
    if (lots.length === 0) return null;
    const latest = latestQuoteInfo(ticker);
    const total = lots.reduce((sum, lot) => sum + BigInt(lot.qtyMicro), 0n);
    const eligible = latest
      ? lots
          .filter((lot) => lot.date < latest.date)
          .reduce((sum, lot) => sum + BigInt(lot.qtyMicro), 0n)
      : 0n;
    if (eligible >= total) return null;
    const newest = lots.reduce(
      (max, lot) => (lot.date > max ? lot.date : max),
      lots[0].date,
    );
    return nextDayKey(newest);
  }

  function tradeErrorText(reason: StockTradeError): string {
    if (reason === "hold-until-next-close") {
      const until = positionLockedUntil(stockTicker);
      if (until)
        return `Kan nog niet verkocht worden tot ${formatDateKey(until)} (na een latere slotkoers).`;
    }
    return stockReasonText[reason];
  }

  function tradeStock(kind: "buy" | "sell"): void {
    stockMessage = null;
    stockError = null;
    const quote = tradeQuote();
    if (!quote) return;
    const opts = { nowMs: Date.now() };
    if (kind === "buy") {
      const amountMicro = parseEuroToMicro(stockAmount);
      if (!amountMicro) {
        stockError = "Vul een XP-bedrag in, bijvoorbeeld 100.";
        return;
      }
      const qtyMicro = qtyMicroForAmount(amountMicro, quote.priceMicro);
      const result = buyShares(quote, qtyMicro, opts);
      if (!result.ok) {
        stockError = tradeErrorText(result.reason);
        return;
      }
      stockMessage = `Gekocht voor ${formatXp(result.costMicro)}: ${formatShares(result.trade.qtyMicro)} aandelen ${result.trade.ticker}.`;
      stockAmount = "";
      return;
    }

    const position = positions.find((pos) => pos.ticker === stockTicker);
    let qtyMicro: number;
    if (sellFraction !== null && position) {
      qtyMicro =
        sellFraction >= 1
          ? sellAllQtyMicro(portfolio, stockTicker)
          : Math.max(1, Math.floor(position.qtyMicro * sellFraction));
    } else {
      const amountMicro = parseEuroToMicro(stockAmount);
      if (!amountMicro) {
        stockError = "Vul een XP-bedrag in, of kies 25%, 50% of Alles.";
        return;
      }
      qtyMicro = qtyMicroForAmount(amountMicro, quote.priceMicro);
      // Typing an amount that covers the whole position behaves like "Alles":
      // sell the exact held quantity so no dust remains.
      if (
        position &&
        amountMicro >= position.valueMicro &&
        position.qtyMicro > 0
      ) {
        qtyMicro = sellAllQtyMicro(portfolio, stockTicker);
      }
    }
    const result = sellShares(quote, qtyMicro, opts);
    if (!result.ok) {
      stockError = tradeErrorText(result.reason);
      return;
    }
    const pnl =
      result.pnlMicro > 0
        ? `winst ${formatXp(result.pnlMicro)}`
        : result.pnlMicro < 0
          ? `verlies ${formatXp(result.pnlMicro)}`
          : "geen winst of verlies";
    stockMessage = `Verkocht voor ${formatXp(result.proceedsMicro)}: ${formatShares(result.qtyMicro)} aandelen ${result.trade.ticker} (${pnl}).`;
    stockAmount = "";
    sellFraction = null;
  }

  // ------------------------------------------------------- live EOD quotes
  // Play-money wallet only: refreshing quotes never touches XP or cash.

  let quotesRefreshing = $state(false);
  let quotesRefreshPending = false;
  let quotesUpdatedAtMs = $state<number | null>(null);
  let quotesNotice = $state<string | null>(null);

  const quotesUpdatedLabel = $derived(
    quotesUpdatedAtMs === null
      ? null
      : new Date(quotesUpdatedAtMs).toLocaleTimeString("nl-NL", {
          hour: "2-digit",
          minute: "2-digit",
        }),
  );

  /** Held tickers + tickers with a stored series + the selected one. */
  function liveQuoteTickers(): string[] {
    const tickers = new Set<string>();
    for (const lot of portfolio.lots) tickers.add(lot.ticker);
    for (const ticker of Object.keys(stocks.quotes)) tickers.add(ticker);
    tickers.add(stockTicker);
    return [...tickers];
  }

  async function refreshLiveQuotes(): Promise<void> {
    if (quotesRefreshing) {
      quotesRefreshPending = true;
      return;
    }
    quotesRefreshing = true;
    quotesNotice = null;
    try {
      const live = await fetchQuotes(liveQuoteTickers());
      if (live.length === 0) {
        quotesNotice =
          "Koersen ophalen is niet gelukt. Probeer het later opnieuw met Vernieuwen.";
        return;
      }
      let nextQuotes = stocks.quotes;
      for (const quote of live) nextQuotes = withQuote(nextQuotes, quote);
      updateStocks({ quotes: nextQuotes });
      quotesUpdatedAtMs = Date.now();
      stockMessage = `Koersen bijgewerkt (${live.length} ${live.length === 1 ? "aandeel" : "aandelen"}).`;
    } finally {
      quotesRefreshing = false;
      if (quotesRefreshPending) {
        quotesRefreshPending = false;
        void refreshLiveQuotes();
      }
    }
  }

  /** Held tickers that still lack a usable local quote (fetch after sync). */
  function heldTickersMissingQuotes(): string[] {
    return heldTickersNeedingQuotes(
      portfolio.lots.map((lot) => lot.ticker),
      stocks.quotes,
      localTodayKey(),
      Date.now(),
    );
  }

  // Sync can deliver remote trades after mount (debounced startup sync);
  // fetch quotes for newly held tickers without depending on stocks.quotes.
  const heldTickerKey = $derived(
    [...new Set(portfolio.lots.map((lot) => lot.ticker))].sort().join(","),
  );
  $effect(() => {
    const heldKey = heldTickerKey;
    const enabled = $userSettings.gamesEnabled;
    if (!heldKey || !enabled) return;
    untrack(() => {
      if (heldTickersMissingQuotes().length > 0) void refreshLiveQuotes();
    });
  });

  onMount(() => {
    if ($userSettings.gamesEnabled) void refreshLiveQuotes();
    const onSync = () => {
      if (!$userSettings.gamesEnabled) return;
      if (heldTickersMissingQuotes().length > 0) void refreshLiveQuotes();
    };
    window.addEventListener(SYNC_DB_KEY, onSync);
    return () => window.removeEventListener(SYNC_DB_KEY, onSync);
  });

  const latestPrices = $derived.by(() => {
    const today = localTodayKey();
    const prices: Record<string, number> = {};
    for (const meta of STOCK_WHITELIST) {
      const latest = latestCloseOnOrBefore(
        stocks.quotes[meta.ticker] ?? [],
        today,
      );
      if (latest) prices[meta.ticker] = latest.closeMicro;
    }
    return prices;
  });

  const positions = $derived(positionSummaries(portfolio, latestPrices));
  const totalValueMicro = $derived(
    xpBalanceMicro + positions.reduce((sum, pos) => sum + pos.valueMicro, 0),
  );
  const investedMicro = $derived(
    positions.reduce((sum, pos) => sum + pos.valueMicro, 0),
  );
  const totalCostBasisMicro = $derived(
    positions.reduce((sum, pos) => sum + pos.costBasisMicro, 0),
  );
  const totalPnlMicro = $derived(
    positions.reduce((sum, pos) => sum + pos.pnlMicro, 0),
  );
  const totalPnlBps = $derived.by(() =>
    totalCostBasisMicro > 0
      ? Number((BigInt(totalPnlMicro) * 10_000n) / BigInt(totalCostBasisMicro))
      : 0,
  );
  const cashPct = $derived(
    totalValueMicro > 0
      ? Math.round((xpBalanceMicro / totalValueMicro) * 100)
      : 0,
  );
  const investedPct = $derived(
    totalValueMicro > 0
      ? Math.round((investedMicro / totalValueMicro) * 100)
      : 0,
  );

  function latestQuoteInfo(ticker: string): ClosePoint | null {
    return latestCloseOnOrBefore(stocks.quotes[ticker] ?? [], localTodayKey());
  }

  function latestQuoteStale(ticker: string): boolean {
    const latest = latestQuoteInfo(ticker);
    if (!latest) return false;
    const point = (stocks.quotes[ticker] ?? []).find(
      (candidate) => candidate.date === latest.date,
    );
    return isStaleQuote(point?.fetchedAtMs, Date.now());
  }

  /** Deduplicated, date-sorted close series for a ticker (last write wins). */
  function quoteSeries(ticker: string): StoredQuote[] {
    const byDate = new Map<string, StoredQuote>();
    for (const point of stocks.quotes[ticker] ?? []) {
      byDate.set(point.date, point);
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  /** Latest close vs the close before it (both on/before today), in bps. */
  function dayChangeBps(ticker: string): number | null {
    const today = localTodayKey();
    const series = quoteSeries(ticker).filter((point) => point.date <= today);
    if (series.length < 2) return null;
    const latest = series[series.length - 1];
    const previous = series[series.length - 2];
    if (previous.closeMicro <= 0) return null;
    return Number(
      (BigInt(latest.closeMicro - previous.closeMicro) * 10_000n) /
        BigInt(previous.closeMicro),
    );
  }

  /** Day P&L in micro-euros for a held quantity, or null without a previous close. */
  function dayPnlMicroFor(ticker: string, qtyMicro: number): number | null {
    const today = localTodayKey();
    const series = quoteSeries(ticker).filter((point) => point.date <= today);
    if (series.length < 2) return null;
    const latest = series[series.length - 1];
    const previous = series[series.length - 2];
    return Number(
      (BigInt(latest.closeMicro - previous.closeMicro) * BigInt(qtyMicro)) /
        BigInt(MICRO_PER_SHARE),
    );
  }

  const totalDayPnlMicro = $derived.by(() => {
    let sum = 0;
    let hasDay = false;
    for (const pos of positions) {
      const day = dayPnlMicroFor(pos.ticker, pos.qtyMicro);
      if (day !== null) {
        hasDay = true;
        sum += day;
      }
    }
    return hasDay ? sum : null;
  });

  function stockName(ticker: string): string {
    return (
      STOCK_WHITELIST.find((meta) => meta.ticker === ticker)?.name ?? ticker
    );
  }

  const selectedPosition = $derived(
    positions.find((pos) => pos.ticker === stockTicker) ?? null,
  );
  const selectedLatest = $derived(latestQuoteInfo(stockTicker));
  const selectedStale = $derived(latestQuoteStale(stockTicker));
  const selectedDayBps = $derived(dayChangeBps(stockTicker));
  const selectedLockedUntil = $derived(positionLockedUntil(stockTicker));

  const sparkline = $derived.by(() => {
    const series = quoteSeries(stockTicker).slice(-60);
    if (series.length < 2) return null;
    const width = 100;
    const height = 36;
    const pad = 3;
    const values = series.map((point) => point.closeMicro);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const range = max - min;
    const stepX = (width - pad * 2) / (series.length - 1);
    const pts = series.map((point, index) => {
      const x = pad + index * stepX;
      const y =
        range === 0
          ? height / 2
          : pad + (1 - (point.closeMicro - min) / range) * (height - pad * 2);
      return { date: point.date, closeMicro: point.closeMicro, x, y };
    });
    const points = pts
      .map((pt) => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`)
      .join(" ");
    return {
      points,
      area: `${pad},${height - pad} ${points} ${width - pad},${height - pad}`,
      pts,
      up: values[values.length - 1] >= values[0],
      from: series[0].date,
      to: series[series.length - 1].date,
    };
  });

  // Scrub position on the selected-stock chart (pointer/touch drag).
  let scrubIdx = $state<number | null>(null);
  const scrubPoint = $derived(
    scrubIdx !== null && sparkline ? (sparkline.pts[scrubIdx] ?? null) : null,
  );
  function onChartPointer(e: PointerEvent): void {
    if (!sparkline) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (e.clientX - rect.left) / rect.width;
    const idx = Math.round(ratio * (sparkline.pts.length - 1));
    scrubIdx = Math.max(0, Math.min(sparkline.pts.length - 1, idx));
  }

  // Portfolio allocation donut segments (cash + each position).
  const ALLOC_COLORS = [
    "#c4b5fd",
    "#6ee7b7",
    "#fcd34d",
    "#93c5fd",
    "#f9a8d4",
    "#fca5a5",
  ];
  const allocation = $derived.by(() => {
    const segs = [
      {
        label: "XP in kas",
        micro: xpBalanceMicro,
        color: ALLOC_COLORS[0],
      },
      ...positions.map((pos, i) => ({
        label: pos.ticker,
        micro: pos.valueMicro,
        color: ALLOC_COLORS[(i + 1) % ALLOC_COLORS.length],
      })),
    ].filter((s) => s.micro > 0);
    const total = Math.max(1, totalValueMicro);
    const C = 2 * Math.PI * 44;
    let acc = 0;
    return segs.map((s) => {
      const frac = s.micro / total;
      const seg = {
        ...s,
        pct: Math.round(frac * 100),
        dash: `${Math.max(0, frac * C - 1.5).toFixed(2)} ${(C - Math.max(0, frac * C - 1.5)).toFixed(2)}`,
        offset: (-acc * C).toFixed(2),
      };
      acc += frac;
      return seg;
    });
  });

  // Tiny per-position sparklines for the positions list.
  const miniSparks = $derived.by(() => {
    const out: Record<string, { points: string; up: boolean }> = {};
    for (const pos of positions) {
      const series = quoteSeries(pos.ticker).slice(-20);
      if (series.length < 2) continue;
      const w = 100;
      const h = 28;
      const pad = 4;
      const values = series.map((point) => point.closeMicro);
      const min = Math.min(...values);
      const range = Math.max(...values) - min || 1;
      const pts = series
        .map((point, index) => {
          const x = pad + (index * (w - pad * 2)) / (series.length - 1);
          const y =
            pad + (1 - (point.closeMicro - min) / range) * (h - pad * 2);
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(" ");
      out[pos.ticker] = {
        points: pts,
        up: values[values.length - 1] >= values[0],
      };
    }
    return out;
  });

  interface QuickChip {
    label: string;
    value: string;
    fraction?: number;
  }

  /**
   * Buy shortcuts are XP amounts; sell shortcuts are exact share fractions
   * (including "Alles" = the exact held quantity, never amount/price dust).
   */
  const quickAmountChips = $derived.by((): QuickChip[] => {
    if (tradeKind === "buy") {
      return [
        { label: "10 XP", value: "10" },
        { label: "50 XP", value: "50" },
        { label: "100 XP", value: "100" },
        { label: "Alles", value: amountInputValue(xpBalanceMicro) },
      ];
    }
    if (!selectedPosition) return [];
    return [
      { label: "25%", fraction: 0.25 },
      { label: "50%", fraction: 0.5 },
      { label: "Alles", fraction: 1 },
    ].map((chip) => ({
      ...chip,
      value: amountInputValue(
        Math.floor(selectedPosition.valueMicro * (chip.fraction ?? 1)),
      ),
    }));
  });

  function selectStock(ticker: string): void {
    stockTicker = ticker;
    sellFraction = null;
    stockError = null;
    stockMessage = null;
    const calm = prefersReducedMotion() || getMotionMode() === "uit";
    tradePanelEl?.scrollIntoView({
      behavior: calm ? "auto" : "smooth",
      block: "nearest",
    });
  }

  // Animated total: count toward the new value and flash up/down on change.
  let displayedTotalMicro = $state(untrack(() => totalValueMicro));
  let totalFlash = $state<"up" | "down" | null>(null);
  let totalAnimatedOnce = false;
  let totalRaf = 0;
  let totalFlashTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    const target = totalValueMicro;
    const from = untrack(() => displayedTotalMicro);
    if (!totalAnimatedOnce) {
      totalAnimatedOnce = true;
      displayedTotalMicro = target;
      return;
    }
    if (from === target) return;
    if (totalFlashTimer !== undefined) clearTimeout(totalFlashTimer);
    totalFlash = target > from ? "up" : "down";
    totalFlashTimer = setTimeout(() => {
      totalFlash = null;
    }, 750);
    if (prefersReducedMotion() || getMotionMode() === "uit") {
      displayedTotalMicro = target;
      return;
    }
    const started = performance.now();
    const duration = 480;
    const step = (now: number) => {
      const p = Math.min(1, (now - started) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      displayedTotalMicro = Math.round(from + (target - from) * eased);
      if (p < 1) totalRaf = requestAnimationFrame(step);
    };
    totalRaf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(totalRaf);
  });

  onDestroy(() => {
    cancelAnimationFrame(totalRaf);
    if (totalFlashTimer !== undefined) clearTimeout(totalFlashTimer);
  });

  const cardClass =
    "glass p-5 rounded-m3-xl border border-white/5 bg-surface-900/40 space-y-4";
  const fieldClass =
    "w-full bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-gray-100 focus:outline-none focus:border-primary-500/50";
  const labelClass = "block text-label-medium text-gray-400 mb-1";
  const tinyChipClass =
    "inline-flex items-center gap-1 rounded-m3-sm px-2 py-0.5 text-label-small tabular-nums";
</script>

<div class="flex flex-col bg-surface-950 h-full min-h-0">
  <header
    class="sticky top-0 z-20 border-b border-surface-800/50 bg-surface-950/95 backdrop-blur"
  >
    <div class="max-w-3xl mx-auto w-full px-4 py-3">
      <div class="flex flex-wrap items-center gap-2">
        <h1 class="text-title-large text-gray-100">Spellen</h1>
        <span
          class="inline-flex items-center rounded-m3-sm bg-primary-500/15 px-2 py-0.5 text-label-medium text-primary-400 tabular-nums"
        >
          {$quests.xp} XP
        </span>
        {#if $userSettings.gamesEnabled}
          <span class="text-label-medium text-gray-500">Blackjack · Beurs</span>
        {/if}
      </div>
    </div>
  </header>

  {#if !$userSettings.gamesEnabled}
    <main class="flex-1 min-h-0 overflow-y-auto pb-24">
      <div class="max-w-3xl mx-auto w-full p-4 space-y-4">
        <section class={cardClass} aria-label="Spelletjes staan uit">
          <h2 class="text-title-medium text-gray-100">Spelletjes staan uit</h2>
          <p class="text-body-small text-gray-400">
            Zet ze aan bij Instellingen → Algemeen → Spelletjes.
          </p>
          <Button size="sm" onclick={() => currentPage.set("settings")}>
            Naar Instellingen
          </Button>
        </section>
      </div>
    </main>
  {:else}
    <main class="flex-1 min-h-0 overflow-y-auto pb-24">
      <div class="max-w-3xl mx-auto w-full p-4 space-y-4">
        <BlackjackCard />

        <!-- Beurs -->
        <section class={cardClass} aria-label="Beurs">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="text-title-medium text-gray-100">Beurs</h2>
            <span class={tinyChipClass + " bg-amber-500/15 text-amber-200"}>
              Speelgeld
            </span>
          </div>

          <!-- Portfolio summary -->
          <div class="space-y-3" in:springIn={{ y: 12 }}>
            <div
              class="relative elevation-2 overflow-hidden rounded-m3-xl bg-primary-container text-on-primary-container p-4"
            >
              <div
                aria-hidden="true"
                class="beurs-drift pointer-events-none absolute -right-12 -top-20 h-48 w-48 rounded-full bg-white/15 blur-3xl"
              ></div>
              <div
                aria-hidden="true"
                class="beurs-drift2 pointer-events-none absolute -bottom-24 -left-10 h-44 w-44 rounded-full bg-emerald-300/10 blur-3xl"
              ></div>
              <div
                class="relative flex flex-wrap items-start justify-between gap-3"
              >
                <div class="min-w-0">
                  <p class="text-label-medium opacity-80">
                    Totale waarde in XP
                  </p>
                  <p
                    class="text-headline-medium-em tabular-nums {totalFlash ===
                    'up'
                      ? 'beurs-total-up'
                      : totalFlash === 'down'
                        ? 'beurs-total-down'
                        : ''}"
                  >
                    {formatXp(displayedTotalMicro)}
                  </p>
                </div>
                <span
                  class="{tinyChipClass} {totalPnlMicro >= 0
                    ? 'bg-emerald-500/20 text-emerald-200'
                    : 'bg-red-500/20 text-red-200'}"
                >
                  {#if totalPnlMicro !== 0}
                    <Icon
                      name={totalPnlMicro > 0 ? "trend-up" : "trend-down"}
                      size={13}
                    />
                  {/if}
                  {pnlArrow(totalPnlMicro)}
                  {totalPnlMicro >= 0 ? "+" : ""}{formatXp(totalPnlMicro)} ({signedPercent(
                    totalPnlBps,
                  )})
                </span>
                <div class="relative h-24 w-24 shrink-0" aria-hidden="true">
                  <svg viewBox="0 0 120 120" class="h-24 w-24 -rotate-90">
                    <circle
                      cx="60"
                      cy="60"
                      r="44"
                      fill="none"
                      stroke="rgba(255,255,255,0.12)"
                      stroke-width="13"
                    />
                    {#each allocation as seg (seg.label)}
                      <circle
                        class="beurs-seg"
                        cx="60"
                        cy="60"
                        r="44"
                        fill="none"
                        stroke={seg.color}
                        stroke-width="13"
                        stroke-dasharray={seg.dash}
                        stroke-dashoffset={seg.offset}
                      />
                    {/each}
                  </svg>
                  <div
                    class="absolute inset-0 flex flex-col items-center justify-center text-center"
                  >
                    <span class="text-title-medium tabular-nums">
                      {investedPct}%
                    </span>
                    <span class="text-label-small opacity-75">belegd</span>
                  </div>
                </div>
              </div>
              <div
                class="relative mt-3 h-2 overflow-hidden rounded-m3-full bg-black/25"
                role="img"
                aria-label="Verdeling: {investedPct}% belegd, {cashPct}% in kas"
              >
                <div
                  class="h-full bg-[var(--m3-primary)] transition-[width] duration-300"
                  style="width:{investedPct}%"
                ></div>
              </div>
              <div class="relative mt-2.5 flex flex-wrap gap-1.5">
                {#each allocation as seg (seg.label)}
                  <span
                    class="inline-flex items-center gap-1 rounded-m3-full bg-black/20 px-2 py-0.5 text-label-small tabular-nums"
                  >
                    <span
                      class="h-2 w-2 rounded-full"
                      style="background:{seg.color}"
                    ></span>
                    {seg.label} · {seg.pct}%
                  </span>
                {/each}
              </div>
              {#if totalDayPnlMicro !== null}
                <p
                  class="relative mt-2 text-body-small tabular-nums opacity-90"
                >
                  Vandaag: {pnlArrow(totalDayPnlMicro)}
                  {totalDayPnlMicro >= 0 ? "+" : ""}{formatXp(totalDayPnlMicro)}
                </p>
              {/if}
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div
                class="rounded-m3-lg border border-white/5 bg-surface-800/60 p-3"
              >
                <p class="text-label-medium text-gray-400">XP in kas</p>
                <p class="text-title-medium text-gray-100 tabular-nums">
                  {formatXp(xpBalanceMicro)}
                </p>
                <p class="text-body-small text-gray-500 tabular-nums">
                  {cashPct}%
                </p>
              </div>
              <div
                class="rounded-m3-lg border border-white/5 bg-surface-800/60 p-3"
              >
                <p class="text-label-medium text-gray-400">Belegd</p>
                <p class="text-title-medium text-gray-100 tabular-nums">
                  {formatXp(investedMicro)}
                </p>
                <p class="text-body-small text-gray-500">
                  {investedPct}%
                  {#if positions.length > 0}
                    · {positions.length}
                    {positions.length === 1 ? "positie" : "posities"}
                  {/if}
                </p>
              </div>
            </div>
          </div>

          <!-- Refresh -->
          <div class="flex flex-wrap items-center gap-2">
            <Button
              variant="tonal"
              size="sm"
              onclick={() => void refreshLiveQuotes()}
              disabled={quotesRefreshing}
            >
              {#if quotesRefreshing}
                <span class="beurs-spin inline-flex" aria-hidden="true">
                  <Icon name="loader" size={14} />
                </span>
              {/if}
              {quotesRefreshing ? "Bezig…" : "Ververs koersen"}
            </Button>
            {#if quotesUpdatedLabel}
              <span class={tinyChipClass + " bg-white/5 text-gray-400"}>
                bijgewerkt {quotesUpdatedLabel}
              </span>
            {/if}
          </div>
          {#if quotesNotice}
            <p
              in:springIn={{ y: 6 }}
              class="rounded-m3-sm px-3 py-2 bg-amber-500/10 border border-amber-400/20 text-body-small text-amber-200"
              role="status"
            >
              {quotesNotice}
            </p>
          {/if}

          <!-- Selected stock + trade -->
          <div
            bind:this={tradePanelEl}
            class="rounded-m3-lg border border-white/5 bg-surface-800/60 p-4 space-y-3"
            aria-label="Geselecteerd aandeel"
          >
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="text-title-small text-gray-100">
                {stockTicker}
                <span class="text-body-small text-gray-500 font-normal">
                  {stockName(stockTicker)}
                </span>
              </h3>
              {#if selectedLatest}
                <span class={tinyChipClass + " bg-white/5 text-gray-300"}>
                  {formatXp(selectedLatest.closeMicro)} · {formatDateKey(
                    selectedLatest.date,
                  )}
                </span>
                {#if selectedStale}
                  <span
                    class={tinyChipClass + " bg-amber-500/15 text-amber-200"}
                  >
                    <span class="h-1.5 w-1.5 rounded-full bg-current"></span>
                    verouderd
                  </span>
                {:else}
                  <span
                    class={tinyChipClass +
                      " bg-emerald-500/15 text-emerald-200"}
                  >
                    <span class="h-1.5 w-1.5 rounded-full bg-current"></span>
                    live
                  </span>
                {/if}
                {#if selectedDayBps !== null}
                  <span
                    class="{tinyChipClass} {selectedDayBps >= 0
                      ? 'bg-emerald-500/15 text-emerald-200'
                      : 'bg-red-500/15 text-red-200'}"
                  >
                    {pnlArrow(selectedDayBps)}
                    {signedPercent(selectedDayBps)}
                  </span>
                {/if}
              {:else}
                <span class={tinyChipClass + " bg-white/5 text-gray-400"}>
                  geen koers
                </span>
              {/if}
            </div>

            {#if selectedLockedUntil}
              <p
                class="flex items-center gap-2 rounded-m3-sm border border-amber-400/20 bg-amber-500/10 px-3 py-2 text-body-small text-amber-200"
              >
                <Icon name="clock" size={14} />
                Kan nog niet verkocht worden tot {formatDateKey(
                  selectedLockedUntil,
                )}
              </p>
            {/if}

            {#if sparkline}
              <div
                class="{sparkline.up
                  ? 'text-emerald-300'
                  : 'text-red-300'} relative"
                in:springIn={{ y: 8 }}
              >
                <div
                  class="relative touch-pan-y"
                  onpointerdown={onChartPointer}
                  onpointermove={(e) => {
                    if (e.buttons > 0 || e.pointerType === "touch")
                      onChartPointer(e);
                  }}
                  onpointerup={() => (scrubIdx = null)}
                  onpointerleave={() => (scrubIdx = null)}
                  role="img"
                  aria-label="Koersverloop van {stockTicker}, {formatDateKey(
                    sparkline.from,
                  )} tot {formatDateKey(
                    sparkline.to,
                  )}. Sleep om een dag te bekijken."
                >
                  <svg
                    viewBox="0 0 100 36"
                    preserveAspectRatio="none"
                    class="h-28 w-full"
                    aria-hidden="true"
                  >
                    <defs>
                      <linearGradient
                        id="beurs-area-grad"
                        x1="0"
                        y1="0"
                        x2="0"
                        y2="1"
                      >
                        <stop
                          offset="0%"
                          stop-color="currentColor"
                          stop-opacity="0.35"
                        />
                        <stop
                          offset="100%"
                          stop-color="currentColor"
                          stop-opacity="0.02"
                        />
                      </linearGradient>
                    </defs>
                    <polygon
                      points={sparkline.area}
                      fill="url(#beurs-area-grad)"
                    />
                    <polyline
                      points={sparkline.points}
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linejoin="round"
                      stroke-linecap="round"
                      vector-effect="non-scaling-stroke"
                    />
                    {#if scrubPoint}
                      <line
                        x1={scrubPoint.x}
                        y1="2"
                        x2={scrubPoint.x}
                        y2="34"
                        stroke="currentColor"
                        stroke-width="1"
                        stroke-dasharray="2 2"
                        vector-effect="non-scaling-stroke"
                      />
                      <circle
                        cx={scrubPoint.x}
                        cy={scrubPoint.y}
                        r="2.2"
                        fill="currentColor"
                        stroke="#131022"
                        stroke-width="1"
                        vector-effect="non-scaling-stroke"
                      />
                    {/if}
                  </svg>
                  {#if scrubPoint}
                    <span
                      class="pointer-events-none absolute right-1 top-1 rounded-m3-full bg-surface-800/95 px-2.5 py-1 text-label-medium tabular-nums text-gray-100 shadow-lg"
                    >
                      {formatDateKey(scrubPoint.date)} · {formatXp(
                        scrubPoint.closeMicro,
                      )}
                    </span>
                  {/if}
                </div>
                <p
                  class="mt-1 flex justify-between text-body-small text-gray-500 tabular-nums"
                >
                  <span>{formatDateKey(sparkline.from)}</span>
                  <span>{formatDateKey(sparkline.to)}</span>
                </p>
              </div>
            {:else}
              <p class="text-body-small text-gray-500">
                Nog geen koersreeks voor {stockTicker} — ververs de koersen om er
                een op te halen.
              </p>
            {/if}

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label class={labelClass} for="spellen-aandeel">Aandeel</label>
                <select
                  id="spellen-aandeel"
                  bind:value={stockTicker}
                  onchange={() => {
                    sellFraction = null;
                    stockError = null;
                    stockMessage = null;
                  }}
                  class={fieldClass}
                >
                  {#each STOCK_WHITELIST as meta (meta.ticker)}
                    <option value={meta.ticker}>
                      {meta.ticker} — {meta.name}
                    </option>
                  {/each}
                </select>
              </div>
              <div>
                <label class={labelClass} for="spellen-bedrag">
                  {tradeKind === "buy"
                    ? "Bedrag (XP)"
                    : "Bedrag (XP) of kies een deel"}
                </label>
                <input
                  id="spellen-bedrag"
                  type="text"
                  inputmode="decimal"
                  bind:value={stockAmount}
                  oninput={() => (sellFraction = null)}
                  placeholder={tradeKind === "buy"
                    ? "bijv. 100"
                    : "kies 25%, 50% of Alles"}
                  class={fieldClass}
                />
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <Chip
                variant="filter"
                selected={tradeKind === "buy"}
                onclick={() => {
                  tradeKind = "buy";
                  sellFraction = null;
                  stockError = null;
                  stockMessage = null;
                }}
              >
                Kopen
              </Chip>
              <Chip
                variant="filter"
                selected={tradeKind === "sell"}
                onclick={() => {
                  tradeKind = "sell";
                  sellFraction = null;
                  stockError = null;
                  stockMessage = null;
                }}
              >
                Verkopen
              </Chip>
            </div>

            {#if quickAmountChips.length > 0}
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-label-medium text-gray-400">
                  {tradeKind === "buy" ? "Bedrag:" : "Deel:"}
                </span>
                {#each quickAmountChips as chip (chip.label)}
                  <Chip
                    variant="filter"
                    selected={tradeKind === "buy"
                      ? stockAmount === chip.value
                      : sellFraction === chip.fraction}
                    onclick={() => {
                      if (tradeKind === "buy") {
                        stockAmount = chip.value;
                      } else {
                        sellFraction = chip.fraction ?? null;
                        stockAmount = chip.value;
                      }
                    }}
                  >
                    {chip.label}
                  </Chip>
                {/each}
              </div>
            {/if}

            <div class="flex flex-wrap items-center gap-2">
              <p
                class="min-w-0 flex-1 truncate text-label-small sm:text-body-small text-gray-500"
              >
                Kopen vanaf 50 XP · verkopen pas bij een latere slotkoers
              </p>
              <details class="beurs-info relative shrink-0">
                <summary
                  class="list-none cursor-pointer rounded-full p-1.5 text-gray-400 transition-colors hover:text-gray-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400"
                  aria-label="Meer uitleg over de beurs"
                >
                  <Icon name="info" size={16} />
                </summary>
                <div
                  role="note"
                  class="absolute right-0 z-20 mt-2 w-72 max-w-[calc(100vw-3rem)] rounded-m3-md border border-white/10 bg-surface-900 p-3 text-body-small text-gray-300 shadow-xl"
                >
                  {BEURS_DISCLAIMER} Alles verkoopt je hele positie in één keer, zonder
                  restje.
                </div>
              </details>
            </div>

            <div class="flex flex-wrap gap-2">
              <Button size="sm" onclick={() => tradeStock(tradeKind)}>
                {tradeKind === "buy" ? "Koop" : "Verkoop"}
              </Button>
              {#if tradeKind === "sell" && selectedPosition}
                <span
                  class="self-center text-body-small text-gray-500 tabular-nums"
                >
                  {formatShares(selectedPosition.qtyMicro)} aandelen in bezit
                </span>
              {/if}
            </div>

            {#if stockError}
              <p
                in:springIn={{ y: 6 }}
                class="rounded-m3-sm px-3 py-2 bg-red-500/10 border border-red-400/20 text-body-small text-red-300"
                role="alert"
              >
                {stockError}
              </p>
            {/if}
            {#if stockMessage}
              <p
                in:springIn={{ y: 6 }}
                class="rounded-m3-sm px-3 py-2 bg-emerald-500/10 border border-emerald-400/20 text-body-small text-emerald-200"
                aria-live="polite"
              >
                {stockMessage}
              </p>
            {/if}
          </div>

          <!-- Positions -->
          <div>
            <div class="flex items-center gap-2 mb-1">
              <h3 class="text-title-small text-gray-100">Je aandelen</h3>
              {#if positions.length > 0}
                <span class={tinyChipClass + " bg-white/5 text-gray-400"}>
                  {positions.length}
                </span>
              {/if}
            </div>
            {#if positions.length === 0}
              <p class="text-body-small text-gray-500">
                Nog geen aandelen — ververs de koersen en koop er een hierboven.
              </p>
            {:else}
              <ul class="space-y-2">
                {#each positions as pos, index (pos.ticker)}
                  {@const latest = latestQuoteInfo(pos.ticker)}
                  {@const stale = latest ? latestQuoteStale(pos.ticker) : false}
                  {@const dayBps = dayChangeBps(pos.ticker)}
                  {@const lockedUntil = positionLockedUntil(pos.ticker)}
                  <li in:springIn={{ y: 12, delay: index * 60 }}>
                    <button
                      type="button"
                      onclick={() => selectStock(pos.ticker)}
                      aria-pressed={stockTicker === pos.ticker}
                      aria-label="{pos.ticker} selecteren om te bekijken of te verhandelen"
                      class="motion-press w-full rounded-m3-lg border p-3.5 text-left space-y-2 {stockTicker ===
                      pos.ticker
                        ? 'border-primary-500/40 bg-surface-700/70'
                        : 'border-white/5 bg-surface-800/60 hover:bg-surface-800'}"
                    >
                      <div class="flex items-start justify-between gap-3">
                        <div class="min-w-0">
                          <p class="text-title-small text-gray-100">
                            {pos.ticker}
                            <span
                              class="text-body-small text-gray-500 font-normal"
                            >
                              {stockName(pos.ticker)}
                            </span>
                          </p>
                          <div class="mt-1 flex flex-wrap items-center gap-1.5">
                            {#if !latest}
                              <span
                                class={tinyChipClass +
                                  " bg-white/5 text-gray-400"}
                              >
                                geen koers
                              </span>
                            {:else if stale}
                              <span
                                class={tinyChipClass +
                                  " bg-amber-500/15 text-amber-200"}
                              >
                                <span
                                  class="h-1.5 w-1.5 rounded-full bg-current"
                                ></span>
                                verouderd
                              </span>
                            {:else}
                              <span
                                class={tinyChipClass +
                                  " bg-emerald-500/15 text-emerald-200"}
                              >
                                <span
                                  class="h-1.5 w-1.5 rounded-full bg-current"
                                ></span>
                                live
                              </span>
                            {/if}
                            {#if dayBps !== null}
                              <span
                                class="{tinyChipClass} {dayBps >= 0
                                  ? 'bg-emerald-500/15 text-emerald-200'
                                  : 'bg-red-500/15 text-red-200'}"
                              >
                                {pnlArrow(dayBps)}
                                {signedPercent(dayBps)}
                              </span>
                            {/if}
                          </div>
                        </div>
                        <div
                          class="flex flex-wrap justify-end gap-1.5 shrink-0"
                        >
                          <span
                            class={tinyChipClass +
                              " bg-surface-900/70 text-gray-100 text-label-large"}
                          >
                            {formatXp(pos.valueMicro)}
                          </span>
                          <span
                            class="{tinyChipClass} {pos.pnlMicro >= 0
                              ? 'bg-emerald-500/15 text-emerald-200'
                              : 'bg-red-500/15 text-red-200'}"
                          >
                            {pnlArrow(pos.pnlMicro)}
                            {pos.pnlMicro >= 0 ? "+" : ""}{formatXp(
                              pos.pnlMicro,
                            )}
                            ({signedPercent(pos.pnlBps)})
                          </span>
                        </div>
                      </div>
                      <p class="text-body-small text-gray-400 tabular-nums">
                        {formatShares(pos.qtyMicro)} aandelen · kosten {formatXp(
                          pos.costBasisMicro,
                        )}
                      </p>
                      <div class="flex items-end justify-between gap-2">
                        {#if latest}
                          <p class="text-body-small text-gray-500 tabular-nums">
                            Laatste koers: {formatXp(latest.closeMicro)} ({formatDateKey(
                              latest.date,
                            )})
                          </p>
                        {:else}
                          <p class="text-body-small text-gray-500">
                            Nog geen koers — gewaardeerd op aankoopprijs.
                          </p>
                        {/if}
                        {#if miniSparks[pos.ticker]}
                          <svg
                            viewBox="0 0 100 28"
                            preserveAspectRatio="none"
                            class="h-6 w-20 shrink-0 {miniSparks[pos.ticker].up
                              ? 'text-emerald-400/80'
                              : 'text-red-400/80'}"
                            aria-hidden="true"
                          >
                            <polyline
                              points={miniSparks[pos.ticker].points}
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2"
                              stroke-linejoin="round"
                              stroke-linecap="round"
                              vector-effect="non-scaling-stroke"
                            />
                          </svg>
                        {/if}
                      </div>
                      {#if lockedUntil}
                        <p
                          class="flex items-center gap-1.5 text-label-small text-amber-200/90"
                        >
                          <Icon name="clock" size={13} />
                          Kan nog niet verkocht worden tot {formatDateKey(
                            lockedUntil,
                          )}
                        </p>
                      {/if}
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        </section>
      </div>
    </main>
  {/if}
</div>

<style>
  /* Refresh spinner + total-value flash/count pop. Durations here are fixed
     on purpose; the reduced-motion block below (and the app-wide motion
     tokens for springIn) still the them for motion-uit / reduced motion. */
  .beurs-info summary::-webkit-details-marker {
    display: none;
  }
  .beurs-spin {
    animation: beurs-spin 0.9s linear infinite;
  }
  .beurs-total-up {
    color: rgb(110 231 183);
    animation: beurs-pop 0.45s ease-out both;
  }
  .beurs-total-down {
    color: rgb(252 165 165);
    animation: beurs-pop 0.45s ease-out both;
  }
  @keyframes beurs-spin {
    to {
      transform: rotate(360deg);
    }
  }
  @keyframes beurs-pop {
    0% {
      transform: scale(1);
    }
    35% {
      transform: scale(1.045);
    }
    100% {
      transform: scale(1);
    }
  }
  /* Donut segment transitions + hero glow drift (eye-candy, still under
     reduced motion below). */
  .beurs-seg {
    transition:
      stroke-dasharray 0.6s ease,
      stroke-dashoffset 0.6s ease;
  }
  .beurs-drift {
    animation: beurs-drift 9s ease-in-out infinite alternate;
  }
  .beurs-drift2 {
    animation: beurs-drift 12s ease-in-out infinite alternate-reverse;
  }
  @keyframes beurs-drift {
    from {
      transform: translate(0, 0) scale(1);
    }
    to {
      transform: translate(-20px, 12px) scale(1.1);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .beurs-spin,
    .beurs-total-up,
    .beurs-total-down,
    .beurs-drift,
    .beurs-drift2 {
      animation: none;
    }
    .beurs-seg {
      transition: none;
    }
  }
</style>
