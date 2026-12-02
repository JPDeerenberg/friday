//! Argument repair before a tool call executes (Phase 3, T3.7).
//!
//! Mirrors `src/lib/ai-args.ts`: coerce scalars from the schema, normalize
//! Dutch dates/times (Amsterdam) and repair misspelled tool names.

use chrono::{Datelike, NaiveDate};
use serde_json::{Map, Value};

use crate::ai::time;

fn pad(n: u32) -> String {
    format!("{n:02}")
}

fn valid_date(s: &str) -> Option<String> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .ok()
        .map(|d| format!("{}-{}-{}", d.year(), pad(d.month()), pad(d.day())))
}

fn month_number(name: &str) -> Option<u32> {
    Some(match name {
        "jan" | "januari" => 1,
        "feb" | "februari" => 2,
        "mrt" | "maart" | "mar" => 3,
        "apr" | "april" => 4,
        "mei" | "may" => 5,
        "jun" | "juni" => 6,
        "jul" | "juli" => 7,
        "aug" | "augustus" => 8,
        "sep" | "sept" | "september" => 9,
        "okt" | "oktober" | "oct" => 10,
        "nov" | "november" => 11,
        "dec" | "december" => 12,
        _ => return None,
    })
}

pub fn parse_date_input(value: &str, today: &str) -> Option<String> {
    let s = value.trim().to_lowercase();
    if let Some(iso) = valid_date(&s) {
        return Some(iso);
    }
    let parts: Vec<&str> = s.split(['-', '/']).collect();
    if parts.len() == 3 && parts[2].len() == 4 {
        if let (Ok(d), Ok(m)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>()) {
            if let Some(iso) = valid_date(&format!("{}-{}-{}", parts[2], pad(m), pad(d))) {
                return Some(iso);
            }
        }
    }
    match s.as_str() {
        "vandaag" | "today" => return Some(today.to_string()),
        "morgen" | "tomorrow" => return Some(time::add_days(today, 1)),
        "overmorgen" => return Some(time::add_days(today, 2)),
        "gisteren" | "yesterday" => return Some(time::add_days(today, -1)),
        _ => {}
    }
    let weekdays = [
        "maandag",
        "dinsdag",
        "woensdag",
        "donderdag",
        "vrijdag",
        "zaterdag",
        "zondag",
    ];
    if let Some(pos) = weekdays.iter().position(|w| *w == s) {
        let target = pos as i64 + 1;
        let current = time::weekday_index(today) as i64;
        let mut delta = (target - current + 7) % 7;
        if delta == 0 {
            delta = 7;
        }
        return Some(time::add_days(today, delta));
    }
    // "1 dec" / "1 december 2027"
    let words: Vec<&str> = s.split_whitespace().collect();
    if words.len() == 2 || words.len() == 3 {
        if let (Ok(day), Some(month)) = (words[0].parse::<u32>(), month_number(words[1])) {
            let mut year: i32 = words
                .get(2)
                .and_then(|y| y.parse().ok())
                .unwrap_or_else(|| today[0..4].parse().unwrap_or(2026));
            let mut iso = format!("{year}-{}-{}", pad(month), pad(day));
            if valid_date(&iso).is_none() {
                return None;
            }
            if words.len() == 2 && iso.as_str() < today {
                year += 1;
                iso = format!("{year}-{}-{}", pad(month), pad(day));
            }
            return Some(iso);
        }
    }
    None
}

pub fn parse_time_input(value: &str) -> Option<String> {
    let s = value.trim().to_lowercase();
    if let Some((h, m)) = s.split_once([':', '.', 'u']) {
        if let (Ok(h), Ok(m)) = (h.parse::<u32>(), m.parse::<u32>()) {
            if h <= 23 && m <= 59 {
                return Some(format!("{}:{}", pad(h), pad(m)));
            }
        }
    }
    // 16u / 16 uur / "4 uur 's middags"
    let head = s.split_whitespace().next()?;
    let hour_part = head.trim_end_matches('u').trim_end_matches("uur");
    if head.ends_with('u') || s.contains("uur") {
        if let Ok(mut h) = hour_part.parse::<u32>() {
            if s.contains("middag") || s.contains("avond") || s.contains("pm") {
                if h < 12 {
                    h += 12;
                }
            }
            if (s.contains("ochtend") || s.contains("nacht") || s.contains("am")) && h == 12 {
                h = 0;
            }
            if h <= 23 {
                return Some(format!("{}:00", pad(h)));
            }
        }
    }
    None
}

fn coerce(value: &Value, schema: Option<&Value>) -> Value {
    let ty = schema
        .and_then(|s| s.get("type"))
        .and_then(|t| t.as_str())
        .unwrap_or("");
    if let Some(raw) = value.as_str() {
        let s = raw.trim();
        match ty {
            "integer" => {
                if let Ok(n) = s.parse::<i64>() {
                    return serde_json::json!(n);
                }
            }
            "number" => {
                if let Ok(n) = s.replace(',', ".").parse::<f64>() {
                    return serde_json::json!(n);
                }
            }
            "boolean" => {
                if s.eq_ignore_ascii_case("true") || s.eq_ignore_ascii_case("ja") || s == "1" {
                    return Value::Bool(true);
                }
                if s.eq_ignore_ascii_case("false") || s.eq_ignore_ascii_case("nee") || s == "0" {
                    return Value::Bool(false);
                }
            }
            "array" | "object" => {
                if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                    return parsed;
                }
            }
            _ => {}
        }
        if let Some(opts) = schema
            .and_then(|s| s.get("enum"))
            .and_then(|e| e.as_array())
        {
            if let Some(hit) = opts.iter().find(|o| {
                o.as_str()
                    .map(|v| v.eq_ignore_ascii_case(s))
                    .unwrap_or(false)
            }) {
                return hit.clone();
            }
        }
        return Value::String(s.to_string());
    }
    value.clone()
}

/// Repair scalar types, dates and times based on the tool's JSON schema.
pub fn repair_args(args: &Value, schema: &Value) -> Value {
    let Some(obj) = args.as_object() else {
        return args.clone();
    };
    let today = time::today_amsterdam();
    let props = schema.get("properties").and_then(|p| p.as_object());
    let mut out = Map::new();
    for (key, raw) in obj {
        let prop = props.and_then(|p| p.get(key));
        let mut value = coerce(raw, prop);
        if let Some(text) = value.as_str() {
            let lower = key.to_lowercase();
            let is_date = matches!(
                lower.as_str(),
                "date" | "datum" | "start" | "end" | "eind" | "van" | "tot" | "deadline"
            );
            let is_time = matches!(
                lower.as_str(),
                "time" | "tijd" | "starttijd" | "eindtijd" | "when"
            );
            if is_date {
                if let Some(parsed) = parse_date_input(text, &today) {
                    value = Value::String(parsed);
                }
            } else if is_time {
                if let Some(parsed) = parse_time_input(text) {
                    value = Value::String(parsed);
                }
            }
        }
        out.insert(key.clone(), value);
    }
    Value::Object(out)
}

fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut dp: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut prev = dp[0];
        dp[0] = i;
        for j in 1..=b.len() {
            let tmp = dp[j];
            dp[j] = (dp[j] + 1)
                .min(dp[j - 1] + 1)
                .min(prev + if a[i - 1] == b[j - 1] { 0 } else { 1 });
            prev = tmp;
        }
    }
    dp[b.len()]
}

/// Fix `get_calender_events` → `get_calendar_events` (distance ≤ 2).
pub fn resolve_tool_name(name: &str, known: &[&str]) -> Option<String> {
    let lowered = name.to_lowercase();
    if let Some(exact) = known.iter().find(|k| k.to_lowercase() == lowered) {
        return Some((*exact).to_string());
    }
    let mut best: Option<&str> = None;
    let mut best_dist = 3;
    for candidate in known {
        let d = edit_distance(&lowered, &candidate.to_lowercase());
        if d < best_dist {
            best = Some(candidate);
            best_dist = d;
        }
    }
    if best_dist <= 2 {
        best.map(|s| s.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_and_relative_days() {
        let today = "2026-12-01";
        assert_eq!(
            parse_date_input("01-12-2026", today).as_deref(),
            Some("2026-12-01")
        );
        assert_eq!(
            parse_date_input("morgen", today).as_deref(),
            Some("2026-12-02")
        );
        assert_eq!(
            parse_date_input("maandag", today).as_deref(),
            Some("2026-12-07")
        );
        assert_eq!(
            parse_date_input("1 jan", today).as_deref(),
            Some("2027-01-01")
        );
    }

    #[test]
    fn times_and_scalars() {
        assert_eq!(parse_time_input("16u").as_deref(), Some("16:00"));
        assert_eq!(
            parse_time_input("4 uur 's middags").as_deref(),
            Some("16:00")
        );
        let schema = serde_json::json!({
            "properties": { "limit": {"type":"integer"}, "date": {"type":"string"} }
        });
        let out = repair_args(&serde_json::json!({"limit":"5","date":"morgen"}), &schema);
        assert_eq!(out["limit"], serde_json::json!(5));
        assert_eq!(out["date"].as_str().unwrap().len(), 10);
    }

    #[test]
    fn fuzzy_names() {
        let known = ["get_calendar_events", "get_assignments"];
        assert_eq!(
            resolve_tool_name("get_calender_events", &known).as_deref(),
            Some("get_calendar_events")
        );
        assert!(resolve_tool_name("send_email", &known).is_none());
    }
}
