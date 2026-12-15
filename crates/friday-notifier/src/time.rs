//! Europe/Amsterdam date/time helpers and Magister date parsing.
//!
//! Mirrors `src-tauri/src/ai/time.rs` / `src/lib/ai-time.ts` with the same
//! small EU DST rule (last Sundays of March/October at 01:00 UTC); no
//! chrono-tz dependency and no reliance on the machine timezone for
//! "Amsterdam today/hour".

use chrono::{
    DateTime, Datelike, Duration, FixedOffset, Local, LocalResult, NaiveDateTime, TimeZone,
    Timelike, Utc, Weekday,
};

fn last_sunday(year: i32, month: u32) -> chrono::NaiveDate {
    let mut day = chrono::NaiveDate::from_ymd_opt(year, month + 1, 1)
        .and_then(|d| d.pred_opt())
        .unwrap_or_else(|| chrono::NaiveDate::from_ymd_opt(year, month, 1).unwrap());
    while day.weekday() != Weekday::Sun {
        day = match day.pred_opt() {
            Some(d) => d,
            None => break,
        };
    }
    day
}

pub fn amsterdam_offset(utc: DateTime<Utc>) -> FixedOffset {
    let year = utc.year();
    let start = last_sunday(year, 3)
        .and_hms_opt(1, 0, 0)
        .map(|n| n.and_utc())
        .unwrap_or_else(|| Utc.timestamp_opt(0, 0).single().unwrap());
    let end = last_sunday(year, 10)
        .and_hms_opt(1, 0, 0)
        .map(|n| n.and_utc())
        .unwrap_or_else(|| Utc.timestamp_opt(0, 0).single().unwrap());
    let seconds = if utc >= start && utc < end {
        2 * 60 * 60
    } else {
        60 * 60
    };
    FixedOffset::east_opt(seconds).unwrap_or_else(|| FixedOffset::east_opt(0).unwrap())
}

pub fn utc_from_ms(ms: i64) -> Option<DateTime<Utc>> {
    Utc.timestamp_millis_opt(ms).single()
}

/// Current wall time in Europe/Amsterdam for an epoch-ms instant.
pub fn amsterdam_local(now_ms: i64) -> Option<DateTime<FixedOffset>> {
    utc_from_ms(now_ms).map(|utc| utc.with_timezone(&amsterdam_offset(utc)))
}

pub fn today_amsterdam_ms(now_ms: i64) -> String {
    amsterdam_local(now_ms)
        .map(|local| local.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

pub fn amsterdam_hour(now_ms: i64) -> i64 {
    amsterdam_local(now_ms)
        .map(|local| local.hour() as i64)
        .unwrap_or(0)
}

pub fn add_days(date_str: &str, days: i64) -> String {
    let parsed = chrono::NaiveDate::parse_from_str(date_str, "%Y-%m-%d").ok();
    match parsed.and_then(|d| d.checked_add_signed(Duration::days(days))) {
        Some(d) => d.format("%Y-%m-%d").to_string(),
        None => date_str.to_string(),
    }
}

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn utc_iso_seconds(now_ms: i64) -> String {
    utc_from_ms(now_ms)
        .map(|utc| utc.format("%Y-%m-%dT%H:%M:%S").to_string())
        .unwrap_or_else(|| "1970-01-01T00:00:00".to_string())
}

/// Remove the first `\.\d+` occurrence, matching JS `.replace(/\.\d+/, "")`.
fn strip_first_fraction(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'.' && bytes[i + 1].is_ascii_digit() {
            let mut end = i + 1;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            let mut out = String::with_capacity(input.len() - (end - i));
            out.push_str(&input[..i]);
            out.push_str(&input[end..]);
            return out;
        }
        i += 1;
    }
    input.to_string()
}

/// Port of `parseMagisterDate`: drop fractional seconds, handle `Z` / `±HH:MM`
/// / `±HHMM` offsets as absolute instants, otherwise treat the wall time as
/// local system time (JS `new Date(y, mo-1, d, ...)` fallback). Never panics.
pub fn parse_magister_date(value: &str) -> Option<i64> {
    if value.is_empty() {
        return None;
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut s = strip_first_fraction(trimmed);
    if let Some(stripped) = s.strip_suffix('Z') {
        s = format!("{stripped}+00:00");
    }
    // Replace trailing ±HH:MM with ±HHMM (like JS regex).
    let bytes = s.as_bytes();
    if bytes.len() >= 6 {
        let n = bytes.len();
        if (bytes[n - 6] == b'+' || bytes[n - 6] == b'-')
            && bytes[n - 5].is_ascii_digit()
            && bytes[n - 4].is_ascii_digit()
            && bytes[n - 3] == b':'
            && bytes[n - 2].is_ascii_digit()
            && bytes[n - 1].is_ascii_digit()
        {
            let mut normalized = String::with_capacity(s.len() - 1);
            normalized.push_str(&s[..n - 3]);
            normalized.push_str(&s[n - 2..]);
            s = normalized;
        }
    }
    // Zone suffix ±HHMM?
    let bytes = s.as_bytes();
    let has_zone = bytes.len() >= 5
        && (bytes[bytes.len() - 5] == b'+' || bytes[bytes.len() - 5] == b'-')
        && bytes[bytes.len() - 4..].iter().all(|b| b.is_ascii_digit());
    if has_zone {
        let n = s.len();
        let sign = if bytes[n - 5] == b'-' { -1i64 } else { 1i64 };
        let hh: i64 = s[n - 4..n - 2].parse().ok()?;
        let mm: i64 = s[n - 2..].parse().ok()?;
        if hh > 23 || mm > 59 {
            return None;
        }
        let prefix = &s[..n - 5];
        let naive = NaiveDateTime::parse_from_str(prefix, "%Y-%m-%dT%H:%M:%S").ok()?;
        let offset = FixedOffset::east_opt((sign * (hh * 3600 + mm * 60)) as i32)?;
        let dt = offset.from_local_datetime(&naive).single()?;
        return Some(dt.timestamp_millis());
    }
    // Naive wall time: JS fallback uses the local system timezone.
    let naive = NaiveDateTime::parse_from_str(&s, "%Y-%m-%dT%H:%M:%S").ok()?;
    match Local.from_local_datetime(&naive) {
        LocalResult::Single(dt) => Some(dt.timestamp_millis()),
        LocalResult::Ambiguous(a, _b) => Some(a.timestamp_millis()),
        LocalResult::None => None,
    }
}

/// Night-sleep window check; wraps across midnight, start inclusive/end
/// exclusive, hours clamped to 0..=23 (exact port of notify-diff.ts).
pub fn is_night_sleep_active(
    enabled: bool,
    start_hour: i64,
    end_hour: i64,
    hour_of_day: i64,
) -> bool {
    if !enabled {
        return false;
    }
    let start = start_hour.clamp(0, 23);
    let end = end_hour.clamp(0, 23);
    if start <= end {
        hour_of_day >= start && hour_of_day < end
    } else {
        hour_of_day >= start || hour_of_day < end
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn amsterdam_day_boundary() {
        // 2026-12-05T23:05Z = 2026-12-06 00:05 Amsterdam (CET)
        assert_eq!(today_amsterdam_ms(1796511900000), "2026-12-06");
        assert_eq!(amsterdam_hour(1796511900000), 0);
        // summer CEST: 2026-06-15T22:30Z = 2026-06-16 00:30 Amsterdam
        assert_eq!(amsterdam_hour(1781562600000), 0);
    }

    #[test]
    fn parse_magister_dates() {
        assert_eq!(
            parse_magister_date("2026-12-06T17:00:00.0000000Z"),
            Some(1796576400000)
        );
        assert_eq!(
            parse_magister_date("2026-12-06T18:00:00+01:00"),
            Some(1796576400000)
        );
        assert_eq!(parse_magister_date("nope"), None);
        assert_eq!(parse_magister_date(""), None);
    }

    #[test]
    fn night_sleep_wraps() {
        for hour in [22, 23, 0, 3, 6] {
            assert!(is_night_sleep_active(true, 22, 7, hour));
        }
        for hour in [7, 12, 21] {
            assert!(!is_night_sleep_active(true, 22, 7, hour));
        }
        assert!(!is_night_sleep_active(false, 22, 7, 23));
        assert!(is_night_sleep_active(true, 8, 17, 9));
        assert!(!is_night_sleep_active(true, 8, 17, 18));
    }
}
