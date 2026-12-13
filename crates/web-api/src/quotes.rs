//! Live end-of-day quotes for the Beurs paper-trading game (Spellen),
//! primarily via Yahoo Finance's chart API:
//! `https://query1.finance.yahoo.com/v8/finance/chart/<symbol>?range=5d&interval=1d`
//! (fallback host `query2.finance.yahoo.com` on 429/5xx/network errors).
//! The latest non-null close becomes `closeMicro = round(close * 1e6)`
//! (the frontend's integer micro-euros); its date is the bar timestamp
//! shifted by the response's `gmtoffset` (exchange-local trading day).
//! Stooq's daily CSV feed (`https://stooq.com/q/d/l/?s=<symbol>&i=d`) is
//! kept only as a best-effort fallback when Yahoo yields nothing — Stooq
//! currently bot-walls many IPs with a JS proof-of-work page, which the
//! CSV parser correctly reads as "no data". Keyless, and the upstream
//! hosts and symbols are both fixed by the compile-time table below —
//! the URL is never built from user input.
//!
//! KEEP IN SYNC: the ticker list mirrors `STOCK_WHITELIST` in
//! `src/lib/stocks.ts`. The same table (and parsers) is duplicated in
//! `src-tauri/src/commands/quotes.rs` for the native build — update all
//! three places together.
//!
//! Yahoo symbol conventions: US tickers are plain (`AAPL`), Euronext
//! Amsterdam tickers carry a `.AS` suffix (e.g. `ASML.AS`), and the
//! three UCITS ETFs use their Xetra lines (`VWCE.DE`, `SXR8.DE`,
//! `VUSA.DE`). Exceptions: `DSM` (DSM-Firmenich) maps to `DSFIR.AS`
//! `EXOR` (Exor) to `EXO.AS`, `SHEL` to `SHELL.AS`, `ING` to
//! `INGA.AS` and `ASR` to `ASRNL.AS`. A wrong or
//! delisted symbol simply yields a per-symbol error and the UI falls
//! back to manual entry. US closes are USD numbers reused as-is per the
//! Wave-1 paper-trading spec (no FX conversion).

use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::sync::Mutex;

/// In-memory cache TTL: EOD quotes do not change intraday.
const CACHE_TTL: Duration = Duration::from_secs(60 * 60);

/// Friday ticker → (Yahoo Finance symbol, Stooq fallback symbol).
/// Mirrors `STOCK_WHITELIST` in `src/lib/stocks.ts` (20 Euronext
/// Amsterdam, 7 US, 3 ETFs).
pub const SYMBOL_MAP: &[(&str, &str, &str)] = &[
    ("ASML", "ASML.AS", "asml.nl"),
    ("SHEL", "SHELL.AS", "shell.nl"),
    ("UNA", "UNA.AS", "una.nl"),
    ("ADYEN", "ADYEN.AS", "adyen.nl"),
    ("ING", "INGA.AS", "ing.nl"),
    ("ABN", "ABN.AS", "abn.nl"),
    ("KPN", "KPN.AS", "kpn.nl"),
    ("EXOR", "EXO.AS", "exor.nl"),
    ("DSM", "DSFIR.AS", "dsm.nl"),
    ("WKL", "WKL.AS", "wkl.nl"),
    ("AD", "AD.AS", "ad.nl"),
    ("PHIA", "PHIA.AS", "phia.nl"),
    ("ASM", "ASM.AS", "asm.nl"),
    ("BFIT", "BFIT.AS", "bfit.nl"),
    ("NN", "NN.AS", "nn.nl"),
    ("SBMO", "SBMO.AS", "sbmo.nl"),
    ("ASR", "ASRNL.AS", "asr.nl"),
    ("AGN", "AGN.AS", "agn.nl"),
    ("FLOW", "FLOW.AS", "flow.nl"),
    ("TKWY", "TKWY.AS", "tkwy.nl"),
    ("AAPL", "AAPL", "aapl.us"),
    ("MSFT", "MSFT", "msft.us"),
    ("NVDA", "NVDA", "nvda.us"),
    ("AMZN", "AMZN", "amzn.us"),
    ("GOOGL", "GOOGL", "googl.us"),
    ("META", "META", "meta.us"),
    ("TSLA", "TSLA", "tsla.us"),
    ("VWCE", "VWCE.DE", "vwce.de"),
    ("SXR8", "SXR8.DE", "sxr8.de"),
    ("VUSA", "VUSA.DE", "vusa.de"),
];

/// Yahoo chart hosts, tried in order (query2 only on 429/5xx/network
/// errors from query1).
const YAHOO_HOSTS: &[&str] = &["query1.finance.yahoo.com", "query2.finance.yahoo.com"];

/// Browser-like User-Agent: Yahoo's chart API rate-limits/bot-walls
/// non-browser agents far sooner.
const BROWSER_USER_AGENT: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

/// Normalise an incoming ticker for lookup: trim + uppercase.
fn normalize(ticker: &str) -> String {
    ticker.trim().to_ascii_uppercase()
}

/// Yahoo Finance symbol for a Friday ticker (any case/whitespace), if
/// whitelisted.
pub fn yahoo_symbol(ticker: &str) -> Option<&'static str> {
    let normalized = normalize(ticker);
    SYMBOL_MAP
        .iter()
        .find(|(known, _, _)| *known == normalized)
        .map(|(_, yahoo, _)| *yahoo)
}

/// Stooq symbol for a Friday ticker (any case/whitespace), if whitelisted.
pub fn stooq_symbol(ticker: &str) -> Option<&'static str> {
    let normalized = normalize(ticker);
    SYMBOL_MAP
        .iter()
        .find(|(known, _, _)| *known == normalized)
        .map(|(_, _, stooq)| *stooq)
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

fn floor_div(a: i64, b: i64) -> i64 {
    let q = a / b;
    if a % b != 0 && (a < 0) != (b < 0) {
        q - 1
    } else {
        q
    }
}

/// "YYYY-MM-DD" for `timestamp + gmtoffset` read as UTC — i.e. the
/// exchange-local calendar date of a Yahoo bar (civil-from-days).
fn format_epoch_date(timestamp_secs: i64, gmtoffset_secs: i64) -> String {
    let days = floor_div(timestamp_secs.saturating_add(gmtoffset_secs), 86_400);
    let z = days + 719_468;
    let era = floor_div(z, 146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    format!("{year:04}-{month:02}-{day:02}")
}

/// Parse a Yahoo Finance chart response and return the latest usable
/// `(date, closeMicro)`.
///
/// Pure and total: takes the last bar whose close is a positive finite
/// number (skipping `null` closes), dating it by `timestamp + gmtoffset`.
/// A non-null `chart.error`, missing/empty series, or non-JSON input
/// (e.g. an HTML bot-check page) all yield None.
pub fn parse_yahoo_latest_close(body: &str) -> Option<(String, i64)> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let chart = value.get("chart")?;
    if chart.get("error").is_some_and(|e| !e.is_null()) {
        return None;
    }
    let first = chart.get("result")?.as_array()?.first()?;
    let gmtoffset = first
        .get("meta")
        .and_then(|meta| meta.get("gmtoffset"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let timestamps = first.get("timestamp")?.as_array()?;
    let closes = first
        .get("indicators")?
        .get("quote")?
        .as_array()?
        .first()?
        .get("close")?
        .as_array()?;
    for (timestamp, close) in timestamps.iter().zip(closes.iter()).rev() {
        let (Some(timestamp), Some(close)) = (timestamp.as_i64(), close.as_f64()) else {
            continue;
        };
        if !close.is_finite() || close <= 0.0 {
            continue;
        }
        let micro = (close * 1_000_000.0).round() as i64;
        if micro <= 0 {
            continue;
        }
        let date = format_epoch_date(timestamp, gmtoffset);
        if !is_valid_date(&date) {
            continue;
        }
        return Some((date, micro));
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

/// Fetch one symbol's latest close from Yahoo Finance. Hosts are tried in
/// order: the fallback host is used only on 429/5xx/network errors (a 404
/// means the symbol itself is wrong, so asking the mirror host cannot
/// help). The URL hosts and symbol are compile-time constants (see
/// `SYMBOL_MAP`); failures become short Dutch messages (no upstream body
/// is ever leaked).
async fn fetch_yahoo_latest(
    client: &reqwest::Client,
    yahoo: &str,
) -> Result<(String, i64), String> {
    let mut last_error = "Yahoo Finance niet bereikbaar.".to_string();
    for host in YAHOO_HOSTS {
        let url = format!("https://{host}/v8/finance/chart/{yahoo}?range=5d&interval=1d");
        let resp = match client
            .get(&url)
            .header("User-Agent", BROWSER_USER_AGENT)
            .header("Accept", "application/json")
            .timeout(Duration::from_secs(10))
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(_) => {
                last_error = "Yahoo Finance niet bereikbaar.".to_string();
                continue;
            }
        };
        let status = resp.status();
        if !status.is_success() {
            last_error = format!("Yahoo Finance gaf HTTP {}.", status.as_u16());
            if status.as_u16() == 429 || status.is_server_error() {
                continue;
            }
            break;
        }
        let text = match resp.text().await {
            Ok(text) => text,
            Err(_) => {
                last_error = "Yahoo-antwoord niet leesbaar.".to_string();
                continue;
            }
        };
        return parse_yahoo_latest_close(&text)
            .ok_or_else(|| "Geen koersdata ontvangen.".to_string());
    }
    Err(last_error)
}

/// Fetch one symbol's latest close from Stooq (fallback only; see the
/// module docs). Same fixed-host/symbol and Dutch-error rules as Yahoo.
async fn fetch_stooq_latest(
    client: &reqwest::Client,
    stooq: &str,
) -> Result<(String, i64), String> {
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
    parse_latest_close(&text).ok_or_else(|| "Geen koersdata ontvangen.".to_string())
}

/// Fetch one ticker's latest close: Yahoo Finance first, Stooq as a
/// best-effort fallback. When both fail, the Yahoo error is surfaced
/// (Yahoo is the primary source; the Stooq failure is usually its
/// bot-wall and would mislead).
async fn fetch_one(
    client: &reqwest::Client,
    ticker: &str,
    yahoo: &str,
    stooq: &str,
) -> Result<QuoteOut, String> {
    let (date, close_micro) = match fetch_yahoo_latest(client, yahoo).await {
        Ok(latest) => latest,
        Err(yahoo_error) => match fetch_stooq_latest(client, stooq).await {
            Ok(latest) => latest,
            Err(_) => return Err(yahoo_error),
        },
    };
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
        let (Some(yahoo), Some(stooq)) = (yahoo_symbol(ticker), stooq_symbol(ticker)) else {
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
            tokio::spawn(async move { fetch_one(&client, &task_ticker, yahoo, stooq).await }),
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

    // Trimmed real Yahoo chart response (ASML.AS, captured live): bars
    // are 08:00 UTC with gmtoffset +3600, so the last bar is the
    // 2026-12-11 (09:00 local) session.
    const SAMPLE_YAHOO_JSON: &str = r#"{"chart":{"result":[{"meta":{"currency":"EUR","symbol":"ASML.AS","exchangeName":"AMS","regularMarketPrice":1214.8,"gmtoffset":3600},"timestamp":[1796630400,1796716800,1796803200,1796889600,1796976000],"indicators":{"quote":[{"close":[1222.5999755859375,1223.0,1200.0,1185.0,1214.800048828125]}]}}],"error":null}}"#;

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
    fn parse_yahoo_takes_latest_close_and_gmtoffset_date() {
        // 1214.800048828125 rounds to 1214800049 micro; last timestamp
        // 1796976000 (2026-12-11T08:00Z) + 3600s stays 2026-12-11.
        assert_eq!(
            parse_yahoo_latest_close(SAMPLE_YAHOO_JSON),
            Some(("2026-12-11".to_string(), 1_214_800_049))
        );
    }

    #[test]
    fn parse_yahoo_skips_trailing_null_closes() {
        let json = r#"{"chart":{"result":[{"meta":{"gmtoffset":3600},"timestamp":[1796882400,1796968800,1797055200],"indicators":{"quote":[{"close":[182.40,184.05,null]}]}}],"error":null}}"#;
        // 1796968800 = 2026-12-11T06:00Z, +3600 stays 2026-12-11.
        assert_eq!(
            parse_yahoo_latest_close(json),
            Some(("2026-12-11".to_string(), 184_050_000))
        );
    }

    #[test]
    fn parse_yahoo_gmtoffset_can_shift_the_calendar_date() {
        // 2026-12-11T02:00Z at gmtoffset -18000 is still 2026-12-10 local.
        let west = r#"{"chart":{"result":[{"meta":{"gmtoffset":-18000},"timestamp":[1796954400],"indicators":{"quote":[{"close":[10.0]}]}}],"error":null}}"#;
        assert_eq!(
            parse_yahoo_latest_close(west),
            Some(("2026-12-10".to_string(), 10_000_000))
        );
        // 2026-12-10T23:30Z at gmtoffset +3600 is already 2026-12-11 local.
        let east = r#"{"chart":{"result":[{"meta":{"gmtoffset":3600},"timestamp":[1796945400],"indicators":{"quote":[{"close":[10.0]}]}}],"error":null}}"#;
        assert_eq!(
            parse_yahoo_latest_close(east),
            Some(("2026-12-11".to_string(), 10_000_000))
        );
    }

    #[test]
    fn parse_yahoo_rejects_error_all_null_and_non_json() {
        let err = r#"{"chart":{"result":null,"error":{"code":"Not Found","description":"No data found, symbol may be delisted"}}}"#;
        assert_eq!(parse_yahoo_latest_close(err), None);
        let all_null = r#"{"chart":{"result":[{"meta":{"gmtoffset":0},"timestamp":[1796999400],"indicators":{"quote":[{"close":[null]}]}}],"error":null}}"#;
        assert_eq!(parse_yahoo_latest_close(all_null), None);
        assert_eq!(
            parse_yahoo_latest_close("<!DOCTYPE html><html><body>verify</body></html>"),
            None
        );
        assert_eq!(parse_yahoo_latest_close(""), None);
        assert_eq!(parse_yahoo_latest_close(SAMPLE_CSV), None);
    }

    #[test]
    fn symbol_mapping_covers_whitelist_conventions() {
        assert_eq!(yahoo_symbol("ASML"), Some("ASML.AS"));
        assert_eq!(yahoo_symbol(" aapl "), Some("AAPL"));
        assert_eq!(yahoo_symbol("vwce"), Some("VWCE.DE"));
        assert_eq!(yahoo_symbol("SXR8"), Some("SXR8.DE"));
        assert_eq!(yahoo_symbol("VUSA"), Some("VUSA.DE"));
        assert_eq!(yahoo_symbol("SHEL"), Some("SHELL.AS"));
        assert_eq!(yahoo_symbol("ING"), Some("INGA.AS"));
        assert_eq!(yahoo_symbol("ASR"), Some("ASRNL.AS"));
        assert_eq!(yahoo_symbol("DSM"), Some("DSFIR.AS"));
        assert_eq!(yahoo_symbol("EXOR"), Some("EXO.AS"));
        // Stooq fallback symbols stay aligned per ticker.
        assert_eq!(stooq_symbol("ASML"), Some("asml.nl"));
        assert_eq!(stooq_symbol("AAPL"), Some("aapl.us"));
        assert_eq!(stooq_symbol("VWCE"), Some("vwce.de"));
        assert_eq!(SYMBOL_MAP.len(), 30);
    }

    #[test]
    fn symbol_mapping_rejects_non_whitelisted() {
        assert_eq!(yahoo_symbol("BRK.B"), None);
        assert_eq!(yahoo_symbol(""), None);
        assert_eq!(yahoo_symbol("ASML.AS"), None);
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
