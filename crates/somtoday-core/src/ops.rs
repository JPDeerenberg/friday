//! Read-only Friday data operations on top of [`ApiClient`].
//!
//! Plan v5 §6 defines the ops list: `account`, `schoolyears`, `calendar`,
//! `grades`, `recent_grades`, `message_folders`, `messages`, `message`,
//! `absences`. Every operation is GET-only through [`ApiClient`] (shared
//! per-session serialization, status/refresh handling, pagination) and returns
//! `serde_json::Value` already shaped like `src/lib/types.ts` via the Stage 5
//! mappers. Evidence for endpoints, query parameters and decisions lives in
//! `SOMTODAY_EVIDENCE_STAGE6.md`.
//!
//! Safety: no writes, no mark-as-read, no tokens/query strings/response bodies
//! in errors or `Debug`. Unknown ops and invalid args fail before any network
//! request.

use std::collections::{BTreeSet, HashMap};
use std::fmt;

use chrono::{Duration, NaiveDate};
use serde_json::{json, Value};

use crate::amsterdam_time::{iso_week_for_date, monday_of_week};
use crate::client::{ApiClient, ClientError, GetAllOptions, GetOptions};
use crate::map::{
    map_absences, map_account, map_calendar_with_absences, map_calendar_with_homework, map_grades,
    map_grades_with_averages, map_message_detail, map_message_folders, map_messages,
    map_recent_grades, map_schoolyears, stable_id, MAX_SAFE_ID,
};

/// Current-progress dossier result types requested from Somtoday.
const GRADE_TYPES: [&str; 4] = [
    "Toetskolom",
    "Deeltoetskolom",
    "Werkstukcijferkolom",
    "Advieskolom",
];

/// Latest-grade additional objects (same full five as `somtoday-mcp`).
const GRADE_ADDITIONALS: [&str; 5] = [
    "vaknaam",
    "resultaatkolom",
    "naamalternatiefniveau",
    "vakuuid",
    "lichtinguuid",
];

const GRADE_SORT: &str = "desc-geldendResultaatCijferInvoer";
/// Latest-grade hard cap (plan §6/Stage 6 contract).
pub const RECENT_GRADES_MAX: usize = 1000;
/// Default page size for `messages`/`recent_grades`.
pub const DEFAULT_TOP: usize = 50;
/// Homework extra objects (`somtoday-mcp` HOMEWORK_ADDITIONALS).
const HOMEWORK_ADDITIONALS: [&str; 6] = [
    "leerlingen",
    "swigemaaktVinkjes",
    "lesgroep",
    "leerlingenMetInleveringStatus",
    "leerlingProjectgroep",
    "studiewijzerId",
];

/// Conversations query (`somtoday-mcp` CONVERSATION_ADDITIONALS + `alle=true`).
const CONVERSATION_QUERY: [(&str, &str); 6] = [
    ("additional", "verzondenDoorGebruiker"),
    ("additional", "verzenderCorrespondent"),
    ("additional", "ontvangerCorrespondenten"),
    ("additional", "aantalExtraOntvangers"),
    ("additional", "actiefVoorGebruiker"),
    ("alle", "true"),
];

/// Largest calendar span accepted by one `calendar` call.
const MAX_CALENDAR_DAYS: i64 = 370;

/// Optional request envelope for [`dispatch_request`].
#[derive(Debug, Clone, Default)]
pub struct CallRequest {
    pub op: String,
    pub args: Value,
}

/// Secret-free operation error with stable class and HTTP status hint.
///
/// All fields are `&'static str`/numbers, so `Debug`/`Display` can never leak
/// request data, tokens, URLs with queries, ids or response bodies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OpsError {
    class: &'static str,
    message: &'static str,
    status: u16,
    /// Fixed safe sub-class for diagnostics (never contains upstream data).
    reason: &'static str,
    /// Upstream HTTP status when the failure came from Somtoday's API.
    upstream_status: Option<u16>,
}

impl OpsError {
    /// Stable machine-readable class for safe logs/client handling.
    pub fn class(&self) -> &'static str {
        self.class
    }

    /// Dutch user-facing message (never contains upstream data).
    pub fn message(&self) -> &'static str {
        self.message
    }

    /// Suggested HTTP status for the web route / IPC error mapping.
    pub fn status(&self) -> u16 {
        self.status
    }

    /// Safe diagnostic sub-class (for error logs, never user data).
    pub fn reason(&self) -> &'static str {
        self.reason
    }

    /// Upstream HTTP status when the failure came from Somtoday's API.
    pub fn upstream_status(&self) -> Option<u16> {
        self.upstream_status
    }

    /// Secret-free one-line summary for server logs / Foutlog detail.
    pub fn diagnostic(&self) -> String {
        match self.upstream_status {
            Some(code) => format!(
                "class={} reason={} upstream={code}",
                self.class, self.reason
            ),
            None => format!("class={} reason={}", self.class, self.reason),
        }
    }

    fn new(class: &'static str, message: &'static str, status: u16) -> Self {
        Self {
            class,
            message,
            status,
            reason: class,
            upstream_status: None,
        }
    }

    fn with_reason(mut self, reason: &'static str) -> Self {
        self.reason = reason;
        self
    }

    fn with_upstream(mut self, status: Option<u16>) -> Self {
        self.upstream_status = status;
        self
    }

    fn invalid_args(message: &'static str) -> Self {
        Self::new("invalid_args", message, 400)
    }

    fn unsupported_op() -> Self {
        Self::new(
            "unsupported_op",
            "Deze Somtoday-opdracht wordt niet ondersteund.",
            400,
        )
    }

    fn not_found(message: &'static str) -> Self {
        Self::new("not_found", message, 404)
    }

    fn not_available(status: u16) -> Self {
        let status = if status == 404 { 404 } else { 403 };
        Self::new(
            "not_available",
            "Dit onderdeel is niet beschikbaar voor dit account.",
            status,
        )
    }

    fn token_rejected() -> Self {
        Self::new(
            "token_rejected",
            "Somtoday weigerde het toegangstoken. Log opnieuw in.",
            401,
        )
    }

    fn refresh_rejected() -> Self {
        Self::new(
            "refresh_rejected",
            "Somtoday weigerde de sessie. Log opnieuw in.",
            401,
        )
    }

    fn rate_limited() -> Self {
        Self::new(
            "rate_limited",
            "Somtoday is druk, probeer het later opnieuw.",
            429,
        )
    }

    fn transient() -> Self {
        Self::new(
            "transient",
            "Somtoday is niet bereikbaar of had een tijdelijke storing.",
            502,
        )
    }

    fn invalid_base() -> Self {
        Self::new("invalid_base", "Ongeldig Somtoday API-adres.", 400)
    }
}

impl fmt::Display for OpsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

impl std::error::Error for OpsError {}

fn map_client_error(error: ClientError) -> OpsError {
    match error {
        ClientError::ApiNotAvailable { status } => OpsError::not_available(status)
            .with_reason("api_not_available")
            .with_upstream(Some(status)),
        ClientError::TokenRejected { status } => OpsError::token_rejected()
            .with_reason("token_rejected")
            .with_upstream(Some(status)),
        ClientError::RefreshRejected { status, .. } => OpsError::refresh_rejected()
            .with_reason("refresh_rejected")
            .with_upstream(status),
        ClientError::RateLimited { status, .. } => OpsError::rate_limited()
            .with_reason("rate_limited")
            .with_upstream(Some(status)),
        ClientError::TooManyConsecutiveRejections { status } => OpsError::rate_limited()
            .with_reason("too_many_consecutive_rejections")
            .with_upstream(Some(status)),
        ClientError::InvalidApiBase => OpsError::invalid_base().with_reason("invalid_base"),
        ClientError::ServerError { status } => OpsError::transient()
            .with_reason("upstream_server_error")
            .with_upstream(Some(status)),
        ClientError::HttpStatus { status } => OpsError::transient()
            .with_reason("upstream_http_status")
            .with_upstream(Some(status)),
        ClientError::Network => OpsError::transient().with_reason("network"),
        ClientError::Decode => OpsError::transient().with_reason("decode"),
    }
}

/// Best-effort optional domains skip "not available"/transient failures but
/// never hide authentication or rate-limit errors (the caller refreshes or
/// reports those).
fn optional_skip(error: &ClientError) -> bool {
    matches!(
        error,
        ClientError::ApiNotAvailable { .. }
            | ClientError::ServerError { .. }
            | ClientError::Network
            | ClientError::Decode
            | ClientError::HttpStatus { .. }
    )
}

async fn get_body(
    client: &ApiClient,
    path: &str,
    query: Option<&[(&str, &str)]>,
) -> Result<Value, OpsError> {
    client
        .get(path, query, &GetOptions::platinum())
        .await
        .map(|response| response.body)
        .map_err(map_client_error)
}

async fn optional_get_body(
    client: &ApiClient,
    path: &str,
    query: Option<&[(&str, &str)]>,
) -> Result<Option<Value>, OpsError> {
    match client.get(path, query, &GetOptions::platinum()).await {
        Ok(response) => Ok(Some(response.body)),
        Err(error) if optional_skip(&error) => Ok(None),
        Err(error) => Err(map_client_error(error)),
    }
}

async fn get_all_items(
    client: &ApiClient,
    path: &str,
    query: Option<&[(&str, &str)]>,
    max_items: Option<usize>,
) -> Result<Vec<Value>, OpsError> {
    let options = GetAllOptions {
        max_items,
        ..GetAllOptions::default()
    };
    client
        .get_all(path, query, &options)
        .await
        .map(|result| result.items)
        .map_err(map_client_error)
}

async fn optional_get_all_items(
    client: &ApiClient,
    path: &str,
    query: Option<&[(&str, &str)]>,
    max_items: Option<usize>,
) -> Result<Option<Vec<Value>>, OpsError> {
    let options = GetAllOptions {
        max_items,
        ..GetAllOptions::default()
    };
    match client.get_all(path, query, &options).await {
        Ok(result) => Ok(Some(result.items)),
        Err(error) if optional_skip(&error) => Ok(None),
        Err(error) => Err(map_client_error(error)),
    }
}

// ---------------------------------------------------------------------------
// Argument helpers (strict types, no sensitive echo in errors)
// ---------------------------------------------------------------------------

fn arg_value<'a>(args: &'a Value, key: &str) -> Option<&'a Value> {
    args.as_object()
        .and_then(|obj| obj.get(key))
        .filter(|value| !value.is_null())
}

fn arg_optional_string(args: &Value, key: &str) -> Result<Option<String>, OpsError> {
    match arg_value(args, key) {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(OpsError::invalid_args("Ongeldige opdrachtparameter.")),
    }
}

fn parse_i64_value(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64().filter(|value| *value >= -MAX_SAFE_ID),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn arg_optional_i64(args: &Value, key: &str) -> Result<Option<i64>, OpsError> {
    match arg_value(args, key) {
        None => Ok(None),
        Some(Value::Number(_)) | Some(Value::String(_)) => {
            parse_i64_value(arg_value(args, key).expect("checked above"))
                .map(Some)
                .ok_or_else(|| OpsError::invalid_args("Ongeldige opdrachtparameter."))
        }
        Some(Value::Null) => Ok(None),
        Some(_) => Err(OpsError::invalid_args("Ongeldige opdrachtparameter.")),
    }
}

fn parse_ymd(text: &str) -> Option<NaiveDate> {
    let trimmed = text.trim();
    if trimmed.len() != 10 {
        return None;
    }
    let date = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").ok()?;
    if date.format("%Y-%m-%d").to_string() == trimmed {
        Some(date)
    } else {
        None
    }
}

fn date_from_mapped_iso(text: &str) -> Option<NaiveDate> {
    let prefix = text.trim().get(..10)?;
    parse_ymd(prefix)
}

fn first_object_from_list_or_object(body: &Value) -> Option<Value> {
    if let Some(items) = body.get("items").and_then(Value::as_array) {
        return items.first().filter(|item| item.is_object()).cloned();
    }
    body.is_object().then(|| body.clone())
}

fn value_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Ops
// ---------------------------------------------------------------------------

async fn op_account(
    client: &ApiClient,
    student_id: &str,
    _args: &Value,
) -> Result<Value, OpsError> {
    let account = get_body(client, "account/me", Some(&[("additional", "restricties")])).await?;
    let student_path = format!("leerlingen/{student_id}");
    let student =
        optional_get_body(client, &student_path, Some(&[("additional", "stamgroep")])).await?;
    let school_raw = optional_get_body(client, "leerlingen/verzorger/schoolgegevens", None).await?;
    let school = school_raw
        .as_ref()
        .and_then(first_object_from_list_or_object);
    Ok(map_account(&account, student.as_ref(), school.as_ref()))
}

async fn op_schoolyears(
    client: &ApiClient,
    student_id: &str,
    _args: &Value,
) -> Result<Value, OpsError> {
    let current = optional_get_body(client, "schooljaren/huidig", None).await?;
    let placements = get_all_items(
        client,
        "plaatsingen",
        Some(&[("leerling", student_id), ("additional", "vestiging")]),
        None,
    )
    .await?;
    let placements_raw = json!({ "items": placements });
    Ok(map_schoolyears(&placements_raw, current.as_ref()))
}

fn progress_results_query<'a>(placement: Option<&'a str>) -> Vec<(&'static str, &'a str)> {
    let mut query = Vec::with_capacity(GRADE_TYPES.len() + GRADE_ADDITIONALS.len() + 2);
    for kind in GRADE_TYPES {
        query.push(("type", kind));
    }
    for additional in GRADE_ADDITIONALS {
        query.push(("additional", additional));
    }
    if let Some(placement) = placement {
        query.push(("plaatsing", placement));
    }
    query.push(("sort", GRADE_SORT));
    query
}

fn placement_uuid(raw: &Value) -> Option<String> {
    let obj = raw.as_object()?;
    obj.get("UUID")
        .or_else(|| obj.get("uuid"))
        .and_then(value_text)
}

async fn op_grades(client: &ApiClient, student_id: &str, args: &Value) -> Result<Value, OpsError> {
    let schoolyear_id = arg_optional_i64(args, "schoolyearId")?
        .filter(|id| *id > 0 && *id <= MAX_SAFE_ID)
        .ok_or_else(|| OpsError::invalid_args("Ongeldig of ontbrekend schooljaar."))?;
    // `peildatum` is accepted for contract compatibility; placement lookup is
    // by stable schoolyear id (no server state).
    let _ = arg_optional_string(args, "peildatum")?;

    let placements = get_all_items(
        client,
        "plaatsingen",
        Some(&[("leerling", student_id), ("additional", "vestiging")]),
        None,
    )
    .await?;
    let placement_uuid = placements
        .iter()
        .find_map(|placement| {
            placement_uuid(placement)
                .and_then(|uuid| (stable_id(&uuid) == schoolyear_id).then_some(uuid))
        })
        .ok_or_else(|| OpsError::not_found("Schooljaar niet gevonden."))?;

    let query = progress_results_query(Some(&placement_uuid));
    let results_path = format!("geldendvoortgangsdossierresultaten/leerling/{student_id}");
    let results = get_all_items(client, &results_path, Some(&query), None).await?;
    let raw_grades = json!({ "items": results });

    let averages_path = format!("vakkeuzes/plaatsing/{placement_uuid}/vakgemiddelden");
    let averages = optional_get_body(client, &averages_path, None).await?;

    Ok(match averages {
        Some(averages) => map_grades_with_averages(&raw_grades, &averages),
        None => map_grades(&raw_grades),
    })
}

async fn op_recent_grades(
    client: &ApiClient,
    student_id: &str,
    args: &Value,
) -> Result<Value, OpsError> {
    let top = match arg_optional_i64(args, "top")? {
        Some(value) if value < 0 => {
            return Err(OpsError::invalid_args("Ongeldig aantal resultaten."));
        }
        Some(value) => (value as usize).min(RECENT_GRADES_MAX),
        None => DEFAULT_TOP,
    };
    if top == 0 {
        return Ok(Value::Array(Vec::new()));
    }
    let query = progress_results_query(None);
    let path = format!("geldendvoortgangsdossierresultaten/leerling/{student_id}");
    let results = get_all_items(client, &path, Some(&query), Some(RECENT_GRADES_MAX)).await?;
    let raw_grades = json!({ "items": results });
    let mapped = map_recent_grades(&raw_grades);
    let mut items = mapped.as_array().cloned().unwrap_or_default();
    items.truncate(top);
    Ok(Value::Array(items))
}

fn iso_weeks_in_range(start: NaiveDate, end: NaiveDate) -> Vec<crate::amsterdam_time::IsoWeek> {
    let mut weeks = BTreeSet::new();
    let mut cursor = monday_of_week(start);
    let last_monday = monday_of_week(end);
    while cursor <= last_monday {
        weeks.insert(iso_week_for_date(cursor));
        cursor += Duration::days(7);
    }
    weeks.into_iter().collect()
}

async fn op_calendar(
    client: &ApiClient,
    student_id: &str,
    args: &Value,
) -> Result<Value, OpsError> {
    let start = arg_optional_string(args, "start")?
        .and_then(|text| parse_ymd(&text))
        .ok_or_else(|| OpsError::invalid_args("Ongeldige of ontbrekende begindatum."))?;
    let end = arg_optional_string(args, "end")?
        .and_then(|text| parse_ymd(&text))
        .ok_or_else(|| OpsError::invalid_args("Ongeldige of ontbrekende einddatum."))?;
    if end < start {
        return Err(OpsError::invalid_args(
            "De einddatum ligt voor de begindatum.",
        ));
    }
    if (end - start).num_days() > MAX_CALENDAR_DAYS {
        return Err(OpsError::invalid_args("De periode is te groot."));
    }

    let weeks = iso_weeks_in_range(start, end);
    let mut calendar_items: Vec<Value> = Vec::new();
    let mut homework_items: Vec<Value> = Vec::new();

    for week in &weeks {
        let timetable_path = format!(
            "afspraakitems/{student_id}/jaar/{}/week/{}",
            week.year, week.week
        );
        let items = get_all_items(
            client,
            &timetable_path,
            Some(&[("additional", "docentAfkortingen")]),
            None,
        )
        .await?;
        calendar_items.extend(items);

        let jaar_week = format!("{}~{}", week.year, week.week);
        let week_nummer = week.week.to_string();
        let homework_requests = [
            (
                "studiewijzeritemafspraaktoekenningen",
                "jaarWeek",
                jaar_week.as_str(),
            ),
            (
                "studiewijzeritemdagtoekenningen",
                "jaarWeek",
                jaar_week.as_str(),
            ),
            (
                "studiewijzeritemweektoekenningen",
                "weeknummer",
                week_nummer.as_str(),
            ),
        ];
        for (endpoint, key, value) in homework_requests {
            let mut query: Vec<(&str, &str)> =
                Vec::with_capacity(1 + HOMEWORK_ADDITIONALS.len() + 1);
            query.push((
                "geenDifferentiatieOfGedifferentieerdVoorLeerling",
                student_id,
            ));
            for additional in HOMEWORK_ADDITIONALS {
                query.push(("additional", additional));
            }
            query.push((key, value));
            if let Some(mut items) =
                optional_get_all_items(client, endpoint, Some(&query), None).await?
            {
                homework_items.append(&mut items);
            }
        }
    }

    let calendar_raw = json!({ "items": calendar_items });
    let homework_raw = json!({ "items": homework_items });
    let mut mapped = map_calendar_with_homework(&calendar_raw, &homework_raw);

    let absences_path = format!("leerlingen/{student_id}/registratieOverzicht");
    if let Some(absences_raw) =
        optional_get_body(client, &absences_path, Some(&[("periode", "SCHOOLJAAR")])).await?
    {
        // Run the mapper on raw timetable + absences to get exact
        // `merged_absence` rows, then copy them onto the already mapped
        // timetable+homework events by Id.
        let with_absences = map_calendar_with_absences(&calendar_raw, &absences_raw);
        let mut merged_by_id: HashMap<i64, Value> = HashMap::new();
        if let Some(events) = with_absences.as_array() {
            for event in events {
                if let (Some(id), Some(absence)) = (
                    event.get("Id").and_then(Value::as_i64),
                    event.get("merged_absence").filter(|value| !value.is_null()),
                ) {
                    merged_by_id.insert(id, absence.clone());
                }
            }
        }
        if let Some(events) = mapped.as_array_mut() {
            for event in events {
                if let Some(id) = event.get("Id").and_then(Value::as_i64) {
                    if let Some(absence) = merged_by_id.get(&id) {
                        if let Some(object) = event.as_object_mut() {
                            object.insert("merged_absence".to_string(), absence.clone());
                        }
                    }
                }
            }
        }
    }

    let events = mapped.as_array().cloned().unwrap_or_default();
    let filtered: Vec<Value> = events
        .into_iter()
        .filter(|event| {
            let date_text = event
                .get("Start")
                .and_then(Value::as_str)
                .filter(|text| !text.trim().is_empty())
                .or_else(|| event.get("Einde").and_then(Value::as_str));
            match date_text.and_then(date_from_mapped_iso) {
                Some(date) => date >= start && date <= end,
                None => false,
            }
        })
        .collect();
    Ok(Value::Array(filtered))
}

async fn op_absences(
    client: &ApiClient,
    student_id: &str,
    args: &Value,
) -> Result<Value, OpsError> {
    let van = match arg_optional_string(args, "van")? {
        Some(text) => {
            Some(parse_ymd(&text).ok_or_else(|| OpsError::invalid_args("Ongeldige begindatum."))?)
        }
        None => None,
    };
    let tot = match arg_optional_string(args, "tot")? {
        Some(text) => {
            Some(parse_ymd(&text).ok_or_else(|| OpsError::invalid_args("Ongeldige einddatum."))?)
        }
        None => None,
    };
    if let (Some(van), Some(tot)) = (van, tot) {
        if tot < van {
            return Err(OpsError::invalid_args(
                "De einddatum ligt voor de begindatum.",
            ));
        }
    }
    let path = format!("leerlingen/{student_id}/registratieOverzicht");
    let raw = get_body(client, &path, Some(&[("periode", "SCHOOLJAAR")])).await?;
    let mapped = map_absences(&raw);
    let items = mapped.as_array().cloned().unwrap_or_default();
    if van.is_none() && tot.is_none() {
        return Ok(Value::Array(items));
    }
    let filtered: Vec<Value> = items
        .into_iter()
        .filter(|absence| {
            let start = absence
                .get("Start")
                .and_then(Value::as_str)
                .and_then(date_from_mapped_iso)
                .or_else(|| {
                    absence
                        .get("Eind")
                        .and_then(Value::as_str)
                        .and_then(date_from_mapped_iso)
                });
            let end = absence
                .get("Eind")
                .and_then(Value::as_str)
                .and_then(date_from_mapped_iso)
                .or(start);
            let (Some(start), Some(end)) = (start, end) else {
                return false;
            };
            if let Some(van) = van {
                if end < van {
                    return false;
                }
            }
            if let Some(tot) = tot {
                if start > tot {
                    return false;
                }
            }
            true
        })
        .collect();
    Ok(Value::Array(filtered))
}

async fn fetch_conversations_raw(client: &ApiClient) -> Result<Value, OpsError> {
    let items = get_all_items(
        client,
        "boodschappen/conversaties",
        Some(&CONVERSATION_QUERY),
        None,
    )
    .await?;
    Ok(json!({ "items": items }))
}

async fn op_message_folders(
    client: &ApiClient,
    _student_id: &str,
    _args: &Value,
) -> Result<Value, OpsError> {
    let items = optional_get_all_items(
        client,
        "boodschappen/conversaties",
        Some(&CONVERSATION_QUERY),
        None,
    )
    .await?
    .unwrap_or_default();
    let raw = json!({ "items": items });
    Ok(map_message_folders(&raw))
}

fn folder_from_link(link: &str) -> Option<i64> {
    let text = link.trim();
    if let Some(pos) = text.find("somtoday:berichten/") {
        let rest = &text[pos + "somtoday:berichten/".len()..];
        let segment = rest.split(['/', '?', '#']).next()?.trim();
        if let Ok(folder) = segment.parse::<i64>() {
            if folder == 1 || folder == 2 {
                return Some(folder);
            }
        }
    }
    if let Some(pos) = text.find("berichten/mappen/") {
        let rest = &text[pos + "berichten/mappen/".len()..];
        let segment = rest.split(['/', '?', '#']).next()?.trim();
        if let Ok(folder) = segment.parse::<i64>() {
            if folder == 1 || folder == 2 {
                return Some(folder);
            }
        }
    }
    None
}

fn folder_arg(args: &Value) -> Result<i64, OpsError> {
    if let Some(link) = arg_optional_string(args, "link")? {
        if let Some(folder) = folder_from_link(&link) {
            return Ok(folder);
        }
    }
    match arg_optional_i64(args, "folderId")? {
        Some(1) => Ok(1),
        Some(2) => Ok(2),
        Some(_) => Err(OpsError::invalid_args("Onbekende berichtenmap.")),
        None => Ok(1),
    }
}

fn message_matches(message: &Value, needle: &str) -> bool {
    let mut haystacks: Vec<&str> = Vec::new();
    if let Some(text) = message.get("onderwerp").and_then(Value::as_str) {
        haystacks.push(text);
    }
    if let Some(text) = message.get("inhoud").and_then(Value::as_str) {
        haystacks.push(text);
    }
    if let Some(text) = message.pointer("/afzender/naam").and_then(Value::as_str) {
        haystacks.push(text);
    }
    for key in ["ontvangers", "kopieOntvangers", "blindeKopieOntvangers"] {
        if let Some(items) = message.get(key).and_then(Value::as_array) {
            for item in items {
                if let Some(text) = item.get("weergavenaam").and_then(Value::as_str) {
                    haystacks.push(text);
                }
            }
        }
    }
    haystacks
        .into_iter()
        .any(|value| value.to_lowercase().contains(needle))
}

async fn op_messages(
    client: &ApiClient,
    _student_id: &str,
    args: &Value,
) -> Result<Value, OpsError> {
    let folder = folder_arg(args)?;
    let query = arg_optional_string(args, "query")?
        .map(|value| value.trim().to_lowercase())
        .filter(|value| !value.is_empty());
    let top = match arg_optional_i64(args, "top")? {
        Some(value) if value < 0 => {
            return Err(OpsError::invalid_args("Ongeldig aantal berichten."));
        }
        Some(value) => (value as usize).min(RECENT_GRADES_MAX),
        None => DEFAULT_TOP,
    };
    let skip = match arg_optional_i64(args, "skip")? {
        Some(value) if value < 0 => {
            return Err(OpsError::invalid_args("Ongeldige offset."));
        }
        Some(value) => value as usize,
        None => 0,
    };

    let raw = fetch_conversations_raw(client).await?;
    let mapped = map_messages(&raw);
    let mut items = mapped.as_array().cloned().unwrap_or_default();
    items.retain(|message| {
        message.get("mapId").and_then(Value::as_i64) == Some(folder)
            && query
                .as_deref()
                .map(|needle| message_matches(message, needle))
                .unwrap_or(true)
    });
    let start = skip.min(items.len());
    let end = start.saturating_add(top).min(items.len());
    Ok(Value::Array(items[start..end].to_vec()))
}

fn trailing_id_from_link(link: &str) -> Option<i64> {
    let trimmed = link.trim().split(['?', '#']).next()?.trim_end_matches('/');
    let segment = trimmed.rsplit('/').next()?.trim();
    let id = segment.parse::<i64>().ok()?;
    (id > 0 && id <= MAX_SAFE_ID).then_some(id)
}

fn normalize_href(href: &str) -> &str {
    href.trim().trim_start_matches('/')
}

fn raw_message_has_link_id(raw: &Value, target: i64) -> bool {
    let messages: Vec<&Value> = raw
        .get("boodschappen")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().collect())
        .unwrap_or_else(|| vec![raw]);
    messages.into_iter().any(|message| {
        message
            .get("links")
            .and_then(Value::as_array)
            .map(|links| {
                links.iter().any(|link| {
                    link.get("id")
                        .and_then(parse_i64_value)
                        .map(|id| id == target)
                        .unwrap_or(false)
                })
            })
            .unwrap_or(false)
    })
}

async fn op_message(
    client: &ApiClient,
    _student_id: &str,
    args: &Value,
) -> Result<Value, OpsError> {
    let self_link = match arg_optional_string(args, "selfLink")? {
        Some(value) if !value.trim().is_empty() => Some(value),
        _ => arg_optional_string(args, "link")?.filter(|value| !value.trim().is_empty()),
    };
    let mut target_id = arg_optional_i64(args, "id")?.filter(|id| *id > 0 && *id <= MAX_SAFE_ID);
    if target_id.is_none() {
        target_id = self_link.as_deref().and_then(trailing_id_from_link);
    }
    if target_id.is_none() && self_link.is_none() {
        return Err(OpsError::invalid_args("Ongeldig of ontbrekend bericht-id."));
    }

    let raw = fetch_conversations_raw(client).await?;
    let items = raw
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for raw_item in &items {
        let mapped = map_message_detail(raw_item);
        if !mapped.is_object() {
            continue;
        }
        let mapped_id = mapped.get("id").and_then(Value::as_i64);
        let mapped_self = mapped.pointer("/links/self/href").and_then(Value::as_str);
        let id_matches = target_id.is_some() && mapped_id == target_id;
        let self_matches = match (self_link.as_deref(), mapped_self) {
            (Some(wanted), Some(have)) => normalize_href(wanted) == normalize_href(have),
            _ => false,
        };
        let nested_matches = target_id
            .map(|id| raw_message_has_link_id(raw_item, id))
            .unwrap_or(false);
        if id_matches || self_matches || nested_matches {
            return Ok(mapped);
        }
    }
    Err(OpsError::not_found("Bericht niet gevonden."))
}

/// Dispatch one read-only Somtoday operation.
///
/// `student_id` is the numeric Somtoday leerling id (validated before any
/// request); `args` must be a JSON object (or null for `{}`).
pub async fn dispatch(
    client: &ApiClient,
    student_id: &str,
    op: &str,
    args: &Value,
) -> Result<Value, OpsError> {
    let student_id = student_id.trim();
    if student_id.is_empty()
        || student_id.len() > 32
        || !student_id.chars().all(|c| c.is_ascii_digit())
    {
        return Err(OpsError::invalid_args(
            "Ongeldig of ontbrekend leerling-id.",
        ));
    }
    if !args.is_null() && !args.is_object() {
        return Err(OpsError::invalid_args("Ongeldige opdrachtparameters."));
    }
    match op.trim() {
        "account" => op_account(client, student_id, args).await,
        "schoolyears" => op_schoolyears(client, student_id, args).await,
        "calendar" => op_calendar(client, student_id, args).await,
        "grades" => op_grades(client, student_id, args).await,
        "recent_grades" => op_recent_grades(client, student_id, args).await,
        "message_folders" => op_message_folders(client, student_id, args).await,
        "messages" => op_messages(client, student_id, args).await,
        "message" => op_message(client, student_id, args).await,
        "absences" => op_absences(client, student_id, args).await,
        _ => Err(OpsError::unsupported_op()),
    }
}

/// Convenience wrapper around [`dispatch`] for `CallRequest` envelopes.
pub async fn dispatch_request(
    client: &ApiClient,
    student_id: &str,
    request: &CallRequest,
) -> Result<Value, OpsError> {
    dispatch(client, student_id, &request.op, &request.args).await
}
