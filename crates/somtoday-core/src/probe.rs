//! Stage 4 Somtoday probe report and privacy sanitizer.
//!
//! Runs each planned read-only GET once (500 ms apart by default), records
//! only sanitized observations (JSON paths/types/null counts, allow-listed raw
//! scalar values, masked patterns for grades/dates, and `wijzigingOmschrijving`
//! `verval` booleans), and derives yes/no questions for the official-app
//! comparison. No raw student data, ids, UUIDs, dates, grades, messages or
//! error text are ever emitted.

use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::amsterdam_time;
use crate::client::{parse_content_range, Accept, ApiClient, ClientError, GetOptions};

pub use crate::trace::{
    LoginPageTrace, LoginTrace, LoginTraceEvent, StateCheck, TokenResponseTrace,
};

const PROBE_RANGE_END: u64 = 99;
const DEFAULT_MIN_INTERVAL_MS: u64 = 500;

/// Report metadata. `generated_at` is UTC RFC3339 (the report's only UTC
/// timestamp; calendar probe dates use Europe/Amsterdam).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeMetadata {
    pub generated_at: String,
    pub overall_available: bool,
    #[serde(default)]
    pub error_class: Option<String>,
}

/// One JSON path observation. Array element paths gain `[]`
/// (`items[].vak.naam`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsonPathStat {
    pub path: String,
    /// Canonical type names in order: object, array, string, number, bool,
    /// null.
    pub types: Vec<String>,
    pub null_count: usize,
    /// Number of scalar/container values observed at this path.
    pub count: usize,
}

/// Safe sanitized observation for one planned request (or skipped entry).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeRequest {
    pub domain: String,
    pub method: String,
    pub path_template: String,
    #[serde(default)]
    pub status: Option<u16>,
    pub ok: bool,
    pub available: bool,
    #[serde(default)]
    pub skipped_reason: Option<String>,
    #[serde(default)]
    pub count: Option<usize>,
    #[serde(default)]
    pub content_range_total: Option<u64>,
    #[serde(default)]
    pub json_paths: Vec<JsonPathStat>,
    #[serde(default)]
    pub allowed_values: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub patterns: BTreeMap<String, Vec<String>>,
    /// For `wijzigingOmschrijving`: whether any value at the path contained
    /// `verval` (case-insensitive).
    #[serde(default)]
    pub contains_verval: BTreeMap<String, bool>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub error_class: Option<String>,
}

/// Mapper health entry. Stage 4a defines the shape and accepts caller-injected
/// entries through [`ProbeOptions::mapper_health`]; Stage 5 supplies real
/// numbers.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct MapperHealth {
    pub target: String,
    pub received: usize,
    pub mapped: usize,
    pub dropped: usize,
    #[serde(default)]
    pub empty_target_fields: Vec<String>,
}

/// Yes/no comparison questions derived from observed responses. `None` means
/// no relevant response was observed (skipped/unavailable).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeQuestions {
    #[serde(default)]
    pub cancelled_lesson_shown: Option<bool>,
    #[serde(default)]
    pub test_shown: Option<bool>,
    #[serde(default)]
    pub letter_grade_shown: Option<bool>,
    #[serde(default)]
    pub retake_shown: Option<bool>,
}

/// Serializable probe report shown/saved by Stage 4b test mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeReport {
    pub metadata: ProbeMetadata,
    pub login: LoginTrace,
    #[serde(default)]
    pub requests: Vec<ProbeRequest>,
    #[serde(default)]
    pub mapper_health: Vec<MapperHealth>,
    #[serde(default)]
    pub questions: ProbeQuestions,
}

impl ProbeReport {
    /// Construct a valid failure report when login failed: no requests run,
    /// only the safe login trace and error class. Saveable like a full report.
    pub fn login_failure(trace: LoginTrace, error_class: impl Into<String>) -> Self {
        let error_class = error_class.into();
        let mut login = trace;
        login.success = false;
        if login.error_class.is_none() {
            login.error_class = Some(error_class.clone());
        }
        Self {
            metadata: ProbeMetadata {
                generated_at: Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true),
                overall_available: false,
                error_class: Some(error_class),
            },
            login,
            requests: Vec::new(),
            mapper_health: Vec::new(),
            questions: ProbeQuestions::default(),
        }
    }
}

/// Probe execution options. Defaults to a 500 ms interval between actual GETs
/// and empty mapper health.
#[derive(Debug, Clone)]
pub struct ProbeOptions {
    pub now: DateTime<Utc>,
    pub min_interval: Duration,
    pub mapper_health: Vec<MapperHealth>,
}

impl Default for ProbeOptions {
    fn default() -> Self {
        Self {
            now: Utc::now(),
            min_interval: Duration::from_millis(DEFAULT_MIN_INTERVAL_MS),
            mapper_health: Vec::new(),
        }
    }
}

impl ProbeOptions {
    pub fn new(now: DateTime<Utc>, min_interval: Duration) -> Self {
        Self {
            now,
            min_interval,
            mapper_health: Vec::new(),
        }
    }

    pub fn with_mapper_health(mut self, mapper_health: Vec<MapperHealth>) -> Self {
        self.mapper_health = mapper_health;
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Restriction {
    Rooster,
    Huiswerk,
    Cijfers,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Observation {
    None,
    Schedule,
    Homework,
    Grades,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RequestRole {
    Other,
    Account,
    Placements,
}

#[derive(Debug, Clone)]
struct PlannedRequest {
    domain: &'static str,
    path: String,
    query: Vec<(String, String)>,
    path_template: String,
    range: bool,
    restriction: Option<Restriction>,
    skip_reason: Option<&'static str>,
    note: Option<String>,
    observation: Observation,
    role: RequestRole,
}

#[derive(Debug, Clone, Copy)]
struct Restrictions {
    rooster: bool,
    huiswerk: bool,
    cijfers: bool,
}

impl Default for Restrictions {
    fn default() -> Self {
        // Unknown flags count as allowed; the API itself still answers 403.
        Self {
            rooster: true,
            huiswerk: true,
            cijfers: true,
        }
    }
}

impl Restrictions {
    fn parse_account(&mut self, body: &Value, student_id: &str) {
        let Some(items) = body
            .get("additionalObjects")
            .and_then(|value| value.get("restricties"))
            .and_then(|value| value.get("items"))
            .and_then(Value::as_array)
        else {
            return;
        };
        let target = student_id.trim();
        let selected = items
            .iter()
            .find(|item| {
                item.get("leerlingId")
                    .map(|value| match value {
                        Value::Number(number) => number.to_string() == target,
                        Value::String(text) => text.trim() == target,
                        _ => false,
                    })
                    .unwrap_or(false)
            })
            .or_else(|| {
                if items.len() == 1 {
                    items.first()
                } else {
                    None
                }
            });
        let Some(item) = selected else {
            return;
        };
        if let Some(value) = item.get("roosterBekijkenAan").and_then(Value::as_bool) {
            self.rooster = value;
        }
        if let Some(value) = item.get("huiswerkBekijkenAan").and_then(Value::as_bool) {
            self.huiswerk = value;
        }
        if let Some(value) = item.get("cijfersBekijkenAan").and_then(Value::as_bool) {
            self.cijfers = value;
        }
    }

    fn denies(&self, restriction: Restriction) -> bool {
        match restriction {
            Restriction::Rooster => !self.rooster,
            Restriction::Huiswerk => !self.huiswerk,
            Restriction::Cijfers => !self.cijfers,
        }
    }
}

#[derive(Default)]
struct QuestionAccumulator {
    schedule_seen: bool,
    homework_seen: bool,
    grades_seen: bool,
    cancelled: bool,
    test: bool,
    letter: bool,
    retake: bool,
}

impl QuestionAccumulator {
    fn observe(&mut self, observation: Observation, body: &Value) {
        match observation {
            Observation::None => {}
            Observation::Schedule => {
                self.schedule_seen = true;
                walk_questions(body, QuestionMode::Schedule, self);
            }
            Observation::Homework => {
                self.homework_seen = true;
                walk_questions(body, QuestionMode::Homework, self);
            }
            Observation::Grades => {
                self.grades_seen = true;
                walk_questions(body, QuestionMode::Grades, self);
            }
        }
    }

    fn finish(&self) -> ProbeQuestions {
        ProbeQuestions {
            cancelled_lesson_shown: if self.schedule_seen {
                Some(self.cancelled)
            } else {
                None
            },
            test_shown: if self.schedule_seen || self.homework_seen {
                Some(self.test)
            } else {
                None
            },
            letter_grade_shown: if self.grades_seen {
                Some(self.letter)
            } else {
                None
            },
            retake_shown: if self.grades_seen {
                Some(self.retake)
            } else {
                None
            },
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum QuestionMode {
    Schedule,
    Homework,
    Grades,
}

fn non_empty_string(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .map(|text| !text.trim().is_empty())
        .unwrap_or(false)
}

fn is_cancelled_text(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("verval")
        || matches!(
            text.trim().to_ascii_uppercase().as_str(),
            "GEANNULEERD" | "VERVALLEN" | "CANCELLED" | "4007"
        )
}

fn is_test_type(text: &str) -> bool {
    let upper = text.trim().to_ascii_uppercase();
    upper.contains("TOETS") || upper == "EXAMEN" || upper.contains("EXAMEN")
}

fn is_geen_retake(text: &str) -> bool {
    matches!(
        text.trim().to_ascii_lowercase().as_str(),
        "" | "geen" | "none" | "nee" | "false" | "0"
    )
}

fn walk_questions(value: &Value, mode: QuestionMode, acc: &mut QuestionAccumulator) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                match mode {
                    QuestionMode::Schedule => {
                        if key == "wijzigingOmschrijving" {
                            if let Some(text) = child.as_str() {
                                if is_cancelled_text(text) {
                                    acc.cancelled = true;
                                }
                            }
                        }
                        if key == "afspraakItemType" || key == "type" || key == "huiswerkType" {
                            if let Some(text) = child.as_str() {
                                if is_test_type(text) {
                                    acc.test = true;
                                }
                            }
                        }
                        if matches!(key.as_str(), "status" | "afspraakStatus") {
                            if let Some(text) = child.as_str() {
                                if is_cancelled_text(text) {
                                    acc.cancelled = true;
                                }
                            }
                        }
                    }
                    QuestionMode::Homework => {
                        if key == "huiswerkType" || key == "type" {
                            if let Some(text) = child.as_str() {
                                if is_test_type(text) {
                                    acc.test = true;
                                }
                            }
                        }
                        if key == "toetssoort"
                            && (non_empty_string(Some(child))
                                || child.as_object().map(|o| !o.is_empty()).unwrap_or(false))
                        {
                            acc.test = true;
                        }
                    }
                    QuestionMode::Grades => {
                        if key == "isLabel" && child.as_bool() == Some(true) {
                            acc.letter = true;
                        }
                        if matches!(
                            key.as_str(),
                            "formattedResultaat"
                                | "formattedEerstePoging"
                                | "formattedHerkansing1"
                                | "formattedHerkansing2"
                                | "label"
                                | "labelAfkorting"
                                | "resultaatLabelAfkorting"
                                | "resultaat"
                                | "geldendResultaat"
                        ) {
                            if let Some(text) = child.as_str() {
                                if text.chars().any(|c| c.is_ascii_alphabetic()) {
                                    acc.letter = true;
                                }
                            }
                        }
                        if key == "herkansing" {
                            match child {
                                Value::String(text) => {
                                    if !is_geen_retake(text) {
                                        acc.retake = true;
                                    }
                                }
                                Value::Bool(true) => acc.retake = true,
                                Value::Number(number) => {
                                    if number.as_f64().unwrap_or(0.0) > 0.0 {
                                        acc.retake = true;
                                    }
                                }
                                Value::Object(map) => {
                                    if !map.is_empty() {
                                        acc.retake = true;
                                    }
                                }
                                Value::Array(items) => {
                                    if !items.is_empty() {
                                        acc.retake = true;
                                    }
                                }
                                _ => {}
                            }
                        }
                        if key == "herkansingsnummer" {
                            let value = match child {
                                Value::Number(number) => number.as_f64().unwrap_or(0.0),
                                Value::String(text) => text.trim().parse::<f64>().unwrap_or(0.0),
                                _ => 0.0,
                            };
                            if value > 0.0 {
                                acc.retake = true;
                            }
                        }
                    }
                }
                walk_questions(child, mode, acc);
            }
        }
        Value::Array(items) => {
            for item in items {
                walk_questions(item, mode, acc);
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Privacy sanitizer
// ---------------------------------------------------------------------------

const TYPE_ORDER: [&str; 6] = ["object", "array", "string", "number", "bool", "null"];

#[derive(Default)]
struct PathAgg {
    types: [bool; 6],
    count: usize,
    null_count: usize,
}

fn type_index(value: &Value) -> usize {
    match value {
        Value::Object(_) => 0,
        Value::Array(_) => 1,
        Value::String(_) => 2,
        Value::Number(_) => 3,
        Value::Bool(_) => 4,
        Value::Null => 5,
    }
}

struct Sanitizer {
    stats: BTreeMap<String, PathAgg>,
    allowed: BTreeMap<String, Vec<String>>,
    patterns: BTreeMap<String, Vec<String>>,
    contains_verval: BTreeMap<String, bool>,
}

impl Sanitizer {
    fn new() -> Self {
        Self {
            stats: BTreeMap::new(),
            allowed: BTreeMap::new(),
            patterns: BTreeMap::new(),
            contains_verval: BTreeMap::new(),
        }
    }

    fn push_value(map: &mut BTreeMap<String, Vec<String>>, path: &str, value: String) {
        let entry = map.entry(path.to_string()).or_default();
        if !entry.iter().any(|existing| existing == &value) {
            entry.push(value);
        }
    }

    fn record_pattern(&mut self, path: &str, value: &Value) {
        if let Some(pattern) = mask_value(value) {
            Self::push_value(&mut self.patterns, path, pattern);
        }
    }

    fn walk(&mut self, value: &Value, path: &str, field_key: Option<&str>) {
        let type_index = type_index(value);
        let agg = self.stats.entry(path.to_string()).or_default();
        agg.types[type_index] = true;
        agg.count += 1;
        if value.is_null() {
            agg.null_count += 1;
        }

        match value {
            Value::Object(map) => {
                for (key, child) in map {
                    let safe_key = sanitize_key(key);
                    let child_path = if path.is_empty() {
                        safe_key
                    } else {
                        format!("{path}.{safe_key}")
                    };
                    self.walk(child, &child_path, Some(key.as_str()));
                }
            }
            Value::Array(items) => {
                let element_path = format!("{path}[]");
                for item in items {
                    self.walk(item, &element_path, field_key);
                }
            }
            Value::Null => {}
            Value::Bool(flag) => {
                let raw = if *flag { "true" } else { "false" };
                Self::push_value(&mut self.allowed, path, raw.to_string());
            }
            Value::String(_) | Value::Number(_) => {
                if let Some(key) = field_key {
                    if key == "wijzigingOmschrijving" {
                        if let Some(text) = value.as_str() {
                            let hit = text.to_lowercase().contains("verval");
                            let entry = self
                                .contains_verval
                                .entry(path.to_string())
                                .or_insert(false);
                            if hit {
                                *entry = true;
                            }
                        }
                        return;
                    }
                    if is_allowed_key(key, path) {
                        let raw = match value {
                            Value::String(text) => text.clone(),
                            Value::Number(number) => number.to_string(),
                            _ => unreachable!(),
                        };
                        Self::push_value(&mut self.allowed, path, raw);
                        return;
                    }
                    let lower = key.to_ascii_lowercase();
                    let grade_like = lower.contains("cijfer")
                        || lower.contains("resultaat")
                        || lower.contains("label")
                        || lower.contains("formatted");
                    let date_key = lower.contains("datum") || lower.contains("date");
                    if grade_like || date_key {
                        self.record_pattern(path, value);
                        return;
                    }
                }
                if let Some(text) = value.as_str() {
                    if looks_like_iso_date(text) {
                        self.record_pattern(path, value);
                    }
                }
            }
        }
    }

    fn finish(
        self,
    ) -> (
        Vec<JsonPathStat>,
        BTreeMap<String, Vec<String>>,
        BTreeMap<String, Vec<String>>,
        BTreeMap<String, bool>,
    ) {
        let paths = self
            .stats
            .into_iter()
            .map(|(path, agg)| {
                let types = TYPE_ORDER
                    .iter()
                    .enumerate()
                    .filter(|(index, _)| agg.types[*index])
                    .map(|(_, name)| (*name).to_string())
                    .collect();
                JsonPathStat {
                    path,
                    types,
                    null_count: agg.null_count,
                    count: agg.count,
                }
            })
            .collect();
        (paths, self.allowed, self.patterns, self.contains_verval)
    }
}

fn is_allowed_key(key: &str, path: &str) -> bool {
    matches!(
        key,
        "$type"
            | "type"
            | "afspraakItemType"
            | "bijzonderheid"
            | "huiswerkType"
            | "status"
            | "afspraakStatus"
            | "herkansing"
            | "affiliation"
            | "rel"
            | "inschrijfStatus"
    ) || (key == "status" && path.ends_with("statusNotifications[].status"))
}

fn looks_like_iso_date(text: &str) -> bool {
    let bytes = text.trim().as_bytes();
    bytes.len() >= 10
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[7] == b'-'
        && bytes[8..10].iter().all(u8::is_ascii_digit)
}

fn mask_text(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_ascii_digit() {
                '9'
            } else if c.is_ascii_alphabetic() || c.is_alphabetic() {
                'a'
            } else {
                c
            }
        })
        .collect()
}

fn mask_value(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(mask_text(text)),
        Value::Number(number) => Some(mask_text(&number.to_string())),
        _ => None,
    }
}

/// Sanitize arbitrary JSON object keys into a short safe identifier; keys with
/// unexpected characters/length are replaced by a deterministic opaque id so
/// arbitrary key text cannot leak.
fn sanitize_key(key: &str) -> String {
    if !key.is_empty()
        && key.len() <= 64
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$'))
    {
        return key.to_string();
    }
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in key.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("key_{hash:016x}")
}

fn count_items(body: &Value) -> Option<usize> {
    if let Some(array) = body.as_array() {
        return Some(array.len());
    }
    body.get("items").and_then(Value::as_array).map(Vec::len)
}

fn sanitize_body(
    body: &Value,
) -> (
    Vec<JsonPathStat>,
    BTreeMap<String, Vec<String>>,
    BTreeMap<String, Vec<String>>,
    BTreeMap<String, bool>,
) {
    let mut sanitizer = Sanitizer::new();
    sanitizer.walk(body, "", None);
    sanitizer.finish()
}

// ---------------------------------------------------------------------------
// Request planning
// ---------------------------------------------------------------------------

fn homework_additional_pairs() -> Vec<(String, String)> {
    // Evidence: somtoday-mcp/src/constants.ts:38-45.
    [
        "leerlingen",
        "swigemaaktVinkjes",
        "lesgroep",
        "leerlingenMetInleveringStatus",
        "leerlingProjectgroep",
        "studiewijzerId",
    ]
    .into_iter()
    .map(|value| ("additional".to_string(), value.to_string()))
    .collect()
}

fn initial_specs(student_id: &str) -> Vec<PlannedRequest> {
    vec![
        PlannedRequest {
            domain: "account",
            path: "account/me".to_string(),
            query: vec![("additional".into(), "restricties".into())],
            path_template: "/rest/v1/account/me?additional=restricties".to_string(),
            range: false,
            restriction: None,
            skip_reason: None,
            note: None,
            observation: Observation::None,
            role: RequestRole::Account,
        },
        PlannedRequest {
            domain: "student",
            path: format!("leerlingen/{student_id}"),
            query: vec![("additional".into(), "stamgroep".into())],
            path_template: "/rest/v1/leerlingen/{student}?additional=stamgroep".to_string(),
            range: false,
            restriction: None,
            skip_reason: None,
            note: None,
            observation: Observation::None,
            role: RequestRole::Other,
        },
        PlannedRequest {
            domain: "school_data",
            path: "leerlingen/verzorger/schoolgegevens".to_string(),
            query: Vec::new(),
            path_template: "/rest/v1/leerlingen/verzorger/schoolgegevens".to_string(),
            range: true,
            restriction: None,
            skip_reason: None,
            note: None,
            observation: Observation::None,
            role: RequestRole::Other,
        },
        PlannedRequest {
            domain: "school_year",
            path: "schooljaren/huidig".to_string(),
            query: Vec::new(),
            path_template: "/rest/v1/schooljaren/huidig".to_string(),
            range: false,
            restriction: None,
            skip_reason: None,
            note: None,
            observation: Observation::None,
            role: RequestRole::Other,
        },
        PlannedRequest {
            domain: "placements",
            path: "plaatsingen".to_string(),
            query: vec![
                ("leerling".into(), student_id.to_string()),
                ("additional".into(), "vestiging".into()),
            ],
            path_template: "/rest/v1/plaatsingen?leerling={student}&additional=vestiging"
                .to_string(),
            range: true,
            restriction: None,
            skip_reason: None,
            note: None,
            observation: Observation::None,
            role: RequestRole::Placements,
        },
    ]
}

fn schedule_specs(student_id: &str, now: DateTime<Utc>) -> Vec<PlannedRequest> {
    let mut specs = Vec::new();
    for offset in -4..=4 {
        let iso = amsterdam_time::iso_week_offset(now, offset);
        specs.push(PlannedRequest {
            domain: "timetable_week",
            path: format!(
                "afspraakitems/{student_id}/jaar/{}/week/{}",
                iso.year, iso.week
            ),
            query: vec![("additional".into(), "docentAfkortingen".into())],
            path_template: "/rest/v1/afspraakitems/{student}/jaar/{iso_year}/week/{iso_week}?additional=docentAfkortingen".to_string(),
            range: true,
            restriction: Some(Restriction::Rooster),
            skip_reason: None,
            note: Some(format!("week_offset={offset}")),
            observation: Observation::Schedule,
            role: RequestRole::Other,
        });
    }
    let (begin, end) = amsterdam_time::week_range(now, 4, 4);
    let begin_date = begin.format("%Y-%m-%d").to_string();
    let end_date = end.format("%Y-%m-%d").to_string();
    specs.push(PlannedRequest {
        domain: "timetable_legacy",
        path: "afspraken".to_string(),
        query: vec![
            ("begindatum".into(), begin_date),
            ("einddatum".into(), end_date),
            ("sort".into(), "asc-beginDatumTijd".into()),
            ("additional".into(), "vak".into()),
            ("additional".into(), "docentAfkortingen".into()),
            ("additional".into(), "leerlingen".into()),
        ],
        path_template: "/rest/v1/afspraken?begindatum={begin_date}&einddatum={end_date}&sort=asc-beginDatumTijd&additional=vak&additional=docentAfkortingen&additional=leerlingen".to_string(),
        range: true,
        restriction: Some(Restriction::Rooster),
        skip_reason: None,
        note: Some("weeks_-4_to_+4".to_string()),
        observation: Observation::Schedule,
        role: RequestRole::Other,
    });
    specs
}

fn homework_specs(student_id: &str, now: DateTime<Utc>) -> Vec<PlannedRequest> {
    let mut specs = Vec::new();
    let homework_additionals = homework_additional_pairs();
    let template_additionals = "&additional=leerlingen&additional=swigemaaktVinkjes&additional=lesgroep&additional=leerlingenMetInleveringStatus&additional=leerlingProjectgroep&additional=studiewijzerId";
    for offset in -1..=2 {
        let iso = amsterdam_time::iso_week_offset(now, offset);
        let jaar_week = format!("{}~{}", iso.year, iso.week);
        let week_number = iso.week.to_string();
        let note = Some(format!("week_offset={offset}"));

        for (domain, endpoint) in [
            ("homework_afspraak", "studiewijzeritemafspraaktoekenningen"),
            ("homework_dag", "studiewijzeritemdagtoekenningen"),
        ] {
            let mut query = vec![(
                "geenDifferentiatieOfGedifferentieerdVoorLeerling".to_string(),
                student_id.to_string(),
            )];
            query.extend(homework_additionals.clone());
            query.push(("jaarWeek".to_string(), jaar_week.clone()));
            specs.push(PlannedRequest {
                domain,
                path: endpoint.to_string(),
                query,
                path_template: format!(
                    "/rest/v1/{endpoint}?geenDifferentiatieOfGedifferentieerdVoorLeerling={{student}}{template_additionals}&jaarWeek={{year}}~{{week}}"
                ),
                range: true,
                restriction: Some(Restriction::Huiswerk),
                skip_reason: None,
                note: note.clone(),
                observation: Observation::Homework,
                role: RequestRole::Other,
            });
        }

        let mut query = vec![(
            "geenDifferentiatieOfGedifferentieerdVoorLeerling".to_string(),
            student_id.to_string(),
        )];
        query.extend(homework_additionals.clone());
        query.push(("weeknummer".to_string(), week_number));
        specs.push(PlannedRequest {
            domain: "homework_week",
            path: "studiewijzeritemweektoekenningen".to_string(),
            query,
            path_template: format!(
                "/rest/v1/studiewijzeritemweektoekenningen?geenDifferentiatieOfGedifferentieerdVoorLeerling={{student}}{template_additionals}&weeknummer={{week}}"
            ),
            range: true,
            restriction: Some(Restriction::Huiswerk),
            skip_reason: None,
            note,
            observation: Observation::Homework,
            role: RequestRole::Other,
        });
    }
    specs
}

fn grades_latest_spec(student_id: &str) -> PlannedRequest {
    let mut query: Vec<(String, String)> = Vec::new();
    for value in [
        "Toetskolom",
        "Deeltoetskolom",
        "Werkstukcijferkolom",
        "Advieskolom",
    ] {
        query.push(("type".into(), value.into()));
    }
    for value in [
        "vaknaam",
        "resultaatkolom",
        "naamalternatiefniveau",
        "vakuuid",
        "lichtinguuid",
    ] {
        query.push(("additional".into(), value.into()));
    }
    query.push(("sort".into(), "desc-geldendResultaatCijferInvoer".into()));
    PlannedRequest {
        domain: "grades_latest",
        path: format!("geldendvoortgangsdossierresultaten/leerling/{student_id}"),
        query,
        path_template: "/rest/v1/geldendvoortgangsdossierresultaten/leerling/{student}?type=Toetskolom&type=Deeltoetskolom&type=Werkstukcijferkolom&type=Advieskolom&additional=vaknaam&additional=resultaatkolom&additional=naamalternatiefniveau&additional=vakuuid&additional=lichtinguuid&sort=desc-geldendResultaatCijferInvoer".to_string(),
        range: true,
        restriction: Some(Restriction::Cijfers),
        skip_reason: None,
        note: None,
        observation: Observation::Grades,
        role: RequestRole::Other,
    }
}

fn placement_uuid(item: &Value) -> Option<String> {
    item.get("UUID")
        .or_else(|| item.get("uuid"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
}

/// Current UUID (`huidig == true`, fallback first) and the most recent other
/// placement (by `vanafDatum` descending).
fn placement_uuids(body: &Value) -> (Option<String>, Option<String>) {
    let items = body
        .get("items")
        .and_then(Value::as_array)
        .or_else(|| body.as_array());
    let Some(items) = items else {
        return (None, None);
    };
    let entries: Vec<(String, bool, String)> = items
        .iter()
        .filter_map(|item| {
            let uuid = placement_uuid(item)?;
            let current = item.get("huidig").and_then(Value::as_bool) == Some(true);
            let vanaf = item
                .get("vanafDatum")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            Some((uuid, current, vanaf))
        })
        .collect();
    let current_uuid = entries
        .iter()
        .find(|(_, current, _)| *current)
        .or_else(|| entries.first())
        .map(|(uuid, _, _)| uuid.clone());
    let mut previous: Option<(String, String)> = None;
    for (uuid, _, vanaf) in &entries {
        if Some(uuid) == current_uuid.as_ref() {
            continue;
        }
        if previous
            .as_ref()
            .map(|(_, best_vanaf)| vanaf > best_vanaf)
            .unwrap_or(true)
        {
            previous = Some((uuid.clone(), vanaf.clone()));
        }
    }
    (current_uuid, previous.map(|(uuid, _)| uuid))
}

fn grade_overview_spec(
    domain: &'static str,
    student_id: &str,
    placement: Option<&str>,
    skip_reason: Option<&'static str>,
    note: &str,
) -> PlannedRequest {
    let path = format!("geldendvoortgangsdossierresultaten/leerling/cijferoverzicht/{student_id}");
    let mut query = Vec::new();
    if let Some(uuid) = placement {
        query.push(("plaatsing".to_string(), uuid.to_string()));
    }
    PlannedRequest {
        domain,
        path,
        query,
        path_template: "/rest/v1/geldendvoortgangsdossierresultaten/leerling/cijferoverzicht/{student}?plaatsing={placement}".to_string(),
        range: false,
        restriction: Some(Restriction::Cijfers),
        skip_reason: if placement.is_some() { None } else { skip_reason },
        note: Some(note.to_string()),
        observation: Observation::Grades,
        role: RequestRole::Other,
    }
}

fn subject_averages_spec(
    placement: Option<&str>,
    skip_reason: Option<&'static str>,
) -> PlannedRequest {
    let path = match placement {
        Some(uuid) => format!("vakkeuzes/plaatsing/{uuid}/vakgemiddelden"),
        None => "vakkeuzes/plaatsing/{placement}/vakgemiddelden".to_string(),
    };
    PlannedRequest {
        domain: "subject_averages",
        path,
        query: Vec::new(),
        path_template: "/rest/v1/vakkeuzes/plaatsing/{placement}/vakgemiddelden".to_string(),
        range: false,
        restriction: Some(Restriction::Cijfers),
        skip_reason: if placement.is_some() {
            None
        } else {
            skip_reason
        },
        note: Some("current_placement".to_string()),
        observation: Observation::Grades,
        role: RequestRole::Other,
    }
}

fn trailing_specs(student_id: &str) -> Vec<PlannedRequest> {
    let mut conversation_query = [
        "verzondenDoorGebruiker",
        "verzenderCorrespondent",
        "ontvangerCorrespondenten",
        "aantalExtraOntvangers",
        "actiefVoorGebruiker",
    ]
    .into_iter()
    .map(|value| ("additional".to_string(), value.to_string()))
    .collect::<Vec<_>>();
    conversation_query.push(("alle".into(), "true".into()));

    vec![
        PlannedRequest {
            domain: "conversations",
            path: "boodschappen/conversaties".to_string(),
            query: conversation_query,
            path_template: "/rest/v1/boodschappen/conversaties?additional=verzondenDoorGebruiker&additional=verzenderCorrespondent&additional=ontvangerCorrespondenten&additional=aantalExtraOntvangers&additional=actiefVoorGebruiker&alle=true".to_string(),
            range: true,
            restriction: None,
            skip_reason: None,
            note: None,
            observation: Observation::None,
            role: RequestRole::Other,
        },
        PlannedRequest {
            domain: "absence",
            path: format!("leerlingen/{student_id}/registratieOverzicht"),
            query: vec![("periode".into(), "SCHOOLJAAR".into())],
            path_template:
                "/rest/v1/leerlingen/{student}/registratieOverzicht?periode=SCHOOLJAAR"
                    .to_string(),
            range: false,
            restriction: None,
            skip_reason: None,
            note: None,
            observation: Observation::None,
            role: RequestRole::Other,
        },
        PlannedRequest {
            domain: "holidays",
            path: format!("vakanties/leerling/{student_id}"),
            query: Vec::new(),
            path_template: "/rest/v1/vakanties/leerling/{student}".to_string(),
            range: true,
            restriction: None,
            skip_reason: None,
            note: None,
            observation: Observation::None,
            role: RequestRole::Other,
        },
    ]
}

fn client_error_status(error: &ClientError) -> Option<u16> {
    match error {
        ClientError::ApiNotAvailable { status }
        | ClientError::TokenRejected { status }
        | ClientError::RateLimited { status, .. }
        | ClientError::TooManyConsecutiveRejections { status }
        | ClientError::ServerError { status }
        | ClientError::HttpStatus { status } => Some(*status),
        ClientError::RefreshRejected { status, .. } => *status,
        ClientError::Network | ClientError::Decode | ClientError::InvalidApiBase => None,
    }
}

fn client_error_class(error: &ClientError) -> String {
    match error {
        ClientError::ApiNotAvailable { status } => {
            format!("api_not_available_http_{status}")
        }
        ClientError::TokenRejected { status } => format!("token_rejected_http_{status}"),
        ClientError::RefreshRejected {
            status,
            oauth_error,
        } => match (status, oauth_error) {
            (Some(status), Some(code)) => format!("refresh_rejected_http_{status}_{code}"),
            (Some(status), None) => format!("refresh_rejected_http_{status}"),
            (None, Some(code)) => format!("refresh_rejected_{code}"),
            (None, None) => "refresh_rejected".to_string(),
        },
        ClientError::RateLimited { status, .. } => format!("rate_limited_http_{status}"),
        ClientError::TooManyConsecutiveRejections { status } => {
            format!("too_many_consecutive_rejections_http_{status}")
        }
        ClientError::ServerError { status } => format!("server_error_http_{status}"),
        ClientError::HttpStatus { status } => format!("http_status_{status}"),
        ClientError::Network => "network".to_string(),
        ClientError::Decode => "decode".to_string(),
        ClientError::InvalidApiBase => "invalid_api_base".to_string(),
    }
}

struct ProbeRunner<'a> {
    client: &'a ApiClient,
    options: ProbeOptions,
    report: ProbeReport,
    student_id: String,
    sent_any: bool,
    stop_reason: Option<String>,
    fatal_error: Option<String>,
    unavailable_domains: HashSet<&'static str>,
    restrictions: Restrictions,
    placements_body: Option<Value>,
    account_body: Option<Value>,
    student_body: Option<Value>,
    school_body: Option<Value>,
    current_year_body: Option<Value>,
    grades_body: Option<Value>,
    averages_body: Option<Value>,
    calendar_items: Vec<Value>,
    homework_items: Vec<Value>,
    absences_body: Option<Value>,
    conversations_body: Option<Value>,
    holidays_body: Option<Value>,
    questions: QuestionAccumulator,
    any_ok: bool,
}

impl<'a> ProbeRunner<'a> {
    fn new(
        client: &'a ApiClient,
        student_id: &str,
        options: ProbeOptions,
        login: LoginTrace,
    ) -> Self {
        let generated_at = options.now.to_rfc3339_opts(SecondsFormat::Secs, true);
        Self {
            client,
            options,
            report: ProbeReport {
                metadata: ProbeMetadata {
                    generated_at,
                    overall_available: false,
                    error_class: None,
                },
                login,
                requests: Vec::new(),
                mapper_health: Vec::new(),
                questions: ProbeQuestions::default(),
            },
            student_id: student_id.to_string(),
            sent_any: false,
            stop_reason: None,
            fatal_error: None,
            unavailable_domains: HashSet::new(),
            restrictions: Restrictions::default(),
            placements_body: None,
            account_body: None,
            student_body: None,
            school_body: None,
            current_year_body: None,
            grades_body: None,
            averages_body: None,
            calendar_items: Vec::new(),
            homework_items: Vec::new(),
            absences_body: None,
            conversations_body: None,
            holidays_body: None,
            questions: QuestionAccumulator::default(),
            any_ok: false,
        }
    }

    fn skipped_entry(spec: &PlannedRequest, reason: &str) -> ProbeRequest {
        ProbeRequest {
            domain: spec.domain.to_string(),
            method: "GET".to_string(),
            path_template: spec.path_template.clone(),
            status: None,
            ok: false,
            available: false,
            skipped_reason: Some(reason.to_string()),
            count: None,
            content_range_total: None,
            json_paths: Vec::new(),
            allowed_values: BTreeMap::new(),
            patterns: BTreeMap::new(),
            contains_verval: BTreeMap::new(),
            note: spec.note.clone(),
            error_class: None,
        }
    }

    async fn execute(&mut self, spec: PlannedRequest) {
        if let Some(reason) = self.stop_reason.clone() {
            self.report
                .requests
                .push(Self::skipped_entry(&spec, &reason));
            return;
        }
        if let Some(restriction) = spec.restriction {
            if self.restrictions.denies(restriction) {
                self.report
                    .requests
                    .push(Self::skipped_entry(&spec, "restricted"));
                return;
            }
        }
        if let Some(reason) = spec.skip_reason {
            self.report
                .requests
                .push(Self::skipped_entry(&spec, reason));
            return;
        }
        if self.unavailable_domains.contains(spec.domain) {
            self.report
                .requests
                .push(Self::skipped_entry(&spec, "domain_unavailable"));
            return;
        }

        if self.sent_any && !self.options.min_interval.is_zero() {
            tokio::time::sleep(self.options.min_interval).await;
        }
        self.sent_any = true;

        let query_refs: Vec<(&str, &str)> = spec
            .query
            .iter()
            .map(|(key, value)| (key.as_str(), value.as_str()))
            .collect();
        let query = if query_refs.is_empty() {
            None
        } else {
            Some(query_refs.as_slice())
        };
        let options = if spec.range {
            GetOptions {
                accept: Accept::Platinum,
                accept_header: None,
                range: Some((0, PROBE_RANGE_END)),
            }
        } else {
            GetOptions::platinum()
        };

        match self.client.get(&spec.path, query, &options).await {
            Ok(response) => {
                self.any_ok = true;
                let (json_paths, allowed_values, patterns, contains_verval) =
                    sanitize_body(&response.body);
                let content_range_total = response
                    .content_range
                    .as_deref()
                    .and_then(parse_content_range)
                    .and_then(|range| range.total);
                self.report.requests.push(ProbeRequest {
                    domain: spec.domain.to_string(),
                    method: "GET".to_string(),
                    path_template: spec.path_template.clone(),
                    status: Some(response.status),
                    ok: true,
                    available: true,
                    skipped_reason: None,
                    count: count_items(&response.body),
                    content_range_total,
                    json_paths,
                    allowed_values,
                    patterns,
                    contains_verval,
                    note: spec.note.clone(),
                    error_class: None,
                });
                match spec.domain {
                    "account" => self.account_body = Some(response.body.clone()),
                    "student" => self.student_body = Some(response.body.clone()),
                    "school_data" => self.school_body = Some(response.body.clone()),
                    "school_year" => self.current_year_body = Some(response.body.clone()),
                    "grades_latest" => self.grades_body = Some(response.body.clone()),
                    "subject_averages" => self.averages_body = Some(response.body.clone()),
                    "absence" => self.absences_body = Some(response.body.clone()),
                    "conversations" => self.conversations_body = Some(response.body.clone()),
                    "holidays" => self.holidays_body = Some(response.body.clone()),
                    "timetable_week" | "timetable_legacy" | "homework_afspraak"
                    | "homework_dag" | "homework_week" => {
                        if let Some(items) = response.body.get("items").and_then(Value::as_array) {
                            if spec.domain.starts_with("timetable") {
                                self.calendar_items.extend(items.iter().cloned());
                            } else {
                                self.homework_items.extend(items.iter().cloned());
                            }
                        }
                    }
                    _ => {}
                }
                match spec.role {
                    RequestRole::Account => {
                        self.restrictions
                            .parse_account(&response.body, &self.student_id);
                    }
                    RequestRole::Placements => {
                        self.placements_body = Some(response.body.clone());
                    }
                    RequestRole::Other => {}
                }
                self.questions.observe(spec.observation, &response.body);
            }
            Err(error) => {
                let status = client_error_status(&error);
                let class = client_error_class(&error);
                self.report.requests.push(ProbeRequest {
                    domain: spec.domain.to_string(),
                    method: "GET".to_string(),
                    path_template: spec.path_template.clone(),
                    status,
                    ok: false,
                    available: false,
                    skipped_reason: None,
                    count: None,
                    content_range_total: None,
                    json_paths: Vec::new(),
                    allowed_values: BTreeMap::new(),
                    patterns: BTreeMap::new(),
                    contains_verval: BTreeMap::new(),
                    note: spec.note.clone(),
                    error_class: Some(class.clone()),
                });
                match error {
                    ClientError::TokenRejected { .. } | ClientError::RefreshRejected { .. } => {
                        self.stop_reason = Some("token_rejected".to_string());
                        self.fatal_error = Some(class);
                    }
                    ClientError::TooManyConsecutiveRejections { .. } => {
                        self.stop_reason = Some("too_many_rejections".to_string());
                        self.fatal_error = Some(class);
                    }
                    _ => {
                        self.unavailable_domains.insert(spec.domain);
                    }
                }
            }
        }
    }
}

fn mapper_to_probe(outcome: crate::map::MapperOutcome<Value>) -> MapperHealth {
    let health = outcome.health;
    let empty_target_fields = health.empty_target_fields();
    MapperHealth {
        target: health.mapper,
        received: health.received,
        mapped: health.mapped,
        dropped: health.dropped,
        empty_target_fields,
    }
}

fn compute_mapper_health(runner: &ProbeRunner<'_>) -> Vec<MapperHealth> {
    use crate::map::{
        map_absences_with_health, map_account_with_health, map_averages_with_health,
        map_calendar_with_homework_with_health, map_grades_with_health, map_holidays_with_health,
        map_message_folders_with_health, map_messages_with_health, map_placements_with_health,
        map_school_with_health, map_schoolyears_with_health, map_student_with_health,
    };
    let mut out = Vec::new();
    if let Some(account) = runner.account_body.as_ref() {
        out.push(mapper_to_probe(map_account_with_health(
            account,
            runner.student_body.as_ref(),
            runner.school_body.as_ref(),
        )));
    }
    if let Some(student) = runner.student_body.as_ref() {
        out.push(mapper_to_probe(map_student_with_health(student)));
    }
    if let Some(school) = runner.school_body.as_ref() {
        out.push(mapper_to_probe(map_school_with_health(school)));
    }
    if let Some(placements) = runner.placements_body.as_ref() {
        out.push(mapper_to_probe(map_placements_with_health(placements)));
        out.push(mapper_to_probe(map_schoolyears_with_health(
            placements,
            runner.current_year_body.as_ref(),
        )));
    }
    if let Some(grades) = runner.grades_body.as_ref() {
        out.push(mapper_to_probe(map_grades_with_health(grades)));
    }
    if let Some(averages) = runner.averages_body.as_ref() {
        out.push(mapper_to_probe(map_averages_with_health(averages)));
    }
    if !runner.calendar_items.is_empty() || !runner.homework_items.is_empty() {
        let calendar = serde_json::json!({ "items": runner.calendar_items });
        let homework = serde_json::json!({ "items": runner.homework_items });
        out.push(mapper_to_probe(map_calendar_with_homework_with_health(
            &calendar, &homework,
        )));
    }
    if let Some(absences) = runner.absences_body.as_ref() {
        out.push(mapper_to_probe(map_absences_with_health(absences)));
    }
    if let Some(conversations) = runner.conversations_body.as_ref() {
        out.push(mapper_to_probe(map_messages_with_health(conversations)));
        out.push(mapper_to_probe(map_message_folders_with_health(
            conversations,
        )));
    }
    if let Some(holidays) = runner.holidays_body.as_ref() {
        out.push(mapper_to_probe(map_holidays_with_health(holidays)));
    }
    out
}

async fn run_probe_inner(
    client: &ApiClient,
    student_id: &str,
    options: ProbeOptions,
    login: LoginTrace,
) -> ProbeReport {
    let now = options.now;
    let supplied_mapper_health = options.mapper_health.clone();
    let mut runner = ProbeRunner::new(client, student_id, options, login);

    for spec in initial_specs(student_id) {
        runner.execute(spec).await;
    }
    for spec in schedule_specs(student_id, now) {
        runner.execute(spec).await;
    }
    for spec in homework_specs(student_id, now) {
        runner.execute(spec).await;
    }
    runner.execute(grades_latest_spec(student_id)).await;

    let placements_body = runner.placements_body.clone();
    let (placement_skip, current_uuid, previous_uuid) = match placements_body.as_ref() {
        None => (Some("placements_unavailable"), None, None),
        Some(body) => {
            let (current, previous) = placement_uuids(body);
            let skip = if current.is_none() {
                Some("no_current_placement")
            } else {
                None
            };
            (skip, current, previous)
        }
    };
    let previous_skip = if placement_skip == Some("placements_unavailable") {
        Some("placements_unavailable")
    } else if previous_uuid.is_none() {
        Some("no_previous_placement")
    } else {
        None
    };

    let overview_specs = vec![
        grade_overview_spec(
            "grade_overview_current",
            student_id,
            current_uuid.as_deref(),
            placement_skip,
            "current",
        ),
        grade_overview_spec(
            "grade_overview_previous",
            student_id,
            previous_uuid.as_deref(),
            previous_skip,
            "previous",
        ),
        subject_averages_spec(current_uuid.as_deref(), placement_skip),
    ];
    for spec in overview_specs {
        runner.execute(spec).await;
    }
    for spec in trailing_specs(student_id) {
        runner.execute(spec).await;
    }

    let computed_mapper_health = if supplied_mapper_health.is_empty() {
        compute_mapper_health(&runner)
    } else {
        supplied_mapper_health
    };
    let questions = runner.questions.finish();
    let any_ok = runner.any_ok;
    let fatal_error = runner.fatal_error.clone();
    let mut report = runner.report;
    report.mapper_health = computed_mapper_health;
    report.questions = questions;
    report.metadata.overall_available = any_ok;
    report.metadata.error_class = fatal_error.or_else(|| {
        if any_ok {
            None
        } else {
            Some("no_available_requests".to_string())
        }
    });
    report
}

/// Run the planned read-only probe with a default empty login trace. Use
/// [`run_probe_with_login`] to attach the traced login result.
pub async fn run_probe(client: &ApiClient, student_id: &str, options: ProbeOptions) -> ProbeReport {
    run_probe_inner(client, student_id, options, LoginTrace::default()).await
}

/// Run the probe and attach the safe [`LoginTrace`] collected from login.
pub async fn run_probe_with_login(
    client: &ApiClient,
    student_id: &str,
    options: ProbeOptions,
    login: LoginTrace,
) -> ProbeReport {
    run_probe_inner(client, student_id, options, login).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sanitizer_allowed_values_patterns_and_paths() {
        let body = json!({
            "$type": "participatie.live.RAfspraakItem",
            "type": "Toetskolom",
            "afspraakItemType": "ROOSTERTOETS",
            "bijzonderheid": "TeltNietMee",
            "huiswerkType": "HUISWERK",
            "status": "4007",
            "afspraakStatus": "GEANNULEERD",
            "statusNotifications": [{"status": "4007", "message": "Leerling naam MARKER_NAAM"}],
            "herkansing": "JA",
            "affiliation": "student",
            "inschrijfStatus": "WEL",
            "links": [{"rel": "self", "id": 424242}],
            "isVoldoende": true,
            "formattedResultaat": "7,5",
            "formattedEerstePoging": "6,0",
            "formattedHerkansing1": "8,0",
            "formattedHerkansing2": "5,5",
            "label": "V",
            "labelAfkorting": "V",
            "resultaatLabelAfkorting": "O",
            "cijfer": 7.5,
            "datumInvoerEerstePoging": "2026-10-01T10:00:00Z",
            "wijzigingOmschrijving": "Les vervalt",
            "email": "MARKER_EMAIL@example.test",
            "vaknaam": "MARKER_VAK",
            "nullField": null,
            "nested": [{"x": 1, "x2": null}, {"x": "MARKER_FIELD"}]
        });
        let (paths, allowed, patterns, verval) = sanitize_body(&body);
        let find = |path: &str| {
            paths
                .iter()
                .find(|stat| stat.path == path)
                .unwrap_or_else(|| panic!("missing path {path}"))
        };
        let root = find("");
        assert_eq!(root.types, vec!["object"]);
        assert_eq!(root.count, 1);
        let nested_x = find("nested[].x");
        assert_eq!(nested_x.types, vec!["string", "number"]);
        assert_eq!(nested_x.count, 2);
        let x2 = find("nested[].x2");
        assert_eq!(x2.types, vec!["null"]);
        assert_eq!(x2.null_count, 1);
        let null_field = find("nullField");
        assert_eq!(null_field.null_count, 1);

        assert_eq!(
            allowed.get("$type").unwrap(),
            &vec!["participatie.live.RAfspraakItem".to_string()]
        );
        assert_eq!(
            allowed.get("statusNotifications[].status").unwrap(),
            &vec!["4007".to_string()]
        );
        assert_eq!(
            allowed.get("isVoldoende").unwrap(),
            &vec!["true".to_string()]
        );
        assert_eq!(
            allowed.get("links[].rel").unwrap(),
            &vec!["self".to_string()]
        );
        assert_eq!(allowed.get("herkansing").unwrap(), &vec!["JA".to_string()]);
        assert!(!allowed.contains_key("email"));
        assert!(!allowed.contains_key("vaknaam"));
        assert!(!allowed.contains_key("links[].id"));

        assert_eq!(
            patterns.get("formattedResultaat").unwrap(),
            &vec!["9,9".to_string()]
        );
        assert_eq!(
            patterns.get("formattedEerstePoging").unwrap(),
            &vec!["9,9".to_string()]
        );
        assert_eq!(
            patterns.get("formattedHerkansing1").unwrap(),
            &vec!["9,9".to_string()]
        );
        assert_eq!(
            patterns.get("formattedHerkansing2").unwrap(),
            &vec!["9,9".to_string()]
        );
        assert_eq!(patterns.get("label").unwrap(), &vec!["a".to_string()]);
        assert_eq!(
            patterns.get("labelAfkorting").unwrap(),
            &vec!["a".to_string()]
        );
        assert_eq!(
            patterns.get("resultaatLabelAfkorting").unwrap(),
            &vec!["a".to_string()]
        );
        assert_eq!(patterns.get("cijfer").unwrap(), &vec!["9.9".to_string()]);
        assert_eq!(
            patterns.get("datumInvoerEerstePoging").unwrap(),
            &vec!["9999-99-99a99:99:99a".to_string()]
        );
        assert_eq!(verval.get("wijzigingOmschrijving"), Some(&true));
        assert!(!patterns.contains_key("wijzigingOmschrijving"));
        assert!(!allowed.contains_key("wijzigingOmschrijving"));

        let serialized = serde_json::to_string(&(paths, allowed, patterns, verval)).unwrap();
        for marker in [
            "MARKER_NAAM",
            "MARKER_EMAIL",
            "MARKER_VAK",
            "MARKER_FIELD",
            "7,5",
            "6,0",
            "8,0",
            "5,5",
            "2026-10-01",
            "Les vervalt",
            "424242",
        ] {
            assert!(
                !serialized.contains(marker),
                "leaked {marker}: {serialized}"
            );
        }
    }

    #[test]
    fn weird_object_keys_are_opaque() {
        let body = json!({"bad key/<script>": "MARKER_VALUE", "normal_key": 1});
        let (paths, _, _, _) = sanitize_body(&body);
        assert!(paths.iter().any(|stat| stat.path.starts_with("key_")));
        assert!(!serde_json::to_string(&paths).unwrap().contains("script"));
    }

    #[test]
    fn sanitizer_marks_arbitrary_iso_dates_as_patterns() {
        let body = json!({"someField": "2026-10-01", "safeName": "MARKER_NAME"});
        let (_, allowed, patterns, _) = sanitize_body(&body);
        assert_eq!(
            patterns.get("someField").unwrap(),
            &vec!["9999-99-99".to_string()]
        );
        assert!(!allowed.contains_key("safeName"));
        assert!(!patterns.contains_key("safeName"));
        let serialized = serde_json::to_string(&(allowed, patterns)).unwrap();
        assert!(!serialized.contains("MARKER_NAME"));
        assert!(!serialized.contains("2026-10-01"));
    }

    #[test]
    fn placement_selection_prefers_huidig_and_recent_previous() {
        let body = json!({"items": [
            {"UUID": "old-uuid", "huidig": false, "vanafDatum": "2024-08-01"},
            {"UUID": "prev-uuid", "huidig": false, "vanafDatum": "2025-08-01"},
            {"UUID": "now-uuid", "huidig": true, "vanafDatum": "2026-08-01"}
        ]});
        assert_eq!(
            placement_uuids(&body),
            (Some("now-uuid".into()), Some("prev-uuid".into()))
        );
        let fallback = json!({"items": [{"UUID": "first-uuid", "huidig": false}]});
        assert_eq!(
            placement_uuids(&fallback),
            (Some("first-uuid".into()), None)
        );
    }

    #[test]
    fn login_failure_report_is_valid_and_serializable() {
        let mut trace = LoginTrace::default();
        trace.finish_error("wrong_credentials");
        let report = ProbeReport::login_failure(trace, "wrong_credentials");
        assert!(!report.metadata.overall_available);
        assert!(!report.login.success);
        assert!(report.requests.is_empty());
        let json = serde_json::to_string(&report).unwrap();
        let parsed: ProbeReport = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, report);
    }

    #[test]
    fn mapper_health_report_shape_serializes() {
        let health = MapperHealth {
            target: "timetable".into(),
            received: 3,
            mapped: 2,
            dropped: 1,
            empty_target_fields: vec!["Omschrijving".into()],
        };
        let json = serde_json::to_value(&health).unwrap();
        assert_eq!(json["target"], "timetable");
        assert_eq!(json["received"], 3);
        assert_eq!(json["mapped"], 2);
        assert_eq!(json["dropped"], 1);
        assert_eq!(json["empty_target_fields"], json!(["Omschrijving"]));
    }
}
