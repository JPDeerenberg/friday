//! Live end-of-day quotes for the Beurs paper-trading game (Spellen),
//! via Stooq's public daily CSV feed:
//! `https://stooq.com/q/d/l/?s=<symbol>&i=d` →
//! `Date,Open,High,Low,Close,Volume` rows. Keyless, and the upstream host
//! and symbol are both fixed by the compile-time table below — the URL is
//! never built from user input. The last CSV row's close becomes
//! `closeMicro = round(close * 1e6)` (the frontend's integer micro-euros);
//! the latest row is normally the previous trading day's close.
//!
//! KEEP IN SYNC: the ticker list mirrors `STOCK_WHITELIST` in
//! `src/lib/stocks.ts`. The same table (and parser) is duplicated in
//! `src-tauri/src/commands/quotes.rs` for the native build — update all
//! three places together.
//!
//! Stooq symbol conventions: US tickers are `<ticker>.us`, Euronext
//! Amsterdam tickers are `<ticker>.nl` (e.g. `asml.nl`, confirmed live on
//! stooq.com), and the three UCITS ETFs use their EUR-denominated Xetra
//! lines (`vwce.de`, `sxr8.de`, `vusa.de`). `SHEL` maps to `shell.nl`
//! (unverified from the build machine, which Stooq bot-walls); a wrong or
//! delisted symbol simply yields a per-symbol error and the UI falls back
//! to manual entry. US `*.us` closes are USD numbers reused as-is per the
//! Wave-1 paper-trading spec (no FX conversion).

use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::sync::Mutex;

/// In-memory cache TTL: EOD quotes do not change intraday.
const CACHE_TTL: Duration = Duration::from_secs(60 * 60);

/// Friday ticker → Stooq symbol. Mirrors `STOCK_WHITELIST` in
/// `src/lib/stocks.ts` (20 Euronext Amsterdam, 7 US, 3 ETFs).
pub const SYMBOL_MAP: &[(&str, &str)] = &[
    ("ASML", "asml.nl"),
    ("SHEL", "shell.nl"),
    ("UNA", "una.nl"),
    ("ADYEN", "adyen.nl"),
    ("ING", "ing.nl"),
    ("ABN", "abn.nl"),
    ("KPN", "kpn.nl"),
    ("EXOR", "exor.nl"),
    ("DSM", "dsm.nl"),
    ("WKL", "wkl.nl"),
    ("AD", "ad.nl"),
    ("PHIA", "phia.nl"),
    ("ASM", "asm.nl"),
    ("BFIT", "bfit.nl"),
    ("NN", "nn.nl"),
    ("SBMO", "sbmo.nl"),
    ("ASR", "asr.nl"),
    ("AGN", "agn.nl"),
    ("FLOW", "flow.nl"),
    ("TKWY", "tkwy.nl"),
    ("AAPL", "aapl.us"),
    ("MSFT", "msft.us"),
    ("NVDA", "nvda.us"),
    ("AMZN", "amzn.us"),
    ("GOOGL", "googl.us"),
    ("META", "meta.us"),
    ("TSLA", "tsla.us"),
    ("VWCE", "vwce.de"),
    ("SXR8", "sxr8.de"),
    ("VUSA", "vusa.de"),
];

/// Normalise an incoming ticker for lookup: trim + uppercase.
fn normalize(ticker: &str) -> String {
    ticker.trim().to_ascii_uppercase()
}

/// Stooq symbol for a Friday ticker (any case/whitespace), if whitelisted.
pub fn stooq_symbol(ticker: &str) -> Option<&'static str> {
    let normalized = normalize(ticker);
    SYMBOL_MAP
        .iter()
        .find(|(known, _)| *known == normalized)
        .map(|(_, symbol)| *symbol)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteOut {
    pub ticker: String,
    /// Quote (close) date, "YYYY-MM-DD".
    pub date: String,
    /// Close price in integer micro-euros (round(close * 1e6)).
    pub close_micro: i64,
    /// When this quote was fetched upstream (epoch ms).
    pub fetched_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuoteError {
    pub ticker: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuotesResponse {
    pub quotes: Vec<QuoteOut>,
    pub errors: Vec<QuoteError>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Light "YYYY-MM-DD" shape check (the frontend validates strictly again
/// on ingest; this only rejects obvious non-dates like Stooq's `N/A` row).
fn is_valid_date(date: &str) -> bool {
    let b = date.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    if !b
        .iter()
        .enumerate()
        .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
    {
        return false;
    }
    let month: u32 = date[5..7].parse().unwrap_or(0);
    let day: u32 = date[8..10].parse().unwrap_or(0);
    (1..=12).contains(&month) && (1..=31).contains(&day)
}

/// Parse a Stooq daily CSV and return the latest usable `(date, closeMicro)`.
///
/// Pure and total: scans rows from the bottom, skipping blank lines, the
/// header and any row whose date or close is unusable (e.g. Stooq's `N/A`
/// row for unknown symbols, or an HTML bot-check page, which yields None).
pub fn parse_latest_close(csv: &str) -> Option<(String, i64)> {
    for line in csv.lines().rev() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("Date,") {
            continue;
        }
        let fields: Vec<&str> = line.split(',').collect();
        if fields.len() < 5 {
            continue;
        }
        let date = fields[0].trim();
        if !is_valid_date(date) {
            continue;
        }
        let Ok(close) = fields[4].trim().parse::<f64>() else {
            continue;
        };
        if !close.is_finite() || close <= 0.0 {
            continue;
        }
        let micro = (close * 1_000_000.0).round() as i64;
        if micro <= 0 {
            continue;
        }
        return Some((date.to_string(), micro));
    }
    None
}

/// Validate the `?symbols=` parameter: split on commas, normalise case,
/// drop empties and duplicates (order preserved), and reject anything that
/// is not on the whitelist. The validated set is at most the 30 whitelisted
/// tickers by construction. `Err` carries a Dutch client-facing message.
pub fn parse_symbols_param(raw: Option<&str>) -> Result<Vec<String>, String> {
    let raw = raw.unwrap_or_default();
    let mut out: Vec<String> = Vec::new();
    let mut rejected: Vec<String> = Vec::new();
    for part in raw.split(',') {
        let ticker = normalize(part);
        if ticker.is_empty() || out.contains(&ticker) {
            continue;
        }
        if stooq_symbol(&ticker).is_some() {
            out.push(ticker);
        } else if !rejected.contains(&ticker) {
            rejected.push(ticker);
        }
    }
    if !rejected.is_empty() {
        return Err(format!("Aandeel niet toegestaan: {}", rejected.join(", ")));
    }
    if out.is_empty() {
        return Err("Geen aandelen meegegeven.".to_string());
    }
    Ok(out)
}

/// In-memory EOD cache keyed by ticker. Bounded by the 30-ticker whitelist,
/// so no eviction policy beyond the TTL is needed.
pub struct QuoteCache {
    inner: Mutex<HashMap<String, (Instant, QuoteOut)>>,
    ttl: Duration,
}

impl QuoteCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
            ttl: CACHE_TTL,
        }
    }

    async fn get(&self, ticker: &str) -> Option<QuoteOut> {
        let mut map = self.inner.lock().await;
        match map.get(ticker) {
            Some((at, quote)) if at.elapsed() < self.ttl => Some(quote.clone()),
            Some(_) => {
                map.remove(ticker);
                None
            }
            None => None,
        }
    }

    async fn put(&self, quote: QuoteOut) {
        let ticker = quote.ticker.clone();
        self.inner
            .lock()
            .await
            .insert(ticker, (Instant::now(), quote));
    }
}

impl Default for QuoteCache {
    fn default() -> Self {
        Self::new()
    }
}

/// Fetch one symbol's latest close from Stooq. The URL host and symbol are
/// compile-time constants (see `SYMBOL_MAP`); transport/status/parse
/// failures become short Dutch messages (no upstream body is ever leaked).
async fn fetch_one(
    client: &reqwest::Client,
    ticker: &str,
    stooq: &str,
) -> Result<QuoteOut, String> {
    let url = format!("https://stooq.com/q/d/l/?s={stooq}&i=d");
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|_| "Stooq niet bereikbaar.".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Stooq gaf HTTP {}.", resp.status().as_u16()));
    }
    let text = resp
        .text()
        .await
        .map_err(|_| "Stooq-antwoord niet leesbaar.".to_string())?;
    let (date, close_micro) =
        parse_latest_close(&text).ok_or_else(|| "Geen koersdata ontvangen.".to_string())?;
    Ok(QuoteOut {
        ticker: ticker.to_string(),
        date,
        close_micro,
        fetched_at_ms: now_ms(),
    })
}

/// Fetch quotes for already-validated tickers, in parallel, serving fresh
/// entries from the cache. Per-symbol failures land in `errors`; this
/// never fails as a whole. Results are sorted by ticker for determinism.
pub async fn fetch_quotes(
    client: &reqwest::Client,
    cache: &QuoteCache,
    tickers: &[String],
) -> QuotesResponse {
    let mut quotes: Vec<QuoteOut> = Vec::new();
    let mut errors: Vec<QuoteError> = Vec::new();
    let mut handles = Vec::new();

    for ticker in tickers {
        if let Some(cached) = cache.get(ticker).await {
            quotes.push(cached);
            continue;
        }
        let Some(symbol) = stooq_symbol(ticker) else {
            errors.push(QuoteError {
                ticker: ticker.clone(),
                message: "Onbekend aandeel.".to_string(),
            });
            continue;
        };
        let client = client.clone();
        let task_ticker = ticker.clone();
        handles.push((
            ticker.clone(),
            tokio::spawn(async move { fetch_one(&client, &task_ticker, symbol).await }),
        ));
    }

    for (ticker, handle) in handles {
        match handle.await {
            Ok(Ok(quote)) => {
                cache.put(quote.clone()).await;
                quotes.push(quote);
            }
            Ok(Err(message)) => errors.push(QuoteError { ticker, message }),
            Err(_) => errors.push(QuoteError {
                ticker,
                message: "Koers ophalen mislukt.".to_string(),
            }),
        }
    }

    quotes.sort_by(|a, b| a.ticker.cmp(&b.ticker));
    errors.sort_by(|a, b| a.ticker.cmp(&b.ticker));
    QuotesResponse { quotes, errors }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_CSV: &str = "Date,Open,High,Low,Close,Volume\n\
        2026-12-09,180.00,184.00,179.00,182.40,12345\n\
        2026-12-10,182.40,185.00,181.00,184.05,23456\n\
        2026-12-11,184.05,186.00,183.50,182.40,34567\n";

    #[test]
    fn parse_latest_close_takes_last_row_and_rounds_to_micro() {
        assert_eq!(
            parse_latest_close(SAMPLE_CSV),
            Some(("2026-12-11".to_string(), 182_400_000))
        );
    }

    #[test]
    fn parse_latest_close_handles_crlf_and_trailing_newline() {
        let crlf = SAMPLE_CSV.replace('\n', "\r\n");
        assert_eq!(
            parse_latest_close(&format!("{crlf}\r\n")),
            Some(("2026-12-11".to_string(), 182_400_000))
        );
    }

    #[test]
    fn parse_latest_close_skips_unusable_last_row() {
        let csv = "Date,Open,High,Low,Close,Volume\n\
            2026-12-11,184.05,186.00,183.50,182.40,34567\n\
            2026-12-12,0,0,0,0,0\n";
        assert_eq!(
            parse_latest_close(csv),
            Some(("2026-12-11".to_string(), 182_400_000))
        );
    }

    #[test]
    fn parse_latest_close_rejects_bot_check_html_and_na_rows() {
        // Stooq currently answers datacenter IPs with a JS proof-of-work
        // page instead of CSV; that must parse as "no data", not a quote.
        let html = "<!DOCTYPE html><html><body>verify</body></html>";
        assert_eq!(parse_latest_close(html), None);
        let na = "Date,Open,High,Low,Close,Volume\nN/A,0.00,0.00,0.00,0.00,0\n";
        assert_eq!(parse_latest_close(na), None);
        assert_eq!(parse_latest_close(""), None);
    }

    #[test]
    fn symbol_mapping_covers_whitelist_conventions() {
        assert_eq!(stooq_symbol("ASML"), Some("asml.nl"));
        assert_eq!(stooq_symbol(" aapl "), Some("aapl.us"));
        assert_eq!(stooq_symbol("vwce"), Some("vwce.de"));
        assert_eq!(stooq_symbol("SXR8"), Some("sxr8.de"));
        assert_eq!(stooq_symbol("VUSA"), Some("vusa.de"));
        assert_eq!(stooq_symbol("SHEL"), Some("shell.nl"));
        assert_eq!(stooq_symbol("ING"), Some("ing.nl"));
        assert_eq!(SYMBOL_MAP.len(), 30);
    }

    #[test]
    fn symbol_mapping_rejects_non_whitelisted() {
        assert_eq!(stooq_symbol("BRK.B"), None);
        assert_eq!(stooq_symbol(""), None);
        assert_eq!(stooq_symbol("asml.nl"), None);
    }

    #[test]
    fn parse_symbols_param_normalizes_and_dedupes() {
        assert_eq!(
            parse_symbols_param(Some("asml, SHELL,,aapl,ASML")),
            Err("Aandeel niet toegestaan: SHELL".to_string())
        );
        assert_eq!(
            parse_symbols_param(Some("asml, aapl ,ASML")),
            Ok(vec!["ASML".to_string(), "AAPL".to_string()])
        );
    }

    #[test]
    fn parse_symbols_param_rejects_empty_and_unknown() {
        assert!(parse_symbols_param(None).is_err());
        assert!(parse_symbols_param(Some("")).is_err());
        assert!(parse_symbols_param(Some(" , ,")).is_err());
        let err = parse_symbols_param(Some("ASML,NOPE")).unwrap_err();
        assert!(err.contains("NOPE"), "{err}");
    }

    #[tokio::test]
    async fn cache_roundtrip_returns_stored_quote() {
        let cache = QuoteCache::new();
        assert!(cache.get("ASML").await.is_none());
        let quote = QuoteOut {
            ticker: "ASML".to_string(),
            date: "2026-12-11".to_string(),
            close_micro: 182_400_000,
            fetched_at_ms: 123,
        };
        cache.put(quote.clone()).await;
        assert_eq!(cache.get("ASML").await, Some(quote));
        assert!(cache.get("ING").await.is_none());
    }
}
