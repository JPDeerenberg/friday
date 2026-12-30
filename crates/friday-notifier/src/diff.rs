//! Pure notification diff ported from `src/lib/notify-diff.ts` (which itself
//! mirrors Android `SyncStateManager.detectChanges` + `CalendarChanges.diff`).
//!
//! Both sides run the same golden fixtures in `shared/notify-spec/*.json`.
//! Hidden-grade safety (N-3):
//! - While `gradeReveal` is on (fail-closed default), an unopened grade never
//!   exposes its value or course/column detail in title/body.
//! - Persisted baseline grades keep only their identity: `{CijferId}` when
//!   present, otherwise a `{Key}` fallback (subject + column + DatumIngevoerd),
//!   matching Android `NotifyCore.gradeKey`.
//! - Grade identities missing from a successful fetch stay remembered for 10
//!   days (`missingGrades`) so a school-hidden returning grade is not announced
//!   twice.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

use crate::time::{add_days, parse_magister_date, today_amsterdam_ms, utc_iso_seconds};

const DEADLINE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const ONE_DAY_MS: i64 = 24 * 60 * 60 * 1000;
const HIDDEN_GRADE_TTL_MS: i64 = 10 * 24 * 60 * 60 * 1000;
/// Current persisted state schema: v2 adds grade identity fallback keys.
pub const STATE_VERSION: u8 = 2;

#[derive(Debug, Clone, PartialEq)]
pub struct CalendarChange {
    pub id: i64,
    pub title: String,
    pub start: String,
    pub end: String,
    pub kinds: Vec<String>,
    pub old_start: Option<String>,
    pub old_end: Option<String>,
    pub old_room: Option<String>,
    pub new_room: Option<String>,
    pub old_teacher: Option<String>,
    pub new_teacher: Option<String>,
}

impl CalendarChange {
    pub fn to_json(&self) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("id".into(), json!(self.id));
        map.insert("title".into(), json!(self.title));
        map.insert("start".into(), json!(self.start));
        map.insert("end".into(), json!(self.end));
        map.insert("kinds".into(), json!(self.kinds));
        if let Some(v) = &self.old_start {
            map.insert("oldStart".into(), json!(v));
        }
        if let Some(v) = &self.old_end {
            map.insert("oldEnd".into(), json!(v));
        }
        if let Some(v) = &self.old_room {
            map.insert("oldRoom".into(), json!(v));
        }
        if let Some(v) = &self.new_room {
            map.insert("newRoom".into(), json!(v));
        }
        if let Some(v) = &self.old_teacher {
            map.insert("oldTeacher".into(), json!(v));
        }
        if let Some(v) = &self.new_teacher {
            map.insert("newTeacher".into(), json!(v));
        }
        Value::Object(map)
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct NotifyEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    pub title: String,
    pub body: String,
    pub page: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relevance: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<Vec<Value>>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct NotifyBaseline {
    /// Legacy v1 states are migrated by seeding the grade baseline silently.
    #[serde(default = "default_version")]
    pub version: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub messages: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grades: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignments: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar_synced_at: Option<i64>,
    pub notified_deadlines: BTreeMap<String, i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_grades: Option<BTreeMap<String, i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_sync: Option<i64>,
    /// Notifier-only auth pause marker (non-secret). Absent in TS baselines.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_rejected_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_rejected_store_stamp: Option<String>,
}

impl Default for NotifyBaseline {
    fn default() -> Self {
        Self {
            version: STATE_VERSION,
            messages: None,
            grades: None,
            assignments: None,
            calendar: None,
            calendar_synced_at: None,
            notified_deadlines: BTreeMap::new(),
            missing_grades: None,
            last_sync: None,
            auth_rejected_at: None,
            auth_rejected_store_stamp: None,
        }
    }
}

/// Legacy states without a version field are treated as v1 and migrated.
fn default_version() -> u8 {
    1
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct NotifySections {
    pub messages: Option<Vec<Value>>,
    pub grades: Option<Vec<Value>>,
    pub assignments: Option<Vec<Value>>,
    pub calendar: Option<Vec<Value>>,
}

#[derive(Debug, Clone)]
pub struct DiffOptions {
    /// True = grade reveal hiding on (fail-closed default).
    pub grade_reveal: bool,
    pub opened_grade_ids: Vec<i64>,
}

impl Default for DiffOptions {
    fn default() -> Self {
        Self {
            grade_reveal: true,
            opened_grade_ids: Vec::new(),
        }
    }
}

impl DiffOptions {
    pub fn from_json(value: Option<&Value>) -> Self {
        let Some(v) = value else {
            return Self::default();
        };
        let grade_reveal = v
            .get("gradeReveal")
            .and_then(Value::as_bool)
            .map(|b| b)
            .unwrap_or(true);
        let opened = v
            .get("openedGradeIds")
            .and_then(Value::as_array)
            .map(|arr| {
                let mut ids = Vec::new();
                for item in arr {
                    let n = if let Some(n) = item.as_i64() {
                        n
                    } else if let Some(f) = item.as_f64() {
                        if f.is_finite() {
                            f.trunc() as i64
                        } else {
                            continue;
                        }
                    } else if let Some(s) = item.as_str() {
                        match s.trim().parse::<f64>() {
                            Ok(f) if f.is_finite() => f.trunc() as i64,
                            _ => continue,
                        }
                    } else {
                        continue;
                    };
                    if n > 0 && !ids.contains(&n) {
                        ids.push(n);
                    }
                }
                ids
            })
            .unwrap_or_default();
        Self {
            grade_reveal,
            opened_grade_ids: opened,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DiffResult {
    pub events: Vec<NotifyEvent>,
    pub state: NotifyBaseline,
}

pub fn empty_baseline(now_ms: i64) -> NotifyBaseline {
    NotifyBaseline {
        version: STATE_VERSION,
        last_sync: Some(now_ms),
        ..Default::default()
    }
}

// ─── lenient JSON helpers (JS-like coercion) ────────────────────────────────

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn field<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|o| o.get(key))
}

fn str_field(v: &Value, key: &str) -> String {
    field(v, key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn opt_string_field(v: &Value, key: &str, fallback: &str) -> String {
    match field(v, key) {
        Some(Value::String(s)) => s.clone(),
        _ => fallback.to_string(),
    }
}

fn num_field(v: &Value, key: &str) -> i64 {
    field(v, key)
        .and_then(Value::as_f64)
        .filter(|f| f.is_finite())
        .map(|f| f.trunc() as i64)
        .unwrap_or(0)
}

// ─── Messages ───────────────────────────────────────────────────────────────

fn extract_sender_name(message: &Value) -> String {
    if let Some(van) = field(message, "van") {
        if truthy(van) {
            let last = str_field(van, "achternaam");
            let first = str_field(van, "voornaam");
            if !last.is_empty() {
                return if !first.is_empty() {
                    format!("{first} {last}")
                } else {
                    last
                };
            }
            return opt_string_field(van, "naam", "Onbekend");
        }
    }
    if let Some(afzender) = field(message, "afzender") {
        if truthy(afzender) {
            return opt_string_field(afzender, "naam", "Onbekend");
        }
    }
    opt_string_field(message, "afzenderNaam", "Onbekend")
}

fn detect_new_messages<'a>(previous: Option<&Vec<Value>>, current: &'a [Value]) -> Vec<&'a Value> {
    let Some(previous) = previous else {
        return Vec::new();
    };
    if current.is_empty() {
        return Vec::new();
    }
    let previous_ids: HashSet<i64> = previous
        .iter()
        .map(|m| num_field(m, "id"))
        .filter(|id| *id > 0)
        .collect();
    current
        .iter()
        .filter(|m| {
            let id = num_field(m, "id");
            id > 0 && !previous_ids.contains(&id)
        })
        .collect()
}

// ─── Grades ─────────────────────────────────────────────────────────────────

fn extract_course_name(grade: &Value) -> String {
    if let Some(vak) = field(grade, "Vak") {
        if truthy(vak) {
            let fallback = str_field(vak, "Afkorting");
            return opt_string_field(vak, "Omschrijving", &fallback);
        }
    }
    str_field(grade, "vakNaam")
}

fn extract_grade_column(grade: &Value) -> String {
    if let Some(kolom) = field(grade, "CijferKolom") {
        if kolom.is_object() {
            let desc = opt_string_field(kolom, "KolomOmschrijving", "");
            if !desc.is_empty() {
                return desc;
            }
            return opt_string_field(kolom, "KolomNaam", "");
        }
    }
    str_field(grade, "omschrijving")
}

/// Mirrors Android `NotifyCore.gradeKey`: id when present, else k:subject|column|date.
fn grade_key(grade: &Value) -> String {
    let id = num_field(grade, "CijferId");
    if id > 0 {
        return id.to_string();
    }
    let stored = str_field(grade, "Key");
    if !stored.is_empty() {
        return stored;
    }
    let subject = extract_course_name(grade).trim().to_string();
    let column = extract_grade_column(grade).trim().to_string();
    let datum = str_field(grade, "DatumIngevoerd").trim().to_string();
    format!("k:{subject}|{column}|{datum}")
}

fn sanitize_grades_for_state(grades: &[Value]) -> Vec<Value> {
    grades
        .iter()
        .map(|g| {
            let id = num_field(g, "CijferId");
            if id > 0 {
                json!({ "CijferId": id })
            } else {
                json!({ "Key": grade_key(g) })
            }
        })
        .collect()
}

fn prune_missing_grades(
    missing: Option<&BTreeMap<String, i64>>,
    now_ms: i64,
) -> BTreeMap<String, i64> {
    let mut out = BTreeMap::new();
    if let Some(missing) = missing {
        for (key, since) in missing {
            if now_ms.saturating_sub(*since) > HIDDEN_GRADE_TTL_MS {
                continue;
            }
            out.insert(key.clone(), *since);
        }
    }
    out
}

fn reconcile_missing_grades(
    previous_grades: Option<&Vec<Value>>,
    valid_previous_missing: &BTreeMap<String, i64>,
    current_grades: &[Value],
    now_ms: i64,
) -> BTreeMap<String, i64> {
    let current_keys: HashSet<String> = current_grades.iter().map(grade_key).collect();
    let mut next = BTreeMap::new();
    for (key, since) in valid_previous_missing {
        if current_keys.contains(key) {
            continue;
        }
        if now_ms.saturating_sub(*since) > HIDDEN_GRADE_TTL_MS {
            continue;
        }
        next.insert(key.clone(), *since);
    }
    if let Some(previous_grades) = previous_grades {
        for g in previous_grades {
            let key = grade_key(g);
            if current_keys.contains(&key) {
                continue;
            }
            next.entry(key).or_insert(now_ms);
        }
    }
    next
}

fn detect_new_grades<'a>(
    previous: Option<&Vec<Value>>,
    current: &'a [Value],
    valid_previous_missing: &BTreeMap<String, i64>,
    seed_silently: bool,
) -> Vec<&'a Value> {
    let Some(previous) = previous else {
        return Vec::new();
    };
    if current.is_empty() || seed_silently {
        return Vec::new();
    }
    let mut seen: HashSet<String> = previous.iter().map(grade_key).collect();
    for key in valid_previous_missing.keys() {
        if !key.is_empty() {
            seen.insert(key.clone());
        }
    }
    current
        .iter()
        .filter(|g| !seen.contains(&grade_key(g)))
        .collect()
}

// ─── Assignments / deadlines ────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct DeadlineChange {
    id: i64,
    title: String,
    deadline: String,
}

fn detect_assignment_changes(
    previous: Option<&Vec<Value>>,
    current: &[Value],
    notified: &BTreeMap<String, i64>,
    now_ms: i64,
) -> (Vec<DeadlineChange>, BTreeMap<String, i64>) {
    let Some(previous) = previous else {
        return (Vec::new(), notified.clone());
    };
    if current.is_empty() {
        return (Vec::new(), notified.clone());
    }
    let previous_ids: HashSet<i64> = previous
        .iter()
        .map(|a| num_field(a, "Id"))
        .filter(|id| *id > 0)
        .collect();
    let mut next = notified.clone();
    let mut changes = Vec::new();
    for assignment in current {
        let id = num_field(assignment, "Id");
        let deadline = str_field(assignment, "InleverenVoor");
        let titel = opt_string_field(assignment, "Titel", "Opdracht");
        if id > 0 && !previous_ids.contains(&id) {
            changes.push(DeadlineChange {
                id,
                title: format!("Nieuwe opdracht: {titel}"),
                deadline,
            });
            next.insert(id.to_string(), now_ms);
            continue;
        }
        if id > 0 && !deadline.is_empty() {
            let Some(deadline_ms) = parse_magister_date(&deadline) else {
                continue;
            };
            if deadline_ms > now_ms && deadline_ms <= now_ms.saturating_add(ONE_DAY_MS) {
                let key = id.to_string();
                if !next.contains_key(&key) {
                    changes.push(DeadlineChange {
                        id,
                        title: format!("Deadline nabij: {titel}"),
                        deadline,
                    });
                    next.insert(key, now_ms);
                }
            }
        }
    }
    (changes, next)
}

fn prune_notified_deadlines(map: &BTreeMap<String, i64>, now_ms: i64) -> BTreeMap<String, i64> {
    let mut out = BTreeMap::new();
    for (key, ts) in map {
        if now_ms.saturating_sub(*ts) < DEADLINE_TTL_MS {
            out.insert(key.clone(), *ts);
        }
    }
    out
}

fn format_time_until(deadline: &str, now_ms: i64) -> String {
    let Some(deadline_ms) = parse_magister_date(deadline) else {
        return "binnenkort".to_string();
    };
    let diff_hours = ((deadline_ms - now_ms) as f64 / 3_600_000.0).floor() as i64;
    if diff_hours < 1 {
        return "minder dan 1 uur".to_string();
    }
    if diff_hours < 24 {
        return format!("{diff_hours} uur");
    }
    format!("{} dag(en)", (diff_hours as f64 / 24.0).floor() as i64)
}

// ─── Calendar ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct DayWindow {
    from: String,
    to: String,
}

fn day_window(ms: i64, plus_days: i64) -> String {
    add_days(&today_amsterdam_ms(ms), plus_days)
}

fn window_overlap(a: &DayWindow, b: &DayWindow) -> DayWindow {
    DayWindow {
        from: if a.from > b.from {
            a.from.clone()
        } else {
            b.from.clone()
        },
        to: if a.to < b.to {
            a.to.clone()
        } else {
            b.to.clone()
        },
    }
}

fn event_str(event: &Value, key: &str) -> String {
    str_field(event, key).trim().to_string()
}

fn is_cancelled(event: &Value) -> bool {
    let status = num_field(event, "Status");
    status == 4 || status == 5
}

fn joined_names(event: &Value, key: &str) -> String {
    let Some(arr) = field(event, key).and_then(Value::as_array) else {
        return String::new();
    };
    let mut names: Vec<String> = arr
        .iter()
        .map(|item| str_field(item, "Naam"))
        .filter(|s| !s.is_empty())
        .collect();
    names.sort();
    names.join(", ")
}

fn room(event: &Value) -> String {
    let loc = str_field(event, "Lokatie").trim().to_string();
    if !loc.is_empty() {
        loc
    } else {
        joined_names(event, "Lokalen")
    }
}

fn teachers(event: &Value) -> String {
    joined_names(event, "Docenten")
}

fn index_calendar_by_id(events: &[Value], window: &DayWindow) -> Vec<(i64, Value)> {
    let mut out: Vec<(i64, Value)> = Vec::new();
    for event in events {
        let id = num_field(event, "Id");
        if id <= 0 {
            continue;
        }
        let start = str_field(event, "Start").trim().to_string();
        let day: String = start.chars().take(10).collect();
        if day < window.from || day > window.to {
            continue;
        }
        if let Some(existing) = out.iter_mut().find(|(cur_id, _)| *cur_id == id) {
            existing.1 = event.clone();
        } else {
            out.push((id, event.clone()));
        }
    }
    out
}

fn calendar_entry(event: &Value, kinds: Vec<String>, previous: Option<&Value>) -> CalendarChange {
    let mut entry = CalendarChange {
        id: num_field(event, "Id"),
        title: str_field(event, "Omschrijving"),
        start: str_field(event, "Start"),
        end: str_field(event, "Einde"),
        kinds: kinds.clone(),
        old_start: None,
        old_end: None,
        old_room: None,
        new_room: None,
        old_teacher: None,
        new_teacher: None,
    };
    if let Some(previous) = previous {
        if kinds.iter().any(|k| k == "moved") {
            entry.old_start = Some(str_field(previous, "Start"));
            entry.old_end = Some(str_field(previous, "Einde"));
        }
        if kinds.iter().any(|k| k == "room") {
            entry.old_room = Some(room(previous));
            entry.new_room = Some(room(event));
        }
        if kinds.iter().any(|k| k == "teacher") {
            entry.old_teacher = Some(teachers(previous));
            entry.new_teacher = Some(teachers(event));
        }
    }
    entry
}

pub fn diff_calendar_changes(
    previous: &[Value],
    current: &[Value],
    previous_sync_ms: i64,
    now_ms: i64,
) -> Vec<CalendarChange> {
    if previous_sync_ms <= 0 {
        return Vec::new();
    }
    let prev_window = DayWindow {
        from: day_window(previous_sync_ms, 0),
        to: day_window(previous_sync_ms, 1),
    };
    let cur_window = DayWindow {
        from: day_window(now_ms, 0),
        to: day_window(now_ms, 1),
    };
    let window = window_overlap(&prev_window, &cur_window);
    if window.from > window.to {
        return Vec::new();
    }
    let prev_by_id = index_calendar_by_id(previous, &window);
    let cur_by_id = index_calendar_by_id(current, &window);
    // Magister Start values are UTC instants (Z), so comparing their UTC
    // prefix against the current UTC instant is intentional.
    let now_utc_iso = utc_iso_seconds(now_ms);
    let mut out = Vec::new();
    for (id, cur) in &cur_by_id {
        let prev = prev_by_id
            .iter()
            .find(|(prev_id, _)| prev_id == id)
            .map(|(_, v)| v);
        let Some(prev) = prev else {
            out.push(calendar_entry(cur, vec!["new".to_string()], None));
            continue;
        };
        let mut kinds: Vec<String> = Vec::new();
        let cur_cancelled = is_cancelled(cur);
        if cur_cancelled && !is_cancelled(prev) {
            kinds.push("cancelled".into());
        } else if !cur_cancelled {
            if event_str(cur, "Start") != event_str(prev, "Start")
                || event_str(cur, "Einde") != event_str(prev, "Einde")
            {
                kinds.push("moved".into());
            }
            if room(cur) != room(prev) {
                kinds.push("room".into());
            }
            if teachers(cur) != teachers(prev) {
                kinds.push("teacher".into());
            }
        }
        if !kinds.is_empty() {
            out.push(calendar_entry(cur, kinds, Some(prev)));
        }
    }
    for (id, prev) in &prev_by_id {
        if cur_by_id.iter().any(|(cur_id, _)| cur_id == id) || is_cancelled(prev) {
            continue;
        }
        let start19: String = event_str(prev, "Start").chars().take(19).collect();
        if start19 <= now_utc_iso {
            continue;
        }
        out.push(calendar_entry(prev, vec!["removed".to_string()], None));
    }
    out
}

fn describe_calendar_change(change: &CalendarChange) -> String {
    let title = if change.title.is_empty() {
        "Afspraak".to_string()
    } else {
        change.title.clone()
    };
    let has = |kind: &str| change.kinds.iter().any(|k| k == kind);
    if has("cancelled") {
        return format!("{title} vervalt");
    }
    if has("removed") {
        return format!("{title} is verwijderd");
    }
    if has("new") {
        return format!("Nieuw: {title}");
    }
    if has("moved") {
        return format!("{title} is verplaatst");
    }
    if has("room") {
        return format!("{title}: ander lokaal");
    }
    if has("teacher") {
        return format!("{title}: andere docent");
    }
    title
}

pub fn calendar_notification_text(changes: &[CalendarChange]) -> (String, String) {
    if changes.is_empty() {
        return ("Agenda gewijzigd".to_string(), String::new());
    }
    let first = describe_calendar_change(&changes[0]);
    if changes.len() == 1 {
        return ("Agenda gewijzigd".to_string(), first);
    }
    (
        format!("{} agendawijzigingen", changes.len()),
        format!("{first} en {} andere(n)", changes.len() - 1),
    )
}

// ─── Scores ─────────────────────────────────────────────────────────────────

pub fn calculate_relevance_score(
    messages: i64,
    grades: i64,
    deadlines: i64,
    calendar_changes: i64,
) -> i64 {
    let mut score = 0i64;
    score += (messages * 10).min(40);
    score += (grades * 15).min(60);
    score += (deadlines * 20).min(80);
    score += (calendar_changes * 5).min(20);
    score.min(100)
}

// ─── Main diff ──────────────────────────────────────────────────────────────

pub fn diff_notify(
    previous: Option<&NotifyBaseline>,
    current: &NotifySections,
    now_ms: i64,
    options: &DiffOptions,
) -> DiffResult {
    let mut events: Vec<NotifyEvent> = Vec::new();
    let previous_deadlines = previous
        .map(|p| p.notified_deadlines.clone())
        .unwrap_or_default();

    let prev_messages = previous.and_then(|p| p.messages.as_ref());
    let prev_grades = previous.and_then(|p| p.grades.as_ref());
    let prev_assignments = previous.and_then(|p| p.assignments.as_ref());
    let prev_calendar = previous.and_then(|p| p.calendar.as_ref());

    // v1->v2 migration seeds only the grade baseline once so already-existing
    // recent grades without CijferId never flood notifications.
    let seed_grades_silently = previous.is_some_and(|p| p.version < STATE_VERSION);
    let mut state = NotifyBaseline {
        version: STATE_VERSION,
        messages: prev_messages.cloned(),
        grades: prev_grades.cloned(),
        assignments: prev_assignments.cloned(),
        calendar: prev_calendar.cloned(),
        calendar_synced_at: previous.and_then(|p| p.calendar_synced_at),
        notified_deadlines: prune_notified_deadlines(&previous_deadlines, now_ms),
        missing_grades: previous
            .and_then(|p| p.missing_grades.clone())
            .filter(|m| !m.is_empty()),
        last_sync: Some(now_ms),
        auth_rejected_at: None,
        auth_rejected_store_stamp: None,
    };
    let mut message_count = 0i64;
    let mut grade_count = 0i64;
    let mut deadline_count = 0i64;
    let mut calendar_count = 0i64;

    if let Some(messages) = &current.messages {
        state.messages = Some(messages.clone());
        let fresh = detect_new_messages(prev_messages, messages);
        message_count = fresh.len() as i64;
        if let Some(first) = fresh.first() {
            let first = *first;
            let title = if fresh.len() == 1 {
                "Nieuw bericht".to_string()
            } else {
                format!("{} nieuwe berichten", fresh.len())
            };
            let body = if fresh.len() == 1 {
                format!(
                    "{}: {}",
                    extract_sender_name(first),
                    str_field(first, "onderwerp")
                )
            } else {
                format!(
                    "Van: {} en {} andere(n)",
                    extract_sender_name(first),
                    fresh.len() - 1
                )
            };
            events.push(NotifyEvent {
                event_type: "message".into(),
                page: "messages".into(),
                id: Some(num_field(first, "id").to_string()),
                title,
                body,
                relevance: None,
                changes: None,
            });
        }
    }

    if let Some(grades) = &current.grades {
        state.grades = Some(sanitize_grades_for_state(grades));
        let valid_prev_missing =
            prune_missing_grades(previous.and_then(|p| p.missing_grades.as_ref()), now_ms);
        let next_missing =
            reconcile_missing_grades(prev_grades, &valid_prev_missing, grades, now_ms);
        state.missing_grades = if next_missing.is_empty() {
            None
        } else {
            Some(next_missing)
        };
        let fresh = detect_new_grades(
            prev_grades,
            grades,
            &valid_prev_missing,
            seed_grades_silently,
        );
        grade_count = fresh.len() as i64;
        if let Some(first) = fresh.first() {
            let first = *first;
            let first_id = num_field(first, "CijferId");
            let revealed = !options.grade_reveal || options.opened_grade_ids.contains(&first_id);
            let title = if fresh.len() == 1 {
                "Nieuw cijfer".to_string()
            } else {
                format!("{} nieuwe cijfers", fresh.len())
            };
            let body = if revealed {
                if fresh.len() == 1 {
                    format!(
                        "{}: {}",
                        extract_course_name(first),
                        str_field(first, "CijferStr")
                    )
                } else {
                    format!(
                        "Laatste: {} ({})",
                        extract_course_name(first),
                        str_field(first, "CijferStr")
                    )
                }
            } else if fresh.len() == 1 {
                "Open Friday om je cijfer te bekijken".to_string()
            } else {
                "Open Friday om je nieuwe cijfers te bekijken".to_string()
            };
            events.push(NotifyEvent {
                event_type: "grade".into(),
                page: "grades".into(),
                id: Some(grade_key(first)),
                title,
                body,
                relevance: None,
                changes: None,
            });
        }
    }

    if let Some(assignments) = &current.assignments {
        state.assignments = Some(assignments.clone());
        let base_notified = state.notified_deadlines.clone();
        let (changes, notified) =
            detect_assignment_changes(prev_assignments, assignments, &base_notified, now_ms);
        state.notified_deadlines = notified;
        deadline_count = changes.len() as i64;
        if let Some(first) = changes.first() {
            events.push(NotifyEvent {
                event_type: "deadline".into(),
                page: "assignments".into(),
                id: Some(first.id.to_string()),
                title: format!(
                    "Deadline over {}",
                    format_time_until(&first.deadline, now_ms)
                ),
                body: first.title.clone(),
                relevance: None,
                changes: None,
            });
        }
    }

    if let Some(calendar) = &current.calendar {
        state.calendar = Some(calendar.clone());
        let changes = match prev_calendar {
            Some(prev) => diff_calendar_changes(
                prev,
                calendar,
                previous.and_then(|p| p.calendar_synced_at).unwrap_or(0),
                now_ms,
            ),
            None => Vec::new(),
        };
        calendar_count = changes.len() as i64;
        if !changes.is_empty() {
            let (title, body) = calendar_notification_text(&changes);
            let changes_json: Vec<Value> = changes.iter().map(|c| c.to_json()).collect();
            events.push(NotifyEvent {
                event_type: "calendar".into(),
                page: "calendar".into(),
                id: Some(changes[0].id.to_string()),
                title,
                body,
                relevance: None,
                changes: Some(changes_json),
            });
        }
        state.calendar_synced_at = Some(now_ms);
    }

    let relevance =
        calculate_relevance_score(message_count, grade_count, deadline_count, calendar_count);
    for event in events.iter_mut() {
        event.relevance = Some(relevance);
    }

    DiffResult { events, state }
}

// ─── Golden fixture input parsing (CLI --dry-run --input / tests) ───────────

pub fn parse_previous(value: Option<&Value>) -> Result<Option<NotifyBaseline>, String> {
    let Some(v) = value else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    serde_json::from_value::<NotifyBaseline>(v.clone())
        .map(Some)
        .map_err(|e| format!("previous: {e}"))
}

pub fn diff_from_input(input: &Value) -> Result<DiffResult, String> {
    let now_ms = input
        .get("nowMs")
        .and_then(Value::as_i64)
        .ok_or_else(|| "nowMs ontbreekt".to_string())?;
    let previous = parse_previous(input.get("previous"))?;
    let current_value = input.get("current").cloned().unwrap_or_else(|| json!({}));
    let current: NotifySections =
        serde_json::from_value(current_value).map_err(|e| format!("current: {e}"))?;
    let options = DiffOptions::from_json(input.get("options"));
    Ok(diff_notify(previous.as_ref(), &current, now_ms, &options))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../shared/notify-spec");

    #[test]
    fn shared_golden_fixtures_match_ts() {
        let dir = std::fs::read_dir(FIXTURE_DIR).expect("shared/notify-spec readable");
        let mut files: Vec<_> = dir
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("json"))
            .collect();
        files.sort();
        assert!(!files.is_empty(), "no shared/notify-spec fixtures found");
        for path in files {
            let raw = std::fs::read_to_string(&path).expect("read fixture");
            let fixture: Value = serde_json::from_str(&raw).expect("fixture json");
            let result = diff_from_input(&fixture).expect("diff fixture");
            let expected = fixture.get("expected").expect("expected field");
            let actual = serde_json::to_value(&result).expect("serialize result");
            assert_eq!(
                &actual,
                expected,
                "fixture mismatch: {}",
                path.file_name().unwrap().to_string_lossy()
            );
        }
    }

    #[test]
    fn hidden_grade_sentinel_never_leaks_in_rust_diff() {
        let value_sentinel = "SENTINEL-RUST-9,87";
        let course_sentinel = "SENTINEL-RUST-VAK";
        let column_sentinel = "SENTINEL-RUST-KOLOM";
        let previous: NotifyBaseline = serde_json::from_value(json!({
            "version": 2,
            "grades": [{"CijferId": 1}],
            "calendarSyncedAt": 1,
            "notifiedDeadlines": {},
            "lastSync": 1
        }))
        .unwrap();
        let current: NotifySections = serde_json::from_value(json!({
            "grades": [
                {"CijferId": 1, "CijferStr": "7,5"},
                {
                    "CijferId": 2,
                    "CijferStr": value_sentinel,
                    "CijferKolom": {"KolomOmschrijving": column_sentinel},
                    "Vak": {"Omschrijving": course_sentinel, "Afkorting": "SR"}
                }
            ]
        }))
        .unwrap();
        let result = diff_notify(Some(&previous), &current, 10, &DiffOptions::default());
        let text = serde_json::to_string(&result).unwrap();
        for sentinel in [value_sentinel, course_sentinel, column_sentinel] {
            assert!(!text.contains(sentinel), "leaked {sentinel}: {text}");
        }
        assert_eq!(result.events.len(), 1);
        assert_eq!(
            result.events[0].body,
            "Open Friday om je cijfer te bekijken"
        );
        assert_eq!(
            result.state.grades,
            Some(vec![json!({"CijferId": 1}), json!({"CijferId": 2})])
        );
    }

    #[test]
    fn missing_cijferid_fallback_identity_notifies_once_without_value_leak() {
        let value_sentinel = "SENTINEL-FALLBACK-9,87";
        let previous: NotifyBaseline = serde_json::from_value(json!({
            "version": STATE_VERSION,
            "grades": [{"CijferId": 1}],
            "calendarSyncedAt": 1,
            "notifiedDeadlines": {},
            "lastSync": 1
        }))
        .unwrap();
        let fallback = json!({
            "CijferStr": value_sentinel,
            "CijferKolom": {"KolomOmschrijving": "toets 2"},
            "Vak": {"Omschrijving": "Wiskunde", "Afkorting": "WI"},
            "DatumIngevoerd": "2026-12-06"
        });
        let current: NotifySections = serde_json::from_value(json!({
            "grades": [
                {"CijferId": 1, "CijferStr": "7,5"},
                fallback.clone()
            ]
        }))
        .unwrap();
        let result = diff_notify(Some(&previous), &current, 10, &DiffOptions::default());
        let text = serde_json::to_string(&result).unwrap();
        assert!(!text.contains(value_sentinel), "leaked value: {text}");
        assert_eq!(result.events.len(), 1);
        assert_eq!(
            result.events[0].id.as_deref(),
            Some("k:Wiskunde|toets 2|2026-12-06")
        );
        assert_eq!(
            result.events[0].body,
            "Open Friday om je cijfer te bekijken"
        );
        assert_eq!(
            result.state.grades,
            Some(vec![
                json!({"CijferId": 1}),
                json!({"Key": "k:Wiskunde|toets 2|2026-12-06"})
            ])
        );

        // Same identity across runs, even when the value changes.
        let mut changed = fallback;
        changed["CijferStr"] = json!("9,9");
        let current2: NotifySections = serde_json::from_value(json!({
            "grades": [{"CijferId": 1}, changed]
        }))
        .unwrap();
        let second = diff_notify(Some(&result.state), &current2, 20, &DiffOptions::default());
        assert!(second.events.is_empty());
        assert_eq!(second.state.grades, result.state.grades);
    }

    #[test]
    fn missing_cijferid_fallback_uses_vaknaam_and_omschrijving() {
        let previous: NotifyBaseline = serde_json::from_value(json!({
            "version": STATE_VERSION,
            "grades": [],
            "notifiedDeadlines": {},
            "lastSync": 1
        }))
        .unwrap();
        let current: NotifySections = serde_json::from_value(json!({
            "grades": [{
                "CijferId": 0,
                "CijferStr": "6,0",
                "vakNaam": "Frans",
                "omschrijving": "mondeling",
                "DatumIngevoerd": "2026-12-06"
            }]
        }))
        .unwrap();
        let options = DiffOptions {
            grade_reveal: false,
            opened_grade_ids: Vec::new(),
        };
        let result = diff_notify(Some(&previous), &current, 10, &options);
        assert_eq!(
            result.events[0].id.as_deref(),
            Some("k:Frans|mondeling|2026-12-06")
        );
        assert_eq!(result.events[0].body, "Frans: 6,0");
        assert_eq!(
            result.state.grades,
            Some(vec![json!({"Key": "k:Frans|mondeling|2026-12-06"})])
        );
    }

    #[test]
    fn v1_state_migration_seeds_only_grades_silently() {
        let previous: NotifyBaseline = serde_json::from_value(json!({
            "version": 1,
            "messages": [{"id": 1, "onderwerp": "oud", "van": {"naam": "Test"}}],
            "grades": [{"CijferId": 1}],
            "notifiedDeadlines": {},
            "lastSync": 1
        }))
        .unwrap();
        let current: NotifySections = serde_json::from_value(json!({
            "messages": [
                {"id": 1, "onderwerp": "oud", "van": {"naam": "Test"}},
                {"id": 2, "onderwerp": "nieuw", "van": {"naam": "Test"}}
            ],
            "grades": [
                {"CijferId": 1, "CijferStr": "7,5"},
                {"CijferId": 2, "CijferStr": "8,0"},
                {
                    "CijferStr": "9,1",
                    "CijferKolom": {"KolomOmschrijving": "toets 3"},
                    "Vak": {"Omschrijving": "Wiskunde"},
                    "DatumIngevoerd": "2026-12-06"
                }
            ]
        }))
        .unwrap();
        let result = diff_notify(Some(&previous), &current, 10, &DiffOptions::default());
        assert_eq!(result.state.version, STATE_VERSION);
        assert_eq!(result.events.len(), 1);
        assert_eq!(result.events[0].event_type, "message");
        assert_eq!(
            result.state.grades,
            Some(vec![
                json!({"CijferId": 1}),
                json!({"CijferId": 2}),
                json!({"Key": "k:Wiskunde|toets 3|2026-12-06"})
            ])
        );

        let after: NotifySections = serde_json::from_value(json!({
            "grades": [
                {"CijferId": 1},
                {"CijferId": 2},
                {
                    "CijferStr": "9,1",
                    "CijferKolom": {"KolomOmschrijving": "toets 3"},
                    "Vak": {"Omschrijving": "Wiskunde"},
                    "DatumIngevoerd": "2026-12-06"
                }
            ]
        }))
        .unwrap();
        let next = diff_notify(Some(&result.state), &after, 20, &DiffOptions::default());
        assert!(next.events.is_empty());
    }

    #[test]
    fn relevance_and_calendar_text_match_android() {
        assert_eq!(calculate_relevance_score(1, 1, 1, 1), 50);
        assert_eq!(calculate_relevance_score(10, 10, 10, 10), 100);
        assert_eq!(calculate_relevance_score(0, 0, 0, 0), 0);
        let changes = vec![CalendarChange {
            id: 1,
            title: "Nederlands".into(),
            start: String::new(),
            end: String::new(),
            kinds: vec!["cancelled".into()],
            old_start: None,
            old_end: None,
            old_room: None,
            new_room: None,
            old_teacher: None,
            new_teacher: None,
        }];
        assert_eq!(calendar_notification_text(&changes).1, "Nederlands vervalt");
    }

    #[test]
    fn corrupt_fixture_inputs_do_not_panic() {
        let _ = diff_from_input(&json!({}));
        let _ = diff_from_input(&json!({"nowMs": 1, "previous": "kapot", "current": 5}));
        let state = parse_previous(Some(&json!("not an object")));
        assert!(state.is_err());
    }
}
