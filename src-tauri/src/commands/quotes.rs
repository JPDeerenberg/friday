//! Live end-of-day quotes for the Beurs paper-trading game (Spellen), via
//! Stooq's public daily CSV feed:
//! `https://stooq.com/q/d/l/?s=<symbol>&i=d` →
//! `Date,Open,High,Low,Close,Volume` rows. The last row's close becomes
//! `closeMicro = round(close * 1e6)` (see `src/lib/stocks.ts`); the latest
//! row is normally the previous trading day's close.
//!
//! Why a direct reqwest client instead of `MagisterClient`: that client is
//! auth-scoped — it owns the Magister token lifecycle, endpoint pinning and
//! the serialized refresh lock (see `client.rs`), and must never be reused
//! for unrelated hosts. CSP applies to the webview, not to native Rust
//! HTTP. The URL here is still fully fixed: the host is a literal and the
//! symbol comes only from the compile-time whitelist table below, never
//! from caller input — callers can only pick tickers, not URLs.
//!
//! KEEP IN SYNC: the table and parser mirror `crates/web-api/src/quotes.rs`
//! and the ticker list mirrors `STOCK_WHITELIST` in `src/lib/stocks.ts`.
//! Update all three places together.

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// Friday ticker → Stooq symbol. US: `<ticker>.us`; Euronext Amsterdam:
/// `<ticker>.nl` (e.g. `asml.nl`); UCITS ETFs: EUR Xetra lines (`*.de`).
/// `SHEL` → `shell.nl` is unverified (Stooq bot-walls some IPs) — a wrong
/// or delisted symbol yields a per-symbol error and the UI falls back to
/// manual entry. US `*.us` closes are USD numbers reused as-is per the
/// Wave-1 paper-trading spec (no FX conversion).
const SYMBOL_MAP: &[(&str, &str)] = &[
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
fn stooq_symbol(ticker: &str) -> Option<&'static str> {
    let normalized = normalize(ticker);
    SYMBOL_MAP
        .iter()
        .find(|(known, _)| *known == normalized)
        .map(|(_, symbol)| *symbol)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StockQuoteOut {
    pub ticker: String,
    /// Quote (close) date, "YYYY-MM-DD".
    pub date: String,
    /// Close price in integer micro-euros (round(close * 1e6)).
    pub close_micro: i64,
    /// When this quote was fetched upstream (epoch ms).
    pub fetched_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct StockQuoteError {
    pub ticker: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct StockQuotesResponse {
    pub quotes: Vec<StockQuoteOut>,
    pub errors: Vec<StockQuoteError>,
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
fn parse_latest_close(csv: &str) -> Option<(String, i64)> {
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

/// Shared Stooq client: bundled-root TLS via `crate::tls`, 10s total
/// timeout, identifying User-Agent. Built once per process.
fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::tls::client_builder()
            .timeout(Duration::from_secs(10))
            .user_agent("Friday-Beurs/1.0")
            .build()
            .expect("quotes http client build")
    })
}

/// Fetch one symbol's latest close from Stooq. The URL host and symbol are
/// compile-time constants (see `SYMBOL_MAP`); failures become short Dutch
/// messages (no upstream body is ever surfaced).
async fn fetch_one(
    client: &reqwest::Client,
    ticker: &str,
    stooq: &str,
) -> Result<StockQuoteOut, String> {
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
    Ok(StockQuoteOut {
        ticker: ticker.to_string(),
        date,
        close_micro,
        fetched_at_ms: now_ms(),
    })
}

/// Latest EOD closes for the given tickers (same response shape as the
/// web-api `GET /api/quotes`). Tickers are normalised, de-duplicated and
/// validated against the whitelist; unknown tickers and per-symbol
/// upstream failures land in `errors` instead of failing the whole call.
#[tauri::command]
pub async fn get_stock_quotes(symbols: Vec<String>) -> Result<StockQuotesResponse, String> {
    let client = http_client();

    let mut seen: HashSet<String> = HashSet::new();
    let mut tickers: Vec<String> = Vec::new();
    let mut errors: Vec<StockQuoteError> = Vec::new();
    for raw in &symbols {
        let ticker = normalize(raw);
        if ticker.is_empty() || !seen.insert(ticker.clone()) {
            continue;
        }
        if stooq_symbol(&ticker).is_some() {
            tickers.push(ticker);
        } else {
            errors.push(StockQuoteError {
                ticker,
                message: "Onbekend aandeel.".to_string(),
            });
        }
    }

    let mut handles = Vec::new();
    for ticker in tickers {
        let symbol = stooq_symbol(&ticker).expect("validated above");
        let task_ticker = ticker.clone();
        handles.push((
            ticker,
            tokio::spawn(async move { fetch_one(client, &task_ticker, symbol).await }),
        ));
    }

    let mut quotes: Vec<StockQuoteOut> = Vec::new();
    for (ticker, handle) in handles {
        match handle.await {
            Ok(Ok(quote)) => quotes.push(quote),
            Ok(Err(message)) => errors.push(StockQuoteError { ticker, message }),
            Err(_) => errors.push(StockQuoteError {
                ticker,
                message: "Koers ophalen mislukt.".to_string(),
            }),
        }
    }

    quotes.sort_by(|a, b| a.ticker.cmp(&b.ticker));
    errors.sort_by(|a, b| a.ticker.cmp(&b.ticker));
    Ok(StockQuotesResponse { quotes, errors })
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
    fn parse_latest_close_rejects_bot_check_html_and_na_rows() {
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
}
