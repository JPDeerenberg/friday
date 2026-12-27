/**
 * Live end-of-day quotes for the Beurs paper-trading game (Spellen).
 *
 * Native build: the Tauri command `get_stock_quotes` (direct Yahoo
 * Finance chart-API fetch in Rust, Stooq CSV as fallback). Web build:
 * `GET <apiBase>/quotes` on web-api (same Yahoo-primary feed, server-side
 * 1h cache; `apiBase()` already includes the `/api` prefix, mirroring
 * the other WebBackend calls in backend.ts).
 *
 * Returns `stocks.ts` `StockQuote` objects (server `closeMicro` becomes
 * `priceMicro`, `fetchedAtMs` is stamped here at call time) and never
 * throws: any failure — offline, sleeping server, quote source
 * unreachable — yields `[]` so the UI can keep its manual quote entry
 * as fallback.
 */
import { invoke } from "@tauri-apps/api/core";
import {
  isValidQuoteDate,
  isWhitelistedTicker,
  normalizeTicker,
  type StockQuote,
} from "./stocks.ts";

/** A fetched quote whose fetch stamp is always present. */
export type LiveStockQuote = StockQuote & { fetchedAtMs: number };

interface QuotesResponseQuote {
  ticker?: unknown;
  date?: unknown;
  closeMicro?: unknown;
  /** Recent close series (ascending); expanded into one quote per point so
   *  the UI can chart immediately. Absent on older servers → single point. */
  closes?: unknown;
}

interface QuotesResponse {
  quotes?: unknown;
  errors?: unknown;
}

/** Feature-detect the Tauri runtime (same host shape as backend.ts). */
function isTauriRuntime(): boolean {
  const w = globalThis as unknown as {
    __TAURI__?: unknown;
    __TAURI_INTERNALS__?: unknown;
  };
  return Boolean(w.__TAURI__ ?? w.__TAURI_INTERNALS__);
}

/** Mirrors the (unexported) `apiBase()` helper in backend.ts. */
function apiBase(): string {
  const env = (
    import.meta as unknown as { env?: Record<string, string | undefined> }
  ).env;
  return env?.["VITE_API_URL"] ?? "/api";
}

/** Mirrors backend.ts `timeoutSignal`: opt-in total timeout where supported. */
function timeoutSignal(ms: number): AbortSignal | undefined {
  try {
    return "timeout" in AbortSignal ? AbortSignal.timeout(ms) : undefined;
  } catch {
    return undefined;
  }
}

/** Validate + map a server/native quotes payload; junk rows are dropped. */
function toLiveQuotes(data: unknown, fetchedAtMs: number): LiveStockQuote[] {
  if (!data || typeof data !== "object") return [];
  const rows = (data as QuotesResponse).quotes;
  if (!Array.isArray(rows)) return [];
  const out: LiveStockQuote[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const parsed = row as QuotesResponseQuote;
    const ticker = normalizeTicker(parsed.ticker);
    if (!isWhitelistedTicker(ticker)) continue;
    if (!isValidQuoteDate(parsed.date)) continue;
    const closeMicro = parsed.closeMicro;
    if (
      typeof closeMicro !== "number" ||
      !Number.isSafeInteger(closeMicro) ||
      closeMicro <= 0
    ) {
      continue;
    }
    out.push({
      ticker,
      priceMicro: closeMicro,
      date: parsed.date,
      fetchedAtMs,
    });
    // Expand the close series (if the server sent one) into extra points —
    // same ticker, each validated the same way. The UI dedupes by date.
    if (Array.isArray(parsed.closes)) {
      for (const point of parsed.closes) {
        if (!point || typeof point !== "object") continue;
        const p = point as { date?: unknown; closeMicro?: unknown };
        if (!isValidQuoteDate(p.date)) continue;
        if (
          typeof p.closeMicro !== "number" ||
          !Number.isSafeInteger(p.closeMicro) ||
          p.closeMicro <= 0
        ) {
          continue;
        }
        out.push({
          ticker,
          priceMicro: p.closeMicro,
          date: p.date,
          fetchedAtMs,
        });
      }
    }
  }
  return out;
}

/**
 * Fetch the latest EOD close for each whitelisted ticker. Non-whitelisted
 * or duplicate tickers are filtered out; the result may be shorter than
 * the input (per-symbol upstream failures are dropped, never thrown).
 */
export async function fetchQuotes(
  tickers: readonly string[],
): Promise<LiveStockQuote[]> {
  try {
    const wanted = [
      ...new Set(
        tickers.map(normalizeTicker).filter((t) => isWhitelistedTicker(t)),
      ),
    ];
    if (wanted.length === 0) return [];
    const fetchedAtMs = Date.now();

    if (isTauriRuntime()) {
      const data = await invoke("get_stock_quotes", { symbols: wanted });
      return toLiveQuotes(data, fetchedAtMs);
    }

    const base = apiBase().replace(/\/$/, "");
    const url = `${base}/quotes?symbols=${encodeURIComponent(wanted.join(","))}`;
    const res = await fetch(url, { signal: timeoutSignal(20_000) });
    if (!res.ok) return [];
    const data = (await res.json().catch(() => null)) as unknown;
    return toLiveQuotes(data, fetchedAtMs);
  } catch {
    return [];
  }
}
