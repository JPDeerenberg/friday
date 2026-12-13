<script lang="ts">
  /**
   * Spellen: Dutch hub for Blackjack and the paper stock market ("Beurs").
   * Pure game/trading logic lives in `#lib/games/*`, `#lib/stocks.ts`; this
   * page owns only UI state and the localStorage persistence for the
   * portfolio. Blackjack handles its own XP through the quests wallet
   * (see BlackjackCard); the Beurs only ever moves play money.
   */
  import { onDestroy, onMount, untrack } from "svelte";
  import Button from "#lib/components/Button.svelte";
  import Chip from "#lib/components/Chip.svelte";
  import Icon from "#lib/components/Icon.svelte";
  import BlackjackCard from "#lib/components/BlackjackCard.svelte";
  import { currentPage, userSettings } from "#lib/stores.ts";
  import { quests } from "#lib/quests-store.ts";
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
    buyStock,
    emptyPortfolio,
    isStaleQuote,
    isValidQuoteDate,
    latestCloseOnOrBefore,
    positionSummaries,
    qtyMicroForAmount,
    sellStock,
    type ClosePoint,
    type PortfolioState,
    type StockLot,
    type StockQuote,
    type StockRejectReason,
  } from "#lib/stocks.ts";
  import { fetchQuotes } from "#lib/stocks-quotes.ts";

  const STOCKS_KEY = "friday_stocks_v1";
  const BEURS_DISCLAIMER =
    "Speelgeld, geen beleggingsadvies. Koersen: slotkoers vorige beursdag, of voer zelf in.";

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
    portfolio: PortfolioState;
    quotes: Record<string, StoredQuote[]>;
  }

  function sanitizePortfolio(value: unknown): PortfolioState {
    const fallback = () => emptyPortfolio(DEFAULT_STARTING_CASH_MICRO);
    if (!value || typeof value !== "object") return fallback();
    const parsed = value as Partial<PortfolioState>;
    const cash = parsed.cashMicro;
    if (typeof cash !== "number" || !Number.isSafeInteger(cash) || cash < 0)
      return fallback();
    const lots: StockLot[] = [];
    if (Array.isArray(parsed.lots)) {
      for (const lot of parsed.lots) {
        if (!lot || typeof lot.ticker !== "string") continue;
        const date = lot.date;
        if (!isValidQuoteDate(date)) continue;
        if (!Number.isSafeInteger(lot.qtyMicro) || lot.qtyMicro <= 0) continue;
        if (!Number.isSafeInteger(lot.priceMicro) || lot.priceMicro <= 0)
          continue;
        if (!Number.isSafeInteger(lot.costMicro) || lot.costMicro < 0) continue;
        lots.push({
          ticker: lot.ticker,
          qtyMicro: lot.qtyMicro,
          priceMicro: lot.priceMicro,
          costMicro: lot.costMicro,
          date,
        });
      }
    }
    return { cashMicro: cash, lots };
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
      portfolio: emptyPortfolio(DEFAULT_STARTING_CASH_MICRO),
      quotes: {},
    };
  }

  function loadStocks(): StoredStocks {
    try {
      const raw = readLocal(STOCKS_KEY);
      if (!raw) return defaultStocks();
      const parsed = JSON.parse(raw) as {
        portfolio?: unknown;
        quotes?: unknown;
      };
      return {
        portfolio: sanitizePortfolio(parsed.portfolio),
        quotes: sanitizeQuotes(parsed.quotes),
      };
    } catch {
      return defaultStocks();
    }
  }

  let stocks = $state<StoredStocks>(loadStocks());

  function updateStocks(next: StoredStocks): void {
    stocks = next;
    writeLocal(STOCKS_KEY, JSON.stringify(next));
  }

  function formatEuro(micro: number): string {
    return new Intl.NumberFormat("nl-NL", {
      style: "currency",
      currency: "EUR",
    }).format(micro / MICRO_PER_EURO);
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

  const stockReasonText: Record<StockRejectReason, string> = {
    "not-whitelisted": "Dit aandeel staat niet op de toegestane lijst.",
    "invalid-price": "Vul een geldige koers in (meer dan € 0).",
    "invalid-date": "Vul een geldige datum in.",
    "stale-quote": "Deze koers is te oud. Voer een nieuwe koers in.",
    "invalid-amount": "Vul een geldig bedrag in.",
    "below-min-position": "Kopen kan vanaf € 50 per keer.",
    "insufficient-cash": "Niet genoeg speelgeld in kas.",
    "too-many-positions":
      "Je hebt al 5 verschillende aandelen. Verkoop er eerst een.",
    "exceeds-position-limit":
      "Dit aandeel zou meer dan de helft van je portefeuille worden.",
    "no-position": "Je hebt geen aandelen van dit ticker in bezit.",
    "exceeds-holding": "Je hebt niet zoveel van dit aandeel in bezit.",
    "hold-until-next-close":
      "Verkopen kan pas bij een koers van een latere dag dan je aankoop.",
  };

  let stockTicker = $state(STOCK_WHITELIST[0].ticker);
  let stockDate = $state(localTodayKey());
  let stockPrice = $state("");
  let stockAmount = $state("");
  let stockMessage = $state<string | null>(null);
  let stockError = $state<string | null>(null);
  let tradePanelEl = $state<HTMLDivElement | null>(null);

  function formQuote(): (StockQuote & { fetchedAtMs: number }) | null {
    const priceMicro = parseEuroToMicro(stockPrice);
    if (!priceMicro) {
      stockError = "Vul een geldige koers in, bijvoorbeeld 182,40.";
      return null;
    }
    if (!isValidQuoteDate(stockDate)) {
      stockError = "Vul een geldige datum in.";
      return null;
    }
    return {
      ticker: stockTicker,
      priceMicro,
      date: stockDate,
      fetchedAtMs: Date.now(),
    };
  }

  function saveQuote(): void {
    stockMessage = null;
    stockError = null;
    const quote = formQuote();
    if (!quote) return;
    updateStocks({
      portfolio: stocks.portfolio,
      quotes: withQuote(stocks.quotes, quote),
    });
    stockMessage = `Koers van ${quote.ticker} (${formatDateKey(quote.date)}) opgeslagen: ${formatEuro(quote.priceMicro)} per aandeel.`;
  }

  function tradeStock(kind: "buy" | "sell"): void {
    stockMessage = null;
    stockError = null;
    const quote = formQuote();
    if (!quote) return;
    const amountMicro = parseEuroToMicro(stockAmount);
    if (!amountMicro) {
      stockError = "Vul een bedrag in euro's in, bijvoorbeeld 100.";
      return;
    }
    const qtyMicro = qtyMicroForAmount(amountMicro, quote.priceMicro);
    const opts = { nowMs: Date.now() };
    if (kind === "buy") {
      const result = buyStock(stocks.portfolio, quote, qtyMicro, opts);
      if (!result.ok) {
        stockError = stockReasonText[result.reason];
        return;
      }
      updateStocks({
        portfolio: result.state,
        quotes: withQuote(stocks.quotes, quote),
      });
      stockMessage = `Gekocht voor ${formatEuro(result.costMicro)}: ${formatShares(result.qtyMicro)} aandelen ${result.ticker}.`;
    } else {
      const result = sellStock(stocks.portfolio, quote, qtyMicro, opts);
      if (!result.ok) {
        stockError = stockReasonText[result.reason];
        return;
      }
      updateStocks({
        portfolio: result.state,
        quotes: withQuote(stocks.quotes, quote),
      });
      const pnl =
        result.pnlMicro > 0
          ? `winst ${formatEuro(result.pnlMicro)}`
          : result.pnlMicro < 0
            ? `verlies ${formatEuro(result.pnlMicro)}`
            : "geen winst of verlies";
      stockMessage = `Verkocht voor ${formatEuro(result.proceedsMicro)}: ${formatShares(result.qtyMicro)} aandelen ${result.ticker} (${pnl}).`;
    }
  }

  // ------------------------------------------------------- live EOD quotes
  // Play-money wallet only: refreshing quotes never touches XP or cash.

  let quotesRefreshing = $state(false);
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
    for (const lot of stocks.portfolio.lots) tickers.add(lot.ticker);
    for (const ticker of Object.keys(stocks.quotes)) tickers.add(ticker);
    tickers.add(stockTicker);
    return [...tickers];
  }

  async function refreshLiveQuotes(): Promise<void> {
    if (quotesRefreshing) return;
    quotesRefreshing = true;
    quotesNotice = null;
    try {
      const live = await fetchQuotes(liveQuoteTickers());
      if (live.length === 0) {
        quotesNotice =
          "Koersen ophalen is niet gelukt. Je kunt hieronder een koers handmatig invoeren.";
        return;
      }
      let nextQuotes = stocks.quotes;
      for (const quote of live) nextQuotes = withQuote(nextQuotes, quote);
      updateStocks({ portfolio: stocks.portfolio, quotes: nextQuotes });
      quotesUpdatedAtMs = Date.now();
      const selected = live.find((quote) => quote.ticker === stockTicker);
      if (selected) {
        stockDate = selected.date;
        stockPrice = (selected.priceMicro / MICRO_PER_EURO)
          .toFixed(2)
          .replace(".", ",");
      }
      stockMessage = `Koersen bijgewerkt (${live.length} ${live.length === 1 ? "aandeel" : "aandelen"}).`;
    } finally {
      quotesRefreshing = false;
    }
  }

  onMount(() => {
    if ($userSettings.gamesEnabled) void refreshLiveQuotes();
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

  const positions = $derived(positionSummaries(stocks.portfolio, latestPrices));
  const totalValueMicro = $derived(
    stocks.portfolio.cashMicro +
      positions.reduce((sum, pos) => sum + pos.valueMicro, 0),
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
      ? Math.round((stocks.portfolio.cashMicro / totalValueMicro) * 100)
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

  const sparkline = $derived.by(() => {
    const series = quoteSeries(stockTicker).slice(-30);
    if (series.length < 2) return null;
    const width = 100;
    const height = 32;
    const pad = 3;
    const values = series.map((point) => point.closeMicro);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const range = max - min;
    const stepX = (width - pad * 2) / (series.length - 1);
    const points = series
      .map((point, index) => {
        const x = pad + index * stepX;
        const y =
          range === 0
            ? height / 2
            : pad + (1 - (point.closeMicro - min) / range) * (height - pad * 2);
        return `${x.toFixed(2)},${y.toFixed(2)}`;
      })
      .join(" ");
    return {
      points,
      area: `${pad},${height - pad} ${points} ${width - pad},${height - pad}`,
      up: values[values.length - 1] >= values[0],
      from: series[0].date,
      to: series[series.length - 1].date,
    };
  });

  /** "Alles" = the whole selected position's value, or all cash when none is held. */
  const allesMicro = $derived(
    selectedPosition ? selectedPosition.valueMicro : stocks.portfolio.cashMicro,
  );
  const quickAmountChips = $derived([
    { label: "€ 10", value: "10" },
    { label: "€ 50", value: "50" },
    { label: "€ 100", value: "100" },
    { label: "Alles", value: amountInputValue(allesMicro) },
  ]);

  function selectStock(ticker: string): void {
    stockTicker = ticker;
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

<div class="flex flex-col bg-surface-950 min-h-full">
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
            <p
              class="w-full text-body-small text-amber-200/80 sm:w-auto sm:flex-1"
            >
              {BEURS_DISCLAIMER}
            </p>
          </div>

          <!-- Portfolio summary -->
          <div class="space-y-3" in:springIn={{ y: 12 }}>
            <div
              class="elevation-2 rounded-m3-xl bg-primary-container text-on-primary-container p-4"
            >
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="min-w-0">
                  <p class="text-label-medium opacity-80">
                    Totale waarde · incl. kas
                  </p>
                  <p
                    class="text-headline-medium-em tabular-nums {totalFlash ===
                    'up'
                      ? 'beurs-total-up'
                      : totalFlash === 'down'
                        ? 'beurs-total-down'
                        : ''}"
                  >
                    {formatEuro(displayedTotalMicro)}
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
                  {totalPnlMicro >= 0 ? "+" : ""}{formatEuro(totalPnlMicro)} ({signedPercent(
                    totalPnlBps,
                  )})
                </span>
              </div>
              <div
                class="mt-3 h-2 overflow-hidden rounded-m3-full bg-black/25"
                role="img"
                aria-label="Verdeling: {investedPct}% belegd, {cashPct}% in kas"
              >
                <div
                  class="h-full bg-[var(--m3-primary)] transition-[width] duration-300"
                  style="width:{investedPct}%"
                ></div>
              </div>
              {#if totalDayPnlMicro !== null}
                <p class="mt-2 text-body-small tabular-nums opacity-90">
                  Vandaag: {pnlArrow(totalDayPnlMicro)}
                  {totalDayPnlMicro >= 0 ? "+" : ""}{formatEuro(
                    totalDayPnlMicro,
                  )}
                </p>
              {/if}
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div
                class="rounded-m3-lg border border-white/5 bg-surface-800/60 p-3"
              >
                <p class="text-label-medium text-gray-400">Kas</p>
                <p class="text-title-medium text-gray-100 tabular-nums">
                  {formatEuro(stocks.portfolio.cashMicro)}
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
                  {formatEuro(investedMicro)}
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
                  {formatEuro(selectedLatest.closeMicro)} · {formatDateKey(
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

            {#if sparkline}
              <div
                class={sparkline.up ? "text-emerald-300" : "text-red-300"}
                in:springIn={{ y: 8 }}
              >
                <svg
                  viewBox="0 0 100 32"
                  preserveAspectRatio="none"
                  class="h-16 w-full"
                  role="img"
                  aria-label="Koersverloop van {stockTicker}, {formatDateKey(
                    sparkline.from,
                  )} tot {formatDateKey(sparkline.to)}"
                >
                  <polygon
                    points={sparkline.area}
                    fill="currentColor"
                    opacity="0.12"
                  />
                  <polyline
                    points={sparkline.points}
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                    stroke-linejoin="round"
                    stroke-linecap="round"
                    vector-effect="non-scaling-stroke"
                  />
                </svg>
                <p class="text-body-small text-gray-500 tabular-nums">
                  {formatDateKey(sparkline.from)} – {formatDateKey(
                    sparkline.to,
                  )}
                </p>
              </div>
            {:else}
              <p class="text-body-small text-gray-500">
                Nog geen koersreeks voor {stockTicker} — ververs de koersen of voer
                er zelf een in.
              </p>
            {/if}

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label class={labelClass} for="spellen-aandeel">Aandeel</label>
                <select
                  id="spellen-aandeel"
                  bind:value={stockTicker}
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
                <label class={labelClass} for="spellen-datum">Datum</label>
                <input
                  id="spellen-datum"
                  type="date"
                  bind:value={stockDate}
                  class={fieldClass}
                />
              </div>
              <div>
                <label class={labelClass} for="spellen-koers">
                  Koers per aandeel (€)
                </label>
                <input
                  id="spellen-koers"
                  type="text"
                  inputmode="decimal"
                  bind:value={stockPrice}
                  placeholder="bijv. 182,40"
                  class={fieldClass}
                />
              </div>
              <div>
                <label class={labelClass} for="spellen-bedrag">
                  Bedrag (€)
                </label>
                <input
                  id="spellen-bedrag"
                  type="text"
                  inputmode="decimal"
                  bind:value={stockAmount}
                  placeholder="bijv. 100"
                  class={fieldClass}
                />
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <span class="text-label-medium text-gray-400">Bedrag:</span>
              {#each quickAmountChips as chip (chip.label)}
                <Chip
                  variant="filter"
                  selected={stockAmount === chip.value}
                  onclick={() => {
                    stockAmount = chip.value;
                  }}
                >
                  {chip.label}
                </Chip>
              {/each}
            </div>
            <p class="text-body-small text-gray-500">
              Alles = je hele positie in {stockTicker}, of je kas als je niets
              hebt. Kopen vanaf € 50; verkopen pas bij een koers van een latere
              dag.
            </p>

            <div class="flex flex-wrap gap-2">
              <Button variant="tonal" size="sm" onclick={saveQuote}>
                Koers opslaan
              </Button>
              <Button size="sm" onclick={() => tradeStock("buy")}>Koop</Button>
              <Button
                variant="outlined"
                size="sm"
                onclick={() => tradeStock("sell")}
              >
                Verkoop
              </Button>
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
                  <li in:springIn={{ y: 12, delay: index * 60 }}>
                    <button
                      type="button"
                      onclick={() => selectStock(pos.ticker)}
                      aria-pressed={stockTicker === pos.ticker}
                      aria-label="{pos.ticker} selecteren om te bekijken of te verhandelen"
                      class="motion-press w-full rounded-m3-lg border p-3 text-left {stockTicker ===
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
                          <p
                            class="mt-1 text-body-small text-gray-400 tabular-nums"
                          >
                            {formatShares(pos.qtyMicro)} aandelen · kosten {formatEuro(
                              pos.costBasisMicro,
                            )}
                          </p>
                          {#if latest}
                            <p
                              class="text-body-small text-gray-500 tabular-nums"
                            >
                              Laatste koers: {formatEuro(latest.closeMicro)} ({formatDateKey(
                                latest.date,
                              )})
                            </p>
                          {:else}
                            <p class="text-body-small text-gray-500">
                              Nog geen koers — gewaardeerd op aankoopprijs.
                            </p>
                          {/if}
                        </div>
                        <div class="text-right shrink-0 tabular-nums">
                          <p class="text-body-large text-gray-100">
                            {formatEuro(pos.valueMicro)}
                          </p>
                          <p
                            class="text-body-small {pos.pnlMicro >= 0
                              ? 'text-emerald-300'
                              : 'text-red-300'}"
                          >
                            {pnlArrow(pos.pnlMicro)}
                            {pos.pnlMicro >= 0 ? "+" : ""}{formatEuro(
                              pos.pnlMicro,
                            )}
                            ({signedPercent(pos.pnlBps)})
                          </p>
                        </div>
                      </div>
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
  @media (prefers-reduced-motion: reduce) {
    .beurs-spin,
    .beurs-total-up,
    .beurs-total-down {
      animation: none;
    }
  }
</style>
