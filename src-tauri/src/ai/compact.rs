//! Compact tool layer: six small tools replace the full 54-tool schema on
//! tight token budgets (Groq/free tiers, lite profile).
//!
//! Definitions live in `shared/ai-spec/compact.json`; the TS twin is
//! `src/lib/ai-compact.ts` and both run `shared/ai-spec/compact-cases.json`.
//! The `run` tool's description is generated from `tools.json` so it always
//! matches the tools the user's settings allow.
//!
//! Pure functions only: no clock, no network. `cijfers` returns placeholders
//! (`{{schoolyear_id}}`, `{{today}}`) that the executor fills in.

use std::collections::HashSet;
use std::sync::OnceLock;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::ai::spec::{tool_specs, ToolSpec};

static COMPACT_JSON: &str = include_str!("../../../shared/ai-spec/compact.json");

/// Placeholder for the current school year id (resolved from get_schoolyears).
pub const SCHOOLYEAR_PLACEHOLDER: &str = "{{schoolyear_id}}";
/// Placeholder for today's Amsterdam date (yyyy-MM-dd).
pub const TODAY_PLACEHOLDER: &str = "{{today}}";

/// Real tools already covered by the five domain compact tools.
const COVERED_TOOLS: &[&str] = &[
    "get_calendar_events",
    "get_ai_schedule",
    "get_assignments",
    "search_everything",
    "get_full_grade_overview",
    "create_ai_schedule_item",
    "complete_ai_schedule_item",
    "delete_ai_schedule_item",
    "move_ai_schedule_item",
    "update_ai_schedule_item",
];

#[derive(Debug, Clone, serde::Deserialize)]
pub struct CompactToolDef {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Debug, Clone, serde::Deserialize)]
struct CompactSpecFile {
    #[allow(dead_code)]
    version: u32,
    tools: Vec<CompactToolDef>,
}

fn compact_spec() -> &'static CompactSpecFile {
    static SPEC: OnceLock<CompactSpecFile> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(COMPACT_JSON).expect("shared/ai-spec/compact.json must parse")
    })
}

fn compact_def(name: &str) -> Option<&'static CompactToolDef> {
    compact_spec().tools.iter().find(|t| t.name == name)
}

fn real_tool(name: &str) -> Option<&'static ToolSpec> {
    tool_specs().iter().find(|t| t.name == name)
}

fn tool_signature(tool: &ToolSpec) -> String {
    let properties = tool.parameters.get("properties").and_then(Value::as_object);
    let required: HashSet<&str> = tool
        .parameters
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut args = Vec::new();
    if let Some(props) = properties {
        for key in props.keys() {
            if required.contains(key.as_str()) {
                args.push(key.clone());
            } else {
                args.push(format!("{key}?"));
            }
        }
    }
    format!("{}({})", tool.name, args.join(","))
}

fn run_description(allowed: &HashSet<&str>) -> String {
    let base = compact_def("run")
        .map(|d| d.description.as_str())
        .unwrap_or("");
    let lines: Vec<String> = tool_specs()
        .iter()
        .filter(|t| allowed.contains(t.name.as_str()) && !COVERED_TOOLS.contains(&t.name.as_str()))
        .map(tool_signature)
        .collect();
    if lines.is_empty() {
        base.to_string()
    } else {
        format!("{base}\n{}", lines.join("\n"))
    }
}

/// The six compact definitions in fixed order. `allowed_defs` is the
/// settings-filtered real tool list; it only affects the generated `run` list.
pub fn compact_tool_defs(allowed_defs: &[ToolSpec]) -> Vec<CompactToolDef> {
    let allowed: HashSet<&str> = allowed_defs.iter().map(|t| t.name.as_str()).collect();
    compact_spec()
        .tools
        .iter()
        .map(|def| CompactToolDef {
            name: def.name.clone(),
            description: if def.name == "run" {
                run_description(&allowed)
            } else {
                def.description.clone()
            },
            parameters: def.parameters.clone(),
        })
        .collect()
}

/// One expanded real tool call.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CompactCall {
    pub name: String,
    pub args: Map<String, Value>,
}

/// Result of expanding one model call: `{calls}` or `{error}`.
#[derive(Debug, Clone, PartialEq)]
pub enum ExpandResult {
    Calls(Vec<CompactCall>),
    Error(String),
}

impl ExpandResult {
    /// JSON shape matching the TS union (`{ "calls": [...] }` / `{ "error": "..." }`).
    pub fn to_json(&self) -> Value {
        match self {
            ExpandResult::Calls(calls) => serde_json::json!({ "calls": calls }),
            ExpandResult::Error(message) => serde_json::json!({ "error": message }),
        }
    }
}

fn unknown_error(name: &str) -> String {
    format!("Onbekende tool: {name}. Kies een tool uit de lijst of gebruik run.")
}

fn disabled_error(name: &str) -> String {
    format!("Tool '{name}' is niet ingeschakeld in de huidige instellingen.")
}

fn schema_json(schema: &Value) -> String {
    if schema.is_null() {
        return "{}".to_string();
    }
    serde_json::to_string(schema).unwrap_or_else(|_| "{}".to_string())
}

fn missing_required(schema: &Value, args: &Map<String, Value>) -> Vec<String> {
    schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|key| match args.get(*key) {
                    None | Some(Value::Null) => true,
                    _ => false,
                })
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn missing_error(tool_name: &str, missing: &[String], schema: &Value) -> String {
    format!(
        "Ontbrekende verplichte argumenten voor {tool_name}: {}. Parameters: {}",
        missing.join(", "),
        schema_json(schema)
    )
}

fn as_object(args: &Value, name: &str) -> Result<Map<String, Value>, String> {
    match args {
        Value::Null => Ok(Map::new()),
        Value::Object(map) => Ok(map.clone()),
        _ => Err(format!("Argumenten voor {name} moeten een object zijn.")),
    }
}

fn opt_arg(args: &Map<String, Value>, key: &str) -> Option<Value> {
    match args.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        Some(v) => Some(v.clone()),
    }
}

fn parse_run_args(raw: Option<&Value>) -> Result<Map<String, Value>, String> {
    match raw {
        None | Some(Value::Null) => Ok(Map::new()),
        Some(Value::Object(map)) => Ok(map.clone()),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Ok(Map::new());
            }
            match serde_json::from_str::<Value>(trimmed) {
                Ok(Value::Object(map)) => Ok(map),
                _ => Err("run: args moet een JSON-object zijn.".to_string()),
            }
        }
        _ => Err("run: args moet een JSON-object zijn.".to_string()),
    }
}

/// Expand one model tool call into real tool calls, or return a Dutch error.
///
/// - Real, allowed tool names pass through unchanged.
/// - Unknown, disabled, nested and incomplete calls are refused; missing
///   required arguments include the full parameter schema.
pub fn expand_call(name: &str, args: &Value, allowed_names: &[String]) -> ExpandResult {
    let allowed: HashSet<&str> = allowed_names.iter().map(String::as_str).collect();
    if let Some(compact) = compact_def(name) {
        let arg_map = match as_object(args, name) {
            Ok(map) => map,
            Err(error) => return ExpandResult::Error(error),
        };
        let missing = missing_required(&compact.parameters, &arg_map);
        if !missing.is_empty() {
            return ExpandResult::Error(missing_error(name, &missing, &compact.parameters));
        }
        return expand_compact(compact, &arg_map, &allowed);
    }

    if real_tool(name).is_some() {
        if !allowed.contains(name) {
            return ExpandResult::Error(disabled_error(name));
        }
        let arg_map = match as_object(args, name) {
            Ok(map) => map,
            Err(error) => return ExpandResult::Error(error),
        };
        return ExpandResult::Calls(vec![CompactCall {
            name: name.to_string(),
            args: arg_map,
        }]);
    }

    ExpandResult::Error(unknown_error(name))
}

fn expand_compact(
    def: &CompactToolDef,
    args: &Map<String, Value>,
    allowed: &HashSet<&str>,
) -> ExpandResult {
    match def.name.as_str() {
        "agenda" => {
            let mut calls = Vec::new();
            for target in ["get_calendar_events", "get_ai_schedule", "get_assignments"] {
                if !allowed.contains(target) {
                    continue;
                }
                let mut map = Map::new();
                map.insert(
                    "start".to_string(),
                    args.get("start").cloned().unwrap_or(Value::Null),
                );
                map.insert(
                    "end".to_string(),
                    args.get("end").cloned().unwrap_or(Value::Null),
                );
                calls.push(CompactCall {
                    name: target.to_string(),
                    args: map,
                });
            }
            if calls.is_empty() {
                return ExpandResult::Error(
                    "agenda: geen van de agenda-tools is ingeschakeld.".to_string(),
                );
            }
            ExpandResult::Calls(calls)
        }

        "zoek" => {
            if !allowed.contains("search_everything") {
                return ExpandResult::Error(disabled_error("search_everything"));
            }
            let mut map = Map::new();
            map.insert(
                "query".to_string(),
                args.get("query").cloned().unwrap_or(Value::Null),
            );
            if let Some(start) = opt_arg(args, "start") {
                map.insert("start".to_string(), start);
            }
            if let Some(end) = opt_arg(args, "end") {
                map.insert("end".to_string(), end);
            }
            ExpandResult::Calls(vec![CompactCall {
                name: "search_everything".to_string(),
                args: map,
            }])
        }

        "cijfers" => {
            if !allowed.contains("get_full_grade_overview") {
                return ExpandResult::Error(disabled_error("get_full_grade_overview"));
            }
            let mut map = Map::new();
            map.insert(
                "schoolyear_id".to_string(),
                Value::String(SCHOOLYEAR_PLACEHOLDER.to_string()),
            );
            map.insert(
                "einde".to_string(),
                Value::String(TODAY_PLACEHOLDER.to_string()),
            );
            if let Some(vak) = opt_arg(args, "vak") {
                map.insert("vak".to_string(), vak);
            }
            ExpandResult::Calls(vec![CompactCall {
                name: "get_full_grade_overview".to_string(),
                args: map,
            }])
        }

        "plan_toevoegen" => {
            if !allowed.contains("create_ai_schedule_item") {
                return ExpandResult::Error(disabled_error("create_ai_schedule_item"));
            }
            let items = match args.get("items") {
                Some(Value::Array(arr)) => arr,
                _ => {
                    return ExpandResult::Error(
                        "plan_toevoegen: items moet een lijst zijn.".to_string(),
                    )
                }
            };
            if items.is_empty() {
                return ExpandResult::Error(
                    "plan_toevoegen: items mag niet leeg zijn.".to_string(),
                );
            }
            let item_schema = def
                .parameters
                .get("properties")
                .and_then(|v| v.get("items"))
                .and_then(|v| v.get("items"))
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new()));
            let mut calls = Vec::new();
            for (index, item) in items.iter().enumerate() {
                let Some(rec) = item.as_object() else {
                    return ExpandResult::Error(format!(
                        "plan_toevoegen: item {} moet een object zijn.",
                        index + 1
                    ));
                };
                let missing = missing_required(&item_schema, rec);
                if !missing.is_empty() {
                    return ExpandResult::Error(format!(
                        "Ontbrekende verplichte argumenten voor plan_toevoegen (item {}): {}. Parameters: {}",
                        index + 1,
                        missing.join(", "),
                        schema_json(&def.parameters)
                    ));
                }
                let mut map = Map::new();
                map.insert(
                    "title".to_string(),
                    rec.get("title").cloned().unwrap_or(Value::Null),
                );
                map.insert(
                    "start".to_string(),
                    rec.get("start").cloned().unwrap_or(Value::Null),
                );
                map.insert(
                    "end".to_string(),
                    rec.get("end").cloned().unwrap_or(Value::Null),
                );
                map.insert(
                    "item_type".to_string(),
                    opt_arg(rec, "item_type")
                        .unwrap_or_else(|| Value::String("study_block".to_string())),
                );
                calls.push(CompactCall {
                    name: "create_ai_schedule_item".to_string(),
                    args: map,
                });
            }
            ExpandResult::Calls(calls)
        }

        "plan_wijzig" => {
            let id = args.get("id").cloned().unwrap_or(Value::Null);
            let actie = match opt_arg(args, "actie") {
                None => None,
                Some(Value::String(s)) => {
                    let low = s.trim().to_lowercase();
                    if low == "klaar" || low == "verwijder" {
                        Some(low)
                    } else {
                        return ExpandResult::Error(
                            "plan_wijzig: actie moet 'klaar' of 'verwijder' zijn.".to_string(),
                        );
                    }
                }
                Some(_) => {
                    return ExpandResult::Error(
                        "plan_wijzig: actie moet 'klaar' of 'verwijder' zijn.".to_string(),
                    )
                }
            };
            if actie.as_deref() == Some("klaar") {
                if !allowed.contains("complete_ai_schedule_item") {
                    return ExpandResult::Error(disabled_error("complete_ai_schedule_item"));
                }
                let mut map = Map::new();
                map.insert("id".to_string(), id);
                return ExpandResult::Calls(vec![CompactCall {
                    name: "complete_ai_schedule_item".to_string(),
                    args: map,
                }]);
            }
            if actie.as_deref() == Some("verwijder") {
                if !allowed.contains("delete_ai_schedule_item") {
                    return ExpandResult::Error(disabled_error("delete_ai_schedule_item"));
                }
                let mut map = Map::new();
                map.insert("id".to_string(), id);
                return ExpandResult::Calls(vec![CompactCall {
                    name: "delete_ai_schedule_item".to_string(),
                    args: map,
                }]);
            }
            let start = opt_arg(args, "start");
            let end = opt_arg(args, "end");
            let title = opt_arg(args, "title");
            if start.is_some() && end.is_none() && title.is_none() {
                if !allowed.contains("move_ai_schedule_item") {
                    return ExpandResult::Error(disabled_error("move_ai_schedule_item"));
                }
                let mut map = Map::new();
                map.insert("id".to_string(), id);
                map.insert("new_start".to_string(), start.unwrap_or(Value::Null));
                return ExpandResult::Calls(vec![CompactCall {
                    name: "move_ai_schedule_item".to_string(),
                    args: map,
                }]);
            }
            if !allowed.contains("update_ai_schedule_item") {
                return ExpandResult::Error(disabled_error("update_ai_schedule_item"));
            }
            let mut map = Map::new();
            map.insert("id".to_string(), id);
            if let Some(start) = start {
                map.insert("start".to_string(), start);
            }
            if let Some(end) = end {
                map.insert("end".to_string(), end);
            }
            if let Some(title) = title {
                map.insert("title".to_string(), title);
            }
            ExpandResult::Calls(vec![CompactCall {
                name: "update_ai_schedule_item".to_string(),
                args: map,
            }])
        }

        "run" => {
            let target = match args.get("tool").and_then(Value::as_str) {
                Some(target) => target,
                None => {
                    return ExpandResult::Error("run: tool moet een tekst zijn.".to_string());
                }
            };
            if target == "run" {
                return ExpandResult::Error(
                    "run mag niet opnieuw run aanroepen. Kies een echte tool.".to_string(),
                );
            }
            let Some(real) = real_tool(target) else {
                return ExpandResult::Error(unknown_error(target));
            };
            if !allowed.contains(target) {
                return ExpandResult::Error(disabled_error(target));
            }
            let run_args = match parse_run_args(args.get("args")) {
                Ok(map) => map,
                Err(error) => return ExpandResult::Error(error),
            };
            let missing = missing_required(&real.parameters, &run_args);
            if !missing.is_empty() {
                return ExpandResult::Error(missing_error(target, &missing, &real.parameters));
            }
            ExpandResult::Calls(vec![CompactCall {
                name: target.to_string(),
                args: run_args,
            }])
        }

        other => ExpandResult::Error(unknown_error(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static CASES_JSON: &str = include_str!("../../../shared/ai-spec/compact-cases.json");

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RunDescriptionCase {
        name: String,
        #[serde(default)]
        allowed: Option<Vec<String>>,
        expected: String,
    }

    #[derive(serde::Deserialize)]
    struct ExpandCase {
        name: String,
        call: String,
        #[serde(default)]
        args: Value,
        #[serde(default)]
        allowed: Option<Vec<String>>,
        expected: Value,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CasesFile {
        run_description_cases: Vec<RunDescriptionCase>,
        cases: Vec<ExpandCase>,
    }

    fn specs_for(allowed: &Option<Vec<String>>) -> Vec<ToolSpec> {
        tool_specs()
            .iter()
            .filter(|t| match allowed {
                Some(names) => names.iter().any(|n| n == &t.name),
                None => true,
            })
            .cloned()
            .collect()
    }

    fn names_for(allowed: &Option<Vec<String>>) -> Vec<String> {
        match allowed {
            Some(names) => names.clone(),
            None => tool_specs().iter().map(|t| t.name.clone()).collect(),
        }
    }

    fn has_strict_additional_properties(value: &Value) -> bool {
        match value {
            Value::Object(map) => {
                if map.get("additionalProperties") == Some(&Value::Bool(false)) {
                    return true;
                }
                map.values().any(has_strict_additional_properties)
            }
            Value::Array(items) => items.iter().any(has_strict_additional_properties),
            _ => false,
        }
    }

    #[test]
    fn compact_defs_are_six_lenient_tools() {
        let defs = compact_tool_defs(tool_specs());
        let names: Vec<&str> = defs.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "agenda",
                "zoek",
                "cijfers",
                "plan_toevoegen",
                "plan_wijzig",
                "run"
            ]
        );
        for def in &defs {
            assert!(def.parameters.is_object(), "{}", def.name);
            assert!(
                !has_strict_additional_properties(&def.parameters),
                "{}",
                def.name
            );
            assert!(!def.description.is_empty(), "{}", def.name);
        }
    }

    #[test]
    fn shared_compact_cases_match() {
        let cases: CasesFile =
            serde_json::from_str(CASES_JSON).expect("compact-cases.json must parse");
        assert!(!cases.run_description_cases.is_empty());
        assert!(!cases.cases.is_empty());

        for case in &cases.run_description_cases {
            let defs = specs_for(&case.allowed);
            let out = compact_tool_defs(&defs);
            let run = out
                .iter()
                .find(|d| d.name == "run")
                .expect("run definition");
            assert_eq!(run.description, case.expected, "{}", case.name);
        }

        for case in &cases.cases {
            let names = names_for(&case.allowed);
            let got = expand_call(&case.call, &case.args, &names).to_json();
            assert_eq!(got, case.expected, "{}", case.name);
        }
    }

    #[test]
    fn compact_static_prompt_and_tools_fit_3000_tokens() {
        let prompt = crate::ai::spec::render_static_prompt("compact");
        let defs = compact_tool_defs(tool_specs());
        let tools = serde_json::to_string(
            &defs
                .iter()
                .map(|d| {
                    serde_json::json!({
                        "name": d.name,
                        "description": d.description,
                        "parameters": d.parameters,
                    })
                })
                .collect::<Vec<_>>(),
        )
        .expect("compact tools must serialize");
        let prompt_tokens = crate::ai::providers::estimate_tokens_chars(&prompt);
        let tool_tokens = crate::ai::providers::estimate_tokens_chars(&tools);
        let total = prompt_tokens + tool_tokens;
        assert!(
            total <= 3000,
            "compact static {prompt_tokens} + tools {tool_tokens} = {total} tokens exceeds 3,000"
        );
    }

    #[test]
    fn cijfers_placeholders_are_shared_constants() {
        assert_eq!(SCHOOLYEAR_PLACEHOLDER, "{{schoolyear_id}}");
        assert_eq!(TODAY_PLACEHOLDER, "{{today}}");
    }
}
