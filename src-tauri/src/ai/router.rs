//! Deterministic tool router (no LLM call).
//!
//! Rules live in `shared/ai-spec/router.json`; the TS twin is
//! `src/lib/ai-router.ts`. Both run `router-cases.json` in tests.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;

static ROUTER_JSON: &str = include_str!("../../../shared/ai-spec/router.json");

#[derive(Debug, Clone, serde::Deserialize)]
struct Rule {
    pack: String,
    patterns: Vec<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RouterSpec {
    screen_packs: HashMap<String, Vec<String>>,
    rules: Vec<Rule>,
    default_packs: Vec<String>,
    max_packs: usize,
    #[allow(dead_code)]
    sticky_turns: usize,
    #[allow(dead_code)]
    version: u32,
}

fn spec() -> &'static RouterSpec {
    static SPEC: OnceLock<RouterSpec> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(ROUTER_JSON).expect("shared/ai-spec/router.json must parse")
    })
}

fn compiled_rules() -> &'static Vec<(String, Vec<Regex>)> {
    static RULES: OnceLock<Vec<(String, Vec<Regex>)>> = OnceLock::new();
    RULES.get_or_init(|| {
        spec()
            .rules
            .iter()
            .map(|r| {
                (
                    r.pack.clone(),
                    r.patterns
                        .iter()
                        .filter_map(|p| Regex::new(&format!("(?i){p}")).ok())
                        .collect(),
                )
            })
            .collect()
    })
}

pub fn tool_count_by_pack() -> HashMap<String, usize> {
    let mut out = HashMap::new();
    for tool in crate::ai::spec::tool_specs() {
        *out.entry(tool.pack.clone()).or_insert(0) += 1;
    }
    out
}

fn screen_packs_for(page_context: Option<&str>) -> Vec<String> {
    let Some(ctx) = page_context else {
        return Vec::new();
    };
    let text = ctx.to_lowercase();
    let mut out = Vec::new();
    for (screen, packs) in &spec().screen_packs {
        if screen.split('-').all(|w| text.contains(w)) {
            out.extend(packs.iter().cloned());
        }
    }
    if text.contains("cijfers") || text.contains("grades") {
        out.push("grades".to_string());
    }
    if text.contains("friday's plan")
        || text.contains("ai-planning")
        || text.contains("ai-schedule")
    {
        out.extend(["plan", "tests", "homework"].iter().map(|s| s.to_string()));
    }
    out
}

/// Select tool packs for one turn. `previous_packs` keeps follow-ups alive;
/// unmatched messages fall back to calendar + homework + plan.
pub fn route_packs(
    message: &str,
    page_context: Option<&str>,
    previous_packs: &[String],
    max_tools: usize,
) -> Vec<String> {
    let mut matched: HashSet<String> = HashSet::new();
    for (pack, patterns) in compiled_rules() {
        if patterns.iter().any(|re| re.is_match(message)) {
            matched.insert(pack.clone());
        }
    }
    for pack in screen_packs_for(page_context) {
        matched.insert(pack);
    }
    for pack in previous_packs {
        matched.insert(pack.clone());
    }

    let order = [
        "core",
        "grades",
        "calendar",
        "homework",
        "tests",
        "messages",
        "plan",
        "notes",
        "reminders",
        "info",
        "search",
    ];
    let mut ordered: Vec<String> = vec!["core".to_string()];
    for pack in order {
        if pack != "core" && matched.contains(pack) {
            ordered.push(pack.to_string());
        }
    }
    if ordered.len() == 1 {
        ordered = spec().default_packs.clone();
    }
    let mut seen = HashSet::new();
    ordered.retain(|p| seen.insert(p.clone()));
    ordered.truncate(spec().max_packs);

    let counts = tool_count_by_pack();
    let mut kept = Vec::new();
    let mut used = 0usize;
    for pack in ordered {
        let n = counts.get(&pack).copied().unwrap_or(0);
        if !kept.is_empty() && used + n > max_tools {
            continue;
        }
        used += n;
        kept.push(pack);
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Case {
        message: String,
        #[serde(default)]
        page: Option<String>,
        #[serde(rename = "expectedIncludes")]
        expected_includes: Vec<String>,
        #[serde(rename = "expectedExcludes", default)]
        expected_excludes: Vec<String>,
    }

    #[derive(serde::Deserialize)]
    struct Cases {
        cases: Vec<Case>,
    }

    #[test]
    fn router_cases_select_the_expected_packs() {
        let cases: Cases =
            serde_json::from_str(include_str!("../../../shared/ai-spec/router-cases.json"))
                .expect("router-cases.json must parse");
        for c in cases.cases {
            let packs = route_packs(&c.message, c.page.as_deref(), &[], 999);
            for expected in &c.expected_includes {
                assert!(
                    packs.contains(expected),
                    "{} -> {:?} mist {}",
                    c.message,
                    packs,
                    expected
                );
            }
            for excluded in &c.expected_excludes {
                assert!(
                    !packs.contains(excluded),
                    "{} -> {:?} bevat onverwachts {}",
                    c.message,
                    packs,
                    excluded
                );
            }
            assert_eq!(packs.first().map(String::as_str), Some("core"));
        }
    }

    #[test]
    fn lite_tool_cap_trims_whole_packs() {
        let packs = route_packs("Mijn cijfer en gemiddelde?", None, &[], 8);
        assert_eq!(packs.first().map(String::as_str), Some("core"));
        assert!(packs.contains(&"grades".to_string()));
        assert!(!packs.contains(&"calendar".to_string()));
    }
}
