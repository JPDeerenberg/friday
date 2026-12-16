//! Safe, serializable login tracing for the probe report.
//!
//! Everything stored here is deliberately secret-free: host/path only (never
//! query strings), HTTP statuses, exact form field *names* and presence
//! booleans, state verification outcome, sanitized OAuth `error` codes,
//! id_token claim *names*, `expires_in`, and refresh present/rotated booleans.
//! Passwords, tokens, authorization codes, PKCE verifiers, state values,
//! cookies, raw response bodies, error descriptions and query strings are
//! never accepted into this structure.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One ordered login-phase HTTP/redirect event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginTraceEvent {
    /// Event kind (`get`, `post`, `redirect`, `callback`, `token_request`, ...).
    pub kind: String,
    /// Host + path only. Query strings, fragments and userinfo are stripped.
    pub host_path: String,
    #[serde(default)]
    pub status: Option<u16>,
    /// Optional fixed/safe annotation (never raw HTML, URLs or error text).
    #[serde(default)]
    pub note: Option<String>,
}

/// Login-page fields found on one parsed form page. Names/booleans only.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginPageTrace {
    /// Exact HTML input `name` attributes (validated identifier shape).
    #[serde(default)]
    pub field_names: Vec<String>,
    pub has_username: bool,
    pub has_password: bool,
    pub sso_links_present: bool,
    pub sso_provider_count: usize,
}

/// State verification outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StateCheck {
    /// State was returned and matched the expected value.
    Verified,
    /// No state was returned (allowed by the callback parser).
    Missing,
    /// State was returned but did not match.
    Mismatch,
}

/// Safe token/refresh response summary: claim names and metadata only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenResponseTrace {
    /// Token endpoint host + path (no query string).
    pub endpoint_host_path: String,
    #[serde(default)]
    pub status: Option<u16>,
    /// Claim names present in the id_token payload, sorted (never values).
    #[serde(default)]
    pub claim_names: Vec<String>,
    /// Numeric `expires_in` value from the token response.
    #[serde(default)]
    pub expires_in: Option<i64>,
    /// Whether the response itself carried a non-empty `refresh_token`.
    pub refresh_token_present: bool,
    /// True when a refresh response returned a different refresh token.
    pub refresh_rotated: bool,
    /// Sanitized OAuth `error` code only (never error_description/body).
    #[serde(default)]
    pub oauth_error_code: Option<String>,
}

/// Safe login trace attached to a [`crate::probe::ProbeReport`].
///
/// `Debug` is secret-free by construction; every field is sanitized before it
/// is inserted.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginTrace {
    #[serde(default)]
    pub events: Vec<LoginTraceEvent>,
    #[serde(default)]
    pub login_pages: Vec<LoginPageTrace>,
    #[serde(default)]
    pub state: Option<StateCheck>,
    #[serde(default)]
    pub oauth_error_codes: Vec<String>,
    /// Authorization-code token exchange summary.
    #[serde(default)]
    pub token: Option<TokenResponseTrace>,
    /// Refresh token grant summary.
    #[serde(default)]
    pub refresh: Option<TokenResponseTrace>,
    #[serde(default)]
    pub success: bool,
    /// Fixed, secret-free error classification (never raw error text).
    #[serde(default)]
    pub error_class: Option<String>,
}

impl fmt::Debug for LoginTrace {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginTrace")
            .field("events", &self.events)
            .field("login_pages", &self.login_pages)
            .field("state", &self.state)
            .field("oauth_error_codes", &self.oauth_error_codes)
            .field("token", &self.token)
            .field("refresh", &self.refresh)
            .field("success", &self.success)
            .field("error_class", &self.error_class)
            .finish()
    }
}

impl LoginTrace {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record an event with an already-safe host/path string and optional
    /// fixed/safe note.
    pub fn record_event(
        &mut self,
        kind: &str,
        host_path: &str,
        status: Option<u16>,
        note: Option<&str>,
    ) {
        let host_path = host_path.split(['?', '#']).next().unwrap_or("").to_string();
        self.events.push(LoginTraceEvent {
            kind: kind.to_string(),
            host_path,
            status,
            note: note.map(ToString::to_string),
        });
    }

    /// Record an event from a URL, storing only its host + path (query
    /// strings, fragments and userinfo are stripped).
    pub fn record_url_event(
        &mut self,
        kind: &str,
        url: &str,
        status: Option<u16>,
        note: Option<&str>,
    ) {
        let host_path = safe_host_path(url);
        self.record_event(kind, &host_path, status, note);
    }

    /// Append a parsed login-page summary (exact field names + booleans only).
    pub fn record_login_page(&mut self, page: LoginPageTrace) {
        self.login_pages.push(page);
    }

    /// Record a sanitized OAuth `error` code (deduplicated).
    pub fn record_oauth_error_code(&mut self, code: &str) {
        let cleaned = sanitize_oauth_code(code);
        if !cleaned.is_empty() && !self.oauth_error_codes.iter().any(|c| c == &cleaned) {
            self.oauth_error_codes.push(cleaned);
        }
    }

    pub fn set_state(&mut self, state: StateCheck) {
        self.state = Some(state);
    }

    pub fn finish_success(&mut self) {
        self.success = true;
        self.error_class = None;
    }

    pub fn finish_error(&mut self, error_class: impl Into<String>) {
        self.success = false;
        self.error_class = Some(error_class.into());
    }

    /// Merge another trace into this one (events/pages appended, token/refresh
    /// summary latest-wins, OAuth codes deduplicated, failure wins).
    pub fn merge(&mut self, other: LoginTrace) {
        self.events.extend(other.events);
        self.login_pages.extend(other.login_pages);
        for code in other.oauth_error_codes {
            if !self.oauth_error_codes.iter().any(|c| c == &code) {
                self.oauth_error_codes.push(code);
            }
        }
        if other.state.is_some() {
            self.state = other.state;
        }
        if other.token.is_some() {
            self.token = other.token;
        }
        if other.refresh.is_some() {
            self.refresh = other.refresh;
        }
        if other.error_class.is_some() {
            self.success = false;
            if self.error_class.is_none() {
                self.error_class = other.error_class;
            }
        } else if other.success && self.error_class.is_none() {
            self.success = true;
        }
    }

    pub fn merged(mut self, other: LoginTrace) -> LoginTrace {
        self.merge(other);
        self
    }
}

/// Sanitize a host/path from a URL string. Never includes scheme userinfo,
/// query string or fragment; invalid URLs become a fixed placeholder.
pub fn safe_host_path(raw: &str) -> String {
    match url::Url::parse(raw.trim()) {
        Ok(parsed) => {
            let host = parsed.host_str().unwrap_or("?");
            format!("{}{}", host, parsed.path())
        }
        Err(_) => "ongeldige-url".to_string(),
    }
}

/// Keep only a short identifier-shaped OAuth error code (no descriptions).
pub(crate) fn sanitize_oauth_code(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(64)
        .collect()
}

fn json_string<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn expires_in_value(obj: &serde_json::Map<String, Value>) -> Option<i64> {
    let value = obj.get("expires_in")?;
    if let Some(number) = value.as_i64() {
        Some(number)
    } else if let Some(number) = value.as_u64() {
        i64::try_from(number).ok()
    } else {
        value.as_str()?.trim().parse::<i64>().ok()
    }
}

/// Build a safe token response summary from a raw JSON response body.
/// Only claim names, `expires_in` and presence/rotation booleans are kept.
pub(crate) fn token_response_trace(
    endpoint_host_path: String,
    status: Option<u16>,
    body: Option<&Value>,
    previous_refresh_token: Option<&str>,
    oauth_error_code: Option<String>,
) -> TokenResponseTrace {
    let obj = body.and_then(Value::as_object);
    let claim_names = obj
        .and_then(|obj| json_string(obj, "id_token"))
        .map(crate::auth::jwt_claim_names)
        .unwrap_or_default();
    let expires_in = obj.and_then(expires_in_value);
    let response_refresh = obj.and_then(|obj| json_string(obj, "refresh_token"));
    let refresh_token_present = response_refresh.is_some();
    let refresh_rotated = match (previous_refresh_token, response_refresh) {
        (Some(previous), Some(current)) => previous != current,
        _ => false,
    };
    TokenResponseTrace {
        endpoint_host_path,
        status,
        claim_names,
        expires_in,
        refresh_token_present,
        refresh_rotated,
        oauth_error_code,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use serde_json::json;

    fn jwt(claims: &Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
        format!("{header}.{payload}.signature")
    }

    #[test]
    fn token_response_trace_keeps_names_and_booleans_only() {
        let id_token = jwt(&json!({
            "given_name": "MARKER_GIVEN_NAME",
            "orgname": "MARKER_ORG",
            "affiliation": "student",
            "sub": "MARKER_SUB",
            "leerlingen": "{\"ll\":[{\"id\":424242}]}"
        }));
        let body = json!({
            "access_token": "MARKER_ACCESS_TOKEN",
            "refresh_token": "MARKER_NEW_REFRESH",
            "expires_in": 3600,
            "id_token": id_token
        });
        let trace = token_response_trace(
            "inloggen.somtoday.nl/oauth2/token".to_string(),
            Some(200),
            Some(&body),
            Some("MARKER_OLD_REFRESH"),
            None,
        );
        assert_eq!(trace.status, Some(200));
        assert_eq!(trace.expires_in, Some(3600));
        assert!(trace.refresh_token_present);
        assert!(trace.refresh_rotated);
        for claim in ["sub", "given_name", "orgname", "affiliation", "leerlingen"] {
            assert!(trace.claim_names.contains(&claim.to_string()));
        }
        let mut whole = LoginTrace::default();
        whole.token = Some(trace);
        whole.finish_success();
        let serialized = serde_json::to_string(&whole).unwrap();
        let debug = format!("{whole:?}");
        for marker in [
            "MARKER_ACCESS_TOKEN",
            "MARKER_NEW_REFRESH",
            "MARKER_OLD_REFRESH",
            "MARKER_GIVEN_NAME",
            "MARKER_ORG",
            "MARKER_SUB",
            "424242",
        ] {
            assert!(!serialized.contains(marker), "leaked {marker}");
            assert!(!debug.contains(marker), "debug leaked {marker}");
        }
    }

    #[test]
    fn record_event_strips_query_and_fragment() {
        let mut trace = LoginTrace::default();
        trace.record_event(
            "get",
            "inloggen.somtoday.nl/oauth2/authorize?state=MARKER_STATE#frag",
            Some(200),
            None,
        );
        assert_eq!(
            trace.events[0].host_path,
            "inloggen.somtoday.nl/oauth2/authorize"
        );
        assert!(!serde_json::to_string(&trace).unwrap().contains("MARKER"));
    }
}
