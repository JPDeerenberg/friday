use rand::RngExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Definition of a tool that the AI can call.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolDef {
    pub name: String,
    pub pack: String,
    pub description: String,
    pub parameters: Value, // JSON Schema for parameters
}

impl ToolDef {
    /// OpenAI-compatible tool definition format.
    pub fn to_openai_tool(&self) -> Value {
        serde_json::json!({
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            }
        })
    }

    /// Anthropic-compatible tool definition format.
    pub fn to_anthropic_tool(&self) -> Value {
        serde_json::json!({
            "name": self.name,
            "description": self.description,
            "input_schema": self.parameters,
        })
    }
}

/// Phase 2 data budget: max agenda span per `get_calendar_events` call
/// (clamped, never an error).
pub const CALENDAR_MAX_SPAN_DAYS: i64 = 62;
/// Default page size for range tools.
pub const CALENDAR_DEFAULT_LIMIT: usize = 60;
/// Hard cap per page.
pub const CALENDAR_MAX_LIMIT: usize = 200;

/// Resolved fetch range for `get_calendar_events`. Mirrors TS `CalendarRange`.
pub struct CalendarRange {
    pub start: String,
    pub end: String,
    pub effective_end: String,
    pub clamped: bool,
    pub window_start: String,
    pub window_end: String,
}

/// Resolve a (possibly partial) model-supplied range to the effective fetch
/// range. Omitted sides fall back to the 3-week default window; spans over 62
/// days are clamped, never rejected. Mirrors TS `resolveCalendarRange`.
pub fn resolve_calendar_range(
    start_arg: &str,
    end_arg: &str,
    today: &str,
) -> Result<CalendarRange, String> {
    let win = crate::ai::time::context_window(today);
    let start = if start_arg.is_empty() {
        win.start.clone()
    } else {
        start_arg.to_string()
    };
    let end = if end_arg.is_empty() {
        win.end.clone()
    } else {
        end_arg.to_string()
    };
    if !crate::ai::time::is_valid_date_str(&start) || !crate::ai::time::is_valid_date_str(&end) {
        return Err(format!(
            "Ongeldige datum (verwacht yyyy-MM-dd): '{}' t/m '{}'. Gebruik de NOW-datum uit de systeemprompt.",
            start_arg, end_arg
        ));
    }
    let span = crate::ai::time::diff_days_opt(&start, &end).unwrap_or(0);
    if span < 0 {
        return Err(format!(
            "Einddatum {} ligt voor startdatum {}. Wissel ze om.",
            end, start
        ));
    }
    let (effective_end, clamped) = if span > CALENDAR_MAX_SPAN_DAYS {
        (
            crate::ai::time::add_days(&start, CALENDAR_MAX_SPAN_DAYS),
            true,
        )
    } else {
        (end.clone(), false)
    };
    Ok(CalendarRange {
        start,
        end,
        effective_end,
        clamped,
        window_start: win.start,
        window_end: win.end,
    })
}

/// Paginate a slice without consuming it. Returns (page, truncated, next_offset).
pub fn paginate_slice(
    items: &[Value],
    offset: usize,
    limit: usize,
) -> (Vec<Value>, bool, Option<usize>) {
    let limit = limit.clamp(1, CALENDAR_MAX_LIMIT);
    let page: Vec<Value> = items.iter().skip(offset).take(limit).cloned().collect();
    let truncated = offset + limit < items.len();
    let next_offset = if truncated {
        Some(offset + limit)
    } else {
        None
    };
    (page, truncated, next_offset)
}

pub fn int_arg(args: &Value, key: &str, fallback: i64) -> i64 {
    args.get(key)
        .and_then(|v| v.as_f64())
        .map(|f| f.trunc() as i64)
        .unwrap_or(fallback)
}

/// Cut to 120 chars on a char boundary (never splits UTF-8).
fn cut_120(s: &str) -> String {
    if s.chars().count() <= 120 {
        return s.to_string();
    }
    let mut out: String = s.chars().take(120).collect();
    out.push('…');
    out
}

/// Cut to 200 chars on a char boundary (never splits UTF-8).
fn cut_200(s: &str) -> String {
    if s.chars().count() <= 200 {
        return s.to_string();
    }
    let mut out: String = s.chars().take(200).collect();
    out.push('…');
    out
}

fn insert_if_present(map: &mut serde_json::Map<String, Value>, key: &str, v: Value) {
    if v.is_null() {
        return;
    }
    if let Some(s) = v.as_str() {
        if s.is_empty() {
            return;
        }
    }
    map.insert(key.to_string(), v);
}

/// Normalize a Magister Start/Einde string to Amsterdam ISO with offset.
/// Unparseable values pass through unchanged (never lose info).
pub fn normalize_magister_event_time(raw: &str) -> String {
    if raw.trim().is_empty() {
        return String::new();
    }
    crate::ai::time::magister_time_to_amsterdam_iso(raw).unwrap_or_else(|| raw.to_string())
}

/// Shared narrow limits advertised by `get_server_info`.
pub fn server_limits() -> Value {
    serde_json::json!({
        "max_body_bytes": 1024 * 1024,
        "calendar_max_span_days": CALENDAR_MAX_SPAN_DAYS,
        "default_limit": CALENDAR_DEFAULT_LIMIT,
        "max_limit": CALENDAR_MAX_LIMIT,
        "auth_fail_limit_per_min": 10,
        "auth_block_secs": 60,
        "max_concurrent_connections": 16,
        "header_timeout_secs": 5,
    })
}

/// Build the `person` object for `get_server_info` from a Magister profile
/// (best-effort: nulls when unavailable).
pub fn person_from_profile(person_id: i64, profile: Option<&Value>) -> Value {
    let name = profile.and_then(|p| {
        let first = p
            .get("Roepnaam")
            .or_else(|| p.get("Voorletter"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let last = p
            .get("Achternaam")
            .or_else(|| p.get("OfficieleAchternaam"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let full = format!("{} {}", first, last).trim().to_string();
        if full.is_empty() {
            None
        } else {
            Some(Value::String(full))
        }
    });
    let class = profile.and_then(|p| match p.get("Groep") {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(Value::String(s.clone())),
        Some(Value::Object(map)) => map.get("Naam").or_else(|| map.get("Omschrijving")).cloned(),
        _ => None,
    });
    serde_json::json!({
        "id": person_id,
        "name": name.unwrap_or(Value::Null),
        "class": class.unwrap_or(Value::Null),
    })
}

/// Pick the current school year from an `aanmeldingen` response: active by
/// `IsActief` or today within Van..Tot, else fall back to the first item.
pub fn pick_current_schoolyear(data: &Value, today: &str) -> Value {
    let items = data
        .get("Items")
        .or_else(|| data.get("items"))
        .and_then(|v| v.as_array())
        .or_else(|| data.as_array());
    let Some(items) = items else {
        return Value::Null;
    };
    let fields = |item: &Value| {
        let id = item
            .get("Id")
            .or_else(|| item.get("id"))
            .cloned()
            .unwrap_or(Value::Null);
        let naam = item
            .get("Naam")
            .or_else(|| item.get("naam"))
            .or_else(|| {
                item.get("Studie")
                    .and_then(|s| s.get("Code").or_else(|| s.get("Omschrijving")))
            })
            .or_else(|| {
                item.get("studie")
                    .and_then(|s| s.get("code").or_else(|| s.get("omschrijving")))
            })
            .cloned()
            .unwrap_or(Value::Null);
        let van = item
            .get("Van")
            .or_else(|| item.get("van"))
            .or_else(|| item.get("Begin"))
            .or_else(|| item.get("begin"))
            .cloned()
            .unwrap_or(Value::Null);
        let tot = item
            .get("Tot")
            .or_else(|| item.get("tot"))
            .or_else(|| item.get("Einde"))
            .or_else(|| item.get("einde"))
            .cloned()
            .unwrap_or(Value::Null);
        let flor = item
            .get("IsActief")
            .or_else(|| item.get("is_actief"))
            .and_then(|v| v.as_bool());
        (id, naam, van, tot, flor)
    };
    let pick = items
        .iter()
        .find(|item| {
            let (_, _, van, tot, actief) = fields(item);
            if let Some(true) = actief {
                return true;
            }
            let van_s = van.as_str().unwrap_or("");
            let tot_s = tot.as_str().unwrap_or("");
            !van_s.is_empty()
                && !tot_s.is_empty()
                && van_s.get(0..10).unwrap_or(van_s) <= today
                && today <= tot_s.get(0..10).unwrap_or(tot_s)
        })
        .or_else(|| items.first());
    match pick {
        Some(item) => {
            let (id, naam, van, tot, _) = fields(item);
            serde_json::json!({ "id": id, "naam": naam, "van": van, "tot": tot })
        }
        None => Value::Null,
    }
}

/// Normalize raw Magister `Start`/`Einde` JSON fields in place to Amsterdam
/// ISO with offset (used for raw event echoes like `get_today_summary`).
pub fn normalize_event_times_in_place(item: &mut Value) {
    let Some(obj) = item.as_object_mut() else {
        return;
    };
    for key in ["Start", "Einde"] {
        let Some(raw) = obj.get(key).and_then(|v| v.as_str()).map(str::to_string) else {
            continue;
        };
        let normalized = normalize_magister_event_time(&raw);
        if !normalized.is_empty() {
            obj.insert(key.to_string(), Value::String(normalized));
        }
    }
}

/// Slim one raw afspraak to the compact model shape. Nulls/empties are
/// dropped; teacher names stay redacted; the long homework text (`Inhoud`)
/// lives behind `get_calendar_event_detail`. Mirrors TS `slimCalendarEvent`.
pub fn slim_calendar_item(item: &Value) -> Value {
    let mut out = serde_json::Map::new();
    insert_if_present(
        &mut out,
        "id",
        item.get("Id").cloned().unwrap_or(Value::Null),
    );
    let start_raw = item.get("Start").and_then(|v| v.as_str()).unwrap_or("");
    let einde_raw = item.get("Einde").and_then(|v| v.as_str()).unwrap_or("");
    let start = normalize_magister_event_time(start_raw);
    let einde = normalize_magister_event_time(einde_raw);
    if let Some(date) = start.get(0..10) {
        if crate::ai::time::is_valid_date_str(date) {
            out.insert("date".to_string(), Value::String(date.to_string()));
        }
    }
    insert_if_present(&mut out, "start", Value::String(start));
    insert_if_present(&mut out, "end", Value::String(einde));
    let vak = item
        .get("Vakken")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.get("Naam"))
        .cloned()
        .unwrap_or(Value::Null);
    insert_if_present(&mut out, "vak", vak);
    if let Some(first) = item
        .get("Docenten")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
    {
        let naam = redact_docent(first)
            .get("naam")
            .cloned()
            .unwrap_or(Value::Null);
        insert_if_present(&mut out, "docent", naam);
    }
    let lokaal = item
        .get("Lokalen")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.get("Naam"))
        .cloned()
        .unwrap_or(Value::Null);
    insert_if_present(&mut out, "lokaal", lokaal);
    let omschrijving = item
        .get("Omschrijving")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !omschrijving.trim().is_empty() {
        out.insert(
            "omschrijving".to_string(),
            Value::String(cut_120(omschrijving)),
        );
    }
    let inhoud = item.get("Inhoud").and_then(|v| v.as_str()).unwrap_or("");
    out.insert(
        "huiswerk".to_string(),
        Value::Bool(!inhoud.trim().is_empty()),
    );
    insert_if_present(
        &mut out,
        "type",
        item.get("Type").cloned().unwrap_or(Value::Null),
    );
    insert_if_present(
        &mut out,
        "afgerond",
        item.get("Afgerond").cloned().unwrap_or(Value::Null),
    );
    // Test/toetsweek detection: InfoType 2-5 (Proefwerk, Tentamen, SO,
    // Mondeling) plus test signals in Opmerking/Aantekening (shared spec).
    let detection = crate::ai::test_detection::detect_test(
        item.get("Type").and_then(|v| v.as_i64()).unwrap_or(0),
        item.get("InfoType").and_then(|v| v.as_i64()).unwrap_or(0),
        item.get("Opmerking").and_then(|v| v.as_str()),
        item.get("Aantekening").and_then(|v| v.as_str()),
    );
    out.insert("is_test".to_string(), Value::Bool(detection.is_test));
    insert_if_present(
        &mut out,
        "aantekening",
        item.get("Aantekening").cloned().unwrap_or(Value::Null),
    );
    if let Some(opmerking) = item.get("Opmerking").and_then(|v| v.as_str()) {
        if !opmerking.trim().is_empty() {
            out.insert(
                "opmerking".to_string(),
                Value::String(cut_200(opmerking.trim())),
            );
        }
    }
    if let Some(hint) = detection.hint {
        if !hint.is_empty() {
            out.insert("test_hint".to_string(), Value::String(cut_200(&hint)));
        }
    }
    Value::Object(out)
}

/// AI-Geheugen write tools (never offered when editing is disabled).
pub const NOTES_WRITE_TOOLS: &[&str] = &["append_note", "edit_note", "replace_notes"];
/// All AI-Geheugen tools (gated by the use-in-chats setting).
pub const NOTES_TOOLS: &[&str] = &["read_notes", "append_note", "edit_note", "replace_notes"];

/// All available tools the AI can use.
pub fn get_all_tool_defs() -> Vec<ToolDef> {
    // Single source of truth: shared/ai-spec/tools.json (see crate::ai::spec).
    // The desktop side cannot drift by construction; the web twin is pinned
    // by src/lib/ai-parity.test.ts.
    crate::ai::spec::tool_specs()
        .iter()
        .map(|t| ToolDef {
            name: t.name.clone(),
            pack: t.pack.clone(),
            description: t.description.clone(),
            parameters: t.parameters.clone(),
        })
        .collect()
}

/// Result of executing a tool.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolResult {
    pub tool: String,
    pub success: bool,
    pub data: Value,
    pub error: Option<String>,
}

/// A side-effecting action the AI wants to perform, staged until the user
/// explicitly confirms it via `confirm_pending_action`. Write tools never
/// execute directly — they store a `PendingAction` and return a
/// "pending_user_confirmation" payload through the normal tool-result channel.
#[derive(Debug, Clone)]
pub struct PendingAction {
    /// Tool name that staged the action ("send_message", "mark_messages_read", ...).
    pub action_type: String,
    /// Original tool arguments, replayed verbatim when the action is confirmed.
    pub args: Value,
    /// Unix timestamp (seconds) of when the action was staged, for expiry.
    pub created_at: u64,
}

/// In-memory store of pending actions awaiting user confirmation.
pub type PendingActionStore = Mutex<HashMap<String, PendingAction>>;

/// How long a pending action stays confirmable before it expires. A stale
/// "confirm" button from an old conversation can never fire after this window.
pub const PENDING_ACTION_TTL_SECS: u64 = 15 * 60;

/// Generate a unique id for a pending action.
pub fn generate_action_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let random: u64 = rand::rng().random();
    format!("act-{:016x}-{:016x}", nanos, random)
}

/// Hard cap per staged plan batch (one plan write). Mirrors TS.
pub const MAX_PLAN_BATCH_ITEMS: usize = 25;

/// Validate + normalize `plan_toevoegen` items for the >3 batch path.
/// Mirrors TS `normalizePlanBatchItems` (same Dutch messages/order).
pub fn normalize_plan_batch_items(args: &Value) -> Result<Vec<Value>, Value> {
    let Some(items) = args.get("items").and_then(Value::as_array) else {
        return Err(serde_json::json!({
            "error": "plan_toevoegen: items moet een lijst zijn."
        }));
    };
    if items.len() > MAX_PLAN_BATCH_ITEMS {
        return Err(serde_json::json!({
            "error": format!(
                "plan_toevoegen: maximaal {} items per keer (kreeg {}).",
                MAX_PLAN_BATCH_ITEMS,
                items.len()
            )
        }));
    }
    let mut normalized: Vec<Value> = Vec::new();
    let mut invalid: Vec<Value> = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let Some(rec) = item.as_object() else {
            invalid.push(serde_json::json!({ "index": i + 1, "error": "moet een object zijn." }));
            continue;
        };
        let title = rec
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if title.is_empty() {
            invalid.push(serde_json::json!({ "index": i + 1, "error": "Titel is verplicht." }));
            continue;
        }
        let start_raw = rec.get("start").and_then(Value::as_str).unwrap_or("");
        let end_raw = rec.get("end").and_then(Value::as_str).unwrap_or("");
        let (start, end) = match (
            crate::ai::time::to_amsterdam_wall(start_raw),
            crate::ai::time::to_amsterdam_wall(end_raw),
        ) {
            (Ok(s), Ok(e)) => (s, e),
            _ => {
                invalid.push(serde_json::json!({
                    "index": i + 1,
                    "error": "Ongeldige start/eind datum."
                }));
                continue;
            }
        };
        if end <= start {
            invalid.push(serde_json::json!({
                "index": i + 1,
                "error": "Eind moet na start liggen."
            }));
            continue;
        }
        let raw_type = rec
            .get("item_type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let item_type = if raw_type.is_empty() {
            "study_block"
        } else {
            match raw_type {
                "assignment_work" | "study_block" | "homework_review" | "custom" | "break"
                | "free_time" | "sleep" => raw_type,
                _ => "custom",
            }
        };
        normalized.push(serde_json::json!({
            "title": title,
            "start": start,
            "end": end,
            "item_type": item_type,
        }));
    }
    if !invalid.is_empty() {
        let details: Vec<String> = invalid
            .iter()
            .map(|entry| {
                format!(
                    "item {}: {}",
                    entry.get("index").and_then(Value::as_u64).unwrap_or(0),
                    entry.get("error").and_then(Value::as_str).unwrap_or("")
                )
            })
            .collect();
        return Err(serde_json::json!({
            "error": format!("plan_toevoegen: ongeldige items: {}.", details.join("; ")),
            "invalid_items": invalid,
        }));
    }
    Ok(normalized)
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Privacy: redact a single Docent JSON object to only expose code or last-name.
/// Replaces the full display name with the existing `Docentcode` (short internal
/// code Magister already exposes). Falls back to last-name-only if no code is
/// present. The regular (non-AI) UI is unaffected — this only changes what goes
/// to the model.
fn redact_docent(v: &Value) -> Value {
    let code = v
        .get("Docentcode")
        .and_then(|c| c.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let naam = v.get("Naam").and_then(|c| c.as_str()).unwrap_or("").trim();
    let redacted_naam = if let Some(ref c) = code {
        c.clone()
    } else if !naam.is_empty() {
        // fallback: last whitespace token, stripped of parentheses/commas
        let last = naam.split_whitespace().last().unwrap_or(naam);
        let before_comma = last.split(',').next().unwrap_or(last);
        before_comma
            .trim_matches(|c| c == '(' || c == ')' || c == ',')
            .to_string()
    } else {
        String::new()
    };
    let id = v.get("Id").cloned().unwrap_or(Value::Null);
    match code {
        Some(c) => serde_json::json!({ "id": id, "code": c, "naam": redacted_naam }),
        None => serde_json::json!({ "id": id, "naam": redacted_naam }),
    }
}

fn redact_docenten_array(arr: Option<&Vec<Value>>) -> Value {
    match arr {
        Some(vec) => Value::Array(vec.iter().map(redact_docent).collect()),
        None => Value::Array(vec![]),
    }
}

/// Privacy: redact a plain teacher-name string (e.g. Grade `Docent` field)
/// to code (if parenthesised) or last-name-only.
fn redact_teacher_name_str(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Try extract code in parentheses like "Jansen (JNS)" -> use code
    if let Some(start) = trimmed.rfind('(') {
        if let Some(end) = trimmed.rfind(')') {
            if end > start + 1 {
                let code = trimmed[start + 1..end].trim();
                if !code.is_empty()
                    && code.len() <= 10
                    && code
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                {
                    return code.to_string();
                }
            }
        }
    }
    // Fallback last token
    trimmed
        .split_whitespace()
        .last()
        .unwrap_or(trimmed)
        .trim_matches(|c| c == '(' || c == ')' || c == ',')
        .to_string()
}

/// Compute (totalPoints, totalWeight, gradeCount) from a vak node of the
/// `cijferoverzichtvooraanmelding` response, using the same filter rules as
/// `getSubjects()` in `src/routes/grades/Grades.svelte`: only grades with a
/// CijferStr, that count (`TeltMee`), with a parseable value.
fn subject_totals_from_overview(vak: &Value) -> (f64, f64, usize) {
    let mut tp = 0.0;
    let mut tw = 0.0;
    let mut count = 0usize;
    if let Some(cijfers) = vak.get("Cijfers").and_then(|c| c.as_array()) {
        for c in cijfers {
            let str = c.get("CijferStr").and_then(|v| v.as_str()).unwrap_or("");
            if str.is_empty() {
                continue;
            }
            let telt_mee = c.get("TeltMee").and_then(|v| v.as_bool()).unwrap_or(true);
            if !telt_mee {
                continue;
            }
            let Some(val) = crate::ai::grade_calc::parse_dutch_grade(str) else {
                continue;
            };
            let w = c.get("Weging").and_then(|v| v.as_f64()).unwrap_or(1.0);
            tp += val * w;
            tw += w;
            count += 1;
        }
    }
    (tp, tw, count)
}

/// Resolve a subject's current grade totals for `calculate_grade_scenario`:
/// either from an explicit `grades` array in `args`, or by fetching the grade
/// overview for a schoolyear and matching the subject name/abbreviation.
/// Returns (total_points, total_weight, grade_count, subject_name,
/// all_subjects_averages).
async fn resolve_scenario_grades(
    client: &mut crate::client::MagisterClient,
    args: &Value,
    person_id: i64,
    peildatum: &str,
) -> Result<(f64, f64, usize, String, Vec<(String, f64)>), String> {
    use crate::ai::grade_calc::{weighted_sum, GradePoint};

    let mut subject_name = args
        .get("subject")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if let Some(grades_arr) = args.get("grades").and_then(|v| v.as_array()) {
        let points: Vec<GradePoint> = grades_arr
            .iter()
            .filter_map(|g| {
                // Accept both {value, weight} and the shape get_full_grade_overview
                // returns ({cijfer, weging}) so the model can pass data through as-is.
                let value = g
                    .get("value")
                    .and_then(|v| v.as_f64())
                    .or_else(|| g.get("cijfer").and_then(|v| v.as_f64()))
                    .or_else(|| {
                        g.get("cijfer")
                            .and_then(|v| v.as_str())
                            .and_then(crate::ai::grade_calc::parse_dutch_grade)
                    })?;
                let weight = g
                    .get("weight")
                    .and_then(|v| v.as_f64())
                    .or_else(|| g.get("weging").and_then(|v| v.as_f64()))
                    .unwrap_or(1.0);
                Some(GradePoint { value, weight })
            })
            .collect();
        let (tp, tw) = weighted_sum(&points);
        return Ok((tp, tw, points.len(), subject_name, Vec::new()));
    }

    let schoolyear_id = args
        .get("schoolyear_id")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let subject_query = subject_name.trim().to_lowercase();
    if schoolyear_id == 0 || subject_query.is_empty() {
        return Err(
            "Geef `grades` (lijst van {value, weight}) óf `schoolyear_id` + `subject` op."
                .to_string(),
        );
    }

    let path = format!(
        "personen/{}/aanmeldingen/{}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum={}",
        person_id, schoolyear_id, peildatum
    );

    let data = client.get(&path).await.map_err(|e| e.to_string())?;

    let vakken = data
        .get("CijferVakken")
        .or_else(|| {
            data.get("CijferOverzicht")
                .and_then(|co| co.get("CijferVakken"))
        })
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let found = vakken.iter().find(|vak| {
        let name = vak
            .get("Vak")
            .and_then(|v| v.get("Omschrijving"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        let abbr = vak
            .get("Vak")
            .and_then(|v| v.get("Afkorting"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        name == subject_query
            || abbr == subject_query
            || (!name.is_empty() && name.contains(&subject_query))
            || (!subject_query.is_empty() && subject_query.contains(&name))
    });

    // Collect all subject averages for the overall-average effect.
    let mut all_subjects: Vec<(String, f64)> = Vec::new();
    for vak in &vakken {
        let name = vak
            .get("Vak")
            .and_then(|v| v.get("Omschrijving"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let (tp, tw, _) = subject_totals_from_overview(vak);
        if tw > 0.0 {
            all_subjects.push((name, tp / tw));
        }
    }

    let vak = found.ok_or_else(|| {
        let known: Vec<&str> = vakken
            .iter()
            .filter_map(|v| {
                v.get("Vak")
                    .and_then(|v| v.get("Omschrijving"))
                    .and_then(|v| v.as_str())
            })
            .collect();
        format!(
            "Vak '{}' niet gevonden in het cijferoverzicht. Bekende vakken: {}",
            subject_query,
            known.join(", ")
        )
    })?;

    subject_name = vak
        .get("Vak")
        .and_then(|v| v.get("Omschrijving"))
        .and_then(|v| v.as_str())
        .unwrap_or(&subject_name)
        .to_string();
    let (tp, tw, count) = subject_totals_from_overview(vak);

    Ok((tp, tw, count, subject_name, all_subjects))
}

/// Endpoint of the current session (for same-host download validation).
fn api_endpoint_of(client: &crate::client::MagisterClient) -> Result<String, String> {
    client
        .token_set
        .as_ref()
        .map(|t| t.api_endpoint.clone())
        .ok_or_else(|| "Niet ingelogd.".to_string())
}

/// Resolve an indirection link and download with same-host-final enforcement
/// and the 15MB cap. Returns (bytes, content_type, name).
async fn download_attachment(
    client: &mut crate::client::MagisterClient,
    endpoint: &str,
    url: &str,
    filename: &str,
) -> Result<(Vec<u8>, String, String), String> {
    use crate::ai::attachment_reader as ar;
    // Magister's download/Self links are indirection links — resolve to the
    // real content URL first, without following redirects.
    let path = url.trim_start_matches("/api/");
    let resolved = client
        .get_redirect_location(path)
        .await
        .map_err(|e| format!("Kon download-link niet resolven: {}", e))?;
    let fetch_url = if resolved.trim().is_empty() {
        url.to_string()
    } else {
        // The resolved target must stay on our host (SSRF guard).
        ar::validate_attachment_url(&resolved, endpoint)?;
        resolved
    };
    let (bytes, content_type, final_url) = client
        .get_bytes_with_content_type(&fetch_url)
        .await
        .map_err(|e| e.to_string())?;
    ar::validate_final_url(&final_url, endpoint)?;
    if bytes.len() > ar::MAX_DOWNLOAD_BYTES {
        return Err(format!(
            "Bestand te groot ({:.1} MB, max 15 MB).",
            bytes.len() as f64 / 1_048_576.0
        ));
    }
    Ok((bytes, content_type, filename.to_string()))
}

/// Subject name from a raw Vak value (string or {Omschrijving,...}).
fn subject_name(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(obj) if obj.is_object() => obj
            .get("Omschrijving")
            .or_else(|| obj.get("Afkorting"))
            .or_else(|| obj.get("Naam"))
            .and_then(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        _ => None,
    }
}

/// Default-folder message list link (same resolution as `get_messages`).
async fn inbox_message_link(
    client: &mut crate::client::MagisterClient,
    _person_id: i64,
) -> Result<String, String> {
    let folders_data = client
        .get("berichten/mappen/alle")
        .await
        .map_err(|e| e.to_string())?;
    let folders = folders_data
        .get("Items")
        .or_else(|| folders_data.get("items"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let f = folders
        .first()
        .ok_or_else(|| "Geen mappen gevonden.".to_string())?;
    let link = f
        .get("Links")
        .and_then(|l| l.as_array())
        .and_then(|arr| arr.first())
        .and_then(|l| l.get("Href").or_else(|| l.get("href")))
        .and_then(|h| h.as_str())
        .or_else(|| {
            f.get("links")
                .and_then(|l| l.get("berichten"))
                .and_then(|b| b.get("href"))
                .and_then(|h| h.as_str())
        })
        .or_else(|| {
            f.get("Links")
                .and_then(|l| l.get("berichten"))
                .and_then(|b| b.get("href"))
                .and_then(|h| h.as_str())
        })
        .unwrap_or("");
    let link = if link.is_empty() {
        let fid = f
            .get("Id")
            .or_else(|| f.get("id"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if fid != 0 {
            format!("berichten/mappen/{}/berichten", fid)
        } else {
            return Err("Geen berichtenlink gevonden.".to_string());
        }
    } else {
        link.trim_start_matches("/api/").to_string()
    };
    Ok(link)
}

/// One attachment enumerated by `list_files`.
fn harvest_bijlage(
    out: &mut Vec<Value>,
    source: &str,
    parent_id: String,
    bijlage: &Value,
    index: usize,
    subject: Option<String>,
    title: Option<String>,
    due: Option<String>,
    date: Option<String>,
) {
    use crate::ai::attachment_reader as ar;
    let name = bijlage
        .get("Naam")
        .or_else(|| bijlage.get("naam"))
        .and_then(|v| v.as_str())
        .unwrap_or("bijlage")
        .to_string();
    let url = bijlage
        .get("Url")
        .or_else(|| bijlage.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if url.is_empty() {
        return;
    }
    let attachment_id = bijlage
        .get("Id")
        .or_else(|| bijlage.get("id"))
        .and_then(|v| v.as_i64())
        .map(|i| i.to_string())
        .unwrap_or_else(|| format!("idx{}", index));
    let file_id = format!("{}:{}:{}", &source[..1], parent_id, attachment_id);
    let extension = std::path::Path::new(&name.to_lowercase())
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_string();
    let size_bytes = bijlage
        .get("Grootte")
        .or_else(|| bijlage.get("grootte"))
        .or_else(|| bijlage.get("GrootteBytes"))
        .and_then(|v| v.as_u64().or_else(|| v.as_i64().map(|i| i.max(0) as u64)));
    ar::registry_put(
        file_id.clone(),
        ar::FileRef {
            url: url.clone(),
            name: name.clone(),
            source: source.to_string(),
        },
    );
    out.push(serde_json::json!({
        "file_id": file_id,
        "name": name,
        "extension": extension,
        "size_bytes": size_bytes,
        "source": source,
        "context": {
            "subject": subject,
            "title": title,
            "due": due,
            "date": date,
        },
        "readable": ar::is_readable_extension(&name, true),
    }));
}

// ─── Calendar personal-event writes (M-3) ───────────────────────────────────

/// Max ids in one `delete_calendar_events` call.
pub const CALENDAR_BULK_DELETE_MAX: usize = 50;
/// Max in-memory undo entries kept per person.
pub const CALENDAR_UNDO_LIMIT: usize = 10;

fn calendar_arg_i64(v: Option<&Value>) -> Option<i64> {
    match v {
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| n.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)),
        Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn calendar_arg_id(args: &Value) -> Option<i64> {
    calendar_arg_i64(args.get("id"))
}

/// Parse and validate `delete_calendar_events.ids` (dedupe, cap).
pub fn parse_calendar_ids(args: &Value) -> Result<Vec<i64>, String> {
    let arr = args
        .get("ids")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "ids is verplicht (lijst van agenda-item ID's).".to_string())?;
    if arr.is_empty() {
        return Err("Geen geldige agenda-item ID's opgegeven.".to_string());
    }
    let mut out: Vec<i64> = Vec::new();
    for v in arr {
        let Some(id) = calendar_arg_i64(Some(v)) else {
            return Err("Ongeldige ID in ids (verwacht gehele getallen).".to_string());
        };
        if id <= 0 {
            return Err(format!("Ongeldig agenda-item ID: {}.", id));
        }
        if !out.contains(&id) {
            out.push(id);
        }
    }
    if out.len() > CALENDAR_BULK_DELETE_MAX {
        return Err(format!(
            "Te veel agenda-items in één keer (max {}).",
            CALENDAR_BULK_DELETE_MAX
        ));
    }
    Ok(out)
}

fn confirm_flag(args: &Value) -> bool {
    match args.get("confirm") {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

/// Hidden cross-device sync appointments must never be touched by AI tools.
fn is_hidden_sync_event(raw: &Value) -> bool {
    let oms = raw
        .get("Omschrijving")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if oms.eq_ignore_ascii_case("Friday Sync") {
        return true;
    }
    let inhoud = raw
        .get("Inhoud")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    // Sync payloads are encoded with FSY2E| (document/index chunks) or
    // FSYIDX1| (legacy index) markers.
    inhoud.starts_with("FSY2") || inhoud.starts_with("FSYIDX1|")
}

/// Guard: only the user's own personal appointments (Type 1), never lessons,
/// school-wide appointments or the hidden Friday Sync document.
fn guard_personal_event_for_write(raw: &Value, action: &str) -> Result<(), String> {
    if is_hidden_sync_event(raw) {
        return Err(
            "De verborgen synchronisatie-afspraak (Friday Sync) kan niet via de AI worden gewijzigd of verwijderd."
                .to_string(),
        );
    }
    let event_type = raw.get("Type").and_then(|v| v.as_i64()).unwrap_or(0);
    if event_type != 1 {
        let kind = match event_type {
            13 => "een les",
            2 | 3 => "een schoolafspraak",
            _ => "geen persoonlijke afspraak",
        };
        return Err(format!(
            "Alleen eigen persoonlijke agenda-afspraken (Type 1) kunnen worden {}; dit is {} (Type {}). Lessen en schoolafspraken zijn niet bewerkbaar via de AI.",
            action, kind, event_type
        ));
    }
    Ok(())
}

#[derive(Debug, Clone)]
struct CalendarSnapshot {
    id: Option<i64>,
    raw_start: String,
    raw_einde: String,
    start: String,
    einde: String,
    duurt_hele_dag: bool,
    omschrijving: String,
    lokatie: Option<String>,
    inhoud: Option<String>,
}

impl CalendarSnapshot {
    fn from_raw(raw: &Value) -> Self {
        let text = |key: &str| {
            raw.get(key)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let opt = |key: &str| {
            raw.get(key)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let raw_start = raw
            .get("Start")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let raw_einde = raw
            .get("Einde")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Self {
            id: raw.get("Id").and_then(|v| v.as_i64()),
            start: normalize_magister_event_time(&raw_start),
            einde: normalize_magister_event_time(&raw_einde),
            raw_start,
            raw_einde,
            duurt_hele_dag: raw
                .get("DuurtHeleDag")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            omschrijving: text("Omschrijving"),
            lokatie: opt("Lokatie"),
            inhoud: opt("Inhoud"),
        }
    }

    fn to_json(&self) -> Value {
        let mut out = serde_json::json!({
            "id": self.id,
            "start": self.start,
            "einde": self.einde,
            "duurt_hele_dag": self.duurt_hele_dag,
            "omschrijving": self.omschrijving,
        });
        if let Some(obj) = out.as_object_mut() {
            if let Some(ref l) = self.lokatie {
                obj.insert("lokatie".to_string(), Value::String(l.clone()));
            }
            if let Some(ref i) = self.inhoud {
                obj.insert("inhoud".to_string(), Value::String(i.clone()));
            }
        }
        out
    }

    fn to_create_body(&self) -> Value {
        let start = if self.raw_start.trim().is_empty() {
            self.start.clone()
        } else {
            self.raw_start.clone()
        };
        let einde = if self.raw_einde.trim().is_empty() {
            self.einde.clone()
        } else {
            self.raw_einde.clone()
        };
        let info_type = if self.inhoud.is_some() { 6 } else { 0 };
        let mut body = serde_json::json!({
            "Start": start,
            "Einde": einde,
            "DuurtHeleDag": self.duurt_hele_dag,
            "Omschrijving": self.omschrijving,
            "Type": 1,
            "Status": 2,
            "InfoType": info_type,
        });
        if let Some(obj) = body.as_object_mut() {
            if let Some(ref l) = self.lokatie {
                obj.insert("Lokatie".to_string(), Value::String(l.clone()));
            }
            if let Some(ref i) = self.inhoud {
                obj.insert("Inhoud".to_string(), Value::String(i.clone()));
            }
        }
        body
    }
}

/// Normalize update arguments at stage time (time conversions, validation,
/// at least one field). Keeps only the fields the caller supplied so a patch
/// never overwrites untouched appointment fields.
fn normalize_calendar_update_args(args: &Value) -> Result<Value, String> {
    let id =
        calendar_arg_id(args).ok_or_else(|| "Geef een geldig agenda-item ID op.".to_string())?;
    if id <= 0 {
        return Err("Geef een geldig agenda-item ID op.".to_string());
    }
    let mut patch = serde_json::Map::new();
    patch.insert("id".to_string(), Value::Number(id.into()));
    let mut fields = 0usize;
    for key in ["start", "einde"] {
        if let Some(v) = args.get(key) {
            if !v.is_null() {
                let s = v.as_str().unwrap_or("").trim();
                if s.is_empty() {
                    return Err(format!("{} mag niet leeg zijn.", key));
                }
                let iso = crate::ai::time::to_amsterdam_iso(s)?;
                patch.insert(key.to_string(), Value::String(iso));
                fields += 1;
            }
        }
    }
    if let Some(v) = args.get("omschrijving") {
        if !v.is_null() {
            let s = v.as_str().unwrap_or("").trim();
            if s.is_empty() {
                return Err("Omschrijving mag niet leeg zijn.".to_string());
            }
            patch.insert("omschrijving".to_string(), Value::String(s.to_string()));
            fields += 1;
        }
    }
    if let Some(v) = args.get("lokatie") {
        if !v.is_null() {
            let s = v.as_str().unwrap_or("").trim();
            patch.insert("lokatie".to_string(), Value::String(s.to_string()));
            fields += 1;
        }
    }
    if let Some(v) = args.get("inhoud") {
        if !v.is_null() {
            let s = v.as_str().unwrap_or("").trim();
            patch.insert("inhoud".to_string(), Value::String(s.to_string()));
            fields += 1;
        }
    }
    if let Some(v) = args.get("duurt_hele_dag") {
        if !v.is_null() {
            let b = v
                .as_bool()
                .ok_or_else(|| "duurt_hele_dag moet true of false zijn.".to_string())?;
            patch.insert("duurt_hele_dag".to_string(), Value::Bool(b));
            fields += 1;
        }
    }
    if fields == 0 {
        return Err(
            "Geef minstens één veld op om te wijzigen (start, einde, omschrijving, lokatie, inhoud of duurt_hele_dag)."
                .to_string(),
        );
    }
    Ok(Value::Object(patch))
}

/// Apply a normalized patch to the raw Magister appointment, preserving the
/// other fields and keeping `Inhoud` ↔ `InfoType` coherent (Type 1 + content
/// needs InfoType 6, empty needs 0 — live-probed in commands/calendar.rs).
fn apply_calendar_patch(raw: &Value, patch: &Value) -> Result<Value, String> {
    let mut obj = raw
        .as_object()
        .cloned()
        .ok_or_else(|| "Agenda-item heeft een ongeldig formaat.".to_string())?;
    if let Some(v) = patch.get("start").and_then(|v| v.as_str()) {
        obj.insert("Start".to_string(), Value::String(v.to_string()));
    }
    if let Some(v) = patch.get("einde").and_then(|v| v.as_str()) {
        obj.insert("Einde".to_string(), Value::String(v.to_string()));
    }
    if let Some(v) = patch.get("omschrijving").and_then(|v| v.as_str()) {
        obj.insert("Omschrijving".to_string(), Value::String(v.to_string()));
    }
    if let Some(v) = patch.get("duurt_hele_dag").and_then(|v| v.as_bool()) {
        obj.insert("DuurtHeleDag".to_string(), Value::Bool(v));
    }
    if let Some(v) = patch.get("lokatie").and_then(|v| v.as_str()) {
        if v.trim().is_empty() {
            obj.remove("Lokatie");
        } else {
            obj.insert("Lokatie".to_string(), Value::String(v.trim().to_string()));
        }
    }
    if let Some(v) = patch.get("inhoud").and_then(|v| v.as_str()) {
        if v.trim().is_empty() {
            obj.remove("Inhoud");
            obj.insert("InfoType".to_string(), Value::Number(0.into()));
        } else {
            obj.insert("Inhoud".to_string(), Value::String(v.trim().to_string()));
            obj.insert("InfoType".to_string(), Value::Number(6.into()));
        }
    } else {
        let has_inhoud = obj
            .get("Inhoud")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if has_inhoud && obj.get("InfoType").and_then(|v| v.as_i64()).unwrap_or(0) == 0 {
            obj.insert("InfoType".to_string(), Value::Number(6.into()));
        }
    }
    let start = obj
        .get("Start")
        .and_then(|v| v.as_str())
        .map(normalize_magister_event_time)
        .unwrap_or_default();
    let einde = obj
        .get("Einde")
        .and_then(|v| v.as_str())
        .map(normalize_magister_event_time)
        .unwrap_or_default();
    if let (Ok(sd), Ok(ed)) = (
        chrono::DateTime::parse_from_rfc3339(&start),
        chrono::DateTime::parse_from_rfc3339(&einde),
    ) {
        if ed <= sd {
            return Err("Einde moet na start liggen.".to_string());
        }
    }
    Ok(Value::Object(obj))
}

async fn fetch_calendar_event_raw(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    id: i64,
) -> Result<(String, Value), String> {
    let path = format!("personen/{}/afspraken/{}", person_id, id);
    match client.get(&path).await {
        Ok(raw) => Ok((path, raw)),
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("404") || msg.to_ascii_lowercase().contains("not found") {
                Err(format!("Agenda-item {} niet gevonden.", id))
            } else {
                Err(format!("Kon agenda-item {} niet ophalen: {}", id, msg))
            }
        }
    }
}

async fn collect_calendar_delete_targets(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    ids: &[i64],
) -> Result<Vec<(String, i64, CalendarSnapshot)>, String> {
    let mut out = Vec::with_capacity(ids.len());
    for &id in ids {
        let (path, raw) = fetch_calendar_event_raw(client, person_id, id).await?;
        if let Err(e) = guard_personal_event_for_write(&raw, "verwijderd") {
            return Err(format!("Agenda-item {}: {}", id, e));
        }
        out.push((path, id, CalendarSnapshot::from_raw(&raw)));
    }
    Ok(out)
}

#[derive(Debug, Clone)]
enum CalendarUndoKind {
    Delete { snapshots: Vec<CalendarSnapshot> },
    Update { id: i64, before: Value },
}

#[derive(Debug, Clone)]
struct CalendarUndoEntry {
    kind: CalendarUndoKind,
}

fn calendar_undo_store() -> &'static Mutex<HashMap<i64, Vec<CalendarUndoEntry>>> {
    static STORE: OnceLock<Mutex<HashMap<i64, Vec<CalendarUndoEntry>>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn push_calendar_undo(person_id: i64, entry: CalendarUndoEntry) {
    if let Ok(mut store) = calendar_undo_store().lock() {
        let list = store.entry(person_id).or_default();
        list.push(entry);
        while list.len() > CALENDAR_UNDO_LIMIT {
            list.remove(0);
        }
    }
}

fn peek_calendar_undo(person_id: i64) -> Option<Value> {
    let guard = calendar_undo_store().lock().ok()?;
    let entry = guard.get(&person_id)?.last()?;
    Some(match &entry.kind {
        CalendarUndoKind::Delete { snapshots } => serde_json::json!({
            "action": "delete",
            "count": snapshots.len(),
            "omschrijving": snapshots.first().map(|s| s.omschrijving.clone()),
        }),
        CalendarUndoKind::Update { id, before } => serde_json::json!({
            "action": "update",
            "id": id,
            "omschrijving": before.get("Omschrijving").and_then(|v| v.as_str()),
        }),
    })
}

#[cfg(test)]
pub fn clear_calendar_undo_for_tests(person_id: i64) {
    if let Ok(mut store) = calendar_undo_store().lock() {
        store.remove(&person_id);
    }
}

/// Direct (already-confirmed) update used by MCP dispatch and pending-action
/// confirmation. Validates guards and returns the snapshot of the previous
/// appointment.
pub async fn calendar_update_direct(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    args: &Value,
) -> Result<Value, String> {
    let patch = normalize_calendar_update_args(args)?;
    let id = patch.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
    let (path, raw) = fetch_calendar_event_raw(client, person_id, id).await?;
    guard_personal_event_for_write(&raw, "gewijzigd")?;
    let updated = apply_calendar_patch(&raw, &patch)?;
    let before = CalendarSnapshot::from_raw(&raw);
    client
        .put(&path, &updated)
        .await
        .map_err(|e| e.to_string())?;
    push_calendar_undo(
        person_id,
        CalendarUndoEntry {
            kind: CalendarUndoKind::Update {
                id,
                before: raw.clone(),
            },
        },
    );
    let after = CalendarSnapshot::from_raw(&updated);
    Ok(serde_json::json!({
        "status": "gewijzigd",
        "id": id,
        "omschrijving": after.omschrijving,
        "start": after.start,
        "einde": after.einde,
        "snapshot": before.to_json(),
    }))
}

/// Direct (already-confirmed) delete. Returns a snapshot of what was removed.
pub async fn calendar_delete_direct(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    args: &Value,
) -> Result<Value, String> {
    let id = calendar_arg_id(args)
        .filter(|id| *id > 0)
        .ok_or_else(|| "Geef een geldig agenda-item ID op.".to_string())?;
    let (path, raw) = fetch_calendar_event_raw(client, person_id, id).await?;
    guard_personal_event_for_write(&raw, "verwijderd")?;
    let snapshot = CalendarSnapshot::from_raw(&raw);
    client.delete(&path).await.map_err(|e| e.to_string())?;
    push_calendar_undo(
        person_id,
        CalendarUndoEntry {
            kind: CalendarUndoKind::Delete {
                snapshots: vec![snapshot.clone()],
            },
        },
    );
    Ok(serde_json::json!({
        "status": "verwijderd",
        "id": id,
        "snapshot": snapshot.to_json(),
        "message": "De afspraak is verwijderd. Gebruik undo_last_calendar_change om dit ongedaan te maken.",
    }))
}

/// Preview-first bulk delete: without `confirm: true` returns only the list
/// of appointments that would be deleted and performs no DELETE.
pub async fn calendar_bulk_delete_direct(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    args: &Value,
) -> Result<Value, String> {
    let ids = parse_calendar_ids(args)?;
    let confirm = confirm_flag(args);
    let targets = collect_calendar_delete_targets(client, person_id, &ids).await?;
    let events: Vec<Value> = targets.iter().map(|(_, _, s)| s.to_json()).collect();
    if !confirm {
        return Ok(serde_json::json!({
            "status": "preview",
            "count": events.len(),
            "events": events,
            "requires_confirmation": true,
            "message": "Er is nog niets verwijderd. Laat de gebruiker dit bevestigen en roep delete_calendar_events opnieuw aan met confirm=true.",
        }));
    }
    let mut deleted: Vec<CalendarSnapshot> = Vec::new();
    for (path, id, snapshot) in targets {
        match client.delete(&path).await {
            Ok(()) => deleted.push(snapshot),
            Err(e) => {
                if !deleted.is_empty() {
                    push_calendar_undo(
                        person_id,
                        CalendarUndoEntry {
                            kind: CalendarUndoKind::Delete {
                                snapshots: deleted.clone(),
                            },
                        },
                    );
                }
                return Err(format!(
                    "Verwijderen gestopt bij agenda-item {} ({} verwijderd): {}",
                    id,
                    deleted.len(),
                    e
                ));
            }
        }
    }
    let snapshots: Vec<Value> = deleted.iter().map(|s| s.to_json()).collect();
    push_calendar_undo(
        person_id,
        CalendarUndoEntry {
            kind: CalendarUndoKind::Delete { snapshots: deleted },
        },
    );
    Ok(serde_json::json!({
        "status": "verwijderd",
        "count": snapshots.len(),
        "snapshots": snapshots,
        "message": "De afspraken zijn verwijderd. Gebruik undo_last_calendar_change om dit ongedaan te maken.",
    }))
}

/// Recreate a deleted snapshot (or restore a previous update) using the
/// in-memory undo stack. Uses the token's own person id path.
pub async fn calendar_undo_direct(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
) -> Result<Value, String> {
    let entry = {
        let mut store = calendar_undo_store()
            .lock()
            .map_err(|_| "Agenda-undo niet beschikbaar.".to_string())?;
        let list = store
            .get_mut(&person_id)
            .ok_or_else(|| "Niets om ongedaan te maken.".to_string())?;
        list.pop()
            .ok_or_else(|| "Niets om ongedaan te maken.".to_string())?
    };
    match entry.kind {
        CalendarUndoKind::Delete { snapshots } => {
            let mut remaining = snapshots;
            let mut recreated: Vec<Value> = Vec::new();
            while !remaining.is_empty() {
                let snapshot = remaining[0].clone();
                let body = snapshot.to_create_body();
                match client
                    .post(&format!("personen/{}/afspraken", person_id), &body)
                    .await
                {
                    Ok(_) => {
                        recreated.push(snapshot.to_json());
                        remaining.remove(0);
                    }
                    Err(e) => {
                        if !remaining.is_empty() {
                            push_calendar_undo(
                                person_id,
                                CalendarUndoEntry {
                                    kind: CalendarUndoKind::Delete {
                                        snapshots: remaining,
                                    },
                                },
                            );
                        }
                        return Err(format!("Ongedaan maken mislukt: {}", e));
                    }
                }
            }
            Ok(serde_json::json!({
                "status": "ongedaan_gemaakt",
                "action": "delete",
                "count": recreated.len(),
                "recreated": recreated,
                "message": "De verwijderde afspraak is opnieuw aangemaakt met dezelfde gegevens.",
            }))
        }
        CalendarUndoKind::Update { id, before } => {
            let path = format!("personen/{}/afspraken/{}", person_id, id);
            let current = client
                .get(&path)
                .await
                .map_err(|e| format!("Kon agenda-item {} niet ophalen: {}", id, e))?;
            guard_personal_event_for_write(&current, "gewijzigd")?;
            client
                .put(&path, &before)
                .await
                .map_err(|e| e.to_string())?;
            let snapshot = CalendarSnapshot::from_raw(&before);
            Ok(serde_json::json!({
                "status": "ongedaan_gemaakt",
                "action": "update",
                "id": id,
                "omschrijving": snapshot.omschrijving,
                "snapshot": snapshot.to_json(),
            }))
        }
    }
}

// ─── M-4 completeness, search and convenience helpers ───────────────────────

fn page_is_empty(v: &Value) -> bool {
    v.as_array().map(|a| a.is_empty()).unwrap_or(true)
}

const SEARCH_STOPWORDS: &[&str] = &[
    "de", "het", "een", "en", "van", "op", "in", "is", "dat", "die", "voor", "met", "mijn", "wat",
    "waar", "wanneer", "hoe", "ik", "je", "te", "er", "zijn", "niet", "maar", "of", "aan", "als",
    "bij", "om", "uit", "heeft", "heb", "was", "worden", "dit", "deze", "naar", "over", "nog",
    "wel", "geen", "kan", "moet", "wie", "welk", "welke", "the", "a", "an", "to", "on", "for",
    "and", "or", "are", "was", "were",
];

fn fold_char(c: char) -> char {
    match c {
        'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' | 'Á' | 'À' | 'Â' | 'Ä' | 'Ã' | 'Å' => 'a',
        'é' | 'è' | 'ê' | 'ë' | 'É' | 'È' | 'Ê' | 'Ë' => 'e',
        'í' | 'ì' | 'î' | 'ï' | 'Í' | 'Ì' | 'Î' | 'Ï' => 'i',
        'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'Ó' | 'Ò' | 'Ô' | 'Ö' | 'Õ' => 'o',
        'ú' | 'ù' | 'û' | 'ü' | 'Ú' | 'Ù' | 'Û' | 'Ü' => 'u',
        'ç' | 'Ç' => 'c',
        'ñ' | 'Ñ' => 'n',
        'ý' | 'ÿ' | 'Ý' => 'y',
        _ => c.to_ascii_lowercase(),
    }
}

/// Lowercase + strip common Latin accents (search normalisation).
pub fn fold_search_text(s: &str) -> String {
    s.chars().map(fold_char).collect()
}

/// Query tokens: folded, split on non-alphanumerics, Dutch/English stopwords removed.
pub fn search_tokens(query: &str) -> Vec<String> {
    fold_search_text(query)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .filter(|t| !SEARCH_STOPWORDS.contains(t))
        .map(str::to_string)
        .collect()
}

/// True when edit distance <= 1 (used for tokens of at least 5 chars).
fn within_one_edit(a: &str, b: &str) -> bool {
    let ac: Vec<char> = a.chars().collect();
    let bc: Vec<char> = b.chars().collect();
    let (la, lb) = (ac.len(), bc.len());
    if la.abs_diff(lb) > 1 {
        return false;
    }
    if la == lb {
        let diffs: Vec<usize> = (0..la).filter(|&i| ac[i] != bc[i]).collect();
        if diffs.len() <= 1 {
            return true;
        }
        if diffs.len() == 2 && diffs[1] == diffs[0] + 1 {
            // transposition
            let i = diffs[0];
            return ac[i] == bc[i + 1] && ac[i + 1] == bc[i];
        }
        return false;
    }
    let (short, long) = if la < lb { (&ac, &bc) } else { (&bc, &ac) };
    let mut i = 0;
    let mut j = 0;
    let mut skipped = 0;
    while i < short.len() && j < long.len() {
        if short[i] == long[j] {
            i += 1;
            j += 1;
        } else {
            skipped += 1;
            if skipped > 1 {
                return false;
            }
            j += 1;
        }
    }
    true
}

fn word_match_quality(token: &str, folded: &str) -> Option<f64> {
    let mut words: Vec<&str> = folded
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    if words.is_empty() {
        return None;
    }
    if words.iter().any(|w| *w == token) {
        return Some(1.0);
    }
    if words
        .iter()
        .any(|w| w.starts_with(token) && w.len() > token.len())
    {
        return Some(0.8);
    }
    if folded.contains(token) {
        return Some(0.6);
    }
    if token.chars().count() >= 5 && words.iter_mut().any(|w| within_one_edit(token, w)) {
        return Some(0.5);
    }
    None
}

/// Score a document against a query. All query tokens must match somewhere;
/// exact word (1.0) > prefix (0.8) > substring (0.6) > one typo (0.5).
/// Empty query yields Some(1.0) (filter-only tools).
pub fn score_search_document(query: &str, text: &str) -> Option<f64> {
    let tokens = search_tokens(query);
    if tokens.is_empty() {
        return if query.trim().is_empty() {
            Some(1.0)
        } else {
            None
        };
    }
    let folded = fold_search_text(text);
    let mut sum = 0.0;
    for token in &tokens {
        let q = word_match_quality(token, &folded)?;
        sum += q;
    }
    Some((sum / tokens.len() as f64 * 1000.0).round() / 1000.0)
}

/// Short excerpt around the first query match (char-safe, 160 chars).
pub fn make_search_snippet(text: &str, query: &str) -> String {
    let clean: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() {
        return String::new();
    }
    let orig: Vec<char> = clean.chars().collect();
    if orig.len() <= 160 {
        return clean;
    }
    let folded: String = clean.chars().map(fold_char).collect();
    let folded_chars: Vec<char> = folded.chars().collect();
    let tokens = search_tokens(query);
    let mut pos: Option<usize> = None;
    for token in &tokens {
        let tc: Vec<char> = token.chars().collect();
        if tc.is_empty() || tc.len() > folded_chars.len() {
            continue;
        }
        if let Some(i) =
            (0..=folded_chars.len() - tc.len()).find(|&i| folded_chars[i..i + tc.len()] == tc[..])
        {
            pos = Some(pos.map_or(i, |p| p.min(i)));
        }
    }
    let start = pos.map(|p| p.saturating_sub(50)).unwrap_or(0);
    let end = (start + 160).min(orig.len());
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(orig[start..end].iter());
    if end < orig.len() {
        out.push('…');
    }
    out
}

fn value_str<'a>(v: &'a Value, keys: &[&str]) -> &'a str {
    keys.iter()
        .find_map(|k| v.get(*k).and_then(|x| x.as_str()))
        .unwrap_or("")
}

fn date_prefix(s: &str) -> String {
    if let Some(d) = s.get(0..10) {
        if crate::ai::time::is_valid_date_str(d) {
            return d.to_string();
        }
    }
    String::new()
}

fn opt_date_prefix(s: &str) -> Value {
    let d = date_prefix(s);
    if d.is_empty() {
        Value::Null
    } else {
        Value::String(d)
    }
}

fn normalized_schoolyears(data: &Value, today: &str) -> Vec<Value> {
    let items = data
        .get("Items")
        .or_else(|| data.get("items"))
        .and_then(|v| v.as_array())
        .or_else(|| data.as_array());
    let Some(items) = items else {
        return Vec::new();
    };
    items
        .iter()
        .map(|item| {
            let id = item
                .get("Id")
                .or_else(|| item.get("id"))
                .cloned()
                .unwrap_or(Value::Null);
            let naam = item
                .get("Naam")
                .or_else(|| item.get("naam"))
                .or_else(|| item.get("Studie").and_then(|s| s.get("Omschrijving")))
                .or_else(|| item.get("Studie").and_then(|s| s.get("Code")))
                .cloned()
                .unwrap_or(Value::Null);
            let start = value_str(item, &["Begin", "begin", "Van", "van"]);
            let einde = value_str(item, &["Einde", "einde", "Tot", "tot"]);
            let start_d = date_prefix(start);
            let einde_d = date_prefix(einde);
            let actief = item
                .get("IsActief")
                .or_else(|| item.get("is_actief"))
                .and_then(|v| v.as_bool());
            let in_range = !start_d.is_empty()
                && !einde_d.is_empty()
                && start_d.as_str() <= today
                && today <= einde_d.as_str();
            let is_current = actief == Some(true) || in_range;
            serde_json::json!({
                "id": id,
                "naam": naam,
                "start": if start_d.is_empty() { Value::Null } else { Value::String(start_d) },
                "einde": if einde_d.is_empty() { Value::Null } else { Value::String(einde_d) },
                "is_current": is_current,
            })
        })
        .collect()
}

async fn fetch_schoolyears_normalized(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    start_arg: &str,
    end_arg: &str,
) -> Result<Vec<Value>, String> {
    let today = crate::ai::time::today_amsterdam();
    let start = if crate::ai::time::is_valid_date_str(start_arg) {
        start_arg.to_string()
    } else {
        "2013-01-01".to_string()
    };
    let end = if crate::ai::time::is_valid_date_str(end_arg) {
        end_arg.to_string()
    } else {
        today.clone()
    };
    let data = client
        .get(&format!(
            "leerlingen/{}/aanmeldingen?begin={}&einde={}",
            person_id, start, end
        ))
        .await
        .map_err(|e| e.to_string())?;
    Ok(normalized_schoolyears(&data, &today))
}

async fn resolve_schoolyear_range(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    schoolyear_id: i64,
) -> Result<Option<(String, String, Value)>, String> {
    let list = fetch_schoolyears_normalized(client, person_id, "", "").await?;
    let found = list.into_iter().find(|y| {
        y.get("id").and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        }) == Some(schoolyear_id)
    });
    match found {
        Some(y) => {
            let start = y
                .get("start")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let einde = y
                .get("einde")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if start.is_empty() || einde.is_empty() {
                Ok(None)
            } else {
                Ok(Some((start, einde, y)))
            }
        }
        None => Ok(None),
    }
}

fn schoolyear_unavailable_hint() -> &'static str {
    "Dit schooljaar is niet beschikbaar bij jouw school."
}

fn empty_hint(schoolyear: bool) -> &'static str {
    if schoolyear {
        "Geen resultaten in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar."
    } else {
        "Geen resultaten gevonden; probeer een ruimer datumbereik / ander schooljaar."
    }
}

fn chunk_date_ranges(start: &str, end: &str) -> Result<Vec<(String, String)>, String> {
    if !crate::ai::time::is_valid_date_str(start) || !crate::ai::time::is_valid_date_str(end) {
        return Err(format!(
            "Ongeldige datum (verwacht yyyy-MM-dd): '{}' t/m '{}'.",
            start, end
        ));
    }
    if end < start {
        return Err(format!(
            "Einddatum {} ligt voor startdatum {}. Wissel ze om.",
            end, start
        ));
    }
    let mut out = Vec::new();
    let mut cur = start.to_string();
    loop {
        let max_end = crate::ai::time::add_days(&cur, CALENDAR_MAX_SPAN_DAYS);
        let chunk_end = if max_end.as_str() > end {
            end.to_string()
        } else {
            max_end
        };
        out.push((cur.clone(), chunk_end.clone()));
        if chunk_end == end {
            break;
        }
        cur = crate::ai::time::add_days(&chunk_end, 1);
    }
    Ok(out)
}

fn calendar_cache() -> &'static Mutex<HashMap<String, (std::time::Instant, Vec<Value>)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (std::time::Instant, Vec<Value>)>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

const CALENDAR_CACHE_TTL_SECS: u64 = 300;

fn calendar_cache_key(
    client: &crate::client::MagisterClient,
    person_id: i64,
    start: &str,
    end: &str,
) -> String {
    let (endpoint, session) = client
        .token_set
        .as_ref()
        .map(|t| {
            (
                t.api_endpoint.clone(),
                t.expires_at
                    .timestamp_nanos_opt()
                    .unwrap_or_else(|| t.expires_at.timestamp_millis()),
            )
        })
        .unwrap_or((String::new(), 0));
    // Include the token expiry as a cheap session discriminator: wiremock
    // tests recreate clients on possibly reused ephemeral ports while the
    // real app keeps one TokenSet per login/refresh.
    format!("{}:{}:{}:{}:{}", endpoint, person_id, start, end, session)
}

fn calendar_cache_get(key: &str) -> Option<Vec<Value>> {
    let mut cache = calendar_cache().lock().ok()?;
    if let Some((at, items)) = cache.get(key) {
        if at.elapsed().as_secs() < CALENDAR_CACHE_TTL_SECS {
            return Some(items.clone());
        }
        cache.remove(key);
    }
    None
}

fn calendar_cache_put(key: String, items: Vec<Value>) {
    if let Ok(mut cache) = calendar_cache().lock() {
        cache.insert(key, (std::time::Instant::now(), items));
    }
}

fn extract_calendar_items(data: &Value) -> Vec<Value> {
    data.get("Items")
        .or_else(|| data.get("items"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|item| {
                    item.get("Omschrijving").and_then(|v| v.as_str()) != Some("Friday Sync")
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

struct CalendarFetch {
    items: Vec<Value>,
    chunks: usize,
    errors: Vec<String>,
    network_calls: usize,
}

async fn fetch_calendar_chunk_with_ctx(
    ctx: &crate::client::RequestContext,
    person_id: i64,
    start: &str,
    end: &str,
) -> Result<Vec<Value>, String> {
    let data = crate::client::get_with_context(
        ctx,
        &format!("personen/{}/afspraken?tot={}&van={}", person_id, end, start),
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(extract_calendar_items(&data))
}

async fn fetch_calendar_chunks(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    start: &str,
    end: &str,
) -> Result<CalendarFetch, String> {
    let chunks = chunk_date_ranges(start, end)?;
    let mut items: Vec<Value> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let mut network_calls = 0usize;
    let mut req_ctx: Option<crate::client::RequestContext> = None;

    for (batch_idx, batch) in chunks.chunks(3).enumerate() {
        // Fetch cached chunks immediately and collect pending ones.
        let mut pending: Vec<usize> = Vec::new();
        let mut slots: Vec<Option<Vec<Value>>> = vec![None; batch.len()];
        for (i, (cs, ce)) in batch.iter().enumerate() {
            let key = calendar_cache_key(client, person_id, cs, ce);
            if let Some(cached) = calendar_cache_get(&key) {
                slots[i] = Some(cached);
            } else {
                pending.push(i);
            }
        }
        if !pending.is_empty() {
            if req_ctx.is_none() {
                req_ctx = Some(client.request_context().await.map_err(|e| e.to_string())?);
            }
            let ctx = req_ctx.as_ref().expect("request context");
            let p0 = pending.first().copied();
            let p1 = pending.get(1).copied();
            let p2 = pending.get(2).copied();
            let f0 = async {
                match p0 {
                    Some(i) => {
                        let (cs, ce) = &batch[i];
                        (
                            i,
                            fetch_calendar_chunk_with_ctx(ctx, person_id, cs, ce).await,
                        )
                    }
                    None => (usize::MAX, Ok(Vec::new())),
                }
            };
            let f1 = async {
                match p1 {
                    Some(i) => {
                        let (cs, ce) = &batch[i];
                        (
                            i,
                            fetch_calendar_chunk_with_ctx(ctx, person_id, cs, ce).await,
                        )
                    }
                    None => (usize::MAX, Ok(Vec::new())),
                }
            };
            let f2 = async {
                match p2 {
                    Some(i) => {
                        let (cs, ce) = &batch[i];
                        (
                            i,
                            fetch_calendar_chunk_with_ctx(ctx, person_id, cs, ce).await,
                        )
                    }
                    None => (usize::MAX, Ok(Vec::new())),
                }
            };
            let results = tokio::join!(f0, f1, f2);
            for (i, res) in [results.0, results.1, results.2] {
                if i == usize::MAX {
                    continue;
                }
                network_calls += 1;
                match res {
                    Ok(fetched) => {
                        let key = calendar_cache_key(client, person_id, &batch[i].0, &batch[i].1);
                        calendar_cache_put(key, fetched.clone());
                        slots[i] = Some(fetched);
                    }
                    Err(e) => errors.push(format!("{}..{}: {}", batch[i].0, batch[i].1, e)),
                }
            }
        }
        for slot in slots.into_iter().flatten() {
            items.extend(slot);
        }
        if batch_idx + 1 < chunks.len() && !pending.is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        }
    }

    // De-duplicate by Id (Magister ranges are week-granular).
    let mut seen = std::collections::HashSet::new();
    items.retain(|item| match item.get("Id").and_then(|v| v.as_i64()) {
        Some(id) => seen.insert(id),
        None => true,
    });
    Ok(CalendarFetch {
        items,
        chunks: chunks.len(),
        errors,
        network_calls,
    })
}

fn raw_calendar_date(raw: &Value) -> String {
    let start = raw.get("Start").and_then(|v| v.as_str()).unwrap_or("");
    let iso = normalize_magister_event_time(start);
    date_prefix(&iso)
}

fn raw_calendar_is_test(raw: &Value) -> crate::ai::test_detection::TestDetection {
    crate::ai::test_detection::detect_test_ext(
        raw.get("Type").and_then(|v| v.as_i64()).unwrap_or(0),
        raw.get("InfoType").and_then(|v| v.as_i64()).unwrap_or(0),
        raw.get("Opmerking").and_then(|v| v.as_str()),
        raw.get("Aantekening").and_then(|v| v.as_str()),
        raw.get("Inhoud").and_then(|v| v.as_str()),
        raw.get("Omschrijving").and_then(|v| v.as_str()),
        None,
    )
}

fn raw_calendar_fields(raw: &Value) -> (String, String, String, String) {
    let vak = raw
        .get("Vakken")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.get("Naam"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let lokaal = raw
        .get("Lokalen")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.get("Naam"))
        .and_then(|v| v.as_str())
        .or_else(|| raw.get("Lokatie").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let docent_raw = raw
        .get("Docenten")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|d| d.get("Naam").and_then(|v| v.as_str()))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    let docent_redacted = raw
        .get("Docenten")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .map(|d| {
            redact_docent(d)
                .get("naam")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        })
        .unwrap_or_default();
    (vak, lokaal, docent_raw, docent_redacted)
}

fn raw_calendar_doc(raw: &Value) -> String {
    let (vak, lokaal, _docent_raw, docent_redacted) = raw_calendar_fields(raw);
    let mut parts = vec![
        value_str(raw, &["Omschrijving"]).to_string(),
        value_str(raw, &["Inhoud"]).to_string(),
        value_str(raw, &["Opmerking"]).to_string(),
        value_str(raw, &["Aantekening"]).to_string(),
        vak,
        lokaal,
        docent_redacted,
    ];
    parts.retain(|p| !p.trim().is_empty());
    parts.join(" ")
}

fn raw_calendar_event_model(raw: &Value) -> crate::models::calendar::CalendarEvent {
    use crate::models::calendar::{CalendarEvent, Docent, Link, Lokaal, Vak};
    let id = raw.get("Id").and_then(|v| v.as_i64()).unwrap_or(0);
    let start = raw
        .get("Start")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let einde = raw
        .get("Einde")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let vakken = raw.get("Vakken").and_then(|v| v.as_array()).map(|arr| {
        arr.iter()
            .map(|v| Vak {
                id: v.get("Id").and_then(|x| x.as_i64()),
                naam: v.get("Naam").and_then(|x| x.as_str()).map(str::to_string),
            })
            .collect()
    });
    let docenten = raw.get("Docenten").and_then(|v| v.as_array()).map(|arr| {
        arr.iter()
            .map(|v| Docent {
                id: v.get("Id").and_then(|x| x.as_i64()),
                naam: v.get("Naam").and_then(|x| x.as_str()).map(str::to_string),
                docentcode: v
                    .get("Docentcode")
                    .and_then(|x| x.as_str())
                    .map(str::to_string),
            })
            .collect()
    });
    let lokalen = raw.get("Lokalen").and_then(|v| v.as_array()).map(|arr| {
        arr.iter()
            .map(|v| Lokaal {
                naam: v.get("Naam").and_then(|x| x.as_str()).map(str::to_string),
            })
            .collect()
    });
    let links = raw.get("Links").and_then(|v| v.as_array()).map(|arr| {
        arr.iter()
            .map(|v| Link {
                rel: v
                    .get("Rel")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
                href: v
                    .get("Href")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
            })
            .collect()
    });
    CalendarEvent {
        id,
        start,
        einde,
        lesuur_van: raw
            .get("LesuurVan")
            .and_then(|v| v.as_i64())
            .map(|v| v as i32),
        lesuur_tot_met: raw
            .get("LesuurTotMet")
            .and_then(|v| v.as_i64())
            .map(|v| v as i32),
        duurt_hele_dag: raw
            .get("DuurtHeleDag")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        omschrijving: raw
            .get("Omschrijving")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        lokatie: raw
            .get("Lokatie")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        status: raw.get("Status").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        event_type: raw.get("Type").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        subtype: raw
            .get("Subtype")
            .and_then(|v| v.as_i64())
            .map(|v| v as i32),
        is_online_deelname: raw.get("IsOnlineDeelname").and_then(|v| v.as_bool()),
        weergave_type: raw
            .get("WeergaveType")
            .and_then(|v| v.as_i64())
            .map(|v| v as i32),
        inhoud: raw
            .get("Inhoud")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        info_type: raw.get("InfoType").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        aantekening: raw
            .get("Aantekening")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        opmerking: raw
            .get("Opmerking")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        afgerond: raw
            .get("Afgerond")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        herhaal_status: raw
            .get("HerhaalStatus")
            .and_then(|v| v.as_i64())
            .map(|v| v as i32),
        vakken,
        docenten,
        lokalen,
        opdracht_id: raw.get("OpdrachtId").and_then(|v| v.as_i64()),
        heeft_bijlagen: raw
            .get("HeeftBijlagen")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        bijlagen: raw.get("Bijlagen").and_then(|v| v.as_array()).cloned(),
        links,
        afwezigheid: None,
        self_url: None,
        merged_absence: None,
    }
}

fn slot_to_iso_json(slot: &crate::ai::schedule::FreeSlot) -> Value {
    let start_iso = crate::ai::time::naive_to_amsterdam_iso(slot.start)
        .unwrap_or_else(|_| slot.start.format("%Y-%m-%dT%H:%M:%S").to_string());
    let end_iso = crate::ai::time::naive_to_amsterdam_iso(slot.end)
        .unwrap_or_else(|_| slot.end.format("%Y-%m-%dT%H:%M:%S").to_string());
    serde_json::json!({ "start": start_iso, "end": end_iso })
}

fn grade_id_from_raw(item: &Value) -> Option<i64> {
    for key in ["CijferId", "cijfer_id", "CijferID", "id", "Id"] {
        let Some(field) = item.get(key) else {
            continue;
        };
        if let Some(id) = field.as_i64() {
            return Some(id);
        }
        if let Some(id) = field.as_str().and_then(|s| s.trim().parse::<i64>().ok()) {
            return Some(id);
        }
    }
    None
}

fn simplify_grade_item(item: &Value, vak_override: Option<&str>) -> Value {
    let vak = vak_override
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .or_else(|| match item.get("Vak") {
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            Some(v) if v.is_object() => v
                .get("Omschrijving")
                .or_else(|| v.get("Afkorting"))
                .and_then(|x| x.as_str())
                .map(str::to_string),
            _ => None,
        })
        .or_else(|| subject_name(item.get("Vak")));
    let docent_val = item.get("Docent");
    let redacted_docent = match docent_val {
        Some(v) if v.is_string() => {
            Value::String(redact_teacher_name_str(v.as_str().unwrap_or("")))
        }
        Some(v) if v.is_object() => redact_docent(v).get("naam").cloned().unwrap_or(Value::Null),
        _ => Value::Null,
    };
    let kolom = item.get("CijferKolom");
    serde_json::json!({
        "id": grade_id_from_raw(item),
        "vak": vak,
        "cijfer": item.get("CijferStr"),
        "datum": item.get("DatumIngevoerd"),
        "weging": item.get("Weging").or_else(|| kolom.and_then(|c| c.get("Weging"))),
        "docent": redacted_docent,
        "titel": kolom.and_then(|c| c.get("Titel").or_else(|| c.get("KolomNaam")).or_else(|| c.get("KolomOmschrijving"))),
        "telt_mee": item.get("TeltMee"),
    })
}

fn apply_hidden_grade_filter(
    items: Vec<Value>,
    opened: Option<&HashSet<i64>>,
) -> (Vec<Value>, usize) {
    match opened {
        None => (items, 0),
        Some(set) => {
            let before = items.len();
            let kept: Vec<Value> = items
                .into_iter()
                .filter(|item| {
                    item.get("id")
                        .and_then(|v| v.as_i64())
                        .is_some_and(|id| set.contains(&id))
                })
                .collect();
            let dropped = before - kept.len();
            (kept, dropped)
        }
    }
}

async fn fetch_latest_grades_simplified(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    top: usize,
    skip: usize,
) -> Result<Vec<Value>, String> {
    let data = client
        .get(&format!(
            "personen/{}/cijfers/laatste?top={}&skip={}",
            person_id, top, skip
        ))
        .await
        .map_err(|e| e.to_string())?;
    let items = data
        .get("Items")
        .or_else(|| data.get("items"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(items
        .iter()
        .map(|item| simplify_grade_item(item, None))
        .collect())
}

async fn fetch_grades_for_schoolyear(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    schoolyear_id: i64,
    peildatum: &str,
) -> Result<Vec<Value>, String> {
    let path = format!(
        "personen/{}/aanmeldingen/{}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum={}",
        person_id, schoolyear_id, peildatum
    );
    let data = client.get(&path).await.map_err(|e| e.to_string())?;
    let vakken = data
        .get("CijferVakken")
        .or_else(|| {
            data.get("CijferOverzicht")
                .and_then(|c| c.get("CijferVakken"))
        })
        .and_then(|v| v.as_array());
    let mut out = Vec::new();
    if let Some(vakken) = vakken {
        for vak in vakken {
            let naam = vak
                .get("Vak")
                .and_then(|v| v.get("Omschrijving").or_else(|| v.get("Afkorting")))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if let Some(cijfers) = vak.get("Cijfers").and_then(|v| v.as_array()) {
                for c in cijfers {
                    out.push(simplify_grade_item(c, Some(naam)));
                }
            }
        }
    } else if let Some(items) = data
        .get("Items")
        .or_else(|| data.get("items"))
        .and_then(|v| v.as_array())
        .or_else(|| data.as_array())
    {
        for item in items {
            out.push(simplify_grade_item(item, None));
        }
    }
    Ok(out)
}

async fn fetch_assignments_simplified(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    start: &str,
    end: &str,
) -> Result<Vec<Value>, String> {
    let mut all: Vec<Value> = Vec::new();
    let mut seen: std::collections::HashSet<i64> = std::collections::HashSet::new();
    for page in 0..40usize {
        let skip = page * 50;
        let data = client
            .get(&format!(
                "personen/{}/opdrachten?startdatum={}&einddatum={}&top=50&skip={}",
                person_id,
                date_prefix(start),
                date_prefix(end),
                skip
            ))
            .await
            .map_err(|e| e.to_string())?;
        let items = data
            .get("Items")
            .or_else(|| data.get("items"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let page_len = items.len();
        let mut added = 0;
        for item in items {
            let id = item.get("Id").and_then(|v| v.as_i64());
            if id.map(|i| seen.insert(i)).unwrap_or(true) {
                all.push(item);
                added += 1;
            }
        }
        if page_len < 50 || added == 0 {
            break;
        }
    }
    Ok(all.iter().map(simplify_assignment_item).collect())
}

fn simplify_assignment_item(item: &Value) -> Value {
    let bijlagen: Vec<Value> = item
        .get("Bijlagen")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|b| {
                    b.get("Naam")
                        .and_then(|n| n.as_str())
                        .map(|s| Value::String(s.to_string()))
                })
                .collect()
        })
        .unwrap_or_default();
    serde_json::json!({
        "id": item.get("Id"),
        "titel": item.get("Titel"),
        "vak": item.get("Vak"),
        "inleveren_voor": item.get("InleverenVoor"),
        "ingeleverd_op": item.get("IngeleverdOp"),
        "afgesloten": item.get("Afgesloten"),
        "omschrijving": item.get("Omschrijving"),
        "type": item.get("Type"),
        "bijlagen": bijlagen,
    })
}

async fn fetch_messages_for_search(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
    folder_arg: Option<&str>,
    top: usize,
    trefwoorden: Option<&str>,
) -> Result<(Vec<Value>, String), String> {
    let folders_data = client
        .get("berichten/mappen/alle")
        .await
        .map_err(|e| e.to_string())?;
    let folders = folders_data
        .get("Items")
        .or_else(|| folders_data.get("items"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if folders.is_empty() {
        return Err("Geen mappen gevonden.".to_string());
    }
    let folder_item = if let Some(name) = folder_arg.map(str::trim).filter(|s| !s.is_empty()) {
        folders
            .iter()
            .find(|f| {
                f.get("Naam")
                    .or_else(|| f.get("naam"))
                    .and_then(|v| v.as_str())
                    .map(|n| n.eq_ignore_ascii_case(name))
                    .unwrap_or(false)
            })
            .cloned()
            .or_else(|| folders.first().cloned())
    } else {
        folders.first().cloned()
    }
    .ok_or_else(|| "Geen map gevonden.".to_string())?;
    let folder_name = folder_item
        .get("Naam")
        .or_else(|| folder_item.get("naam"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let link = folder_item
        .get("Links")
        .and_then(|l| l.as_array())
        .and_then(|a| a.first())
        .and_then(|l| l.get("Href").or_else(|| l.get("href")))
        .and_then(|h| h.as_str())
        .or_else(|| {
            folder_item
                .get("links")
                .and_then(|l| l.get("berichten"))
                .and_then(|b| b.get("href"))
                .and_then(|h| h.as_str())
        })
        .or_else(|| {
            folder_item
                .get("Links")
                .and_then(|l| l.get("berichten"))
                .and_then(|b| b.get("href"))
                .and_then(|h| h.as_str())
        })
        .unwrap_or("");
    let link = if link.is_empty() {
        let fid = folder_item
            .get("Id")
            .or_else(|| folder_item.get("id"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if fid != 0 {
            format!("berichten/mappen/{}/berichten", fid)
        } else {
            return Err("Geen berichtenlink gevonden.".to_string());
        }
    } else {
        link.trim_start_matches("/api/").to_string()
    };
    let mut path = format!(
        "{}/berichten?top={}&skip=0",
        link.trim_start_matches('/'),
        top
    );
    if let Some(q) = trefwoorden.map(str::trim).filter(|s| !s.is_empty()) {
        let encoded: String = url::form_urlencoded::byte_serialize(q.as_bytes()).collect();
        path.push_str(&format!("&trefwoorden={}", encoded));
    }
    let msgs = client.get(&path).await.map_err(|e| e.to_string())?;
    let items = msgs
        .get("Items")
        .or_else(|| msgs.get("items"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let simplified = items
        .iter()
        .map(|item| {
            serde_json::json!({
                "id": item.get("Id").or_else(|| item.get("id")),
                "onderwerp": item.get("Onderwerp").or_else(|| item.get("onderwerp")),
                "afzender": item.get("Afzender").and_then(|a| a.get("Naam")).or_else(|| item.get("afzender").and_then(|a| a.get("naam"))),
                "datum": item.get("DatumVerzonden").or_else(|| item.get("verzondenOp")).or_else(|| item.get("VerzondenOp")),
                "gelezen": item.get("IsGelezen").or_else(|| item.get("isGelezen")),
                "prioriteit": item.get("Prioriteit").or_else(|| item.get("heeftPrioriteit")),
            })
        })
        .collect();
    let _ = person_id;
    Ok((simplified, folder_name))
}

fn push_hit(
    hits: &mut Vec<Value>,
    kind: &str,
    id: &Value,
    date: &str,
    title: &str,
    snippet: &str,
    score: f64,
) {
    hits.push(serde_json::json!({
        "kind": kind,
        "id": id,
        "date": if date.is_empty() { Value::Null } else { Value::String(date.to_string()) },
        "title": title,
        "snippet": snippet,
        "score": (score * 1000.0).round() / 1000.0,
    }));
}

fn paginate_hits(
    mut hits: Vec<Value>,
    offset: usize,
    limit: usize,
) -> (Vec<Value>, usize, bool, Option<usize>) {
    hits.sort_by(|a, b| {
        let sa = a.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let sb = b.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0);
        sb.partial_cmp(&sa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                let da = a.get("date").and_then(|v| v.as_str()).unwrap_or("");
                let db = b.get("date").and_then(|v| v.as_str()).unwrap_or("");
                db.cmp(da)
            })
    });
    let total = hits.len();
    let limit = limit.clamp(1, 100);
    let page: Vec<Value> = hits.into_iter().skip(offset).take(limit).collect();
    let truncated = offset + page.len() < total;
    let next_offset = if truncated {
        Some(offset + page.len())
    } else {
        None
    };
    (page, total, truncated, next_offset)
}

fn teacher_alias_from_local_storage(raw_name: &str) -> Option<String> {
    // Editable teacher names live in userSettings.teacherAliases (TS-owned,
    // localStorage); the Rust side only knows redaction. On web the TS twin
    // applies the alias; this helper stays unused on Rust.
    let _ = raw_name;
    None
}

async fn fetch_teachers(
    client: &mut crate::client::MagisterClient,
    person_id: i64,
) -> Result<Vec<Value>, String> {
    let today = crate::ai::time::today_amsterdam();
    let win = crate::ai::time::context_window(&today);
    let cal = fetch_calendar_chunks(client, person_id, &win.start, &win.end).await?;
    let mut seen: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    let mut add_docent = |d: &Value| {
        let redacted = redact_docent(d);
        let id = d.get("Id").cloned().unwrap_or(Value::Null);
        let code = redacted
            .get("code")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let naam = redacted
            .get("naam")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if naam.is_empty() {
            return;
        }
        let key = if !id.is_null() {
            format!("id:{}", id)
        } else {
            format!("naam:{}", nama_key(&naam))
        };
        seen.entry(key).or_insert_with(|| {
            let raw_name = d.get("Naam").and_then(|v| v.as_str()).unwrap_or("");
            let naam = teacher_alias_from_local_storage(raw_name).unwrap_or(naam);
            serde_json::json!({
                "id": id,
                "naam": naam,
                "code": code,
            })
        });
    };
    for ev in &cal.items {
        if let Some(arr) = ev.get("Docenten").and_then(|v| v.as_array()) {
            for d in arr {
                add_docent(d);
            }
        }
    }
    // Assignments also carry Docenten (same redaction).
    if let Ok(data) = client
        .get(&format!(
            "personen/{}/opdrachten?startdatum={}&einddatum={}&top=50&skip=0",
            person_id, win.start, win.end
        ))
        .await
    {
        let items = data
            .get("Items")
            .or_else(|| data.get("items"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        for item in &items {
            if let Some(arr) = item.get("Docenten").and_then(|v| v.as_array()) {
                for d in arr {
                    add_docent(d);
                }
            }
        }
    }
    let mut list: Vec<Value> = seen.into_values().collect();
    list.sort_by(|a, b| {
        a.get("naam")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase()
            .cmp(
                &b.get("naam")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_lowercase(),
            )
    });
    Ok(list)
}

fn nama_key(s: &str) -> String {
    fold_search_text(s)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub async fn execute_overview_tool(
    client: &mut crate::client::MagisterClient,
    tool_name: &str,
    args: &Value,
    person_id: i64,
    schedule_items: &[crate::models::ai_schedule::AiScheduleItem],
    plan_settings: &crate::ai::schedule::ScheduleSettings,
    _opened_grades: Option<&HashSet<i64>>,
) -> ToolResult {
    let result = match tool_name {
        "get_day_overview" => {
            let today = crate::ai::time::today_amsterdam();
            let date_arg = args.get("date").and_then(|v| v.as_str()).unwrap_or("");
            let date = if date_arg.trim().is_empty() {
                today.clone()
            } else {
                date_prefix(date_arg)
            };
            if !crate::ai::time::is_valid_date_str(&date) {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(format!(
                        "Ongeldige datum '{}' (verwacht yyyy-MM-dd).",
                        date_arg
                    )),
                };
            }
            let fetch = match fetch_calendar_chunks(client, person_id, &date, &date).await {
                Ok(f) => f,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let day_raw: Vec<&Value> = fetch
                .items
                .iter()
                .filter(|raw| raw_calendar_date(raw) == date)
                .collect();
            let mut lessons: Vec<Value> =
                day_raw.iter().map(|raw| slim_calendar_item(raw)).collect();
            lessons.sort_by_key(|i| {
                i.get("start")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string()
            });
            let tests: Vec<Value> = lessons
                .iter()
                .filter(|i| i.get("is_test").and_then(|v| v.as_bool()) == Some(true))
                .cloned()
                .collect();
            let mut homework: Vec<Value> = Vec::new();
            if let Ok(assignments) =
                fetch_assignments_simplified(client, person_id, &date, &date).await
            {
                for a in assignments {
                    let due = a
                        .get("inleveren_voor")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if date_prefix(due) == date {
                        homework.push(a);
                    }
                }
            }
            // Open calendar homework for the day (InfoType 1, not finished, not a test).
            for raw in &day_raw {
                let info_type = raw.get("InfoType").and_then(|v| v.as_i64()).unwrap_or(0);
                let afgerond = raw
                    .get("Afgerond")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if info_type == 1 && !afgerond && !raw_calendar_is_test(raw).is_test {
                    let (vak, _l, _dr, docent) = raw_calendar_fields(raw);
                    homework.push(serde_json::json!({
                        "source": "calendar",
                        "id": raw.get("Id"),
                        "vak": if vak.is_empty() { Value::Null } else { Value::String(vak) },
                        "omschrijving": raw.get("Inhoud").or_else(|| raw.get("Omschrijving")),
                        "date": date,
                        "docent": if docent.is_empty() { Value::Null } else { Value::String(docent) },
                    }));
                }
            }
            let day_items: Vec<Value> = schedule_items
                .iter()
                .filter(|it| {
                    let s = crate::ai::schedule::iso_to_naive(&it.start);
                    let e = crate::ai::schedule::iso_to_naive(&it.end);
                    match (s, e) {
                        (Some(s), Some(e)) => {
                            let d = chrono::NaiveDate::parse_from_str(&date, "%Y-%m-%d").ok();
                            d.is_some_and(|d| e.date() >= d && s.date() <= d)
                        }
                        _ => false,
                    }
                })
                .map(|it| serde_json::to_value(it).unwrap_or(Value::Null))
                .collect();
            let d = chrono::NaiveDate::parse_from_str(&date, "%Y-%m-%d").unwrap();
            let models: Vec<crate::models::calendar::CalendarEvent> = day_raw
                .iter()
                .map(|raw| raw_calendar_event_model(raw))
                .collect();
            let locked = crate::commands::ai_schedule::locked_items_in_window(schedule_items, d, d);
            let slots: Vec<Value> =
                crate::ai::schedule::compute_free_slots(d, d, &models, &locked, plan_settings)
                    .iter()
                    .map(slot_to_iso_json)
                    .collect();
            let empty = lessons.is_empty() && homework.is_empty() && day_items.is_empty();
            let mut data = serde_json::json!({
                "date": date,
                "lessons": lessons,
                "homework": homework,
                "tests": tests,
                "plan_blocks": day_items,
                "free_slots": slots,
                "counts": {
                    "lessons": lessons.len(),
                    "homework": homework.len(),
                    "tests": tests.len(),
                    "plan_blocks": day_items.len(),
                    "free_slots": slots.len(),
                },
                "meta": { "date": date },
            });
            if empty {
                data["hint"] = Value::String(
                    "Geen items op deze dag; probeer een ruimer datumbereik / ander schooljaar."
                        .to_string(),
                );
            }
            data
        }
        "get_week_overview" => {
            let today = crate::ai::time::today_amsterdam();
            let arg = args
                .get("week_start")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let week_start = if arg.trim().is_empty() {
                crate::ai::time::start_of_week(&today)
            } else {
                date_prefix(arg)
            };
            if !crate::ai::time::is_valid_date_str(&week_start) {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(format!("Ongeldige datum '{}' (verwacht yyyy-MM-dd).", arg)),
                };
            }
            let week_end = crate::ai::time::add_days(&week_start, 6);
            let fetch = match fetch_calendar_chunks(client, person_id, &week_start, &week_end).await
            {
                Ok(f) => f,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let assignments =
                fetch_assignments_simplified(client, person_id, &week_start, &week_end)
                    .await
                    .unwrap_or_default();
            let lessons_slimmed: Vec<Value> = fetch.items.iter().map(slim_calendar_item).collect();
            let all_homework: Vec<Value> = assignments;
            let models: Vec<crate::models::calendar::CalendarEvent> =
                fetch.items.iter().map(raw_calendar_event_model).collect();
            let mut days = Vec::new();
            for offset in 0..7 {
                let day = crate::ai::time::add_days(&week_start, offset);
                let lessons: Vec<Value> = lessons_slimmed
                    .iter()
                    .filter(|i| i.get("date").and_then(|v| v.as_str()) == Some(day.as_str()))
                    .cloned()
                    .collect();
                let tests: Vec<Value> = lessons
                    .iter()
                    .filter(|i| i.get("is_test").and_then(|v| v.as_bool()) == Some(true))
                    .cloned()
                    .collect();
                let homework: Vec<Value> = all_homework
                    .iter()
                    .filter(|h| {
                        date_prefix(
                            h.get("inleveren_voor")
                                .and_then(|v| v.as_str())
                                .unwrap_or(""),
                        ) == day
                    })
                    .cloned()
                    .collect();
                let plan_blocks: Vec<Value> = schedule_items
                    .iter()
                    .filter(|it| {
                        let s = crate::ai::schedule::iso_to_naive(&it.start);
                        let e = crate::ai::schedule::iso_to_naive(&it.end);
                        let d = chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d").ok();
                        match (s, e, d) {
                            (Some(s), Some(e), Some(d)) => e.date() >= d && s.date() <= d,
                            _ => false,
                        }
                    })
                    .map(|it| serde_json::to_value(it).unwrap_or(Value::Null))
                    .collect();
                let d = chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d").unwrap();
                let locked =
                    crate::commands::ai_schedule::locked_items_in_window(schedule_items, d, d);
                let slots: Vec<Value> =
                    crate::ai::schedule::compute_free_slots(d, d, &models, &locked, plan_settings)
                        .iter()
                        .map(slot_to_iso_json)
                        .collect();
                days.push(serde_json::json!({
                    "date": day,
                    "lessons": lessons,
                    "homework": homework,
                    "tests": tests,
                    "plan_blocks": plan_blocks,
                    "free_slots": slots,
                }));
            }
            let total_items: usize = days
                .iter()
                .map(|d| {
                    ["lessons", "homework", "tests", "plan_blocks"]
                        .iter()
                        .map(|k| {
                            d.get(*k)
                                .and_then(|v| v.as_array())
                                .map(|a| a.len())
                                .unwrap_or(0)
                        })
                        .sum::<usize>()
                })
                .sum();
            let mut data = serde_json::json!({
                "week_start": week_start,
                "week_end": week_end,
                "days": days,
                "meta": { "week_start": week_start, "week_end": week_end },
            });
            if total_items == 0 {
                data["hint"] = Value::String(
                    "Geen items in deze week; probeer een ruimer datumbereik / ander schooljaar."
                        .to_string(),
                );
            }
            data
        }
        "find_upcoming_tests" => {
            let weeks = int_arg(args, "weeks", 6).clamp(1, 26) as i64;
            let today = crate::ai::time::today_amsterdam();
            let end = crate::ai::time::add_days(&today, weeks * 7);
            let fetch = match fetch_calendar_chunks(client, person_id, &today, &end).await {
                Ok(f) => f,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let mut tests = Vec::new();
            for raw in &fetch.items {
                let status = raw.get("Status").and_then(|v| v.as_i64()).unwrap_or(0);
                if status == 4 || status == 5 {
                    continue;
                }
                let detection = raw_calendar_is_test(raw);
                if !detection.is_test {
                    continue;
                }
                let iso = normalize_magister_event_time(
                    raw.get("Start").and_then(|v| v.as_str()).unwrap_or(""),
                );
                let date = date_prefix(&iso);
                if date.is_empty() || date.as_str() < today.as_str() || date.as_str() > end.as_str()
                {
                    continue;
                }
                let (vak, _lokaal, _docent_raw, docent) = raw_calendar_fields(raw);
                tests.push(serde_json::json!({
                    "id": raw.get("Id"),
                    "date": if date.is_empty() { Value::Null } else { Value::String(date.clone()) },
                    "start": if iso.is_empty() { Value::Null } else { Value::String(iso) },
                    "vak": if vak.is_empty() { Value::Null } else { Value::String(vak) },
                    "omschrijving": raw.get("Omschrijving"),
                    "opmerking": raw.get("Opmerking"),
                    "aantekening": raw.get("Aantekening"),
                    "info_type": raw.get("InfoType"),
                    "confidence": detection.confidence,
                    "source": detection.source,
                    "hint": detection.hint,
                    "docent": if docent.is_empty() { Value::Null } else { Value::String(docent) },
                }));
            }
            tests.sort_by(|a, b| {
                a.get("start")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .cmp(b.get("start").and_then(|v| v.as_str()).unwrap_or(""))
            });
            let mut data = serde_json::json!({
                "items": tests,
                "count": tests.len(),
                "meta": { "weeks": weeks, "start": today, "end": end, "tests": tests.len() },
            });
            if tests.is_empty() {
                data["hint"] = Value::String(format!(
                    "Geen toetsen gevonden in de komende {} weken; probeer een ruimer datumbereik / ander schooljaar.",
                    weeks
                ));
            }
            data
        }
        "get_unfinished_homework" => {
            let today = crate::ai::time::today_amsterdam();
            let start = crate::ai::time::add_days(&today, -14);
            let end = crate::ai::time::add_days(&today, 42);
            let assignments = fetch_assignments_simplified(client, person_id, &start, &end)
                .await
                .unwrap_or_default();
            let mut items: Vec<Value> = Vec::new();
            for a in assignments {
                let closed = a
                    .get("afgesloten")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let submitted = a
                    .get("ingeleverd_op")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                let due = date_prefix(
                    a.get("inleveren_voor")
                        .and_then(|v| v.as_str())
                        .unwrap_or(""),
                );
                let in_range = due.is_empty()
                    || (due.as_str() >= start.as_str() && due.as_str() <= end.as_str());
                if !closed && !submitted && in_range {
                    let mut hit = a;
                    if let Some(obj) = hit.as_object_mut() {
                        obj.insert(
                            "source".to_string(),
                            Value::String("assignment".to_string()),
                        );
                    }
                    items.push(hit);
                }
            }
            if let Ok(fetch) = fetch_calendar_chunks(client, person_id, &start, &end).await {
                for raw in &fetch.items {
                    if raw.get("InfoType").and_then(|v| v.as_i64()).unwrap_or(0) != 1 {
                        continue;
                    }
                    if raw
                        .get("Afgerond")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    if raw_calendar_is_test(raw).is_test {
                        continue;
                    }
                    let ev_date = raw_calendar_date(raw);
                    if !ev_date.is_empty()
                        && (ev_date.as_str() < start.as_str() || ev_date.as_str() > end.as_str())
                    {
                        continue;
                    }
                    let (vak, _l, _dr, docent) = raw_calendar_fields(raw);
                    items.push(serde_json::json!({
                        "source": "calendar",
                        "id": raw.get("Id"),
                        "titel": raw.get("Omschrijving"),
                        "vak": if vak.is_empty() { Value::Null } else { Value::String(vak) },
                        "date": raw_calendar_date(raw),
                        "start": normalize_magister_event_time(raw.get("Start").and_then(|v| v.as_str()).unwrap_or("")),
                        "omschrijving": raw.get("Inhoud"),
                        "docent": if docent.is_empty() { Value::Null } else { Value::String(docent) },
                    }));
                }
            }
            let count = items.len();
            let mut data = serde_json::json!({
                "items": items,
                "count": count,
                "meta": { "range": { "start": start, "end": end } },
            });
            if count == 0 {
                data["hint"] = Value::String("Geen openstaand huiswerk gevonden; probeer een ruimer datumbereik / ander schooljaar.".to_string());
            }
            data
        }
        "list_subjects" => {
            let today = crate::ai::time::today_amsterdam();
            let schoolyears = fetch_schoolyears_normalized(client, person_id, "", "")
                .await
                .unwrap_or_default();
            let sy = schoolyears
                .iter()
                .find(|y| y.get("is_current").and_then(|v| v.as_bool()) == Some(true))
                .or_else(|| schoolyears.first())
                .cloned();
            let mut items: Vec<Value> = Vec::new();
            let mut schoolyear_id = Value::Null;
            if let Some(sy) = sy {
                if let Some(sid) = sy.get("id").and_then(|v| v.as_i64()) {
                    schoolyear_id = Value::Number(sid.into());
                    let einde = sy.get("einde").and_then(|v| v.as_str()).unwrap_or("");
                    let peildatum = if !einde.is_empty() && today.as_str() > einde {
                        einde.to_string()
                    } else {
                        today.clone()
                    };
                    let path = format!(
                        "personen/{}/aanmeldingen/{}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum={}",
                        person_id, sid, peildatum
                    );
                    if let Ok(data) = client.get(&path).await {
                        let vakken = data
                            .get("CijferVakken")
                            .or_else(|| {
                                data.get("CijferOverzicht")
                                    .and_then(|c| c.get("CijferVakken"))
                            })
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default();
                        for v in vakken {
                            let vak = v.get("Vak");
                            let naam = vak
                                .and_then(|x| x.get("Omschrijving"))
                                .and_then(|x| x.as_str())
                                .unwrap_or("");
                            let afk = vak
                                .and_then(|x| x.get("Afkorting"))
                                .and_then(|x| x.as_str())
                                .unwrap_or("");
                            if naam.is_empty() && afk.is_empty() {
                                continue;
                            }
                            items.push(serde_json::json!({
                                "id": vak.and_then(|x| x.get("Id")),
                                "naam": naam,
                                "afkorting": if afk.is_empty() { Value::Null } else { Value::String(afk.to_string()) },
                            }));
                        }
                    }
                }
            }
            if items.is_empty() {
                if let Ok(grades) = fetch_latest_grades_simplified(client, person_id, 100, 0).await
                {
                    let mut seen = std::collections::HashSet::new();
                    for g in grades {
                        if let Some(vak) = g.get("vak").and_then(|v| v.as_str()) {
                            let key = nama_key(vak);
                            if seen.insert(key) {
                                items.push(serde_json::json!({ "id": Value::Null, "naam": vak, "afkorting": Value::Null }));
                            }
                        }
                    }
                }
            }
            items.sort_by(|a, b| {
                a.get("naam")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_lowercase()
                    .cmp(
                        &b.get("naam")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_lowercase(),
                    )
            });
            let mut data = serde_json::json!({
                "items": items,
                "count": items.len(),
                "schoolyear_id": schoolyear_id,
                "meta": { "schoolyear_id": schoolyear_id },
            });
            if items.is_empty() {
                data["hint"] = Value::String(
                    "Geen vakken gevonden; probeer een ander schooljaar.".to_string(),
                );
            }
            data
        }
        "list_teachers" => {
            let teachers = match fetch_teachers(client, person_id).await {
                Ok(t) => t,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let count = teachers.len();
            let mut data = serde_json::json!({
                "items": teachers,
                "count": count,
                "meta": { "range": "3-weken-venster" },
            });
            if count == 0 {
                data["hint"] =
                    Value::String("Geen docenten gevonden; probeer het later opnieuw.".to_string());
            }
            data
        }
        _ => serde_json::json!({}),
    };
    ToolResult {
        tool: tool_name.to_string(),
        success: true,
        data: result,
        error: None,
    }
}

/// Execute an AI tool call and return the result.
/// `client` must be locked before calling.
/// Write tools (send_message, mark_messages_read, ...) do NOT perform their
/// side effect here — they stage a [`PendingAction`] in `pending_actions` and
/// return a "pending_user_confirmation" payload that the user must confirm
/// before anything is actually sent. Read-only tools execute immediately.
async fn execute_tool_inner(
    client: &mut crate::client::MagisterClient,
    tool_name: &str,
    args: &Value,
    person_id: i64,
    pending_actions: &PendingActionStore,
    opened_grades: Option<&HashSet<i64>>,
) -> ToolResult {
    match tool_name {
        "get_calendar_events" => {
            let start_arg = args.get("start").and_then(|v| v.as_str()).unwrap_or("");
            let end_arg = args.get("end").and_then(|v| v.as_str()).unwrap_or("");
            let start_arg = start_arg.get(0..10).unwrap_or(start_arg);
            let end_arg = end_arg.get(0..10).unwrap_or(end_arg);
            let offset = int_arg(args, "offset", 0).max(0) as usize;
            let limit = int_arg(args, "limit", CALENDAR_DEFAULT_LIMIT as i64)
                .clamp(1, CALENDAR_MAX_LIMIT as i64) as usize;
            let today = crate::ai::time::today_amsterdam();
            let win = crate::ai::time::context_window(&today);
            let schoolyear_id = args
                .get("schoolyear_id")
                .and_then(|v| v.as_i64())
                .filter(|v| *v != 0);
            let (fetch_start, fetch_end, requested, clamped, schoolyear_used) = if let Some(sid) =
                schoolyear_id
            {
                match resolve_schoolyear_range(client, person_id, sid).await {
                    Ok(Some((start, einde, _))) => {
                        let req = serde_json::json!({ "start": start, "end": einde });
                        (start, einde, req, false, Some(sid))
                    }
                    Ok(None) => {
                        let data = serde_json::json!({
                            "items": [],
                            "count": 0,
                            "days": [],
                            "meta": {
                                "requested": Value::Null,
                                "effective": Value::Null,
                                "clamped": false,
                                "returned": 0,
                                "total": 0,
                                "truncated": false,
                                "next_offset": Value::Null,
                                "window_default": { "start": win.start, "end": win.end },
                                "schoolyear_id": sid,
                            },
                            "hint": format!("{} Probeer een ander schooljaar.", schoolyear_unavailable_hint()),
                        });
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: true,
                            data,
                            error: None,
                        };
                    }
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        }
                    }
                }
            } else {
                let range = match resolve_calendar_range(start_arg, end_arg, &today) {
                    Ok(r) => r,
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        }
                    }
                };
                let req = serde_json::json!({ "start": range.start, "end": range.end });
                (
                    range.start.clone(),
                    range.effective_end.clone(),
                    req,
                    range.clamped,
                    None,
                )
            };
            let fetch =
                match fetch_calendar_chunks(client, person_id, &fetch_start, &fetch_end).await {
                    Ok(f) => f,
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        }
                    }
                };
            let effective = serde_json::json!({ "start": fetch_start, "end": fetch_end });
            let mut slimmed: Vec<Value> = fetch.items.iter().map(slim_calendar_item).collect();
            slimmed.sort_by_key(|item| {
                item.get("start")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string()
            });
            let total = slimmed.len();
            let (page, truncated, next_offset) = paginate_slice(&slimmed, offset, limit);
            let mut days: Vec<Value> = Vec::new();
            for item in &page {
                if let Some(d) = item.get("date").and_then(|v| v.as_str()) {
                    let bump = days.last_mut().and_then(|l| {
                        if l.get("date").and_then(|v| v.as_str()) == Some(d) {
                            Some(l)
                        } else {
                            None
                        }
                    });
                    match bump {
                        Some(last) => {
                            let c = last.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
                            last["count"] = Value::Number(c.saturating_add(1).into());
                        }
                        None => days.push(serde_json::json!({ "date": d, "count": 1 })),
                    }
                }
            }
            let mut meta = serde_json::json!({
                "requested": requested,
                "effective": effective,
                "clamped": clamped,
                "returned": page.len(),
                "total": total,
                "truncated": truncated,
                "next_offset": next_offset,
                "window_default": { "start": win.start, "end": win.end },
                "chunks": fetch.chunks,
            });
            if let Some(sid) = schoolyear_used {
                meta["schoolyear_id"] = serde_json::json!(sid);
            }
            if !fetch.errors.is_empty() {
                meta["chunk_errors"] = serde_json::json!(fetch.errors);
            }
            let mut data = serde_json::json!({
                "items": page,
                "count": page.len(),
                "days": days,
                "meta": meta,
            });
            if data["items"]
                .as_array()
                .map(|a| a.is_empty())
                .unwrap_or(false)
            {
                let hint = if schoolyear_used.is_some() {
                    "Geen agenda-items in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar.".to_string()
                } else {
                    "Geen agenda-items gevonden; probeer een ruimer datumbereik / ander schooljaar."
                        .to_string()
                };
                data["hint"] = Value::String(hint);
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data,
                error: None,
            }
        }
        "get_calendar_event_detail" => {
            let id = args.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            if id == 0 {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Geen geldig agenda-item ID opgegeven.".to_string()),
                };
            }
            let date_arg = args.get("date").and_then(|v| v.as_str()).unwrap_or("");
            let date_arg = date_arg.get(0..10).unwrap_or(date_arg);
            let date = if date_arg.is_empty() {
                crate::ai::time::today_amsterdam()
            } else {
                date_arg.to_string()
            };
            if !crate::ai::time::is_valid_date_str(&date) {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(format!("Ongeldige datum '{}' (verwacht yyyy-MM-dd).", date)),
                };
            }
            match client
                .get(&format!(
                    "personen/{}/afspraken?tot={}&van={}",
                    person_id, date, date
                ))
                .await
            {
                Ok(data) => {
                    let found = data
                        .get("Items")
                        .and_then(|v| v.as_array())
                        .and_then(|arr| {
                            arr.iter().find(|item| {
                                item.get("Id").and_then(|v| v.as_i64()) == Some(id)
                                    && item.get("Omschrijving").and_then(|v| v.as_str())
                                        != Some("Friday Sync")
                            })
                        })
                        .cloned();
                    match found {
                        Some(item) => {
                            let docenten = item
                                .get("Docenten")
                                .and_then(|v| v.as_array())
                                .map(|arr| arr.iter().map(redact_docent).collect::<Vec<Value>>())
                                .unwrap_or_default();
                            let inhoud = item.get("Inhoud").and_then(|v| v.as_str()).unwrap_or("");
                            let start_norm = item
                                .get("Start")
                                .and_then(|v| v.as_str())
                                .map(normalize_magister_event_time)
                                .filter(|s| !s.is_empty());
                            let end_norm = item
                                .get("Einde")
                                .and_then(|v| v.as_str())
                                .map(normalize_magister_event_time)
                                .filter(|s| !s.is_empty());
                            let event_date = start_norm
                                .as_deref()
                                .and_then(|s| s.get(0..10))
                                .filter(|d| crate::ai::time::is_valid_date_str(d))
                                .map(str::to_string)
                                .unwrap_or_else(|| date.clone());
                            ToolResult {
                                tool: tool_name.to_string(),
                                success: true,
                                data: serde_json::json!({
                                    "id": item.get("Id"),
                                    "date": event_date,
                                    "start": start_norm,
                                    "end": end_norm,
                                    "vak": item.get("Vakken").and_then(|v| v.as_array()).and_then(|a| a.first()).and_then(|v| v.get("Naam")),
                                    "docent": docenten,
                                    "lokaal": item.get("Lokalen").and_then(|v| v.as_array()).and_then(|a| a.first()).and_then(|v| v.get("Naam")),
                                    "lesuur": item.get("LesuurVan"),
                                    "omschrijving": item.get("Omschrijving"),
                                    "inhoud": if inhoud.is_empty() { Value::Null } else { Value::String(inhoud.to_string()) },
                                    "huiswerk": !inhoud.trim().is_empty(),
                                    "aantekening": item.get("Aantekening").cloned().unwrap_or(Value::Null),
                                    "opmerking": item.get("Opmerking").cloned().unwrap_or(Value::Null),
                                    "afgerond": item.get("Afgerond"),
                                    "type": item.get("Type"),
                                    "status": item.get("Status"),
                                }),
                                error: None,
                            }
                        }
                        None => ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(format!(
                                "Agenda-item {} niet gevonden op {}. Roep get_calendar_events aan voor het juiste bereik en probeer opnieuw.",
                                id, date
                            )),
                        },
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }
        "get_grades" => {
            let top = int_arg(args, "top", 10).clamp(1, 100) as usize;
            let skip = int_arg(args, "skip", 0).max(0) as usize;
            let schoolyear_id = args
                .get("schoolyear_id")
                .and_then(|v| v.as_i64())
                .filter(|v| *v != 0);
            let vak_filter = args
                .get("vak")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let since_arg = args.get("since").and_then(|v| v.as_str()).unwrap_or("");
            let since = if since_arg.trim().is_empty() {
                String::new()
            } else {
                let d = date_prefix(since_arg);
                if d.is_empty() {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(format!(
                            "Ongeldige datum '{}' (verwacht yyyy-MM-dd).",
                            since_arg
                        )),
                    };
                }
                d
            };
            let today = crate::ai::time::today_amsterdam();
            let mut peildatum: Option<String> = None;
            let mut source = "recent";
            let raw_items = if let Some(sid) = schoolyear_id {
                match resolve_schoolyear_range(client, person_id, sid).await {
                    Ok(Some((_start, einde, _))) => {
                        let pd = if today.as_str() <= einde.as_str() {
                            today.clone()
                        } else {
                            einde.clone()
                        };
                        peildatum = Some(pd.clone());
                        source = "schoolyear";
                        match fetch_grades_for_schoolyear(client, person_id, sid, &pd).await {
                            Ok(items) => items,
                            Err(e) => {
                                return ToolResult {
                                    tool: tool_name.to_string(),
                                    success: false,
                                    data: Value::Null,
                                    error: Some(e),
                                }
                            }
                        }
                    }
                    Ok(None) => {
                        let data = serde_json::json!({
                            "items": [], "count": 0, "total": 0, "truncated": false, "next_offset": Value::Null,
                            "meta": { "source": "schoolyear", "schoolyear_id": sid, "returned": 0, "total": 0, "truncated": false, "next_offset": Value::Null },
                            "hint": format!("{} Probeer een ander schooljaar.", schoolyear_unavailable_hint()),
                        });
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: true,
                            data,
                            error: None,
                        };
                    }
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        }
                    }
                }
            } else {
                fetch_latest_grades_simplified(client, person_id, 100, 0)
                    .await
                    .unwrap_or_default()
            };
            let (filtered_hidden, dropped) = apply_hidden_grade_filter(raw_items, opened_grades);
            let mut items: Vec<Value> = filtered_hidden
                .into_iter()
                .filter(|g| {
                    if !vak_filter.is_empty() {
                        let vak = g.get("vak").and_then(|v| v.as_str()).unwrap_or("");
                        if !fold_search_text(vak).contains(&fold_search_text(&vak_filter)) {
                            return false;
                        }
                    }
                    if !since.is_empty() {
                        let datum =
                            date_prefix(g.get("datum").and_then(|v| v.as_str()).unwrap_or(""));
                        if datum.is_empty() || datum.as_str() < since.as_str() {
                            return false;
                        }
                    }
                    true
                })
                .collect();
            if source == "schoolyear" {
                items.sort_by(|a, b| {
                    let da = a.get("datum").and_then(|v| v.as_str()).unwrap_or("");
                    let db = b.get("datum").and_then(|v| v.as_str()).unwrap_or("");
                    db.cmp(da)
                });
            }
            let total = items.len();
            let page: Vec<Value> = items.into_iter().skip(skip).take(top).collect();
            let truncated = skip + page.len() < total;
            let next_offset = if truncated {
                Some(skip + page.len())
            } else {
                None
            };
            let mut meta = serde_json::json!({
                "source": source,
                "returned": page.len(),
                "total": total,
                "truncated": truncated,
                "next_offset": next_offset,
                "hidden_filtered": dropped,
            });
            if let Some(sid) = schoolyear_id {
                meta["schoolyear_id"] = serde_json::json!(sid);
            }
            if let Some(pd) = peildatum {
                meta["peildatum"] = serde_json::json!(pd);
            }
            let mut data = serde_json::json!({
                "items": page,
                "count": page.len(),
                "total": total,
                "truncated": truncated,
                "next_offset": next_offset,
                "meta": meta,
            });
            if page_is_empty(&data["items"]) {
                let hint = if dropped > 0 {
                    "Geen zichtbare cijfers: verborgen cijfers worden niet getoond.".to_string()
                } else if schoolyear_id.is_some() {
                    "Geen cijfers in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar.".to_string()
                } else {
                    "Geen cijfers gevonden; probeer een ruimer datumbereik / ander schooljaar."
                        .to_string()
                };
                data["hint"] = Value::String(hint);
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data,
                error: None,
            }
        }
        "get_full_grade_overview" => {
            let schoolyear_id = args
                .get("schoolyear_id")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let einde = args.get("einde").and_then(|v| v.as_str()).unwrap_or("");
            let peildatum = if einde.len() > 10 {
                einde.get(0..10).unwrap_or(einde)
            } else {
                einde
            };

            let path = format!(
                "personen/{}/aanmeldingen/{}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum={}",
                person_id, schoolyear_id, peildatum
            );

            match client.get(&path).await {
                Ok(data) => {
                    let vakken = data
                        .get("CijferVakken")
                        .or_else(|| {
                            data.get("CijferOverzicht")
                                .and_then(|co| co.get("CijferVakken"))
                        })
                        .and_then(|v| v.as_array());

                    let simplified: Vec<Value> = vakken
                        .map(|vakken| {
                            vakken.iter().map(|vak| {
                                let cijfers: Vec<Value> = vak.get("Cijfers")
                                    .and_then(|c| c.as_array())
                                    .map(|arr| {
                                        arr.iter().filter(|c| {
                                            match opened_grades {
                                                Some(set) => grade_id_from_raw(c)
                                                    .is_some_and(|id| set.contains(&id)),
                                                None => true,
                                            }
                                        }).map(|c| {
                                            serde_json::json!({
                                                "id": grade_id_from_raw(c),
                                                "cijfer": c.get("CijferStr"),
                                                "datum": c.get("DatumIngevoerd"),
                                                "weging": c.get("Weging"),
                                                "titel": c.get("CijferKolom").and_then(|k| k.get("Titel")),
                                            })
                                        }).collect()
                                    })
                                    .unwrap_or_default();

                                serde_json::json!({
                                    "vak": vak.get("Vak").and_then(|v| v.get("Omschrijving")).or_else(|| vak.get("Vak").and_then(|v| v.get("Afkorting"))),
                                    // Average is dropped under hidden-grades egress.
                                    "gemiddelde": if opened_grades.is_some() { Value::Null } else { vak.get("Gemiddelde").cloned().unwrap_or(Value::Null) },
                                    "cijfers": cijfers,
                                })
                            }).collect()
                        })
                        .unwrap_or_default();

                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({ "vakken": simplified, "count": simplified.len(), "peildatum": peildatum }),
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }
        "get_schoolyears" => {
            let start_arg = args.get("start").and_then(|v| v.as_str()).unwrap_or("");
            let end_arg = args.get("end").and_then(|v| v.as_str()).unwrap_or("");
            match fetch_schoolyears_normalized(client, person_id, start_arg, end_arg).await {
                Ok(items) => {
                    let count = items.len();
                    let mut data = serde_json::json!({
                        "items": items,
                        "count": count,
                        "meta": { "count": count },
                    });
                    if count == 0 {
                        data["hint"] = Value::String(
                            "Geen schooljaren gevonden; probeer een ruimer datumbereik / ander schooljaar.".to_string(),
                        );
                    }
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data,
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e),
                },
            }
        }
        "get_assignments" => {
            let today = crate::ai::time::today_amsterdam();
            let win = crate::ai::time::context_window(&today);
            let schoolyear_id = args
                .get("schoolyear_id")
                .and_then(|v| v.as_i64())
                .filter(|v| *v != 0);
            let (start, end, source) = if let Some(sid) = schoolyear_id {
                match resolve_schoolyear_range(client, person_id, sid).await {
                    Ok(Some((s, e, _))) => (s, e, "schoolyear"),
                    Ok(None) => {
                        let data = serde_json::json!({
                            "items": [], "count": 0,
                            "meta": { "source": "schoolyear", "schoolyear_id": sid },
                            "hint": format!("{} Probeer een ander schooljaar.", schoolyear_unavailable_hint()),
                        });
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: true,
                            data,
                            error: None,
                        };
                    }
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        };
                    }
                }
            } else {
                let s = args.get("start").and_then(|v| v.as_str()).unwrap_or("");
                let e = args.get("end").and_then(|v| v.as_str()).unwrap_or("");
                let start = if s.trim().is_empty() {
                    win.start.clone()
                } else {
                    date_prefix(s)
                };
                let end = if e.trim().is_empty() {
                    win.end.clone()
                } else {
                    date_prefix(e)
                };
                if !crate::ai::time::is_valid_date_str(&start)
                    || !crate::ai::time::is_valid_date_str(&end)
                {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(format!(
                            "Ongeldige datum (verwacht yyyy-MM-dd): '{}' t/m '{}'.",
                            s, e
                        )),
                    };
                }
                if end < start {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(format!(
                            "Einddatum {} ligt voor startdatum {}. Wissel ze om.",
                            end, start
                        )),
                    };
                }
                (start, end, "range")
            };
            match fetch_assignments_simplified(client, person_id, &start, &end).await {
                Ok(items) => {
                    let count = items.len();
                    let mut meta = serde_json::json!({
                        "source": source,
                        "range": { "start": start, "end": end },
                    });
                    if let Some(sid) = schoolyear_id {
                        meta["schoolyear_id"] = serde_json::json!(sid);
                    }
                    let mut data = serde_json::json!({
                        "items": items,
                        "count": count,
                        "meta": meta,
                    });
                    if count == 0 {
                        let hint = if schoolyear_id.is_some() {
                            "Geen opdrachten in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar.".to_string()
                        } else {
                            "Geen opdrachten gevonden; probeer een ruimer datumbereik / ander schooljaar.".to_string()
                        };
                        data["hint"] = Value::String(hint);
                    }
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data,
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e),
                },
            }
        }
        "get_messages" => {
            let folder_arg = args
                .get("folder")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            let top = args.get("top").and_then(|v| v.as_i64()).unwrap_or(10);
            match client.get("berichten/mappen/alle").await {
                Ok(folders_data) => {
                    let folders = folders_data
                        .get("Items")
                        .or_else(|| folders_data.get("items"))
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    if folders.is_empty() {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some("Geen mappen gevonden.".to_string()),
                        };
                    }
                    // Default to the first folder (same logic Messages.svelte already uses) unless
                    // the model explicitly names one. Matching is case-insensitive and tries both
                    // Dutch names ("Postvak IN") and legacy English aliases.
                    let folder_item = if let Some(ref name) = folder_arg {
                        folders
                            .iter()
                            .find(|f| {
                                f.get("Naam")
                                    .or_else(|| f.get("naam"))
                                    .and_then(|v| v.as_str())
                                    .map(|n| n.eq_ignore_ascii_case(name))
                                    .unwrap_or(false)
                            })
                            .or_else(|| folders.first())
                    } else {
                        folders.first()
                    };
                    if let Some(f) = folder_item {
                        let folder_name = f
                            .get("Naam")
                            .or_else(|| f.get("naam"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        // Robustly extract the berichten link: handle both array-Links and object-links shapes.
                        let link = f
                            .get("Links")
                            .and_then(|l| l.as_array())
                            .and_then(|arr| arr.first())
                            .and_then(|l| l.get("Href").or_else(|| l.get("href")))
                            .and_then(|h| h.as_str())
                            .or_else(|| {
                                f.get("links")
                                    .and_then(|l| l.get("berichten"))
                                    .and_then(|b| b.get("href"))
                                    .and_then(|h| h.as_str())
                            })
                            .or_else(|| {
                                f.get("Links")
                                    .and_then(|l| l.get("berichten"))
                                    .and_then(|b| b.get("href"))
                                    .and_then(|h| h.as_str())
                            })
                            .unwrap_or("");
                        let link = if link.is_empty() {
                            // Fallback: construct via folder id if link missing
                            let fid = f
                                .get("Id")
                                .or_else(|| f.get("id"))
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0);
                            if fid != 0 {
                                format!("berichten/mappen/{}/berichten", fid)
                            } else {
                                link.to_string()
                            }
                        } else {
                            link.trim_start_matches("/api/").to_string()
                        };
                        match client
                            .get(&format!(
                                "{}/berichten?top={}",
                                link.trim_start_matches('/'),
                                top
                            ))
                            .await
                        {
                            Ok(msgs) => {
                                let items = msgs
                                    .get("Items")
                                    .or_else(|| msgs.get("items"))
                                    .cloned()
                                    .unwrap_or(Value::Array(vec![]));
                                let simplified: Vec<Value> = items
                                    .as_array()
                                    .map(|arr| {
                                        arr.iter()
                                            .map(|item| {
                                                serde_json::json!({
                                                    "id": item.get("Id").or_else(|| item.get("id")),
                                                    "onderwerp": item.get("Onderwerp").or_else(|| item.get("onderwerp")),
                                                    "afzender": item.get("Afzender").and_then(|a| a.get("Naam")).or_else(|| item.get("afzender").and_then(|a| a.get("naam"))),
                                                    "datum": item.get("DatumVerzonden").or_else(|| item.get("verzondenOp")).or_else(|| item.get("VerzondenOp")),
                                                    "gelezen": item.get("IsGelezen").or_else(|| item.get("isGelezen")),
                                                    "prioriteit": item.get("Prioriteit").or_else(|| item.get("heeftPrioriteit")),
                                                })
                                            })
                                            .collect()
                                    })
                                    .unwrap_or_default();
                                ToolResult {
                                    tool: tool_name.to_string(),
                                    success: true,
                                    // The folder endpoint exposes no message total; total == returned.
                                    data: serde_json::json!({ "items": simplified, "count": simplified.len(), "total": simplified.len(), "folder": folder_name }),
                                    error: None,
                                }
                            }
                            Err(e) => ToolResult {
                                tool: tool_name.to_string(),
                                success: false,
                                data: Value::Null,
                                error: Some(e.to_string()),
                            },
                        }
                    } else {
                        ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some("Geen map gevonden.".to_string()),
                        }
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }
        "get_message_content" => {
            let message_id = args.get("message_id").and_then(|v| v.as_i64()).unwrap_or(0);
            match client.get(&format!("berichten/{}", message_id)).await {
                Ok(data) => {
                    let simplified = serde_json::json!({
                        "id": data.get("Id"),
                        "onderwerp": data.get("Onderwerp"),
                        "afzender": data.get("Afzender").and_then(|a| a.get("Naam")),
                        "datum": data.get("DatumVerzonden"),
                        "inhoud": data.get("Inhoud"),
                        "bijlagen": data.get("Bijlagen"),
                        "is_gelezen": data.get("IsGelezen"),
                    });
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: simplified,
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }
        "get_absences" => {
            let today = crate::ai::time::today_amsterdam();
            let win = crate::ai::time::context_window(&today);
            let schoolyear_id = args
                .get("schoolyear_id")
                .and_then(|v| v.as_i64())
                .filter(|v| *v != 0);
            let (start, end) = if let Some(sid) = schoolyear_id {
                match resolve_schoolyear_range(client, person_id, sid).await {
                    Ok(Some((s, e, _))) => (s, e),
                    Ok(None) => {
                        let data = serde_json::json!({
                            "items": [], "count": 0,
                            "meta": { "source": "schoolyear", "schoolyear_id": sid },
                            "hint": format!("{} Probeer een ander schooljaar.", schoolyear_unavailable_hint()),
                        });
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: true,
                            data,
                            error: None,
                        };
                    }
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        };
                    }
                }
            } else {
                let s = args.get("start").and_then(|v| v.as_str()).unwrap_or("");
                let e = args.get("end").and_then(|v| v.as_str()).unwrap_or("");
                let start = if s.trim().is_empty() {
                    win.start.clone()
                } else {
                    date_prefix(s)
                };
                let end = if e.trim().is_empty() {
                    win.end.clone()
                } else {
                    date_prefix(e)
                };
                if !crate::ai::time::is_valid_date_str(&start)
                    || !crate::ai::time::is_valid_date_str(&end)
                {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(format!(
                            "Ongeldige datum (verwacht yyyy-MM-dd): '{}' t/m '{}'.",
                            s, e
                        )),
                    };
                }
                if end < start {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(format!(
                            "Einddatum {} ligt voor startdatum {}. Wissel ze om.",
                            end, start
                        )),
                    };
                }
                (start, end)
            };
            match client
                .get(&format!(
                    "personen/{}/absenties?tot={}&van={}",
                    person_id, end, start
                ))
                .await
            {
                Ok(data) => {
                    let items = data
                        .get("Items")
                        .or_else(|| data.get("items"))
                        .cloned()
                        .unwrap_or(Value::Array(vec![]));
                    let count = items.as_array().map(|a| a.len()).unwrap_or(0);
                    let mut meta = serde_json::json!({
                        "range": { "start": start, "end": end },
                    });
                    if let Some(sid) = schoolyear_id {
                        meta["schoolyear_id"] = serde_json::json!(sid);
                    }
                    let mut out = serde_json::json!({
                        "items": items,
                        "count": count,
                        "meta": meta,
                    });
                    if count == 0 {
                        let hint = if schoolyear_id.is_some() {
                            "Geen absenties in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar.".to_string()
                        } else {
                            "Geen absenties gevonden; probeer een ruimer datumbereik / ander schooljaar.".to_string()
                        };
                        out["hint"] = Value::String(hint);
                    }
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: out,
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }
        "get_studiewijzers" => {
            // Studiewijzers live under leerlingen/ (not personen/) and carry
            // Titel/Van/TotEnMet/VakCodes — mirror of webGetStudiewijzers.
            let peildatum = crate::ai::time::today_amsterdam();
            match client
                .get(&format!(
                    "leerlingen/{}/studiewijzers?peildatum={}",
                    person_id, peildatum
                ))
                .await
            {
                Ok(data) => {
                    let items = data.get("Items").cloned().unwrap_or(Value::Array(vec![]));
                    let simplified: Vec<Value> = items
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .map(|item| {
                                    serde_json::json!({
                                        "id": item.get("Id"), "titel": item.get("Titel"),
                                        "vakken": item.get("VakCodes"),
                                        "van": item.get("Van"), "tot": item.get("TotEnMet"),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({ "items": simplified, "count": simplified.len() }),
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }
        "get_activities" => {
            match client
                .get(&format!("personen/{}/activiteiten", person_id))
                .await
            {
                Ok(data) => {
                    let items = data.get("Items").cloned().unwrap_or(Value::Array(vec![]));
                    let simplified: Vec<Value> = items
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .map(|item| {
                                    serde_json::json!({
                                        "id": item.get("Id"), "naam": item.get("Naam"),
                                        "categorie": item.get("Categorie"),
                                        "begin": item.get("Begin"), "einde": item.get("Einde"),
                                        "status": item.get("Status"),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({ "items": simplified, "count": simplified.len() }),
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }
        "get_bronnen" => {
            match client
                .get(&format!("personen/{}/bronnen?soort=0", person_id))
                .await
            {
                Ok(data) => {
                    let items = data.get("Items").cloned().unwrap_or(Value::Array(vec![]));
                    let simplified: Vec<Value> = items
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .map(|item| {
                                    serde_json::json!({
                                        "id": item.get("Id"), "naam": item.get("Naam"),
                                        "bron_soort": item.get("BronSoort"),
                                        "url": item.get("Url"),
                                        "is_favoriet": item.get("IsFavoriet"),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({ "items": simplified, "count": simplified.len() }),
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }
        "get_leermiddelen" => {
            match client
                .get(&format!("personen/{}/lesmateriaal", person_id))
                .await
            {
                Ok(data) => {
                    let items = data.get("Items").cloned().unwrap_or(Value::Array(vec![]));
                    let simplified: Vec<Value> = items
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .map(|item| {
                                    serde_json::json!({
                                        "id": item.get("Id"), "titel": item.get("Titel"),
                                        "vak": item.get("VakNaam"),
                                        "uitgever": item.get("Uitgever"),
                                        "type": item.get("Type"),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({ "items": simplified, "count": simplified.len() }),
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }
        "get_profile_info" => {
            let mut results = serde_json::Map::new();

            // Privacy: do NOT send account, adressen, or geboortedatum to the LLM.
            // Only roepnaam (explicitly OK'd) and academic/class info.
            if let Ok(profile) = client.get(&format!("personen/{}", person_id)).await {
                let simplified = serde_json::json!({
                    "roepnaam": profile.get("Roepnaam"),
                    "voorletter": profile.get("Voorletter"),
                    "achternaam": profile.get("Achternaam"),
                    "klas": profile.get("Groep"),
                });
                results.insert("persoon".to_string(), simplified);
            }

            if let Ok(career) = client
                .get(&format!("personen/{}/opleidinggegevensprofiel", person_id))
                .await
            {
                // `opleiding` may contain mentor / klas info which is needed for context;
                // redact any embedded Docent names to code/last-name only.
                let mut opleiding_val = career;
                if let Some(obj) = opleiding_val.as_object_mut() {
                    for key in ["Mentor", "mentor", "Docent", "docent", "Docenten"] {
                        if let Some(doc) = obj.get(key).cloned() {
                            if doc.is_object() {
                                obj.insert(key.to_string(), redact_docent(&doc));
                            } else if doc.is_array() {
                                if let Some(arr) = doc.as_array() {
                                    obj.insert(key.to_string(), redact_docenten_array(Some(arr)));
                                }
                            }
                        }
                    }
                }
                results.insert("opleiding".to_string(), opleiding_val);
            }

            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::Value::Object(results),
                error: None,
            }
        }
        "search_calendar" => {
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let vak_f = args
                .get("vak")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let docent_f = args
                .get("docent")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let lokaal_f = args
                .get("lokaal")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let only_tests = args
                .get("only_tests")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let only_homework = args
                .get("only_homework")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let limit = int_arg(args, "limit", 20).clamp(1, 100) as usize;
            let offset = int_arg(args, "offset", 0).max(0) as usize;
            let today = crate::ai::time::today_amsterdam();
            let win = crate::ai::time::context_window(&today);
            let schoolyear_id = args
                .get("schoolyear_id")
                .and_then(|v| v.as_i64())
                .filter(|v| *v != 0);
            let (start, end, sy_unavailable) = if let Some(sid) = schoolyear_id {
                match resolve_schoolyear_range(client, person_id, sid).await {
                    Ok(Some((s, e, _))) => (s, e, false),
                    Ok(None) => (today.clone(), today.clone(), true),
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        };
                    }
                }
            } else {
                let s = args.get("start").and_then(|v| v.as_str()).unwrap_or("");
                let e = args.get("end").and_then(|v| v.as_str()).unwrap_or("");
                let s = if s.trim().is_empty() {
                    win.start.clone()
                } else {
                    date_prefix(s)
                };
                let e = if e.trim().is_empty() {
                    win.end.clone()
                } else {
                    date_prefix(e)
                };
                if !crate::ai::time::is_valid_date_str(&s)
                    || !crate::ai::time::is_valid_date_str(&e)
                {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some("Ongeldige datum (verwacht yyyy-MM-dd).".to_string()),
                    };
                }
                if e < s {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some("Einddatum ligt voor startdatum. Wissel ze om.".to_string()),
                    };
                }
                (s, e, false)
            };
            if sy_unavailable {
                let data = serde_json::json!({
                    "hits": [], "count": 0, "total": 0, "truncated": false, "next_offset": Value::Null,
                    "searched": { "query": query, "range": { "start": Value::Null, "end": Value::Null, "schoolyear_id": schoolyear_id }, "sources": [{ "name": "calendar", "status": "skipped", "covered": false, "items": 0, "matched": 0, "reason": schoolyear_unavailable_hint() }], "skipped": [{ "source": "calendar", "reason": schoolyear_unavailable_hint() }] },
                    "hint": format!("{} Probeer een ander schooljaar.", schoolyear_unavailable_hint()),
                    "meta": { "range": { "start": Value::Null, "end": Value::Null } },
                });
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: true,
                    data,
                    error: None,
                };
            }
            let fetch = match fetch_calendar_chunks(client, person_id, &start, &end).await {
                Ok(f) => f,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let mut hits: Vec<Value> = Vec::new();
            for raw in &fetch.items {
                let (vak, lokaal, docent_raw, docent_redacted) = raw_calendar_fields(raw);
                if !vak_f.is_empty() && !fold_search_text(&vak).contains(&fold_search_text(&vak_f))
                {
                    continue;
                }
                if !lokaal_f.is_empty()
                    && !fold_search_text(&lokaal).contains(&fold_search_text(&lokaal_f))
                {
                    continue;
                }
                if !docent_f.is_empty() {
                    let q = fold_search_text(&docent_f);
                    let in_raw = fold_search_text(&docent_raw).contains(&q);
                    let in_red = fold_search_text(&docent_redacted).contains(&q);
                    if !in_raw && !in_red {
                        continue;
                    }
                }
                let detection = raw_calendar_is_test(raw);
                let info_type = raw.get("InfoType").and_then(|v| v.as_i64()).unwrap_or(0);
                let inhoud = raw.get("Inhoud").and_then(|v| v.as_str()).unwrap_or("");
                let is_hw = info_type == 1 || (!inhoud.trim().is_empty() && !detection.is_test);
                if only_tests && !detection.is_test {
                    continue;
                }
                if only_homework && !is_hw {
                    continue;
                }
                let doc = raw_calendar_doc(raw);
                let score = match score_search_document(&query, &doc) {
                    Some(s) => s,
                    None => continue,
                };
                let date = raw_calendar_date(raw);
                let oms = raw
                    .get("Omschrijving")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let title = if !oms.trim().is_empty() {
                    oms.to_string()
                } else if !vak.trim().is_empty() {
                    vak.clone()
                } else {
                    "Agenda".to_string()
                };
                let snippet_src = if !inhoud.trim().is_empty() {
                    inhoud
                } else if let Some(op) = raw.get("Opmerking").and_then(|v| v.as_str()) {
                    op
                } else {
                    raw.get("Aantekening")
                        .and_then(|v| v.as_str())
                        .unwrap_or(oms)
                };
                let snippet = make_search_snippet(snippet_src, &query);
                push_hit(
                    &mut hits,
                    "calendar",
                    raw.get("Id").unwrap_or(&Value::Null),
                    &date,
                    &title,
                    &snippet,
                    score,
                );
            }
            let total_before = hits.len();
            let (page, total, truncated, next_offset) = paginate_hits(hits, offset, limit);
            let mut data = serde_json::json!({
                "hits": page,
                "count": page.len(),
                "total": total,
                "truncated": truncated,
                "next_offset": next_offset,
                "searched": {
                    "query": query,
                    "range": { "start": start, "end": end, "schoolyear_id": schoolyear_id },
                    "sources": [{ "name": "calendar", "status": if total_before == 0 { "empty" } else { "ok" }, "covered": true, "items": fetch.items.len(), "matched": total_before, "chunks": fetch.chunks }],
                    "skipped": [],
                },
                "meta": { "range": { "start": start, "end": end }, "chunks": fetch.chunks },
            });
            if page_is_empty(&data["hits"]) {
                let hint = if schoolyear_id.is_some() {
                    "Geen agenda-items gevonden in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar."
                } else {
                    "Geen agenda-items gevonden; probeer een ruimer datumbereik / ander schooljaar."
                };
                data["hint"] = Value::String(hint.to_string());
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data,
                error: None,
            }
        }
        "search_grades" => {
            let vak_f = args
                .get("vak")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let all_years = args
                .get("all_years")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let schoolyear_id = args
                .get("schoolyear_id")
                .and_then(|v| v.as_i64())
                .filter(|v| *v != 0);
            let min_g = args.get("min").and_then(|v| v.as_f64());
            let max_g = args.get("max").and_then(|v| v.as_f64());
            let since_arg = args.get("since").and_then(|v| v.as_str()).unwrap_or("");
            let since = if since_arg.trim().is_empty() {
                String::new()
            } else {
                date_prefix(since_arg)
            };
            if !since_arg.trim().is_empty() && since.is_empty() {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(format!(
                        "Ongeldige datum '{}' (verwacht yyyy-MM-dd).",
                        since_arg
                    )),
                };
            }
            let limit = int_arg(args, "limit", 20).clamp(1, 100) as usize;
            let offset = int_arg(args, "offset", 0).max(0) as usize;
            let today = crate::ai::time::today_amsterdam();
            let mut years: Vec<(Option<i64>, String, String)> = Vec::new();
            let mut unavailable = false;
            if let Some(sid) = schoolyear_id {
                match resolve_schoolyear_range(client, person_id, sid).await {
                    Ok(Some((s, e, _))) => years.push((Some(sid), s, e)),
                    Ok(None) => unavailable = true,
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        }
                    }
                }
            } else if all_years {
                match fetch_schoolyears_normalized(client, person_id, "", "").await {
                    Ok(list) => {
                        for y in list {
                            let sid = y.get("id").and_then(|v| v.as_i64());
                            let s = y
                                .get("start")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let e = y
                                .get("einde")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if let Some(sid) = sid {
                                if !s.is_empty() && !e.is_empty() {
                                    years.push((Some(sid), s, e));
                                }
                            }
                        }
                    }
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        }
                    }
                }
            } else {
                match fetch_schoolyears_normalized(client, person_id, "", "").await {
                    Ok(list) => {
                        let current = list
                            .iter()
                            .find(|y| y.get("is_current").and_then(|v| v.as_bool()) == Some(true))
                            .or_else(|| list.first())
                            .cloned();
                        if let Some(y) = current {
                            if let Some(sid) = y.get("id").and_then(|v| v.as_i64()) {
                                let s = y
                                    .get("start")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let e = y
                                    .get("einde")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                if !s.is_empty() && !e.is_empty() {
                                    years.push((Some(sid), s, e));
                                }
                            }
                        }
                    }
                    Err(_) => {}
                }
            }
            let mut raw_grades: Vec<Value> = Vec::new();
            let mut source = if all_years { "all_years" } else { "schoolyear" };
            if unavailable {
                let data = serde_json::json!({
                    "hits": [], "count": 0, "total": 0, "truncated": false, "next_offset": Value::Null,
                    "searched": { "query": query, "range": { "schoolyear_id": schoolyear_id, "all_years": all_years, "years": [] }, "sources": [{ "name": "grades", "status": "skipped", "covered": false, "items": 0, "matched": 0, "reason": schoolyear_unavailable_hint() }], "skipped": [{ "source": "grades", "reason": schoolyear_unavailable_hint() }] },
                    "hint": format!("{} Probeer een ander schooljaar.", schoolyear_unavailable_hint()),
                    "meta": { "hidden_filtered": 0 },
                });
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: true,
                    data,
                    error: None,
                };
            }
            if years.is_empty() {
                source = "recent";
                raw_grades = fetch_latest_grades_simplified(client, person_id, 100, 0)
                    .await
                    .unwrap_or_default();
            } else {
                for (sid, _s, e) in &years {
                    let Some(sid) = sid else { continue };
                    let peildatum = if today.as_str() <= e.as_str() {
                        today.clone()
                    } else {
                        e.clone()
                    };
                    match fetch_grades_for_schoolyear(client, person_id, *sid, &peildatum).await {
                        Ok(mut gs) => raw_grades.append(&mut gs),
                        Err(e) => {
                            return ToolResult {
                                tool: tool_name.to_string(),
                                success: false,
                                data: Value::Null,
                                error: Some(e),
                            };
                        }
                    }
                }
            }
            let (filtered_hidden, dropped) = apply_hidden_grade_filter(raw_grades, opened_grades);
            let mut hits: Vec<Value> = Vec::new();
            for g in filtered_hidden {
                let vak = g.get("vak").and_then(|v| v.as_str()).unwrap_or("");
                let titel = g.get("titel").and_then(|v| v.as_str()).unwrap_or("");
                let cijfer_str = g.get("cijfer").and_then(|v| v.as_str()).unwrap_or("");
                let datum = date_prefix(g.get("datum").and_then(|v| v.as_str()).unwrap_or(""));
                if !vak_f.is_empty() && !fold_search_text(vak).contains(&fold_search_text(&vak_f)) {
                    continue;
                }
                if !since.is_empty() && (datum.is_empty() || datum.as_str() < since.as_str()) {
                    continue;
                }
                if min_g.is_some() || max_g.is_some() {
                    let Some(val) = crate::ai::grade_calc::parse_dutch_grade(cijfer_str) else {
                        continue;
                    };
                    if min_g.is_some_and(|m| val < m) || max_g.is_some_and(|m| val > m) {
                        continue;
                    }
                }
                let doc = format!(
                    "{} {} {}",
                    vak,
                    titel,
                    g.get("docent").and_then(|v| v.as_str()).unwrap_or("")
                );
                let score = match score_search_document(&query, &doc) {
                    Some(s) => s,
                    None => continue,
                };
                let title = if vak.is_empty() {
                    format!("Cijfer {}", cijfer_str)
                } else {
                    format!("{}: {}", vak, cijfer_str)
                };
                let mut snip_parts = vec![vak.to_string()];
                if !titel.is_empty() {
                    snip_parts.push(titel.to_string());
                }
                let snippet = make_search_snippet(&snip_parts.join(" · "), &query);
                push_hit(
                    &mut hits,
                    "grade",
                    g.get("id").unwrap_or(&Value::Null),
                    &datum,
                    &title,
                    &snippet,
                    score,
                );
            }
            let total_before = hits.len();
            let (page, total, truncated, next_offset) = paginate_hits(hits, offset, limit);
            let year_json: Vec<Value> = years
                .iter()
                .map(
                    |(sid, s, e)| serde_json::json!({ "schoolyear_id": sid, "start": s, "end": e }),
                )
                .collect();
            let mut data = serde_json::json!({
                "hits": page,
                "count": page.len(),
                "total": total,
                "truncated": truncated,
                "next_offset": next_offset,
                "searched": {
                    "query": query,
                    "range": { "schoolyear_id": schoolyear_id, "all_years": all_years, "years": year_json },
                    "sources": [{ "name": "grades", "status": if total_before == 0 { "empty" } else { "ok" }, "covered": true, "items": total_before + dropped, "matched": total_before, "hidden_filtered": dropped, "source": source }],
                    "skipped": [],
                },
                "meta": { "hidden_filtered": dropped, "source": source },
            });
            if page_is_empty(&data["hits"]) {
                let hint = if dropped > 0 {
                    "Geen zichtbare cijfers: verborgen cijfers worden niet getoond.".to_string()
                } else if schoolyear_id.is_some() || all_years || !years.is_empty() {
                    "Geen cijfers gevonden in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar.".to_string()
                } else {
                    "Geen cijfers gevonden; probeer een ruimer datumbereik / ander schooljaar."
                        .to_string()
                };
                data["hint"] = Value::String(hint);
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data,
                error: None,
            }
        }
        "search_messages" => {
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if query.is_empty() {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("query is verplicht.".to_string()),
                };
            }
            let folder = args
                .get("folder")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let from = date_prefix(args.get("from").and_then(|v| v.as_str()).unwrap_or(""));
            let to = date_prefix(args.get("to").and_then(|v| v.as_str()).unwrap_or(""));
            let limit = int_arg(args, "limit", 20).clamp(1, 100) as usize;
            let offset = int_arg(args, "offset", 0).max(0) as usize;
            let (items, folder_name) = match fetch_messages_for_search(
                client,
                person_id,
                folder.as_deref(),
                100,
                Some(&query),
            )
            .await
            {
                Ok(x) => x,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let mut hits: Vec<Value> = Vec::new();
            for m in &items {
                let datum = m.get("datum").and_then(|v| v.as_str()).unwrap_or("");
                let d = date_prefix(datum);
                if !from.is_empty() && (d.is_empty() || d.as_str() < from.as_str()) {
                    continue;
                }
                if !to.is_empty() && (d.is_empty() || d.as_str() > to.as_str()) {
                    continue;
                }
                let onderwerp = m.get("onderwerp").and_then(|v| v.as_str()).unwrap_or("");
                let afzender = m.get("afzender").and_then(|v| v.as_str()).unwrap_or("");
                let doc = format!("{} {}", onderwerp, afzender);
                let score = score_search_document(&query, &doc).unwrap_or(0.5);
                let title = if onderwerp.trim().is_empty() {
                    "(geen onderwerp)"
                } else {
                    onderwerp
                };
                let snippet = make_search_snippet(&format!("Van: {}", afzender), &query);
                push_hit(
                    &mut hits,
                    "message",
                    m.get("id").unwrap_or(&Value::Null),
                    &d,
                    title,
                    &snippet,
                    score,
                );
            }
            let total_before = hits.len();
            let (page, total, truncated, next_offset) = paginate_hits(hits, offset, limit);
            let mut data = serde_json::json!({
                "hits": page,
                "count": page.len(),
                "total": total,
                "truncated": truncated,
                "next_offset": next_offset,
                "searched": {
                    "query": query,
                    "folder": folder_name,
                    "from": if from.is_empty() { Value::Null } else { Value::String(from.clone()) },
                    "to": if to.is_empty() { Value::Null } else { Value::String(to.clone()) },
                    "sources": [{ "name": "messages", "status": if total_before == 0 { "empty" } else { "ok" }, "covered": true, "server_side_search": true, "param": "trefwoorden", "top": 100, "items": items.len(), "matched": total_before, "note": "Magister zoekt server-side via trefwoorden; resultaten zijn de 100 meest recente treffers in deze map." }],
                    "skipped": [],
                },
                "meta": { "folder": folder_name },
            });
            if page_is_empty(&data["hits"]) {
                data["hint"] = Value::String("Geen berichten gevonden; probeer een ruimer datumbereik / ander schooljaar of een andere map.".to_string());
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data,
                error: None,
            }
        }
        "search_everything" => {
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if query.is_empty() {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("query is verplicht.".to_string()),
                };
            }
            let all_sources = [
                "calendar",
                "assignments",
                "grades",
                "messages",
                "notes",
                "studiewijzers",
                "bronnen",
                "leermiddelen",
            ];
            let requested: Vec<String> = match args.get("scopes").and_then(|v| v.as_array()) {
                Some(arr) => arr
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(str::to_string)
                    .filter(|s| all_sources.contains(&s.as_str()))
                    .collect(),
                None => all_sources.iter().map(|s| s.to_string()).collect(),
            };
            let internal_skipped: Vec<Value> = args
                .get("_skipped_sources")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let limit = int_arg(args, "limit", 20).clamp(1, 100) as usize;
            let offset = int_arg(args, "offset", 0).max(0) as usize;
            let today = crate::ai::time::today_amsterdam();
            let win = crate::ai::time::context_window(&today);
            let schoolyear_id = args
                .get("schoolyear_id")
                .and_then(|v| v.as_i64())
                .filter(|v| *v != 0);
            let start_arg = args.get("start").and_then(|v| v.as_str()).unwrap_or("");
            let end_arg = args.get("end").and_then(|v| v.as_str()).unwrap_or("");
            let mut range_start = win.start.clone();
            let mut range_end = win.end.clone();
            let mut range_label = "3-weken-venster";
            let mut range_sid: Option<i64> = None;
            let mut schoolyear_unavailable = false;
            if let Some(sid) = schoolyear_id {
                match resolve_schoolyear_range(client, person_id, sid).await {
                    Ok(Some((s, e, _))) => {
                        range_start = s;
                        range_end = e;
                        range_sid = Some(sid);
                        range_label = "schoolyear";
                    }
                    Ok(None) => {
                        schoolyear_unavailable = true;
                        range_label = "schoolyear_unavailable";
                    }
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        }
                    }
                }
            } else if !start_arg.trim().is_empty() || !end_arg.trim().is_empty() {
                let s = if start_arg.trim().is_empty() {
                    win.start.clone()
                } else {
                    date_prefix(start_arg)
                };
                let e = if end_arg.trim().is_empty() {
                    win.end.clone()
                } else {
                    date_prefix(end_arg)
                };
                if !crate::ai::time::is_valid_date_str(&s)
                    || !crate::ai::time::is_valid_date_str(&e)
                    || e < s
                {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(
                            "Ongeldig datumbereik (verwacht yyyy-MM-dd, eind >= start)."
                                .to_string(),
                        ),
                    };
                }
                range_start = s;
                range_end = e;
                range_label = "explicit";
            } else {
                if let Ok(list) = fetch_schoolyears_normalized(client, person_id, "", "").await {
                    if let Some(y) = list
                        .iter()
                        .find(|y| y.get("is_current").and_then(|v| v.as_bool()) == Some(true))
                    {
                        if let (Some(s), Some(e)) = (
                            y.get("start").and_then(|v| v.as_str()),
                            y.get("einde").and_then(|v| v.as_str()),
                        ) {
                            if !s.is_empty() && !e.is_empty() {
                                range_start = s.to_string();
                                range_end = e.to_string();
                                range_sid = y.get("id").and_then(|v| v.as_i64());
                                range_label = "current_schoolyear";
                            }
                        }
                    }
                }
            }
            let mut hits: Vec<Value> = Vec::new();
            let mut sources_info: Vec<Value> = Vec::new();
            let mut skipped: Vec<Value> = Vec::new();
            let mut skipped_names: HashSet<String> = HashSet::new();
            let mut cover = |name: &str,
                             status: &str,
                             items: usize,
                             matched: usize,
                             extra: Value|
             -> Value {
                let mut v = serde_json::json!({ "name": name, "status": status, "covered": status != "skipped" && status != "error", "items": items, "matched": matched });
                if let Some(obj) = extra.as_object() {
                    if let Some(m) = v.as_object_mut() {
                        for (k, val) in obj {
                            m.insert(k.clone(), val.clone());
                        }
                    }
                }
                v
            };
            for entry in &internal_skipped {
                let src = entry.get("source").and_then(|v| v.as_str()).unwrap_or("");
                let reason = entry
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("overgeslagen");
                if !src.is_empty() && skipped_names.insert(src.to_string()) {
                    skipped.push(serde_json::json!({ "source": src, "reason": reason }));
                    sources_info.push(cover(
                        src,
                        "skipped",
                        0,
                        0,
                        serde_json::json!({ "reason": reason }),
                    ));
                }
            }
            for src in &requested {
                if skipped_names.contains(src) {
                    continue;
                }
                if schoolyear_unavailable
                    && matches!(src.as_str(), "calendar" | "assignments" | "grades")
                {
                    let reason = schoolyear_unavailable_hint();
                    skipped.push(serde_json::json!({ "source": src, "reason": reason }));
                    sources_info.push(cover(
                        src,
                        "skipped",
                        0,
                        0,
                        serde_json::json!({ "reason": reason }),
                    ));
                    continue;
                }
                match src.as_str() {
                    "calendar" => {
                        match fetch_calendar_chunks(client, person_id, &range_start, &range_end)
                            .await
                        {
                            Ok(fetch) => {
                                let before = hits.len();
                                for raw in &fetch.items {
                                    let doc = raw_calendar_doc(raw);
                                    let Some(score) = score_search_document(&query, &doc) else {
                                        continue;
                                    };
                                    let (vak, _l, _dr, _doc) = raw_calendar_fields(raw);
                                    let oms = raw
                                        .get("Omschrijving")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    let title = if !oms.trim().is_empty() {
                                        oms.to_string()
                                    } else if !vak.is_empty() {
                                        vak.clone()
                                    } else {
                                        "Agenda".to_string()
                                    };
                                    let inhoud =
                                        raw.get("Inhoud").and_then(|v| v.as_str()).unwrap_or("");
                                    let snippet = make_search_snippet(
                                        if !inhoud.trim().is_empty() {
                                            inhoud
                                        } else {
                                            oms
                                        },
                                        &query,
                                    );
                                    push_hit(
                                        &mut hits,
                                        "calendar",
                                        raw.get("Id").unwrap_or(&Value::Null),
                                        &raw_calendar_date(raw),
                                        &title,
                                        &snippet,
                                        score,
                                    );
                                }
                                let matched = hits.len() - before;
                                sources_info.push(cover(
                                    "calendar",
                                    if matched == 0 { "empty" } else { "ok" },
                                    fetch.items.len(),
                                    matched,
                                    serde_json::json!({ "chunks": fetch.chunks }),
                                ));
                            }
                            Err(e) => {
                                sources_info.push(cover(
                                    "calendar",
                                    "error",
                                    0,
                                    0,
                                    serde_json::json!({ "reason": e }),
                                ));
                                skipped
                                    .push(serde_json::json!({ "source": "calendar", "reason": e }));
                            }
                        }
                    }
                    "assignments" => match fetch_assignments_simplified(
                        client,
                        person_id,
                        &range_start,
                        &range_end,
                    )
                    .await
                    {
                        Ok(items) => {
                            let before = hits.len();
                            for a in &items {
                                let doc = format!(
                                    "{} {} {}",
                                    a.get("titel").and_then(|v| v.as_str()).unwrap_or(""),
                                    a.get("vak").and_then(|v| v.as_str()).unwrap_or(""),
                                    a.get("omschrijving").and_then(|v| v.as_str()).unwrap_or("")
                                );
                                let Some(score) = score_search_document(&query, &doc) else {
                                    continue;
                                };
                                let title = a
                                    .get("titel")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Opdracht");
                                let snippet = make_search_snippet(
                                    a.get("omschrijving")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or(title),
                                    &query,
                                );
                                let date = date_prefix(
                                    a.get("inleveren_voor")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or(""),
                                );
                                push_hit(
                                    &mut hits,
                                    "assignment",
                                    a.get("id").unwrap_or(&Value::Null),
                                    &date,
                                    title,
                                    &snippet,
                                    score,
                                );
                            }
                            let matched = hits.len() - before;
                            sources_info.push(cover(
                                "assignments",
                                if matched == 0 { "empty" } else { "ok" },
                                items.len(),
                                matched,
                                serde_json::json!({}),
                            ));
                        }
                        Err(e) => {
                            sources_info.push(cover(
                                "assignments",
                                "error",
                                0,
                                0,
                                serde_json::json!({ "reason": e }),
                            ));
                            skipped
                                .push(serde_json::json!({ "source": "assignments", "reason": e }));
                        }
                    },
                    "grades" => {
                        let mut raw_grades = Vec::new();
                        let mut fetched = false;
                        if let Some(sid) = range_sid {
                            let peildatum = if today.as_str() <= range_end.as_str() {
                                today.clone()
                            } else {
                                range_end.clone()
                            };
                            if let Ok(mut gs) =
                                fetch_grades_for_schoolyear(client, person_id, sid, &peildatum)
                                    .await
                            {
                                raw_grades.append(&mut gs);
                                fetched = true;
                            }
                        }
                        if !fetched {
                            if let Ok(gs) =
                                fetch_latest_grades_simplified(client, person_id, 100, 0).await
                            {
                                raw_grades = gs;
                            }
                        }
                        let (kept, dropped) = apply_hidden_grade_filter(raw_grades, opened_grades);
                        let before = hits.len();
                        for g in kept {
                            let vak = g.get("vak").and_then(|v| v.as_str()).unwrap_or("");
                            let titel = g.get("titel").and_then(|v| v.as_str()).unwrap_or("");
                            let datum =
                                date_prefix(g.get("datum").and_then(|v| v.as_str()).unwrap_or(""));
                            if range_label != "current_schoolyear"
                                && range_label != "schoolyear"
                                && !datum.is_empty()
                            {
                                if datum.as_str() < range_start.as_str()
                                    || datum.as_str() > range_end.as_str()
                                {
                                    continue;
                                }
                            }
                            let doc = format!("{} {}", vak, titel);
                            let Some(score) = score_search_document(&query, &doc) else {
                                continue;
                            };
                            let cijfer_str = g.get("cijfer").and_then(|v| v.as_str()).unwrap_or("");
                            let title = format!("{}: {}", vak, cijfer_str);
                            let snippet =
                                make_search_snippet(&format!("{} {}", vak, titel), &query);
                            push_hit(
                                &mut hits,
                                "grade",
                                g.get("id").unwrap_or(&Value::Null),
                                &datum,
                                &title,
                                &snippet,
                                score,
                            );
                        }
                        let matched = hits.len() - before;
                        sources_info.push(cover(
                            "grades",
                            if matched == 0 { "empty" } else { "ok" },
                            matched + dropped,
                            matched,
                            serde_json::json!({ "hidden_filtered": dropped }),
                        ));
                    }
                    "messages" => {
                        match fetch_messages_for_search(client, person_id, None, 100, Some(&query))
                            .await
                        {
                            Ok((items, folder_name)) => {
                                let before = hits.len();
                                for m in &items {
                                    let onderwerp =
                                        m.get("onderwerp").and_then(|v| v.as_str()).unwrap_or("");
                                    let afzender =
                                        m.get("afzender").and_then(|v| v.as_str()).unwrap_or("");
                                    let score = score_search_document(
                                        &query,
                                        &format!("{} {}", onderwerp, afzender),
                                    )
                                    .unwrap_or(0.5);
                                    let datum = date_prefix(
                                        m.get("datum").and_then(|v| v.as_str()).unwrap_or(""),
                                    );
                                    push_hit(
                                        &mut hits,
                                        "message",
                                        m.get("id").unwrap_or(&Value::Null),
                                        &datum,
                                        if onderwerp.trim().is_empty() {
                                            "(geen onderwerp)"
                                        } else {
                                            onderwerp
                                        },
                                        &make_search_snippet(&format!("Van: {}", afzender), &query),
                                        score,
                                    );
                                }
                                let matched = hits.len() - before;
                                sources_info.push(cover("messages", if matched == 0 { "empty" } else { "ok" }, items.len(), matched, serde_json::json!({ "folder": folder_name, "server_side_search": true, "param": "trefwoorden", "top": 100 })));
                            }
                            Err(e) => {
                                sources_info.push(cover(
                                    "messages",
                                    "error",
                                    0,
                                    0,
                                    serde_json::json!({ "reason": e }),
                                ));
                                skipped
                                    .push(serde_json::json!({ "source": "messages", "reason": e }));
                            }
                        }
                    }
                    "notes" => {
                        let notes_content = args
                            .get("_notes_content")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if notes_content.trim().is_empty() {
                            let reason = "notities zijn niet beschikbaar in deze omgeving";
                            skipped
                                .push(serde_json::json!({ "source": "notes", "reason": reason }));
                            sources_info.push(cover(
                                "notes",
                                "skipped",
                                0,
                                0,
                                serde_json::json!({ "reason": reason }),
                            ));
                        } else {
                            let before = hits.len();
                            let notes_date = date_prefix(
                                args.get("_notes_updated_at")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or(""),
                            );
                            for (idx, line) in notes_content.lines().enumerate() {
                                let line = line
                                    .trim()
                                    .trim_start_matches('#')
                                    .trim_start_matches('-')
                                    .trim();
                                if line.is_empty() {
                                    continue;
                                }
                                let Some(score) = score_search_document(&query, line) else {
                                    continue;
                                };
                                let snippet = make_search_snippet(line, &query);
                                let title: String = line.chars().take(60).collect();
                                push_hit(
                                    &mut hits,
                                    "note",
                                    &serde_json::json!(format!("note:{}", idx)),
                                    &notes_date,
                                    &title,
                                    &snippet,
                                    score,
                                );
                            }
                            let matched = hits.len() - before;
                            sources_info.push(cover(
                                "notes",
                                if matched == 0 { "empty" } else { "ok" },
                                1,
                                matched,
                                serde_json::json!({}),
                            ));
                        }
                    }
                    "studiewijzers" => match client
                        .get(&format!(
                            "leerlingen/{}/studiewijzers?peildatum={}",
                            person_id, today
                        ))
                        .await
                    {
                        Ok(data) => {
                            let items = data
                                .get("Items")
                                .or_else(|| data.get("items"))
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            let before = hits.len();
                            for it in &items {
                                let title = it
                                    .get("Titel")
                                    .or_else(|| it.get("Naam"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                let doc = format!(
                                    "{} {}",
                                    title,
                                    it.get("Omschrijving")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                );
                                let Some(score) = score_search_document(&query, &doc) else {
                                    continue;
                                };
                                let date = date_prefix(
                                    it.get("Van").and_then(|v| v.as_str()).unwrap_or(""),
                                );
                                push_hit(
                                    &mut hits,
                                    "studiewijzer",
                                    it.get("Id").unwrap_or(&Value::Null),
                                    &date,
                                    title,
                                    &make_search_snippet(&doc, &query),
                                    score,
                                );
                            }
                            let matched = hits.len() - before;
                            sources_info.push(cover(
                                "studiewijzers",
                                if matched == 0 { "empty" } else { "ok" },
                                items.len(),
                                matched,
                                serde_json::json!({}),
                            ));
                        }
                        Err(e) => {
                            let err = e.to_string();
                            sources_info.push(cover(
                                "studiewijzers",
                                "error",
                                0,
                                0,
                                serde_json::json!({ "reason": err }),
                            ));
                            skipped.push(
                                serde_json::json!({ "source": "studiewijzers", "reason": err }),
                            );
                        }
                    },
                    "bronnen" => match client
                        .get(&format!("personen/{}/bronnen?soort=0", person_id))
                        .await
                    {
                        Ok(data) => {
                            let items = data
                                .get("Items")
                                .or_else(|| data.get("items"))
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            let before = hits.len();
                            for it in &items {
                                let title = it.get("Naam").and_then(|v| v.as_str()).unwrap_or("");
                                let doc = format!(
                                    "{} {}",
                                    title,
                                    it.get("Url")
                                        .or_else(|| it.get("ContentType"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                );
                                let Some(score) = score_search_document(&query, &doc) else {
                                    continue;
                                };
                                push_hit(
                                    &mut hits,
                                    "bron",
                                    it.get("Id").unwrap_or(&Value::Null),
                                    &date_prefix(
                                        it.get("Datum").and_then(|v| v.as_str()).unwrap_or(""),
                                    ),
                                    title,
                                    &make_search_snippet(&doc, &query),
                                    score,
                                );
                            }
                            let matched = hits.len() - before;
                            sources_info.push(cover(
                                "bronnen",
                                if matched == 0 { "empty" } else { "ok" },
                                items.len(),
                                matched,
                                serde_json::json!({}),
                            ));
                        }
                        Err(e) => {
                            let err = e.to_string();
                            sources_info.push(cover(
                                "bronnen",
                                "error",
                                0,
                                0,
                                serde_json::json!({ "reason": err }),
                            ));
                            skipped.push(serde_json::json!({ "source": "bronnen", "reason": err }));
                        }
                    },
                    "leermiddelen" => match client
                        .get(&format!("personen/{}/lesmateriaal", person_id))
                        .await
                    {
                        Ok(data) => {
                            let items = data
                                .get("Items")
                                .or_else(|| data.get("items"))
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            let before = hits.len();
                            for it in &items {
                                let title = it.get("Titel").and_then(|v| v.as_str()).unwrap_or("");
                                let vak = it
                                    .get("Vak")
                                    .and_then(|v| v.get("Omschrijving"))
                                    .and_then(|v| v.as_str())
                                    .or_else(|| it.get("VakNaam").and_then(|v| v.as_str()))
                                    .unwrap_or("");
                                let doc = format!("{} {}", title, vak);
                                let Some(score) = score_search_document(&query, &doc) else {
                                    continue;
                                };
                                push_hit(
                                    &mut hits,
                                    "leermiddel",
                                    it.get("Id").unwrap_or(&Value::Null),
                                    "",
                                    title,
                                    &make_search_snippet(&doc, &query),
                                    score,
                                );
                            }
                            let matched = hits.len() - before;
                            sources_info.push(cover(
                                "leermiddelen",
                                if matched == 0 { "empty" } else { "ok" },
                                items.len(),
                                matched,
                                serde_json::json!({}),
                            ));
                        }
                        Err(e) => {
                            let err = e.to_string();
                            sources_info.push(cover(
                                "leermiddelen",
                                "error",
                                0,
                                0,
                                serde_json::json!({ "reason": err }),
                            ));
                            skipped.push(
                                serde_json::json!({ "source": "leermiddelen", "reason": err }),
                            );
                        }
                    },
                    _ => {}
                }
            }
            let total_before = hits.len();
            let (page, total, truncated, next_offset) = paginate_hits(hits, offset, limit);
            let mut data = serde_json::json!({
                "hits": page,
                "count": page.len(),
                "total": total,
                "truncated": truncated,
                "next_offset": next_offset,
                "searched": {
                    "query": query,
                    "range": { "start": range_start, "end": range_end, "schoolyear_id": schoolyear_id, "label": range_label },
                    "sources": sources_info,
                    "skipped": skipped,
                },
                "meta": { "range": { "start": range_start, "end": range_end }, "range_label": range_label },
            });
            if page_is_empty(&data["hits"]) {
                let hint = if schoolyear_unavailable {
                    format!("Geen resultaten gevonden. {} Probeer een ruimer datumbereik / ander schooljaar.", schoolyear_unavailable_hint())
                } else if !skipped.is_empty() {
                    "Geen resultaten in de doorzochte bronnen. Sommige bronnen zijn overgeslagen (zie searched.skipped); probeer een ruimer datumbereik / ander schooljaar.".to_string()
                } else {
                    "Geen resultaten gevonden; probeer een ruimer datumbereik / ander schooljaar."
                        .to_string()
                };
                data["hint"] = Value::String(hint);
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data,
                error: None,
            }
        }
        "get_day_overview"
        | "get_week_overview"
        | "find_upcoming_tests"
        | "get_unfinished_homework"
        | "list_subjects"
        | "list_teachers" => {
            execute_overview_tool(
                client,
                tool_name,
                args,
                person_id,
                &[],
                &crate::ai::schedule::ScheduleSettings::default(),
                opened_grades,
            )
            .await
        }
        "get_current_time" => ToolResult {
            tool: tool_name.to_string(),
            success: true,
            data: crate::ai::time::current_time_json(),
            error: None,
        },
        "get_server_info" => {
            let now = crate::ai::time::now_amsterdam();
            let iso = now.iso.clone();
            let utc_offset = now.utc_offset.clone();
            let person = match client.get(&format!("personen/{}", person_id)).await {
                Ok(profile) => person_from_profile(person_id, Some(&profile)),
                Err(_) => person_from_profile(person_id, None),
            };
            let today = crate::ai::time::today_amsterdam();
            let current_schoolyear = match client
                .get(&format!(
                    "leerlingen/{}/aanmeldingen?begin=2013-01-01&einde={}",
                    person_id, today
                ))
                .await
            {
                Ok(data) => pick_current_schoolyear(&data, &today),
                Err(_) => Value::Null,
            };
            let scopes: Vec<&str> = crate::mcp::Scope::ALL.iter().map(|s| s.as_str()).collect();
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "app_version": env!("CARGO_PKG_VERSION"),
                    "tz": now.tz,
                    "now": iso,
                    "utc_offset": utc_offset,
                    "person": person,
                    "current_schoolyear": current_schoolyear,
                    "scopes_granted": scopes,
                    "write_enabled": true,
                    "tool_count": crate::ai::spec::tool_specs().len(),
                    "limits": server_limits(),
                }),
                error: None,
            }
        }
        "get_today_summary" => {
            let today = crate::ai::time::today_amsterdam();
            let next_week = crate::ai::time::add_days(&today, 7);

            let mut summary = serde_json::Map::new();

            if let Ok(events) = client
                .get(&format!(
                    "personen/{}/afspraken?tot={}&van={}",
                    person_id, today, today
                ))
                .await
            {
                let mut items = events.get("Items").cloned().unwrap_or(Value::Array(vec![]));
                // Privacy: redact teacher names in today's lessons
                if let Some(arr) = items.as_array_mut() {
                    arr.retain(|item| {
                        item.get("Omschrijving").and_then(|v| v.as_str()) != Some("Friday Sync")
                    });
                    for item in arr.iter_mut() {
                        normalize_event_times_in_place(item);
                        if let Some(docenten) =
                            item.get("Docenten").and_then(|v| v.as_array()).cloned()
                        {
                            if let Some(obj) = item.as_object_mut() {
                                obj.insert(
                                    "Docenten".to_string(),
                                    redact_docenten_array(Some(&docenten)),
                                );
                            }
                        }
                    }
                }
                summary.insert("vandaag_lessen".to_string(), items);
            }

            if let Ok(grades) = client
                .get(&format!(
                    "personen/{}/cijfers/laatste?top=5&skip=0",
                    person_id
                ))
                .await
            {
                let mut items = grades.get("Items").cloned().unwrap_or(Value::Array(vec![]));
                if let (Some(set), Some(arr)) = (opened_grades, items.as_array_mut()) {
                    arr.retain(|item| grade_id_from_raw(item).is_some_and(|id| set.contains(&id)));
                }
                // Privacy: redact teacher names in grades (string field)
                if let Some(arr) = items.as_array_mut() {
                    for item in arr.iter_mut() {
                        if let Some(name) = item
                            .get("Docent")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                        {
                            let redacted = redact_teacher_name_str(&name);
                            if let Some(obj) = item.as_object_mut() {
                                obj.insert("Docent".to_string(), Value::String(redacted));
                            }
                        }
                    }
                }
                summary.insert("recente_cijfers".to_string(), items);
            }

            if let Ok(assignments) = client
                .get(&format!(
                    "personen/{}/opdrachten?van={}&tot={}",
                    person_id, today, next_week
                ))
                .await
            {
                let mut items = assignments
                    .get("Items")
                    .cloned()
                    .unwrap_or(Value::Array(vec![]));
                if let Some(arr) = items.as_array_mut() {
                    for item in arr.iter_mut() {
                        if let Some(docenten) =
                            item.get("Docenten").and_then(|v| v.as_array()).cloned()
                        {
                            if let Some(obj) = item.as_object_mut() {
                                obj.insert(
                                    "Docenten".to_string(),
                                    redact_docenten_array(Some(&docenten)),
                                );
                            }
                        }
                    }
                }
                summary.insert("aankomende_opdrachten".to_string(), items);
            }

            if let Ok(folders) = client.get("berichten/mappen/alle").await {
                let unread = folders
                    .get("Items")
                    .or_else(|| folders.get("items"))
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|f| {
                                f.get("aantalOngelezen")
                                    .or_else(|| f.get("AantalOngelezen"))
                                    .or_else(|| f.get("aantal_ongelezen"))
                                    .and_then(|v| v.as_i64())
                            })
                            .sum::<i64>()
                    })
                    .unwrap_or(0);
                summary.insert(
                    "ongelezen_berichten".to_string(),
                    Value::Number(unread.into()),
                );
            }

            if let Ok(absences) = client
                .get(&format!(
                    "personen/{}/absenties?tot={}&van={}",
                    person_id, today, today
                ))
                .await
            {
                let items = absences
                    .get("Items")
                    .cloned()
                    .unwrap_or(Value::Array(vec![]));
                summary.insert("vandaag_absenties".to_string(), items);
            }

            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::Value::Object(summary),
                error: None,
            }
        }

        // Write tool: never send directly. Stage the message for explicit user
        // confirmation; the real POST only happens via confirm_pending_action.
        "send_message" => {
            let subject = args
                .get("subject")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let body = args
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let recipients: Vec<Value> = args
                .get("recipients")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            if subject.trim().is_empty() || body.trim().is_empty() || recipients.is_empty() {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Bericht ontbreekt: onderwerp, inhoud en minstens één ontvanger zijn verplicht.".to_string()),
                };
            }

            let action_id = generate_action_id();
            let action = PendingAction {
                action_type: "send_message".to_string(),
                args: args.clone(),
                created_at: now_secs(),
            };
            if let Ok(mut store) = pending_actions.lock() {
                store.insert(action_id.clone(), action);
            }

            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "status": "pending_user_confirmation",
                    "action_id": action_id,
                    "action_type": "send_message",
                    "recipients": recipients,
                    "subject": subject,
                    "body": body,
                    "message": format!(
                        "Het bericht '{}' is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS verzonden. Vertel de gebruiker dat het bericht klaarstaat en dat hij/zij het expliciet moet bevestigen voordat het daadwerkelijk wordt verstuurd.",
                        subject
                    )
                }),
                error: None,
            }
        }

        // Write tool: never mark directly. Stage the action for explicit user
        // confirmation; the real PUT only happens via confirm_pending_action.
        "mark_messages_read" => {
            let message_ids = args
                .get("message_ids")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_i64()).collect::<Vec<i64>>())
                .unwrap_or_default();

            if message_ids.is_empty() {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Geen geldige bericht-ID's opgegeven.".to_string()),
                };
            }

            let action_id = generate_action_id();
            let action = PendingAction {
                action_type: "mark_messages_read".to_string(),
                args: args.clone(),
                created_at: now_secs(),
            };
            if let Ok(mut store) = pending_actions.lock() {
                store.insert(action_id.clone(), action);
            }

            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "status": "pending_user_confirmation",
                    "action_id": action_id,
                    "action_type": "mark_messages_read",
                    "message_ids": message_ids,
                    "message": "De berichten zijn klaargezet om als gelezen te markeren en wachten op bevestiging door de gebruiker. Er is nog NIETS gemarkeerd. Vertel de gebruiker dat er bevestiging nodig is."
                }),
                error: None,
            }
        }

        "get_assignment_detail" => {
            let assignment_id = args
                .get("assignment_id")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);

            match client
                .get(&format!(
                    "personen/{}/opdrachten/{}",
                    person_id, assignment_id
                ))
                .await
            {
                Ok(data) => {
                    let docenten_raw = data.get("Docenten").and_then(|v| v.as_array()).cloned();
                    let redacted_docenten = redact_docenten_array(docenten_raw.as_ref());
                    let simplified = serde_json::json!({
                        "id": data.get("Id"),
                        "titel": data.get("Titel"),
                        "vak": data.get("Vak"),
                        "inleveren_voor": data.get("InleverenVoor"),
                        "ingeleverd_op": data.get("IngeleverdOp"),
                        "omschrijving": data.get("Omschrijving"),
                        "bijlagen": data.get("Bijlagen").and_then(|b| b.as_array()).map(|arr| {
                            arr.iter().map(|a| serde_json::json!({
                                "id": a.get("Id"),
                                "naam": a.get("Naam"),
                                "url": a.get("Url"),
                                "grootte": a.get("Grootte"),
                                "content_type": a.get("ContentType"),
                            })).collect::<Vec<_>>()
                        }),
                        "docenten": redacted_docenten,
                        "beoordeling": data.get("Beoordeling"),
                        "beoordeeld_op": data.get("BeoordeeldOp"),
                        "status_laatste_opdracht_versie": data.get("StatusLaatsteOpdrachtVersie"),
                    });
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: simplified,
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }

        "list_files" => {
            let scope = args
                .get("scope")
                .and_then(|v| v.as_str())
                .unwrap_or("all")
                .to_string();
            let scope = match scope.as_str() {
                "assignment" | "message" | "lesson" => scope,
                _ => "all".to_string(),
            };
            let subject_filter = args
                .get("subject")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty());
            let start_arg = args.get("start").and_then(|v| v.as_str()).unwrap_or("");
            let end_arg = args.get("end").and_then(|v| v.as_str()).unwrap_or("");
            let start_arg = start_arg.get(0..10).unwrap_or(start_arg);
            let end_arg = end_arg.get(0..10).unwrap_or(end_arg);
            let range = match resolve_calendar_range(
                start_arg,
                end_arg,
                &crate::ai::time::today_amsterdam(),
            ) {
                Ok(r) => r,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let subject_matches = |subject: &Option<String>| -> bool {
                match (&subject_filter, subject) {
                    (None, _) => true,
                    (Some(f), Some(s)) => s.to_lowercase().contains(f),
                    (Some(_), None) => false,
                }
            };
            let mut files: Vec<Value> = Vec::new();

            // Assignments: raw list Bijlagen first, detail fallback per item.
            if scope == "all" || scope == "assignment" {
                if let Ok(data) = client
                    .get(&format!(
                        "personen/{}/opdrachten?van={}&tot={}",
                        person_id, range.start, range.effective_end
                    ))
                    .await
                {
                    let items = data.get("Items").cloned().unwrap_or(Value::Array(vec![]));
                    if let Some(arr) = items.as_array() {
                        for item in arr {
                            let aid = item.get("Id").and_then(|v| v.as_i64()).unwrap_or(0);
                            if aid == 0 {
                                continue;
                            }
                            let raw_bijlagen = item
                                .get("Bijlagen")
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            // Detail fetch only when the list omits Bijlagen.
                            let detail = if raw_bijlagen.is_empty() {
                                client
                                    .get(&format!("personen/{}/opdrachten/{}", person_id, aid))
                                    .await
                                    .ok()
                            } else {
                                None
                            };
                            let src = detail.as_ref().unwrap_or(item);
                            let vak = subject_name(src.get("Vak").or_else(|| item.get("Vak")));
                            if !subject_matches(&vak) {
                                continue;
                            }
                            let titel = src
                                .get("Titel")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            let due = src
                                .get("InleverenVoor")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            let bijlagen = src
                                .get("Bijlagen")
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            for (idx, b) in bijlagen.iter().enumerate() {
                                harvest_bijlage(
                                    &mut files,
                                    "assignment",
                                    aid.to_string(),
                                    b,
                                    idx,
                                    vak.clone(),
                                    titel.clone(),
                                    due.clone(),
                                    None,
                                );
                            }
                        }
                    }
                }
            }

            // Messages: default folder, top 10, content fetch for details.
            if scope == "all" || scope == "message" {
                if let Ok(link) = inbox_message_link(client, person_id).await {
                    if let Ok(msgs) = client
                        .get(&format!(
                            "{}/berichten?top=10",
                            link.trim_start_matches('/')
                        ))
                        .await
                    {
                        let items = msgs
                            .get("Items")
                            .or_else(|| msgs.get("items"))
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default();
                        for item in items.iter().take(10) {
                            let mid = item
                                .get("Id")
                                .or_else(|| item.get("id"))
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0);
                            if mid == 0 {
                                continue;
                            }
                            let raw_bijlagen = item
                                .get("Bijlagen")
                                .or_else(|| item.get("bijlagen"))
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            let detail = if raw_bijlagen.is_empty() {
                                client.get(&format!("berichten/{}", mid)).await.ok()
                            } else {
                                None
                            };
                            let src = detail.as_ref().unwrap_or(item);
                            let bijlagen = src
                                .get("Bijlagen")
                                .or_else(|| src.get("bijlagen"))
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            if bijlagen.is_empty() {
                                continue;
                            }
                            // Messages carry no subject; a subject filter excludes them.
                            if subject_filter.is_some() {
                                continue;
                            }
                            let title = src
                                .get("Onderwerp")
                                .or_else(|| src.get("onderwerp"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            let date = src
                                .get("DatumVerzonden")
                                .or_else(|| src.get("verzondenOp"))
                                .or_else(|| src.get("VerzondenOp"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            for (idx, b) in bijlagen.iter().enumerate() {
                                harvest_bijlage(
                                    &mut files,
                                    "message",
                                    mid.to_string(),
                                    b,
                                    idx,
                                    None,
                                    title.clone(),
                                    None,
                                    date.clone(),
                                );
                            }
                        }
                    }
                }
            }

            // Lessons: raw agenda items carry their Bijlagen directly.
            if scope == "all" || scope == "lesson" {
                if let Ok(data) = client
                    .get(&format!(
                        "personen/{}/afspraken?tot={}&van={}",
                        person_id, range.effective_end, range.start
                    ))
                    .await
                {
                    let items = data.get("Items").cloned().unwrap_or(Value::Array(vec![]));
                    if let Some(arr) = items.as_array() {
                        for item in arr {
                            let bijlagen = item
                                .get("Bijlagen")
                                .or_else(|| item.get("bijlagen"))
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            if bijlagen.is_empty() {
                                continue;
                            }
                            let eid = item.get("Id").and_then(|v| v.as_i64()).unwrap_or(0);
                            let vak = item
                                .get("Vakken")
                                .and_then(|v| v.as_array())
                                .and_then(|a| a.first())
                                .and_then(|v| v.get("Naam"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            if !subject_matches(&vak) {
                                continue;
                            }
                            let title = item
                                .get("Omschrijving")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            let date = item
                                .get("Start")
                                .and_then(|v| v.as_str())
                                .map(|s| s.get(0..10).unwrap_or(s).to_string());
                            for (idx, b) in bijlagen.iter().enumerate() {
                                harvest_bijlage(
                                    &mut files,
                                    "lesson",
                                    eid.to_string(),
                                    b,
                                    idx,
                                    vak.clone(),
                                    title.clone(),
                                    None,
                                    date.clone(),
                                );
                            }
                        }
                    }
                }
            }

            let total = files.len();
            let truncated = total > 100;
            if truncated {
                files.truncate(100);
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "files": files,
                    "count": files.len(),
                    "total": total,
                    "truncated": truncated,
                    "scope": scope,
                    "window_default": { "start": range.window_start, "end": range.window_end },
                }),
                error: None,
            }
        }

        "read_attachment_text" => {
            use crate::ai::attachment_reader as ar;
            let file_id = args.get("file_id").and_then(|v| v.as_str()).unwrap_or("");
            let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let filename = args
                .get("filename")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let offset = args
                .get("offset")
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
                .max(0) as usize;
            let max_chars = args
                .get("max_chars")
                .and_then(|v| v.as_i64())
                .unwrap_or(ar::DEFAULT_PAGE_CHARS as i64)
                .clamp(1, ar::DEFAULT_PAGE_CHARS as i64) as usize;

            let endpoint = match api_endpoint_of(client) {
                Ok(e) => e,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let cache_key = if !file_id.is_empty() {
                format!("id:{}", file_id)
            } else {
                format!("url:{}", url)
            };

            // Resolve to (url, name): registry id or validated model URL.
            let (target_url, name) = if !file_id.is_empty() {
                match ar::registry_get(file_id) {
                    Some(r) => (r.url, r.name),
                    None => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some("Onbekend file_id. Roep eerst list_files aan.".to_string()),
                        }
                    }
                }
            } else {
                if url.is_empty() {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some("Geen file_id of URL opgegeven.".to_string()),
                    };
                }
                if let Err(e) = ar::validate_attachment_url(url, &endpoint) {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    };
                }
                let name = if filename.is_empty() {
                    url.split('?')
                        .next()
                        .unwrap_or(url)
                        .rsplit('/')
                        .next()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("bijlage")
                        .to_string()
                } else {
                    filename
                };
                (url.to_string(), name)
            };

            // Serve from cache when the same source was already extracted.
            if let Some(cached) = ar::cache_get(&cache_key, &target_url) {
                if offset > cached.total_chars {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(format!(
                            "Offset {} voorbij het einde ({} tekens).",
                            offset, cached.total_chars
                        )),
                    };
                }
                let (page, next_offset, total) = ar::page_text(&cached.text, offset, max_chars);
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: true,
                    data: serde_json::json!({
                        "name": cached.name,
                        "total_chars": total,
                        "offset": offset.min(total),
                        "next_offset": next_offset,
                        "text": page,
                        "truncated": cached.truncated,
                        "cached": true,
                    }),
                    error: None,
                };
            }

            // Pre-check by name: don't download what we can't read anyway.
            if let Some(reason) = ar::unsupported_reason(&name, "", true) {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: serde_json::json!({ "readable": false, "reason": reason }),
                    error: Some(reason),
                };
            }

            let (bytes, content_type, name) =
                match download_attachment(client, &endpoint, &target_url, &name).await {
                    Ok(v) => v,
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        }
                    }
                };

            // Post-check with the real content type.
            if let Some(reason) = ar::unsupported_reason(&name, &content_type, true) {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: serde_json::json!({ "readable": false, "reason": reason }),
                    error: Some(reason),
                };
            }

            let raw = match ar::extract_text(&bytes, &name, &content_type) {
                Ok(t) => t,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            if ar::is_empty_text(&raw) {
                let reason = "geen tekstlaag (gescand)".to_string();
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: serde_json::json!({ "readable": false, "reason": reason }),
                    error: Some(reason),
                };
            }
            let (capped, truncated) = ar::cap_extracted(raw);
            let total = capped.chars().count();
            if offset > total {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(format!(
                        "Offset {} voorbij het einde ({} tekens).",
                        offset, total
                    )),
                };
            }
            ar::cache_put(
                cache_key,
                ar::CachedText {
                    url: target_url,
                    name: name.clone(),
                    text: capped.clone(),
                    total_chars: total,
                    size_bytes: bytes.len(),
                    truncated,
                },
            );
            let (page, next_offset, _) = ar::page_text(&capped, offset, max_chars);
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "name": name,
                    "total_chars": total,
                    "offset": offset,
                    "next_offset": next_offset,
                    "text": page,
                    "truncated": truncated,
                }),
                error: None,
            }
        }

        "calculate_grade_scenario" => {
            use crate::ai::grade_calc::{
                average_for_grade, min_grade_for_pass, new_overall_average, predicted_average,
                predicted_end, required_grade, GradePoint, MinGradeForPass,
            };

            let decimal_points = args
                .get("decimal_points")
                .and_then(|v| v.as_i64())
                .unwrap_or(2)
                .max(0) as usize;

            let peildatum = args.get("peildatum").and_then(|v| v.as_str()).unwrap_or("");
            let today = crate::ai::time::today_amsterdam();
            let peil = if peildatum.len() >= 10 {
                &peildatum[0..10]
            } else {
                &today
            };

            // 1. Resolve the subject's current grades: explicit `grades` array,
            //    or fetched internally from the grade overview via schoolyear_id+subject.
            let (total_points, total_weight, grade_count, subject_name, all_subjects) =
                match resolve_scenario_grades(client, args, person_id, peil).await {
                    Ok(v) => v,
                    Err(e) => {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        };
                    }
                };

            // 2. Compute the requested scenario(s) with the same rules as the
            //    in-app calculator (grade_calc.rs is a port of predictor.ts).
            let target_average = args.get("target_average").and_then(|v| v.as_f64());
            let next_grade = args.get("next_grade").and_then(|v| v.as_f64());
            let next_grade_weight = args
                .get("next_grade_weight")
                .and_then(|v| v.as_f64())
                .unwrap_or(1.0);
            let remaining_tests = args.get("remaining_tests").and_then(|v| v.as_i64());
            let threshold = args.get("threshold").and_then(|v| v.as_f64());
            let simulation: Vec<GradePoint> = args
                .get("simulation_grades")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|g| {
                            let value = g
                                .get("value")
                                .and_then(|v| v.as_f64())
                                .or_else(|| g.get("cijfer").and_then(|v| v.as_f64()))
                                .or_else(|| {
                                    g.get("cijfer")
                                        .and_then(|v| v.as_str())
                                        .and_then(crate::ai::grade_calc::parse_dutch_grade)
                                })?;
                            let weight = g
                                .get("weight")
                                .and_then(|v| v.as_f64())
                                .or_else(|| g.get("weging").and_then(|v| v.as_f64()))
                                .unwrap_or(1.0);
                            Some(GradePoint { value, weight })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let include_simulation = args
                .get("include_simulation")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);

            let current_avg = if total_weight > 0.0 {
                total_points / total_weight
            } else {
                0.0
            };
            let num = |v: f64| -> Value {
                serde_json::Number::from_f64(v)
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            };

            let mut result = serde_json::Map::new();
            result.insert("subject".to_string(), Value::String(subject_name.clone()));
            result.insert(
                "current_average".to_string(),
                Value::String(format!("{:.*}", decimal_points, current_avg)),
            );
            result.insert("current_average_numeric".to_string(), num(current_avg));
            result.insert("total_points".to_string(), num(total_points));
            result.insert("total_weight".to_string(), num(total_weight));
            result.insert("grade_count".to_string(), Value::Number(grade_count.into()));
            result.insert("peildatum".to_string(), Value::String(peil.to_string()));

            if let Some(target) = target_average {
                let req = required_grade(
                    total_points,
                    total_weight,
                    target,
                    next_grade_weight,
                    &simulation,
                    decimal_points,
                );
                result.insert("required_grade".to_string(), Value::String(req.clone()));
                if let Some(n) = req.parse::<f64>().ok() {
                    result.insert("required_grade_numeric".to_string(), num(n));
                }
                result.insert("target_average".to_string(), num(target));
                result.insert(
                    "required_grade_grade_weight".to_string(),
                    num(next_grade_weight),
                );
            }

            if let Some(ng) = next_grade {
                let mut sim_with_next = simulation.clone();
                sim_with_next.push(GradePoint {
                    value: ng,
                    weight: next_grade_weight,
                });
                let pa = predicted_average(
                    total_points,
                    total_weight,
                    &sim_with_next,
                    include_simulation,
                    decimal_points,
                );
                result.insert("predicted_average".to_string(), Value::String(pa.clone()));
                if let Some(n) = pa.parse::<f64>().ok() {
                    result.insert("predicted_average_numeric".to_string(), num(n));
                }
                result.insert(
                    "average_for_grade".to_string(),
                    Value::String(average_for_grade(
                        total_points,
                        total_weight,
                        ng,
                        next_grade_weight,
                        decimal_points,
                    )),
                );
                result.insert("next_grade".to_string(), num(ng));
                result.insert("next_grade_weight".to_string(), num(next_grade_weight));

                if let Some(rt) = remaining_tests {
                    let rt_u = rt.max(0) as usize;
                    let pe = predicted_end(total_points, total_weight, rt_u, ng);
                    result.insert(
                        "predicted_end".to_string(),
                        Value::String(format!("{:.*}", decimal_points, pe)),
                    );
                    result.insert(
                        "predicted_end_remaining_tests".to_string(),
                        Value::Number(rt.into()),
                    );
                }

                if !all_subjects.is_empty() {
                    let replacement = pa.parse::<f64>().unwrap_or(current_avg);
                    let na = new_overall_average(
                        &all_subjects,
                        &subject_name,
                        replacement,
                        decimal_points,
                    );
                    result.insert("new_overall_average".to_string(), Value::String(na));
                }
            }

            if let Some(thr) = threshold {
                result.insert("threshold".to_string(), num(thr));
                let pass = min_grade_for_pass(total_points, total_weight, thr);
                let label = match pass {
                    MinGradeForPass::Needed(v) => v,
                    MinGradeForPass::AlreadyPassing => "already_passing".to_string(),
                    MinGradeForPass::Impossible => "impossible".to_string(),
                };
                result.insert("min_grade_for_pass".to_string(), Value::String(label));
            }

            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: Value::Object(result),
                error: None,
            }
        }

        // Write tool: never create directly. Stage the action for explicit user
        // confirmation; the real POST only happens via confirm_pending_action.
        "create_calendar_event" => {
            let start = args
                .get("start")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let einde = args
                .get("einde")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let omschrijving = args
                .get("omschrijving")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            if start.is_empty() || einde.is_empty() || omschrijving.is_empty() {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Start, einde en omschrijving zijn verplicht.".to_string()),
                };
            }
            let start = match crate::ai::time::to_amsterdam_iso(&start) {
                Ok(v) => v,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let einde = match crate::ai::time::to_amsterdam_iso(&einde) {
                Ok(v) => v,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };

            let mut normalized_args = args.clone();
            if let Some(obj) = normalized_args.as_object_mut() {
                obj.insert("start".to_string(), Value::String(start.clone()));
                obj.insert("einde".to_string(), Value::String(einde.clone()));
            }
            let action_id = generate_action_id();
            let action = PendingAction {
                action_type: "create_calendar_event".to_string(),
                args: normalized_args,
                created_at: now_secs(),
            };
            if let Ok(mut store) = pending_actions.lock() {
                store.insert(action_id.clone(), action);
            }

            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "status": "pending_user_confirmation",
                    "action_id": action_id,
                    "action_type": "create_calendar_event",
                    "start": start,
                    "einde": einde,
                    "omschrijving": omschrijving,
                    "message": "De agenda-afspraak is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS aangemaakt. Vertel de gebruiker dat er bevestiging nodig is."
                }),
                error: None,
            }
        }

        // M-3: personal calendar write tools. Never execute at stage time;
        // validate guards now so refusals surface before the confirm card.
        "update_calendar_event" => {
            let patch = match normalize_calendar_update_args(args) {
                Ok(p) => p,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let id = patch.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let (_, raw) = match fetch_calendar_event_raw(client, person_id, id).await {
                Ok(v) => v,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            if let Err(e) = guard_personal_event_for_write(&raw, "gewijzigd") {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e),
                };
            }
            let updated = match apply_calendar_patch(&raw, &patch) {
                Ok(u) => u,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let before = CalendarSnapshot::from_raw(&raw);
            let after = CalendarSnapshot::from_raw(&updated);
            let action_id = generate_action_id();
            let action = PendingAction {
                action_type: "update_calendar_event".to_string(),
                args: patch.clone(),
                created_at: now_secs(),
            };
            if let Ok(mut store) = pending_actions.lock() {
                store.insert(action_id.clone(), action);
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "status": "pending_user_confirmation",
                    "action_id": action_id,
                    "action_type": "update_calendar_event",
                    "id": id,
                    "omschrijving": after.omschrijving,
                    "start": after.start,
                    "einde": after.einde,
                    "changes": patch,
                    "snapshot": before.to_json(),
                    "message": format!(
                        "De wijziging van agenda-afspraak '{}' is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS gewijzigd. Vertel de gebruiker dat er bevestiging nodig is.",
                        after.omschrijving
                    ),
                }),
                error: None,
            }
        }

        "delete_calendar_event" => {
            let Some(id) = calendar_arg_id(args).filter(|id| *id > 0) else {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Geef een geldig agenda-item ID op.".to_string()),
                };
            };
            let (_, raw) = match fetch_calendar_event_raw(client, person_id, id).await {
                Ok(v) => v,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            if let Err(e) = guard_personal_event_for_write(&raw, "verwijderd") {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e),
                };
            }
            let snapshot = CalendarSnapshot::from_raw(&raw);
            let action_id = generate_action_id();
            let action = PendingAction {
                action_type: "delete_calendar_event".to_string(),
                args: serde_json::json!({ "id": id }),
                created_at: now_secs(),
            };
            if let Ok(mut store) = pending_actions.lock() {
                store.insert(action_id.clone(), action);
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "status": "pending_user_confirmation",
                    "action_id": action_id,
                    "action_type": "delete_calendar_event",
                    "id": id,
                    "snapshot": snapshot.to_json(),
                    "message": format!(
                        "Het verwijderen van agenda-afspraak '{}' is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS verwijderd. Vertel de gebruiker dat er bevestiging nodig is.",
                        snapshot.omschrijving
                    ),
                }),
                error: None,
            }
        }

        "delete_calendar_events" => {
            let ids = match parse_calendar_ids(args) {
                Ok(v) => v,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let confirm = confirm_flag(args);
            let targets = match collect_calendar_delete_targets(client, person_id, &ids).await {
                Ok(v) => v,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let events: Vec<Value> = targets.iter().map(|(_, _, s)| s.to_json()).collect();
            if !confirm {
                ToolResult {
                    tool: tool_name.to_string(),
                    success: true,
                    data: serde_json::json!({
                        "status": "preview",
                        "count": events.len(),
                        "events": events,
                        "requires_confirmation": true,
                        "message": "Er is nog niets verwijderd. Laat de gebruiker dit bevestigen en roep delete_calendar_events opnieuw aan met confirm=true.",
                    }),
                    error: None,
                }
            } else {
                let action_id = generate_action_id();
                let action = PendingAction {
                    action_type: "delete_calendar_events".to_string(),
                    args: serde_json::json!({ "ids": ids, "confirm": true }),
                    created_at: now_secs(),
                };
                if let Ok(mut store) = pending_actions.lock() {
                    store.insert(action_id.clone(), action);
                }
                ToolResult {
                    tool: tool_name.to_string(),
                    success: true,
                    data: serde_json::json!({
                        "status": "pending_user_confirmation",
                        "action_id": action_id,
                        "action_type": "delete_calendar_events",
                        "ids": ids,
                        "count": events.len(),
                        "events": events,
                        "message": format!(
                            "Het verwijderen van {} agenda-afspraak(en) is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS verwijderd. Vertel de gebruiker dat er bevestiging nodig is.",
                            events.len()
                        ),
                    }),
                    error: None,
                }
            }
        }

        "undo_last_calendar_change" => {
            let Some(info) = peek_calendar_undo(person_id) else {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Niets om ongedaan te maken.".to_string()),
                };
            };
            let action_id = generate_action_id();
            let action = PendingAction {
                action_type: "undo_last_calendar_change".to_string(),
                args: serde_json::json!({}),
                created_at: now_secs(),
            };
            if let Ok(mut store) = pending_actions.lock() {
                store.insert(action_id.clone(), action);
            }
            ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "status": "pending_user_confirmation",
                    "action_id": action_id,
                    "action_type": "undo_last_calendar_change",
                    "undo_action": info.get("action").cloned().unwrap_or(Value::Null),
                    "count": info.get("count").cloned().unwrap_or(Value::Null),
                    "omschrijving": info.get("omschrijving").cloned().unwrap_or(Value::Null),
                    "message": "Het ongedaan maken van de laatste agendawijziging is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS hersteld. Vertel de gebruiker dat er bevestiging nodig is.",
                }),
                error: None,
            }
        }

        "download_file" => {
            use crate::ai::attachment_reader as ar;
            let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("");

            if url.is_empty() {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Geen URL opgegeven.".to_string()),
                };
            }

            let endpoint = match api_endpoint_of(client) {
                Ok(e) => e,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            if let Err(e) = ar::validate_attachment_url(url, &endpoint) {
                return ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e),
                };
            }

            // Magister's download/Self links are indirection links — resolve to the
            // real content URL first (same two-call sequence as before).
            let path = url.trim_start_matches("/api/");
            let resolved = match client.get_redirect_location(path).await {
                Ok(resolved) => resolved,
                Err(e) => {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(format!("Kon download-link niet resolven: {}", e)),
                    };
                }
            };
            let fetch_url = if resolved.trim().is_empty() {
                url.to_string()
            } else {
                if let Err(e) = ar::validate_attachment_url(&resolved, &endpoint) {
                    return ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    };
                }
                resolved
            };

            match client.get_bytes_with_content_type(&fetch_url).await {
                Ok((bytes, content_type, final_url)) => {
                    if let Err(e) = ar::validate_final_url(&final_url, &endpoint) {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(e),
                        };
                    }
                    if bytes.len() > ar::MAX_DOWNLOAD_BYTES {
                        return ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(format!(
                                "Bestand te groot ({:.1} MB, max 15 MB).",
                                bytes.len() as f64 / 1_048_576.0
                            )),
                        };
                    }
                    let size = bytes.len();
                    let data = serde_json::json!({
                        "url": url,
                        "size_bytes": size,
                        "size_mb": (size as f64) / 1_048_576.0,
                        "mime_type": content_type,
                        "capped": false,
                        "message": "Het bestand is gedownload. De AI kan de inhoud niet lezen, maar je kunt het openen via de link."
                    });
                    ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data,
                        error: None,
                    }
                }
                Err(e) => ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e.to_string()),
                },
            }
        }

        _ => ToolResult {
            tool: tool_name.to_string(),
            success: false,
            data: Value::Null,
            error: Some(format!("Onbekende tool: {}", tool_name)),
        },
    }
}

/// Execute a tool call and attach `meta.tz` / `meta.now` to successful data.
pub async fn execute_tool(
    client: &mut crate::client::MagisterClient,
    tool_name: &str,
    args: &Value,
    person_id: i64,
    pending_actions: &PendingActionStore,
) -> ToolResult {
    let mut result =
        execute_tool_inner(client, tool_name, args, person_id, pending_actions, None).await;
    if result.success {
        result.data = crate::ai::time::attach_meta(result.data);
    }
    result
}

/// Execute a tool with an explicit opened-grade set (fail-closed MCP egress).
/// Only revealed grade ids survive in every grade-returning tool.
pub async fn execute_tool_with_opened_grades(
    client: &mut crate::client::MagisterClient,
    tool_name: &str,
    args: &Value,
    person_id: i64,
    pending_actions: &PendingActionStore,
    opened_grades: &HashSet<i64>,
) -> ToolResult {
    let mut result = execute_tool_inner(
        client,
        tool_name,
        args,
        person_id,
        pending_actions,
        Some(opened_grades),
    )
    .await;
    if result.success {
        result.data = crate::ai::time::attach_meta(result.data);
    }
    result
}

/// Execute a previously-staged action after the user confirmed it.
///
/// This is the ONLY path that performs real write operations on the user's
/// behalf (e.g. the Magister send-message endpoint). `execute_tool` only
/// stages actions; nothing with a real side effect ever runs without the user
/// tapping confirm on a pending action.
pub async fn execute_pending_action(
    client: &mut crate::client::MagisterClient,
    action: &PendingAction,
) -> Result<Value, String> {
    match action.action_type.as_str() {
        "send_message" => {
            let subject = action
                .args
                .get("subject")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let body = action
                .args
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let recipients = action
                .args
                .get("recipients")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            let ontvangers: Vec<serde_json::Value> = recipients
                .iter()
                .map(|r| {
                    serde_json::json!({
                        "id": r.get("id").and_then(|v| v.as_i64()).unwrap_or(0),
                        "type": r.get("type").and_then(|v| v.as_str()).unwrap_or("leerling")
                    })
                })
                .collect();

            let req_body = serde_json::json!({
                "ontvangers": ontvangers,
                "kopieOntvangers": [],
                "blindeKopieOntvangers": [],
                "heeftPrioriteit": false,
                "inhoud": body,
                "onderwerp": subject,
                "verzendOptie": "standaard",
                "bijlagen": []
            });

            client
                .post("berichten/verzenden", &req_body)
                .await
                .map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "status": "verzonden", "subject": subject }))
        }
        "mark_messages_read" => {
            let message_ids = action
                .args
                .get("message_ids")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_i64()).collect::<Vec<i64>>())
                .unwrap_or_default();

            let body = serde_json::json!({"BerichtIds": message_ids});
            client
                .put("berichten/gelezen", &body)
                .await
                .map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "status": "gemarkeerd", "aantal": message_ids.len() }))
        }
        "create_calendar_event" => {
            let person_id = client
                .token_set
                .as_ref()
                .and_then(|t| t.person_id)
                .ok_or_else(|| "Niet geauthenticeerd.".to_string())?;

            let start = crate::ai::time::to_amsterdam_iso(
                action
                    .args
                    .get("start")
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
            )?;
            let einde = crate::ai::time::to_amsterdam_iso(
                action
                    .args
                    .get("einde")
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
            )?;
            let duurt_hele_dag = action
                .args
                .get("duurt_hele_dag")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let omschrijving = action
                .args
                .get("omschrijving")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let lokatie = action
                .args
                .get("lokatie")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let inhoud = action
                .args
                .get("inhoud")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            // Same Inhoud ↔ InfoType coherence rule as commands/calendar.rs:
            // live-probed 2026-09, content on Type 1 needs 6 (Informatie),
            // 0 when empty.
            let info_type = if inhoud.is_some() { 6 } else { 0 };

            let mut body = serde_json::json!({
                "Start": start,
                "Einde": einde,
                "DuurtHeleDag": duurt_hele_dag,
                "Omschrijving": omschrijving,
                "Type": 1,
                "Status": 2,
                "InfoType": info_type
            });
            // Omit (don't null) empty optionals — Magister validates
            // Inhoud/InfoType coherence on what is actually present.
            if let Some(ref l) = lokatie {
                body["Lokatie"] = serde_json::json!(l);
            }
            if let Some(ref i) = inhoud {
                body["Inhoud"] = serde_json::json!(i);
            }
            log::debug!("AI creating calendar event: {}", body);

            client
                .post(&format!("personen/{}/afspraken", person_id), &body)
                .await
                .map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "status": "aangemaakt", "omschrijving": omschrijving }))
        }
        "update_calendar_event" => {
            let person_id = client
                .token_set
                .as_ref()
                .and_then(|t| t.person_id)
                .ok_or_else(|| "Niet geauthenticeerd.".to_string())?;
            calendar_update_direct(client, person_id, &action.args).await
        }
        "delete_calendar_event" => {
            let person_id = client
                .token_set
                .as_ref()
                .and_then(|t| t.person_id)
                .ok_or_else(|| "Niet geauthenticeerd.".to_string())?;
            calendar_delete_direct(client, person_id, &action.args).await
        }
        "delete_calendar_events" => {
            let person_id = client
                .token_set
                .as_ref()
                .and_then(|t| t.person_id)
                .ok_or_else(|| "Niet geauthenticeerd.".to_string())?;
            let mut args = action.args.clone();
            if let Some(obj) = args.as_object_mut() {
                obj.insert("confirm".to_string(), Value::Bool(true));
            }
            calendar_bulk_delete_direct(client, person_id, &args).await
        }
        "undo_last_calendar_change" => {
            let person_id = client
                .token_set
                .as_ref()
                .and_then(|t| t.person_id)
                .ok_or_else(|| "Niet geauthenticeerd.".to_string())?;
            calendar_undo_direct(client, person_id).await
        }
        _ => Err(format!("Onbekende actie: {}", action.action_type)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::MagisterClient;
    use chrono::Utc;
    use wiremock::matchers::{method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn mock_token_set(endpoint: &str) -> crate::client::TokenSet {
        crate::client::TokenSet {
            access_token: "mock_access_token".to_string(),
            id_token: "mock_id_token".to_string(),
            refresh_token: "mock_refresh_token".to_string(),
            expires_at: Utc::now() + chrono::Duration::seconds(3600),
            api_endpoint: endpoint.to_string(),
            person_id: Some(123),
            account_uuid: None,
        }
    }

    fn client_with_token(endpoint: &str) -> MagisterClient {
        let mut client = MagisterClient::new();
        client.token_set = Some(mock_token_set(endpoint));
        client
    }

    fn client_with_token_for_pid(endpoint: &str, pid: i64) -> MagisterClient {
        let mut client = client_with_token(endpoint);
        let mut tokens = mock_token_set(endpoint);
        tokens.person_id = Some(pid);
        client.token_set = Some(tokens);
        client
    }

    fn personal_event(id: i64, start: &str, einde: &str, omschrijving: &str) -> Value {
        serde_json::json!({
            "Id": id,
            "Start": start,
            "Einde": einde,
            "DuurtHeleDag": false,
            "Omschrijving": omschrijving,
            "Lokatie": "Thuis",
            "Type": 1,
            "Status": 2,
            "InfoType": 0,
            "Inhoud": null,
            "Afgerond": false,
        })
    }

    fn send_message_args() -> Value {
        serde_json::json!({
            "subject": "Vraag over huiswerk",
            "body": "Hallo! Wanneer moet het verslag ingeleverd worden?",
            "recipients": [
                { "id": 456, "type": "docent" }
            ]
        })
    }

    #[tokio::test]
    async fn send_message_stages_pending_action_without_sending() {
        let store: PendingActionStore = Mutex::new(HashMap::new());
        // No network configured at all — if execute_tool tried to POST, it
        // would fail (no token set), so success proves nothing was sent.
        let mut client = MagisterClient::new();

        let result = execute_tool(
            &mut client,
            "send_message",
            &send_message_args(),
            123,
            &store,
        )
        .await;

        assert!(
            result.success,
            "expected pending result, got error: {:?}",
            result.error
        );
        assert_eq!(result.data["status"], "pending_user_confirmation");
        assert_eq!(result.data["action_type"], "send_message");
        assert_eq!(result.data["subject"], "Vraag over huiswerk");
        assert_eq!(
            result.data["body"],
            "Hallo! Wanneer moet het verslag ingeleverd worden?"
        );

        // The staged action must be stored so confirm_pending_action can run it.
        let action_id = result.data["action_id"]
            .as_str()
            .expect("action_id present");
        let stored = store.lock().unwrap();
        let action = stored.get(action_id).expect("pending action stored");
        assert_eq!(action.action_type, "send_message");
    }

    #[tokio::test]
    async fn mark_messages_read_stages_pending_action_without_marking() {
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = MagisterClient::new();

        let args = serde_json::json!({ "message_ids": [10, 11] });
        let result = execute_tool(&mut client, "mark_messages_read", &args, 123, &store).await;

        assert!(
            result.success,
            "expected pending result, got error: {:?}",
            result.error
        );
        assert_eq!(result.data["status"], "pending_user_confirmation");
        assert_eq!(result.data["action_type"], "mark_messages_read");

        let action_id = result.data["action_id"]
            .as_str()
            .expect("action_id present");
        assert!(store.lock().unwrap().contains_key(action_id));
    }

    #[tokio::test]
    async fn confirm_send_message_posts_to_magister() {
        let mock_server = MockServer::start().await;

        Mock::given(method("POST"))
            .and(path("/berichten/verzenden"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());

        // Stage the action exactly like execute_tool would.
        let result = execute_tool(
            &mut client,
            "send_message",
            &send_message_args(),
            123,
            &store,
        )
        .await;
        assert!(result.success);
        let action_id = result.data["action_id"].as_str().unwrap().to_string();

        let action = store.lock().unwrap().remove(&action_id).unwrap();
        let outcome = execute_pending_action(&mut client, &action)
            .await
            .expect("send succeeds");
        assert_eq!(outcome["status"], "verzonden");
        assert_eq!(outcome["subject"], "Vraag over huiswerk");
    }

    #[tokio::test]
    async fn unknown_action_is_rejected() {
        let mut client = MagisterClient::new();
        let action = PendingAction {
            action_type: "nope".to_string(),
            args: serde_json::json!({}),
            created_at: now_secs(),
        };
        let outcome = execute_pending_action(&mut client, &action).await;
        assert!(outcome.is_err());
    }

    #[tokio::test]
    async fn read_attachment_text_returns_plain_text() {
        let mock_server = MockServer::start().await;
        let content_url = format!("{}/contents/opdracht", mock_server.uri());

        // Step 1: the attachment's indirection link resolves to the content URL.
        Mock::given(method("GET"))
            .and(path("/opdrachten/1/bijlagen/2"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "location": content_url,
            })))
            .mount(&mock_server)
            .await;

        // Step 2: the resolved URL returns the file bytes.
        Mock::given(method("GET"))
            .and(path("/contents/opdracht"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string(
                        "De opdracht is om een verslag te schrijven over de Tweede Wereldoorlog.",
                    )
                    .insert_header("Content-Type", "text/plain"),
            )
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());

        let args = serde_json::json!({
            "url": format!("{}/opdrachten/1/bijlagen/2", mock_server.uri()),
            "filename": "opdracht.txt"
        });
        let result = execute_tool(&mut client, "read_attachment_text", &args, 123, &store).await;

        assert!(result.success, "got error: {:?}", result.error);
        assert!(result.data["text"]
            .as_str()
            .unwrap()
            .contains("Tweede Wereldoorlog"));
    }

    #[tokio::test]
    async fn calculate_grade_scenario_with_explicit_grades() {
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = MagisterClient::new();

        let args = serde_json::json!({
            "grades": [
                { "value": 6.0, "weight": 1.0 },
                { "value": 7.0, "weight": 2.0 },
                { "value": 5.0, "weight": 1.0 }
            ],
            "target_average": 6.0,
            "next_grade": 8.0,
            "next_grade_weight": 1.0,
            "threshold": 5.5,
            "decimal_points": 2
        });
        let result =
            execute_tool(&mut client, "calculate_grade_scenario", &args, 123, &store).await;

        assert!(result.success, "got error: {:?}", result.error);
        // 6*1 + 7*2 + 5*1 = 25 points over weight 4 → avg 6.25
        assert_eq!(result.data["total_points"], 25.0);
        assert_eq!(result.data["total_weight"], 4.0);
        assert_eq!(result.data["current_average"], "6.25");
        // required for target 6.0 (next weight 1): (6.0*5 - 25)/1 = 5.00
        assert_eq!(result.data["required_grade"], "5.00");
        // predicted avg with next 8.0: (25 + 8)/5 = 6.60
        assert_eq!(result.data["predicted_average"], "6.60");
        // min grade to pass (threshold 5.5): (5.5*5 - 25)/1 = 2.5
        assert_eq!(result.data["min_grade_for_pass"], "2.5");
    }

    #[tokio::test]
    async fn calculate_grade_scenario_requires_grades_or_schoolyear() {
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = MagisterClient::new();
        let args = serde_json::json!({ "target_average": 6.0 });
        let result =
            execute_tool(&mut client, "calculate_grade_scenario", &args, 123, &store).await;
        assert!(!result.success);
        assert!(result.error.as_deref().unwrap().contains("grades"));
    }

    #[tokio::test]
    async fn create_calendar_event_stages_pending_action() {
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = MagisterClient::new();

        let args = serde_json::json!({
            "start": "2026-09-01T15:00:00",
            "einde": "2026-09-01T16:00:00",
            "omschrijving": "Werken aan verslag",
            "inhoud": "Hoofdstuk 3 afmaken"
        });
        let result = execute_tool(&mut client, "create_calendar_event", &args, 123, &store).await;

        assert!(
            result.success,
            "expected pending result, got error: {:?}",
            result.error
        );
        assert_eq!(result.data["status"], "pending_user_confirmation");
        assert_eq!(result.data["action_type"], "create_calendar_event");
        assert_eq!(result.data["omschrijving"], "Werken aan verslag");

        let action_id = result.data["action_id"]
            .as_str()
            .expect("action_id present");
        let stored = store.lock().unwrap();
        assert!(stored.contains_key(action_id));
    }

    #[tokio::test]
    async fn confirm_create_calendar_event_posts_to_magister() {
        let mock_server = MockServer::start().await;

        Mock::given(method("POST"))
            .and(path("/personen/123/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());

        let args = serde_json::json!({
            "start": "2026-09-01T15:00:00",
            "einde": "2026-09-01T16:00:00",
            "omschrijving": "Werken aan verslag"
        });
        let result = execute_tool(&mut client, "create_calendar_event", &args, 123, &store).await;
        assert!(result.success);

        let action_id = result.data["action_id"].as_str().unwrap().to_string();
        let action = store.lock().unwrap().remove(&action_id).unwrap();
        let outcome = execute_pending_action(&mut client, &action)
            .await
            .expect("create succeeds");
        assert_eq!(outcome["status"], "aangemaakt");
        assert_eq!(outcome["omschrijving"], "Werken aan verslag");
    }

    #[tokio::test]
    async fn confirm_create_calendar_event_with_inhoud_uses_notitie_infotype() {
        let mock_server = MockServer::start().await;

        Mock::given(method("POST"))
            .and(path("/personen/123/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());

        let args = serde_json::json!({
            "start": "2026-09-01T15:00:00",
            "einde": "2026-09-01T16:00:00",
            "omschrijving": "Werken aan verslag",
            "inhoud": "Hoofdstuk 3 afmaken",
            "lokatie": "Thuis"
        });
        let result = execute_tool(&mut client, "create_calendar_event", &args, 123, &store).await;
        assert!(result.success);

        let action_id = result.data["action_id"].as_str().unwrap().to_string();
        let action = store.lock().unwrap().remove(&action_id).unwrap();
        execute_pending_action(&mut client, &action)
            .await
            .expect("create succeeds");

        let requests = mock_server
            .received_requests()
            .await
            .expect("requests recorded");
        assert_eq!(requests.len(), 1);
        let posted: serde_json::Value =
            serde_json::from_slice(&requests[0].body).expect("posted valid json");
        // Regression test for the 400 "ongeldig infotype": a content-bearing
        // personal appointment must use InfoType 6 (Informatie) — live-probed
        // 2026-09, every other value 400s.
        assert_eq!(posted["InfoType"], 6);
        assert_eq!(posted["Inhoud"], "Hoofdstuk 3 afmaken");
        assert_eq!(posted["Lokatie"], "Thuis");
    }

    #[tokio::test]
    async fn confirm_create_calendar_event_without_inhoud_omits_optional_fields() {
        let mock_server = MockServer::start().await;

        Mock::given(method("POST"))
            .and(path("/personen/123/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());

        let args = serde_json::json!({
            "start": "2026-09-01T15:00:00",
            "einde": "2026-09-01T16:00:00",
            "omschrijving": "Werken aan verslag",
            "inhoud": "   ",
            "lokatie": ""
        });
        let result = execute_tool(&mut client, "create_calendar_event", &args, 123, &store).await;
        assert!(result.success);

        let action_id = result.data["action_id"].as_str().unwrap().to_string();
        let action = store.lock().unwrap().remove(&action_id).unwrap();
        execute_pending_action(&mut client, &action)
            .await
            .expect("create succeeds");

        let requests = mock_server
            .received_requests()
            .await
            .expect("requests recorded");
        assert_eq!(requests.len(), 1);
        let posted: serde_json::Value =
            serde_json::from_slice(&requests[0].body).expect("posted valid json");
        assert_eq!(posted["InfoType"], 0);
        assert!(
            posted.get("Inhoud").is_none(),
            "blank Inhoud must be omitted, got {}",
            posted
        );
        assert!(
            posted.get("Lokatie").is_none(),
            "blank Lokatie must be omitted, got {}",
            posted
        );
    }

    // ─── M-3: calendar update/delete/undo tools ───────────────────────────

    #[tokio::test]
    async fn update_calendar_event_stages_guards_patch_and_confirms() {
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/personen/701/afspraken/41"))
            .respond_with(ResponseTemplate::new(200).set_body_json(personal_event(
                41,
                "2026-12-15T15:00:00",
                "2026-12-15T16:00:00",
                "Tandarts",
            )))
            .mount(&mock_server)
            .await;
        Mock::given(method("PUT"))
            .and(path("/personen/701/afspraken/41"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token_for_pid(&mock_server.uri(), 701);
        let args = serde_json::json!({
            "id": 41,
            "omschrijving": "Nieuwe afspraak",
            "inhoud": "Neem verwijsbrief mee",
            "lokatie": "Praktijk",
            "start": "2026-12-15T15:30:00",
            "einde": "2026-12-15T16:30:00",
        });
        let result = execute_tool(&mut client, "update_calendar_event", &args, 701, &store).await;
        assert!(result.success, "got error: {:?}", result.error);
        assert_eq!(result.data["status"], "pending_user_confirmation");
        assert_eq!(result.data["action_type"], "update_calendar_event");
        assert_eq!(result.data["snapshot"]["omschrijving"], "Tandarts");
        assert_eq!(result.data["start"], "2026-12-15T15:30:00+01:00");
        // Nothing written yet.
        let requests = mock_server.received_requests().await.unwrap();
        assert!(requests
            .iter()
            .all(|r| r.method != wiremock::http::Method::PUT));

        let action_id = result.data["action_id"].as_str().unwrap().to_string();
        let action = store.lock().unwrap().remove(&action_id).unwrap();
        let outcome = execute_pending_action(&mut client, &action)
            .await
            .expect("update succeeds");
        assert_eq!(outcome["status"], "gewijzigd");
        assert_eq!(outcome["snapshot"]["omschrijving"], "Tandarts");

        let requests = mock_server.received_requests().await.unwrap();
        let put = requests
            .iter()
            .find(|r| r.method == wiremock::http::Method::PUT)
            .expect("PUT sent");
        let body: Value = serde_json::from_slice(&put.body).unwrap();
        assert_eq!(body["Omschrijving"], "Nieuwe afspraak");
        assert_eq!(body["Inhoud"], "Neem verwijsbrief mee");
        assert_eq!(body["InfoType"], 6);
        assert_eq!(body["Lokatie"], "Praktijk");
        assert_eq!(body["Start"], "2026-12-15T15:30:00+01:00");
        assert_eq!(body["Einde"], "2026-12-15T16:30:00+01:00");
        assert_eq!(body["Type"], 1);
        assert_eq!(body["Status"], 2);
    }

    #[tokio::test]
    async fn calendar_write_guards_refuse_lesson_school_friday_sync_and_sync_marker() {
        let mock_server = MockServer::start().await;
        let mut lesson_ev = lesson(51, "2026-12-15T08:30:00");
        lesson_ev["Einde"] = Value::String("2026-12-15T09:20:00".to_string());
        let school_ev = {
            let mut e = personal_event(
                52,
                "2026-12-15T10:00:00",
                "2026-12-15T11:00:00",
                "Schoolbreed",
            );
            e["Type"] = Value::from(2);
            e
        };
        let sync_ev = personal_event(
            53,
            "2026-12-15T03:00:00",
            "2026-12-15T03:01:00",
            "Friday Sync",
        );
        let marker_ev = {
            let mut e = personal_event(
                54,
                "2026-12-15T03:00:00",
                "2026-12-15T03:01:00",
                "Onschuldige titel",
            );
            e["Inhoud"] = Value::String("FSY2E|chunk".to_string());
            e
        };
        for (id, ev) in [
            (51, lesson_ev),
            (52, school_ev),
            (53, sync_ev),
            (54, marker_ev),
        ] {
            Mock::given(method("GET"))
                .and(path(format!("/personen/702/afspraken/{}", id)))
                .respond_with(ResponseTemplate::new(200).set_body_json(ev))
                .mount(&mock_server)
                .await;
        }
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token_for_pid(&mock_server.uri(), 702);

        for (id, needle) in [
            (51, "les"),
            (52, "schoolafspraak"),
            (53, "Friday Sync"),
            (54, "Friday Sync"),
        ] {
            let upd = execute_tool(
                &mut client,
                "update_calendar_event",
                &serde_json::json!({ "id": id, "omschrijving": "x" }),
                702,
                &store,
            )
            .await;
            assert!(!upd.success, "update id {id} should be refused");
            let err = upd.error.unwrap_or_default();
            assert!(
                err.contains(needle),
                "id {id} error {err} should mention {needle}"
            );
            assert!(err.contains("Type 1") || err.contains("Friday Sync"));

            let del = execute_tool(
                &mut client,
                "delete_calendar_event",
                &serde_json::json!({ "id": id }),
                702,
                &store,
            )
            .await;
            assert!(!del.success, "delete id {id} should be refused");
            assert!(del.error.unwrap_or_default().contains(needle));
        }
        let requests = mock_server.received_requests().await.unwrap();
        assert!(
            requests
                .iter()
                .all(|r| r.method == wiremock::http::Method::GET),
            "guard refusals must not write anything"
        );
    }

    #[tokio::test]
    async fn delete_calendar_event_snapshot_and_undo_recreates() {
        let mock_server = MockServer::start().await;
        let mut ev = personal_event(
            61,
            "2026-12-15T15:00:00",
            "2026-12-15T16:00:00",
            "Werken aan verslag",
        );
        ev["Inhoud"] = Value::String("Hoofdstuk 3 afmaken".to_string());
        Mock::given(method("GET"))
            .and(path("/personen/703/afspraken/61"))
            .respond_with(ResponseTemplate::new(200).set_body_json(ev))
            .mount(&mock_server)
            .await;
        Mock::given(method("DELETE"))
            .and(path("/personen/703/afspraken/61"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;
        Mock::given(method("POST"))
            .and(path("/personen/703/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token_for_pid(&mock_server.uri(), 703);
        let staged = execute_tool(
            &mut client,
            "delete_calendar_event",
            &serde_json::json!({ "id": 61 }),
            703,
            &store,
        )
        .await;
        assert!(staged.success, "got error: {:?}", staged.error);
        assert_eq!(staged.data["status"], "pending_user_confirmation");
        assert_eq!(staged.data["snapshot"]["id"], 61);
        assert_eq!(
            staged.data["snapshot"]["omschrijving"],
            "Werken aan verslag"
        );
        assert_eq!(staged.data["snapshot"]["inhoud"], "Hoofdstuk 3 afmaken");
        assert_eq!(
            staged.data["snapshot"]["start"],
            "2026-12-15T15:00:00+01:00"
        );
        let requests = mock_server.received_requests().await.unwrap();
        assert!(requests
            .iter()
            .all(|r| r.method != wiremock::http::Method::DELETE));

        let action_id = staged.data["action_id"].as_str().unwrap().to_string();
        let action = store.lock().unwrap().remove(&action_id).unwrap();
        let outcome = execute_pending_action(&mut client, &action)
            .await
            .expect("delete succeeds");
        assert_eq!(outcome["status"], "verwijderd");
        assert_eq!(outcome["snapshot"]["omschrijving"], "Werken aan verslag");
        let requests = mock_server.received_requests().await.unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|r| r.method == wiremock::http::Method::DELETE)
                .count(),
            1
        );

        let undo_staged = execute_tool(
            &mut client,
            "undo_last_calendar_change",
            &serde_json::json!({}),
            703,
            &store,
        )
        .await;
        assert!(undo_staged.success, "got error: {:?}", undo_staged.error);
        assert_eq!(undo_staged.data["action_type"], "undo_last_calendar_change");
        assert_eq!(undo_staged.data["undo_action"], "delete");
        let undo_id = undo_staged.data["action_id"].as_str().unwrap().to_string();
        let undo_action = store.lock().unwrap().remove(&undo_id).unwrap();
        let undo = execute_pending_action(&mut client, &undo_action)
            .await
            .expect("undo succeeds");
        assert_eq!(undo["status"], "ongedaan_gemaakt");
        assert_eq!(undo["action"], "delete");
        assert_eq!(undo["count"], 1);

        let requests = mock_server.received_requests().await.unwrap();
        let post = requests
            .iter()
            .find(|r| r.method == wiremock::http::Method::POST)
            .expect("POST recreate sent");
        let body: Value = serde_json::from_slice(&post.body).unwrap();
        assert_eq!(body["Start"], "2026-12-15T15:00:00");
        assert_eq!(body["Einde"], "2026-12-15T16:00:00");
        assert_eq!(body["Omschrijving"], "Werken aan verslag");
        assert_eq!(body["Inhoud"], "Hoofdstuk 3 afmaken");
        assert_eq!(body["Lokatie"], "Thuis");
        assert_eq!(body["Type"], 1);
        assert_eq!(body["Status"], 2);
        assert_eq!(body["InfoType"], 6);

        // Stack is empty now.
        let second = execute_tool(
            &mut client,
            "undo_last_calendar_change",
            &serde_json::json!({}),
            703,
            &store,
        )
        .await;
        assert!(!second.success);
        assert!(second.error.unwrap().contains("Niets om ongedaan te maken"));
    }

    #[tokio::test]
    async fn update_calendar_event_undo_restores_previous_fields() {
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/personen/704/afspraken/71"))
            .respond_with(ResponseTemplate::new(200).set_body_json(personal_event(
                71,
                "2026-12-15T12:00:00",
                "2026-12-15T13:00:00",
                "Oude titel",
            )))
            .mount(&mock_server)
            .await;
        Mock::given(method("PUT"))
            .and(path("/personen/704/afspraken/71"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token_for_pid(&mock_server.uri(), 704);
        let staged = execute_tool(
            &mut client,
            "update_calendar_event",
            &serde_json::json!({ "id": 71, "omschrijving": "Nieuwe titel" }),
            704,
            &store,
        )
        .await;
        assert!(staged.success, "got error: {:?}", staged.error);
        let action_id = staged.data["action_id"].as_str().unwrap().to_string();
        let action = store.lock().unwrap().remove(&action_id).unwrap();
        execute_pending_action(&mut client, &action)
            .await
            .expect("update succeeds");

        let undo_staged = execute_tool(
            &mut client,
            "undo_last_calendar_change",
            &serde_json::json!({}),
            704,
            &store,
        )
        .await;
        assert!(undo_staged.success, "got error: {:?}", undo_staged.error);
        let undo_id = undo_staged.data["action_id"].as_str().unwrap().to_string();
        let undo_action = store.lock().unwrap().remove(&undo_id).unwrap();
        let undo = execute_pending_action(&mut client, &undo_action)
            .await
            .expect("undo succeeds");
        assert_eq!(undo["action"], "update");
        let puts: Vec<_> = mock_server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.method == wiremock::http::Method::PUT)
            .collect();
        assert_eq!(puts.len(), 2);
        let last: Value = serde_json::from_slice(&puts[1].body).unwrap();
        assert_eq!(last["Omschrijving"], "Oude titel");
        assert_eq!(last["Lokatie"], "Thuis");
        assert_eq!(last["Start"], "2026-12-15T12:00:00");
    }

    #[tokio::test]
    async fn delete_calendar_events_is_preview_first_and_undo_restores_all() {
        let mock_server = MockServer::start().await;
        for (id, oms) in [(81, "Afspraak A"), (82, "Afspraak B")] {
            Mock::given(method("GET"))
                .and(path(format!("/personen/705/afspraken/{}", id)))
                .respond_with(ResponseTemplate::new(200).set_body_json(personal_event(
                    id,
                    "2026-12-15T09:00:00",
                    "2026-12-15T10:00:00",
                    oms,
                )))
                .mount(&mock_server)
                .await;
            Mock::given(method("DELETE"))
                .and(path(format!("/personen/705/afspraken/{}", id)))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
                .mount(&mock_server)
                .await;
        }
        Mock::given(method("POST"))
            .and(path("/personen/705/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token_for_pid(&mock_server.uri(), 705);
        let preview = execute_tool(
            &mut client,
            "delete_calendar_events",
            &serde_json::json!({ "ids": [81, 82] }),
            705,
            &store,
        )
        .await;
        assert!(preview.success, "got error: {:?}", preview.error);
        assert_eq!(preview.data["status"], "preview");
        assert_eq!(preview.data["count"], 2);
        assert_eq!(preview.data["events"].as_array().unwrap().len(), 2);
        assert!(store.lock().unwrap().is_empty());
        let requests = mock_server.received_requests().await.unwrap();
        assert!(
            requests
                .iter()
                .all(|r| r.method == wiremock::http::Method::GET),
            "preview must not DELETE"
        );

        let staged = execute_tool(
            &mut client,
            "delete_calendar_events",
            &serde_json::json!({ "ids": [81, 82], "confirm": true }),
            705,
            &store,
        )
        .await;
        assert!(staged.success, "got error: {:?}", staged.error);
        assert_eq!(staged.data["status"], "pending_user_confirmation");
        assert_eq!(staged.data["count"], 2);
        let action_id = staged.data["action_id"].as_str().unwrap().to_string();
        let action = store.lock().unwrap().remove(&action_id).unwrap();
        let outcome = execute_pending_action(&mut client, &action)
            .await
            .expect("bulk delete succeeds");
        assert_eq!(outcome["status"], "verwijderd");
        assert_eq!(outcome["count"], 2);
        assert_eq!(outcome["snapshots"].as_array().unwrap().len(), 2);
        let requests = mock_server.received_requests().await.unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|r| r.method == wiremock::http::Method::DELETE)
                .count(),
            2
        );

        let undo = execute_tool(
            &mut client,
            "undo_last_calendar_change",
            &serde_json::json!({}),
            705,
            &store,
        )
        .await;
        assert!(undo.success, "got error: {:?}", undo.error);
        let undo_id = undo.data["action_id"].as_str().unwrap().to_string();
        let undo_action = store.lock().unwrap().remove(&undo_id).unwrap();
        let restored = execute_pending_action(&mut client, &undo_action)
            .await
            .expect("undo bulk succeeds");
        assert_eq!(restored["action"], "delete");
        assert_eq!(restored["count"], 2);
        let posts: Vec<_> = mock_server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.method == wiremock::http::Method::POST)
            .collect();
        assert_eq!(posts.len(), 2);
        let names: Vec<String> = posts
            .iter()
            .map(|r| {
                let v: Value = serde_json::from_slice(&r.body).unwrap();
                v["Omschrijving"].as_str().unwrap().to_string()
            })
            .collect();
        assert_eq!(names, vec!["Afspraak A", "Afspraak B"]);
    }

    #[tokio::test]
    async fn delete_calendar_events_refuses_mixed_batch_before_deleting() {
        let mock_server = MockServer::start().await;
        let mut lesson_ev = lesson(83, "2026-12-15T08:30:00");
        lesson_ev["Einde"] = Value::String("2026-12-15T09:20:00".to_string());
        Mock::given(method("GET"))
            .and(path("/personen/706/afspraken/83"))
            .respond_with(ResponseTemplate::new(200).set_body_json(lesson_ev))
            .mount(&mock_server)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/706/afspraken/84"))
            .respond_with(ResponseTemplate::new(200).set_body_json(personal_event(
                84,
                "2026-12-15T10:00:00",
                "2026-12-15T11:00:00",
                "Eigen afspraak",
            )))
            .mount(&mock_server)
            .await;
        Mock::given(method("DELETE"))
            .and(path("/personen/706/afspraken/84"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .mount(&mock_server)
            .await;
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token_for_pid(&mock_server.uri(), 706);
        for confirm in [false, true] {
            let r = execute_tool(
                &mut client,
                "delete_calendar_events",
                &serde_json::json!({ "ids": [83, 84], "confirm": confirm }),
                706,
                &store,
            )
            .await;
            assert!(!r.success);
            let err = r.error.unwrap_or_default();
            assert!(err.contains("Agenda-item 83"), "got: {err}");
            assert!(err.contains("les"));
        }
        let requests = mock_server.received_requests().await.unwrap();
        assert!(requests
            .iter()
            .all(|r| r.method != wiremock::http::Method::DELETE));
    }

    // ─── Phase 2: windowing, pagination, budget ──────────────────────────

    fn lesson(id: i64, start: &str) -> Value {
        serde_json::json!({
            "Id": id,
            "Start": start,
            "Einde": "2026-09-21T09:20:00",
            "Type": 13,
            "Status": 2,
            "Vakken": [{"Naam": "Wiskunde"}],
            "Docenten": [{"Id": 9, "Docentcode": "JNS", "Naam": "Jan Jansen"}],
            "Lokalen": [{"Naam": "A101"}],
            "LesuurVan": 1,
            "Omschrijving": "Paragraaf 3.4",
            "Inhoud": null,
            "Afgerond": false,
        })
    }

    #[test]
    fn resolve_calendar_range_defaults_and_clamps() {
        let win = crate::ai::time::context_window("2026-10-02");
        let def = resolve_calendar_range("", "", "2026-10-02").expect("defaults resolve");
        assert_eq!(def.start, win.start);
        assert_eq!(def.effective_end, win.end);
        assert!(!def.clamped);

        let wide = resolve_calendar_range("2026-01-01", "2026-06-01", "2026-02-01")
            .expect("wide resolves");
        assert!(wide.clamped);
        assert_eq!(wide.effective_end, "2026-03-04"); // Jan 1 + 62 days
        assert_eq!(wide.start, "2026-01-01");

        let exact = resolve_calendar_range("2026-01-01", "2026-03-04", "2026-02-01")
            .expect("exact resolves");
        assert!(!exact.clamped);

        assert!(resolve_calendar_range("volgende week", "2026-09-27", "2026-09-21").is_err());
        assert!(resolve_calendar_range("2026-09-27", "2026-09-21", "2026-09-21").is_err());
    }

    #[test]
    fn paginate_slice_pages() {
        let items: Vec<Value> = (1..=5).map(|i| serde_json::json!(i)).collect();
        let (page, truncated, next) = paginate_slice(&items, 0, 2);
        assert_eq!(page, vec![serde_json::json!(1), serde_json::json!(2)]);
        assert!(truncated);
        assert_eq!(next, Some(2));
        let (last, truncated, next) = paginate_slice(&items, 4, 2);
        assert_eq!(last.len(), 1);
        assert!(!truncated);
        assert_eq!(next, None);
    }

    #[test]
    fn slim_calendar_item_shape() {
        let mut raw = lesson(7, "2026-09-21T08:30:00");
        raw["Omschrijving"] = Value::String("x".repeat(200));
        raw["Inhoud"] = Value::String("Maak opgave 1 t/m 10".to_string());
        let slim = slim_calendar_item(&raw);
        assert_eq!(slim["omschrijving"].as_str().unwrap().chars().count(), 121); // 120 + …
        assert_eq!(slim["huiswerk"], Value::Bool(true));
        assert!(
            slim.get("inhoud").is_none(),
            "inhoud lives behind the detail tool"
        );
        assert_eq!(slim["docent"], Value::String("JNS".to_string()));
        assert_eq!(slim["date"], Value::String("2026-09-21".to_string()));

        let mut bare = lesson(8, "2026-09-21T08:30:00");
        bare["Afgerond"] = Value::Null;
        bare["Lokalen"] = Value::Array(vec![]);
        let slim_bare = slim_calendar_item(&bare);
        assert!(slim_bare.get("afgerond").is_none(), "nulls dropped");
        assert!(slim_bare.get("lokaal").is_none(), "empty lokalen dropped");
        assert_eq!(slim_bare["huiswerk"], Value::Bool(false));

        // Real toetsweek sample: the only signal is the Opmerking text.
        let mut extra = lesson(6169391, "2026-10-05T14:00:00");
        extra["Omschrijving"] = Value::String("schk - rmn - bv4.schk2".to_string());
        extra["Lokatie"] = Value::String("B017".to_string());
        extra["InfoType"] = Value::from(0);
        extra["Opmerking"] = Value::String("Toets: BV4 schk extra tijd".to_string());
        extra["Aantekening"] = Value::Null;
        let slim_extra = slim_calendar_item(&extra);
        assert_eq!(slim_extra["is_test"], Value::Bool(true));
        assert_eq!(
            slim_extra["opmerking"],
            Value::String("Toets: BV4 schk extra tijd".to_string())
        );
        assert_eq!(
            slim_extra["test_hint"],
            Value::String("Toets: BV4 schk extra tijd".to_string())
        );
    }

    #[test]
    fn calendar_times_emit_amsterdam_iso_with_offset_tz_independent() {
        // Winter naive -> +01:00; summer naive -> +02:00.
        let mut winter_raw = lesson(1, "2026-12-15T08:30:00");
        winter_raw["Einde"] = Value::String("2026-12-15T09:20:00".to_string());
        let winter = slim_calendar_item(&winter_raw);
        assert_eq!(winter["date"], "2026-12-15");
        assert_eq!(winter["start"], "2026-12-15T08:30:00+01:00");
        assert_eq!(winter["end"], "2026-12-15T09:20:00+01:00");
        let mut summer_raw = lesson(2, "2026-06-15T08:30:00");
        summer_raw["Einde"] = Value::String("2026-06-15T09:20:00".to_string());
        let summer = slim_calendar_item(&summer_raw);
        assert_eq!(summer["start"], "2026-06-15T08:30:00+02:00");
        assert_eq!(summer["end"], "2026-06-15T09:20:00+02:00");

        // Z is a genuine UTC instant (W0-4): 08:30Z -> 09:30 CET.
        let z = slim_calendar_item(&lesson(3, "2026-12-15T08:30:00.0000000Z"));
        assert_eq!(z["date"], "2026-12-15");
        assert_eq!(z["start"], "2026-12-15T09:30:00+01:00");
    }

    #[tokio::test]
    async fn calendar_events_response_has_amsterdam_times_and_meta_under_any_tz() {
        let mock_server = MockServer::start().await;
        let mut ev = lesson(1, "2026-12-15T08:30:00");
        ev["Einde"] = Value::String("2026-12-15T09:20:00".to_string());
        Mock::given(method("GET"))
            .and(path("/personen/123/afspraken"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({ "Items": [ev] })),
            )
            .mount(&mock_server)
            .await;
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        let result = execute_tool(
            &mut client,
            "get_calendar_events",
            &serde_json::json!({ "start": "2026-12-15", "end": "2026-12-15" }),
            123,
            &store,
        )
        .await;
        assert!(result.success, "got error: {:?}", result.error);
        assert_eq!(result.data["items"][0]["date"], "2026-12-15");
        assert_eq!(
            result.data["items"][0]["start"],
            "2026-12-15T08:30:00+01:00"
        );
        assert_eq!(result.data["meta"]["tz"], "Europe/Amsterdam");
        let now = result.data["meta"]["now"].as_str().unwrap();
        assert!(
            now.ends_with("+01:00") || now.ends_with("+02:00"),
            "meta.now should carry Amsterdam offset: {now}"
        );
    }

    #[tokio::test]
    async fn calendar_event_input_dst_errors_are_dutch_with_suggestion() {
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = MagisterClient::new();
        let gap = execute_tool(
            &mut client,
            "create_calendar_event",
            &serde_json::json!({
                "start": "2026-03-29T02:30:00",
                "einde": "2026-03-29T03:30:00",
                "omschrijving": "x"
            }),
            123,
            &store,
        )
        .await;
        assert!(!gap.success);
        assert!(gap.error.unwrap().contains("bestaat niet"));
        let amb = execute_tool(
            &mut client,
            "create_calendar_event",
            &serde_json::json!({
                "start": "2026-10-25T02:30:00",
                "einde": "2026-10-25T03:30:00",
                "omschrijving": "x"
            }),
            123,
            &store,
        )
        .await;
        assert!(!amb.success);
        assert!(amb.error.unwrap().contains("komt twee keer voor"));
    }

    #[test]
    fn cut_120_is_char_boundary_safe() {
        let emoji = "🎓".repeat(200);
        let cut = cut_120(&emoji);
        assert_eq!(cut.chars().count(), 121);
        assert!(cut.is_ascii() == false);
        assert_eq!(cut_120("kort"), "kort");
    }

    #[tokio::test]
    async fn calendar_events_default_window_requests_window() {
        let mock_server = MockServer::start().await;
        let today = crate::ai::time::today_amsterdam();
        let win = crate::ai::time::context_window(&today);

        Mock::given(method("GET"))
            .and(path("/personen/123/afspraken"))
            .and(query_param("van", win.start.as_str()))
            .and(query_param("tot", win.end.as_str()))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [lesson(1, "2026-09-21T08:30:00")]
            })))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        // Empty args: the mock only matches the default-window query, so a
        // wrong range would 404 and fail the tool.
        let result = execute_tool(
            &mut client,
            "get_calendar_events",
            &serde_json::json!({}),
            123,
            &store,
        )
        .await;
        assert!(result.success, "got error: {:?}", result.error);
        assert_eq!(result.data["items"][0]["docent"], "JNS");
        assert!(result.data["items"][0].get("inhoud").is_none());
        assert_eq!(result.data["meta"]["clamped"], false);
        assert_eq!(result.data["meta"]["total"], 1);
        assert_eq!(
            result.data["meta"]["window_default"]["start"],
            win.start.as_str()
        );
    }

    #[tokio::test]
    async fn calendar_events_clamp_and_paginate_round_trip() {
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/personen/123/afspraken"))
            .and(query_param("van", "2026-01-01"))
            .and(query_param("tot", "2026-03-04"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [
                    lesson(1, "2026-01-06T08:30:00"),
                    lesson(2, "2026-01-05T08:30:00"),
                    lesson(3, "2026-01-07T08:30:00"),
                    lesson(4, "2026-01-05T10:30:00"),
                    lesson(5, "2026-01-06T10:30:00"),
                ]
            })))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        let mut seen: Vec<i64> = vec![];
        let mut offset: Option<i64> = Some(0);
        while let Some(off) = offset {
            let args = serde_json::json!({
                "start": "2026-01-01", "end": "2026-06-01", "offset": off, "limit": 2
            });
            let result = execute_tool(&mut client, "get_calendar_events", &args, 123, &store).await;
            assert!(result.success, "got error: {:?}", result.error);
            assert_eq!(result.data["meta"]["clamped"], true);
            assert_eq!(result.data["meta"]["effective"]["end"], "2026-03-04");
            for item in result.data["items"].as_array().unwrap() {
                seen.push(item["id"].as_i64().unwrap());
            }
            offset = result.data["meta"]["next_offset"].as_i64();
        }
        // Sorted by start despite storage order.
        assert_eq!(seen, vec![2, 4, 1, 5, 3]);
    }

    #[tokio::test]
    async fn calendar_event_detail_found_and_missing() {
        let mock_server = MockServer::start().await;
        let mut with_text = lesson(42, "2026-09-21T08:30:00");
        with_text["Inhoud"] = Value::String("Lees bladzijde 10 t/m 15".to_string());
        Mock::given(method("GET"))
            .and(path("/personen/123/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [with_text, lesson(43, "2026-09-21T10:30:00")]
            })))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        let result = execute_tool(
            &mut client,
            "get_calendar_event_detail",
            &serde_json::json!({ "id": 42, "date": "2026-09-21" }),
            123,
            &store,
        )
        .await;
        assert!(result.success, "got error: {:?}", result.error);
        assert_eq!(result.data["id"], 42);
        assert_eq!(result.data["inhoud"], "Lees bladzijde 10 t/m 15");
        assert_eq!(result.data["huiswerk"], Value::Bool(true));
        // Teacher names stay redacted in the detail view too.
        assert_eq!(result.data["docent"][0]["naam"], "JNS");

        let missing = execute_tool(
            &mut client,
            "get_calendar_event_detail",
            &serde_json::json!({ "id": 999, "date": "2026-09-21" }),
            123,
            &store,
        )
        .await;
        assert!(!missing.success);
        assert!(missing
            .error
            .unwrap()
            .contains("niet gevonden op 2026-09-21"));
    }

    #[tokio::test]
    async fn calendar_page_stays_bounded() {
        let mock_server = MockServer::start().await;
        let lessons: Vec<Value> = (0..100)
            .map(|i| {
                let day = 21 + (i % 21);
                let mut l = lesson(1000 + i, &format!("2026-09-{:02}T08:30:00", day.min(30)));
                l["Omschrijving"] = Value::String(
                    "Paragraaf 3.4 opgaven 12 t/m 28 maken en leren voor het schriftelijk van volgende week".to_string(),
                );
                l["Inhoud"] = Value::String("Huiswerktekst die nooit in de lijst mag belanden. ".repeat(25));
                l
            })
            .collect();
        Mock::given(method("GET"))
            .and(path("/personen/123/afspraken"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({ "Items": lessons })),
            )
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        let result = execute_tool(
            &mut client,
            "get_calendar_events",
            &serde_json::json!({}),
            123,
            &store,
        )
        .await;
        assert!(result.success, "got error: {:?}", result.error);
        assert_eq!(result.data["items"].as_array().unwrap().len(), 60);
        assert_eq!(result.data["meta"]["total"], 100);
        assert_eq!(result.data["meta"]["next_offset"], 60);
        let bytes = serde_json::to_string(&result.data).unwrap().len();
        assert!(bytes < 20000, "bounded page, got {} bytes", bytes);
    }

    #[tokio::test]
    async fn grades_and_messages_report_total() {
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/personen/123/cijfers/laatste"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({ "Items": [{"Id": 1}] })),
            )
            .mount(&mock_server)
            .await;
        Mock::given(method("GET"))
            .and(path("/berichten/mappen/alle"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [{"Id": 1, "Naam": "Postvak IN", "Links": [{"Href": "berichten/mappen/1/berichten"}]}]
            })))
            .mount(&mock_server)
            .await;
        Mock::given(method("GET"))
            .and(path("/berichten/mappen/1/berichten/berichten"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({ "Items": [{"Id": 2}] })),
            )
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        let grades = execute_tool(
            &mut client,
            "get_grades",
            &serde_json::json!({"top": 5}),
            123,
            &store,
        )
        .await;
        assert!(grades.success);
        assert_eq!(grades.data["total"], 1);
        let msgs = execute_tool(
            &mut client,
            "get_messages",
            &serde_json::json!({}),
            123,
            &store,
        )
        .await;
        assert!(msgs.success, "got error: {:?}", msgs.error);
        assert_eq!(msgs.data["total"], 1);
    }

    async fn mount_download_pair(
        server: &MockServer,
        indirection: &str,
        content_path: &str,
        body: &str,
    ) {
        let content_url = format!("{}{}", server.uri(), content_path);
        Mock::given(method("GET"))
            .and(path(indirection))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "location": content_url,
            })))
            .mount(server)
            .await;
        Mock::given(method("GET"))
            .and(path(content_path))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string(body)
                    .insert_header("Content-Type", "text/plain"),
            )
            .mount(server)
            .await;
    }

    #[tokio::test]
    async fn list_files_enumerates_three_sources_and_registers() {
        let mock_server = MockServer::start().await;

        // Assignments with raw Bijlagen (no detail fetch needed).
        Mock::given(method("GET"))
            .and(path("/personen/123/opdrachten"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [{
                    "Id": 7, "Titel": "Verslag", "Vak": "Nederlands",
                    "InleverenVoor": "2026-10-01",
                    "Bijlagen": [{ "Id": 9, "Naam": "opdracht.docx", "Url": "bijlagen/9", "Grootte": 1234 }],
                }]
            })))
            .mount(&mock_server)
            .await;
        // Messages: folder + top list with raw Bijlagen.
        Mock::given(method("GET"))
            .and(path("/berichten/mappen/alle"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [{ "Id": 1, "Naam": "Postvak IN", "Links": [{ "Href": "berichten/mappen/1/berichten" }] }]
            })))
            .mount(&mock_server)
            .await;
        Mock::given(method("GET"))
            .and(path("/berichten/mappen/1/berichten/berichten"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [{
                    "Id": 11, "Onderwerp": "Huiswerk", "DatumVerzonden": "2026-09-20T10:00:00",
                    "Bijlagen": [{ "Id": 12, "Naam": "info.pdf", "Url": "bijlagen/12" }],
                }]
            })))
            .mount(&mock_server)
            .await;
        // Lessons with raw Bijlagen.
        Mock::given(method("GET"))
            .and(path("/personen/123/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [{
                    "Id": 21, "Start": "2026-09-21T08:30:00",
                    "Vakken": [{ "Naam": "Wiskunde" }], "Omschrijving": "Wis",
                    "Bijlagen": [{ "Id": 22, "Naam": "blad.txt", "Url": "bijlagen/22" }],
                }]
            })))
            .mount(&mock_server)
            .await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        let result = execute_tool(
            &mut client,
            "list_files",
            &serde_json::json!({}),
            123,
            &store,
        )
        .await;
        assert!(result.success, "got error: {:?}", result.error);
        let files = result.data["files"].as_array().unwrap();
        assert_eq!(files.len(), 3);
        assert_eq!(files[0]["file_id"], "a:7:9");
        assert_eq!(files[0]["source"], "assignment");
        assert_eq!(files[0]["context"]["subject"], "Nederlands");
        assert_eq!(files[0]["context"]["due"], "2026-10-01");
        assert_eq!(files[1]["file_id"], "m:11:12");
        assert_eq!(files[2]["file_id"], "l:21:22");
        assert_eq!(files[2]["context"]["date"], "2026-09-21");
        for f in files {
            assert_eq!(f["readable"], true);
        }
        // Registry round-trip: the listed id resolves.
        assert!(crate::ai::attachment_reader::registry_get("a:7:9").is_some());

        // Scope + subject filters.
        let scoped = execute_tool(
            &mut client,
            "list_files",
            &serde_json::json!({ "scope": "message" }),
            123,
            &store,
        )
        .await;
        assert_eq!(scoped.data["files"].as_array().unwrap().len(), 1);
        let filtered = execute_tool(
            &mut client,
            "list_files",
            &serde_json::json!({ "subject": "wis" }),
            123,
            &store,
        )
        .await;
        let ff = filtered.data["files"].as_array().unwrap();
        assert_eq!(ff.len(), 1);
        assert_eq!(ff[0]["source"], "lesson");
    }

    #[tokio::test]
    async fn read_by_file_id_pages_and_caches() {
        let mock_server = MockServer::start().await;
        let body = "0123456789".repeat(2000); // 20000 chars
        mount_download_pair(&mock_server, "/tbijlagen/99", "/tcontents/99", &body).await;

        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        // Register manually (as list_files would).
        crate::ai::attachment_reader::registry_put(
            "t:99:1".to_string(),
            crate::ai::attachment_reader::FileRef {
                url: "tbijlagen/99".to_string(),
                name: "tblad.txt".to_string(),
                source: "lesson".to_string(),
            },
        );
        let first = execute_tool(
            &mut client,
            "read_attachment_text",
            &serde_json::json!({ "file_id": "t:99:1", "offset": 5000, "max_chars": 100 }),
            123,
            &store,
        )
        .await;
        assert!(first.success, "got error: {:?}", first.error);
        assert_eq!(first.data["total_chars"], 20000);
        assert_eq!(first.data["offset"], 5000);
        assert_eq!(first.data["next_offset"], 5100);
        assert_eq!(first.data["text"].as_str().unwrap().chars().count(), 100);
        assert_eq!(first.data.get("cached"), None);
        // Second read serves from cache (same shape + cached flag).
        let second = execute_tool(
            &mut client,
            "read_attachment_text",
            &serde_json::json!({ "file_id": "t:99:1", "offset": 0, "max_chars": 10 }),
            123,
            &store,
        )
        .await;
        assert!(second.success);
        assert_eq!(second.data["cached"], true);
        assert_eq!(second.data["total_chars"], 20000);
        // Unknown id + past-end offset fail cleanly.
        let unknown = execute_tool(
            &mut client,
            "read_attachment_text",
            &serde_json::json!({ "file_id": "x:0:0" }),
            123,
            &store,
        )
        .await;
        assert!(!unknown.success);
        let over = execute_tool(
            &mut client,
            "read_attachment_text",
            &serde_json::json!({ "file_id": "t:99:1", "offset": 99999 }),
            123,
            &store,
        )
        .await;
        assert!(!over.success);
    }

    #[tokio::test]
    async fn foreign_and_tricky_urls_rejected() {
        let mock_server = MockServer::start().await;
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        for url in [
            "https://evil.example.com/bijlage.pdf".to_string(),
            format!("{}@evil.com/x", mock_server.uri()),
            "file:///etc/passwd".to_string(),
        ] {
            let r = execute_tool(
                &mut client,
                "read_attachment_text",
                &serde_json::json!({ "url": url, "filename": "x.pdf" }),
                123,
                &store,
            )
            .await;
            assert!(!r.success, "should reject {}", url);
        }
        // Same for download_file.
        let d = execute_tool(
            &mut client,
            "download_file",
            &serde_json::json!({ "url": "https://evil.example.com/f.pdf" }),
            123,
            &store,
        )
        .await;
        assert!(!d.success);
    }

    #[tokio::test]
    async fn download_rejects_oversize() {
        let mock_server = MockServer::start().await;
        let big = "b".repeat(16 * 1024 * 1024);
        mount_download_pair(&mock_server, "/bijlagen/big", "/contents/big", &big).await;
        // Note: space in path to keep it distinct; wiremock matches exactly.
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        let r = execute_tool(
            &mut client,
            "download_file",
            &serde_json::json!({ "url": "bijlagen/big" }),
            123,
            &store,
        )
        .await;
        assert!(!r.success);
        assert!(r.error.unwrap().contains("15 MB"));
    }

    #[tokio::test]
    async fn unsupported_file_reports_readable_false() {
        let mock_server = MockServer::start().await;
        mount_download_pair(&mock_server, "/bijlagen/7", "/contents/7", "fake-png-bytes").await;
        let store: PendingActionStore = Mutex::new(HashMap::new());
        let mut client = client_with_token(&mock_server.uri());
        // Bypass registry with a direct png URL (same host passes validation).
        let url = format!("{}/bijlagen/7", mock_server.uri());
        // Mock the indirection for the absolute URL path as well.
        Mock::given(method("GET"))
            .and(path("/bijlagen/7"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "location": format!("{}/contents/7", mock_server.uri()),
            })))
            .mount(&mock_server)
            .await;
        let r = execute_tool(
            &mut client,
            "read_attachment_text",
            &serde_json::json!({ "url": url, "filename": "foto.png" }),
            123,
            &store,
        )
        .await;
        assert!(!r.success);
        assert_eq!(r.data["readable"], false);
        assert!(r.data["reason"].as_str().unwrap().contains("afbeeldingen"));
    }

    #[test]
    fn search_matching_case_accent_ranking_typo_and_stopwords() {
        assert_eq!(
            search_tokens("de Wiskunde toets"),
            vec!["wiskunde", "toets"]
        );
        let exact = score_search_document("toets", "toets").unwrap();
        let prefix = score_search_document("toe", "toets").unwrap();
        let substring = score_search_document("oets", "toets").unwrap();
        assert!(exact > prefix, "{exact} > {prefix}");
        assert!(prefix > substring, "{prefix} > {substring}");
        assert!(score_search_document("cafe", "Café").is_some());
        assert!(score_search_document("CAFE", "café").is_some());
        assert!(score_search_document("wiskuunde", "wiskunde").is_some());
        assert!(score_search_document("toest", "toets").is_some());
        assert!(score_search_document("wk", "wiskunde").is_none());
        assert!(score_search_document("wiskunde", "Frans les").is_none());
        let snippet = make_search_snippet(&"x".repeat(300), "");
        assert!(snippet.contains('…'));
    }

    #[test]
    fn schoolyear_normalisation_returns_plan_shape() {
        let data = serde_json::json!({
            "Items": [
                {"Id": 1, "Naam": "2025-2026", "Begin": "2025-08-25T00:00:00", "Einde": "2026-07-05T00:00:00", "IsActief": false},
                {"Id": 2, "Studie": {"Omschrijving": "2026-2027"}, "Van": "2026-08-24", "Tot": "2027-07-04", "IsActief": true}
            ]
        });
        let list = normalized_schoolyears(&data, "2026-12-15");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["id"], 1);
        assert_eq!(list[0]["naam"], "2025-2026");
        assert_eq!(list[0]["start"], "2025-08-25");
        assert_eq!(list[0]["einde"], "2026-07-05");
        assert_eq!(list[0]["is_current"], false);
        assert_eq!(list[1]["id"], 2);
        assert_eq!(list[1]["naam"], "2026-2027");
        assert_eq!(list[1]["start"], "2026-08-24");
        assert_eq!(list[1]["einde"], "2027-07-04");
        assert_eq!(list[1]["is_current"], true);
    }
}
