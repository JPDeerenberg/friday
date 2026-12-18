//! Somtoday OAuth2 authorization-code + PKCE flow, token exchange/refresh and
//! token/id_token parsing.
//!
//! Security notes:
//! - Never log tokens, authorization codes, cookies, PKCE verifiers or query
//!   strings. Token-bearing structs implement redacted `Debug`.
//! - The token POST is the only POST here (plus the login form in
//!   [`crate::password`]). Refresh is a single attempt: refresh tokens are
//!   single-use and must never be resent automatically.
//! - Error text carries at most an HTTP status and an OAuth `error` code;
//!   raw response bodies, tokens, codes and URLs are never included.

use std::fmt;
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Utc};
use rand::RngExt;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::constants::{
    user_agent, Endpoints, CLAIMS, NATIVE_CLIENT_ID, REDIRECT_URI, SCOPE, SESSION_NO,
    WEB_CLIENT_ID, WEB_REDIRECT_URI,
};
use crate::trace::{safe_host_path, token_response_trace, TokenResponseTrace};

pub use crate::trace::LoginTrace;

const VERIFIER_UNRESERVED: &[u8] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
const TOKEN_TIMEOUT: Duration = Duration::from_secs(20);

/// Classification of token endpoint failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransientReason {
    Network,
    Timeout,
    RateLimited,
    ServerError,
    OtherHttp,
    Parse,
    MissingField(&'static str),
    InvalidIdToken,
}

impl fmt::Display for TransientReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TransientReason::Network => write!(f, "netwerkfout"),
            TransientReason::Timeout => write!(f, "time-out"),
            TransientReason::RateLimited => write!(f, "te veel verzoeken"),
            TransientReason::ServerError => write!(f, "serverfout"),
            TransientReason::OtherHttp => write!(f, "onverwachte HTTP-status"),
            TransientReason::Parse => write!(f, "ongeldig antwoord"),
            TransientReason::MissingField(field) => write!(f, "ontbrekend veld {field}"),
            TransientReason::InvalidIdToken => write!(f, "ongeldig id_token"),
        }
    }
}

/// Error from a token-endpoint call. No token/code/body/query ever appears in
/// its `Display` output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenError {
    /// 4xx (except 408/429): the token/code/client was rejected.
    Rejected {
        status: u16,
        oauth_error: Option<String>,
    },
    /// 408/429/5xx, network failure or malformed response: retry may help and
    /// stored tokens must not be wiped.
    Transient {
        status: Option<u16>,
        reason: TransientReason,
    },
}

impl TokenError {
    pub fn is_rejected(&self) -> bool {
        matches!(self, TokenError::Rejected { .. })
    }

    pub fn is_transient(&self) -> bool {
        matches!(self, TokenError::Transient { .. })
    }

    pub fn status(&self) -> Option<u16> {
        match self {
            TokenError::Rejected { status, .. } => Some(*status),
            TokenError::Transient { status, .. } => *status,
        }
    }
}

impl fmt::Display for TokenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TokenError::Rejected {
                status,
                oauth_error,
            } => match oauth_error {
                Some(code) => write!(
                    f,
                    "Somtoday tokenaanvraag geweigerd (HTTP {status}, {code})"
                ),
                None => write!(f, "Somtoday tokenaanvraag geweigerd (HTTP {status})"),
            },
            TokenError::Transient { status, reason } => match status {
                Some(status) => write!(
                    f,
                    "Somtoday tokenaanvraag mislukt (HTTP {status}: {reason})"
                ),
                None => write!(f, "Somtoday tokenaanvraag mislukt ({reason})"),
            },
        }
    }
}

impl std::error::Error for TokenError {}

/// Classify a non-success token endpoint HTTP status.
pub fn classify_token_http_status(status: u16, oauth_error: Option<String>) -> TokenError {
    if (400..500).contains(&status) && status != 408 && status != 429 {
        TokenError::Rejected {
            status,
            oauth_error,
        }
    } else {
        let reason = match status {
            408 => TransientReason::Timeout,
            429 => TransientReason::RateLimited,
            500..=599 => TransientReason::ServerError,
            _ => TransientReason::OtherHttp,
        };
        TokenError::Transient {
            status: Some(status),
            reason,
        }
    }
}

/// Errors from the OAuth flow. `Display` never includes codes, tokens, query
/// strings or raw response bodies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthError {
    StateMismatch,
    MissingCode,
    LoginPage,
    InvalidCallbackUrl,
    OAuthError(String),
    InvalidIdToken,
    Token(TokenError),
    NotStudent,
}

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AuthError::StateMismatch => {
                write!(
                    f,
                    "De inlogstatus kwam niet overeen. Probeer opnieuw in te loggen."
                )
            }
            AuthError::MissingCode => write!(f, "Er ontbreekt een inlogcode in de callback."),
            AuthError::LoginPage => write!(
                f,
                "Je hebt de inlogpagina gekopieerd in plaats van de callback-URL."
            ),
            AuthError::InvalidCallbackUrl => {
                write!(f, "Geen geldige Somtoday-callback gevonden.")
            }
            AuthError::OAuthError(code) => write!(f, "Somtoday weigerde de login ({code})."),
            AuthError::InvalidIdToken => write!(f, "Het id_token van Somtoday is ongeldig."),
            AuthError::Token(error) => write!(f, "{error}"),
            AuthError::NotStudent => write!(
                f,
                "Dit account is geen leerling-account. Alleen leerling-accounts worden ondersteund."
            ),
        }
    }
}

impl std::error::Error for AuthError {}

impl From<TokenError> for AuthError {
    fn from(value: TokenError) -> Self {
        AuthError::Token(value)
    }
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut rng = rand::rng();
    let mut out = [0u8; N];
    for byte in &mut out {
        *byte = rng.random_range(0u16..256) as u8;
    }
    out
}

/// Generate a PKCE code verifier with `length` unreserved characters
/// (clamped to RFC 7636's 43..=128; default 64).
pub fn generate_verifier_with_length(length: usize) -> String {
    let size = length.clamp(43, 128);
    // 198 is the largest multiple of 66 (the unreserved alphabet size) <= 256.
    const UNBIASED_LIMIT: u16 = 198;
    let alphabet_len = VERIFIER_UNRESERVED.len() as u16;
    let mut rng = rand::rng();
    let mut out = String::with_capacity(size);
    while out.len() < size {
        let value = rng.random_range(0u16..UNBIASED_LIMIT);
        out.push(VERIFIER_UNRESERVED[(value % alphabet_len) as usize] as char);
    }
    out
}

/// Generate a default PKCE code verifier (64 unreserved characters).
pub fn generate_verifier() -> String {
    generate_verifier_with_length(64)
}

/// S256 code challenge: base64url(SHA-256(verifier)) without padding.
pub fn challenge_from_verifier(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

fn base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Random OAuth `state` value (16 random bytes, base64url).
pub fn generate_state() -> String {
    base64url(&random_bytes::<16>())
}

/// PKCE verifier + state for one authorization flow. Redacted `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct AuthFlow {
    pub code_verifier: String,
    pub state: String,
}

impl fmt::Debug for AuthFlow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthFlow")
            .field("code_verifier", &"<redacted>")
            .field("state", &"<redacted>")
            .finish()
    }
}

impl Default for AuthFlow {
    fn default() -> Self {
        Self::new()
    }
}

impl AuthFlow {
    pub fn new() -> Self {
        Self {
            code_verifier: generate_verifier(),
            state: generate_state(),
        }
    }

    /// Build a flow from known values (tests).
    pub fn from_parts(code_verifier: impl Into<String>, state: impl Into<String>) -> Self {
        Self {
            code_verifier: code_verifier.into(),
            state: state.into(),
        }
    }

    pub fn code_challenge(&self) -> String {
        challenge_from_verifier(&self.code_verifier)
    }

    /// Native authorize URL against production endpoints. No `prompt=login`;
    /// optional `tenant_uuid`; always includes PKCE, state, `session=no_session`
    /// and the exact claims JSON.
    pub fn authorize_url(&self, tenant_uuid: Option<&str>) -> String {
        self.authorize_url_with(&Endpoints::production(), tenant_uuid)
    }

    /// Authorize URL against explicit endpoints (used by mock/tests and the
    /// web password flow).
    pub fn authorize_url_with(&self, endpoints: &Endpoints, tenant_uuid: Option<&str>) -> String {
        build_authorize_url(
            &endpoints.authorize_url,
            &self.code_challenge(),
            &self.state,
            tenant_uuid,
        )
    }

    /// Verify a returned callback `state`. A missing/empty state is allowed
    /// (some Somtoday redirects omit it); when present it must match exactly.
    pub fn verify_state(&self, returned: Option<&str>) -> Result<(), AuthError> {
        verify_state_value(&self.state, returned)
    }
}

/// Verify an OAuth callback state: missing/empty is allowed, present must
/// match exactly.
pub fn verify_state_value(expected: &str, returned: Option<&str>) -> Result<(), AuthError> {
    match returned.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(()),
        Some(value) if value == expected => Ok(()),
        Some(_) => Err(AuthError::StateMismatch),
    }
}

/// Build the Somtoday authorize URL. Never adds `prompt=login`.
pub fn build_authorize_url(
    authorize_url: &str,
    code_challenge: &str,
    state: &str,
    tenant_uuid: Option<&str>,
) -> String {
    let Ok(mut url) = url::Url::parse(authorize_url) else {
        return authorize_url.to_string();
    };
    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("response_type", "code")
            .append_pair("client_id", NATIVE_CLIENT_ID)
            .append_pair("redirect_uri", REDIRECT_URI)
            .append_pair("scope", SCOPE)
            .append_pair("code_challenge", code_challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", state);
        if let Some(tenant) = tenant_uuid.map(str::trim).filter(|t| !t.is_empty()) {
            query.append_pair("tenant_uuid", tenant);
        }
        query
            .append_pair("session", SESSION_NO)
            .append_pair("claims", CLAIMS);
    }
    url.to_string()
}

/// Build the browser SSO authorize URL for the public web learner client.
///
/// Mirrors the official Somtoday web client (PKCE S256, openid + claims,
/// `tenant_uuid`) and requests `response_mode=fragment` so the authorization
/// code lands in the URL fragment. Somtoday's own HTTPS callback page consumes
/// query parameters, but leaves the fragment in the address bar, which makes
/// the code available to Friday's paste step without a custom-scheme redirect.
pub fn build_web_sso_authorize_url(
    authorize_url: &str,
    code_challenge: &str,
    state: &str,
    tenant_uuid: Option<&str>,
) -> String {
    let Ok(mut url) = url::Url::parse(authorize_url) else {
        return authorize_url.to_string();
    };
    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("response_type", "code")
            .append_pair("client_id", WEB_CLIENT_ID)
            .append_pair("redirect_uri", WEB_REDIRECT_URI)
            .append_pair("scope", SCOPE)
            .append_pair("code_challenge", code_challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", state)
            .append_pair("response_mode", "fragment");
        if let Some(tenant) = tenant_uuid.map(str::trim).filter(|t| !t.is_empty()) {
            query.append_pair("tenant_uuid", tenant);
        }
        query.append_pair("claims", CLAIMS);
    }
    url.to_string()
}

/// Parsed callback parameters. `Debug` redacts the code and state.
#[derive(Clone, PartialEq, Eq)]
pub struct CallbackParams {
    pub code: String,
    pub state: Option<String>,
    pub error: Option<String>,
}

impl fmt::Debug for CallbackParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CallbackParams")
            .field("code", &"<redacted>")
            .field("state", &self.state.as_ref().map(|_| "<present>"))
            .field("error", &self.error)
            .finish()
    }
}

/// Parse a `somtoday://...?...` callback URL.
pub fn parse_callback_url(raw: &str) -> Result<CallbackParams, AuthError> {
    let url = url::Url::parse(raw.trim()).map_err(|_| AuthError::InvalidCallbackUrl)?;
    let scheme = url.scheme().to_ascii_lowercase();
    let valid_scheme = match scheme.as_str() {
        "somtoday" => {
            let host = url.host_str().unwrap_or_default();
            host.eq_ignore_ascii_case("nl.topicus.somtoday.leerling")
                && url.path().ends_with("/callback")
        }
        "somtodayleerling" => url
            .host_str()
            .unwrap_or_default()
            .eq_ignore_ascii_case("oauth"),
        _ => false,
    };
    if !valid_scheme {
        return Err(AuthError::InvalidCallbackUrl);
    }

    let mut code = None;
    let mut state = None;
    let mut error = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "code" if !value.trim().is_empty() => code = Some(value.into_owned()),
            "state" if !value.trim().is_empty() => state = Some(value.into_owned()),
            "error" if !value.trim().is_empty() => {
                error = Some(sanitize_oauth_code(&value));
            }
            _ => {}
        }
    }
    if let Some(error) = error {
        return Err(AuthError::OAuthError(error));
    }
    let code = code.ok_or(AuthError::MissingCode)?;
    Ok(CallbackParams {
        code,
        state,
        error: None,
    })
}

pub(crate) fn sanitize_oauth_code(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "error".to_string()
    } else {
        cleaned
    }
}

fn find_pasted_param(input: &str, name: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let needle = format!("{name}=");
    let needle_bytes = needle.as_bytes();
    let mut index = 0usize;
    while index + needle_bytes.len() < bytes.len() {
        if (bytes[index] == b'?' || bytes[index] == b'&')
            && &bytes[index + 1..index + 1 + needle_bytes.len()] == needle_bytes
        {
            let start = index + 1 + needle_bytes.len();
            let mut end = start;
            while end < bytes.len() {
                let byte = bytes[end];
                if matches!(
                    byte,
                    b'&' | b' ' | b'"' | b'\'' | b'<' | b'>' | b'\r' | b'\n' | b'\t'
                ) {
                    break;
                }
                end += 1;
            }
            if end > start {
                let raw = &input[start..end];
                let decoded = url::form_urlencoded::parse(format!("v={raw}").as_bytes())
                    .next()
                    .map(|(_, value)| value.into_owned())
                    .unwrap_or_else(|| raw.to_string());
                if !decoded.is_empty() {
                    return Some(decoded);
                }
            }
        }
        index += 1;
    }
    None
}

/// Forgiving paste parser for a `somtoday://` callback URL, a DevTools
/// `location:` header line, surrounding headers, or a bare code. Verifies
/// `expected_state` only when the paste carries a state. (Stage 2 paste
/// fallback; pattern documented in `SOMTODAY_EVIDENCE.md` Stage 2.)
pub fn parse_paste_callback(
    input: &str,
    expected_state: Option<&str>,
) -> Result<CallbackParams, AuthError> {
    let value = input.trim();
    if value.is_empty() {
        return Err(AuthError::MissingCode);
    }
    if let Some(error) = find_pasted_param(value, "error") {
        return Err(AuthError::OAuthError(sanitize_oauth_code(&error)));
    }
    if let Some(code) = find_pasted_param(value, "code") {
        let state = find_pasted_param(value, "state");
        if let Some(expected) = expected_state {
            verify_state_value(expected, state.as_deref())?;
        }
        return Ok(CallbackParams {
            code,
            state,
            error: None,
        });
    }
    let lower = value.to_ascii_lowercase();
    if find_pasted_param(value, "auth").is_some()
        || lower.contains("inloggen.somtoday.nl")
        || lower.contains("code_challenge=")
    {
        return Err(AuthError::LoginPage);
    }
    // Bare code pasted on its own (no scheme/path/query separators).
    if !value.chars().any(|c| {
        c.is_whitespace() || matches!(c, '/' | '?' | '&' | '=' | ':' | '"' | '\'' | '<' | '>')
    }) {
        return Ok(CallbackParams {
            code: value.to_string(),
            state: None,
            error: None,
        });
    }
    Err(AuthError::MissingCode)
}

/// JWT compact-shape check matching `somtoday-mcp/src/pkce.ts:42-44`.
pub fn is_jwt_string(value: &str) -> bool {
    let mut parts = value.split('.');
    let Some(header) = parts.next() else {
        return false;
    };
    let Some(payload) = parts.next() else {
        return false;
    };
    let Some(signature) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    if !header.starts_with("eyJ") || payload.is_empty() {
        return false;
    }
    let b64url_char = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    header.chars().all(b64url_char)
        && payload.chars().all(b64url_char)
        && signature.chars().all(b64url_char)
}

fn decode_base64url_lenient(value: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(value.trim_end_matches('=')).ok()
}

/// Decode the (unverified) id_token payload. Display metadata only; the token
/// is never trusted for authorization decisions in this crate.
pub fn decode_jwt_payload(id_token: &str) -> Option<Map<String, Value>> {
    let payload = id_token.split('.').nth(1)?;
    let bytes = decode_base64url_lenient(payload)?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    value.as_object().cloned()
}

/// Claim names present in an id_token payload, sorted. Safe for logs/probe
/// (names only, never values).
pub fn jwt_claim_names(id_token: &str) -> Vec<String> {
    let Some(payload) = decode_jwt_payload(id_token) else {
        return Vec::new();
    };
    let mut names: Vec<String> = payload.keys().cloned().collect();
    names.sort();
    names
}

/// Payload claim names, sorted. Safe for logs/probe.
pub fn payload_claim_names(payload: &Map<String, Value>) -> Vec<String> {
    let mut names: Vec<String> = payload.keys().cloned().collect();
    names.sort();
    names
}

fn clean_string(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) => {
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

/// Extract one string claim from an id_token payload.
pub fn extract_string_claim(payload: &Map<String, Value>, claim: &str) -> Option<String> {
    clean_string(payload.get(claim))
}

fn collect_affiliations(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return;
            }
            // Tolerate a JSON-encoded claim value too.
            if trimmed.starts_with('[') || trimmed.starts_with('{') {
                if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                    collect_affiliations(&parsed, out);
                    return;
                }
            }
            if !out.iter().any(|v| v.eq_ignore_ascii_case(trimmed)) {
                out.push(trimmed.to_string());
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_affiliations(item, out);
            }
        }
        Value::Object(map) => {
            for key in ["values", "value", "name"] {
                if let Some(inner) = map.get(key) {
                    collect_affiliations(inner, out);
                }
            }
        }
        _ => {}
    }
}

/// Tolerant `affiliation` claim extraction. Handles a string, an array of
/// strings, `{ "values": [...] }` / `{ "value": ... }`, and JSON-encoded
/// strings. Case is preserved; compare with `is_student_affiliation`.
pub fn extract_affiliations(payload: &Map<String, Value>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(value) = payload.get("affiliation") {
        collect_affiliations(value, &mut out);
    }
    out
}

/// True when any affiliation is `student` (case-insensitive).
pub fn is_student_affiliation(affiliations: &[String]) -> bool {
    affiliations
        .iter()
        .any(|value| value.trim().eq_ignore_ascii_case("student"))
}

fn id_string(value: &Value) -> Option<String> {
    match value {
        Value::Number(number) => Some(number.to_string()),
        Value::String(text) => {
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

fn student_id_from_parsed(value: &Value) -> Option<String> {
    match value {
        Value::Array(items) => items.iter().find_map(|item| {
            item.as_object()
                .and_then(|obj| obj.get("id"))
                .and_then(id_string)
        }),
        Value::Object(map) => {
            if let Some(id) = map.get("id").and_then(id_string) {
                return Some(id);
            }
            if let Some(ll) = map.get("ll") {
                return student_id_from_parsed(ll);
            }
            // Tolerate another wrapper object/array.
            for nested in map.values() {
                if let Some(id) = student_id_from_parsed(nested) {
                    return Some(id);
                }
            }
            None
        }
        _ => None,
    }
}

/// Extract the numeric student id from the `leerlingen` claim.
///
/// Evidence: `somtoday-login/docs/somtoday-api/auth.md` ("leerlingen" is a
/// JSON string with `.ll[]` entries carrying a numeric `id`) and
/// `somtoday-mcp/ouder-portal.openapi.yaml:482` (`leerlingen.ll[].id`). The
/// claim may arrive as an object/array or as a JSON-encoded string, so both
/// are accepted.
pub fn extract_student_id(payload: &Map<String, Value>) -> Option<String> {
    let value = payload.get("leerlingen")?;
    let parsed = match value {
        Value::String(text) => serde_json::from_str::<Value>(text.trim()).ok()?,
        other => other.clone(),
    };
    student_id_from_parsed(&parsed)
}

/// Parsed token response. Token values are redacted from `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct TokenSet {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: DateTime<Utc>,
    pub api_base_url: String,
    pub client_id: String,
    pub id_token: Option<String>,
    pub tenant_uuid: Option<String>,
    pub school_name: Option<String>,
    pub given_name: Option<String>,
    pub affiliation: Vec<String>,
    pub student_id: Option<String>,
}

impl fmt::Debug for TokenSet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TokenSet")
            .field("access_token", &"<redacted>")
            .field("refresh_token", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .field("api_base_url", &self.api_base_url)
            .field("client_id", &self.client_id)
            .field("id_token", &self.id_token.as_ref().map(|_| "<redacted>"))
            .field("tenant_uuid", &self.tenant_uuid)
            .field("school_name", &self.school_name)
            .field("given_name", &self.given_name)
            .field("affiliation", &self.affiliation)
            .field("student_id", &self.student_id)
            .finish()
    }
}

impl TokenSet {
    /// True only when affiliation includes `student`.
    pub fn is_student(&self) -> bool {
        is_student_affiliation(&self.affiliation)
    }

    /// Require a student affiliation for login flows.
    pub fn require_student(&self) -> Result<(), AuthError> {
        if self.is_student() {
            Ok(())
        } else {
            Err(AuthError::NotStudent)
        }
    }

    /// Claim names present in the id_token, sorted (safe for logs/probe).
    pub fn claim_names(&self) -> Vec<String> {
        self.id_token
            .as_deref()
            .map(jwt_claim_names)
            .unwrap_or_default()
    }
}

struct TokenHttpOutcome {
    status: u16,
    ok: bool,
    json: Option<serde_json::Value>,
    oauth_error: Option<String>,
}

fn token_form_body(fields: &[(&str, &str)]) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in fields {
        serializer.append_pair(key, value);
    }
    serializer.finish()
}

async fn post_token_form(
    http: &reqwest::Client,
    token_url: &str,
    fields: &[(&str, &str)],
) -> Result<TokenHttpOutcome, TokenError> {
    let body = token_form_body(fields);
    let response = http
        .post(token_url)
        .timeout(TOKEN_TIMEOUT)
        .header(reqwest::header::USER_AGENT, user_agent())
        .header(reqwest::header::ACCEPT, crate::constants::ACCEPT_JSON)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(body)
        .send()
        .await
        .map_err(|error| {
            let reason = if error.is_timeout() {
                TransientReason::Timeout
            } else {
                TransientReason::Network
            };
            TokenError::Transient {
                status: None,
                reason,
            }
        })?;

    let status = response.status().as_u16();
    let text = response.text().await.map_err(|error| {
        let reason = if error.is_timeout() {
            TransientReason::Timeout
        } else {
            TransientReason::Network
        };
        TokenError::Transient {
            status: None,
            reason,
        }
    })?;
    let ok = (200..300).contains(&status);
    let json = serde_json::from_str::<serde_json::Value>(&text).ok();
    let oauth_error = if ok {
        None
    } else {
        json.as_ref()
            .and_then(|value| value.get("error"))
            .and_then(Value::as_str)
            .map(sanitize_oauth_code)
    };
    Ok(TokenHttpOutcome {
        status,
        ok,
        json,
        oauth_error,
    })
}

fn parse_expires_in(obj: &Map<String, Value>) -> Result<i64, TokenError> {
    let Some(value) = obj.get("expires_in") else {
        return Err(TokenError::Transient {
            status: None,
            reason: TransientReason::MissingField("expires_in"),
        });
    };
    let seconds = if let Some(number) = value.as_i64() {
        number
    } else if let Some(number) = value.as_u64() {
        i64::try_from(number).map_err(|_| TokenError::Transient {
            status: None,
            reason: TransientReason::Parse,
        })?
    } else if let Some(text) = value.as_str() {
        text.trim()
            .parse::<i64>()
            .map_err(|_| TokenError::Transient {
                status: None,
                reason: TransientReason::Parse,
            })?
    } else {
        return Err(TokenError::Transient {
            status: None,
            reason: TransientReason::Parse,
        });
    };
    if seconds < 0 {
        return Err(TokenError::Transient {
            status: None,
            reason: TransientReason::Parse,
        });
    }
    Ok(seconds)
}

/// Parse a token endpoint JSON response into a [`TokenSet`].
///
/// `previous_refresh_token` keeps the previous refresh token when a refresh
/// response omits `refresh_token`. On refresh, `id_token` and its metadata may
/// be absent; the caller can merge metadata from the previous set.
pub fn parse_token_response_json(
    value: &Value,
    client_id: &str,
    previous_refresh_token: Option<&str>,
    endpoints: &Endpoints,
) -> Result<TokenSet, TokenError> {
    let Some(obj) = value.as_object() else {
        return Err(TokenError::Transient {
            status: None,
            reason: TransientReason::Parse,
        });
    };

    let access_token = clean_string(obj.get("access_token")).ok_or(TokenError::Transient {
        status: None,
        reason: TransientReason::MissingField("access_token"),
    })?;
    let refresh_token = clean_string(obj.get("refresh_token"))
        .or_else(|| {
            previous_refresh_token
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToString::to_string)
        })
        .ok_or(TokenError::Transient {
            status: None,
            reason: TransientReason::MissingField("refresh_token"),
        })?;
    let expires_in = parse_expires_in(obj)?;

    let id_token = match obj.get("id_token") {
        None | Some(Value::Null) => None,
        Some(Value::String(token)) if is_jwt_string(token) => Some(token.clone()),
        Some(_) => {
            return Err(TokenError::Transient {
                status: None,
                reason: TransientReason::InvalidIdToken,
            })
        }
    };

    let mut school_name = None;
    let mut given_name = None;
    let mut affiliation = Vec::new();
    let mut student_id = None;
    if let Some(token) = id_token.as_deref() {
        if let Some(payload) = decode_jwt_payload(token) {
            log::debug!(
                "somtoday id_token claims: {:?}",
                payload_claim_names(&payload)
            );
            school_name = extract_string_claim(&payload, "orgname");
            given_name = extract_string_claim(&payload, "given_name");
            affiliation = extract_affiliations(&payload);
            student_id = extract_student_id(&payload);
        }
    }

    let api_base_url = endpoints.resolve_api_base(
        obj.get("somtoday_api_url")
            .and_then(Value::as_str)
            .map(str::trim),
    );
    let tenant_uuid = clean_string(obj.get("somtoday_tenant"));
    let expires_at = Utc::now() + chrono::Duration::seconds(expires_in);

    Ok(TokenSet {
        access_token,
        refresh_token,
        expires_at,
        api_base_url,
        client_id: client_id.to_string(),
        id_token,
        tenant_uuid,
        school_name,
        given_name,
        affiliation,
        student_id,
    })
}

/// Secret-free classification of a token-endpoint error (safe for reports).
pub fn token_error_class(error: &TokenError) -> String {
    match error {
        TokenError::Rejected { status, .. } => format!("token_rejected_http_{status}"),
        TokenError::Transient { status, reason } => {
            let reason_key = match reason {
                TransientReason::Network => "network",
                TransientReason::Timeout => "timeout",
                TransientReason::RateLimited => "rate_limited",
                TransientReason::ServerError => "server_error",
                TransientReason::OtherHttp => "other_http",
                TransientReason::Parse => "parse",
                TransientReason::MissingField(_) => "missing_field",
                TransientReason::InvalidIdToken => "invalid_id_token",
            };
            match status {
                Some(status) => format!("token_transient_http_{status}_{reason_key}"),
                None => format!("token_transient_{reason_key}"),
            }
        }
    }
}

/// Secret-free classification of an OAuth flow error (safe for reports).
pub fn auth_error_class(error: &AuthError) -> String {
    match error {
        AuthError::StateMismatch => "state_mismatch".to_string(),
        AuthError::MissingCode => "missing_code".to_string(),
        AuthError::LoginPage => "login_page_pasted".to_string(),
        AuthError::InvalidCallbackUrl => "invalid_callback_url".to_string(),
        AuthError::OAuthError(_) => "oauth_error".to_string(),
        AuthError::InvalidIdToken => "invalid_id_token".to_string(),
        AuthError::Token(error) => token_error_class(error),
        AuthError::NotStudent => "not_student".to_string(),
    }
}

fn transient_reason_note(reason: &TransientReason) -> &'static str {
    match reason {
        TransientReason::Network => "network",
        TransientReason::Timeout => "timeout",
        TransientReason::RateLimited => "rate_limited",
        TransientReason::ServerError => "server_error",
        TransientReason::OtherHttp => "other_http",
        TransientReason::Parse => "parse",
        TransientReason::MissingField(_) => "missing_field",
        TransientReason::InvalidIdToken => "invalid_id_token",
    }
}

fn record_token_outcome(trace: &mut LoginTrace, endpoints: &Endpoints, outcome: &TokenHttpOutcome) {
    let endpoint = safe_host_path(&endpoints.token_url);
    trace.record_event(
        "token_request",
        &endpoint,
        Some(outcome.status),
        Some(if outcome.ok { "ok" } else { "http_error" }),
    );
    if let Some(code) = outcome.oauth_error.as_deref() {
        trace.record_oauth_error_code(code);
    }
}

fn record_token_transient(trace: &mut LoginTrace, endpoints: &Endpoints, error: &TokenError) {
    let endpoint = safe_host_path(&endpoints.token_url);
    let note = match error {
        TokenError::Transient { reason, .. } => transient_reason_note(reason),
        TokenError::Rejected { .. } => "http_error",
    };
    trace.record_event("token_request", &endpoint, error.status(), Some(note));
}

async fn post_token_outcome(
    http: &reqwest::Client,
    token_url: &str,
    fields: &[(&str, &str)],
) -> Result<TokenHttpOutcome, TokenError> {
    post_token_form(http, token_url, fields).await
}

fn token_trace_from_json(
    endpoints: &Endpoints,
    outcome: &TokenHttpOutcome,
    json: Option<&Value>,
    previous_refresh: Option<&str>,
) -> TokenResponseTrace {
    token_response_trace(
        safe_host_path(&endpoints.token_url),
        Some(outcome.status),
        json,
        previous_refresh,
        outcome.oauth_error.clone(),
    )
}

async fn exchange_code_for_client(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    code: &str,
    verifier: &str,
    tenant_uuid: Option<&str>,
    client_id: &str,
    redirect_uri: &str,
    retry_with_session_no_session: bool,
    trace: &mut LoginTrace,
) -> Result<TokenSet, AuthError> {
    let tenant = tenant_uuid.map(str::trim).filter(|t| !t.is_empty());
    let base_fields = [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("code_verifier", verifier),
        ("client_id", client_id),
        ("scope", SCOPE),
        ("claims", CLAIMS),
    ];

    let first = match post_token_outcome(http, &endpoints.token_url, &base_fields).await {
        Ok(outcome) => {
            record_token_outcome(trace, endpoints, &outcome);
            outcome
        }
        Err(error) => {
            record_token_transient(trace, endpoints, &error);
            return Err(AuthError::Token(error));
        }
    };
    if first.ok {
        let json = first.json.as_ref().ok_or(TokenError::Transient {
            status: Some(first.status),
            reason: TransientReason::Parse,
        })?;
        trace.token = Some(token_trace_from_json(endpoints, &first, Some(json), None));
        let tokens = parse_token_response_json(json, client_id, None, endpoints)?;
        tokens.require_student()?;
        return Ok(tokens);
    }

    trace.token = Some(token_trace_from_json(
        endpoints,
        &first,
        first.json.as_ref(),
        None,
    ));
    log::debug!(
        "somtoday code exchange HTTP {} error={}",
        first.status,
        first.oauth_error.as_deref().unwrap_or("")
    );
    if !retry_with_session_no_session {
        return Err(AuthError::Token(classify_token_http_status(
            first.status,
            first.oauth_error.clone(),
        )));
    }

    let mut retry_fields: Vec<(&str, &str)> = base_fields.to_vec();
    retry_fields.push(("session", SESSION_NO));
    if let Some(tenant) = tenant {
        retry_fields.push(("tenant_uuid", tenant));
    }
    let retry = match post_token_outcome(http, &endpoints.token_url, &retry_fields).await {
        Ok(outcome) => {
            record_token_outcome(trace, endpoints, &outcome);
            outcome
        }
        Err(error) => {
            record_token_transient(trace, endpoints, &error);
            return Err(AuthError::Token(error));
        }
    };
    if retry.ok {
        let json = retry.json.as_ref().ok_or(TokenError::Transient {
            status: Some(retry.status),
            reason: TransientReason::Parse,
        })?;
        trace.token = Some(token_trace_from_json(endpoints, &retry, Some(json), None));
        let tokens = parse_token_response_json(json, client_id, None, endpoints)?;
        tokens.require_student()?;
        return Ok(tokens);
    }

    trace.token = Some(token_trace_from_json(
        endpoints,
        &retry,
        retry.json.as_ref(),
        None,
    ));
    log::debug!(
        "somtoday code exchange retry HTTP {} error={}",
        retry.status,
        retry.oauth_error.as_deref().unwrap_or("")
    );
    Err(AuthError::Token(classify_token_http_status(
        retry.status,
        retry.oauth_error.clone(),
    )))
}

pub(crate) async fn exchange_code_into(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    code: &str,
    verifier: &str,
    tenant_uuid: Option<&str>,
    trace: &mut LoginTrace,
) -> Result<TokenSet, AuthError> {
    exchange_code_for_client(
        http,
        endpoints,
        code,
        verifier,
        tenant_uuid,
        NATIVE_CLIENT_ID,
        REDIRECT_URI,
        true,
        trace,
    )
    .await
}

/// Exchange a browser SSO authorization code from the public web learner
/// client (PKCE S256, HTTPS redirect URI). Exactly one token POST; an
/// authorization code is single-use, so there is no automatic retry.
pub async fn exchange_web_sso_code(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    code: &str,
    verifier: &str,
) -> Result<TokenSet, AuthError> {
    let mut trace = LoginTrace::default();
    exchange_code_for_client(
        http,
        endpoints,
        code,
        verifier,
        None,
        WEB_CLIENT_ID,
        WEB_REDIRECT_URI,
        false,
        &mut trace,
    )
    .await
}

/// Exchange an authorization code for tokens, recording a safe [`LoginTrace`].
pub async fn exchange_code_traced(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    code: &str,
    verifier: &str,
    tenant_uuid: Option<&str>,
) -> (Result<TokenSet, AuthError>, LoginTrace) {
    let mut trace = LoginTrace::default();
    let result = exchange_code_into(http, endpoints, code, verifier, tenant_uuid, &mut trace).await;
    match &result {
        Ok(_) => trace.finish_success(),
        Err(AuthError::OAuthError(code)) => {
            trace.record_oauth_error_code(code);
            trace.finish_error(auth_error_class(&AuthError::OAuthError(code.clone())));
        }
        Err(error) => trace.finish_error(auth_error_class(error)),
    }
    (result, trace)
}

/// Exchange an authorization code for tokens.
///
/// First POST omits `session=no_session`; on any non-success HTTP response it
/// retries exactly once with `session=no_session` (and `tenant_uuid` when
/// provided). Network failures are not retried. Requires a student
/// affiliation (absent on exchange => [`AuthError::NotStudent`]).
pub async fn exchange_code(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    code: &str,
    verifier: &str,
    tenant_uuid: Option<&str>,
) -> Result<TokenSet, AuthError> {
    exchange_code_traced(http, endpoints, code, verifier, tenant_uuid)
        .await
        .0
}

async fn refresh_access_token_into(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    refresh_token: &str,
    client_id: &str,
    trace: &mut LoginTrace,
) -> Result<TokenSet, TokenError> {
    let client_id = if client_id.trim().is_empty() {
        NATIVE_CLIENT_ID
    } else {
        client_id.trim()
    };
    let fields = [
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", client_id),
        ("scope", SCOPE),
        ("claims", CLAIMS),
    ];
    let outcome = match post_token_outcome(http, &endpoints.token_url, &fields).await {
        Ok(outcome) => {
            record_token_outcome(trace, endpoints, &outcome);
            outcome
        }
        Err(error) => {
            record_token_transient(trace, endpoints, &error);
            return Err(error);
        }
    };
    if outcome.ok {
        trace.refresh = Some(token_trace_from_json(
            endpoints,
            &outcome,
            outcome.json.as_ref(),
            Some(refresh_token),
        ));
        let json = outcome.json.as_ref().ok_or(TokenError::Transient {
            status: Some(outcome.status),
            reason: TransientReason::Parse,
        })?;
        return parse_token_response_json(json, client_id, Some(refresh_token), endpoints);
    }
    trace.refresh = Some(token_trace_from_json(
        endpoints,
        &outcome,
        outcome.json.as_ref(),
        Some(refresh_token),
    ));
    log::debug!(
        "somtoday refresh HTTP {} error={}",
        outcome.status,
        outcome.oauth_error.as_deref().unwrap_or("")
    );
    Err(classify_token_http_status(
        outcome.status,
        outcome.oauth_error.clone(),
    ))
}

/// Refresh an access token, recording a safe [`LoginTrace`]. Exactly one POST
/// attempt (single-use refresh tokens are never resent automatically).
pub async fn refresh_access_token_traced(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    refresh_token: &str,
    client_id: &str,
) -> (Result<TokenSet, TokenError>, LoginTrace) {
    let mut trace = LoginTrace::default();
    let result =
        refresh_access_token_into(http, endpoints, refresh_token, client_id, &mut trace).await;
    match &result {
        Ok(_) => trace.finish_success(),
        Err(error) => trace.finish_error(token_error_class(error)),
    }
    (result, trace)
}

/// Refresh an access token. Exactly one POST attempt; refresh tokens are
/// single-use and are never resent automatically. 4xx (except 408/429) is
/// [`TokenError::Rejected`]; 408/429/5xx/network/parse are transient. A refresh
/// response without `id_token` is accepted.
pub async fn refresh_access_token(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    refresh_token: &str,
    client_id: &str,
) -> Result<TokenSet, TokenError> {
    refresh_access_token_traced(http, endpoints, refresh_token, client_id)
        .await
        .0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::constants::{DEFAULT_API_BASE, REDIRECT_URI};

    fn b64(value: &[u8]) -> String {
        URL_SAFE_NO_PAD.encode(value)
    }

    fn jwt(claims: Value) -> String {
        let header = b64(br#"{"alg":"none","typ":"JWT"}"#);
        let payload = b64(claims.to_string().as_bytes());
        format!("{header}.{payload}.fixture")
    }

    #[test]
    fn web_sso_authorize_url_uses_public_client_pkce_and_fragment_mode() {
        let url = build_web_sso_authorize_url(
            "https://inloggen.somtoday.nl/oauth2/authorize",
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            "state-marker",
            Some("tenant-marker"),
        );
        let parsed = url::Url::parse(&url).unwrap();
        let pairs: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(pairs.get("response_type").map(String::as_str), Some("code"));
        assert_eq!(
            pairs.get("client_id").map(String::as_str),
            Some(WEB_CLIENT_ID)
        );
        assert_eq!(
            pairs.get("redirect_uri").map(String::as_str),
            Some(WEB_REDIRECT_URI)
        );
        assert_eq!(pairs.get("scope").map(String::as_str), Some("openid"));
        assert_eq!(
            pairs.get("code_challenge").map(String::as_str),
            Some("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        );
        assert_eq!(
            pairs.get("code_challenge_method").map(String::as_str),
            Some("S256")
        );
        assert_eq!(pairs.get("state").map(String::as_str), Some("state-marker"));
        assert_eq!(
            pairs.get("response_mode").map(String::as_str),
            Some("fragment")
        );
        assert_eq!(
            pairs.get("tenant_uuid").map(String::as_str),
            Some("tenant-marker")
        );
        assert_eq!(pairs.get("claims").map(String::as_str), Some(CLAIMS));
        assert!(!pairs.contains_key("session"));
    }

    #[test]
    fn pkce_verifier_and_challenge() {
        let verifier = generate_verifier();
        assert_eq!(verifier.len(), 64);
        assert!(verifier
            .chars()
            .all(|c| VERIFIER_UNRESERVED.contains(&(c as u8))));
        assert_eq!(generate_verifier_with_length(1).len(), 43);
        assert_eq!(generate_verifier_with_length(500).len(), 128);
        // RFC 7636 test vector.
        assert_eq!(
            challenge_from_verifier("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let state = generate_state();
        assert!(!state.is_empty());
        assert_ne!(generate_state(), state);
        let flow = AuthFlow::new();
        let debug = format!("{flow:?}");
        assert!(!debug.contains(&flow.code_verifier));
        assert!(!debug.contains(&flow.state));
    }

    #[test]
    fn authorize_url_has_native_params_no_prompt() {
        let flow = AuthFlow::from_parts("verifier-value", "state-value");
        let url = url::Url::parse(&flow.authorize_url(Some("tenant-1"))).unwrap();
        assert_eq!(
            url.origin().ascii_serialization() + url.path(),
            "https://inloggen.somtoday.nl/oauth2/authorize"
        );
        let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(
            params.get("response_type").map(String::as_str),
            Some("code")
        );
        assert_eq!(
            params.get("client_id").map(String::as_str),
            Some(NATIVE_CLIENT_ID)
        );
        assert_eq!(
            params.get("redirect_uri").map(String::as_str),
            Some(REDIRECT_URI)
        );
        assert_eq!(params.get("scope").map(String::as_str), Some("openid"));
        assert_eq!(
            params.get("code_challenge").map(String::as_str),
            Some(flow.code_challenge().as_str())
        );
        assert_eq!(
            params.get("code_challenge_method").map(String::as_str),
            Some("S256")
        );
        assert_eq!(params.get("state").map(String::as_str), Some("state-value"));
        assert_eq!(
            params.get("tenant_uuid").map(String::as_str),
            Some("tenant-1")
        );
        assert_eq!(
            params.get("session").map(String::as_str),
            Some("no_session")
        );
        assert_eq!(params.get("claims").map(String::as_str), Some(CLAIMS));
        assert!(!params.contains_key("prompt"));

        let bare = url::Url::parse(&flow.authorize_url(None)).unwrap();
        let bare_params: std::collections::HashMap<_, _> =
            bare.query_pairs().into_owned().collect();
        assert!(!bare_params.contains_key("tenant_uuid"));
    }

    #[test]
    fn state_verification_allows_missing_only() {
        let flow = AuthFlow::from_parts("v", "state-1");
        assert!(flow.verify_state(None).is_ok());
        assert!(flow.verify_state(Some("")).is_ok());
        assert!(flow.verify_state(Some("state-1")).is_ok());
        assert_eq!(
            flow.verify_state(Some("other")),
            Err(AuthError::StateMismatch)
        );
    }

    #[test]
    fn jwt_shape_check() {
        assert!(is_jwt_string("eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.sig"));
        assert!(is_jwt_string("eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0."));
        assert!(!is_jwt_string("not-a-jwt"));
        assert!(!is_jwt_string("eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0"));
        assert!(!is_jwt_string("abc.def.ghi"));
        assert!(!is_jwt_string("a.b.c.d"));
    }

    #[test]
    fn token_parse_claims_student_and_metadata() {
        let endpoints = Endpoints::production();
        let id = jwt(serde_json::json!({
            "given_name": "Fixture",
            "orgname": "Fixture College",
            "affiliation": "student",
            "leerlingen": "{\"ll\":[{\"id\":123456}]}"
        }));
        let token = parse_token_response_json(
            &serde_json::json!({
                "access_token": "access-marker",
                "refresh_token": "refresh-marker",
                "expires_in": 3600,
                "id_token": id,
                "somtoday_api_url": "https://api.somtoday.nl/",
                "somtoday_tenant": "tenant-1"
            }),
            NATIVE_CLIENT_ID,
            None,
            &endpoints,
        )
        .unwrap();
        assert_eq!(token.access_token, "access-marker");
        assert_eq!(token.refresh_token, "refresh-marker");
        assert_eq!(token.api_base_url, DEFAULT_API_BASE);
        assert_eq!(token.client_id, NATIVE_CLIENT_ID);
        assert_eq!(token.tenant_uuid.as_deref(), Some("tenant-1"));
        assert_eq!(token.school_name.as_deref(), Some("Fixture College"));
        assert_eq!(token.given_name.as_deref(), Some("Fixture"));
        assert_eq!(token.affiliation, vec!["student"]);
        assert_eq!(token.student_id.as_deref(), Some("123456"));
        assert!(token.is_student());
        assert!(token.require_student().is_ok());
        let debug = format!("{token:?}");
        assert!(!debug.contains("access-marker"));
        assert!(!debug.contains("refresh-marker"));
        assert!(token.claim_names().contains(&"orgname".to_string()));
    }

    #[test]
    fn token_parse_keeps_previous_refresh_and_accepts_missing_id_token() {
        let endpoints = Endpoints::production();
        let token = parse_token_response_json(
            &serde_json::json!({
                "access_token": "a2",
                "expires_in": 120
            }),
            NATIVE_CLIENT_ID,
            Some("old-refresh"),
            &endpoints,
        )
        .unwrap();
        assert_eq!(token.refresh_token, "old-refresh");
        assert!(token.id_token.is_none());
        assert!(token.affiliation.is_empty());
        assert!(!token.is_student());
        assert_eq!(token.require_student(), Err(AuthError::NotStudent));
    }

    #[test]
    fn token_parse_rejects_missing_fields_and_bad_id_token() {
        let endpoints = Endpoints::production();
        let err = parse_token_response_json(
            &serde_json::json!({"access_token": "a", "expires_in": 1}),
            NATIVE_CLIENT_ID,
            None,
            &endpoints,
        )
        .unwrap_err();
        assert!(err.is_transient());

        let err = parse_token_response_json(
            &serde_json::json!({
                "access_token": "a",
                "refresh_token": "r",
                "expires_in": "3600",
                "id_token": "not-a-jwt"
            }),
            NATIVE_CLIENT_ID,
            None,
            &endpoints,
        )
        .unwrap_err();
        assert!(err.is_transient());
        assert!(!format!("{err}").contains("not-a-jwt"));
    }

    #[test]
    fn affiliations_and_student_id_are_tolerant() {
        let cases = [
            (serde_json::json!("student"), vec!["student"]),
            (
                serde_json::json!(["student", "parent/guardian"]),
                vec!["student", "parent/guardian"],
            ),
            (
                serde_json::json!({"values": ["parent/guardian", "student"]}),
                vec!["parent/guardian", "student"],
            ),
            (serde_json::json!({"value": "student"}), vec!["student"]),
        ];
        for (value, expected) in cases {
            let payload = serde_json::json!({"affiliation": value});
            let aff = extract_affiliations(payload.as_object().unwrap());
            assert_eq!(aff, expected);
            assert!(is_student_affiliation(&aff));
        }
        let parent = serde_json::json!({"affiliation": ["parent/guardian"]});
        assert!(!is_student_affiliation(&extract_affiliations(
            parent.as_object().unwrap()
        )));

        let as_string = serde_json::json!({
            "leerlingen": "{\"ll\":[{\"id\":987,\"gn\":\"Fixture\"}]}"
        });
        assert_eq!(
            extract_student_id(as_string.as_object().unwrap()).as_deref(),
            Some("987")
        );
        let as_object = serde_json::json!({
            "leerlingen": {"ll": [{"id": "654"}]}
        });
        assert_eq!(
            extract_student_id(as_object.as_object().unwrap()).as_deref(),
            Some("654")
        );
        let as_array = serde_json::json!({"leerlingen": [{"id": 321}]});
        assert_eq!(
            extract_student_id(as_array.as_object().unwrap()).as_deref(),
            Some("321")
        );
    }

    #[test]
    fn token_status_classification() {
        assert!(classify_token_http_status(400, Some("invalid_grant".into())).is_rejected());
        assert!(classify_token_http_status(401, None).is_rejected());
        assert!(classify_token_http_status(403, None).is_rejected());
        for transient in [408, 429, 500, 502, 503] {
            let err = classify_token_http_status(transient, None);
            assert!(err.is_transient(), "status {transient}");
            assert!(!err.is_rejected());
        }
        let display = classify_token_http_status(400, Some("invalid_grant".into())).to_string();
        assert!(display.contains("400"));
        assert!(display.contains("invalid_grant"));
    }

    #[test]
    fn callback_url_parsing() {
        let parsed = parse_callback_url(
            "somtoday://nl.topicus.somtoday.leerling/oauth/callback?code=code-marker&state=state-1",
        )
        .unwrap();
        assert_eq!(parsed.code, "code-marker");
        assert_eq!(parsed.state.as_deref(), Some("state-1"));
        assert!(!format!("{parsed:?}").contains("code-marker"));

        assert_eq!(
            parse_callback_url(
                "somtoday://nl.topicus.somtoday.leerling/oauth/callback?error=access_denied"
            ),
            Err(AuthError::OAuthError("access_denied".into()))
        );
        assert_eq!(
            parse_callback_url("somtoday://nl.topicus.somtoday.leerling/oauth/callback?state=x"),
            Err(AuthError::MissingCode)
        );
        assert_eq!(
            parse_callback_url("https://example.test/callback?code=x"),
            Err(AuthError::InvalidCallbackUrl)
        );
    }

    #[test]
    fn paste_callback_is_forgiving_and_checks_state() {
        let paste = "HTTP/1.1 302 Found\r\nlocation: somtoday://nl.topicus.somtoday.leerling/oauth/callback?code=abc123&state=s1\r\n";
        let parsed = parse_paste_callback(paste, Some("s1")).unwrap();
        assert_eq!(parsed.code, "abc123");
        assert_eq!(parsed.state.as_deref(), Some("s1"));
        assert_eq!(
            parse_paste_callback(paste, Some("other")),
            Err(AuthError::StateMismatch)
        );
        // Missing state is allowed.
        let no_state = parse_paste_callback(
            "somtoday://nl.topicus.somtoday.leerling/oauth/callback?code=xyz",
            Some("s1"),
        )
        .unwrap();
        assert_eq!(no_state.code, "xyz");
        // Bare code.
        assert_eq!(
            parse_paste_callback("barecode123", Some("s")).unwrap().code,
            "barecode123"
        );
        // Login page URL, not the callback.
        assert_eq!(
            parse_paste_callback(
                "https://inloggen.somtoday.nl/oauth2/authorize?auth=eyJ...",
                None
            ),
            Err(AuthError::LoginPage)
        );
        // Redirect error code.
        assert_eq!(
            parse_paste_callback(
                "somtoday://nl.topicus.somtoday.leerling/oauth/callback?error=access_denied",
                None
            ),
            Err(AuthError::OAuthError("access_denied".into()))
        );
        // Does not mistake code_challenge for code.
        assert_eq!(
            parse_paste_callback("code_challenge=abc&state=x", None),
            Err(AuthError::LoginPage)
        );
    }
}
