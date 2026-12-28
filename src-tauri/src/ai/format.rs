//! Compact plain-text tool results for the in-app AI assistant (WP3).
//!
//! Mirrors `src/lib/ai-format.ts`: the shared cases in
//! `shared/ai-spec/format-cases.json` are run by both test suites.

use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

pub const DEFAULT_FORMAT_MAX_CHARS: usize = 6000;

fn char_len(s: &str) -> usize {
    s.chars().count()
}

fn cap_text(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if char_len(s) <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

fn is_plain_object(v: &Value) -> bool {
    matches!(v, Value::Object(_))
}

fn sanitize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push(' ');
            }
            '\n' => out.push(' '),
            '|' => out.push(' '),
            _ => out.push(c),
        }
    }
    out.trim().to_string()
}

fn digit(b: u8) -> bool {
    b.is_ascii_digit()
}

/// Match `yyyy-MM-dd[T ]HH:mm(:ss(.fraction)?)?(Z|±HH:?MM)?` and return
/// `yyyy-MM-dd HH:mm`.
fn parse_datetime(s: &str) -> Option<String> {
    let b = s.as_bytes();
    if b.len() < 16 {
        return None;
    }
    if !(digit(b[0])
        && digit(b[1])
        && digit(b[2])
        && digit(b[3])
        && b[4] == b'-'
        && digit(b[5])
        && digit(b[6])
        && b[7] == b'-'
        && digit(b[8])
        && digit(b[9])
        && (b[10] == b'T' || b[10] == b' ')
        && digit(b[11])
        && digit(b[12])
        && b[13] == b':'
        && digit(b[14])
        && digit(b[15]))
    {
        return None;
    }
    let mut i = 16;
    if i < b.len() && b[i] == b':' {
        if i + 2 >= b.len() || !digit(b[i + 1]) || !digit(b[i + 2]) {
            return None;
        }
        i += 3;
        if i < b.len() && b[i] == b'.' {
            i += 1;
            let start = i;
            while i < b.len() && digit(b[i]) {
                i += 1;
            }
            if i == start {
                return None;
            }
        }
    }
    if i < b.len() {
        match b[i] {
            b'Z' => i += 1,
            b'+' | b'-' => {
                i += 1;
                if i + 2 > b.len() || !digit(b[i]) || !digit(b[i + 1]) {
                    return None;
                }
                i += 2;
                if i < b.len() && b[i] == b':' {
                    i += 1;
                }
                if i + 2 > b.len() || !digit(b[i]) || !digit(b[i + 1]) {
                    return None;
                }
                i += 2;
            }
            _ => return None,
        }
    }
    if i != b.len() {
        return None;
    }
    Some(format!(
        "{}-{}-{} {}",
        &s[0..4],
        &s[5..7],
        &s[8..10],
        &s[11..16]
    ))
}

fn normalize_text(s: &str) -> String {
    let t = s.trim();
    if let Some(dt) = parse_datetime(t) {
        return dt;
    }
    sanitize(t)
}

fn scalar_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => normalize_text(s),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        other => serde_json::to_string(other)
            .map(|s| sanitize(&s))
            .unwrap_or_default(),
    }
}

// Column names ending in "id" (Id, id, OpdrachtId, vak_id, …) stay even when
// empty in every row.
fn is_id_column(key: &str) -> bool {
    key.to_ascii_lowercase().ends_with("id")
}

struct TableData {
    header: String,
    rows: Vec<String>,
}

fn table_from(items: &[Value]) -> Option<TableData> {
    let mut cols: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut maps: Vec<HashMap<String, String>> = Vec::with_capacity(items.len());
    for item in items {
        let Value::Object(obj) = item else {
            continue;
        };
        let mut map: HashMap<String, String> = HashMap::new();
        for (k, v) in obj {
            if let Value::Object(child) = v {
                for (ck, cv) in child {
                    let key = format!("{}.{}", k, ck);
                    if seen.insert(key.clone()) {
                        cols.push(key.clone());
                    }
                    map.insert(key, scalar_text(cv));
                }
            } else {
                if seen.insert(k.clone()) {
                    cols.push(k.clone());
                }
                map.insert(k.clone(), scalar_text(v));
            }
        }
        maps.push(map);
    }
    let keep: Vec<String> = cols
        .into_iter()
        .filter(|c| {
            is_id_column(c)
                || maps
                    .iter()
                    .any(|m| m.get(c).map(|s| !s.is_empty()).unwrap_or(false))
        })
        .collect();
    if keep.is_empty() {
        return None;
    }
    let header = keep.join("|");
    let rows = maps
        .iter()
        .map(|m| {
            keep.iter()
                .map(|c| m.get(c).cloned().unwrap_or_default())
                .collect::<Vec<_>>()
                .join("|")
        })
        .collect();
    Some(TableData { header, rows })
}

enum Block {
    Line(String),
    Table {
        key: Option<String>,
        header: String,
        rows: Vec<String>,
    },
}

fn render_table(key: &Option<String>, header: &str, rows: &[String], kept: usize) -> String {
    let mut lines: Vec<String> = Vec::new();
    if let Some(k) = key {
        lines.push(format!("{}:", k));
    }
    lines.push(header.to_string());
    for row in rows.iter().take(kept) {
        lines.push(row.clone());
    }
    let dropped = rows.len().saturating_sub(kept);
    if dropped > 0 {
        lines.push(format!("(+{} meer; gebruik offset)", dropped));
    }
    lines.join("\n")
}

fn render_blocks(blocks: &[Block], kept: &[usize]) -> String {
    blocks
        .iter()
        .enumerate()
        .map(|(i, b)| match b {
            Block::Line(s) => s.clone(),
            Block::Table { key, header, rows } => render_table(key, header, rows, kept[i]),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn trim_blocks(blocks: &[Block], max_chars: usize) -> String {
    let mut kept: Vec<usize> = blocks
        .iter()
        .map(|b| match b {
            Block::Table { rows, .. } => rows.len(),
            Block::Line(_) => 0,
        })
        .collect();
    if char_len(&render_blocks(blocks, &kept)) <= max_chars {
        return render_blocks(blocks, &kept);
    }

    // Drop whole rows from the end (last table first), adding the offset hint.
    for idx in (0..blocks.len()).rev() {
        if char_len(&render_blocks(blocks, &kept)) <= max_chars {
            break;
        }
        let Block::Table { rows, .. } = &blocks[idx] else {
            continue;
        };
        let total = rows.len();
        if kept[idx] == 0 || total == 0 {
            continue;
        }
        kept[idx] = 0;
        if char_len(&render_blocks(blocks, &kept)) > max_chars {
            continue;
        }
        let mut lo = 0usize;
        let mut hi = total - 1;
        let mut best = 0usize;
        while lo <= hi {
            let mid = (lo + hi) / 2;
            kept[idx] = mid;
            if char_len(&render_blocks(blocks, &kept)) <= max_chars {
                best = mid;
                lo = mid + 1;
            } else if mid == 0 {
                break;
            } else {
                hi = mid - 1;
            }
        }
        kept[idx] = best;
    }
    let out = render_blocks(blocks, &kept);
    if char_len(&out) > max_chars {
        cap_text(&out, max_chars)
    } else {
        out
    }
}

fn object_blocks(obj: &Map<String, Value>) -> Vec<Block> {
    let mut blocks = Vec::new();
    for (k, v) in obj {
        if let Value::Array(arr) = v {
            if !arr.is_empty() && arr.iter().all(is_plain_object) {
                if let Some(t) = table_from(arr) {
                    blocks.push(Block::Table {
                        key: Some(k.clone()),
                        header: t.header,
                        rows: t.rows,
                    });
                    continue;
                }
            }
            let txt = if arr.is_empty() {
                "[]".to_string()
            } else {
                scalar_text(v)
            };
            blocks.push(Block::Line(if txt.is_empty() {
                format!("{}:", k)
            } else {
                format!("{}: {}", k, txt)
            }));
        } else {
            let txt = scalar_text(v);
            blocks.push(Block::Line(if txt.is_empty() {
                format!("{}:", k)
            } else {
                format!("{}: {}", k, txt)
            }));
        }
    }
    blocks
}

pub fn format_result(value: &Value, max_chars: usize) -> String {
    match value {
        Value::String(s) => cap_text(s, max_chars),
        Value::Object(obj) => {
            if obj.contains_key("error") {
                let json = serde_json::to_string(value).unwrap_or_default();
                return cap_text(&json, max_chars);
            }
            let blocks = object_blocks(obj);
            if blocks.is_empty() {
                return cap_text("{}", max_chars);
            }
            trim_blocks(&blocks, max_chars)
        }
        Value::Array(arr) => {
            if !arr.is_empty() && arr.iter().all(is_plain_object) {
                if let Some(t) = table_from(arr) {
                    let blocks = vec![Block::Table {
                        key: None,
                        header: t.header,
                        rows: t.rows,
                    }];
                    return trim_blocks(&blocks, max_chars);
                }
            }
            let json = serde_json::to_string(value).unwrap_or_default();
            cap_text(&json, max_chars)
        }
        Value::Null => cap_text("null", max_chars),
        other => cap_text(&other.to_string(), max_chars),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        name: String,
        input: Value,
        max_chars: usize,
        expected: String,
        #[serde(default)]
        max_ratio: Option<f64>,
    }

    #[derive(serde::Deserialize)]
    struct Cases {
        cases: Vec<Case>,
    }

    #[test]
    fn shared_format_cases_match() {
        let cases: Cases =
            serde_json::from_str(include_str!("../../../shared/ai-spec/format-cases.json"))
                .expect("format-cases.json must parse");
        for c in cases.cases {
            let got = format_result(&c.input, c.max_chars);
            assert_eq!(got, c.expected, "case {}", c.name);
            if let Some(max_ratio) = c.max_ratio {
                let json = serde_json::to_string(&c.input).expect("input stringify");
                let ratio = char_len(&got) as f64 / char_len(&json) as f64;
                assert!(
                    ratio <= max_ratio,
                    "case {} ratio {:.3} > {}",
                    c.name,
                    ratio,
                    max_ratio
                );
            }
        }
    }

    #[test]
    fn default_cap_is_large_enough_for_normal_results() {
        let value = serde_json::json!([{ "id": 1, "naam": "Wiskunde" }]);
        assert_eq!(
            format_result(&value, DEFAULT_FORMAT_MAX_CHARS),
            "id|naam\n1|Wiskunde"
        );
    }
}
