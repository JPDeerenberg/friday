//! Live end-of-day quotes for the Beurs paper-trading game (Spellen),
//! primarily via Yahoo Finance's chart API:
//! `https://query1.finance.yahoo.com/v8/finance/chart/<symbol>?range=5d&interval=1d`
//! (fallback host `query2.finance.yahoo.com` on 429/5xx/network errors).
//! The latest non-null close becomes `closeMicro = round(close * 1e6)`
//! (see `src/lib/stocks.ts`); its date is the bar timestamp shifted by
//! the response's `gmtoffset` (exchange-local trading day). Stooq's
//! daily CSV feed (`https://stooq.com/q/d/l/?s=<symbol>&i=d`) is kept
//! only as a best-effort fallback when Yahoo yields nothing — Stooq
//! currently bot-walls many IPs with a JS proof-of-work page, which the
//! CSV parser correctly reads as "no data".
//!
//! Why a direct reqwest client instead of `MagisterClient`: that client is
//! auth-scoped — it owns the Magister token lifecycle, endpoint pinning and
//! the serialized refresh lock (see `client.rs`), and must never be reused
//! for unrelated hosts. CSP applies to the webview, not to native Rust
//! HTTP. The URL here is still fully fixed: the hosts are literals and the
//! symbol comes only from the compile-time whitelist table below, never
//! from caller input — callers can only pick tickers, not URLs.
//!
//! KEEP IN SYNC: the table and parsers mirror
//! `crates/web-api/src/quotes.rs` and the ticker list mirrors
//! `STOCK_WHITELIST` in `src/lib/stocks.ts`. Update all three places
//! together.

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// Friday ticker → (Yahoo Finance symbol, Stooq fallback symbol). Yahoo:
/// US plain (`AAPL`); Euronext Amsterdam `<ticker>.AS` (e.g. `ASML.AS`);
/// UCITS ETFs Xetra lines (`VWCE.DE`, `SXR8.DE`, `VUSA.DE`); `DSM`
/// (DSM-Firmenich) → `DSFIR.AS`. A wrong or delisted symbol yields a
/// per-symbol error and the UI falls back to manual entry. US closes are
/// USD numbers reused as-is per the Wave-1 paper-trading spec (no FX
/// conversion).
const SYMBOL_MAP: &[(&str, &str, &str)] = &[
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
fn yahoo_symbol(ticker: &str) -> Option<&'static str> {
    let normalized = normalize(ticker);
    SYMBOL_MAP
        .iter()
        .find(|(known, _, _)| *known == normalized)
        .map(|(_, yahoo, _)| *yahoo)
}

/// Stooq symbol for a Friday ticker (any case/whitespace), if whitelisted.
fn stooq_symbol(ticker: &str) -> Option<&'static str> {
    let normalized = normalize(ticker);
    SYMBOL_MAP
        .iter()
        .find(|(known, _, _)| *known == normalized)
        .map(|(_, _, stooq)| *stooq)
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
fn parse_yahoo_latest_close(body: &str) -> Option<(String, i64)> {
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

/// Shared quotes client: bundled-root TLS via `crate::tls`, 10s total
/// timeout, browser-like User-Agent (Yahoo bot-walls non-browser agents
/// sooner; also set per-request in `fetch_yahoo_latest`). Built once per
/// process.
fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::tls::client_builder()
            .timeout(Duration::from_secs(10))
            .user_agent(BROWSER_USER_AGENT)
            .build()
            .expect("quotes http client build")
    })
}

/// Fetch one symbol's latest close from Yahoo Finance. Hosts are tried in
/// order: the fallback host is used only on 429/5xx/network errors (a 404
/// means the symbol itself is wrong, so asking the mirror host cannot
/// help). The URL hosts and symbol are compile-time constants (see
/// `SYMBOL_MAP`); failures become short Dutch messages (no upstream body
/// is ever surfaced).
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
) -> Result<StockQuoteOut, String> {
    let (date, close_micro) = match fetch_yahoo_latest(client, yahoo).await {
        Ok(latest) => latest,
        Err(yahoo_error) => match fetch_stooq_latest(client, stooq).await {
            Ok(latest) => latest,
            Err(_) => return Err(yahoo_error),
        },
    };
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
        if yahoo_symbol(&ticker).is_some() {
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
        let yahoo = yahoo_symbol(&ticker).expect("validated above");
        let stooq = stooq_symbol(&ticker).expect("validated above");
        let task_ticker = ticker.clone();
        handles.push((
            ticker,
            tokio::spawn(async move { fetch_one(client, &task_ticker, yahoo, stooq).await }),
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
    fn parse_latest_close_rejects_bot_check_html_and_na_rows() {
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
}
