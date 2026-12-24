//! Shared AI spec: single source of truth for tools + system prompt.
//!
//! `shared/ai-spec/tools.json` holds every tool definition;
//! `shared/ai-spec/prompt.nl.md` holds the Dutch system prompt as sections.
//! Static layouts: `full` = HEAD + all PACK sections + TAIL_SHARED;
//! `compact` = HEAD + COMPACT + TAIL_SHARED. Volatile input (NOW sentence,
//! NOTES, CONTEXT) lives in DYNAMIC and renders per turn. The web build
//! consumes the same files (`src/lib/ai-spec.ts`); the parity test fails CI
//! on drift.

use std::collections::HashMap;
use std::sync::OnceLock;

static TOOLS_JSON: &str = include_str!("../../../shared/ai-spec/tools.json");
static PROMPT_MD: &str = include_str!("../../../shared/ai-spec/prompt.nl.md");

#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub name: String,
    pub pack: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone, Default)]
pub struct PromptSections {
    pub head: String,
    pub dynamic: String,
    pub tools: String,
    pub no_tools: String,
    pub compact: String,
    pub tail_shared: String,
    /// PACK_<NAME> sections in template order, keyed by lowercase name.
    pub packs: Vec<(String, String)>,
}

/// Template order; keeps Rust rendering identical to the TS object order.
const PACK_SECTIONS: &[(&str, &str)] = &[
    ("calendar", "PACK_CALENDAR"),
    ("homework", "PACK_HOMEWORK"),
    ("tests", "PACK_TESTS"),
    ("grades", "PACK_GRADES"),
    ("messages", "PACK_MESSAGES"),
    ("plan", "PACK_PLAN"),
    ("notes", "PACK_NOTES"),
    ("reminders", "PACK_REMINDERS"),
    ("info", "PACK_INFO"),
    ("search", "PACK_SEARCH"),
];

/// Lite/core profiles send only these packs.
pub const CORE_PACKS: &[&str] = &["plan", "tests"];

fn tool_specs_static() -> &'static Vec<ToolSpec> {
    static SPECS: OnceLock<Vec<ToolSpec>> = OnceLock::new();
    SPECS.get_or_init(|| {
        let parsed: serde_json::Value =
            serde_json::from_str(TOOLS_JSON).expect("shared/ai-spec/tools.json must parse");
        parsed
            .get("tools")
            .and_then(|t| t.as_array())
            .expect("tools.json must hold a tools array")
            .iter()
            .map(|t| ToolSpec {
                name: t
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                pack: t
                    .get("pack")
                    .and_then(|v| v.as_str())
                    .unwrap_or("core")
                    .to_string(),
                description: t
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                parameters: t
                    .get("parameters")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null),
            })
            .collect()
    })
}

/// All tool definitions, in spec order. Panics only if the checked-in spec
/// itself is malformed (covered by tests, never by user input).
pub fn tool_specs() -> &'static [ToolSpec] {
    tool_specs_static()
}

/// Section marker lines: `<!-- SECTION:NAME -->`.
fn parse_sections(md: &str) -> HashMap<String, String> {
    let mut parts: HashMap<String, Vec<String>> = HashMap::new();
    let mut current: Option<String> = None;
    for raw_line in md.split('\n') {
        let line = raw_line.trim();
        if line.starts_with("<!-- SECTION:") && line.ends_with("-->") {
            let name = line
                .trim_start_matches("<!-- SECTION:")
                .trim_end_matches("-->")
                .trim()
                .to_string();
            if name.chars().all(|c| c.is_ascii_uppercase() || c == '_') && !name.is_empty() {
                current = Some(name.clone());
                parts.entry(name).or_default();
                continue;
            }
        }
        if let Some(ref key) = current {
            if let Some(v) = parts.get_mut(key) {
                v.push(raw_line.to_string());
            }
        }
    }
    parts
        .into_iter()
        .map(|(k, lines)| (k, lines.join("\n").trim().to_string()))
        .collect()
}

fn prompt_sections_static() -> &'static PromptSections {
    static SECTIONS: OnceLock<PromptSections> = OnceLock::new();
    SECTIONS.get_or_init(|| {
        let parts = parse_sections(PROMPT_MD);
        let get = |name: &str| -> String { parts.get(name).cloned().unwrap_or_default() };
        let packs = PACK_SECTIONS
            .iter()
            .map(|(key, marker)| (key.to_string(), get(marker)))
            .filter(|(_, body)| !body.is_empty())
            .collect();
        PromptSections {
            head: get("HEAD"),
            dynamic: get("DYNAMIC"),
            tools: get("TOOLS"),
            no_tools: get("NO_TOOLS"),
            compact: get("COMPACT"),
            tail_shared: get("TAIL_SHARED"),
            packs,
        }
    })
}

pub fn prompt_sections() -> &'static PromptSections {
    prompt_sections_static()
}

/// First sentence of a description (tool-list rendering, both platforms).
pub fn first_sentence(description: &str) -> &str {
    description.split('.').next().unwrap_or(description)
}

/// `- name: first sentence` lines, given order. Callers pass their
/// settings-filtered defs so listed tools always match offered tools.
pub fn render_tool_list(tools: &[(&str, &str)]) -> String {
    tools
        .iter()
        .map(|(name, description)| format!("- {}: {}", name, first_sentence(description)))
        .collect::<Vec<_>>()
        .join("\n")
}

pub struct PromptInput<'a> {
    pub now: &'a str,
    /// Formatted notes block, or None when disabled/unavailable.
    pub notes: Option<&'a str>,
    /// Page context text, or None when absent.
    pub context: Option<&'a str>,
    /// Rendered tool list, or None for the no-tools prompt.
    pub tool_list: Option<&'a str>,
    /// `core` | `packs` | `full`; None keeps the legacy full behavior.
    pub prompt_mode: Option<&'a str>,
    /// Pack keys for `packs` mode; None means all packs.
    pub packs: Option<&'a [&'a str]>,
}

pub struct DynamicPromptInput<'a> {
    pub now: &'a str,
    /// Formatted notes block, or None when disabled/unavailable.
    pub notes: Option<&'a str>,
    /// Page context text, or None when absent.
    pub context: Option<&'a str>,
}

fn present(value: Option<&str>) -> bool {
    value.is_some_and(|v| !v.is_empty())
}

/// Static prompt for a layout; contains no date, time or per-turn input.
pub fn render_static_prompt(layout: &str) -> String {
    let sections = prompt_sections();
    let mut parts: Vec<String> = vec![sections.head.clone()];
    if layout == "compact" {
        if !sections.compact.is_empty() {
            parts.push(sections.compact.clone());
        }
    } else {
        for (_, body) in &sections.packs {
            if !body.is_empty() {
                parts.push(body.clone());
            }
        }
    }
    parts.push(sections.tail_shared.clone());
    parts
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn render_dynamic_with(sections: &PromptSections, input: &DynamicPromptInput) -> String {
    sections
        .dynamic
        .split("\n\n")
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .filter(|p| {
            if p.contains("{{NOW}}") && input.now.is_empty() {
                return false;
            }
            if p.contains("{{NOTES}}") && !present(input.notes) {
                return false;
            }
            if p.contains("{{CONTEXT}}") && !present(input.context) {
                return false;
            }
            true
        })
        .map(|p| {
            p.replacen("{{NOW}}", input.now, 1)
                .replacen("{{NOTES}}", input.notes.unwrap_or(""), 1)
                .replacen("{{CONTEXT}}", input.context.unwrap_or(""), 1)
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Per-turn block: NOW sentence, notes and screen context (empty parts skipped).
pub fn render_dynamic_block(input: &DynamicPromptInput) -> String {
    render_dynamic_with(prompt_sections(), input)
}

/// Legacy combined renderer kept until the loops switch to
/// render_static_prompt + render_dynamic_block. Composes DYNAMIC with the old
/// TOOLS/NO_TOOLS/pack selection so existing callers and tests keep working.
pub fn render_prompt(sections: &PromptSections, input: &PromptInput) -> String {
    let fill_tool_list = |template: &str| -> String {
        template.replacen("{{TOOL_LIST}}", input.tool_list.unwrap_or(""), 1)
    };
    let dynamic = render_dynamic_with(
        sections,
        &DynamicPromptInput {
            now: input.now,
            notes: input.notes,
            context: input.context,
        },
    );
    let mode = input.prompt_mode.unwrap_or(if input.tool_list.is_some() {
        "full"
    } else {
        "core"
    });
    let mut parts: Vec<String> = vec![sections.head.clone(), dynamic];
    if let Some(list) = input.tool_list {
        let _ = list;
        if mode == "full" {
            parts.push(fill_tool_list(&sections.tools));
        }
        let selected: Vec<String> = if mode == "core" {
            CORE_PACKS.iter().map(|p| p.to_string()).collect()
        } else if mode == "packs" {
            input
                .packs
                .map(|p| p.iter().map(|s| s.to_string()).collect())
                .unwrap_or_else(|| sections.packs.iter().map(|(k, _)| k.clone()).collect())
        } else {
            sections.packs.iter().map(|(k, _)| k.clone()).collect()
        };
        for pack in selected {
            if let Some((_, body)) = sections.packs.iter().find(|(k, _)| *k == pack) {
                parts.push(fill_tool_list(body));
            }
        }
    } else {
        parts.push(sections.no_tools.clone());
    }
    parts.push(sections.tail_shared.clone());
    parts
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec_holds_54_tools() {
        let specs = tool_specs();
        assert_eq!(specs.len(), 54);
        for t in specs {
            assert!(!t.name.is_empty());
            assert!(!t.description.is_empty());
            assert!(t.parameters.is_object());
        }
    }

    #[test]
    fn sections_parse_all_present() {
        let s = prompt_sections();
        for (name, body) in [
            ("HEAD", &s.head),
            ("DYNAMIC", &s.dynamic),
            ("TOOLS", &s.tools),
            ("NO_TOOLS", &s.no_tools),
            ("COMPACT", &s.compact),
            ("TAIL_SHARED", &s.tail_shared),
        ] {
            assert!(!body.is_empty(), "section {} missing", name);
        }
        assert!(!s.head.contains("{{NOW}}"));
        assert!(s.dynamic.contains("{{NOW}}"));
        assert!(s.dynamic.contains("{{NOTES}}"));
        assert!(s.dynamic.contains("{{CONTEXT}}"));
        assert!(s.tools.contains("{{TOOL_LIST}}"));
        assert_eq!(s.packs.len(), PACK_SECTIONS.len());
        assert!(s.packs.iter().any(|(k, _)| k == "plan"));
        assert!(s.packs.iter().any(|(k, _)| k == "tests"));
        assert!(s.packs.iter().any(|(k, _)| k == "search"));
    }

    #[test]
    fn render_modes_have_no_leftovers() {
        let s = prompt_sections();
        let specs = tool_specs();
        let pairs: Vec<(&str, &str)> = specs
            .iter()
            .map(|t| (t.name.as_str(), t.description.as_str()))
            .collect();
        let list = render_tool_list(&pairs);
        assert_eq!(list.lines().count(), specs.len());
        for line in list.lines() {
            assert!(line.starts_with("- "));
        }
        let full = render_prompt(
            s,
            &PromptInput {
                now: "NU: ...",
                notes: Some("<notities/>"),
                context: Some("ctx"),
                tool_list: Some(&list),
                prompt_mode: None,
                packs: None,
            },
        );
        assert!(!full.contains("{{"));
        assert!(!full.contains("SECTION:"));
        let plain = render_prompt(
            s,
            &PromptInput {
                now: "NU: ...",
                notes: None,
                context: None,
                tool_list: None,
                prompt_mode: None,
                packs: None,
            },
        );
        assert!(!plain.contains("{{"));
        assert!(plain.contains("geen directe toegang"));
    }

    #[test]
    fn static_layouts_are_deterministic_and_dateless() {
        let full = render_static_prompt("full");
        let compact = render_static_prompt("compact");
        for prompt in [&full, &compact] {
            assert!(!prompt.contains("{{"));
            assert!(!prompt.contains("SECTION:"));
            assert!(!prompt.contains("NU:"));
            assert!(!prompt.contains("Huidige context van de app:"));
            assert!(prompt.contains("Je bent Friday AI"));
            assert!(prompt.contains("Vooraf opgehaald"));
            assert!(prompt.contains("Veiligheid:"));
            let re = regex::Regex::new(r"\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}").unwrap();
            assert!(!re.is_match(prompt), "date/time leaked into static prompt");
        }
        assert!(full.contains("Agenda: gebruik get_calendar_events"));
        assert!(full.contains("Friday's Plan is een aparte"));
        assert!(!full.contains("Tools: gebruik `agenda`"));
        assert!(compact.contains("Tools: gebruik `agenda`"));
        assert!(compact.contains("Vooraf opgehaald"));
        assert!(!compact.contains("Agenda: gebruik get_calendar_events"));
        assert!(!compact.contains("Cijfers: gebruik eerst"));
    }

    #[test]
    fn dynamic_block_skips_empty_parts() {
        let with = render_dynamic_block(&DynamicPromptInput {
            now: "NU: vrijdag 2 oktober 2026, 14:35",
            notes: Some("<notities/>"),
            context: Some("Pagina: Agenda"),
        });
        assert!(with.contains("NU: vrijdag 2 oktober 2026, 14:35"));
        assert!(with.contains("Gebruik deze datum als 'vandaag'"));
        assert!(with.contains("<notities/>"));
        assert!(with.contains("Huidige context van de app:\nPagina: Agenda"));
        assert!(!with.contains("{{"));

        let minimal = render_dynamic_block(&DynamicPromptInput {
            now: "NU: ...",
            notes: None,
            context: None,
        });
        assert!(minimal.contains("NU: ..."));
        assert!(!minimal.contains("<notities"));
        assert!(!minimal.contains("Huidige context van de app:"));
        assert!(!minimal.contains("\n\n\n"));
    }

    #[test]
    fn first_sentence_matches_typescript() {
        assert_eq!(first_sentence("Haal x op. Meer."), "Haal x op");
        assert_eq!(first_sentence("Zonder punt"), "Zonder punt");
    }
}
