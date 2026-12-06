//! Provider rate-limit parsing (Plan 2, T-B2).
//!
//! Mirrors `parseRateLimit` in `src/lib/ai-errors.ts` and runs the same
//! `shared/ai-spec/rate-limit-cases.json` fixtures.

use regex::Regex;
use serde::Deserialize;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateLimitInfo {
    /// "tpm" | "tpd" | "rpm" | "rpd" | "unknown"
    pub kind: String,
    pub limit: Option<u64>,
    pub used: Option<u64>,
    pub requested: Option<u64>,
    pub wait_ms: Option<u64>,
}

fn num(text: &str, pattern: &str) -> Option<u64> {
    Regex::new(pattern)
        .ok()
        .and_then(|re| re.captures(text))
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse().ok())
}

pub fn parse_wait_ms(text: &str) -> Option<u64> {
    let re = Regex::new(r"(?i)try again in\s+([0-9hms.\s]+)").ok()?;
    let raw = re.captures(text)?.get(1)?.as_str();
    let parts = Regex::new(r"(?i)(\d+(?:\.\d+)?)(ms|h|m|s)").ok()?;
    let mut total = 0f64;
    let mut found = false;
    for cap in parts.captures_iter(raw) {
        let n: f64 = cap.get(1)?.as_str().parse().ok()?;
        found = true;
        total += match &cap[2].to_lowercase()[..] {
            "ms" => n,
            "s" => n * 1000.0,
            "m" => n * 60_000.0,
            "h" => n * 3_600_000.0,
            _ => 0.0,
        };
    }
    found.then_some(total.round() as u64)
}

pub fn parse(text: &str) -> Option<RateLimitInfo> {
    let lower = text.to_lowercase();
    if !(lower.contains("rate limit")
        || lower.contains("tokens per minute")
        || lower.contains("tokens per day")
        || lower.contains("requests per minute")
        || lower.contains("requests per day")
        || lower.contains("resource_exhausted")
        || lower.contains("429"))
    {
        return None;
    }
    let kind = if lower.contains("tokens per minute") || lower.contains("(tpm)") {
        "tpm"
    } else if lower.contains("tokens per day") || lower.contains("(tpd)") {
        "tpd"
    } else if lower.contains("requests per minute") || lower.contains("(rpm)") {
        "rpm"
    } else if lower.contains("requests per day") || lower.contains("(rpd)") {
        "rpd"
    } else {
        "unknown"
    };
    Some(RateLimitInfo {
        kind: kind.to_string(),
        limit: num(text, r"(?i)limit[:\s]+(\d+)"),
        used: num(text, r"(?i)used[:\s]+(\d+)"),
        requested: num(text, r"(?i)requested[:\s]+(\d+)"),
        wait_ms: parse_wait_ms(text),
    })
}

/// Longest automatic wait; longer/day limits stop with a clear message.
pub const MAX_RATE_LIMIT_WAIT_MS: u64 = 90_000;
pub const RATE_LIMIT_DAILY_MESSAGE: &str =
    "Je dagelijkse limiet bij deze provider is bereikt. Probeer het later opnieuw of kies een ander model in de AI-instellingen.";
pub const RATE_LIMIT_WINDOW_MESSAGE: &str =
    "De tokenlimiet voor dit moment is bereikt. Wacht ongeveer een minuut en probeer het opnieuw, of kies een zuiniger model in de AI-instellingen.";

/// Stop message for a rate limit that should not be auto-retried: TPD/RPD are
/// daily limits, and TPM/RPM waits above the automatic ceiling are too long.
/// `None` means: wait and retry normally. Mirrors `rateLimitMessage` in TS.
pub fn limit_message(info: &RateLimitInfo) -> Option<&'static str> {
    let too_long = info.wait_ms.unwrap_or(0) > MAX_RATE_LIMIT_WAIT_MS;
    match info.kind.as_str() {
        "tpd" | "rpd" => Some(RATE_LIMIT_DAILY_MESSAGE),
        "tpm" | "rpm" if too_long => Some(RATE_LIMIT_WINDOW_MESSAGE),
        "unknown" if too_long => Some(RATE_LIMIT_DAILY_MESSAGE),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Expected {
        kind: String,
        limit: Option<u64>,
        used: Option<u64>,
        requested: Option<u64>,
        #[serde(rename = "waitMs")]
        wait_ms: Option<u64>,
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        text: String,
        expected: Expected,
    }

    #[derive(Deserialize)]
    struct Cases {
        cases: Vec<Case>,
    }

    #[test]
    fn limit_message_splits_window_and_daily_limits() {
        let window = RateLimitInfo {
            kind: "tpm".to_string(),
            limit: Some(8000),
            used: Some(9000),
            requested: Some(9500),
            wait_ms: Some(120_000),
        };
        assert_eq!(limit_message(&window), Some(RATE_LIMIT_WINDOW_MESSAGE));
        let short = RateLimitInfo {
            wait_ms: Some(35_000),
            ..window.clone()
        };
        assert_eq!(limit_message(&short), None);
        let daily = RateLimitInfo {
            kind: "tpd".to_string(),
            wait_ms: Some(1_000),
            ..window
        };
        assert_eq!(limit_message(&daily), Some(RATE_LIMIT_DAILY_MESSAGE));
        let unknown_long = RateLimitInfo {
            kind: "unknown".to_string(),
            wait_ms: Some(300_000),
            ..daily
        };
        assert_eq!(limit_message(&unknown_long), Some(RATE_LIMIT_DAILY_MESSAGE));
    }

    #[test]
    fn shared_rate_limit_cases_parse() {
        let cases: Cases = serde_json::from_str(include_str!(
            "../../../shared/ai-spec/rate-limit-cases.json"
        ))
        .expect("rate-limit-cases.json must parse");
        for c in cases.cases {
            let got = parse(&c.text).unwrap_or_else(|| panic!("{}: no parse", c.name));
            assert_eq!(got.kind, c.expected.kind, "{}: kind", c.name);
            assert_eq!(got.limit, c.expected.limit, "{}: limit", c.name);
            assert_eq!(got.used, c.expected.used, "{}: used", c.name);
            assert_eq!(got.requested, c.expected.requested, "{}: requested", c.name);
            assert_eq!(got.wait_ms, c.expected.wait_ms, "{}: waitMs", c.name);
        }
    }
}
