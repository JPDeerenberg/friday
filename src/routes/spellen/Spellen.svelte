<script lang="ts">
  /**
   * Spellen: Dutch hub for Blackjack, Rekensprint, Memory and the paper
   * stock market ("Beurs"). Pure game/trading logic lives in
   * `#lib/games/*`, `#lib/stocks.ts`; this page owns only UI state and the
   * localStorage persistence for daily game XP and the portfolio.
   * XP only ever leaves through `awardXp(awardGameXp(...).awarded)`.
   */
  import { onDestroy, onMount } from "svelte";
  import Button from "#lib/components/Button.svelte";
  import BlackjackCard from "#lib/components/BlackjackCard.svelte";
  import { currentPage, userSettings } from "#lib/stores.ts";
  import { awardXp, quests } from "#lib/quests-store.ts";
  import {
    awardGameXp,
    GAME_DAILY_CAPS,
    type GameId,
  } from "#lib/games/shared.ts";
  import {
    answerRekenQuestion,
    createRekenState,
    finishReken,
    rekenRawXp,
    type RekenState,
  } from "#lib/games/reken.ts";
  import {
    createMemoryState,
    flipMemoryCard,
    isMemoryFinished,
    memoryRawXp,
    type MemoryState,
  } from "#lib/games/memory.ts";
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

  const GAMES_KEY = "friday_games_v1";
  const STOCKS_KEY = "friday_stocks_v1";
  const REKEN_DURATION_MS = 60_000;
  const BEURS_DISCLAIMER =
    "Geen echt geld, geen beleggingsadvies. Koersen komen dagelijks automatisch van Stooq (slotkoers van de vorige beursdag); handmatig invoeren kan ook als dat niet lukt.";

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
      // storage blocked/full: in-memory state still works
    }
  }

  function saneCount(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  // ---------------------------------------------------------- daily game XP

  interface GamesToday {
    date: string;
    reken: number;
    memory: number;
  }

  function loadGamesToday(): GamesToday {
    const today = localTodayKey();
    try {
      const raw = readLocal(GAMES_KEY);
      if (!raw) return { date: today, reken: 0, memory: 0 };
      const parsed = JSON.parse(raw) as Partial<GamesToday>;
      if (parsed.date !== today) return { date: today, reken: 0, memory: 0 };
      return {
        date: today,
        reken: saneCount(parsed.reken),
        memory: saneCount(parsed.memory),
      };
    } catch {
      return { date: today, reken: 0, memory: 0 };
    }
  }

  let gamesToday = $state<GamesToday>(loadGamesToday());

  const rekenEarnedToday = $derived(
    gamesToday.date === localTodayKey() ? gamesToday.reken : 0,
  );
  const memoryEarnedToday = $derived(
    gamesToday.date === localTodayKey() ? gamesToday.memory : 0,
  );

  /** Award XP for a finished game, honouring the daily caps in shared.ts. */
  function awardGame(game: GameId, rawXp: number): number {
    const today = localTodayKey();
    const base: GamesToday =
      gamesToday.date === today
        ? gamesToday
        : { date: today, reken: 0, memory: 0 };
    const alreadyToday = base[game];
    const award = awardGameXp(game, rawXp, alreadyToday);
    if (award.awarded <= 0) {
      if (gamesToday.date !== today) gamesToday = base;
      return 0;
    }
    awardXp(award.awarded, { kind: "game_payout", ref: game });
    gamesToday = { ...base, [game]: alreadyToday + award.awarded };
    writeLocal(GAMES_KEY, JSON.stringify(gamesToday));
    return award.awarded;
  }

  // ----------------------------------------------------------------- reken

  let reken = $state<RekenState | null>(null);
  let rekenAnswer = $state("");
  let rekenMessage = $state<string | null>(null);
  let rekenAwarded = $state(0);
  let rekenNowMs = $state(Date.now());
  let rekenInput = $state<HTMLInputElement | null>(null);
  let rekenTimer: ReturnType<typeof setInterval> | undefined;

  const rekenRemainingSeconds = $derived.by(() => {
    if (!reken || reken.finishedAtMs !== null) return 0;
    return Math.max(
      0,
      Math.ceil((REKEN_DURATION_MS - (rekenNowMs - reken.startedAtMs)) / 1000),
    );
  });
  const rekenElapsedSeconds = $derived(
    reken
      ? Math.max(
          0,
          Math.floor(
            ((reken.finishedAtMs ?? rekenNowMs) - reken.startedAtMs) / 1000,
          ),
        )
      : 0,
  );

  function stopRekenTimer(): void {
    if (rekenTimer !== undefined) {
      clearInterval(rekenTimer);
      rekenTimer = undefined;
    }
  }

  function startRekenTimer(): void {
    stopRekenTimer();
    rekenTimer = setInterval(() => {
      rekenNowMs = Date.now();
      if (
        reken &&
        reken.finishedAtMs === null &&
        rekenNowMs - reken.startedAtMs >= REKEN_DURATION_MS
      ) {
        finishRekenGame();
      }
    }, 200);
  }

  function startReken(): void {
    const now = Date.now();
    reken = createRekenState(now >>> 0, now);
    rekenAnswer = "";
    rekenMessage = null;
    rekenAwarded = 0;
    rekenNowMs = now;
    startRekenTimer();
    queueMicrotask(() => rekenInput?.focus());
  }

  function submitRekenAnswer(): void {
    if (!reken || reken.finishedAtMs !== null) return;
    const cleaned = rekenAnswer.trim().replace(/\s/g, "").replace(",", ".");
    const value = cleaned === "" ? NaN : Number(cleaned);
    if (!Number.isFinite(value)) {
      rekenMessage = "Vul een getal in als antwoord.";
      return;
    }
    const correctBefore = reken.correct;
    reken = answerRekenQuestion(reken, value, Date.now());
    rekenMessage =
      reken.correct > correctBefore
        ? `Goed! Je reeks is nu ${reken.streak}.`
        : "Fout. Op naar de volgende som!";
    rekenAnswer = "";
    queueMicrotask(() => rekenInput?.focus());
  }

  function finishRekenGame(): void {
    if (!reken || reken.finishedAtMs !== null) return;
    const finished = finishReken(reken, Date.now());
    reken = finished;
    stopRekenTimer();
    const raw = rekenRawXp(finished);
    const awarded = awardGame("reken", raw);
    rekenAwarded = awarded;
    rekenMessage =
      awarded > 0
        ? `Klaar! Je hebt ${finished.correct} van de ${finished.correct + finished.wrong} goed. +${awarded} XP verdiend.`
        : raw > 0
          ? "Klaar! Je daglimiet voor Rekensprint is bereikt, dus er komt geen XP meer bij vandaag."
          : `Klaar! ${finished.correct} van de ${finished.correct + finished.wrong} goed. Nog geen XP — probeer het opnieuw!`;
  }

  onDestroy(stopRekenTimer);

  // ---------------------------------------------------------------- memory

  let memory = $state<MemoryState | null>(null);
  let memoryMessage = $state<string | null>(null);
  let memoryAwarded = $state(0);
  let memoryAwardDone = $state(false);

  function startMemory(): void {
    memory = createMemoryState(undefined, { nowMs: Date.now() });
    memoryMessage = null;
    memoryAwarded = 0;
    memoryAwardDone = false;
  }

  function flipCard(index: number): void {
    if (!memory) return;
    const next = flipMemoryCard(memory, index, Date.now());
    memory = next;
    if (isMemoryFinished(next) && !memoryAwardDone) {
      memoryAwardDone = true;
      const awarded = awardGame("memory", memoryRawXp(next));
      memoryAwarded = awarded;
      memoryMessage =
        awarded > 0
          ? `Klaar! Alle paren gevonden in ${next.moves} zetten. +${awarded} XP verdiend.`
          : `Klaar! Alle paren gevonden in ${next.moves} zetten. Je daglimiet voor Memory is bereikt.`;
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
          "Live koersen ophalen is niet gelukt. Je kunt hieronder een koers handmatig invoeren.";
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

  function stockName(ticker: string): string {
    return (
      STOCK_WHITELIST.find((meta) => meta.ticker === ticker)?.name ?? ticker
    );
  }

  const cardClass =
    "glass p-5 rounded-m3-md border border-white/5 bg-surface-900/40 space-y-4";
  const fieldClass =
    "w-full bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-gray-100 focus:outline-none focus:border-primary-500/50";
  const labelClass = "block text-label-medium text-gray-400 mb-1";
</script>

<div class="flex flex-col bg-surface-950 min-h-full">
  <header
    class="sticky top-0 z-20 border-b border-surface-800/50 bg-surface-950/95 backdrop-blur"
  >
    <div class="max-w-3xl mx-auto w-full px-4 py-4">
      <div class="flex items-end justify-between gap-3">
        <div class="min-w-0">
          <h1 class="text-title-large text-gray-100">Spellen</h1>
          <p class="text-body-medium text-gray-500 mt-0.5">
            Blackjack, Rekensprint, Memory en een speelbeurs — verdien XP zonder
            huiswerk.
          </p>
        </div>
        <span class="text-label-large text-primary-400 shrink-0 tabular-nums">
          {$quests.xp} XP
        </span>
      </div>
    </div>
  </header>

  {#if !$userSettings.gamesEnabled}
    <main class="flex-1 overflow-y-auto pb-24">
      <div class="max-w-3xl mx-auto w-full p-4 space-y-4">
        <section class={cardClass} aria-label="Spelletjes staan uit">
          <h2 class="text-title-medium text-gray-100">Spelletjes staan uit</h2>
          <p class="text-body-medium text-gray-400 leading-relaxed">
            Je hebt de spelletjes uitgezet, dus Blackjack, Rekensprint, Memory
            en de speelbeurs zijn verborgen. Zet ze weer aan via Instellingen →
            Algemeen → Spelletjes.
          </p>
          <Button onclick={() => currentPage.set("settings")}>
            Naar Instellingen
          </Button>
        </section>
      </div>
    </main>
  {:else}
    <main class="flex-1 overflow-y-auto pb-24">
      <div class="max-w-3xl mx-auto w-full p-4 space-y-4">
        <BlackjackCard />

        <!-- Rekensprint -->
        <section class={cardClass} aria-label="Rekensprint">
          <div>
            <h2 class="text-title-medium text-gray-100">Rekensprint</h2>
            <p class="text-body-small text-gray-500 mt-1 leading-relaxed">
              Los in 60 seconden zoveel sommen op als je kunt. Een goede reeks
              levert extra punten op.
            </p>
            <p class="text-label-large text-gray-400 mt-2 tabular-nums">
              Vandaag verdiend: {rekenEarnedToday} / {GAME_DAILY_CAPS.reken} XP
            </p>
          </div>

          {#if !reken}
            <Button onclick={startReken}>Start rekensprint</Button>
          {:else if reken.finishedAtMs !== null}
            <div class="space-y-3">
              <div
                class="flex flex-wrap gap-x-5 gap-y-1 text-body-medium text-gray-300 tabular-nums"
              >
                <span>Score <b class="text-gray-100">{reken.score}</b></span>
                <span>Goed <b class="text-gray-100">{reken.correct}</b></span>
                <span>Fout <b class="text-gray-100">{reken.wrong}</b></span>
                <span>
                  Beste reeks <b class="text-gray-100">{reken.bestStreak}</b>
                </span>
                <span>
                  Tijd <b class="text-gray-100">{rekenElapsedSeconds}s</b>
                </span>
              </div>
              {#if rekenMessage}
                <p class="text-body-medium text-primary-400" aria-live="polite">
                  {rekenMessage}
                </p>
              {/if}
              <Button onclick={startReken}>Opnieuw spelen</Button>
            </div>
          {:else}
            <div class="space-y-3">
              <div
                class="flex flex-wrap gap-x-5 gap-y-1 text-body-medium text-gray-300 tabular-nums"
              >
                <span>Score <b class="text-gray-100">{reken.score}</b></span>
                <span>Reeks <b class="text-gray-100">{reken.streak}</b></span>
                <span>Goed <b class="text-gray-100">{reken.correct}</b></span>
                <span>Niveau <b class="text-gray-100">{reken.level}</b></span>
                <span>
                  Nog <b class="text-gray-100">{rekenRemainingSeconds}s</b>
                </span>
              </div>
              <p class="text-headline-medium text-gray-100 tabular-nums">
                {reken.current.text} = ?
              </p>
              <form
                class="flex flex-wrap items-center gap-2"
                onsubmit={(e) => {
                  e.preventDefault();
                  submitRekenAnswer();
                }}
              >
                <input
                  bind:this={rekenInput}
                  type="text"
                  inputmode="numeric"
                  bind:value={rekenAnswer}
                  placeholder="Antwoord"
                  aria-label="Antwoord op de som"
                  class="w-36 bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-large text-gray-100 tabular-nums focus:outline-none focus:border-primary-500/50"
                />
                <Button type="submit">Antwoord geven</Button>
                <Button variant="text" onclick={finishRekenGame}>
                  Stop en verzilver
                </Button>
              </form>
              {#if rekenMessage}
                <p class="text-body-medium text-gray-400" aria-live="polite">
                  {rekenMessage}
                </p>
              {/if}
            </div>
          {/if}
        </section>

        <!-- Memory -->
        <section class={cardClass} aria-label="Memory">
          <div>
            <h2 class="text-title-medium text-gray-100">Memory</h2>
            <p class="text-body-small text-gray-500 mt-1 leading-relaxed">
              Vind alle paren. Hoe minder zetten en hoe sneller je klaar bent,
              hoe meer XP je krijgt.
            </p>
            <p class="text-label-large text-gray-400 mt-2 tabular-nums">
              Vandaag verdiend: {memoryEarnedToday} / {GAME_DAILY_CAPS.memory}
              XP
            </p>
          </div>

          {#if !memory}
            <Button onclick={startMemory}>Start Memory</Button>
          {:else}
            <div class="space-y-3">
              <p class="text-body-medium text-gray-300 tabular-nums">
                Zetten <b class="text-gray-100">{memory.moves}</b> · Paren
                <b class="text-gray-100">
                  {memory.matchedPairs}/{memory.totalPairs}
                </b>
              </p>
              <div class="grid grid-cols-4 gap-2 max-w-sm">
                {#each memory.deck as card, index (card.id)}
                  <button
                    type="button"
                    onclick={() => flipCard(index)}
                    disabled={card.matched}
                    aria-label={card.faceUp
                      ? `Kaart met ${card.symbol}`
                      : `Gesloten kaart ${index + 1}`}
                    class="aspect-square rounded-m3-md border text-2xl flex items-center justify-center transition-colors {card.matched
                      ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                      : card.faceUp
                        ? 'bg-surface-700 border-white/20 text-gray-100'
                        : 'bg-surface-800 border-white/10 text-gray-500 hover:bg-surface-700'}"
                  >
                    {card.faceUp ? card.symbol : "?"}
                  </button>
                {/each}
              </div>
              {#if memory.flipped.length === 2 && !isMemoryFinished(memory)}
                <p class="text-body-small text-gray-500">
                  Geen paar. Tik op een andere kaart om verder te spelen.
                </p>
              {/if}
              {#if memoryMessage}
                <p class="text-body-medium text-primary-400" aria-live="polite">
                  {memoryMessage}
                </p>
              {/if}
              {#if isMemoryFinished(memory)}
                <Button onclick={startMemory}>Opnieuw spelen</Button>
              {/if}
            </div>
          {/if}
        </section>

        <!-- Beurs -->
        <details open class={cardClass} aria-label="Beurs">
          <summary class="cursor-pointer text-title-medium text-gray-100">
            Beurs — speel met nepgeld
          </summary>
          <div class="space-y-4 pt-4">
            <p
              class="rounded-m3-sm px-4 py-3 bg-amber-500/10 border border-amber-400/20 text-body-medium text-amber-200 leading-relaxed"
            >
              {BEURS_DISCLAIMER}
            </p>

            <p class="text-body-medium text-gray-300 tabular-nums">
              Kas: <b class="text-gray-100">
                {formatEuro(stocks.portfolio.cashMicro)}
              </b>
              · Totale waarde (incl. kas):
              <b class="text-gray-100">{formatEuro(totalValueMicro)}</b>
            </p>

            <div class="flex flex-wrap items-center gap-2">
              <Button
                variant="tonal"
                onclick={() => void refreshLiveQuotes()}
                disabled={quotesRefreshing}
              >
                {quotesRefreshing ? "Koersen ophalen…" : "Ververs koersen"}
              </Button>
              {#if quotesUpdatedLabel}
                <p class="text-body-small text-gray-500 tabular-nums">
                  Koersen bijgewerkt om {quotesUpdatedLabel}
                </p>
              {/if}
            </div>
            {#if quotesNotice}
              <p
                class="rounded-m3-sm px-4 py-3 bg-amber-500/10 border border-amber-400/20 text-body-medium text-amber-200"
                role="status"
              >
                {quotesNotice}
              </p>
            {/if}

            <details>
              <summary class="cursor-pointer text-body-large text-gray-200">
                Handmatig kopen of verkopen
              </summary>
              <div class="space-y-4 pt-3">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label class={labelClass} for="spellen-aandeel">
                      Aandeel
                    </label>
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
                    <label class={labelClass} for="spellen-datum">
                      Datum
                    </label>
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

                <p class="text-body-small text-gray-500 leading-relaxed">
                  Kopen kan vanaf € 50. Verkopen kan pas bij een koers van een
                  latere datum dan je aankoop.
                </p>

                <div class="flex flex-wrap gap-2">
                  <Button variant="tonal" onclick={saveQuote}>
                    Koers opslaan
                  </Button>
                  <Button onclick={() => tradeStock("buy")}>Koop</Button>
                  <Button variant="outlined" onclick={() => tradeStock("sell")}>
                    Verkoop
                  </Button>
                </div>
              </div>
            </details>

            {#if stockError}
              <p
                class="rounded-m3-sm px-4 py-3 bg-red-500/10 border border-red-400/20 text-body-medium text-red-300"
                role="alert"
              >
                {stockError}
              </p>
            {/if}
            {#if stockMessage}
              <p
                class="rounded-m3-sm px-4 py-3 bg-emerald-500/10 border border-emerald-400/20 text-body-medium text-emerald-200"
                aria-live="polite"
              >
                {stockMessage}
              </p>
            {/if}

            <div>
              <h3 class="text-title-small text-gray-100 mb-1">Je aandelen</h3>
              {#if positions.length === 0}
                <p class="text-body-medium text-gray-500 leading-relaxed">
                  Nog geen aandelen. Ververs hierboven de koersen en koop je
                  eerste aandeel met speelgeld bij “Handmatig kopen of
                  verkopen”.
                </p>
              {:else}
                <ul class="divide-y divide-white/5">
                  {#each positions as pos (pos.ticker)}
                    {@const latest = latestQuoteInfo(pos.ticker)}
                    <li class="py-3">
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
                          <p class="text-body-small text-gray-400 tabular-nums">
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
                              )}){#if latestQuoteStale(pos.ticker)}
                                · koers verouderd{/if}
                            </p>
                          {:else}
                            <p class="text-body-small text-gray-500">
                              Nog geen koers ingevoerd — gewaardeerd op
                              aankoopprijs.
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
                            {pos.pnlMicro >= 0 ? "+" : ""}{formatEuro(
                              pos.pnlMicro,
                            )}
                            ({formatPercent(pos.pnlBps)})
                          </p>
                        </div>
                      </div>
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>
          </div>
        </details>
      </div>
    </main>
  {/if}
</div>
