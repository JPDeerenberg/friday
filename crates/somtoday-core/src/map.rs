//! Stage 5 mappers: Somtoday REST payloads → Friday target JSON shapes.
//!
//! Every public `map_*` function returns `serde_json::Value` already in the
//! shapes documented in `src/lib/types.ts` (exact field names: PascalCase for
//! calendar/grades/assignments/account, camelCase for messages, snake_case for
//! schoolyears). The `_with_health` variants additionally return a
//! [`MapperHealth`] summary (received/mapped/dropped counts and empty target
//! fields) that Stage 4 probe reports and Stage 6 can surface.
//!
//! Rules from `fixes/SOMTODAY_INTEGRATION_PLAN_v5.md` (§7 Stage 5):
//! - synthetic fixtures only; missing/unknown fields never panic or drop a
//!   record — the record is kept, the field is left empty/default and counted;
//! - timetable `Id` is a stable positive FNV-1a hash of `uniqueIdentifier`
//!   truncated below 2^53 (never 0); other entities use Somtoday link ids when
//!   present and the same deterministic hash over the full record otherwise;
//! - dates are Amsterdam wall-clock ISO-8601 with explicit numeric offset
//!   (`yyyy-MM-ddTHH:mm:ss+01:00`/`+02:00`), matching Friday's `ai/time.rs`
//!   format and avoiding UTC day slicing; date-only fields (`Schoolyear.begin`,
//!   `einde`, placement dates) are `yyyy-MM-dd`;
//! - text rendered via `{@html}` (`Inhoud`, message `inhoud`, assignment
//!   `Omschrijving`) is stripped to plain text and HTML-escaped; plain title
//!   fields are stripped to plain text without escaping;
//! - read-only: nothing here posts, marks read, or mutates upstream state.
//!
//! Evidence for every field/status mapping lives in
//! `SOMTODAY_EVIDENCE_STAGE5.md` (with `somtoday-refs/...:line` references).

use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Weekday};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Largest integer that survives a JavaScript `number` exactly (2^53 - 1).
pub const MAX_SAFE_ID: i64 = (1_i64 << 53) - 1;

const AMSTERDAM_OFFSET_WINTER: i32 = 60 * 60;
const AMSTERDAM_OFFSET_SUMMER: i32 = 2 * 60 * 60;

/// Mapping quality counters for one mapper call. Contains no raw values.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MapperHealth {
    /// Logical mapper name (e.g. `"calendar_events"`).
    pub mapper: String,
    /// Input records/items seen.
    pub received: usize,
    /// Records that produced a target value.
    pub mapped: usize,
    /// Non-object/malformed or deliberately skipped records.
    pub dropped: usize,
    /// Target field name → count of records where it was left null/empty/default
    /// because the source field was missing, null, or unusable.
    pub empty_fields: BTreeMap<String, usize>,
}

impl MapperHealth {
    pub fn new(mapper: &str) -> Self {
        Self {
            mapper: mapper.to_string(),
            received: 0,
            mapped: 0,
            dropped: 0,
            empty_fields: BTreeMap::new(),
        }
    }

    /// Record one record whose target field was left empty/default.
    pub fn note_empty(&mut self, field: &str) {
        *self.empty_fields.entry(field.to_string()).or_insert(0) += 1;
    }

    /// Merge a nested mapper's empty-field counters.
    fn merge_empty(&mut self, other: &MapperHealth) {
        for (key, count) in &other.empty_fields {
            *self.empty_fields.entry(key.clone()).or_insert(0) += *count;
        }
    }

    /// Empty target field names sorted, matching the probe report's
    /// `empty_target_fields` list shape.
    pub fn empty_target_fields(&self) -> Vec<String> {
        self.empty_fields.keys().cloned().collect()
    }
}

/// Result of a health-reporting mapper.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MapperOutcome<T> {
    pub value: T,
    pub health: MapperHealth,
}

impl<T> MapperOutcome<T> {
    pub fn new(value: T, health: MapperHealth) -> Self {
        Self { value, health }
    }

    pub fn into_value(self) -> T {
        self.value
    }
}

// ---------------------------------------------------------------------------
// Stable ids
// ---------------------------------------------------------------------------

/// Deterministic positive numeric id below 2^53.
///
/// Algorithm: 64-bit FNV-1a over the UTF-8 key, masked to 53 bits; zero maps
/// to 1. Stable across processes/platforms and safe as a JS number. Used for
/// timetable `uniqueIdentifier`, schoolyear placement UUIDs, and as the
/// fallback when a Somtoday record has no numeric link id.
pub fn stable_id(key: &str) -> i64 {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = FNV_OFFSET;
    for byte in key.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    let id = (hash & (MAX_SAFE_ID as u64)) as i64;
    if id == 0 {
        1
    } else {
        id
    }
}

fn fallback_record_id(prefix: &str, raw: &Value) -> i64 {
    stable_id(&format!("{prefix}:{raw}"))
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

fn get<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object()?.get(key).filter(|v| !v.is_null())
}

fn get_any<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    let obj = value.as_object()?;
    keys.iter()
        .find_map(|key| obj.get(*key).filter(|v| !v.is_null()))
}

fn get_path<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for key in path {
        current = current.as_object()?.get(*key)?;
    }
    if current.is_null() {
        None
    } else {
        Some(current)
    }
}

fn value_text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn str_at(value: &Value, keys: &[&str]) -> Option<String> {
    get_any(value, keys).and_then(value_text)
}

fn str_path(value: &Value, path: &[&str]) -> Option<String> {
    get_path(value, path).and_then(value_text)
}

fn as_i64_value(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => n.as_i64().or_else(|| {
            n.as_f64()
                .filter(|f| f.fract() == 0.0 && f.is_finite())
                .map(|f| f as i64)
        }),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn as_f64_value(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()),
        Value::String(s) => {
            let trimmed = s.trim().replace(',', ".");
            if trimmed.is_empty() {
                None
            } else {
                trimmed.parse::<f64>().ok().filter(|f| f.is_finite())
            }
        }
        _ => None,
    }
}

fn i64_at(value: &Value, keys: &[&str]) -> Option<i64> {
    get_any(value, keys).and_then(as_i64_value)
}

fn f64_at(value: &Value, keys: &[&str]) -> Option<f64> {
    get_any(value, keys).and_then(as_f64_value)
}

fn bool_at(value: &Value, keys: &[&str]) -> Option<bool> {
    get_any(value, keys).and_then(|v| v.as_bool())
}

/// Extract a numeric id from a record's `links` array (self link first, then
/// any link carrying a numeric/string id, e.g. messages' `koppeling` link).
pub fn link_id(value: &Value) -> Option<i64> {
    let links = value
        .as_object()
        .and_then(|obj| obj.get("links").or_else(|| obj.get("Links")))
        .and_then(Value::as_array)?;
    let mut fallback = None;
    for link in links {
        let Some(obj) = link.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .or_else(|| obj.get("Id"))
            .and_then(as_i64_value)
            .filter(|id| *id > 0);
        let Some(id) = id else { continue };
        let rel = obj
            .get("rel")
            .or_else(|| obj.get("Rel"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        if rel == "self" {
            return Some(if id <= MAX_SAFE_ID {
                id
            } else {
                stable_id(&id.to_string())
            });
        }
        if fallback.is_none() {
            fallback = Some(if id <= MAX_SAFE_ID {
                id
            } else {
                stable_id(&id.to_string())
            });
        }
    }
    fallback
}

fn message_link_id(value: &Value) -> Option<i64> {
    link_id(value)
}

/// Normalize an API list wrapper (`array`, `{items}`, `{Items}`) to references.
fn list_items(raw: &Value) -> Option<Vec<&Value>> {
    if let Some(arr) = raw.as_array() {
        return Some(arr.iter().collect());
    }
    let obj = raw.as_object()?;
    for key in ["items", "Items", "resultaten", "Resultaten", "value"] {
        if let Some(arr) = obj.get(key).and_then(Value::as_array) {
            return Some(arr.iter().collect());
        }
    }
    None
}

fn is_single_object_with(raw: &Value, keys: &[&str]) -> bool {
    raw.as_object()
        .map(|obj| keys.iter().any(|key| obj.contains_key(*key)))
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Text sanitization
// ---------------------------------------------------------------------------

fn is_skip_tag(tag: &str) -> bool {
    matches!(
        tag,
        "script" | "style" | "iframe" | "object" | "embed" | "form" | "noscript"
    )
}

fn tag_name(raw_tag: &str) -> String {
    raw_tag
        .trim()
        .trim_start_matches('/')
        .split(|c: char| c.is_whitespace() || c == '>')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn decode_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '&' {
            let mut end = i + 1;
            while end < chars.len()
                && end - i <= 12
                && chars[end] != ';'
                && !chars[end].is_whitespace()
            {
                end += 1;
            }
            if end < chars.len() && chars[end] == ';' && end > i + 1 {
                let entity: String = chars[i + 1..end].iter().collect();
                let decoded: Option<String> = match entity.as_str() {
                    "amp" => Some("&".into()),
                    "lt" => Some("<".into()),
                    "gt" => Some(">".into()),
                    "quot" => Some("\"".into()),
                    "apos" | "#39" => Some("'".into()),
                    "nbsp" => Some(" ".into()),
                    _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                        u32::from_str_radix(&entity[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                            .map(|c| c.to_string())
                    }
                    _ if entity.starts_with('#') => entity[1..]
                        .parse::<u32>()
                        .ok()
                        .and_then(char::from_u32)
                        .map(|c| c.to_string()),
                    _ => None,
                };
                if let Some(text) = decoded {
                    out.push_str(&text);
                    i = end + 1;
                    continue;
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn html_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
    out
}

/// Strip HTML tags (including contents of script/style/iframe/object/form),
/// decode entities, collapse whitespace; no HTML escaping. Suitable for fields
/// rendered as text (`titel`, `omschrijving`, `onderwerp`, `naam`).
pub fn plain_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<' {
            if let Some(close_rel) = chars[i + 1..].iter().position(|c| *c == '>') {
                let close = i + 1 + close_rel;
                let raw_tag: String = chars[i + 1..close].iter().collect();
                let name = tag_name(&raw_tag);
                if is_skip_tag(&name) {
                    // Skip through the matching closing tag when present.
                    let closing = format!("</{name}");
                    let lower: String = chars[close + 1..]
                        .iter()
                        .collect::<String>()
                        .to_ascii_lowercase();
                    if let Some(found) = lower.find(&closing) {
                        let skip_until = close + 1 + found;
                        if let Some(end_rel) = chars[skip_until..].iter().position(|c| *c == '>') {
                            i = skip_until + end_rel + 1;
                            out.push(' ');
                            continue;
                        }
                        i = chars.len();
                        continue;
                    }
                    i = chars.len();
                    continue;
                }
                match name.as_str() {
                    "br" | "hr" => out.push('\n'),
                    "p" | "div" | "li" | "ul" | "ol" | "tr" | "h1" | "h2" | "h3" | "h4" | "h5"
                    | "h6" | "blockquote" | "pre" => out.push('\n'),
                    _ => {}
                }
                i = close + 1;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    let decoded = decode_entities(&out);
    // Normalize whitespace while keeping paragraph newlines.
    let mut lines: Vec<String> = decoded
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect();
    while lines.first().map(|l| l.is_empty()).unwrap_or(false) {
        lines.remove(0);
    }
    while lines.last().map(|l| l.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    lines.join("\n").trim().to_string()
}

fn clean_plain(value: &Value) -> Option<String> {
    let text = value_text(value)?;
    let cleaned = plain_text(&text);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn clean_field(raw: &Value, keys: &[&str]) -> Option<String> {
    get_any(raw, keys).and_then(clean_plain)
}

/// Safe HTML text for fields rendered through `{@html}`: strip tags, decode
/// entities, escape `& < > "` so no markup from the source can survive.
pub fn safe_html_text(input: &str) -> String {
    html_escape(&plain_text(input))
}

fn safe_html_field(raw: &Value, keys: &[&str]) -> Option<String> {
    let text = get_any(raw, keys).and_then(value_text)?;
    let safe = safe_html_text(&text);
    if safe.is_empty() {
        None
    } else {
        Some(safe)
    }
}

// ---------------------------------------------------------------------------
// Amsterdam date/time formatting
// ---------------------------------------------------------------------------

fn last_sunday(year: i32, month: u32) -> NaiveDate {
    let mut day = NaiveDate::from_ymd_opt(year, month + 1, 1)
        .expect("valid month")
        .pred_opt()
        .expect("valid day");
    while day.weekday() != Weekday::Sun {
        day = day.pred_opt().expect("valid day");
    }
    day
}

fn amsterdam_offset_utc(utc: NaiveDateTime) -> i32 {
    let year = utc.year();
    let start = last_sunday(year, 3)
        .and_hms_opt(1, 0, 0)
        .expect("valid DST start");
    let end = last_sunday(year, 10)
        .and_hms_opt(1, 0, 0)
        .expect("valid DST end");
    if utc >= start && utc < end {
        AMSTERDAM_OFFSET_SUMMER
    } else {
        AMSTERDAM_OFFSET_WINTER
    }
}

/// Offset for a naive Amsterdam wall-clock time. Gap → +02:00, overlap → +01:00
/// (deterministic fallbacks, never panic).
fn amsterdam_offset_local(naive: NaiveDateTime) -> i32 {
    let mut found: Vec<i32> = Vec::new();
    for offset in [AMSTERDAM_OFFSET_WINTER, AMSTERDAM_OFFSET_SUMMER] {
        let Some(utc_naive) = naive.checked_sub_signed(Duration::seconds(offset as i64)) else {
            continue;
        };
        if amsterdam_offset_utc(utc_naive) == offset {
            found.push(offset);
        }
    }
    if found.contains(&AMSTERDAM_OFFSET_WINTER) {
        AMSTERDAM_OFFSET_WINTER
    } else if found.contains(&AMSTERDAM_OFFSET_SUMMER) {
        AMSTERDAM_OFFSET_SUMMER
    } else {
        AMSTERDAM_OFFSET_SUMMER
    }
}

fn format_offset(offset_seconds: i32) -> &'static str {
    if offset_seconds >= 0 {
        if offset_seconds == 7200 {
            "+02:00"
        } else {
            "+01:00"
        }
    } else {
        "+00:00"
    }
}

fn strip_fraction(input: &str) -> String {
    if let Some(dot) = input.find('.') {
        let after = &input[dot + 1..];
        let digits = after.chars().take_while(|c| c.is_ascii_digit()).count();
        if digits > 0 {
            let mut out = String::with_capacity(input.len());
            out.push_str(&input[..dot]);
            out.push_str(&after[digits..]);
            return out;
        }
    }
    input.to_string()
}

fn parse_naive(input: &str) -> Option<NaiveDateTime> {
    let trimmed = strip_fraction(input.trim());
    let trimmed_lower = trimmed
        .strip_suffix('z')
        .or_else(|| trimmed.strip_suffix('Z'))
        .map(|s| format!("{s}+00:00"));
    let candidate = trimmed_lower.as_deref().unwrap_or(trimmed.as_str());
    let formats = [
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%d",
    ];
    for fmt in formats {
        if let Ok(dt) = NaiveDateTime::parse_from_str(candidate, fmt) {
            return Some(dt);
        }
        if let Ok(date) = NaiveDate::parse_from_str(candidate, fmt) {
            return date.and_hms_opt(0, 0, 0);
        }
    }
    None
}

fn parse_absolute(input: &str) -> Option<NaiveDateTime> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Normalise lowercase z and fractional seconds for chrono.
    let trimmed = strip_fraction(trimmed);
    let normalised = if let Some(stripped) = trimmed.strip_suffix('z') {
        format!("{stripped}Z")
    } else {
        trimmed
    };
    DateTime::parse_from_rfc3339(&normalised)
        .ok()
        .map(|dt| dt.with_timezone(&chrono::Utc).naive_utc())
}

fn format_amsterdam_from_utc(utc: NaiveDateTime) -> String {
    let offset = amsterdam_offset_utc(utc);
    let local = utc + Duration::seconds(offset as i64);
    format!(
        "{}T{}{}",
        local.format("%Y-%m-%d"),
        local.format("%H:%M:%S"),
        format_offset(offset)
    )
}

fn format_naive_amsterdam(naive: NaiveDateTime) -> String {
    let offset = amsterdam_offset_local(naive);
    format!(
        "{}T{}{}",
        naive.format("%Y-%m-%d"),
        naive.format("%H:%M:%S"),
        format_offset(offset)
    )
}

/// Format a Somtoday timestamp/date as Amsterdam-local ISO-8601 with offset.
///
/// - explicit offset/`Z` input is converted to the Amsterdam wall clock at
///   that instant (`2026-09-07T08:30:00.000+02:00` → `2026-09-07T08:30:00+02:00`);
/// - offset-less timestamps are Amsterdam wall-clock (`2026-11-07T22:20:13` →
///   `2026-11-07T22:20:13+01:00`);
/// - date-only input becomes midnight Amsterdam (`+01:00`/`+02:00`);
/// - unparseable/empty returns `None` (caller counts an empty target field).
pub fn format_amsterdam_datetime(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(utc) = parse_absolute(trimmed) {
        return Some(format_amsterdam_from_utc(utc));
    }
    parse_naive(trimmed).map(format_naive_amsterdam)
}

/// Extract/convert a calendar date as `yyyy-MM-dd` (never UTC-sliced).
pub fn format_ymd(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && trimmed[..10].chars().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                c == '-'
            } else {
                c.is_ascii_digit()
            }
        })
    {
        if NaiveDate::parse_from_str(&trimmed[..10], "%Y-%m-%d").is_ok() {
            return Some(trimmed[..10].to_string());
        }
    }
    if let Some(utc) = parse_absolute(trimmed) {
        let offset = amsterdam_offset_utc(utc);
        let local = utc + Duration::seconds(offset as i64);
        return Some(local.format("%Y-%m-%d").to_string());
    }
    parse_naive(trimmed).map(|dt| dt.format("%Y-%m-%d").to_string())
}

fn date_at(value: &Value, keys: &[&str]) -> Option<String> {
    get_any(value, keys)
        .and_then(value_text)
        .and_then(|s| format_ymd(&s))
}

fn timestamp_key(input: &str) -> Option<i64> {
    let trimmed = input.trim();
    if let Some(utc) = parse_absolute(trimmed) {
        return Some(utc.and_utc().timestamp());
    }
    let naive = parse_naive(trimmed)?;
    let offset = amsterdam_offset_local(naive);
    let utc = naive.checked_sub_signed(Duration::seconds(offset as i64))?;
    Some(utc.and_utc().timestamp())
}

// ---------------------------------------------------------------------------
// Small shared mappers
// ---------------------------------------------------------------------------

fn map_link_list(raw: Option<&Value>) -> Option<Vec<Value>> {
    let arr = raw?.as_array()?;
    let mut out = Vec::new();
    for link in arr {
        let Some(obj) = link.as_object() else {
            continue;
        };
        let rel = obj
            .get("rel")
            .or_else(|| obj.get("Rel"))
            .and_then(Value::as_str)
            .map(capitalize_rel);
        let href = obj
            .get("href")
            .or_else(|| obj.get("Href"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let (Some(rel), Some(href)) = (rel, href) else {
            continue;
        };
        out.push(json!({"Rel": rel, "Href": href}));
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn capitalize_rel(rel: &str) -> String {
    let mut chars = rel.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

fn self_link_href(raw: &Value) -> Option<String> {
    let links = raw
        .as_object()?
        .get("links")
        .or_else(|| raw.get("Links"))?
        .as_array()?;
    for link in links {
        let obj = link.as_object()?;
        let rel = obj
            .get("rel")
            .or_else(|| obj.get("Rel"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if rel.eq_ignore_ascii_case("self") {
            return obj
                .get("href")
                .or_else(|| obj.get("Href"))
                .and_then(Value::as_str)
                .map(str::to_string);
        }
    }
    None
}

fn map_docent_list(raw: &Value) -> Option<Vec<Value>> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen = BTreeSet::new();
    let push = |out: &mut Vec<Value>,
                seen: &mut BTreeSet<String>,
                id: i64,
                naam: Option<String>,
                code: Option<String>| {
        let key = format!("{id}|{}", naam.clone().unwrap_or_default());
        if seen.insert(key) {
            out.push(json!({
                "Id": id,
                "Naam": naam,
                "Docentcode": code,
            }));
        }
    };

    if let Some(arr) = get_any(raw, &["docenten"]).and_then(Value::as_array) {
        for item in arr {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let naam = obj
                .get("naam")
                .or_else(|| obj.get("Naam"))
                .and_then(clean_plain)
                .or_else(|| obj.get("afkorting").and_then(clean_plain))
                .or_else(|| obj.get("docentcode").and_then(clean_plain));
            let code = obj
                .get("afkorting")
                .or_else(|| obj.get("docentcode"))
                .or_else(|| obj.get("Docentcode"))
                .and_then(clean_plain);
            let id = link_id(item)
                .or_else(|| obj.get("id").and_then(as_i64_value))
                .unwrap_or_else(|| {
                    stable_id(&format!("docent:{}", naam.clone().unwrap_or_default()))
                });
            push(&mut out, &mut seen, id, naam, code);
        }
    }

    if out.is_empty() {
        let names: Vec<String> = get_any(raw, &["docentNamen"])
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(clean_plain).collect::<Vec<_>>())
            .unwrap_or_default();
        if !names.is_empty() {
            for name in names {
                let id = stable_id(&format!("docent:{name}"));
                push(&mut out, &mut seen, id, Some(name), None);
            }
        } else if let Some(block) = get_path(raw, &["additionalObjects", "docentAfkortingen"]) {
            let names: Vec<String> = match block {
                Value::Array(arr) => arr.iter().filter_map(clean_plain).collect(),
                Value::String(s) => s
                    .split([',', ';'])
                    .filter_map(|part| {
                        let trimmed = part.trim();
                        if trimmed.is_empty() {
                            None
                        } else {
                            Some(plain_text(trimmed))
                        }
                    })
                    .filter(|s| !s.is_empty())
                    .collect(),
                _ => Vec::new(),
            };
            for name in names {
                let id = stable_id(&format!("docent:{name}"));
                push(&mut out, &mut seen, id, Some(name), None);
            }
        }
    }

    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn subject_id(vak: &Value, fallback_name: Option<&str>) -> i64 {
    link_id(vak)
        .or_else(|| {
            vak.as_object()
                .and_then(|obj| obj.get("id").or_else(|| obj.get("Id")))
                .and_then(as_i64_value)
        })
        .unwrap_or_else(|| {
            let uuid = vak
                .as_object()
                .and_then(|obj| obj.get("UUID").or_else(|| obj.get("uuid")))
                .and_then(value_text);
            match (uuid, fallback_name) {
                (Some(uuid), _) => stable_id(&format!("vak:{uuid}")),
                (None, Some(name)) => stable_id(&format!("vak:{name}")),
                (None, None) => 0,
            }
        })
}

fn subject_name(vak: &Value) -> Option<String> {
    let obj = vak.as_object()?;
    let naam = obj
        .get("naam")
        .or_else(|| obj.get("Naam"))
        .and_then(clean_plain);
    let afkorting = obj
        .get("afkorting")
        .or_else(|| obj.get("Afkorting"))
        .and_then(clean_plain);
    naam.or(afkorting)
}

fn subject_abbreviation(vak: &Value) -> Option<String> {
    vak.as_object()?
        .get("afkorting")
        .or_else(|| vak.as_object()?.get("Afkorting"))
        .and_then(clean_plain)
}

fn subject_from_raw(raw: &Value) -> Option<&Value> {
    get(raw, "vak").or_else(|| get_path(raw, &["additionalObjects", "vak"]))
}

fn map_attachment_common(bijlage: &Value) -> Option<Value> {
    let obj = bijlage.as_object()?;
    let links_val = obj.get("links").or_else(|| obj.get("Links"));
    let bestand = obj.get("bestand").and_then(Value::as_object);
    let assemblies: Vec<&Value> = obj
        .get("assemblyResults")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().collect())
        .unwrap_or_default();
    let preferred = assemblies
        .iter()
        .copied()
        .find(|a| {
            matches!(
                a.get("assemblyFileType").and_then(Value::as_str),
                Some("IMAGE" | "VIDEO" | "DOCUMENT" | "MISC" | "AUDIO")
            )
        })
        .or_else(|| {
            assemblies.iter().copied().find(|a| {
                !matches!(
                    a.get("assemblyFileType").and_then(Value::as_str),
                    Some("THUMBNAIL" | "PREVIEW")
                )
            })
        });
    let file_name = bestand
        .and_then(|b| b.get("bestandsnaam"))
        .and_then(clean_plain)
        .or_else(|| {
            preferred
                .and_then(|a| a.get("fileName"))
                .and_then(clean_plain)
        });
    let naam = clean_field(bijlage, &["omschrijving", "naam", "Naam"])
        .or_else(|| file_name.clone())
        .unwrap_or_else(|| "bijlage".to_string());
    let id = link_id(bijlage)
        .or_else(|| get_any(bijlage, &["id", "Id"]).and_then(as_i64_value))
        .unwrap_or_else(|| stable_id(&format!("bijlage:{}:{naam}", raw_fragment(bijlage))));
    let url = preferred
        .and_then(|a| {
            a.get("fileUrl")
                .or_else(|| a.get("sslUrl"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            bestand
                .and_then(|b| b.get("publicUrl"))
                .and_then(Value::as_str)
        })
        .or_else(|| get_any(bijlage, &["url", "Url"]).and_then(Value::as_str))
        .map(str::to_string);
    let content_type = preferred
        .and_then(|a| a.get("contentType").and_then(Value::as_str))
        .map(str::to_string)
        .or_else(|| {
            get_any(bijlage, &["contentType", "ContentType"])
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            file_name
                .as_deref()
                .and_then(extension_content_type)
                .map(str::to_string)
        });
    let grootte = bestand
        .and_then(|b| b.get("bestandsgrootte"))
        .and_then(as_i64_value)
        .or_else(|| {
            preferred
                .and_then(|a| a.get("fileSize"))
                .and_then(as_i64_value)
        })
        .or_else(|| get_any(bijlage, &["grootte", "Grootte"]).and_then(as_i64_value));
    let datum = clean_field(bijlage, &["datum", "Datum", "aangemaaktOp"])
        .and_then(|s| format_amsterdam_datetime(&s));
    let unique_id = bestand
        .and_then(|b| b.get("bestanddataId"))
        .and_then(value_text)
        .or_else(|| get_any(bijlage, &["uniqueId", "UniqueId"]).and_then(value_text));
    let bron_soort = get_any(bijlage, &["bronSoort", "BronSoort"])
        .and_then(as_i64_value)
        .unwrap_or(1);
    let links = map_link_list(links_val);
    Some(json!({
        "Id": id,
        "Naam": naam,
        "ContentType": content_type,
        "Datum": datum,
        "Grootte": grootte,
        "Url": url,
        "UniqueId": unique_id,
        "BronSoort": bron_soort,
        "Links": links,
        // Internal fields used to build the lighter CalendarAttachment shape.
        "_fileName": file_name,
    }))
}

fn raw_fragment(value: &Value) -> String {
    value.to_string()
}

fn extension_content_type(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    let ext = lower.rsplit('.').next()?;
    match ext {
        "pdf" => Some("application/pdf"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "txt" => Some("text/plain"),
        "doc" => Some("application/msword"),
        "docx" => Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        "xls" => Some("application/vnd.ms-excel"),
        "xlsx" => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        "ppt" => Some("application/vnd.ms-powerpoint"),
        "pptx" => Some("application/vnd.openxmlformats-officedocument.presentationml.presentation"),
        "mp4" => Some("video/mp4"),
        "mp3" => Some("audio/mpeg"),
        _ => None,
    }
}

fn map_calendar_attachment(bijlage: &Value) -> Option<Value> {
    let common = map_attachment_common(bijlage)?;
    let links = common.get("Links").cloned().unwrap_or(Value::Null);
    Some(json!({
        "Id": common.get("Id").cloned().unwrap_or(Value::Null),
        "Naam": common.get("Naam").cloned().unwrap_or(Value::Null),
        "ContentType": common.get("ContentType").cloned().unwrap_or(Value::Null),
        "Grootte": common.get("Grootte").cloned().unwrap_or(Value::Null),
        "Links": links,
    }))
}

fn map_assignment_attachment(bijlage: &Value) -> Option<Value> {
    let common = map_attachment_common(bijlage)?;
    Some(json!({
        "Id": common.get("Id").cloned().unwrap_or(Value::Null),
        "Naam": common.get("Naam").cloned().unwrap_or(Value::Null),
        "ContentType": common.get("ContentType").cloned().unwrap_or(json!("application/octet-stream")),
        "Datum": common.get("Datum").cloned().unwrap_or(Value::Null),
        "Grootte": common.get("Grootte").cloned().unwrap_or(json!(0)),
        "Url": common.get("Url").cloned().unwrap_or(Value::Null),
        "UniqueId": common.get("UniqueId").cloned().unwrap_or(Value::Null),
        "BronSoort": common.get("BronSoort").cloned().unwrap_or(json!(1)),
        "Links": common.get("Links").cloned().unwrap_or(Value::Null),
    }))
}

// ---------------------------------------------------------------------------
// Calendar / timetable
// ---------------------------------------------------------------------------

fn status_notifications(raw: &Value) -> Vec<&Value> {
    get_any(raw, &["statusNotifications"])
        .and_then(Value::as_array)
        .map(|arr| arr.iter().collect())
        .unwrap_or_default()
}

fn status_is_4007(value: &Value) -> bool {
    value_text(value)
        .map(|s| s.trim() == "4007")
        .unwrap_or(false)
}

/// Legacy `afspraakStatus` cancellation fallback. Observed values in
/// `ha-somtoday/custom_components/somtoday/const.py:148-159`:
/// `ACTIEF|NORMAAL` scheduled, `GEANNULEERD|VERVALLEN|UITVAL` cancelled,
/// `VERPLAATST|GEWIJZIGD` moved. Only the clearly evidenced cancelled values
/// map to Status 4; moved/unknown values stay scheduled (Status 1).
fn legacy_cancelled(raw: &Value) -> bool {
    let Some(obj) = raw.as_object() else {
        return false;
    };
    ["afspraakStatus", "status"].iter().any(|key| {
        obj.get(*key)
            .and_then(value_text)
            .map(|text| {
                matches!(
                    text.trim().to_ascii_uppercase().as_str(),
                    "GEANNULEERD" | "VERVALLEN" | "UITVAL"
                )
            })
            .unwrap_or(false)
    })
}

fn map_calendar_status(raw: &Value) -> i32 {
    let direct_4007 = get(raw, "status").map(status_is_4007).unwrap_or(false)
        || get(raw, "afspraakStatus")
            .map(status_is_4007)
            .unwrap_or(false)
        || status_notifications(raw)
            .iter()
            .any(|note| note.get("status").map(status_is_4007).unwrap_or(false));
    if direct_4007 {
        5
    } else if legacy_cancelled(raw) {
        4
    } else {
        1
    }
}

fn map_info_type(raw: &Value, health: &mut MapperHealth) -> i32 {
    if let Some(num) = i64_at(raw, &["infoType", "InfoType"]) {
        return num as i32;
    }
    let item_type = get_any(raw, &["afspraakItemType"])
        .and_then(value_text)
        .map(|s| s.trim().to_ascii_uppercase())
        .or_else(|| {
            get_path(raw, &["afspraakType", "naam"])
                .and_then(value_text)
                .map(|s| s.trim().to_ascii_uppercase())
        });
    match item_type.as_deref() {
        Some("ROOSTERTOETS") => 2,
        Some("EXAMEN") => 3,
        Some("ROOSTER") | Some("INDIVIDUEEL") | Some("PRIVE") | Some("EXTERN")
        | Some("OUDERAVOND") | Some("BESCHERMD") | Some("ONBEKEND") => 0,
        Some(_) | None => {
            health.note_empty("InfoType");
            0
        }
    }
}

fn map_vakken(raw: &Value) -> Option<Vec<Value>> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen_names = BTreeSet::new();
    let mut push_vak = |vak: &Value| {
        if let Some(name) = subject_name(vak) {
            if seen_names.insert(name.clone()) {
                let id = subject_id(vak, Some(&name));
                out.push(
                    json!({"Id": if id == 0 { Value::Null } else { json!(id) }, "Naam": name}),
                );
            }
        }
    };
    if let Some(vak) = subject_from_raw(raw) {
        push_vak(vak);
    }
    if let Some(vakken) = get(raw, "vakken").and_then(Value::as_array) {
        for vak in vakken {
            if vak.is_object() {
                push_vak(vak);
            }
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn locale_from(raw: &Value) -> Option<String> {
    clean_field(raw, &["locatie"])
}

fn calendar_event_value(raw: &Value, health: &mut MapperHealth) -> Option<Value> {
    raw.as_object()?;

    let uid = get(raw, "uniqueIdentifier").and_then(value_text);
    let id = uid
        .as_deref()
        .map(stable_id)
        .or_else(|| link_id(raw))
        .unwrap_or_else(|| fallback_record_id("event", raw));

    let start_raw = get_any(raw, &["beginDatumTijd"]).and_then(value_text);
    let start = start_raw
        .as_deref()
        .and_then(format_amsterdam_datetime)
        .unwrap_or_default();
    if start.is_empty() {
        health.note_empty("Start");
    }
    let end_raw = get_any(raw, &["eindDatumTijd"]).and_then(value_text);
    let end = end_raw
        .as_deref()
        .and_then(format_amsterdam_datetime)
        .unwrap_or_default();
    if end.is_empty() {
        health.note_empty("Einde");
    }

    let lesuur_van = get_any(raw, &["beginLesuur"]).and_then(as_i64_value);
    if lesuur_van.is_none() {
        health.note_empty("LesuurVan");
    }
    let lesuur_tot = get_any(raw, &["eindLesuur"]).and_then(as_i64_value);
    if lesuur_tot.is_none() {
        health.note_empty("LesuurTotMet");
    }

    let omschrijving = clean_field(raw, &["titel"]);
    if omschrijving.is_none() {
        health.note_empty("Omschrijving");
    }
    let inhoud = safe_html_field(raw, &["omschrijving"]);
    if inhoud.is_none() {
        health.note_empty("Inhoud");
    }
    let lokatie = locale_from(raw);
    if lokatie.is_none() {
        health.note_empty("Lokatie");
    }
    let vakken = map_vakken(raw);
    if vakken.is_none() {
        health.note_empty("Vakken");
    }
    let docenten = map_docent_list(raw);
    if docenten.is_none() {
        health.note_empty("Docenten");
    }
    let lokalen = lokatie.clone().map(|room| vec![json!({"Naam": room})]);

    let info_type = map_info_type(raw, health);
    let status = map_calendar_status(raw);
    let event_type = i64_at(raw, &["type", "Type"])
        .map(|v| v as i32)
        .filter(|v| *v > 0)
        .unwrap_or(13);
    let subtype = i64_at(raw, &["subtype", "Subtype"]).map(|v| v as i32);
    let is_online_deelname = bool_at(raw, &["onlineDeelname", "isOnlineDeelname"]);
    let weergave_type = i64_at(raw, &["weergaveType", "WeergaveType"]).map(|v| v as i32);
    let duurt_hele_dag = bool_at(raw, &["duurtHeleDag", "heleDag"]).unwrap_or(false);
    let aantekening = clean_field(raw, &["aantekening", "Aantekening"]);
    let opmerking = clean_field(raw, &["opmerking", "Opmerking"]);
    let afgerond = bool_at(raw, &["afgerond", "Afgerond"]).unwrap_or(false);
    let herhaal_status = i64_at(raw, &["herhaalStatus", "HerhaalStatus"]).map(|v| v as i32);

    let bijlagen_raw = get_any(raw, &["bijlagen", "Bijlagen"]);
    let bijlagen: Option<Vec<Value>> = bijlagen_raw
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(map_calendar_attachment)
                .collect::<Vec<_>>()
        })
        .filter(|items| !items.is_empty());
    let heeft_bijlagen = bijlagen.is_some();
    if !heeft_bijlagen {
        health.note_empty("Bijlagen");
    }
    let links = map_link_list(get_any(raw, &["links", "Links"]));
    let self_url = self_link_href(raw);
    if links.is_none() {
        health.note_empty("Links");
    }
    let opdracht_id = i64_at(raw, &["opdrachtId", "OpdrachtId"]);

    Some(json!({
        "Id": id,
        "Start": start,
        "Einde": end,
        "LesuurVan": lesuur_van,
        "LesuurTotMet": lesuur_tot,
        "DuurtHeleDag": duurt_hele_dag,
        "Omschrijving": omschrijving,
        "Lokatie": lokatie,
        "Status": status,
        "Type": event_type,
        "Subtype": subtype,
        "IsOnlineDeelname": is_online_deelname,
        "WeergaveType": weergave_type,
        "Inhoud": inhoud,
        "InfoType": info_type,
        "Aantekening": aantekening,
        "Opmerking": opmerking,
        "Afgerond": afgerond,
        "HerhaalStatus": herhaal_status,
        "Vakken": vakken,
        "Docenten": docenten,
        "Lokalen": lokalen,
        "OpdrachtId": opdracht_id,
        "HeeftBijlagen": heeft_bijlagen,
        "Bijlagen": bijlagen,
        "Links": links,
        "Afwezigheid": Value::Null,
        "self_url": self_url,
        "merged_absence": Value::Null,
    }))
}

/// Map one Somtoday appointment (`/afspraken` or `/afspraakitems`) to a Friday
/// `CalendarEvent`.
pub fn map_calendar_event(raw: &Value) -> Value {
    map_calendar_event_with_health(raw).value
}

pub fn map_calendar_event_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("calendar_event");
    health.received = 1;
    let value = calendar_event_value(raw, &mut health);
    match value {
        Some(value) => {
            health.mapped = 1;
            MapperOutcome::new(value, health)
        }
        None => {
            health.dropped = 1;
            MapperOutcome::new(Value::Null, health)
        }
    }
}

fn calendar_events_into(raw: &Value, health: &mut MapperHealth) -> Vec<Value> {
    let Some(items) = list_items(raw).or_else(|| {
        if is_single_object_with(raw, &["beginDatumTijd", "eindDatumTijd", "titel"]) {
            Some(vec![raw])
        } else {
            None
        }
    }) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        health.received += 1;
        if let Some(value) = calendar_event_value(item, health) {
            health.mapped += 1;
            out.push(value);
        } else {
            health.dropped += 1;
        }
    }
    sort_calendar_events(&mut out);
    out
}

fn sort_calendar_events(events: &mut [Value]) {
    events.sort_by(|a, b| {
        let start_a = a.get("Start").and_then(Value::as_str).unwrap_or("");
        let start_b = b.get("Start").and_then(Value::as_str).unwrap_or("");
        let empty_a = start_a.is_empty();
        let empty_b = start_b.is_empty();
        empty_a
            .cmp(&empty_b)
            .then_with(|| start_a.cmp(start_b))
            .then_with(|| {
                let id_a = a.get("Id").and_then(Value::as_i64).unwrap_or(0);
                let id_b = b.get("Id").and_then(Value::as_i64).unwrap_or(0);
                id_a.cmp(&id_b)
            })
    });
}

/// Map a timetable payload (`/afspraken` or `/afspraakitems` body) to Friday
/// `CalendarEvent[]`.
pub fn map_calendar_events(raw: &Value) -> Value {
    map_calendar_events_with_health(raw).value
}

pub fn map_calendar_events_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("calendar_events");
    let values = calendar_events_into(raw, &mut health);
    MapperOutcome::new(Value::Array(values), health)
}

// ---------------------------------------------------------------------------
// Absences (registratieOverzicht)
// ---------------------------------------------------------------------------

const REGISTRATION_CATEGORIES: [&str; 7] = [
    "ongeoorloofdAfwezig",
    "geoorloofdAfwezig",
    "afwezigWaarnemingen",
    "teLaat",
    "verwijderd",
    "huiswerkNietGemaakt",
    "materiaalNietInOrde",
];

fn absence_nested_event(raw: &Value) -> Option<Value> {
    let mut nested_health = MapperHealth::new("absence_appointment");
    if let Some(afspraak) = get(raw, "afspraak").filter(|v| v.is_object()) {
        return calendar_event_value(afspraak, &mut nested_health);
    }
    if let Some(arr) = get(raw, "afspraken").and_then(Value::as_array) {
        if let Some(first) = arr.first().filter(|v| v.is_object()) {
            return calendar_event_value(first, &mut nested_health);
        }
    }
    None
}

fn map_absence_value(
    raw: &Value,
    category: &str,
    index: usize,
    health: &mut MapperHealth,
) -> Option<Value> {
    raw.as_object()?;

    let registratie_id = get_any(raw, &["registratieId", "id", "Id"])
        .and_then(as_i64_value)
        .filter(|id| *id > 0 && *id <= MAX_SAFE_ID);
    let id =
        registratie_id.unwrap_or_else(|| stable_id(&format!("absence:{category}:{index}:{raw}")));

    let start = get_any(raw, &["begin", "beginDatumTijd"])
        .and_then(value_text)
        .and_then(|s| format_amsterdam_datetime(&s));
    if start.is_none() {
        health.note_empty("Start");
    }
    let end = get_any(raw, &["eind", "eindDatumTijd"])
        .and_then(value_text)
        .and_then(|s| format_amsterdam_datetime(&s));
    if end.is_none() {
        health.note_empty("Eind");
    }

    let nested_event = absence_nested_event(raw);
    let afspraak_obj = get(raw, "afspraak").filter(|v| v.is_object());
    let lesuur = afspraak_obj
        .and_then(|a| i64_at(a, &["beginLesuur"]))
        .or_else(|| i64_at(raw, &["beginLesuur"]))
        .or_else(|| {
            get(raw, "afspraken")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|a| i64_at(a, &["beginLesuur"]))
        });
    if lesuur.is_none() {
        health.note_empty("Lesuur");
    }

    let geoorloofd = bool_at(raw, &["geoorloofd"]).unwrap_or(false);
    if bool_at(raw, &["geoorloofd"]).is_none() {
        health.note_empty("Geoorloofd");
    }

    let afspraak_id = get_any(raw, &["afspraakId", "AfspraakId"])
        .and_then(as_i64_value)
        .filter(|id| *id > 0 && *id <= MAX_SAFE_ID)
        .or_else(|| {
            get(raw, "afspraak")
                .and_then(|a| get(a, "uniqueIdentifier"))
                .and_then(value_text)
                .map(|uid| stable_id(&uid))
        })
        .or_else(|| {
            nested_event
                .as_ref()
                .and_then(|ev| ev.get("Id"))
                .and_then(Value::as_i64)
                .filter(|id| *id > 0)
        });
    if afspraak_id.is_none() {
        health.note_empty("AfspraakId");
    }

    let mut omschrijving = clean_field(raw, &["omschrijving"]);
    if omschrijving.is_none() {
        omschrijving = afspraak_obj
            .and_then(|a| {
                clean_field(a, &["vak", "naam"])
                    .or_else(|| str_path(a, &["vak", "naam"]))
                    .or_else(|| str_path(a, &["vak", "afkorting"]))
                    .or_else(|| clean_field(a, &["titel"]))
            })
            .or_else(|| str_path(raw, &["vak", "naam"]))
            .or_else(|| str_path(raw, &["vak", "afkorting"]));
    }
    if omschrijving.is_none() {
        health.note_empty("Omschrijving");
    }

    let desc_lower = omschrijving
        .clone()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let raw_type = i64_at(raw, &["verantwoordingtype", "verantwoordingType"]).map(|v| v as i32);
    let derived_type: Option<i32> = match category {
        "teLaat" => Some(2),
        "verwijderd" => Some(4),
        "huiswerkNietGemaakt" => Some(8),
        "materiaalNietInOrde" => Some(7),
        "geoorloofdAfwezig" | "ongeoorloofdAfwezig" | "afwezigWaarnemingen" => {
            if desc_lower.contains("ziek") {
                Some(3)
            } else {
                Some(1)
            }
        }
        _ => None,
    };
    let verantwoordingtype = raw_type.or(derived_type);
    if verantwoordingtype.is_none() {
        health.note_empty("Verantwoordingtype");
    }

    let raw_code = clean_field(raw, &["code", "afkorting"]);
    let derived_code = match category {
        "teLaat" => Some("L".to_string()),
        "verwijderd" => Some("V".to_string()),
        "geoorloofdAfwezig" | "ongeoorloofdAfwezig" | "afwezigWaarnemingen"
            if desc_lower.contains("ziek") =>
        {
            Some("Z".to_string())
        }
        _ => None,
    };
    let code = raw_code.or(derived_code);
    if code.is_none() {
        health.note_empty("Code");
    }

    Some(json!({
        "Id": id,
        "Start": start,
        "Eind": end,
        "Lesuur": lesuur,
        "Geoorloofd": geoorloofd,
        "AfspraakId": afspraak_id,
        "Omschrijving": omschrijving,
        "Verantwoordingtype": verantwoordingtype,
        "Code": code,
        "Afspraak": nested_event.unwrap_or(Value::Null),
    }))
}

fn absences_into(raw: &Value, health: &mut MapperHealth) -> Vec<Value> {
    let Some(obj) = raw.as_object() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut index = 0usize;
    for category in REGISTRATION_CATEGORIES {
        let Some(entries) = obj.get(category).and_then(Value::as_array) else {
            continue;
        };
        for item in entries {
            health.received += 1;
            if let Some(value) = map_absence_value(item, category, index, health) {
                health.mapped += 1;
                out.push(value);
            } else {
                health.dropped += 1;
            }
            index += 1;
        }
    }
    // Unknown extra array buckets (future/unknown categories): keep records with
    // empty derived code/type rather than dropping them.
    for (key, value) in obj {
        if REGISTRATION_CATEGORIES.contains(&key.as_str()) {
            continue;
        }
        let Some(entries) = value.as_array() else {
            continue;
        };
        for item in entries {
            health.received += 1;
            if let Some(mapped) = map_absence_value(item, key, index, health) {
                health.mapped += 1;
                out.push(mapped);
            } else {
                health.dropped += 1;
            }
            index += 1;
        }
    }
    out.sort_by(|a, b| {
        let start_a = a.get("Start").and_then(Value::as_str).unwrap_or("");
        let start_b = b.get("Start").and_then(Value::as_str).unwrap_or("");
        let empty_a = start_a.is_empty();
        let empty_b = start_b.is_empty();
        empty_a
            .cmp(&empty_b)
            .then_with(|| start_b.cmp(start_a))
            .then_with(|| {
                let id_a = a.get("Id").and_then(Value::as_i64).unwrap_or(0);
                let id_b = b.get("Id").and_then(Value::as_i64).unwrap_or(0);
                id_b.cmp(&id_a)
            })
    });
    out
}

/// Map a `registratieOverzicht` response (grouped buckets) to Friday `Absence[]`.
pub fn map_absences(raw: &Value) -> Value {
    map_absences_with_health(raw).value
}

pub fn map_absences_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("absences");
    let mut values = if raw.is_array() {
        raw.as_array()
            .unwrap()
            .iter()
            .enumerate()
            .filter_map(|(index, item)| {
                health.received += 1;
                let value = map_absence_value(item, "unknown", index, &mut health);
                if value.is_some() {
                    health.mapped += 1;
                } else {
                    health.dropped += 1;
                }
                value
            })
            .collect::<Vec<_>>()
    } else {
        absences_into(raw, &mut health)
    };
    // Keep deterministic newest-first order for the array-input path too.
    values.sort_by(|a, b| {
        let start_a = a.get("Start").and_then(Value::as_str).unwrap_or("");
        let start_b = b.get("Start").and_then(Value::as_str).unwrap_or("");
        start_a
            .is_empty()
            .cmp(&start_b.is_empty())
            .then_with(|| start_b.cmp(start_a))
            .then_with(|| {
                let id_a = a.get("Id").and_then(Value::as_i64).unwrap_or(0);
                let id_b = b.get("Id").and_then(Value::as_i64).unwrap_or(0);
                id_b.cmp(&id_a)
            })
    });
    MapperOutcome::new(Value::Array(values), health)
}

/// Merge mapped absences into mapped calendar events by matching `AfspraakId`
/// to event `Id` (`merged_absence`), like Magister's calendar merge.
pub fn map_calendar_with_absences(events_raw: &Value, absences_raw: &Value) -> Value {
    map_calendar_with_absences_with_health(events_raw, absences_raw).value
}

pub fn map_calendar_with_absences_with_health(
    events_raw: &Value,
    absences_raw: &Value,
) -> MapperOutcome<Value> {
    let events_outcome = map_calendar_events_with_health(events_raw);
    let absences_outcome = map_absences_with_health(absences_raw);
    let mut health = MapperHealth::new("calendar_with_absences");
    health.received = events_outcome.health.received + absences_outcome.health.received;
    health.mapped = events_outcome.health.mapped + absences_outcome.health.mapped;
    health.dropped = events_outcome.health.dropped + absences_outcome.health.dropped;
    health.merge_empty(&events_outcome.health);
    health.merge_empty(&absences_outcome.health);

    let absences = absences_outcome
        .value
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut events = events_outcome.value.as_array().cloned().unwrap_or_default();
    for event in &mut events {
        let Some(event_id) = event.get("Id").and_then(Value::as_i64) else {
            continue;
        };
        if let Some(absence) = absences.iter().find(|a| {
            a.get("AfspraakId")
                .and_then(Value::as_i64)
                .map(|id| id == event_id)
                .unwrap_or(false)
        }) {
            if let Some(obj) = event.as_object_mut() {
                obj.insert("merged_absence".to_string(), absence.clone());
            }
        }
    }
    MapperOutcome::new(Value::Array(events), health)
}

// ---------------------------------------------------------------------------
// Grades, columns, averages
// ---------------------------------------------------------------------------

/// Which Somtoday result dossier a grade row came from. Exam rows use
/// `examenWeging` for Friday's `Weging` per plan §7.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GradeDossier {
    Progress,
    Exam,
}

fn format_number_nl(value: f64) -> String {
    if value.fract() == 0.0 {
        format!("{value:.1}").replace('.', ",")
    } else {
        let mut s = format!("{value:.2}");
        while s.ends_with('0') && s.contains('.') {
            s.pop();
        }
        s.replace('.', ",")
    }
}

fn result_is_label(raw: &Value) -> bool {
    if bool_at(raw, &["isLabel"]).unwrap_or(false) {
        return true;
    }
    let formatted = str_at(raw, &["formattedResultaat", "label"]);
    match formatted {
        Some(text) => {
            let trimmed = text.trim();
            !trimmed.is_empty()
                && trimmed
                    .chars()
                    .any(|c| !(c.is_ascii_digit() || c == ',' || c == '.' || c == '-'))
        }
        None => false,
    }
}

fn column_type(raw: &Value) -> Option<String> {
    str_at(raw, &["type", "kolomType", "Type"])
}

fn is_average_type(type_name: &str) -> bool {
    matches!(
        type_name,
        "PeriodeGemiddeldeKolom"
            | "RapportGemiddeldeKolom"
            | "RapportCijferKolom"
            | "RapportToetskolom"
            | "SEGemiddeldeKolom"
            | "ToetssoortGemiddeldeKolom"
    )
}

fn is_retake_column(raw: &Value, type_name: Option<&str>) -> bool {
    if bool_at(raw, &["isHerkansing", "isHerkansingKolom"]).unwrap_or(false) {
        return true;
    }
    if i64_at(raw, &["herkansingsnummer"]).unwrap_or(0) > 0 {
        return true;
    }
    if let Some(type_name) = type_name {
        if type_name.to_ascii_lowercase().contains("herkansing") {
            return true;
        }
    }
    let desc = str_at(raw, &["omschrijving", "toetssoort", "label"]);
    if let Some(desc) = desc {
        let lower = desc.to_ascii_lowercase();
        if lower.contains("herkansing") && !lower.starts_with("geen") {
            return true;
        }
    }
    let herkansing = str_at(raw, &["herkansing"]);
    match herkansing {
        Some(value) => {
            let v = value.trim();
            !v.is_empty() && !v.eq_ignore_ascii_case("geen")
        }
        None => false,
    }
}

fn grade_column_id(raw: &Value, fallback_key: &str) -> i64 {
    get_path(raw, &["additionalObjects", "resultaatkolom"])
        .and_then(as_i64_value)
        .filter(|id| *id > 0 && *id <= MAX_SAFE_ID)
        .or_else(|| {
            i64_at(raw, &["resultaatkolom", "resultaatkolomId", "kolomId"])
                .filter(|id| *id > 0 && *id <= MAX_SAFE_ID)
        })
        .unwrap_or_else(|| stable_id(&format!("kolom:{fallback_key}")))
}

fn map_grade_column_value(raw: &Value, health: Option<&mut MapperHealth>) -> Value {
    let extra = get(raw, "additionalObjects");
    let type_name = column_type(raw);
    let omschrijving = clean_field(raw, &["omschrijving"]);
    let toetssoort = clean_field(raw, &["toetssoort", "toetsSoort"])
        .or_else(|| clean_field(raw.get("toetsSoort").unwrap_or(&Value::Null), &["naam"]))
        .or_else(|| {
            extra
                .and_then(|e| e.get("toetssoortafkorting"))
                .and_then(clean_plain)
        });
    let toetscode = clean_field(raw, &["toetscode"]);
    let resultaatkolom = get_path(raw, &["additionalObjects", "resultaatkolom"])
        .and_then(value_text)
        .or_else(|| str_at(raw, &["resultaatkolom"]));
    let volgnummer = i64_at(raw, &["volgnummer"]);
    let fallback_key = format!(
        "{}|{}|{}|{}|{}",
        extra
            .and_then(|e| e.get("vaknaam"))
            .and_then(value_text)
            .unwrap_or_default(),
        omschrijving.clone().unwrap_or_default(),
        toetscode.clone().unwrap_or_default(),
        toetssoort.clone().unwrap_or_default(),
        type_name.clone().unwrap_or_default()
    );
    let id = grade_column_id(raw, &fallback_key);
    let kolom_naam = str_at(raw, &["kolomNaam", "KolomNaam"])
        .map(|s| plain_text(&s))
        .filter(|s| !s.is_empty())
        .or_else(|| omschrijving.clone())
        .or_else(|| toetssoort.clone())
        .or_else(|| toetscode.clone());
    let kolom_omschrijving = str_at(raw, &["kolomOmschrijving", "KolomOmschrijving"])
        .map(|s| plain_text(&s))
        .filter(|s| !s.is_empty())
        .or_else(|| omschrijving.clone())
        .or_else(|| toetssoort.clone())
        .or_else(|| toetscode.clone())
        .or_else(|| type_name.clone());
    let kolom_kop = str_at(raw, &["kolomKop", "KolomKop"])
        .map(|s| plain_text(&s))
        .filter(|s| !s.is_empty())
        .or_else(|| toetssoort.clone())
        .or_else(|| type_name.clone().map(|t| t));
    let kolom_nummer = str_at(raw, &["kolomNummer", "KolomNummer"])
        .or_else(|| resultaatkolom.clone())
        .or_else(|| toetscode.clone())
        .or_else(|| volgnummer.map(|v| v.to_string()));
    let kolom_volg = str_at(raw, &["kolomVolgNummer", "KolomVolgNummer"])
        .or_else(|| volgnummer.map(|v| v.to_string()))
        .or_else(|| resultaatkolom.clone());
    let kolom_soort = i64_at(raw, &["kolomSoort", "KolomSoort"])
        .map(|v| v as i32)
        .unwrap_or_else(|| {
            if type_name.as_deref().map(is_average_type).unwrap_or(false) {
                2
            } else {
                1
            }
        });
    let is_pta = bool_at(raw, &["isPTA", "isPTAKolom"]).unwrap_or_else(|| {
        type_name
            .as_deref()
            .map(|t| matches!(t, "SEGemiddeldeKolom" | "RapportToetskolom"))
            .unwrap_or(false)
    });
    let heeft_onderliggend = bool_at(raw, &["heeftOnderliggendeKolommen"]).unwrap_or_else(|| {
        type_name
            .as_deref()
            .map(|t| t.contains("Samengesteld") || t.contains("Deeltoets"))
            .unwrap_or(false)
    });

    if let Some(health) = health {
        if kolom_naam.is_none() {
            health.note_empty("CijferKolom.KolomNaam");
        }
        if kolom_omschrijving.is_none() {
            health.note_empty("CijferKolom.KolomOmschrijving");
        }
    }

    json!({
        "Id": id,
        "KolomNaam": kolom_naam,
        "KolomNummer": kolom_nummer,
        "KolomVolgNummer": kolom_volg,
        "KolomKop": kolom_kop,
        "KolomOmschrijving": kolom_omschrijving,
        "KolomSoort": kolom_soort,
        "IsHerkansingKolom": is_retake_column(raw, type_name.as_deref()),
        "IsDocentKolom": bool_at(raw, &["isDocentKolom", "IsDocentKolom"]).unwrap_or(false),
        "HeeftOnderliggendeKolommen": heeft_onderliggend,
        "IsPTAKolom": is_pta,
    })
}

fn grade_period(raw: &Value, health: &mut MapperHealth) -> Option<Value> {
    let periode = i64_at(raw, &["periode", "Periode"])
        .or_else(|| get_path(raw, &["additionalObjects", "periode"]).and_then(as_i64_value))?;
    let afkorting = str_path(raw, &["additionalObjects", "periodeAfkorting"])
        .map(|s| plain_text(&s))
        .filter(|s| !s.is_empty());
    let naam = str_at(raw, &["periodeNaam", "PeriodeNaam"])
        .map(|s| plain_text(&s))
        .filter(|s| !s.is_empty())
        .or(afkorting.clone())
        .unwrap_or_else(|| format!("Periode {periode}"));
    if afkorting.is_none() && str_at(raw, &["periodeNaam", "PeriodeNaam"]).is_none() {
        health.note_empty("CijferPeriode.Naam");
    }
    Some(json!({
        "Id": periode,
        "Naam": naam,
        "VolgNummer": i64_at(raw, &["volgnummer"]).unwrap_or(periode) as i32,
        "Start": Value::Null,
        "Einde": Value::Null,
    }))
}

fn grade_subject(raw: &Value, health: &mut MapperHealth) -> Option<Value> {
    let extra = get(raw, "additionalObjects");
    let vaknaam_raw = extra.and_then(|e| e.get("vaknaam"));
    let mut name: Option<String> = None;
    let mut abbr: Option<String> = None;
    let mut uuid: Option<String> = extra.and_then(|e| e.get("vakuuid")).and_then(value_text);

    if let Some(vaknaam) = vaknaam_raw {
        if let Some(obj) = vaknaam.as_object() {
            name = obj
                .get("naam")
                .or_else(|| obj.get("Naam"))
                .and_then(clean_plain);
            abbr = obj
                .get("afkorting")
                .or_else(|| obj.get("Afkorting"))
                .and_then(clean_plain);
            if let Some(id) = obj
                .get("UUID")
                .or_else(|| obj.get("uuid"))
                .and_then(value_text)
            {
                uuid = Some(id);
            }
        } else if let Some(text) = value_text(vaknaam) {
            let cleaned = plain_text(&text);
            if !cleaned.is_empty() {
                if name.is_none() {
                    name = Some(cleaned);
                }
            }
        }
    }
    let vakkeuze = get(raw, "vakkeuze")
        .and_then(|v| v.get("vak"))
        .or_else(|| get(raw, "vak"))
        .or_else(|| extra.and_then(|e| e.get("vak")));
    if let Some(vak) = vakkeuze.and_then(|v| v.as_object()) {
        let vak_name = vak
            .get("naam")
            .or_else(|| vak.get("Naam"))
            .and_then(clean_plain);
        let vak_abbr = vak
            .get("afkorting")
            .or_else(|| vak.get("Afkorting"))
            .and_then(clean_plain);
        // Prefer the full subject name from vakkeuze.vak when we only had a
        // short vaknaam abbreviation; keep vaknaam as fallback per plan.
        if let Some(value) = vak_name {
            if name.is_none() || abbr.is_none() {
                name = Some(value);
            }
        }
        if abbr.is_none() {
            abbr = vak_abbr;
        }
        if uuid.is_none() {
            uuid = vak
                .get("UUID")
                .or_else(|| vak.get("uuid"))
                .and_then(value_text);
        }
    }
    if abbr.is_none() {
        abbr = clean_field(raw, &["vakafkorting", "afkorting"])
            .or_else(|| extra.and_then(|e| clean_field(e, &["vakafkorting", "afkorting"])));
    }
    if let Some(abbr_value) = abbr.clone() {
        if name.is_none() {
            name = Some(abbr_value);
        }
    }
    let omschrijving = name?;
    let afkorting = abbr.unwrap_or_default();
    if afkorting.is_empty() {
        health.note_empty("Vak.Afkorting");
    }
    let id = uuid
        .as_deref()
        .map(|u| {
            u.trim()
                .parse::<i64>()
                .ok()
                .filter(|n| *n > 0 && *n <= MAX_SAFE_ID)
                .unwrap_or_else(|| stable_id(&format!("vak:{u}")))
        })
        .unwrap_or_else(|| stable_id(&format!("vak:{omschrijving}")));
    let volgnr = vakkeuze
        .and_then(|v| i64_at(v, &["volgnummer", "Volgnr"]))
        .or_else(|| extra.and_then(|e| i64_at(e, &["volgnummer"])))
        .unwrap_or(0) as i32;
    Some(json!({
        "Id": id,
        "Afkorting": afkorting,
        "Omschrijving": omschrijving,
        "Volgnr": volgnr,
    }))
}

fn grade_weging(raw: &Value, dossier: GradeDossier, health: &mut MapperHealth) -> f64 {
    let raw_weight = match dossier {
        GradeDossier::Exam => f64_at(raw, &["examenWeging"]).or_else(|| f64_at(raw, &["weging"])),
        GradeDossier::Progress => f64_at(raw, &["weging"]),
    };
    match raw_weight {
        Some(value) => value,
        None => {
            // Plan §5: a null/missing numeric Weging counts as 1. Letter grades
            // without an explicit weight follow Friday's scale (0) only when the
            // source tells us it is a label with an explicit zero-free shape.
            if result_is_label(raw) {
                health.note_empty("Weging");
                0.0
            } else {
                health.note_empty("Weging");
                1.0
            }
        }
    }
}

fn grade_value(raw: &Value, dossier: GradeDossier, health: &mut MapperHealth) -> Option<Value> {
    raw.as_object()?;

    let id = link_id(raw)
        .or_else(|| get_any(raw, &["id", "cijferId", "CijferId"]).and_then(as_i64_value))
        .filter(|id| *id > 0 && *id <= MAX_SAFE_ID)
        .unwrap_or_else(|| fallback_record_id("grade", raw));

    let formatted = str_at(raw, &["formattedResultaat", "label"]).and_then(|s| {
        let text = s.trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    });
    let cijfer_str = formatted.or_else(|| f64_at(raw, &["cijfer"]).map(format_number_nl));
    if cijfer_str.is_none() {
        health.note_empty("CijferStr");
    }

    let is_voldoende_raw = bool_at(raw, &["isVoldoende"]);
    if is_voldoende_raw.is_none() {
        health.note_empty("IsVoldoende");
    }
    let is_voldoende = is_voldoende_raw.unwrap_or(false);

    let datum = [
        "datumInvoerHerkansing2",
        "datumInvoerHerkansing1",
        "datumInvoerEerstePoging",
        "datumInvoer",
        "datumInvoerTweedePoging",
    ]
    .iter()
    .find_map(|key| {
        get(raw, key)
            .and_then(value_text)
            .and_then(|s| format_amsterdam_datetime(&s))
    });
    if datum.is_none() {
        health.note_empty("DatumIngevoerd");
    }

    let weging = grade_weging(raw, dossier, health);
    let extra_weight = f64_at(raw, &["examenWeging"]);

    let bijzonderheid = str_at(raw, &["bijzonderheid"]).map(|s| s.trim().to_string());
    let bijz_lower = bijzonderheid.as_deref().unwrap_or("").to_ascii_lowercase();
    let telt_mee = bijz_lower != "teltnietmee";
    let vrijstelling = bijz_lower == "vrijstelling";
    let inhalen = bijz_lower == "nietgemaakt";
    if let Some(value) = bijzonderheid.as_deref() {
        let known = matches!(
            value.to_ascii_lowercase().as_str(),
            "teltnietmee" | "vrijstelling" | "nietgemaakt"
        );
        if !known {
            health.note_empty("bijzonderheid");
        }
    }

    let cijfer_kolom = map_grade_column_value(raw, Some(health));
    let cijfer_periode = grade_period(raw, health);
    if cijfer_periode.is_none() {
        health.note_empty("CijferPeriode");
    }
    let vak = grade_subject(raw, health);
    if vak.is_none() {
        health.note_empty("Vak");
    }
    let description = clean_field(raw, &["omschrijving"]);
    if description.is_none() {
        health.note_empty("description");
    }
    let test_date = date_at(raw, &["toetsDatum", "datumToets", "testDate"])
        .map(|ymd| format_amsterdam_datetime(&ymd).unwrap_or(ymd));

    Some(json!({
        "CijferId": id,
        "CijferStr": cijfer_str,
        "IsVoldoende": is_voldoende,
        "IngevoerdDoor": Value::Null,
        "DatumIngevoerd": datum,
        "Weging": weging,
        "Inhalen": inhalen,
        "Vrijstelling": vrijstelling,
        "TeltMee": telt_mee,
        "CijferKolom": cijfer_kolom,
        "CijferKolomIdEloOpdracht": Value::Null,
        "Docent": Value::Null,
        "VakOntheffing": bool_at(raw, &["vakOntheffing"]).unwrap_or(false),
        "VakVrijstelling": bool_at(raw, &["vakVrijstelling"]).unwrap_or(false),
        "CijferPeriode": cijfer_periode,
        "Vak": vak,
        "description": description,
        "test_date": test_date,
        "extra_weight": extra_weight,
        "hiddenSince": Value::Null,
    }))
}

fn grades_into(raw: &Value, dossier: GradeDossier, health: &mut MapperHealth) -> Vec<Value> {
    let Some(items) = list_items(raw).or_else(|| {
        if is_single_object_with(raw, &["formattedResultaat", "weging", "toetscode", "type"]) {
            Some(vec![raw])
        } else {
            None
        }
    }) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        health.received += 1;
        if let Some(value) = grade_value(item, dossier, health) {
            health.mapped += 1;
            out.push(value);
        } else {
            health.dropped += 1;
        }
    }
    out
}

/// Map one Somtoday progress-dossier grade row to Friday `Grade`.
pub fn map_grade(raw: &Value) -> Value {
    map_grade_with_health(raw).value
}

pub fn map_grade_with_health(raw: &Value) -> MapperOutcome<Value> {
    map_grade_in(raw, GradeDossier::Progress, "grade")
}

pub fn map_grade_exam(raw: &Value) -> Value {
    map_grade_exam_with_health(raw).value
}

pub fn map_grade_exam_with_health(raw: &Value) -> MapperOutcome<Value> {
    map_grade_in(raw, GradeDossier::Exam, "grade_exam")
}

fn map_grade_in(raw: &Value, dossier: GradeDossier, mapper: &str) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new(mapper);
    health.received = 1;
    match grade_value(raw, dossier, &mut health) {
        Some(value) => {
            health.mapped = 1;
            MapperOutcome::new(value, health)
        }
        None => {
            health.dropped = 1;
            MapperOutcome::new(Value::Null, health)
        }
    }
}

/// Map a progress-dossier result list to Friday `Grade[]`.
pub fn map_grades(raw: &Value) -> Value {
    map_grades_with_health(raw).value
}

pub fn map_grades_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("grades");
    let values = grades_into(raw, GradeDossier::Progress, &mut health);
    MapperOutcome::new(Value::Array(values), health)
}

/// Map an exam-dossier result list to Friday `Grade[]` using `examenWeging`.
pub fn map_grades_exam(raw: &Value) -> Value {
    map_grades_exam_with_health(raw).value
}

pub fn map_grades_exam_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("grades_exam");
    let values = grades_into(raw, GradeDossier::Exam, &mut health);
    MapperOutcome::new(Value::Array(values), health)
}

/// Map recent grades (progress dossier), newest entry first.
pub fn map_recent_grades(raw: &Value) -> Value {
    map_recent_grades_with_health(raw).value
}

pub fn map_recent_grades_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut outcome = map_grades_with_health(raw);
    outcome.health.mapper = "recent_grades".to_string();
    if let Some(items) = outcome.value.as_array_mut() {
        items.sort_by(|a, b| {
            let da = a
                .get("DatumIngevoerd")
                .and_then(Value::as_str)
                .unwrap_or("");
            let db = b
                .get("DatumIngevoerd")
                .and_then(Value::as_str)
                .unwrap_or("");
            let empty_a = da.is_empty();
            let empty_b = db.is_empty();
            empty_a
                .cmp(&empty_b)
                .then_with(|| db.cmp(da))
                .then_with(|| {
                    let ia = a.get("CijferId").and_then(Value::as_i64).unwrap_or(0);
                    let ib = b.get("CijferId").and_then(Value::as_i64).unwrap_or(0);
                    ib.cmp(&ia)
                })
        });
    }
    outcome
}

/// Map one result/grade row to a Friday `CijferKolom`.
pub fn map_grade_column(raw: &Value) -> Value {
    map_grade_column_with_health(raw).value
}

pub fn map_grade_column_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("grade_column");
    health.received = 1;
    if raw.is_object() {
        health.mapped = 1;
        let value = map_grade_column_value(raw, Some(&mut health));
        MapperOutcome::new(value, health)
    } else {
        health.dropped = 1;
        MapperOutcome::new(Value::Null, health)
    }
}

/// Map result/column rows (or an averages payload) to unique `CijferKolom[]`.
pub fn map_grade_columns(raw: &Value) -> Value {
    map_grade_columns_with_health(raw).value
}

pub fn map_grade_columns_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("grade_columns");
    let mut out: Vec<Value> = Vec::new();
    let mut seen: BTreeSet<i64> = BTreeSet::new();
    let push_column = |column: Value, out: &mut Vec<Value>, seen: &mut BTreeSet<i64>| {
        let id = column.get("Id").and_then(Value::as_i64).unwrap_or(0);
        if seen.insert(id) {
            out.push(column);
        }
    };

    if let Some(gemiddelden) = get(raw, "gemiddelden").and_then(Value::as_array) {
        for (index, item) in gemiddelden.iter().enumerate() {
            health.received += 1;
            if item.is_object() {
                health.mapped += 1;
                let average = map_average_value(item, index, &mut health);
                if let Some(column) = average.get("CijferKolom").cloned() {
                    push_column(column, &mut out, &mut seen);
                }
            } else {
                health.dropped += 1;
            }
        }
    } else if let Some(items) = list_items(raw).or_else(|| {
        if is_single_object_with(
            raw,
            &["type", "toetscode", "resultaatkolom", "omschrijving"],
        ) {
            Some(vec![raw])
        } else {
            None
        }
    }) {
        for item in items {
            health.received += 1;
            if item.is_object() {
                health.mapped += 1;
                let column = map_grade_column_value(item, Some(&mut health));
                push_column(column, &mut out, &mut seen);
            } else {
                health.dropped += 1;
            }
        }
    }
    MapperOutcome::new(Value::Array(out), health)
}

fn average_subject_key(item: &Value) -> (Option<Value>, String) {
    let vak = get_path(item, &["vakkeuze", "vak"]).or_else(|| get_path(item, &["vak"]));
    let uuid = vak
        .and_then(|v| v.get("UUID").or_else(|| v.get("uuid")))
        .and_then(value_text);
    let naam = vak.and_then(subject_name);
    let afkorting = vak.and_then(subject_abbreviation);
    let key = uuid
        .clone()
        .or_else(|| naam.clone())
        .or_else(|| afkorting.clone())
        .unwrap_or_else(|| item.to_string());
    let subject = vak.map(|v| {
        let id = subject_id(v, naam.as_deref().or(afkorting.as_deref()));
        json!({
            "Id": if id == 0 { Value::Null } else { json!(id) },
            "Afkorting": afkorting.unwrap_or_default(),
            "Omschrijving": naam.or_else(|| uuid.clone()).unwrap_or_default(),
            "Volgnr": 0,
        })
    });
    (subject, key)
}

fn map_average_value(item: &Value, index: usize, health: &mut MapperHealth) -> Value {
    let (vak, subject_key) = average_subject_key(item);
    let main = get_path(item, &["voortgangsdossierResultaat"]).unwrap_or(&Value::Null);
    let formatted = str_at(main, &["formattedResultaat"])
        .or_else(|| f64_at(main, &["cijfer"]).map(format_number_nl));
    if formatted.is_none() {
        health.note_empty("CijferStr");
    }
    let voldoende = bool_at(main, &["isVoldoende"]);
    if voldoende.is_none() {
        health.note_empty("IsVoldoende");
    }
    let id = stable_id(&format!("average:{subject_key}"));
    let niveau = clean_field(item, &["niveauOmschrijving"])
        .or_else(|| clean_field(item, &["afwijkendNiveauOmschrijving"]));
    let vak_vrijstelling = get_path(item, &["vakkeuze", "vrijstelling"])
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let column_id = stable_id(&format!("average-column:{subject_key}"));
    let _ = index;
    json!({
        "CijferId": id,
        "CijferStr": formatted,
        "IsVoldoende": voldoende.unwrap_or(false),
        "IngevoerdDoor": Value::Null,
        "DatumIngevoerd": Value::Null,
        "Weging": Value::Null,
        "Inhalen": false,
        "Vrijstelling": false,
        "TeltMee": false,
        "CijferKolom": {
            "Id": column_id,
            "KolomNaam": "Gemiddelde",
            "KolomNummer": Value::Null,
            "KolomVolgNummer": Value::Null,
            "KolomKop": "Gemiddelde",
            "KolomOmschrijving": niveau.clone().unwrap_or_else(|| "Gemiddelde".to_string()),
            "KolomSoort": 2,
            "IsHerkansingKolom": false,
            "IsDocentKolom": false,
            "HeeftOnderliggendeKolommen": false,
            "IsPTAKolom": false,
        },
        "CijferKolomIdEloOpdracht": Value::Null,
        "Docent": Value::Null,
        "VakOntheffing": false,
        "VakVrijstelling": vak_vrijstelling,
        "CijferPeriode": Value::Null,
        "Vak": vak.unwrap_or(Value::Null),
        "description": format!("Gemiddelde{}", niveau.map(|n| format!(" · {n}")).unwrap_or_default()),
        "test_date": Value::Null,
        "extra_weight": Value::Null,
        "hiddenSince": Value::Null,
    })
}

/// Map Somtoday subject averages (`vakgemiddelden`) to average `Grade` rows
/// (`CijferKolom.KolomSoort = 2`) so Friday's school-average comparison shows
/// Somtoday's published value.
pub fn map_averages(raw: &Value) -> Value {
    map_averages_with_health(raw).value
}

pub fn map_averages_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("averages");
    let items: Vec<&Value> = get(raw, "gemiddelden")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().collect())
        .or_else(|| list_items(raw))
        .unwrap_or_default();
    let mut out = Vec::new();
    for (index, item) in items.into_iter().enumerate() {
        health.received += 1;
        if item.is_object() {
            health.mapped += 1;
            out.push(map_average_value(item, index, &mut health));
        } else {
            health.dropped += 1;
        }
    }
    MapperOutcome::new(Value::Array(out), health)
}

/// Combine mapped progress grades with Somtoday's published subject averages
/// (`KolomSoort = 2` rows). Friday's existing `schoolAverages` /
/// `compareWithSchool` reads those rows so a differing school average is shown
/// alongside the app-computed value.
pub fn map_grades_with_averages(raw_grades: &Value, raw_averages: &Value) -> Value {
    map_grades_with_averages_with_health(raw_grades, raw_averages).value
}

pub fn map_grades_with_averages_with_health(
    raw_grades: &Value,
    raw_averages: &Value,
) -> MapperOutcome<Value> {
    let grades_out = map_grades_with_health(raw_grades);
    let averages_out = map_averages_with_health(raw_averages);
    let mut health = MapperHealth::new("grades_with_averages");
    health.received = grades_out.health.received + averages_out.health.received;
    health.mapped = grades_out.health.mapped + averages_out.health.mapped;
    health.dropped = grades_out.health.dropped + averages_out.health.dropped;
    health.merge_empty(&grades_out.health);
    health.merge_empty(&averages_out.health);
    let mut out = grades_out.value.as_array().cloned().unwrap_or_default();
    out.extend(averages_out.value.as_array().cloned().unwrap_or_default());
    MapperOutcome::new(Value::Array(out), health)
}

// ---------------------------------------------------------------------------
// Placements, schoolyears, student/account
// ---------------------------------------------------------------------------

fn placement_uuid(raw: &Value) -> Option<String> {
    str_at(raw, &["UUID", "uuid"])
}

fn map_placement_value(raw: &Value, health: &mut MapperHealth) -> Option<Value> {
    raw.as_object()?;
    let uuid = placement_uuid(raw);
    let id = uuid
        .as_deref()
        .map(stable_id)
        .unwrap_or_else(|| fallback_record_id("placement", raw));
    let huidig = bool_at(raw, &["huidig"]).unwrap_or(false);
    if bool_at(raw, &["huidig"]).is_none() {
        health.note_empty("huidig");
    }
    let leerjaar = i64_at(raw, &["leerjaar"]);
    let stamgroep = clean_field(raw, &["stamgroepnaam"]);
    let opleiding = clean_field(raw, &["opleidingsnaam"]);
    let schooljaar =
        str_path(raw, &["schooljaar", "naam"]).or_else(|| clean_field(raw, &["schooljaar"]));
    let vestiging =
        str_path(raw, &["vestiging", "naam"]).or_else(|| clean_field(raw, &["vestiging"]));
    let vanaf = date_at(raw, &["vanafDatum"]);
    let tot = date_at(raw, &["totDatum"]);
    if uuid.is_none() {
        health.note_empty("UUID");
    }
    if stamgroep.is_none() {
        health.note_empty("stamgroepnaam");
    }
    if opleiding.is_none() {
        health.note_empty("opleidingsnaam");
    }
    if vanaf.is_none() {
        health.note_empty("vanafDatum");
    }
    if tot.is_none() {
        health.note_empty("totDatum");
    }
    Some(json!({
        "Id": id,
        "UUID": uuid.unwrap_or_default(),
        "huidig": huidig,
        "leerjaar": leerjaar,
        "stamgroepnaam": stamgroep,
        "opleidingsnaam": opleiding,
        "schooljaar": schooljaar,
        "vestiging": vestiging,
        "vanafDatum": vanaf,
        "totDatum": tot,
    }))
}

/// Map `/plaatsingen` items to normalized placement objects (documented shape;
/// `Id` is the stable hash used for `Schoolyear.id`).
pub fn map_placements(raw: &Value) -> Value {
    map_placements_with_health(raw).value
}

pub fn map_placements_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("placements");
    let items = list_items(raw).unwrap_or_default();
    let mut out = Vec::new();
    for item in items {
        health.received += 1;
        if let Some(value) = map_placement_value(item, &mut health) {
            health.mapped += 1;
            out.push(value);
        } else {
            health.dropped += 1;
        }
    }
    out.sort_by(|a, b| {
        let va = a.get("vanafDatum").and_then(Value::as_str).unwrap_or("");
        let vb = b.get("vanafDatum").and_then(Value::as_str).unwrap_or("");
        vb.cmp(va).then_with(|| {
            let ia = a.get("Id").and_then(Value::as_i64).unwrap_or(0);
            let ib = b.get("Id").and_then(Value::as_i64).unwrap_or(0);
            ia.cmp(&ib)
        })
    });
    MapperOutcome::new(Value::Array(out), health)
}

fn map_schoolyear_value(
    placement: Option<&Value>,
    current: Option<&Value>,
    health: &mut MapperHealth,
) -> Value {
    let p = placement.unwrap_or(&Value::Null);
    let c = current.unwrap_or(&Value::Null);
    let uuid = placement_uuid(p);
    let id = uuid
        .as_deref()
        .map(stable_id)
        .or_else(|| {
            if placement.is_some() {
                Some(fallback_record_id("placement", p))
            } else {
                let name = str_at(c, &["naam"]).unwrap_or_default();
                let start = date_at(c, &["vanafDatum"]).unwrap_or_default();
                Some(stable_id(&format!("schoolyear:{name}:{start}")))
            }
        })
        .unwrap_or_else(|| stable_id("schoolyear"));
    if placement.is_some() && uuid.is_none() {
        health.note_empty("id");
    }

    let begin = date_at(p, &["vanafDatum"]).or_else(|| date_at(c, &["vanafDatum"]));
    let einde = date_at(p, &["totDatum"]).or_else(|| date_at(c, &["totDatum"]));
    if begin.is_none() {
        health.note_empty("begin");
    }
    if einde.is_none() {
        health.note_empty("einde");
    }
    let begin = begin.unwrap_or_default();
    let einde = einde.unwrap_or_default();

    let opleiding = clean_field(p, &["opleidingsnaam"]);
    let stamgroep = clean_field(p, &["stamgroepnaam"]);
    let studie_code = opleiding.clone().unwrap_or_default();
    if studie_code.is_empty() {
        health.note_empty("studie.code");
    }
    let studie_omschrijving = opleiding.clone();
    let groep = stamgroep.clone().map(|name| {
        json!({
            "id": Value::Null,
            "code": name,
            "omschrijving": name,
        })
    });
    if groep.is_none() {
        health.note_empty("groep");
    }
    let lesperiode_naam = str_path(p, &["schooljaar", "naam"])
        .or_else(|| clean_field(p, &["schooljaar"]))
        .or_else(|| str_at(c, &["naam"]))
        .unwrap_or_else(|| {
            if begin.len() >= 4 {
                let year = begin[..4].parse::<i32>().ok();
                match year {
                    Some(y) => format!("{}-{}", y, y + 1),
                    None => String::new(),
                }
            } else {
                String::new()
            }
        });
    if lesperiode_naam.is_empty() {
        health.note_empty("lesperiode.code");
    }

    json!({
        "id": id,
        "studie": {
            "id": Value::Null,
            "code": studie_code,
            "omschrijving": studie_omschrijving,
        },
        "groep": groep,
        "lesperiode": {"code": lesperiode_naam},
        "profielen": [],
        "persoonlijke_mentor": Value::Null,
        "begin": begin,
        "einde": einde,
        "is_zitten_blijver": Value::Null,
        "indicatie": Value::Null,
        "opleiding_code": Value::Null,
        "is_hoofd_aanmelding": Value::Null,
    })
}

/// Map Somtoday placements (+ optional `/schooljaren/huidig`) to Friday
/// `Schoolyear[]`. `id` is the stable hash of the placement `UUID`; if there
/// are no placements, one schoolyear is derived from `current`.
pub fn map_schoolyears(placements_raw: &Value, current: Option<&Value>) -> Value {
    map_schoolyears_with_health(placements_raw, current).value
}

pub fn map_schoolyears_with_health(
    placements_raw: &Value,
    current: Option<&Value>,
) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("schoolyears");
    let current = current.filter(|v| v.is_object());
    let items = list_items(placements_raw).unwrap_or_default();
    let mut out: Vec<Value> = Vec::new();
    let mut seen_ids: BTreeSet<i64> = BTreeSet::new();
    let mut current_matched = false;

    for placement in items {
        health.received += 1;
        if !placement.is_object() {
            health.dropped += 1;
            continue;
        }
        let name = str_path(placement, &["schooljaar", "naam"])
            .or_else(|| clean_field(placement, &["schooljaar"]));
        let matches_current = current
            .and_then(|c| str_at(c, &["naam"]))
            .map(|cname| name.as_deref() == Some(cname.as_str()))
            .unwrap_or(false)
            || (bool_at(placement, &["huidig"]).unwrap_or(false) && current.is_some());
        if matches_current {
            current_matched = true;
        }
        let value = map_schoolyear_value(
            Some(placement),
            if matches_current { current } else { None },
            &mut health,
        );
        let id = value.get("id").and_then(Value::as_i64).unwrap_or(0);
        if seen_ids.insert(id) {
            health.mapped += 1;
            out.push(value);
        } else {
            health.dropped += 1;
        }
    }
    if out.is_empty() {
        if let Some(current) = current {
            health.received += 1;
            health.mapped += 1;
            out.push(map_schoolyear_value(None, Some(current), &mut health));
        }
    } else if let Some(current) = current {
        // If the current year exists but no placement matched its name, append
        // it so the selector can always show the running school year.
        let current_name = str_at(current, &["naam"]);
        let already_present = current_name
            .as_deref()
            .map(|name| {
                out.iter().any(|row| {
                    row.get("lesperiode")
                        .and_then(|l| l.get("code"))
                        .and_then(Value::as_str)
                        == Some(name)
                })
            })
            .unwrap_or(false);
        if !current_matched && !already_present && current_name.is_some() {
            health.received += 1;
            health.mapped += 1;
            out.push(map_schoolyear_value(None, Some(current), &mut health));
        }
    }
    out.sort_by(|a, b| {
        let ba = a.get("begin").and_then(Value::as_str).unwrap_or("");
        let bb = b.get("begin").and_then(Value::as_str).unwrap_or("");
        bb.cmp(ba).then_with(|| {
            let ia = a.get("id").and_then(Value::as_i64).unwrap_or(0);
            let ib = b.get("id").and_then(Value::as_i64).unwrap_or(0);
            ia.cmp(&ib)
        })
    });
    MapperOutcome::new(Value::Array(out), health)
}

fn initials_from_name(name: &str) -> String {
    let mut out = String::new();
    for part in name.split_whitespace() {
        if let Some(first) = part.chars().next() {
            out.push(first.to_ascii_uppercase());
            out.push('.');
        }
    }
    out
}

fn map_student_value(raw: &Value, health: &mut MapperHealth) -> Option<Value> {
    let obj = raw.as_object()?;
    let id = link_id(raw)
        .or_else(|| {
            obj.get("id")
                .or_else(|| obj.get("Id"))
                .and_then(as_i64_value)
        })
        .or_else(|| obj.get("leerlingId").and_then(as_i64_value));
    if id.is_none() {
        health.note_empty("Id");
    }
    let roepnaam = clean_field(raw, &["roepnaam"]);
    if roepnaam.is_none() {
        health.note_empty("Roepnaam");
    }
    let tussenvoegsel = clean_field(raw, &["tussenvoegsel", "voorvoegsel"]);
    let achternaam = clean_field(raw, &["achternaam"]).unwrap_or_default();
    if achternaam.is_empty() {
        health.note_empty("Achternaam");
    }
    let officiele_voornamen = clean_field(raw, &["officieleVoornamen", "officiele_voornamen"]);
    let voorletters = clean_field(raw, &["voorletters"]).or_else(|| {
        roepnaam
            .as_deref()
            .map(initials_from_name)
            .filter(|s| !s.is_empty())
    });
    if voorletters.is_none() {
        health.note_empty("Voorletters");
    }
    let officiele_tussenvoegsels = clean_field(
        raw,
        &["officieleTussenvoegsels", "officiele_tussenvoegsels"],
    );
    let officiele_achternaam = clean_field(raw, &["officieleAchternaam", "officiele_achternaam"])
        .or_else(|| {
            if achternaam.is_empty() {
                None
            } else {
                Some(achternaam.clone())
            }
        });
    let geboortedatum = str_at(raw, &["geboortedatum"])
        .and_then(|s| format_ymd(&s))
        .unwrap_or_default();
    if geboortedatum.is_empty() {
        health.note_empty("Geboortedatum");
    }
    Some(json!({
        "Id": id.unwrap_or(0),
        "Roepnaam": roepnaam,
        "Tussenvoegsel": tussenvoegsel,
        "Achternaam": achternaam,
        "OfficieleVoornamen": officiele_voornamen,
        "Voorletters": voorletters,
        "OfficieleTussenvoegsels": officiele_tussenvoegsels,
        "OfficieleAchternaam": officiele_achternaam,
        "Geboortedatum": geboortedatum,
        "GeboorteAchternaam": Value::Null,
        "GeboortenaamTussenvoegsel": Value::Null,
        "GebruikGeboortenaam": bool_at(raw, &["gebruikGeboortenaam"]).unwrap_or(false),
    }))
}

/// Map `/leerlingen/{id}` to an `AccountPerson` (Friday target shape).
pub fn map_student(raw: &Value) -> Value {
    map_student_with_health(raw).value
}

pub fn map_student_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("student");
    health.received = 1;
    match raw.as_object() {
        Some(_) => {
            let value = map_student_value(raw, &mut health).unwrap_or(Value::Null);
            health.mapped = 1;
            MapperOutcome::new(value, health)
        }
        None => {
            health.dropped = 1;
            MapperOutcome::new(Value::Null, health)
        }
    }
}

fn restriction_permissions(restrictie: &Value) -> Vec<Value> {
    let Some(obj) = restrictie.as_object() else {
        return Vec::new();
    };
    let mut perms: Vec<Value> = obj
        .iter()
        .filter_map(|(key, value)| {
            if key == "leerlingId" || key == "vestigingsId" {
                return None;
            }
            let granted = value.as_bool()?;
            Some(json!({
                "Naam": key,
                "AccessType": if granted { vec!["Read".to_string()] } else { Vec::<String>::new() },
            }))
        })
        .collect();
    perms.sort_by(|a, b| {
        let na = a.get("Naam").and_then(Value::as_str).unwrap_or("");
        let nb = b.get("Naam").and_then(Value::as_str).unwrap_or("");
        na.cmp(nb)
    });
    perms
}

/// Map `/account/me?additional=restricties` (+ optional student / school data)
/// to a Friday `Account` (`UuId`, `Persoon`, `Groep` with restriction flags).
pub fn map_account(raw: &Value, student: Option<&Value>, school: Option<&Value>) -> Value {
    map_account_with_health(raw, student, school).value
}

pub fn map_account_with_health(
    raw: &Value,
    student: Option<&Value>,
    school: Option<&Value>,
) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("account");
    health.received = 1;
    if !raw.is_object() {
        health.dropped = 1;
        return MapperOutcome::new(Value::Null, health);
    }

    let account_persoon = get(raw, "persoon");
    let student_source = student
        .filter(|v| v.is_object())
        .or(account_persoon.filter(|v| v.is_object()));
    let mut person = match student_source {
        Some(source) => map_student_value(source, &mut health).unwrap_or(Value::Null),
        None => {
            health.note_empty("Persoon");
            json!({
                "Id": 0,
                "Roepnaam": Value::Null,
                "Tussenvoegsel": Value::Null,
                "Achternaam": "",
                "OfficieleVoornamen": Value::Null,
                "Voorletters": "",
                "OfficieleTussenvoegsels": Value::Null,
                "OfficieleAchternaam": Value::Null,
                "Geboortedatum": "",
                "GeboorteAchternaam": Value::Null,
                "GeboortenaamTussenvoegsel": Value::Null,
                "GebruikGeboortenaam": false,
            })
        }
    };
    if let Some(obj) = person.as_object_mut() {
        // Keep the exact target shape even if a source field was missing.
        obj.insert("GeboortenaamTussenvoegsel".to_string(), Value::Null);
        obj.insert(
            "GebruikGeboortenaam".to_string(),
            json!(student_source
                .and_then(|s| bool_at(s, &["gebruikGeboortenaam"]))
                .unwrap_or(false)),
        );
    }

    let restricties_items: Vec<&Value> =
        get_path(raw, &["additionalObjects", "restricties", "items"])
            .and_then(Value::as_array)
            .map(|arr| arr.iter().collect())
            .unwrap_or_default();
    if let Some(first) = restricties_items.first() {
        if person.get("Id").and_then(Value::as_i64).unwrap_or(0) == 0 {
            if let Some(id) = first.get("leerlingId").and_then(as_i64_value) {
                if let Some(obj) = person.as_object_mut() {
                    obj.insert("Id".to_string(), json!(id));
                }
            }
        }
    }

    let uuid = str_at(raw, &["UUID", "uuid"])
        .or_else(|| clean_field(raw, &["gebruikersnaam"]))
        .or_else(|| student_source.and_then(|s| str_at(s, &["UUID", "uuid"])))
        .or_else(|| {
            if let Some(id) = person
                .get("Id")
                .and_then(Value::as_i64)
                .filter(|id| *id > 0)
            {
                Some(format!("somtoday-leerling-{id}"))
            } else {
                None
            }
        })
        .unwrap_or_default();
    if uuid.is_empty() {
        health.note_empty("UuId");
    }

    let stamgroep = student
        .and_then(|s| {
            get_path(s, &["additionalObjects", "stamgroep"]).and_then(|v| {
                if let Some(obj) = v.as_object() {
                    obj.get("naam")
                        .or_else(|| obj.get("code"))
                        .and_then(clean_plain)
                } else {
                    clean_plain(v)
                }
            })
        })
        .or_else(|| school.and_then(|s| clean_field(s, &["stamgroepnaam"])));
    let school_name = school
        .and_then(|s| clean_field(s, &["instellingsnaam"]))
        .or_else(|| clean_field(raw, &["orgname", "schoolName", "instellingsnaam"]));
    let group_name = stamgroep
        .clone()
        .or_else(|| school_name.clone())
        .unwrap_or_else(|| "Somtoday".to_string());

    let mut groups: Vec<Value> = Vec::new();
    if restricties_items.is_empty() {
        if stamgroep.is_some() || school_name.is_some() {
            groups.push(json!({
                "Naam": group_name,
                "Privileges": [],
                "Links": Value::Null,
            }));
        }
    } else {
        let restriction_count = restricties_items.len();
        for item in &restricties_items {
            let item = *item;
            let leerling_id = item.get("leerlingId").and_then(as_i64_value);
            let name = match (stamgroep.clone(), restriction_count) {
                (Some(name), 1) => name,
                (Some(name), _) => match leerling_id {
                    Some(id) => format!("{name} ({id})"),
                    None => name,
                },
                (None, _) => match (&school_name, leerling_id) {
                    (Some(school), Some(id)) => format!("{school} ({id})"),
                    (Some(school), None) => school.clone(),
                    (None, Some(id)) => format!("Leerling {id}"),
                    (None, None) => "Somtoday".to_string(),
                },
            };
            let privileges = restriction_permissions(item);
            groups.push(json!({
                "Naam": name,
                "Privileges": privileges,
                "Links": Value::Null,
            }));
        }
    }

    health.mapped = 1;
    MapperOutcome::new(
        json!({
            "UuId": uuid,
            "Persoon": person,
            "Groep": groups,
        }),
        health,
    )
}

/// Map `/leerlingen/verzorger/schoolgegevens` to a small metadata object
/// (`schoolName`, `vestiging`, contact/address details, `mentoren`).
pub fn map_school(raw: &Value) -> Value {
    map_school_with_health(raw).value
}

pub fn map_school_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("school");
    health.received = 1;
    if !raw.is_object() {
        health.dropped = 1;
        return MapperOutcome::new(Value::Null, health);
    }
    let school_name = clean_field(raw, &["instellingsnaam", "schoolName"]);
    if school_name.is_none() {
        health.note_empty("schoolName");
    }
    let vestiging =
        str_path(raw, &["huidigeVestiging", "naam"]).or_else(|| clean_field(raw, &["vestiging"]));
    let mentoren: Option<Vec<String>> = get(raw, "mentoren")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(clean_plain).collect());
    health.mapped = 1;
    MapperOutcome::new(
        json!({
            "schoolName": school_name,
            "vestiging": vestiging,
            "leerjaar": i64_at(raw, &["leerjaar"]),
            "opleiding": clean_field(raw, &["opleidingNaam"]),
            "stamgroep": clean_field(raw, &["stamgroepnaam"]),
            "plaats": clean_field(raw, &["plaats"]),
            "postcode": clean_field(raw, &["postcode"]),
            "straat": clean_field(raw, &["straat"]),
            "telefoon": clean_field(raw, &["telefoonnummer"]),
            "email": clean_field(raw, &["email"]),
            "loopbaan": clean_field(raw, &["loopbaan"]),
            "mentoren": mentoren,
        }),
        health,
    )
}

/// Map `/vakanties/leerling/{id}` (or `/vakanties/verzorger`) to holiday rows
/// `{naam, begin, eind}` sorted by start date.
pub fn map_holidays(raw: &Value) -> Value {
    map_holidays_with_health(raw).value
}

pub fn map_holidays_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("holidays");
    let items = list_items(raw).unwrap_or_default();
    let mut out = Vec::new();
    for item in items {
        health.received += 1;
        if !item.is_object() {
            health.dropped += 1;
            continue;
        }
        let naam = clean_field(item, &["naam"]).unwrap_or_else(|| "Vakantie".to_string());
        let begin = date_at(item, &["beginDatum", "startDatum", "vanafDatum"]).unwrap_or_default();
        let eind = date_at(item, &["eindDatum", "totDatum"]).unwrap_or_default();
        if begin.is_empty() {
            health.note_empty("begin");
        }
        if eind.is_empty() {
            health.note_empty("eind");
        }
        health.mapped += 1;
        out.push(json!({"naam": naam, "begin": begin, "eind": eind}));
    }
    out.sort_by(|a, b| {
        let aa = a.get("begin").and_then(Value::as_str).unwrap_or("");
        let bb = b.get("begin").and_then(Value::as_str).unwrap_or("");
        aa.cmp(bb)
    });
    MapperOutcome::new(Value::Array(out), health)
}

// ---------------------------------------------------------------------------
// Homework / assignments
// ---------------------------------------------------------------------------

fn homework_item(raw: &Value) -> Option<&Value> {
    get(raw, "studiewijzerItem").filter(|v| v.is_object())
}

fn homework_type_to_info_type(raw_type: Option<&str>, health: &mut MapperHealth) -> i32 {
    let normalized = raw_type.map(|s| s.trim().to_ascii_uppercase());
    match normalized.as_deref() {
        Some("HUISWERK") => 1,
        Some("TOETS") => 2,
        Some("GROTE_TOETS") => 3,
        Some("LESSTOF") => 0,
        _ => {
            health.note_empty("InfoType");
            0
        }
    }
}

fn homework_due(raw: &Value) -> (Option<String>, Option<String>) {
    let item = homework_item(raw);
    let afspraak = get(raw, "afspraak");
    let start_raw = afspraak
        .and_then(|a| str_at(a, &["beginDatumTijd"]))
        .or_else(|| str_at(raw, &["datumTijd"]));
    let end_raw = afspraak
        .and_then(|a| str_at(a, &["eindDatumTijd"]))
        .or_else(|| str_at(raw, &["datumTijd"]));
    let start = start_raw.and_then(|s| format_amsterdam_datetime(&s));
    let end = end_raw
        .and_then(|s| format_amsterdam_datetime(&s))
        .or_else(|| {
            let m = item
                .and_then(|i| i.get("inlevermomenten"))
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())?;
            str_at(m, &["eindGeldigheid"]).and_then(|s| format_amsterdam_datetime(&s))
        });
    let fallback_start = start.clone().or_else(|| {
        let m = item
            .and_then(|i| i.get("inlevermomenten"))
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())?;
        str_at(m, &["startGeldigheid"]).and_then(|s| format_amsterdam_datetime(&s))
    });
    (fallback_start, end)
}

fn homework_subject(raw: &Value) -> Option<String> {
    let lesgroep = get_path(raw, &["additionalObjects", "lesgroep"])
        .filter(|v| v.is_object())
        .or_else(|| get(raw, "lesgroep"));
    let vak = lesgroep.and_then(|l| get(l, "vak"));
    vak.and_then(|v| str_at(v, &["naam"]).or_else(|| str_at(v, &["afkorting"])))
        .or_else(|| lesgroep.and_then(|l| str_at(l, &["naam"])))
        .map(|s| plain_text(&s))
        .filter(|s| !s.is_empty())
}

fn homework_vakken(raw: &Value) -> Option<Vec<Value>> {
    let lesgroep = get_path(raw, &["additionalObjects", "lesgroep"])
        .filter(|v| v.is_object())
        .or_else(|| get(raw, "lesgroep"));
    let vak = lesgroep.and_then(|l| get(l, "vak"));
    let vak = vak?;
    let name = subject_name(vak)?;
    let id = subject_id(vak, Some(&name));
    Some(vec![
        json!({"Id": if id == 0 { Value::Null } else { json!(id) }, "Naam": name}),
    ])
}

fn homework_content(raw: &Value, health: &mut MapperHealth) -> (Option<String>, Option<String>) {
    let item = homework_item(raw);
    let topic = item.and_then(|i| clean_field(i, &["onderwerp"]));
    let description = item.and_then(|i| safe_html_field(i, &["omschrijving"]));
    let subject = homework_subject(raw);
    let omschrijving = topic.clone().or_else(|| subject.clone());
    if omschrijving.is_none() {
        health.note_empty("Omschrijving");
    }
    let inhoud = description.clone().or_else(|| {
        topic.as_deref().map(|t| {
            let safe = safe_html_text(t);
            if safe.is_empty() {
                None
            } else {
                Some(safe)
            }
        })?
    });
    if inhoud.is_none() {
        health.note_empty("Inhoud");
    }
    (omschrijving, inhoud)
}

fn homework_attachments(raw: &Value) -> Option<Vec<Value>> {
    let item = homework_item(raw)?;
    let arr = item.get("bijlagen").and_then(Value::as_array)?;
    let out: Vec<Value> = arr.iter().filter_map(map_calendar_attachment).collect();
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn lesson_matches_homework(
    lesson: &Value,
    raw: &Value,
    due_start: Option<&str>,
    subject: Option<&str>,
) -> bool {
    let afspraak = get(raw, "afspraak");
    if let Some(afspraak) = afspraak {
        let candidate_id = afspraak
            .get("uniqueIdentifier")
            .and_then(value_text)
            .map(|uid| stable_id(&uid))
            .or_else(|| link_id(afspraak));
        if let Some(candidate_id) = candidate_id {
            if lesson.get("Id").and_then(Value::as_i64) == Some(candidate_id) {
                return true;
            }
        }
    }
    let Some(due_start) = due_start else {
        return false;
    };
    let lesson_start = lesson.get("Start").and_then(Value::as_str).unwrap_or("");
    if lesson_start.is_empty() || lesson_start != due_start {
        return false;
    }
    match subject {
        Some(subject) => {
            let lesson_subject = lesson
                .get("Vakken")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|v| v.get("Naam"))
                .and_then(Value::as_str)
                .or_else(|| lesson.get("Omschrijving").and_then(Value::as_str))
                .unwrap_or("");
            lesson_subject.eq_ignore_ascii_case(subject)
                || lesson_subject
                    .to_ascii_lowercase()
                    .contains(&subject.to_ascii_lowercase())
                || subject
                    .to_ascii_lowercase()
                    .contains(&lesson_subject.to_ascii_lowercase())
        }
        None => true,
    }
}

fn append_inhoud(obj: &mut serde_json::Map<String, Value>, content: &str) {
    let existing = obj
        .get("Inhoud")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let combined = if existing.trim().is_empty() {
        content.to_string()
    } else if existing.contains(content) {
        existing
    } else {
        format!("{existing}<br>{content}")
    };
    obj.insert("Inhoud".to_string(), Value::String(combined));
}

fn map_homework_into_calendar(
    calendar_raw: &Value,
    homework_raw: &Value,
    health: &mut MapperHealth,
) -> Vec<Value> {
    let mut events = calendar_events_into(calendar_raw, health);
    let homework_items = list_items(homework_raw).unwrap_or_default();
    for raw in homework_items {
        health.received += 1;
        if raw.as_object().is_none() || homework_item(raw).is_none() {
            health.dropped += 1;
            continue;
        }
        let item = homework_item(raw).unwrap();
        let raw_type = str_at(item, &["huiswerkType"]);
        let info_type = homework_type_to_info_type(raw_type.as_deref(), health);
        let (omschrijving, inhoud) = homework_content(raw, health);
        let subject = homework_subject(raw);
        let (due_start, due_end) = homework_due(raw);
        if due_start.is_none() {
            health.note_empty("Start");
        }
        if due_end.is_none() {
            health.note_empty("Einde");
        }
        let attachments = homework_attachments(raw);

        let matched_index = events.iter().position(|lesson| {
            lesson_matches_homework(lesson, raw, due_start.as_deref(), subject.as_deref())
        });

        if let Some(index) = matched_index {
            if let Some(lesson) = events.get_mut(index) {
                if let Some(obj) = lesson.as_object_mut() {
                    let existing_info =
                        obj.get("InfoType").and_then(Value::as_i64).unwrap_or(0) as i32;
                    obj.insert("InfoType".to_string(), json!(existing_info.max(info_type)));
                    if let Some(content) = &inhoud {
                        append_inhoud(obj, content);
                    } else if let Some(title) = &omschrijving {
                        let safe = safe_html_text(title);
                        if !safe.is_empty() {
                            append_inhoud(obj, &safe);
                        }
                    }
                    if obj
                        .get("Omschrijving")
                        .and_then(Value::as_str)
                        .map(|s| s.is_empty())
                        .unwrap_or(true)
                    {
                        if let Some(title) = &omschrijving {
                            obj.insert("Omschrijving".to_string(), json!(title));
                        }
                    }
                    if let Some(attachments) = &attachments {
                        let mut combined = obj
                            .get("Bijlagen")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        for attachment in attachments {
                            let id = attachment.get("Id").cloned().unwrap_or(Value::Null);
                            if !combined.iter().any(|a| a.get("Id") == Some(&id)) {
                                combined.push(attachment.clone());
                            }
                        }
                        obj.insert("HeeftBijlagen".to_string(), json!(true));
                        obj.insert("Bijlagen".to_string(), Value::Array(combined));
                    }
                }
                health.mapped += 1;
            }
        } else {
            // Unmatched homework becomes its own calendar entry.
            let id = link_id(raw)
                .map(|id| stable_id(&format!("homework:{id}")))
                .or_else(|| link_id(item).map(|id| stable_id(&format!("homework:{id}"))))
                .unwrap_or_else(|| stable_id(&format!("homework:{}", raw)));
            let start = due_start.clone().unwrap_or_default();
            let end = due_end.clone().unwrap_or_else(|| start.clone());
            let locatie = get(raw, "afspraak")
                .and_then(|a| clean_field(a, &["locatie"]))
                .or_else(|| clean_field(raw, &["locatie"]));
            let docenten = map_docent_list(get(raw, "afspraak").unwrap_or(&Value::Null));
            let vakken = homework_vakken(raw);
            let valeur = json!({
                "Id": id,
                "Start": start,
                "Einde": end,
                "LesuurVan": Value::Null,
                "LesuurTotMet": Value::Null,
                "DuurtHeleDag": false,
                "Omschrijving": omschrijving,
                "Lokatie": locatie,
                "Status": 1,
                "Type": 13,
                "Subtype": Value::Null,
                "IsOnlineDeelname": Value::Null,
                "WeergaveType": Value::Null,
                "Inhoud": inhoud,
                "InfoType": info_type,
                "Aantekening": Value::Null,
                "Opmerking": Value::Null,
                "Afgerond": false,
                "HerhaalStatus": Value::Null,
                "Vakken": vakken,
                "Docenten": docenten,
                "Lokalen": locatie.clone().map(|room| vec![json!({"Naam": room})]),
                "OpdrachtId": Value::Null,
                "HeeftBijlagen": attachments.is_some(),
                "Bijlagen": attachments,
                "Links": Value::Null,
                "Afwezigheid": Value::Null,
                "self_url": Value::Null,
                "merged_absence": Value::Null,
            });
            events.push(valeur);
            health.mapped += 1;
        }
    }
    sort_calendar_events(&mut events);
    events
}

/// Merge homework items into a mapped timetable: matching lessons receive the
/// homework (`InfoType`, sanitized `Inhoud`, attachments); unmatched homework
/// items become their own `CalendarEvent` entries.
pub fn map_calendar_with_homework(calendar_raw: &Value, homework_raw: &Value) -> Value {
    map_calendar_with_homework_with_health(calendar_raw, homework_raw).value
}

pub fn map_calendar_with_homework_with_health(
    calendar_raw: &Value,
    homework_raw: &Value,
) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("calendar_with_homework");
    let events = map_homework_into_calendar(calendar_raw, homework_raw, &mut health);
    MapperOutcome::new(Value::Array(events), health)
}

/// Convenience wrapper with homework first (same result as
/// [`map_calendar_with_homework`]).
pub fn map_homework_to_calendar(homework_raw: &Value, calendar_raw: &Value) -> Value {
    map_calendar_with_homework(calendar_raw, homework_raw)
}

pub fn map_homework_to_calendar_with_health(
    homework_raw: &Value,
    calendar_raw: &Value,
) -> MapperOutcome<Value> {
    map_calendar_with_homework_with_health(calendar_raw, homework_raw)
}

fn assignment_status(
    raw: &Value,
    item: Option<&Value>,
    ingeleverd: Option<&str>,
    beoordeling: Option<&str>,
    beoordeeld_op: Option<&str>,
) -> i32 {
    if bool_at(raw, &["afgesloten"]).unwrap_or(false) {
        return 5;
    }
    if beoordeling.is_some() || beoordeeld_op.is_some() {
        return 3;
    }
    let status_text = get_path(
        raw,
        &[
            "additionalObjects",
            "leerlingenMetInleveringStatus",
            "items",
        ],
    )
    .and_then(Value::as_array)
    .and_then(|arr| arr.first())
    .and_then(|entry| str_at(entry, &["status"]))
    .or_else(|| item.and_then(|i| str_at(i, &["inleverStatus"])))
    .map(|s| s.to_ascii_uppercase());
    match status_text.as_deref() {
        Some("AKKOORD") => 3,
        Some("TE_BEOORDELEN") | Some("IN_BEHANDELING") => 1,
        Some("HEROPEND") => 2,
        _ => {
            if ingeleverd.is_some() {
                1
            } else {
                2
            }
        }
    }
}

fn deadline_from_homework(raw: &Value) -> Option<String> {
    let item = homework_item(raw)?;
    let moments = item.get("inlevermomenten").and_then(Value::as_array);
    if let Some(moments) = moments {
        if let Some(last) = moments
            .iter()
            .rev()
            .find(|m| m.get("eindGeldigheid").and_then(value_text).is_some())
        {
            if let Some(raw_date) = str_at(last, &["eindGeldigheid"]) {
                if let Some(formatted) = format_amsterdam_datetime(&raw_date) {
                    return Some(formatted);
                }
            }
        }
    }
    str_at(raw, &["datumTijd"]).and_then(|s| format_amsterdam_datetime(&s))
}

fn homework_status_from_additional(raw: &Value) -> Option<String> {
    get_path(
        raw,
        &[
            "additionalObjects",
            "leerlingenMetInleveringStatus",
            "items",
        ],
    )
    .and_then(Value::as_array)
    .and_then(|arr| arr.first())
    .and_then(|entry| str_at(entry, &["verzendDatum"]))
    .and_then(|s| format_amsterdam_datetime(&s))
}

fn map_assignment_value(raw: &Value, health: &mut MapperHealth) -> Option<Value> {
    raw.as_object()?;
    let item = homework_item(raw);
    let id = link_id(raw)
        .or_else(|| item.and_then(link_id))
        .filter(|id| *id > 0 && *id <= MAX_SAFE_ID)
        .unwrap_or_else(|| fallback_record_id("assignment", raw));

    let links = map_link_list(get_any(raw, &["links", "Links"]))
        .map(Value::Array)
        .unwrap_or_else(|| json!([]));
    let titel = item
        .and_then(|i| clean_field(i, &["onderwerp"]))
        .unwrap_or_default();
    if titel.is_empty() {
        health.note_empty("Titel");
    }
    let vak = homework_subject(raw);
    if vak.is_none() {
        health.note_empty("Vak");
    }
    let deadline = deadline_from_homework(raw).unwrap_or_default();
    if deadline.is_empty() {
        health.note_empty("InleverenVoor");
    }
    let ingeleverd = homework_status_from_additional(raw);
    if ingeleverd.is_none() {
        health.note_empty("IngeleverdOp");
    }
    let beoordeling = item.and_then(|i| clean_field(i, &["beoordeling", "resultaat"]));
    let beoordeeld_op = str_at(raw, &["beoordeeldOp", "beoordelingDatum"])
        .and_then(|s| format_amsterdam_datetime(&s));
    let status = assignment_status(
        raw,
        item,
        ingeleverd.as_deref(),
        beoordeling.as_deref(),
        beoordeeld_op.as_deref(),
    );
    let afgesloten = bool_at(raw, &["afgesloten"]).unwrap_or(status == 5);
    let docenten = map_docent_list(
        get_path(raw, &["additionalObjects", "lesgroep"])
            .or_else(|| get(raw, "lesgroep"))
            .unwrap_or(&Value::Null),
    );
    let omschrijving = item.and_then(|i| safe_html_field(i, &["omschrijving"]));
    if omschrijving.is_none() {
        health.note_empty("Omschrijving");
    }
    let bijlagen: Option<Vec<Value>> = item
        .and_then(|i| i.get("bijlagen"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(map_assignment_attachment)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());
    let is_te_laat = bool_at(raw, &["isTeLaat", "teLaat"]);
    let mag_inleveren = bool_at(raw, &["magInleveren"]).unwrap_or(false);
    let opnieuw_inleveren = bool_at(raw, &["opnieuwInleveren"]).unwrap_or(false);
    let version_id = stable_id(&format!("assignment-version:{id}:1"));
    let version = json!({
        "Id": version_id,
        "Vak": vak,
        "Status": status,
        "OpdrachtId": id,
        "LeerlingOpmerking": Value::Null,
        "DocentOpmerking": Value::Null,
        "InleverenVoor": if deadline.is_empty() { Value::Null } else { json!(deadline) },
        "IngeleverdOp": ingeleverd,
        "GestartOp": Value::Null,
        "Beoordeling": beoordeling,
        "BeoordeeldOp": beoordeeld_op,
        "VersieNummer": 1,
        "IsTeLaat": is_te_laat,
        "Omschrijving": omschrijving,
        "Links": Value::Null,
        "LeerlingBijlagen": Value::Null,
        "FeedbackBijlagen": Value::Null,
    });

    Some(json!({
        "Id": id,
        "Links": links,
        "Titel": titel,
        "Vak": vak,
        "InleverenVoor": deadline,
        "IngeleverdOp": ingeleverd,
        "StatusLaatsteOpdrachtVersie": status,
        "LaatsteOpdrachtVersienummer": 1,
        "Docenten": docenten,
        "Omschrijving": omschrijving,
        "Beoordeling": beoordeling,
        "BeoordeeldOp": beoordeeld_op,
        "OpnieuwInleveren": opnieuw_inleveren,
        "Afgesloten": afgesloten,
        "IsTeLaat": is_te_laat,
        "MagInleveren": mag_inleveren,
        "Bijlagen": bijlagen,
        "VersieNavigatieItems": [version],
    }))
}

/// Map one study-guide item to a Friday `Assignment` (with one
/// `AssignmentVersion` in `VersieNavigatieItems`).
pub fn map_assignment(raw: &Value) -> Value {
    map_assignment_with_health(raw).value
}

pub fn map_assignment_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("assignment");
    health.received = 1;
    match map_assignment_value(raw, &mut health) {
        Some(value) => {
            health.mapped = 1;
            MapperOutcome::new(value, health)
        }
        None => {
            health.dropped = 1;
            MapperOutcome::new(Value::Null, health)
        }
    }
}

/// Map study-guide items (hand-in or all homework) to Friday `Assignment[]`,
/// sorted by deadline ascending.
pub fn map_assignments(raw: &Value) -> Value {
    map_assignments_with_health(raw).value
}

/// Alias for [`map_assignments`] (homework/hand-in study-guide items).
pub fn map_homework(raw: &Value) -> Value {
    map_assignments(raw)
}

pub fn map_homework_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut outcome = map_assignments_with_health(raw);
    outcome.health.mapper = "homework".to_string();
    outcome
}

pub fn map_assignments_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("assignments");
    let items = list_items(raw).unwrap_or_default();
    let mut out = Vec::new();
    for item in items {
        health.received += 1;
        match map_assignment_value(item, &mut health) {
            Some(value) => {
                health.mapped += 1;
                out.push(value);
            }
            None => health.dropped += 1,
        }
    }
    out.sort_by(|a, b| {
        let da = a.get("InleverenVoor").and_then(Value::as_str).unwrap_or("");
        let db = b.get("InleverenVoor").and_then(Value::as_str).unwrap_or("");
        da.is_empty()
            .cmp(&db.is_empty())
            .then_with(|| da.cmp(db))
            .then_with(|| {
                let ia = a.get("Id").and_then(Value::as_i64).unwrap_or(0);
                let ib = b.get("Id").and_then(Value::as_i64).unwrap_or(0);
                ia.cmp(&ib)
            })
    });
    MapperOutcome::new(Value::Array(out), health)
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const FOLDER_INBOX_ID: i64 = 1;
const FOLDER_SENT_ID: i64 = 2;

fn message_active(msg: &Value) -> bool {
    let active =
        get_path(msg, &["additionalObjects", "actiefVoorGebruiker"]).and_then(Value::as_bool);
    let draft = bool_at(msg, &["draft"]).unwrap_or(false);
    active != Some(false) && !draft
}

fn message_sent_by_user(msg: &Value) -> bool {
    get_path(msg, &["additionalObjects", "verzondenDoorGebruiker"])
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn message_priority_high(msg: &Value) -> bool {
    str_at(msg, &["prioriteit"])
        .map(|p| {
            matches!(
                p.trim().to_ascii_uppercase().as_str(),
                "URGENT" | "HOOG" | "HIGH"
            )
        })
        .unwrap_or(false)
}

fn message_sort_timestamp(msg: &Value) -> Option<i64> {
    str_at(msg, &["verzendDatum"]).and_then(|s| timestamp_key(&s))
}

fn newest_message<'a>(messages: &'a [&'a Value]) -> Option<&'a Value> {
    messages.iter().copied().max_by(|a, b| {
        let ta = message_sort_timestamp(a).unwrap_or(0);
        let tb = message_sort_timestamp(b).unwrap_or(0);
        ta.cmp(&tb).then_with(|| {
            // Stable tie-break: later array position is newer when timestamps
            // are absent/equal.
            let ia = messages
                .iter()
                .position(|m| std::ptr::eq(*m, *a))
                .unwrap_or(0);
            let ib = messages
                .iter()
                .position(|m| std::ptr::eq(*m, *b))
                .unwrap_or(0);
            ia.cmp(&ib)
        })
    })
}

fn map_correspondent(correspondent: &Value, index: usize) -> Option<Value> {
    let obj = correspondent.as_object()?;
    let naam = obj
        .get("naam")
        .or_else(|| obj.get("weergavenaam"))
        .and_then(clean_plain)
        .or_else(|| obj.get("initialen").and_then(clean_plain));
    let id = link_id(correspondent)
        .or_else(|| obj.get("id").and_then(as_i64_value))
        .or_else(|| obj.get("leerlingId").and_then(as_i64_value))
        .unwrap_or_else(|| {
            stable_id(&format!(
                "correspondent:{}:{}",
                naam.clone().unwrap_or_default(),
                index
            ))
        });
    let correspondent_type = str_at(correspondent, &["type"]).or_else(|| {
        correspondent
            .get("links")
            .and_then(Value::as_array)
            .and_then(|links| links.first())
            .and_then(|link| link.get("type"))
            .and_then(value_text)
    });
    Some(json!({
        "id": id,
        "weergavenaam": naam,
        "type": correspondent_type,
        "mailGroep": str_at(correspondent, &["mailGroep"]),
    }))
}

fn recipients_from(msg: &Value, key: &str) -> Option<Vec<Value>> {
    let wrapper = get_path(msg, &["additionalObjects", key]);
    let items = wrapper
        .and_then(|w| w.get("items"))
        .and_then(Value::as_array)
        .or_else(|| wrapper.and_then(Value::as_array))
        .or_else(|| msg.get(key).and_then(Value::as_array));
    let items = items?;
    let out: Vec<Value> = items
        .iter()
        .enumerate()
        .filter_map(|(i, item)| map_correspondent(item, i))
        .collect();
    Some(out)
}

fn message_inhoud(msg: &Value) -> Option<String> {
    safe_html_field(msg, &["inhoud"])
}

fn message_onderwerp(msg: &Value) -> Option<String> {
    clean_field(msg, &["onderwerp"])
}

fn message_bijlages_nonempty(msg: &Value) -> bool {
    get_any(msg, &["bijlages"])
        .and_then(Value::as_array)
        .map(|arr| !arr.is_empty())
        .unwrap_or(false)
}

fn message_links(id: i64, folder_id: i64, has_attachments: bool) -> Value {
    json!({
        "self": {"href": format!("berichten/berichten/{id}")},
        "map": {"href": format!("berichten/mappen/{folder_id}/berichten")},
        "bijlagen": if has_attachments { json!({"href": format!("berichten/berichten/{id}/bijlagen")}) } else { Value::Null },
    })
}

fn map_message_from_single(
    msg: &Value,
    conversation_id: Option<i64>,
    conversation_unread: Option<bool>,
    health: &mut MapperHealth,
) -> Option<Value> {
    msg.as_object()?;
    let id = conversation_id
        .or_else(|| message_link_id(msg))
        .filter(|id| *id > 0 && *id <= MAX_SAFE_ID)
        .unwrap_or_else(|| fallback_record_id("message", msg));
    let sent_by_me = message_sent_by_user(msg);
    let folder_id = if sent_by_me {
        FOLDER_SENT_ID
    } else {
        FOLDER_INBOX_ID
    };
    let onderwerp = message_onderwerp(msg);
    if onderwerp.is_none() {
        health.note_empty("onderwerp");
    }
    let sender_correspondent =
        get_path(msg, &["additionalObjects", "verzenderCorrespondent"]).filter(|v| v.is_object());
    let afzender = match sender_correspondent {
        Some(corr) => {
            let naam = corr.get("naam").and_then(clean_plain);
            match naam {
                Some(naam) => {
                    let sender_id = link_id(corr)
                        .or_else(|| corr.get("id").and_then(as_i64_value))
                        .unwrap_or_else(|| stable_id(&format!("correspondent:{naam}")));
                    Some(json!({"id": sender_id, "naam": naam}))
                }
                None => None,
            }
        }
        None => {
            if sent_by_me {
                None
            } else {
                Some(
                    json!({"id": stable_id("correspondent:automatisch"), "naam": "Automatisch bericht"}),
                )
            }
        }
    };
    if afzender.is_none() {
        health.note_empty("afzender");
    }
    let verzonden_op = str_at(msg, &["verzendDatum"]).and_then(|s| format_amsterdam_datetime(&s));
    if verzonden_op.is_none() {
        health.note_empty("verzondenOp");
    }
    let inhoud = message_inhoud(msg);
    if inhoud.is_none() {
        health.note_empty("inhoud");
    }
    let heeft_prioriteit = message_priority_high(msg);
    let heeft_bijlagen = message_bijlages_nonempty(msg);
    let is_gelezen = match conversation_unread {
        Some(unread) => {
            if sent_by_me {
                true
            } else {
                !unread
            }
        }
        None => bool_at(msg, &["isGelezen"]).unwrap_or(true),
    };
    let ontvangers = recipients_from(msg, "ontvangerCorrespondenten");
    let kopie = recipients_from(msg, "kopieOntvangerCorrespondenten");
    let blinde = recipients_from(msg, "blindeKopieOntvangerCorrespondenten");

    Some(json!({
        "id": id,
        "onderwerp": onderwerp,
        "mapId": folder_id,
        "afzender": afzender,
        "heeftPrioriteit": heeft_prioriteit,
        "heeftBijlagen": heeft_bijlagen,
        "isGelezen": is_gelezen,
        "verzondenOp": verzonden_op,
        "doorgestuurdOp": Value::Null,
        "beantwoordOp": Value::Null,
        "links": message_links(id, folder_id, heeft_bijlagen),
        "inhoud": inhoud,
        "ontvangers": ontvangers,
        "kopieOntvangers": kopie,
        "blindeKopieOntvangers": blinde,
    }))
}

fn map_conversation_value(conversation: &Value, health: &mut MapperHealth) -> Option<Value> {
    let messages: Vec<&Value> = get(conversation, "boodschappen")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter(|v| v.is_object()).collect())
        .unwrap_or_default();
    if messages.is_empty() {
        return None;
    }
    let active: Vec<&Value> = messages
        .iter()
        .copied()
        .filter(|msg| message_active(msg))
        .collect();
    if active.is_empty() {
        return None;
    }
    let newest = newest_message(&active)?;
    // Conversation id: oldest message link id (last in the array per portal
    // references), preferring a message that actually has a link id.
    let conversation_id = messages
        .iter()
        .rev()
        .find_map(|msg| message_link_id(msg))
        .or_else(|| active.iter().rev().find_map(|msg| message_link_id(msg)))
        .filter(|id| *id > 0 && *id <= MAX_SAFE_ID);
    let sent_by_me = message_sent_by_user(newest);
    let unread = !sent_by_me
        && get(conversation, "datumOudsteOngelezenBoodschap")
            .and_then(value_text)
            .is_some();
    let id = conversation_id.unwrap_or_else(|| fallback_record_id("conversation", conversation));
    let folder_id = if sent_by_me {
        FOLDER_SENT_ID
    } else {
        FOLDER_INBOX_ID
    };

    // Subject falls back to the oldest message's subject when the newest lacks it.
    let onderwerp = message_onderwerp(newest)
        .or_else(|| active.iter().rev().find_map(|msg| message_onderwerp(msg)));
    if onderwerp.is_none() {
        health.note_empty("onderwerp");
    }
    let sender_correspondent = get_path(newest, &["additionalObjects", "verzenderCorrespondent"])
        .filter(|v| v.is_object());
    let afzender = match sender_correspondent {
        Some(corr) => corr.get("naam").and_then(clean_plain).map(|naam| {
            let sender_id = link_id(corr)
                .or_else(|| corr.get("id").and_then(as_i64_value))
                .unwrap_or_else(|| stable_id(&format!("correspondent:{naam}")));
            json!({"id": sender_id, "naam": naam})
        }),
        None => {
            if sent_by_me {
                None
            } else {
                Some(
                    json!({"id": stable_id("correspondent:automatisch"), "naam": "Automatisch bericht"}),
                )
            }
        }
    };
    if afzender.is_none() {
        health.note_empty("afzender");
    }
    let verzonden_op =
        str_at(newest, &["verzendDatum"]).and_then(|s| format_amsterdam_datetime(&s));
    if verzonden_op.is_none() {
        health.note_empty("verzondenOp");
    }
    let inhoud = message_inhoud(newest);
    if inhoud.is_none() {
        health.note_empty("inhoud");
    }
    let heeft_prioriteit = message_priority_high(newest);
    let heeft_bijlagen = message_bijlages_nonempty(newest);
    let is_gelezen = if sent_by_me { true } else { !unread };
    let ontvangers = recipients_from(newest, "ontvangerCorrespondenten");
    let kopie = recipients_from(newest, "kopieOntvangerCorrespondenten");
    let blinde = recipients_from(newest, "blindeKopieOntvangerCorrespondenten");

    Some(json!({
        "id": id,
        "onderwerp": onderwerp,
        "mapId": folder_id,
        "afzender": afzender,
        "heeftPrioriteit": heeft_prioriteit,
        "heeftBijlagen": heeft_bijlagen,
        "isGelezen": is_gelezen,
        "verzondenOp": verzonden_op,
        "doorgestuurdOp": Value::Null,
        "beantwoordOp": Value::Null,
        "links": message_links(id, folder_id, heeft_bijlagen),
        "inhoud": inhoud,
        "ontvangers": ontvangers,
        "kopieOntvangers": kopie,
        "blindeKopieOntvangers": blinde,
    }))
}

fn message_value(raw: &Value, health: &mut MapperHealth) -> Option<Value> {
    if get(raw, "boodschappen").and_then(Value::as_array).is_some() {
        map_conversation_value(raw, health)
    } else if raw.is_object() {
        map_message_from_single(raw, None, None, health)
    } else {
        None
    }
}

/// Map one conversation (or single `boodschap`) to a Friday `Message`.
pub fn map_message(raw: &Value) -> Value {
    map_message_with_health(raw).value
}

pub fn map_message_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("message");
    health.received = 1;
    match message_value(raw, &mut health) {
        Some(value) => {
            health.mapped = 1;
            MapperOutcome::new(value, health)
        }
        None => {
            health.dropped = 1;
            MapperOutcome::new(Value::Null, health)
        }
    }
}

/// Map `/boodschappen/conversaties` (or a single conversation) to Friday
/// `Message[]`, newest first. Never marks anything read.
pub fn map_messages(raw: &Value) -> Value {
    map_messages_with_health(raw).value
}

pub fn map_messages_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("messages");
    let items: Vec<&Value> = if raw.is_array() {
        raw.as_array().unwrap().iter().collect()
    } else if let Some(list) = list_items(raw) {
        list
    } else if raw.as_object().is_some() {
        vec![raw]
    } else {
        Vec::new()
    };
    let mut out = Vec::new();
    for item in items {
        health.received += 1;
        match message_value(item, &mut health) {
            Some(value) => {
                health.mapped += 1;
                out.push(value);
            }
            None => health.dropped += 1,
        }
    }
    out.sort_by(|a, b| {
        let da = a.get("verzondenOp").and_then(Value::as_str).unwrap_or("");
        let db = b.get("verzondenOp").and_then(Value::as_str).unwrap_or("");
        da.is_empty()
            .cmp(&db.is_empty())
            .then_with(|| db.cmp(da))
            .then_with(|| {
                let ia = a.get("id").and_then(Value::as_i64).unwrap_or(0);
                let ib = b.get("id").and_then(Value::as_i64).unwrap_or(0);
                ib.cmp(&ia)
            })
    });
    MapperOutcome::new(Value::Array(out), health)
}

/// Map a message detail (one conversation's newest message or a single
/// `boodschap`) to a Friday `Message`; read-only.
pub fn map_message_detail(raw: &Value) -> Value {
    map_message_detail_with_health(raw).value
}

pub fn map_message_detail_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("message_detail");
    health.received = 1;
    let value = if get(raw, "boodschappen").and_then(Value::as_array).is_some() {
        map_conversation_value(raw, &mut health)
    } else if raw.is_object() {
        map_message_from_single(raw, None, None, &mut health)
    } else {
        None
    };
    match value {
        Some(value) => {
            health.mapped = 1;
            MapperOutcome::new(value, health)
        }
        None => {
            health.dropped = 1;
            MapperOutcome::new(Value::Null, health)
        }
    }
}

fn conversation_unread_count(raw: &Value) -> usize {
    let items: Vec<&Value> = if raw.is_array() {
        raw.as_array().unwrap().iter().collect()
    } else if let Some(list) = list_items(raw) {
        list
    } else {
        Vec::new()
    };
    items
        .into_iter()
        .filter(|conversation| {
            let messages: Vec<&Value> = get(conversation, "boodschappen")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter(|v| v.is_object()).collect())
                .unwrap_or_default();
            let active: Vec<&Value> = messages
                .iter()
                .copied()
                .filter(|msg| message_active(msg))
                .collect();
            let Some(newest) = newest_message(&active) else {
                return false;
            };
            if message_sent_by_user(newest) {
                return false;
            }
            get(conversation, "datumOudsteOngelezenBoodschap")
                .and_then(value_text)
                .is_some()
        })
        .count()
}

/// Map the two Somtoday message folders with stable ids: `1` = "Postvak IN"
/// (unread count derived from conversations), `2` = "Verzonden".
pub fn map_message_folders(raw: &Value) -> Value {
    map_message_folders_with_health(raw).value
}

pub fn map_message_folders_with_health(raw: &Value) -> MapperOutcome<Value> {
    let mut health = MapperHealth::new("message_folders");
    health.received = 1;
    let unread = conversation_unread_count(raw);
    health.mapped = 2;
    let folders = json!([
        {
            "aantalOngelezen": unread,
            "id": FOLDER_INBOX_ID,
            "bovenliggendeId": 0,
            "naam": "Postvak IN",
            "links": {"berichten": {"href": "somtoday:berichten/1"}},
        },
        {
            "aantalOngelezen": 0,
            "id": FOLDER_SENT_ID,
            "bovenliggendeId": 0,
            "naam": "Verzonden",
            "links": {"berichten": {"href": "somtoday:berichten/2"}},
        },
    ]);
    MapperOutcome::new(folders, health)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(raw: Value, health: &mut MapperHealth) -> Value {
        calendar_event_value(&raw, health).expect("event maps")
    }

    #[test]
    fn stable_id_is_positive_safe_and_stable() {
        let id = stable_id("abc");
        assert_eq!(id, stable_id("abc"));
        assert!(id > 0);
        assert!(id <= MAX_SAFE_ID);
        assert_ne!(stable_id("abc"), stable_id("abd"));
        assert_ne!(stable_id(""), 0);
        // Never lands on the unsafe JS boundary.
        for key in ["uniqueIdentifier-1", "uniqueIdentifier-2", "x", "y", "z"] {
            let id = stable_id(key);
            assert!((1..=MAX_SAFE_ID).contains(&id));
        }
    }

    #[test]
    fn amsterdam_timestamps_handle_winter_summer_offset_and_naive_local() {
        assert_eq!(
            format_amsterdam_datetime("2026-12-15T08:30:00").unwrap(),
            "2026-12-15T08:30:00+01:00"
        );
        assert_eq!(
            format_amsterdam_datetime("2026-06-15T08:30:00").unwrap(),
            "2026-06-15T08:30:00+02:00"
        );
        assert_eq!(
            format_amsterdam_datetime("2026-09-07T08:30:00.000+02:00").unwrap(),
            "2026-09-07T08:30:00+02:00"
        );
        // UTC instant is converted to Amsterdam local wall clock.
        assert_eq!(
            format_amsterdam_datetime("2026-09-07T06:30:00Z").unwrap(),
            "2026-09-07T08:30:00+02:00"
        );
        // DST gaps/overlaps fall back deterministically instead of panicking.
        assert!(format_amsterdam_datetime("2026-03-29T02:30:00").is_some());
        assert!(format_amsterdam_datetime("2026-10-25T02:30:00").is_some());
        assert!(format_amsterdam_datetime("nonsense").is_none());
        assert_eq!(
            format_ymd("2026-09-07T00:30:00+02:00").unwrap(),
            "2026-09-07"
        );
    }

    #[test]
    fn calendar_event_status_info_type_and_fields() {
        let mut health = MapperHealth::new("test");
        let cancelled = item(
            json!({
                "uniqueIdentifier": "uid-cancel",
                "beginDatumTijd": "2026-09-07T08:30:00.000+02:00",
                "eindDatumTijd": "2026-09-07T09:20:00.000+02:00",
                "beginLesuur": 1,
                "eindLesuur": 1,
                "titel": "Wiskunde",
                "omschrijving": "<p>Les vervalt <script>alert(1)</script></p>",
                "locatie": "B2.14",
                "vak": {"naam": "Wiskunde B", "afkorting": "wisB", "UUID": "vak-wi"},
                "docentNamen": ["A. Voorbeeld"],
                "afspraakItemType": "ROOSTER",
                "statusNotifications": [{"status": "4007", "message": "Uitgevallen"}]
            }),
            &mut health,
        );
        assert_eq!(cancelled["Id"], stable_id("uid-cancel"));
        assert_eq!(cancelled["Status"], 5);
        assert_eq!(cancelled["InfoType"], 0);
        assert_eq!(cancelled["Start"], "2026-09-07T08:30:00+02:00");
        assert_eq!(cancelled["LesuurVan"], 1);
        assert_eq!(cancelled["Omschrijving"], "Wiskunde");
        let inhoud = cancelled["Inhoud"].as_str().unwrap();
        assert!(!inhoud.contains("<script"));
        assert!(inhoud.contains("Les vervalt"));
        assert_eq!(cancelled["Vakken"][0]["Naam"], "Wiskunde B");
        assert_eq!(cancelled["Docenten"][0]["Naam"], "A. Voorbeeld");

        let test = item(
            json!({
                "uniqueIdentifier": "uid-toets",
                "beginDatumTijd": "2026-09-08T08:30:00",
                "eindDatumTijd": "2026-09-08T09:20:00",
                "afspraakItemType": "ROOSTERTOETS",
                "titel": "Proefwerk"
            }),
            &mut health,
        );
        assert_eq!(test["InfoType"], 2);
        assert_eq!(test["Status"], 1);

        let exam = item(
            json!({
                "uniqueIdentifier": "uid-exam",
                "beginDatumTijd": "2026-09-09T08:30:00",
                "eindDatumTijd": "2026-09-09T09:20:00",
                "afspraakItemType": "EXAMEN",
                "titel": "Examen"
            }),
            &mut health,
        );
        assert_eq!(exam["InfoType"], 3);
    }

    #[test]
    fn calendar_status_handles_4007_and_legacy_cancelled_values() {
        let mut health = MapperHealth::new("test");
        let status = |raw: Value, health: &mut MapperHealth| item(raw, health)["Status"].clone();
        let base = |extra: Value| {
            let mut raw = json!({
                "uniqueIdentifier": "uid-status",
                "beginDatumTijd": "2026-09-07T08:30:00",
                "eindDatumTijd": "2026-09-07T09:20:00",
                "titel": "Les"
            });
            if let (Some(target), Some(fields)) = (raw.as_object_mut(), extra.as_object()) {
                for (key, value) in fields {
                    target.insert(key.clone(), value.clone());
                }
            }
            raw
        };

        // New API: item status or any statusNotifications[].status "4007".
        assert_eq!(
            status(base(json!({"status": "4007"})), &mut health),
            json!(5)
        );
        assert_eq!(
            status(
                base(
                    json!({"statusNotifications": [{"status": "4007", "message": "Uitgevallen"}]})
                ),
                &mut health
            ),
            json!(5)
        );
        // 4007 wins over a legacy cancelled label.
        assert_eq!(
            status(
                base(json!({
                    "afspraakStatus": "GEANNULEERD",
                    "statusNotifications": [{"status": "4007"}]
                })),
                &mut health
            ),
            json!(5)
        );
        // Legacy fallback values observed in the portal references.
        for value in ["GEANNULEERD", "VERVALLEN", "UITVAL", " geannuleerd "] {
            assert_eq!(
                status(base(json!({"afspraakStatus": value})), &mut health),
                json!(4),
                "afspraakStatus {value}"
            );
        }
        assert_eq!(
            status(
                base(json!({"afspraakStatus": "ACTIEF", "status": "VERVALLEN"})),
                &mut health
            ),
            json!(4)
        );
        // Scheduled/moved and unknown values stay scheduled, and malformed
        // status fields never panic.
        for value in ["ACTIEF", "NORMAAL", "VERPLAATST", "GEWIJZIGD", "ONBEKEND"] {
            assert_eq!(
                status(base(json!({"afspraakStatus": value})), &mut health),
                json!(1),
                "afspraakStatus {value}"
            );
        }
        assert_eq!(
            status(
                base(json!({
                    "status": {"nested": "4007"},
                    "afspraakStatus": [1, 2],
                    "statusNotifications": [null, 42, {"status": {"n": 1}}, {"status": "2002"}]
                })),
                &mut health
            ),
            json!(1)
        );
    }

    #[test]
    fn missing_fields_never_panic_and_are_counted() {
        let outcome = map_calendar_events_with_health(&json!({"items": [{}]}));
        assert_eq!(outcome.health.received, 1);
        assert_eq!(outcome.health.mapped, 1);
        assert_eq!(outcome.health.dropped, 0);
        assert!(
            outcome
                .health
                .empty_fields
                .get("Start")
                .copied()
                .unwrap_or(0)
                >= 1
        );
        assert!(outcome.value[0]["Id"].as_i64().unwrap() > 0);
        assert_eq!(outcome.value[0]["Start"], "");

        let health = MapperHealth::new("x");
        let mut h = health;
        let event = item(json!({"beginDatumTijd": "not-a-date"}), &mut h);
        assert_eq!(event["Start"], "");
        assert!(h.empty_fields.contains_key("Start"));
    }

    #[test]
    fn grade_mapping_follows_plan_rules() {
        let raw = json!({
            "links": [{"id": 901, "rel": "self"}],
            "formattedResultaat": "7,5",
            "isVoldoende": true,
            "weging": null,
            "bijzonderheid": "TeltNietMee",
            "datumInvoerEerstePoging": "2026-11-07T22:20:13",
            "datumInvoerHerkansing1": "2026-11-10T10:00:00",
            "periode": 2,
            "toetscode": "T1",
            "toetssoort": "Proefwerk",
            "type": "Toetskolom",
            "omschrijving": "Hoofdstuk 1",
            "additionalObjects": {
                "vaknaam": "Wiskunde B",
                "resultaatkolom": 44,
                "vakuuid": "vak-wi"
            }
        });
        let grade = map_grade(&raw);
        assert_eq!(grade["CijferId"], 901);
        assert_eq!(grade["CijferStr"], "7,5");
        assert_eq!(grade["Weging"], 1.0);
        assert_eq!(grade["TeltMee"], false);
        assert_eq!(grade["Vrijstelling"], false);
        assert_eq!(grade["Inhalen"], false);
        // Plan priority: herkansing1 before eerste poging.
        assert_eq!(grade["DatumIngevoerd"], "2026-11-10T10:00:00+01:00");
        assert_eq!(grade["CijferKolom"]["Id"], 44);
        assert_eq!(grade["CijferKolom"]["KolomSoort"], 1);
        assert_eq!(grade["CijferPeriode"]["Id"], 2);
        assert_eq!(grade["Vak"]["Omschrijving"], "Wiskunde B");
        assert_eq!(grade["Vak"]["Id"], stable_id("vak:vak-wi"));

        let exemption = map_grade(&json!({
            "formattedResultaat": "V",
            "isVoldoende": true,
            "bijzonderheid": "Vrijstelling",
            "datumInvoerHerkansing2": "2026-11-12T09:00:00",
            "datumInvoerHerkansing1": "2026-11-10T09:00:00",
            "datumInvoerEerstePoging": "2026-11-07T09:00:00"
        }));
        assert_eq!(exemption["Vrijstelling"], true);
        assert_eq!(exemption["Inhalen"], false);
        assert_eq!(exemption["DatumIngevoerd"], "2026-11-12T09:00:00+01:00");

        let missed = map_grade(&json!({
            "formattedResultaat": "5,0",
            "isVoldoende": false,
            "bijzonderheid": "NietGemaakt",
            "datumInvoerEerstePoging": "2026-11-07T09:00:00"
        }));
        assert_eq!(missed["Inhalen"], true);
        assert_eq!(missed["Vrijstelling"], false);

        let exam = map_grades_exam(&json!({
            "items": [{
                "formattedResultaat": "8,0",
                "isVoldoende": true,
                "weging": 2,
                "examenWeging": 3,
                "additionalObjects": {"vaknaam": "Nederlands"}
            }]
        }));
        assert_eq!(exam[0]["Weging"], 3.0);
        assert_eq!(exam[0]["extra_weight"], 3.0);
    }

    #[test]
    fn averages_map_to_kolomsoort_two() {
        let out = map_averages(&json!({
            "gemiddelden": [{
                "vakkeuze": {"vak": {"UUID": "vak-wi", "naam": "Wiskunde B", "afkorting": "wisB"}},
                "niveauOmschrijving": "HAVO",
                "voortgangsdossierResultaat": {"formattedResultaat": "6,8", "isVoldoende": true}
            }],
            "voortgangsdossierGemiddelde": 6.9
        }));
        let avg = &out[0];
        assert_eq!(avg["CijferKolom"]["KolomSoort"], 2);
        assert_eq!(avg["CijferStr"], "6,8");
        assert_eq!(avg["TeltMee"], false);
        assert_eq!(avg["Vak"]["Omschrijving"], "Wiskunde B");
    }

    #[test]
    fn absences_flatten_categories_and_derive_types() {
        let raw = json!({
            "geoorloofdAfwezig": [{
                "registratieId": 11,
                "omschrijving": "Ziek gemeld",
                "begin": "2026-10-02T08:30:00",
                "eind": "2026-10-02T12:30:00",
                "geoorloofd": true
            }],
            "teLaat": [{
                "registratieId": 12,
                "omschrijving": "Te laat",
                "begin": "2026-11-03T08:35:00",
                "eind": "2026-11-03T09:20:00",
                "geoorloofd": false,
                "afspraak": {"beginLesuur": 1, "vak": {"naam": "Engels"}}
            }],
            "huiswerkNietGemaakt": [{
                "beginDatumTijd": "2026-11-04T10:30:00",
                "vak": {"naam": "Frans"},
                "beginLesuur": 3
            }]
        });
        let out = map_absences(&raw);
        assert_eq!(out.as_array().unwrap().len(), 3);
        let late = out
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["Id"] == 12)
            .unwrap();
        assert_eq!(late["Verantwoordingtype"], 2);
        assert_eq!(late["Code"], "L");
        assert_eq!(late["Lesuur"], 1);
        assert_eq!(late["Start"], "2026-11-03T08:35:00+01:00");
        let sick = out
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["Id"] == 11)
            .unwrap();
        assert_eq!(sick["Verantwoordingtype"], 3);
        assert_eq!(sick["Code"], "Z");
        assert_eq!(sick["Geoorloofd"], true);
        let homework = out
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["Verantwoordingtype"] == 8)
            .unwrap();
        assert_eq!(homework["Omschrijving"], "Frans");
    }

    #[test]
    fn homework_types_attach_or_become_own_entries() {
        let calendar = json!({
            "items": [{
                "uniqueIdentifier": "les-1",
                "beginDatumTijd": "2026-09-08T08:30:00+02:00",
                "eindDatumTijd": "2026-09-08T09:20:00+02:00",
                "titel": "Wiskunde",
                "vak": {"naam": "Wiskunde B"},
                "afspraakItemType": "ROOSTER"
            }]
        });
        let homework = json!({
            "items": [
                {
                    "links": [{"id": 600, "rel": "self"}],
                    "lesgroep": {"vak": {"naam": "Wiskunde B"}},
                    "datumTijd": "2026-09-08T08:30:00+02:00",
                    "studiewijzerItem": {
                        "onderwerp": "Opgaven 1 t/m 12",
                        "huiswerkType": "HUISWERK",
                        "omschrijving": "<p>Maak ze</p>"
                    }
                },
                {
                    "links": [{"id": 601, "rel": "self"}],
                    "lesgroep": {"vak": {"naam": "Engels"}},
                    "datumTijd": "2026-09-09T10:00:00+02:00",
                    "studiewijzerItem": {
                        "onderwerp": "Vocab",
                        "huiswerkType": "TOETS",
                        "omschrijving": "Unit 1"
                    }
                },
                {
                    "links": [{"id": 602, "rel": "self"}],
                    "lesgroep": {"vak": {"naam": "Frans"}},
                    "datumTijd": "2026-09-10T10:00:00+02:00",
                    "studiewijzerItem": {
                        "onderwerp": "Grote toets",
                        "huiswerkType": "GROTE_TOETS"
                    }
                },
                {
                    "links": [{"id": 603, "rel": "self"}],
                    "lesgroep": {"vak": {"naam": "Biologie"}},
                    "datumTijd": "2026-09-11T10:00:00+02:00",
                    "studiewijzerItem": {
                        "onderwerp": "Lesstof",
                        "huiswerkType": "LESSTOF"
                    }
                }
            ]
        });
        let merged = map_calendar_with_homework(&calendar, &homework);
        let events = merged.as_array().unwrap();
        assert_eq!(events.len(), 4);
        let lesson = events
            .iter()
            .find(|e| e["Id"] == stable_id("les-1"))
            .unwrap();
        assert_eq!(lesson["InfoType"], 1);
        assert!(lesson["Inhoud"].as_str().unwrap().contains("Maak ze"));
        let own_types: Vec<i64> = events
            .iter()
            .filter(|e| e["Id"] != stable_id("les-1"))
            .map(|e| e["InfoType"].as_i64().unwrap())
            .collect();
        assert_eq!(own_types, vec![2, 3, 0]);
    }

    #[test]
    fn messages_folders_and_unread_are_read_only_shapes() {
        let conversations = json!({
            "items": [
                {
                    "datumOudsteOngelezenBoodschap": "2026-11-08T10:00:00",
                    "boodschappen": [{
                        "links": [{"id": 42, "rel": "koppeling", "type": "boodschappen.RBoodschap"}],
                        "onderwerp": "Ouderavond",
                        "inhoud": "<p>Welkom</p><script>x</script>",
                        "verzendDatum": "2026-11-08T10:00:00",
                        "prioriteit": "NORMAAL",
                        "bijlages": [{}],
                        "additionalObjects": {
                            "verzondenDoorGebruiker": false,
                            "verzenderCorrespondent": {"naam": "Mentor"},
                            "ontvangerCorrespondenten": {"items": [{"naam": "Fien Voorbeeld"}]}
                        }
                    }]
                },
                {
                    "boodschappen": [{
                        "links": [{"id": 77, "rel": "self"}],
                        "onderwerp": "Antwoord",
                        "inhoud": "Dank",
                        "verzendDatum": "2026-11-09T10:00:00",
                        "additionalObjects": {
                            "verzondenDoorGebruiker": true,
                            "verzenderCorrespondent": {"naam": "Fien Voorbeeld"},
                            "ontvangerCorrespondenten": {"items": [{"naam": "Mentor"}]}
                        }
                    }]
                }
            ]
        });
        let messages = map_messages(&conversations);
        assert_eq!(messages.as_array().unwrap().len(), 2);
        let inbox = messages
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == 42)
            .unwrap();
        assert_eq!(inbox["mapId"], 1);
        assert_eq!(inbox["isGelezen"], false);
        assert_eq!(inbox["heeftBijlagen"], true);
        assert_eq!(inbox["afzender"]["naam"], "Mentor");
        assert!(!inbox["inhoud"].as_str().unwrap().contains("<script"));
        let sent = messages
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == 77)
            .unwrap();
        assert_eq!(sent["mapId"], 2);
        assert_eq!(sent["isGelezen"], true);

        let folders = map_message_folders(&conversations);
        assert_eq!(folders[0]["id"], 1);
        assert_eq!(folders[0]["naam"], "Postvak IN");
        assert_eq!(folders[0]["aantalOngelezen"], 1);
        assert_eq!(folders[1]["name"], Value::Null);
        assert_eq!(folders[1]["naam"], "Verzonden");
    }

    #[test]
    fn schoolyears_use_stable_placement_hash_and_current_merge() {
        let placements = json!({"items": [
            {"UUID": "p-2", "huidig": true, "stamgroepnaam": "h4b", "opleidingsnaam": "havo 4", "vanafDatum": "2026-08-01", "totDatum": "2027-07-31", "schooljaar": {"naam": "2026/2027"}},
            {"UUID": "p-1", "huidig": false, "stamgroepnaam": "h3b", "opleidingsnaam": "havo 3", "vanafDatum": "2025-08-01", "totDatum": "2026-07-31", "schooljaar": {"naam": "2025/2026"}}
        ]});
        let current = json!({"naam": "2026/2027", "vanafDatum": "2026-08-01", "totDatum": "2027-07-31", "isHuidig": true});
        let years = map_schoolyears(&placements, Some(&current));
        let arr = years.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["id"], stable_id("p-2"));
        assert_eq!(arr[0]["begin"], "2026-08-01");
        assert_eq!(arr[0]["lesperiode"]["code"], "2026/2027");
        assert_eq!(arr[0]["studie"]["code"], "havo 4");
        assert_eq!(arr[0]["groep"]["code"], "h4b");
        assert_eq!(arr[1]["id"], stable_id("p-1"));
    }

    #[test]
    fn account_maps_student_and_restrictions() {
        let account = json!({
            "gebruikersnaam": "fictief.account",
            "additionalObjects": {
                "restricties": {"items": [{
                    "leerlingId": 1000001,
                    "huiswerkBekijkenAan": true,
                    "cijfersBekijkenAan": false,
                    "roosterBekijkenAan": true
                }]}
            }
        });
        let student = json!({
            "links": [{"id": 1000001, "rel": "self"}],
            "UUID": "student-uuid-1",
            "roepnaam": "Fien",
            "achternaam": "Voorbeeld",
            "geboortedatum": "2010-04-12",
            "additionalObjects": {"stamgroep": "h4b"}
        });
        let out = map_account(
            &account,
            Some(&student),
            Some(&json!({"instellingsnaam": "Voorbeeldlyceum"})),
        );
        assert_eq!(out["UuId"], "fictief.account");
        assert_eq!(out["Persoon"]["Id"], 1000001);
        assert_eq!(out["Persoon"]["Roepnaam"], "Fien");
        assert_eq!(out["Persoon"]["Voorletters"], "F.");
        assert_eq!(out["Persoon"]["Geboortedatum"], "2010-04-12");
        assert_eq!(out["Persoon"]["GebruikGeboortenaam"], false);
        assert_eq!(out["Groep"][0]["Naam"], "h4b");
        let perms = out["Groep"][0]["Privileges"].as_array().unwrap();
        assert!(perms
            .iter()
            .any(|p| p["Naam"] == "huiswerkBekijkenAan" && p["AccessType"] == json!(["Read"])));
        assert!(perms
            .iter()
            .any(|p| p["Naam"] == "cijfersBekijkenAan" && p["AccessType"] == json!([])));
    }

    #[test]
    fn grade_columns_from_result_type_and_toetscode() {
        let columns = map_grade_columns(&json!({"items": [
            {"additionalObjects": {"resultaatkolom": 12, "vaknaam": "Wiskunde B", "toetssoortafkorting": "PW"}, "omschrijving": "Proefwerk H1", "toetscode": "T1", "type": "Toetskolom", "volgnummer": 1},
            {"additionalObjects": {"resultaatkolom": "13", "vaknaam": "Wiskunde B"}, "omschrijving": "Rapportgemiddelde", "type": "RapportGemiddeldeKolom"},
            {"additionalObjects": {"resultaatkolom": 12, "vaknaam": "Wiskunde B"}, "toetscode": "T1", "type": "Toetskolom"},
            "not-an-object"
        ]}));
        let arr = columns.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["Id"], 12);
        assert_eq!(arr[0]["KolomSoort"], 1);
        assert_eq!(arr[0]["KolomOmschrijving"], "Proefwerk H1");
        assert_eq!(arr[1]["Id"], 13);
        assert_eq!(arr[1]["KolomSoort"], 2);
    }
}
