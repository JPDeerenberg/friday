//! Compact-layout prefetch (WP9): fetch likely data for the newest user
//! message before the first model call, so a small model can answer in one
//! request. Rules live in `shared/ai-spec/prefetch.json`; the TS twin is
//! `src/lib/ai-prefetch.ts`. Both run `prefetch-cases.json` in tests.

use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::sync::OnceLock;

static PREFETCH_JSON: &str = include_str!("../../../shared/ai-spec/prefetch.json");

#[derive(Debug, Clone, Deserialize)]
struct CallSpec {
    tool: String,
    #[serde(default)]
    args: Value,
}

#[derive(Debug, Clone, Deserialize)]
struct RuleSpec {
    id: String,
    patterns: Vec<String>,
    calls: Vec<CallSpec>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrefetchSpec {
    #[allow(dead_code)]
    version: u32,
    max_fetches: usize,
    max_chars: usize,
    rules: Vec<RuleSpec>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PrefetchCall {
    pub tool: String,
    pub args: Value,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PrefetchFetch {
    pub id: String,
    pub calls: Vec<PrefetchCall>,
}

struct CompiledRule {
    id: String,
    patterns: Vec<Regex>,
    calls: Vec<CallSpec>,
}

fn spec() -> &'static PrefetchSpec {
    static SPEC: OnceLock<PrefetchSpec> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(PREFETCH_JSON).expect("shared/ai-spec/prefetch.json must parse")
    })
}

fn compiled_rules() -> &'static Vec<CompiledRule> {
    static RULES: OnceLock<Vec<CompiledRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        spec()
            .rules
            .iter()
            .map(|rule| CompiledRule {
                id: rule.id.clone(),
                patterns: rule
                    .patterns
                    .iter()
                    .filter_map(|p| Regex::new(&format!("(?i){p}")).ok())
                    .collect(),
                calls: rule.calls.clone(),
            })
            .collect()
    })
}

pub fn max_chars() -> usize {
    spec().max_chars
}

pub fn max_fetches() -> usize {
    spec().max_fetches
}

fn substitute_value(value: &Value, today: &str, end: &str) -> Value {
    match value {
        Value::String(s) => {
            Value::String(s.replace("{{today+7}}", end).replace("{{today}}", today))
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| substitute_value(item, today, end))
                .collect(),
        ),
        Value::Object(obj) => {
            let mut out = serde_json::Map::new();
            for (key, item) in obj {
                out.insert(key.clone(), substitute_value(item, today, end));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Plan at most `max_fetches` prefetches for the newest user message. Only
/// the compact layout prefetches; `allowed_tools` is the settings-filtered
/// list of real tools (disabled tools are skipped and do not use a slot).
pub fn plan_prefetch(
    message: &str,
    layout: &str,
    today: &str,
    allowed_tools: &[String],
) -> Vec<PrefetchFetch> {
    if layout != "compact" || message.is_empty() {
        return Vec::new();
    }
    let end = crate::ai::time::add_days(today, 7);
    let mut seen: Vec<(String, Value)> = Vec::new();
    let mut fetches: Vec<PrefetchFetch> = Vec::new();
    for rule in compiled_rules() {
        if fetches.len() >= spec().max_fetches {
            break;
        }
        if !rule.patterns.iter().any(|re| re.is_match(message)) {
            continue;
        }
        let mut calls: Vec<PrefetchCall> = Vec::new();
        for call in &rule.calls {
            if !allowed_tools.iter().any(|name| name == &call.tool) {
                continue;
            }
            let args = if call.args.is_object() {
                substitute_value(&call.args, today, &end)
            } else {
                serde_json::json!({})
            };
            if seen
                .iter()
                .any(|(tool, prev_args)| tool == &call.tool && prev_args == &args)
            {
                continue;
            }
            seen.push((call.tool.clone(), args.clone()));
            calls.push(PrefetchCall {
                tool: call.tool.clone(),
                args,
            });
        }
        if calls.is_empty() {
            continue;
        }
        fetches.push(PrefetchFetch {
            id: rule.id.clone(),
            calls,
        });
    }
    fetches
}

fn cap_text(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

/// Render prefetched results under the Dutch "Vooraf opgehaald" heading.
pub fn format_prefetch_block(entries: &[(String, String)]) -> String {
    let mut lines: Vec<String> = Vec::new();
    for (tool, text) in entries {
        let capped = cap_text(text, spec().max_chars);
        if capped.trim().is_empty() {
            continue;
        }
        lines.push(format!("### {}", tool));
        lines.push(capped);
    }
    if lines.is_empty() {
        return String::new();
    }
    format!("Vooraf opgehaald:\n{}", lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct PlanCase {
        name: String,
        message: String,
        layout: String,
        today: String,
        #[serde(rename = "allowedTools")]
        allowed_tools: Vec<String>,
        expected: Vec<PrefetchFetch>,
    }

    #[derive(Deserialize)]
    struct FormatEntry {
        tool: String,
        text: String,
    }

    #[derive(Deserialize)]
    struct FormatCase {
        name: String,
        entries: Vec<FormatEntry>,
        expected: String,
    }

    #[derive(Deserialize)]
    struct Cases {
        cases: Vec<PlanCase>,
        #[serde(rename = "formatCases")]
        format_cases: Vec<FormatCase>,
    }

    #[test]
    fn shared_prefetch_cases_match() {
        let cases: Cases =
            serde_json::from_str(include_str!("../../../shared/ai-spec/prefetch-cases.json"))
                .expect("prefetch-cases.json must parse");
        for c in cases.cases {
            let got = plan_prefetch(&c.message, &c.layout, &c.today, &c.allowed_tools);
            assert_eq!(got, c.expected, "case {}", c.name);
        }
        for c in cases.format_cases {
            let entries: Vec<(String, String)> =
                c.entries.into_iter().map(|e| (e.tool, e.text)).collect();
            let got = format_prefetch_block(&entries);
            assert_eq!(got, c.expected, "format case {}", c.name);
        }
    }

    #[test]
    fn caps_entries_and_fetches_from_spec() {
        assert_eq!(max_fetches(), 2);
        assert_eq!(max_chars(), 1500);
        let long = "a".repeat(2000);
        let block = format_prefetch_block(&[("x".to_string(), long)]);
        let text = block
            .strip_prefix("Vooraf opgehaald:\n### x\n")
            .expect("heading");
        assert_eq!(text.chars().count(), 1500);
        assert!(text.ends_with('…'));
    }
}
