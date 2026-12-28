//! Somtoday web password login, refresh and runtime school list (Stage 3).
//!
//! Compiled and routed only with the off-by-default cargo feature `somtoday`.
//! The server stays stateless: passwords, refresh/access tokens and school
//! metadata live only in this request's memory and are never logged or stored.
//! Safety rules (plan v5 §3/§4):
//! - one password submission per attempt (core never retries the form POST);
//! - refresh performs exactly one token POST (single-use refresh tokens);
//! - school list is fetched at runtime from the public organisaties.json and
//!   cached in memory for 24 h; no school data is bundled or written to disk;
//! - errors log only the short ref, status and a static reason — never
//!   usernames, passwords, tokens, codes, cookies, bodies or query strings.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::timeout::TimeoutLayer;

use somtoday_core::auth::{self, AuthError, TokenError, TokenSet};
use somtoday_core::client::{ApiClient, ClientError, GetOptions, StaticTokenSource};
use somtoday_core::constants::{default_endpoints, NATIVE_CLIENT_ID};
use somtoday_core::password::{self, PasswordLoginError};
#[cfg(feature = "somtoday-probe")]
use somtoday_core::probe::{run_probe_with_login, ProbeOptions};
use somtoday_core::trace::LoginTrace;

use crate::{
    client_ip, error_json, login_keys, new_ref, rate_limited, AppState, AUTH_BODY_LIMIT,
    REQUEST_TIMEOUT,
};

/// Runtime school list source (plan §4: fixed URL, fetched by the server).
pub const SCHOOLS_URL: &str =
    "https://raw.githubusercontent.com/NONtoday/organisaties.json/main/organisaties.json";
const SCHOOLS_TIMEOUT: Duration = Duration::from_secs(15);
const SCHOOLS_BODY_CAP: usize = 5 * 1024 * 1024;
const SCHOOLS_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Exact Dutch SSO message required by plan §4 (em dash included).
pub const SSO_REQUIRED_MESSAGE: &str =
    "Deze school logt in via single sign-on — gebruik de desktop-app.";
const WRONG_CREDENTIALS_MESSAGE: &str = "Gebruikersnaam of wachtwoord is niet juist.";
const MISSING_FIELDS_MESSAGE: &str = "Vul school, gebruikersnaam en wachtwoord in.";
const NETWORK_MESSAGE: &str = "Somtoday is niet bereikbaar, probeer het later opnieuw.";
const TEMPORARY_MESSAGE: &str = "Somtoday had een tijdelijke storing, probeer het later opnieuw.";
const UNEXPECTED_MESSAGE: &str = "Somtoday gaf een onverwacht antwoord, probeer het later opnieuw.";
const THROTTLED_MESSAGE: &str = "Somtoday is druk, probeer het over een minuut opnieuw.";
const NOT_STUDENT_MESSAGE: &str =
    "Dit account is geen leerling-account. Alleen leerling-accounts worden ondersteund.";
const REFRESH_EXPIRED_MESSAGE: &str = "Sessie verlopen, log opnieuw in.";
const REFRESH_FAILED_MESSAGE: &str = "Verversen mislukt, controleer je verbinding.";
const SCHOOLS_FAILED_MESSAGE: &str =
    "Scholenlijst kon niet worden opgehaald. Probeer het later opnieuw.";
const NO_REFRESH_TOKEN_MESSAGE: &str = "Geen refresh-token meegegeven.";
const SSO_INCOMPLETE_MESSAGE: &str = "De Somtoday-login is onvolledig. Open de login opnieuw.";
const SSO_EXPIRED_MESSAGE: &str =
    "De Somtoday-login is verlopen of al gebruikt. Open de login opnieuw.";

/// One school entry returned to the browser (`{ uuid, naam, plaats }`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct School {
    pub uuid: String,
    pub naam: String,
    pub plaats: String,
}

/// Parse `[0].instellingen[]` from organisaties.json. Fields `uuid`, `naam`
/// are required; `plaats` defaults to an empty string when absent. Duplicate
/// UUIDs and malformed entries are skipped. An empty/unrecognised document is
/// an error so a changed upstream shape never becomes an empty school picker.
pub fn parse_schools_json(value: &serde_json::Value) -> Result<Vec<School>, &'static str> {
    let entries = value.as_array().ok_or("root")?;
    let first = entries.first().ok_or("empty")?;
    let list = first
        .get("instellingen")
        .and_then(serde_json::Value::as_array)
        .ok_or("instellingen")?;
    let mut schools = Vec::new();
    let mut seen = HashSet::new();
    for item in list {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let uuid = obj
            .get("uuid")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let naam = obj
            .get("naam")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let plaats = obj
            .get("plaats")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let (Some(uuid), Some(naam)) = (uuid, naam) else {
            continue;
        };
        if !seen.insert(uuid.to_string()) {
            continue;
        }
        schools.push(School {
            uuid: uuid.to_string(),
            naam: naam.to_string(),
            plaats: plaats.to_string(),
        });
    }
    if schools.is_empty() {
        return Err("geen scholen");
    }
    Ok(schools)
}

struct CacheEntry {
    fetched_at: Instant,
    schools: Vec<School>,
}

/// In-memory 24 h school list cache (never persisted).
pub struct SchoolsCache {
    inner: tokio::sync::Mutex<Option<CacheEntry>>,
    ttl: Duration,
}

impl SchoolsCache {
    pub fn new() -> Self {
        Self::with_ttl(SCHOOLS_TTL)
    }

    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            inner: tokio::sync::Mutex::new(None),
            ttl,
        }
    }

    /// Return a fresh cache entry, otherwise run `fetch`. On fetch failure a
    /// stale last-known-good list is still served; only when no cached list
    /// exists does this return an error (mapped to Dutch 502 by the route).
    pub async fn get_or_fetch<F, Fut>(&self, fetch: F) -> Result<Vec<School>, ()>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Vec<School>, ()>>,
    {
        self.get_or_fetch_at(Instant::now(), fetch).await
    }

    async fn get_or_fetch_at<F, Fut>(&self, now: Instant, fetch: F) -> Result<Vec<School>, ()>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Vec<School>, ()>>,
    {
        let mut guard = self.inner.lock().await;
        if let Some(entry) = guard.as_ref() {
            if now.saturating_duration_since(entry.fetched_at) < self.ttl {
                return Ok(entry.schools.clone());
            }
        }
        match fetch().await {
            Ok(schools) if !schools.is_empty() => {
                *guard = Some(CacheEntry {
                    fetched_at: now,
                    schools: schools.clone(),
                });
                Ok(schools)
            }
            Ok(_) => Err(()),
            Err(()) => match guard.as_ref() {
                Some(entry) => Ok(entry.schools.clone()),
                None => Err(()),
            },
        }
    }
}

impl Default for SchoolsCache {
    fn default() -> Self {
        Self::new()
    }
}

async fn read_text_capped(mut response: reqwest::Response, max: usize) -> Result<String, ()> {
    if let Some(length) = response.content_length() {
        if length > max as u64 {
            return Err(());
        }
    }
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
        if bytes.len().saturating_add(chunk.len()) > max {
            return Err(());
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).map_err(|_| ())
}

async fn fetch_schools(state: &AppState) -> Result<Vec<School>, ()> {
    let response = state
        .no_redirect
        .get(SCHOOLS_URL)
        .timeout(SCHOOLS_TIMEOUT)
        .header(reqwest::header::USER_AGENT, somtoday_core::user_agent())
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| ())?;
    if !response.status().is_success() {
        return Err(());
    }
    let text = read_text_capped(response, SCHOOLS_BODY_CAP).await?;
    let value: serde_json::Value = serde_json::from_str(&text).map_err(|_| ())?;
    parse_schools_json(&value).map_err(|_| ())
}

async fn schools(State(state): State<AppState>) -> Response {
    match state
        .somtoday_schools
        .get_or_fetch(|| fetch_schools(&state))
        .await
    {
        Ok(list) => (StatusCode::OK, Json(serde_json::json!({ "schools": list }))).into_response(),
        Err(()) => {
            let cref = new_ref();
            eprintln!("[{cref}] somtoday schools fetch failed (HTTP 502, upstream)");
            error_json(StatusCode::BAD_GATEWAY, SCHOOLS_FAILED_MESSAGE, &cref)
        }
    }
}

/// Token-set payload returned to the browser. Contains only what the browser
/// needs (access/refresh/expiry/api base/client id + non-secret metadata);
/// never `id_token`, password, cookies or codes. Custom redacted `Debug`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SomtodayTokenOut {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: String,
    pub api_base_url: String,
    pub client_id: String,
    pub tenant_uuid: Option<String>,
    pub school_name: Option<String>,
    pub student_id: Option<String>,
}

impl std::fmt::Debug for SomtodayTokenOut {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SomtodayTokenOut")
            .field("access_token", &"<redacted>")
            .field("refresh_token", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .field("api_base_url", &self.api_base_url)
            .field("client_id", &self.client_id)
            .field("tenant_uuid", &self.tenant_uuid)
            .field("school_name", &self.school_name)
            .field("student_id", &self.student_id)
            .finish()
    }
}

/// `{ tokens, schoolName, studentId }` camelCase response for login/refresh.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SomtodaySessionOut {
    pub tokens: SomtodayTokenOut,
    pub school_name: Option<String>,
    pub student_id: Option<String>,
}

fn clean_opt(value: &Option<String>) -> Option<String> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(ToString::to_string)
}

fn session_out(tokens: &TokenSet, resolved_student_id: Option<String>) -> SomtodaySessionOut {
    let student_id = resolved_student_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .or_else(|| clean_opt(&tokens.student_id));
    let school_name = clean_opt(&tokens.school_name);
    let tenant_uuid = clean_opt(&tokens.tenant_uuid);
    let api_base_url = tokens.api_base_url.trim().trim_end_matches('/').to_string();
    let client_id = if tokens.client_id.trim().is_empty() {
        NATIVE_CLIENT_ID.to_string()
    } else {
        tokens.client_id.trim().to_string()
    };
    SomtodaySessionOut {
        tokens: SomtodayTokenOut {
            access_token: tokens.access_token.clone(),
            refresh_token: tokens.refresh_token.clone(),
            expires_at: tokens.expires_at.to_rfc3339(),
            api_base_url,
            client_id,
            tenant_uuid,
            school_name: school_name.clone(),
            student_id: student_id.clone(),
        },
        school_name,
        student_id,
    }
}

fn value_to_id(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::Number(number) => number
            .as_i64()
            .map(|v| v.to_string())
            .or_else(|| number.as_u64().map(|v| v.to_string())),
        serde_json::Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        _ => None,
    }
}

/// Extract the first numeric `leerlingId` from
/// `GET /rest/v1/account/me?additional=restricties`
/// (`additionalObjects.restricties.items[]`), same as desktop Stage 2.
fn extract_student_id_from_account_me(body: &serde_json::Value) -> Option<String> {
    body.pointer("/additionalObjects/restricties/items")
        .and_then(serde_json::Value::as_array)?
        .iter()
        .find_map(|item| item.get("leerlingId").and_then(value_to_id))
}

async fn resolve_student_id(state: &AppState, tokens: &TokenSet) -> Result<String, String> {
    if let Some(id) = clean_opt(&tokens.student_id) {
        return Ok(id);
    }
    let source = Arc::new(StaticTokenSource::new(
        tokens.access_token.clone(),
        tokens.api_base_url.clone(),
    ));
    let client = ApiClient::with_http(state.no_redirect.clone(), source);
    let response = client
        .get(
            "account/me",
            Some(&[("additional", "restricties")]),
            &GetOptions::platinum(),
        )
        .await
        .map_err(|error| match error {
            ClientError::RefreshRejected { .. } | ClientError::TokenRejected { .. } => {
                "Somtoday weigerde het toegangstoken. Log opnieuw in.".to_string()
            }
            ClientError::ApiNotAvailable { .. } => {
                "Somtoday-accountgegevens zijn niet beschikbaar voor dit account.".to_string()
            }
            _ => "Somtoday-accountgegevens konden niet worden opgehaald.".to_string(),
        })?;
    extract_student_id_from_account_me(&response.body)
        .ok_or_else(|| "Geen leerling-id gevonden bij dit Somtoday-account.".to_string())
}

fn error_json_with_detail(status: StatusCode, message: &str, cref: &str, detail: &str) -> Response {
    let mut response = (
        status,
        Json(serde_json::json!({
            "error": message,
            "ref": cref,
            "detail": detail,
        })),
    )
        .into_response();
    // Lets the web client distinguish an upstream Somtoday failure (our
    // backend answered) from a Render cold-start/edge 502. The browser must
    // not trip its server-reachability breaker or retry as a cold start.
    response.headers_mut().insert(
        axum::http::HeaderName::from_static("x-friday-upstream"),
        HeaderValue::from_static("somtoday"),
    );
    response
}

/// Safe branch summary for an unexpected SSO classification (host/path and
/// field names only; never form values, cookies, query strings or bodies).
fn sso_diagnostic(trace: &LoginTrace) -> String {
    if let Some((idx, event)) = trace
        .events
        .iter()
        .enumerate()
        .rev()
        .find(|(_, event)| event.note.as_deref() == Some("external_sso"))
    {
        let after = trace.events[..idx]
            .iter()
            .rev()
            .find(|event| event.kind == "post" || event.kind == "get")
            .map(|event| format!(" after={}:{}", event.kind, event.host_path))
            .unwrap_or_default();
        return format!("external_redirect={}{}", event.host_path, after);
    }
    if let Some(page) = trace.login_pages.last() {
        let host_path = trace
            .events
            .iter()
            .rev()
            .find(|event| event.kind == "page")
            .map(|event| event.host_path.as_str())
            .unwrap_or("?");
        let fields = if page.field_names.is_empty() {
            "none".to_string()
        } else {
            page.field_names.join("|")
        };
        let mut out = format!(
            "page={host_path} has_user={} has_pass={} sso_providers={} fields={fields}",
            page.has_username, page.has_password, page.sso_provider_count
        );
        if out.chars().count() > 320 {
            out = out.chars().take(319).collect::<String>() + "…";
        }
        return out;
    }
    "no_trace".to_string()
}

struct LoginFailure {
    status: StatusCode,
    message: &'static str,
    reason: &'static str,
    /// Only genuine credential failures consume the hourly account failure budget.
    count_failure: bool,
}

fn classify_http_status(status: u16) -> LoginFailure {
    if status == 429 {
        LoginFailure {
            status: StatusCode::TOO_MANY_REQUESTS,
            message: THROTTLED_MESSAGE,
            reason: "throttled",
            count_failure: false,
        }
    } else if status == 408 {
        LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: NETWORK_MESSAGE,
            reason: "timeout",
            count_failure: false,
        }
    } else if (500..600).contains(&status) {
        LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: TEMPORARY_MESSAGE,
            reason: "upstream_5xx",
            count_failure: false,
        }
    } else {
        LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: UNEXPECTED_MESSAGE,
            reason: "upstream_http",
            count_failure: false,
        }
    }
}

fn classify_auth_error(error: &AuthError) -> LoginFailure {
    match error {
        AuthError::NotStudent => LoginFailure {
            status: StatusCode::FORBIDDEN,
            message: NOT_STUDENT_MESSAGE,
            reason: "not_student",
            count_failure: false,
        },
        AuthError::Token(TokenError::Transient {
            status: Some(429), ..
        }) => LoginFailure {
            status: StatusCode::TOO_MANY_REQUESTS,
            message: THROTTLED_MESSAGE,
            reason: "token_throttled",
            count_failure: false,
        },
        AuthError::Token(TokenError::Transient { .. }) | AuthError::OAuthError(_) => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: NETWORK_MESSAGE,
            reason: "token_transient",
            count_failure: false,
        },
        AuthError::Token(TokenError::Rejected { .. }) => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: UNEXPECTED_MESSAGE,
            reason: "token_rejected",
            count_failure: false,
        },
        AuthError::StateMismatch
        | AuthError::MissingCode
        | AuthError::LoginPage
        | AuthError::InvalidCallbackUrl
        | AuthError::InvalidIdToken => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: UNEXPECTED_MESSAGE,
            reason: "auth_flow",
            count_failure: false,
        },
    }
}

fn sanitize_stage_token(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .take(32)
        .collect()
}

fn login_failure_stage(trace: &LoginTrace) -> String {
    let Some(event) = trace.events.last() else {
        return "unknown".to_string();
    };
    let kind = sanitize_stage_token(&event.kind);
    let kind = if kind.is_empty() {
        "unknown".to_string()
    } else {
        kind
    };
    match event
        .note
        .as_deref()
        .map(sanitize_stage_token)
        .filter(|note| !note.is_empty())
    {
        Some(note) => format!("{kind}:{note}"),
        None => kind,
    }
}

fn login_error_upstream_status(error: &PasswordLoginError) -> Option<u16> {
    match error {
        PasswordLoginError::HttpStatus(status) => Some(*status),
        PasswordLoginError::Auth(AuthError::Token(TokenError::Rejected { status, .. })) => {
            Some(*status)
        }
        PasswordLoginError::Auth(AuthError::Token(TokenError::Transient { status, .. })) => *status,
        _ => None,
    }
}

/// Secret-free diagnostic detail: fixed reason/stage tokens plus numeric
/// upstream status only (never URLs, queries, passwords, tokens or HTML).
fn login_failure_detail(
    error: &PasswordLoginError,
    failure: &LoginFailure,
    trace: &LoginTrace,
) -> String {
    let mut detail = format!("reason={}", failure.reason);
    if let Some(status) = login_error_upstream_status(error) {
        detail.push_str(&format!(" upstream={status}"));
    }
    detail.push_str(&format!(" stage={}", login_failure_stage(trace)));
    detail
}

fn classify_login_error(error: &PasswordLoginError) -> LoginFailure {
    match error {
        PasswordLoginError::SsoRequired => LoginFailure {
            status: StatusCode::BAD_REQUEST,
            message: SSO_REQUIRED_MESSAGE,
            reason: "sso_required",
            count_failure: false,
        },
        PasswordLoginError::WrongCredentials => LoginFailure {
            status: StatusCode::UNAUTHORIZED,
            message: WRONG_CREDENTIALS_MESSAGE,
            reason: "wrong_credentials",
            count_failure: true,
        },
        // First-page form error before any password submit: 401 to the user
        // but never counts as a credential failure.
        PasswordLoginError::LoginFailed => LoginFailure {
            status: StatusCode::UNAUTHORIZED,
            message: WRONG_CREDENTIALS_MESSAGE,
            reason: "login_failed",
            count_failure: false,
        },
        PasswordLoginError::BadRequest(_) => LoginFailure {
            status: StatusCode::BAD_REQUEST,
            message: MISSING_FIELDS_MESSAGE,
            reason: "bad_request",
            count_failure: false,
        },
        PasswordLoginError::Network => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: NETWORK_MESSAGE,
            reason: "network",
            count_failure: false,
        },
        PasswordLoginError::NoLoginForm => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: UNEXPECTED_MESSAGE,
            reason: "no_login_form",
            count_failure: false,
        },
        PasswordLoginError::LoginIncomplete => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: UNEXPECTED_MESSAGE,
            reason: "login_incomplete",
            count_failure: false,
        },
        PasswordLoginError::TooManyRedirects => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: UNEXPECTED_MESSAGE,
            reason: "too_many_redirects",
            count_failure: false,
        },
        PasswordLoginError::InvalidRedirect => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: UNEXPECTED_MESSAGE,
            reason: "invalid_redirect",
            count_failure: false,
        },
        PasswordLoginError::HttpStatus(status) => classify_http_status(*status),
        PasswordLoginError::Auth(error) => classify_auth_error(error),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SomtodayLoginBody {
    #[serde(default, alias = "school_uuid")]
    school_uuid: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
    /// Stage 4 test mode: include the redacted login trace + failure report.
    #[serde(default)]
    probe: Option<bool>,
}

async fn login(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<SomtodayLoginBody>,
) -> Response {
    let school_uuid = body.school_uuid.unwrap_or_default();
    let username = body.username.unwrap_or_default();
    let password = body.password.unwrap_or_default();
    let school_trim = school_uuid.trim();
    let username_trim = username.trim();
    #[cfg(feature = "somtoday-probe")]
    let probe_requested = body.probe.unwrap_or(false) && probe_enabled();
    #[cfg(not(feature = "somtoday-probe"))]
    let probe_requested = {
        let _ = body.probe;
        false
    };
    if school_trim.is_empty() || username_trim.is_empty() || password.is_empty() {
        let cref = new_ref();
        #[cfg(feature = "somtoday-probe")]
        if probe_requested {
            let mut trace = LoginTrace::default();
            trace.finish_error("bad_request");
            return login_failure_with_probe(
                StatusCode::BAD_REQUEST,
                MISSING_FIELDS_MESSAGE,
                &cref,
                &trace,
                "bad_request",
            );
        }
        let _ = probe_requested;
        return error_json(StatusCode::BAD_REQUEST, MISSING_FIELDS_MESSAGE, &cref);
    }

    let ip = client_ip(&headers, addr);
    let (pair_key, fail_key) = login_keys(ip, school_trim, username_trim);
    let blocked = {
        let mut limits = state.limits.lock().await;
        if let Some(retry) = limits.login_failures.blocked_for(&fail_key) {
            Some((retry, "somtoday-login-failures"))
        } else if let Err(retry) = limits.login_ip.check_with_retry(&format!("login-ip:{ip}")) {
            Some((retry, "somtoday-login-ip"))
        } else if let Err(retry) = limits.login_pair.check_with_retry(&pair_key) {
            Some((retry, "somtoday-login-pair"))
        } else {
            None
        }
    };
    if let Some((retry, reason)) = blocked {
        return rate_limited(
            retry,
            "Te veel inlogpogingen, probeer het later opnieuw.",
            reason,
        );
    }

    let endpoints = default_endpoints();
    // Always collect the safe, redacted login trace: test mode returns it in
    // probe reports, and production uses a tiny branch summary for SSO
    // diagnostics (never passwords, tokens, cookies or query strings).
    let (login_result, login_trace) = password::password_login_traced(
        &state.no_redirect,
        &endpoints,
        school_trim,
        username_trim,
        &password,
    )
    .await;
    // Drop the password as soon as the single attempt returns.
    drop(password);

    match login_result {
        Ok(tokens) => match resolve_student_id(&state, &tokens).await {
            Ok(student_id) => {
                state.limits.lock().await.login_failures.clear(&fail_key);
                let out = session_out(&tokens, Some(student_id));
                #[cfg(feature = "somtoday-probe")]
                let value = {
                    let mut value = serde_json::to_value(&out).unwrap();
                    if probe_requested {
                        if let Some(obj) = value.as_object_mut() {
                            obj.insert(
                                "loginTrace".to_string(),
                                serde_json::to_value(&login_trace)
                                    .unwrap_or(serde_json::Value::Null),
                            );
                        }
                    }
                    value
                };
                #[cfg(not(feature = "somtoday-probe"))]
                let value = serde_json::to_value(&out).unwrap();
                (StatusCode::OK, Json(value)).into_response()
            }
            Err(message) => {
                let cref = new_ref();
                let detail = "reason=student_id_unavailable stage=account_me";
                eprintln!("[{cref}] somtoday login failed (HTTP 502, {detail})");
                #[cfg(feature = "somtoday-probe")]
                if probe_requested {
                    let mut trace = login_trace.clone();
                    trace.finish_error("student_id_unavailable");
                    return login_failure_with_probe(
                        StatusCode::BAD_GATEWAY,
                        &message,
                        &cref,
                        &trace,
                        "student_id_unavailable",
                    );
                }
                error_json_with_detail(StatusCode::BAD_GATEWAY, &message, &cref, detail)
            }
        },
        Err(error) => {
            let failure = classify_login_error(&error);
            if failure.count_failure {
                state
                    .limits
                    .lock()
                    .await
                    .login_failures
                    .record_failure(&fail_key);
            }
            let cref = new_ref();
            let detail = if matches!(error, PasswordLoginError::SsoRequired) {
                sso_diagnostic(&login_trace)
            } else {
                login_failure_detail(&error, &failure, &login_trace)
            };
            eprintln!(
                "[{cref}] somtoday login failed (HTTP {}, {detail})",
                failure.status.as_u16()
            );
            #[cfg(feature = "somtoday-probe")]
            if probe_requested {
                return login_failure_with_probe(
                    failure.status,
                    failure.message,
                    &cref,
                    &login_trace,
                    &password::password_error_class(&error),
                );
            }
            error_json_with_detail(failure.status, failure.message, &cref, &detail)
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SomtodayRefreshBody {
    #[serde(default, alias = "refresh_token")]
    refresh_token: Option<String>,
    #[serde(default, alias = "client_id")]
    client_id: Option<String>,
}

async fn refresh(State(state): State<AppState>, Json(body): Json<SomtodayRefreshBody>) -> Response {
    let refresh_token = body.refresh_token.unwrap_or_default();
    let refresh_token = refresh_token.trim();
    if refresh_token.is_empty() {
        let cref = new_ref();
        return error_json(StatusCode::BAD_REQUEST, NO_REFRESH_TOKEN_MESSAGE, &cref);
    }
    let client_id = body
        .client_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(NATIVE_CLIENT_ID);
    let endpoints = default_endpoints();
    match auth::refresh_access_token(&state.no_redirect, &endpoints, refresh_token, client_id).await
    {
        Ok(tokens) => {
            let out = session_out(&tokens, None);
            (StatusCode::OK, Json(serde_json::to_value(&out).unwrap())).into_response()
        }
        Err(TokenError::Rejected { status, .. }) => {
            let cref = new_ref();
            eprintln!("[{cref}] somtoday refresh rejected (HTTP {status})");
            error_json(StatusCode::UNAUTHORIZED, REFRESH_EXPIRED_MESSAGE, &cref)
        }
        Err(TokenError::Transient { status, .. }) => {
            let cref = new_ref();
            match status {
                Some(status) => {
                    eprintln!("[{cref}] somtoday refresh transient (HTTP {status})")
                }
                None => eprintln!("[{cref}] somtoday refresh transient (network)"),
            }
            error_json(StatusCode::BAD_GATEWAY, REFRESH_FAILED_MESSAGE, &cref)
        }
    }
}

/// Stage 4 test-mode routes: compiled only with `somtoday-probe` AND active
/// only when runtime env `SOMTODAY_PROBE=1`. Otherwise every probe route
/// answers 404 (test/dev only; never enabled by default or in release).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SomtodaySsoExchangeBody {
    #[serde(default)]
    code: Option<String>,
    #[serde(default, alias = "code_verifier")]
    code_verifier: Option<String>,
}

fn valid_pkce_verifier(value: &str) -> bool {
    (43..=128).contains(&value.len())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_' | '~'))
}

fn classify_sso_exchange_error(error: &AuthError) -> LoginFailure {
    match error {
        AuthError::NotStudent => LoginFailure {
            status: StatusCode::FORBIDDEN,
            message: NOT_STUDENT_MESSAGE,
            reason: "not_student",
            count_failure: false,
        },
        AuthError::Token(TokenError::Transient {
            status: Some(429), ..
        }) => LoginFailure {
            status: StatusCode::TOO_MANY_REQUESTS,
            message: THROTTLED_MESSAGE,
            reason: "token_throttled",
            count_failure: false,
        },
        AuthError::Token(TokenError::Transient { .. }) => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: NETWORK_MESSAGE,
            reason: "token_transient",
            count_failure: false,
        },
        AuthError::Token(TokenError::Rejected { .. }) | AuthError::OAuthError(_) => LoginFailure {
            status: StatusCode::BAD_REQUEST,
            message: SSO_EXPIRED_MESSAGE,
            reason: "sso_code_rejected",
            count_failure: false,
        },
        AuthError::StateMismatch
        | AuthError::MissingCode
        | AuthError::LoginPage
        | AuthError::InvalidCallbackUrl
        | AuthError::InvalidIdToken => LoginFailure {
            status: StatusCode::BAD_GATEWAY,
            message: UNEXPECTED_MESSAGE,
            reason: "auth_flow",
            count_failure: false,
        },
    }
}

/// `POST /api/somtoday/sso/exchange`: stateless browser-SSO code exchange for
/// the public web learner client. Body: `{ code, codeVerifier }` (snake_case
/// aliases accepted). No password or token is stored/logged; the single code
/// exchange runs against fixed Somtoday endpoints and returns the normal
/// browser session shape. The client verifies `state` before calling, and
/// PKCE binds the code to this attempt.
async fn sso_exchange(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<SomtodaySsoExchangeBody>,
) -> Response {
    let code = body.code.unwrap_or_default();
    let code = code.trim();
    let verifier = body.code_verifier.unwrap_or_default();
    let verifier = verifier.trim();
    if code.is_empty()
        || verifier.is_empty()
        || code.len() > 8192
        || code.chars().any(|c| c.is_whitespace() || c.is_control())
        || !valid_pkce_verifier(verifier)
    {
        let cref = new_ref();
        return error_json(StatusCode::BAD_REQUEST, SSO_INCOMPLETE_MESSAGE, &cref);
    }

    let ip = client_ip(&headers, addr);
    let blocked = {
        let mut limits = state.limits.lock().await;
        limits
            .login_ip
            .check_with_retry(&format!("somtoday-sso-ip:{ip}"))
            .err()
    };
    if let Some(retry) = blocked {
        return rate_limited(
            retry,
            "Te veel inlogpogingen, probeer het later opnieuw.",
            "somtoday-sso-ip",
        );
    }

    let endpoints = default_endpoints();
    let result = auth::exchange_web_sso_code(&state.no_redirect, &endpoints, code, verifier).await;
    match result {
        Ok(tokens) => match resolve_student_id(&state, &tokens).await {
            Ok(student_id) => {
                let out = session_out(&tokens, Some(student_id));
                (StatusCode::OK, Json(serde_json::to_value(&out).unwrap())).into_response()
            }
            Err(message) => {
                let cref = new_ref();
                eprintln!("[{cref}] somtoday sso exchange failed (HTTP 502, student_id)");
                error_json(StatusCode::BAD_GATEWAY, &message, &cref)
            }
        },
        Err(error) => {
            let failure = classify_sso_exchange_error(&error);
            let cref = new_ref();
            eprintln!(
                "[{cref}] somtoday sso exchange failed (HTTP {}, {})",
                failure.status.as_u16(),
                failure.reason
            );
            error_json(failure.status, failure.message, &cref)
        }
    }
}

#[cfg(feature = "somtoday-probe")]
pub const PROBE_BODY_LIMIT: usize = 256 * 1024;
#[cfg(feature = "somtoday-probe")]
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(240);

#[cfg(feature = "somtoday-probe")]
fn probe_enabled_value(value: Option<&str>) -> bool {
    value == Some("1")
}

#[cfg(feature = "somtoday-probe")]
fn probe_enabled() -> bool {
    probe_enabled_value(std::env::var("SOMTODAY_PROBE").ok().as_deref())
}

#[cfg(feature = "somtoday-probe")]
fn probe_not_found() -> Response {
    let cref = new_ref();
    error_json(
        StatusCode::NOT_FOUND,
        "Somtoday-testmodus is niet ingeschakeld.",
        &cref,
    )
}

#[cfg(feature = "somtoday-probe")]
fn login_failure_with_probe(
    status: StatusCode,
    message: &str,
    cref: &str,
    trace: &LoginTrace,
    error_class: &str,
) -> Response {
    let report = somtoday_core::probe::ProbeReport::login_failure(trace.clone(), error_class);
    let trace_value = serde_json::to_value(trace).unwrap_or(serde_json::Value::Null);
    let report_value = serde_json::to_value(&report).unwrap_or(serde_json::Value::Null);
    (
        status,
        Json(serde_json::json!({
            "error": message,
            "ref": cref,
            "loginTrace": trace_value,
            "report": report_value,
        })),
    )
        .into_response()
}

/// `GET /api/somtoday/probe/available`: 404 unless the probe feature is
/// compiled in AND `SOMTODAY_PROBE=1` at runtime.
#[cfg(feature = "somtoday-probe")]
async fn probe_available() -> Response {
    if !probe_enabled() {
        return probe_not_found();
    }
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "enabled": true,
            "version": env!("CARGO_PKG_VERSION"),
        })),
    )
        .into_response()
}

#[cfg(feature = "somtoday-probe")]
async fn require_probe_enabled(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    if !probe_enabled() {
        return probe_not_found();
    }
    next.run(req).await
}

/// `POST /api/somtoday/probe/run` handler is below the env middleware too, so
/// even an invalid body never reaches parsing unless `SOMTODAY_PROBE=1`.
#[cfg(feature = "somtoday-probe")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeRunBody {
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    api_base_url: Option<String>,
    #[serde(default)]
    student_id: Option<String>,
    #[serde(default)]
    login_trace: Option<serde_json::Value>,
}

#[cfg(feature = "somtoday-probe")]
fn validated_probe_api_base(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return None;
    }
    let validated = somtoday_core::constants::validate_api_base(trimmed);
    if validated == trimmed.trim_end_matches('/') && trimmed.starts_with("https://") {
        return Some(validated);
    }
    // Rehearsal only: the local mock returns a loopback API base. Never
    // compiled into normal builds (`somtoday-mock` feature off by default).
    #[cfg(feature = "somtoday-mock")]
    {
        if let Ok(mock_base) = std::env::var("SOMTODAY_MOCK_URL") {
            let mock_base = mock_base.trim().trim_end_matches('/');
            if !mock_base.is_empty()
                && trimmed.trim_end_matches('/') == mock_base
                && somtoday_core::constants::Endpoints::mock(mock_base).allow_insecure_loopback
            {
                return Some(trimmed.trim_end_matches('/').to_string());
            }
        }
    }
    None
}

#[cfg(feature = "somtoday-probe")]
async fn probe_run(State(state): State<AppState>, Json(body): Json<ProbeRunBody>) -> Response {
    if !probe_enabled() {
        return probe_not_found();
    }
    let Some(access_token) = body
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Geen toegangstoken meegegeven voor de testmodus.",
            &cref,
        );
    };
    if access_token.len() > 16 * 1024
        || access_token
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Ongeldig toegangstoken voor de testmodus.",
            &cref,
        );
    }
    let Some(api_base_url) = body
        .api_base_url
        .as_deref()
        .and_then(validated_probe_api_base)
    else {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Ongeldig Somtoday API-adres voor de testmodus.",
            &cref,
        );
    };
    let Some(student_id) = body
        .student_id
        .as_deref()
        .map(str::trim)
        .filter(|value| {
            !value.is_empty() && value.len() <= 32 && value.chars().all(|c| c.is_ascii_digit())
        })
        .map(ToString::to_string)
    else {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Ongeldig of ontbrekend leerling-id voor de testmodus.",
            &cref,
        );
    };
    let login = body
        .login_trace
        .and_then(|value| serde_json::from_value::<LoginTrace>(value).ok())
        .unwrap_or_default();
    let source = Arc::new(StaticTokenSource::new(
        access_token.to_string(),
        api_base_url,
    ));
    let client = ApiClient::with_http(state.no_redirect.clone(), source);
    let report = run_probe_with_login(&client, &student_id, ProbeOptions::default(), login).await;
    match serde_json::to_value(&report) {
        Ok(value) => (StatusCode::OK, Json(value)).into_response(),
        Err(_) => {
            let cref = new_ref();
            eprintln!("[{cref}] somtoday probe serialize failed (HTTP 500)");
            error_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Testrapport kon niet worden gemaakt.",
                &cref,
            )
        }
    }
}

// Stage 6 read-only ops route. `args` may carry calendar range/filters, so a
// slightly larger cap than the 8 KB auth bodies; still tiny and bounded.
pub const CALL_BODY_LIMIT: usize = 128 * 1024;
pub const CALL_TIMEOUT: Duration = Duration::from_secs(120);

/// Validate the API base for `POST /api/somtoday/call`: production only
/// `https://somtoday.nl` / `https://*.somtoday.nl`; under the test-only
/// `somtoday-mock` feature the exact loopback base named by
/// `SOMTODAY_MOCK_URL` is additionally accepted (same pattern as probe).
fn validated_call_api_base(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return None;
    }
    let validated = somtoday_core::constants::validate_api_base(trimmed);
    if validated == trimmed.trim_end_matches('/') && trimmed.starts_with("https://") {
        return Some(validated);
    }
    #[cfg(feature = "somtoday-mock")]
    {
        if let Ok(mock_base) = std::env::var("SOMTODAY_MOCK_URL") {
            let mock_base = mock_base.trim().trim_end_matches('/');
            if !mock_base.is_empty()
                && trimmed.trim_end_matches('/') == mock_base
                && somtoday_core::constants::Endpoints::mock(mock_base).allow_insecure_loopback
            {
                return Some(trimmed.trim_end_matches('/').to_string());
            }
        }
    }
    None
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SomtodayCallBody {
    #[serde(default)]
    op: Option<String>,
    #[serde(default)]
    args: Option<serde_json::Value>,
    #[serde(default, alias = "access_token")]
    access_token: Option<String>,
    #[serde(default, alias = "api_base_url")]
    api_base_url: Option<String>,
    #[serde(default, alias = "student_id")]
    student_id: Option<String>,
}

/// `POST /api/somtoday/call`: stateless read-only Somtoday data op.
///
/// Body (camelCase, snake_case aliases accepted): `{ op, args?, accessToken,
/// apiBaseUrl, studentId }`. The server stores nothing; the access token, API
/// base, arguments and response data live only for this request. Never logs
/// the body, token, arguments or query strings — only a short ref, HTTP status
/// and the op's safe error class.
async fn somtoday_call(
    State(state): State<AppState>,
    Json(body): Json<SomtodayCallBody>,
) -> Response {
    let Some(op) = body
        .op
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Geen Somtoday-opdracht meegegeven.",
            &cref,
        );
    };
    if op.len() > 64 || !op.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Ongeldige Somtoday-opdracht.",
            &cref,
        );
    }
    let Some(access_token) = body
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Geen toegangstoken meegegeven voor Somtoday.",
            &cref,
        );
    };
    if access_token.len() > 16 * 1024
        || access_token
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Ongeldig toegangstoken voor Somtoday.",
            &cref,
        );
    }
    let Some(api_base_url) = body
        .api_base_url
        .as_deref()
        .and_then(validated_call_api_base)
    else {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Ongeldig Somtoday API-adres.",
            &cref,
        );
    };
    let Some(student_id) = body
        .student_id
        .as_deref()
        .map(str::trim)
        .filter(|value| {
            !value.is_empty() && value.len() <= 32 && value.chars().all(|c| c.is_ascii_digit())
        })
        .map(ToString::to_string)
    else {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Ongeldig of ontbrekend leerling-id.",
            &cref,
        );
    };
    let args = match body.args {
        Some(serde_json::Value::Null) | None => serde_json::json!({}),
        Some(value) => value,
    };
    if !args.is_object() {
        let cref = new_ref();
        return error_json(
            StatusCode::BAD_REQUEST,
            "Ongeldige opdrachtparameters.",
            &cref,
        );
    }

    let source = Arc::new(StaticTokenSource::new(
        access_token.to_string(),
        api_base_url,
    ));
    let client = ApiClient::with_http(state.no_redirect.clone(), source);
    match somtoday_core::ops::dispatch(&client, &student_id, op, &args).await {
        Ok(value) => (StatusCode::OK, Json(value)).into_response(),
        Err(error) => {
            let cref = new_ref();
            let status = StatusCode::from_u16(error.status()).unwrap_or(StatusCode::BAD_GATEWAY);
            let detail = format!("op={op} {}", error.diagnostic());
            eprintln!(
                "[{cref}] somtoday call failed (HTTP {}, {detail})",
                status.as_u16()
            );
            error_json_with_detail(status, error.message(), &cref, &detail)
        }
    }
}

/// Somtoday routes (`/api/somtoday/*`), merged into the `/api/*` rate-limited
/// + concurrency-limited group only when feature `somtoday` is enabled.
pub fn routes() -> Router<AppState> {
    let base = Router::new()
        .route("/api/somtoday/schools", get(schools))
        .route("/api/somtoday/login", post(login))
        .route("/api/somtoday/sso/exchange", post(sso_exchange))
        .route("/api/somtoday/refresh", post(refresh))
        .route_layer(DefaultBodyLimit::max(AUTH_BODY_LIMIT))
        .route_layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            REQUEST_TIMEOUT,
        ))
        .route_layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ))
        .route_layer(SetResponseHeaderLayer::overriding(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .route_layer(SetResponseHeaderLayer::overriding(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ));
    let call = Router::new()
        .route("/api/somtoday/call", post(somtoday_call))
        .route_layer(DefaultBodyLimit::max(CALL_BODY_LIMIT))
        .route_layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            CALL_TIMEOUT,
        ))
        .route_layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ))
        .route_layer(SetResponseHeaderLayer::overriding(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .route_layer(SetResponseHeaderLayer::overriding(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ));
    let base = base.merge(call);
    #[cfg(feature = "somtoday-probe")]
    {
        let probe = Router::new()
            .route("/api/somtoday/probe/available", get(probe_available))
            .route("/api/somtoday/probe/run", post(probe_run))
            .route_layer(DefaultBodyLimit::max(PROBE_BODY_LIMIT))
            .route_layer(axum::middleware::from_fn(require_probe_enabled))
            .route_layer(TimeoutLayer::with_status_code(
                StatusCode::REQUEST_TIMEOUT,
                PROBE_TIMEOUT,
            ))
            .route_layer(SetResponseHeaderLayer::overriding(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store"),
            ))
            .route_layer(SetResponseHeaderLayer::overriding(
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ))
            .route_layer(SetResponseHeaderLayer::overriding(
                header::REFERRER_POLICY,
                HeaderValue::from_static("no-referrer"),
            ));
        return base.merge(probe);
    }
    #[cfg(not(feature = "somtoday-probe"))]
    {
        base
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_schools_entries_and_skips_bad_duplicates() {
        let value = serde_json::json!([{
            "instellingen": [
                {"uuid": "u-1", "naam": " School A ", "plaats": " Amsterdam "},
                {"uuid": "u-1", "naam": "Duplicate", "plaats": "X"},
                {"uuid": "", "naam": "No uuid", "plaats": "Y"},
                {"uuid": "u-2", "naam": "School Z"},
                "not-an-object"
            ]
        }]);
        assert_eq!(
            parse_schools_json(&value).unwrap(),
            vec![
                School {
                    uuid: "u-1".into(),
                    naam: "School A".into(),
                    plaats: "Amsterdam".into()
                },
                School {
                    uuid: "u-2".into(),
                    naam: "School Z".into(),
                    plaats: String::new()
                },
            ]
        );
    }

    #[test]
    fn rejects_malformed_or_empty_school_documents() {
        assert!(parse_schools_json(&serde_json::json!({})).is_err());
        assert!(parse_schools_json(&serde_json::json!([])).is_err());
        assert!(parse_schools_json(&serde_json::json!([{"instellingen": []}])).is_err());
        assert!(parse_schools_json(&serde_json::json!([{"other": []}])).is_err());
    }

    #[tokio::test]
    async fn schools_cache_ttl_and_stale_fallback() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let cache = SchoolsCache::with_ttl(Duration::from_secs(60));
        let calls = Arc::new(AtomicUsize::new(0));
        let initial = vec![School {
            uuid: "u-1".into(),
            naam: "School A".into(),
            plaats: "Amsterdam".into(),
        }];
        let t0 = Instant::now();

        let fetch_ok = |calls: Arc<AtomicUsize>, list: Vec<School>| async move {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(list)
        };
        let first = cache
            .get_or_fetch_at(t0, || {
                fetch_ok(
                    Arc::clone(&calls),
                    vec![School {
                        uuid: "u-1".into(),
                        naam: "School A".into(),
                        plaats: "Amsterdam".into(),
                    }],
                )
            })
            .await
            .unwrap();
        assert_eq!(first, initial);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Fresh within the TTL: no fetch even if the closure would fail.
        let second = cache
            .get_or_fetch_at(t0 + Duration::from_secs(30), || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(())
            })
            .await
            .unwrap();
        assert_eq!(second, initial);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Expired: fetch new list.
        let fresh = vec![School {
            uuid: "u-2".into(),
            naam: "School B".into(),
            plaats: "Utrecht".into(),
        }];
        let third = cache
            .get_or_fetch_at(t0 + Duration::from_secs(61), || {
                fetch_ok(
                    Arc::clone(&calls),
                    vec![School {
                        uuid: "u-2".into(),
                        naam: "School B".into(),
                        plaats: "Utrecht".into(),
                    }],
                )
            })
            .await
            .unwrap();
        assert_eq!(third, fresh);
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Expired AND fetch fails: last-known-good list stays available.
        let fourth = cache
            .get_or_fetch_at(t0 + Duration::from_secs(122), || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(())
            })
            .await
            .unwrap();
        assert_eq!(fourth, fresh);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn schools_cache_fails_without_any_cached_list() {
        let cache = SchoolsCache::with_ttl(Duration::from_secs(60));
        assert!(cache.get_or_fetch(|| async { Err(()) }).await.is_err());
    }

    fn sample_tokens() -> TokenSet {
        TokenSet {
            access_token: "secret-access-marker".into(),
            refresh_token: "secret-refresh-marker".into(),
            expires_at: "2030-01-02T03:04:05+00:00".parse().unwrap(),
            api_base_url: "https://api.somtoday.nl/".into(),
            client_id: NATIVE_CLIENT_ID.into(),
            id_token: Some("secret-id-token-marker".into()),
            tenant_uuid: Some("tenant-1".into()),
            school_name: Some("Fixture College".into()),
            given_name: Some("Fixture".into()),
            affiliation: vec!["student".into()],
            student_id: Some("123456".into()),
        }
    }

    #[test]
    fn session_out_contains_only_browser_fields_and_never_id_token() {
        let tokens = sample_tokens();
        let out = session_out(&tokens, Some("987654321".into()));
        let value = serde_json::to_value(&out).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "tokens": {
                    "accessToken": "secret-access-marker",
                    "refreshToken": "secret-refresh-marker",
                    "expiresAt": "2030-01-02T03:04:05+00:00",
                    "apiBaseUrl": "https://api.somtoday.nl",
                    "clientId": NATIVE_CLIENT_ID,
                    "tenantUuid": "tenant-1",
                    "schoolName": "Fixture College",
                    "studentId": "987654321"
                },
                "schoolName": "Fixture College",
                "studentId": "987654321"
            })
        );
        let serialized = value.to_string();
        assert!(!serialized.contains("id_token"));
        assert!(!serialized.contains("secret-id-token-marker"));
        assert!(!serialized.contains("given_name"));
        assert!(!serialized.contains("affiliation"));
        let debug = format!("{out:?}");
        assert!(!debug.contains("secret-access-marker"));
        assert!(!debug.contains("secret-refresh-marker"));
    }

    #[test]
    fn extracts_student_id_from_restricties() {
        let body = serde_json::json!({
            "additionalObjects": {
                "restricties": {
                    "items": [
                        {"leerlingId": 111, "huiswerkBekijkenAan": true},
                        {"leerlingId": "222"}
                    ]
                }
            }
        });
        assert_eq!(
            extract_student_id_from_account_me(&body).as_deref(),
            Some("111")
        );
        assert_eq!(
            extract_student_id_from_account_me(&serde_json::json!({
                "additionalObjects": {"restricties": {"items": []}}
            })),
            None
        );
        assert_eq!(
            extract_student_id_from_account_me(&serde_json::json!({})),
            None
        );
    }

    #[cfg(feature = "somtoday-probe")]
    #[test]
    fn probe_env_gate_requires_exactly_one() {
        assert!(probe_enabled_value(Some("1")));
        assert!(!probe_enabled_value(None));
        assert!(!probe_enabled_value(Some("0")));
        assert!(!probe_enabled_value(Some("true")));
        assert!(!probe_enabled_value(Some(" 1 ")));
    }

    #[cfg(feature = "somtoday-probe")]
    #[test]
    fn probe_api_base_accepts_only_https_somtoday_hosts() {
        assert_eq!(
            validated_probe_api_base("https://api.somtoday.nl/").as_deref(),
            Some("https://api.somtoday.nl")
        );
        assert_eq!(
            validated_probe_api_base("https://school.somtoday.nl/base").as_deref(),
            Some("https://school.somtoday.nl/base")
        );
        assert_eq!(validated_probe_api_base("http://api.somtoday.nl"), None);
        assert_eq!(validated_probe_api_base("https://evil.example"), None);
        assert_eq!(
            validated_probe_api_base("https://user@api.somtoday.nl"),
            None
        );
        assert_eq!(
            validated_probe_api_base("https://api.somtoday.nl?x=1"),
            None
        );
        assert_eq!(validated_probe_api_base(""), None);
    }

    #[cfg(feature = "somtoday-probe")]
    #[tokio::test]
    async fn probe_login_failure_json_includes_report_and_trace_only() {
        let mut trace = LoginTrace::default();
        trace.record_event(
            "post",
            "inloggen.somtoday.nl/login/submit",
            Some(200),
            Some("form_submit"),
        );
        trace.finish_error("wrong_credentials");
        let response = login_failure_with_probe(
            StatusCode::UNAUTHORIZED,
            "Gebruikersnaam of wachtwoord is niet juist.",
            "ref12345",
            &trace,
            "wrong_credentials",
        );
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            value["error"],
            "Gebruikersnaam of wachtwoord is niet juist."
        );
        assert_eq!(value["ref"], "ref12345");
        assert_eq!(value["loginTrace"]["success"], false);
        assert_eq!(value["loginTrace"]["error_class"], "wrong_credentials");
        assert_eq!(value["report"]["metadata"]["overall_available"], false);
        assert_eq!(
            value["report"]["metadata"]["error_class"],
            "wrong_credentials"
        );
        assert!(!value.to_string().contains("secret-marker"));
    }

    #[test]
    fn login_failure_detail_includes_safe_reason_upstream_and_stage() {
        let mut trace = LoginTrace::default();
        trace.record_url_event(
            "post",
            "https://inloggen.somtoday.nl/login/submit?password=MARKER_PASSWORD&token=MARKER_TOKEN",
            Some(502),
            Some("password_form"),
        );
        let error = PasswordLoginError::HttpStatus(502);
        let failure = classify_login_error(&error);
        let detail = login_failure_detail(&error, &failure, &trace);
        assert_eq!(
            detail,
            "reason=upstream_5xx upstream=502 stage=post:password_form"
        );
        assert!(!detail.contains("MARKER_PASSWORD"));
        assert!(!detail.contains("MARKER_TOKEN"));
        assert!(!detail.contains("http"));
        assert!(!detail.contains('/'));
        assert!(!detail.contains('?'));

        let mut token_trace = LoginTrace::default();
        token_trace.record_url_event(
            "token_request",
            "https://inloggen.somtoday.nl/oauth2/token?code=MARKER_CODE",
            Some(503),
            Some("server_error"),
        );
        let token_error = PasswordLoginError::Auth(AuthError::Token(TokenError::Transient {
            status: Some(503),
            reason: somtoday_core::auth::TransientReason::ServerError,
        }));
        let token_failure = classify_login_error(&token_error);
        let token_detail = login_failure_detail(&token_error, &token_failure, &token_trace);
        assert_eq!(
            token_detail,
            "reason=token_transient upstream=503 stage=token_request:server_error"
        );
        assert!(!token_detail.contains("MARKER_CODE"));

        let mut network_trace = LoginTrace::default();
        network_trace.record_url_event(
            "get",
            "https://inloggen.somtoday.nl/oauth2/authorize?state=MARKER_STATE",
            None,
            Some("network"),
        );
        let network_error = PasswordLoginError::Network;
        let network_failure = classify_login_error(&network_error);
        let network_detail = login_failure_detail(&network_error, &network_failure, &network_trace);
        assert_eq!(network_detail, "reason=network stage=get:network");
        assert!(!network_detail.contains("MARKER_STATE"));
        assert!(!network_detail.contains("oauth2"));
    }

    #[tokio::test]
    async fn login_failure_response_has_detail_and_upstream_header_without_secrets() {
        let mut trace = LoginTrace::default();
        trace.record_url_event(
            "post",
            "https://inloggen.somtoday.nl/login/submit?password=MARKER_PASSWORD",
            Some(502),
            Some("password_form"),
        );
        let error = PasswordLoginError::HttpStatus(502);
        let failure = classify_login_error(&error);
        let detail = login_failure_detail(&error, &failure, &trace);
        let response =
            error_json_with_detail(failure.status, failure.message, "ref-upstream", &detail);
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            response
                .headers()
                .get("x-friday-upstream")
                .and_then(|value| value.to_str().ok()),
            Some("somtoday")
        );
        let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["error"], TEMPORARY_MESSAGE);
        assert_eq!(value["ref"], "ref-upstream");
        assert_eq!(
            value["detail"],
            "reason=upstream_5xx upstream=502 stage=post:password_form"
        );
        let rendered = value.to_string();
        assert!(!rendered.contains("MARKER_PASSWORD"));
        assert!(!rendered.contains("inloggen.somtoday.nl"));
    }

    #[test]
    fn login_error_mapping_is_dutch_and_marks_only_wrong_credentials() {
        let sso = classify_login_error(&PasswordLoginError::SsoRequired);
        assert_eq!(sso.status, StatusCode::BAD_REQUEST);
        assert_eq!(sso.message, SSO_REQUIRED_MESSAGE);
        assert!(SSO_REQUIRED_MESSAGE.contains('—'));
        assert!(!sso.count_failure);

        let wrong = classify_login_error(&PasswordLoginError::WrongCredentials);
        assert_eq!(wrong.status, StatusCode::UNAUTHORIZED);
        assert_eq!(wrong.message, "Gebruikersnaam of wachtwoord is niet juist.");
        assert!(wrong.count_failure);

        let failed = classify_login_error(&PasswordLoginError::LoginFailed);
        assert_eq!(failed.status, StatusCode::UNAUTHORIZED);
        assert_eq!(failed.message, wrong.message);
        assert!(!failed.count_failure);

        let bad = classify_login_error(&PasswordLoginError::BadRequest("inloggegevens"));
        assert_eq!(bad.status, StatusCode::BAD_REQUEST);
        assert!(!bad.count_failure);

        let network = classify_login_error(&PasswordLoginError::Network);
        assert_eq!(network.status, StatusCode::BAD_GATEWAY);
        assert!(!network.count_failure);

        let throttled = classify_login_error(&PasswordLoginError::HttpStatus(429));
        assert_eq!(throttled.status, StatusCode::TOO_MANY_REQUESTS);
        assert!(!throttled.count_failure);

        let transient_429 = classify_login_error(&PasswordLoginError::Auth(AuthError::Token(
            TokenError::Transient {
                status: Some(429),
                reason: somtoday_core::auth::TransientReason::RateLimited,
            },
        )));
        assert_eq!(transient_429.status, StatusCode::TOO_MANY_REQUESTS);

        let not_student = classify_login_error(&PasswordLoginError::Auth(AuthError::NotStudent));
        assert_eq!(not_student.status, StatusCode::FORBIDDEN);
        assert!(!not_student.count_failure);
    }

    #[test]
    fn sso_exchange_validates_verifier_and_body_aliases() {
        assert!(valid_pkce_verifier(&"a".repeat(43)));
        assert!(valid_pkce_verifier(&"A-z_0.~".repeat(9)));
        assert!(!valid_pkce_verifier(&"a".repeat(42)));
        assert!(!valid_pkce_verifier(&"a".repeat(129)));
        assert!(!valid_pkce_verifier(
            "has space in the verifier ................................"
        ));
        let camel: SomtodaySsoExchangeBody = serde_json::from_value(serde_json::json!({
            "code": "auth-code-marker",
            "codeVerifier": "verifier-marker"
        }))
        .unwrap();
        assert_eq!(camel.code.as_deref(), Some("auth-code-marker"));
        assert_eq!(camel.code_verifier.as_deref(), Some("verifier-marker"));
        let snake: SomtodaySsoExchangeBody = serde_json::from_value(serde_json::json!({
            "code": "auth-code-marker",
            "code_verifier": "verifier-marker"
        }))
        .unwrap();
        assert_eq!(snake.code.as_deref(), Some("auth-code-marker"));
        assert_eq!(snake.code_verifier.as_deref(), Some("verifier-marker"));
        let not_student = classify_sso_exchange_error(&AuthError::NotStudent);
        assert_eq!(not_student.status, StatusCode::FORBIDDEN);
        assert_eq!(not_student.message, NOT_STUDENT_MESSAGE);
        let rejected = classify_sso_exchange_error(&AuthError::Token(TokenError::Rejected {
            status: 400,
            oauth_error: Some("invalid_grant".into()),
        }));
        assert_eq!(rejected.status, StatusCode::BAD_REQUEST);
        assert_eq!(rejected.message, SSO_EXPIRED_MESSAGE);
        assert!(!rejected.count_failure);
        let throttled = classify_sso_exchange_error(&AuthError::Token(TokenError::Transient {
            status: Some(429),
            reason: somtoday_core::auth::TransientReason::RateLimited,
        }));
        assert_eq!(throttled.status, StatusCode::TOO_MANY_REQUESTS);
    }

    #[test]
    fn login_and_refresh_bodies_accept_camel_and_snake_case() {
        let camel: SomtodayLoginBody = serde_json::from_value(serde_json::json!({
            "schoolUuid": "u-1", "username": "user", "password": "pw"
        }))
        .unwrap();
        assert_eq!(camel.school_uuid.as_deref(), Some("u-1"));
        let snake: SomtodayLoginBody = serde_json::from_value(serde_json::json!({
            "school_uuid": "u-1", "username": "user", "password": "pw"
        }))
        .unwrap();
        assert_eq!(snake.school_uuid.as_deref(), Some("u-1"));

        let camel_refresh: SomtodayRefreshBody = serde_json::from_value(serde_json::json!({
            "refreshToken": "r", "clientId": "c"
        }))
        .unwrap();
        assert_eq!(camel_refresh.refresh_token.as_deref(), Some("r"));
        assert_eq!(camel_refresh.client_id.as_deref(), Some("c"));
        let snake_refresh: SomtodayRefreshBody = serde_json::from_value(serde_json::json!({
            "refresh_token": "r", "client_id": "c"
        }))
        .unwrap();
        assert_eq!(snake_refresh.refresh_token.as_deref(), Some("r"));
        assert_eq!(snake_refresh.client_id.as_deref(), Some("c"));
    }

    #[test]
    fn call_api_base_validation_accepts_somtoday_https_only() {
        assert_eq!(
            validated_call_api_base("https://api.somtoday.nl/").as_deref(),
            Some("https://api.somtoday.nl")
        );
        assert_eq!(
            validated_call_api_base("https://school.somtoday.nl/base").as_deref(),
            Some("https://school.somtoday.nl/base")
        );
        for bad in [
            "",
            "http://api.somtoday.nl",
            "https://evil.example",
            "https://user@api.somtoday.nl",
            "https://api.somtoday.nl?x=1",
            "not a url",
        ] {
            assert_eq!(validated_call_api_base(bad), None, "candidate {bad}");
        }
    }

    #[test]
    fn call_body_accepts_camel_and_snake_case() {
        let camel: SomtodayCallBody = serde_json::from_value(serde_json::json!({
            "op": "account",
            "args": {},
            "accessToken": "a",
            "apiBaseUrl": "https://api.somtoday.nl",
            "studentId": "4242"
        }))
        .unwrap();
        assert_eq!(camel.op.as_deref(), Some("account"));
        assert_eq!(camel.access_token.as_deref(), Some("a"));
        assert_eq!(
            camel.api_base_url.as_deref(),
            Some("https://api.somtoday.nl")
        );
        assert_eq!(camel.student_id.as_deref(), Some("4242"));

        let snake: SomtodayCallBody = serde_json::from_value(serde_json::json!({
            "op": "account",
            "access_token": "a",
            "api_base_url": "https://api.somtoday.nl",
            "student_id": "4242"
        }))
        .unwrap();
        assert_eq!(snake.op.as_deref(), Some("account"));
        assert_eq!(snake.access_token.as_deref(), Some("a"));
        assert_eq!(
            snake.api_base_url.as_deref(),
            Some("https://api.somtoday.nl")
        );
        assert_eq!(snake.student_id.as_deref(), Some("4242"));
    }

    fn sso_post(body: Vec<u8>) -> axum::extract::Request {
        use axum::extract::ConnectInfo;
        let mut request = axum::extract::Request::builder()
            .method("POST")
            .uri("/api/somtoday/sso/exchange")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body))
            .unwrap();
        request.extensions_mut().insert(ConnectInfo(
            "203.0.113.5:443".parse::<std::net::SocketAddr>().unwrap(),
        ));
        request
    }

    #[tokio::test]
    async fn sso_exchange_route_rejects_malformed_requests_without_network() {
        use tower::ServiceExt;
        let app = call_test_app();
        let verifier = "a".repeat(64);
        let cases = [
            serde_json::json!({}),
            serde_json::json!({"code": "auth-code-marker", "codeVerifier": "short"}),
            serde_json::json!({"code": "has space", "codeVerifier": verifier}),
            serde_json::json!({"codeVerifier": verifier}),
        ];
        for body in cases {
            let response = app
                .clone()
                .oneshot(sso_post(serde_json::to_vec(&body).unwrap()))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let value = response_json(response).await;
            assert_eq!(value["error"], SSO_INCOMPLETE_MESSAGE);
            assert!(value["ref"].as_str().is_some());
            assert!(!value.to_string().contains("auth-code-marker"));
            assert!(!value.to_string().contains(&"a".repeat(43)));
        }
    }

    fn call_test_app() -> axum::Router {
        crate::build_router(crate::build_state(), tower_http::cors::CorsLayer::new())
    }

    fn call_post(body: Vec<u8>) -> axum::extract::Request {
        use axum::extract::ConnectInfo;
        let mut request = axum::extract::Request::builder()
            .method("POST")
            .uri("/api/somtoday/call")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body))
            .unwrap();
        request.extensions_mut().insert(ConnectInfo(
            "203.0.113.5:443".parse::<std::net::SocketAddr>().unwrap(),
        ));
        request
    }

    async fn response_json(response: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn call_route_hardening_body_cap_and_validation() {
        use tower::ServiceExt;
        let app = call_test_app();

        // Body cap applies before JSON extraction.
        let too_big = vec![b'x'; CALL_BODY_LIMIT + 1];
        let response = app.clone().oneshot(call_post(too_big)).await.unwrap();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);

        // Missing fields -> 400 with hardening headers and error/ref only.
        let response = app
            .clone()
            .oneshot(call_post(br#"{}"#.to_vec()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            response.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        assert_eq!(
            response
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .unwrap(),
            "nosniff"
        );
        assert_eq!(
            response.headers().get(header::REFERRER_POLICY).unwrap(),
            "no-referrer"
        );
        let value = response_json(response).await;
        assert!(value["error"].as_str().is_some());
        assert!(value["ref"].as_str().is_some());

        // Invalid API base rejected before any network.
        let body = serde_json::json!({
            "op": "account",
            "args": {},
            "accessToken": "token-marker-secret",
            "apiBaseUrl": "http://api.somtoday.nl",
            "studentId": "4242"
        });
        let response = app
            .clone()
            .oneshot(call_post(serde_json::to_vec(&body).unwrap()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let value = response_json(response).await;
        assert_eq!(value["error"], "Ongeldig Somtoday API-adres.");
        assert!(!value.to_string().contains("token-marker-secret"));

        // Invalid student id rejected before any network.
        let body = serde_json::json!({
            "op": "account",
            "args": {},
            "accessToken": "token-marker-secret",
            "apiBaseUrl": "https://api.somtoday.nl",
            "studentId": "../4242"
        });
        let response = app
            .clone()
            .oneshot(call_post(serde_json::to_vec(&body).unwrap()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        // Unknown op maps the core unsupported_op error to 400 without network.
        let body = serde_json::json!({
            "op": "delete_everything",
            "accessToken": "token-marker-secret",
            "apiBaseUrl": "https://api.somtoday.nl",
            "studentId": "4242"
        });
        let response = app
            .oneshot(call_post(serde_json::to_vec(&body).unwrap()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let value = response_json(response).await;
        assert!(value["error"]
            .as_str()
            .unwrap()
            .contains("niet ondersteund"));
        assert!(!value.to_string().contains("token-marker-secret"));
    }

    #[cfg(feature = "somtoday-mock")]
    struct EnvVarGuard {
        key: &'static str,
        old: Option<String>,
    }

    #[cfg(feature = "somtoday-mock")]
    impl EnvVarGuard {
        fn set(key: &'static str, value: &str) -> Self {
            let old = std::env::var(key).ok();
            std::env::set_var(key, value);
            Self { key, old }
        }
    }

    #[cfg(feature = "somtoday-mock")]
    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            match &self.old {
                Some(value) => std::env::set_var(self.key, value),
                None => std::env::remove_var(self.key),
            }
        }
    }

    #[cfg(feature = "somtoday-mock")]
    fn fixture(name: &str) -> serde_json::Value {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../shared/somtoday-fixtures")
            .join(name);
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("read fixture {}: {error}", path.display()));
        serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("parse fixture {}: {error}", path.display()))
    }

    #[cfg(feature = "somtoday-mock")]
    #[tokio::test]
    async fn call_route_dispatches_against_mock_and_maps_401_safely() {
        use somtoday_core::mock::{MockFixture, MockServer};
        use tower::ServiceExt;

        let server = MockServer::start().await;
        let state = server.state();
        state.set_fixture(
            "/rest/v1/account/me",
            MockFixture::json(200, fixture("account_me.json")),
        );
        state.set_fixture(
            "/rest/v1/leerlingen/4242",
            MockFixture::json(200, fixture("student.json")),
        );
        state.set_fixture(
            "/rest/v1/leerlingen/verzorger/schoolgegevens",
            MockFixture::json(200, fixture("schoolgegevens.json")),
        );
        let _guard = EnvVarGuard::set("SOMTODAY_MOCK_URL", server.base_url());
        let token = state.mint_access_token();
        let app = call_test_app();

        let body = serde_json::json!({
            "op": "account",
            "args": {},
            "accessToken": token,
            "apiBaseUrl": server.base_url(),
            "studentId": "4242"
        });
        let response = app
            .clone()
            .oneshot(call_post(serde_json::to_vec(&body).unwrap()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        let value = response_json(response).await;
        assert_eq!(value["UuId"], "account-uuid-0001");
        assert_eq!(value["Persoon"]["Roepnaam"], "Fien");
        assert!(!value.to_string().contains(&token));

        let requests = state.requests();
        assert!(!requests.is_empty());
        assert!(requests.iter().all(|r| r.method == "GET"));
        let counters = state.counters();
        assert_eq!(
            counters.api_user_agent.as_deref(),
            Some(somtoday_core::user_agent().as_str())
        );
        assert_eq!(
            counters.api_accept.as_deref(),
            Some(somtoday_core::constants::ACCEPT)
        );

        // Invalid token: one refresh/retry inside the client, then safe 401.
        let bad_token = "secret-invalid-token-marker";
        let body = serde_json::json!({
            "op": "account",
            "args": {},
            "accessToken": bad_token,
            "apiBaseUrl": server.base_url(),
            "studentId": "4242"
        });
        let response = app
            .oneshot(call_post(serde_json::to_vec(&body).unwrap()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let value = response_json(response).await;
        assert!(value["error"].as_str().unwrap().contains("toegangstoken"));
        assert!(!value.to_string().contains(bad_token));
        assert!(value["ref"].as_str().is_some());
    }
}
