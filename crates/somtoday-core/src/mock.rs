//! Local in-process Somtoday mock (cargo feature `mock`, off by default).
//!
//! Runs an axum server on `127.0.0.1:0` with a synthetic authorize page,
//! one-step/two-step/SSO login flows, a token endpoint with single-use refresh
//! rotation, and a small read-only API backed by synthetic fixtures.
//! Fixtures are invented; no real student data is present.

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::extract::{Form, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Map, Value};

use crate::auth::challenge_from_verifier;
use crate::constants::{
    Endpoints, CLAIMS, NATIVE_CLIENT_ID, REDIRECT_URI, SCOPE, SESSION_NO, WEB_CLIENT_ID,
    WEB_REDIRECT_URI,
};
use crate::password::{PASSWORD_FIELD, USERNAME_FIELD};

const SESSION_COOKIE: &str = "MOCKSESSION";

/// Login flow shape presented by the mock authorize endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginMode {
    /// Username + password on one form.
    OneStep,
    /// Username form, then password form.
    TwoStep,
    /// Authorize immediately redirects to a non-Somtoday SSO host.
    SsoOnly,
    /// Login page has only an `ssoLink` and no credential fields.
    SsoPage,
}

/// Synthetic mock configuration.
#[derive(Debug, Clone)]
pub struct MockConfig {
    pub login_mode: LoginMode,
    pub valid_username: String,
    pub valid_password: String,
    /// First code exchange without `session=no_session` fails once.
    pub require_no_session_retry: bool,
    pub school_name: String,
    pub tenant_uuid: String,
    /// Value of the `affiliation` claim in the synthetic id_token. `None`
    /// omits it. Default: `"student"`.
    pub affiliation_claim: Option<Value>,
    /// Numeric id inside `leerlingen.ll[].id`. `None` omits the claim.
    pub leerlingen_id: Option<Value>,
    /// Whether refresh responses include an id_token.
    pub refresh_includes_id_token: bool,
    /// Number of synthetic items in the paged `/rest/v1/items` fixture.
    pub item_count: usize,
    pub sso_redirect_url: String,
}

impl Default for MockConfig {
    fn default() -> Self {
        Self {
            login_mode: LoginMode::OneStep,
            valid_username: "fixture.leerling".to_string(),
            valid_password: "fixture-password-marker".to_string(),
            require_no_session_retry: false,
            school_name: "Fixture College".to_string(),
            tenant_uuid: "00000000-0000-4000-8000-000000000001".to_string(),
            affiliation_claim: Some(json!("student")),
            leerlingen_id: Some(json!(987654321)),
            refresh_includes_id_token: true,
            item_count: 250,
            sso_redirect_url: "https://sso.example.test/login".to_string(),
        }
    }
}

/// One-shot or persistent API failure override.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MockApiFailure {
    Unauthorized,
    ForbiddenWithBody,
    ForbiddenEmpty,
    TooManyRequests { retry_after: Option<String> },
    ServerError,
}

/// Configurable synthetic API fixture response (tests/probe only).
#[derive(Debug, Clone, PartialEq)]
pub struct MockFixture {
    pub status: u16,
    /// JSON body, raw string body, or `Null` for an empty body.
    pub body: Value,
    pub headers: Vec<(String, String)>,
}

impl MockFixture {
    pub fn json(status: u16, body: Value) -> Self {
        Self {
            status,
            body,
            headers: Vec::new(),
        }
    }

    pub fn text(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            body: Value::String(body.into()),
            headers: Vec::new(),
        }
    }

    pub fn empty(status: u16) -> Self {
        Self {
            status,
            body: Value::Null,
            headers: Vec::new(),
        }
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }
}

/// One logged mock API request (for probe order/count/interval assertions).
/// Never stores the Authorization header/token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MockApiRequest {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub range: Option<String>,
    pub accept: Option<String>,
}

/// Per-token failure mode for the mock API.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenFailure {
    Unauthorized,
    BareForbidden,
}

/// Counters/recorded headers for assertions. No secrets are stored here.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MockCounters {
    pub authorize_gets: u32,
    pub token_requests: u32,
    pub token_successes: u32,
    pub refresh_requests: u32,
    pub login_posts: u32,
    pub username_submissions: u32,
    pub password_submissions: u32,
    pub api_requests: u32,
    pub authorize_user_agent: Option<String>,
    pub token_user_agent: Option<String>,
    pub password_user_agent: Option<String>,
    pub api_user_agent: Option<String>,
    pub token_accept: Option<String>,
    pub api_accept: Option<String>,
}

#[derive(Debug, Clone)]
struct SessionState {
    authorize_challenge: String,
    authorize_state: String,
    redirect_uri: String,
    client_id: String,
    response_mode: Option<String>,
    tenant_uuid: Option<String>,
    username: Option<String>,
}

#[derive(Debug, Clone)]
struct IssuedCode {
    challenge: String,
    redirect_uri: String,
    client_id: String,
    tenant_uuid: Option<String>,
    used: bool,
}

#[derive(Debug, Clone)]
struct RefreshState {
    used: bool,
    client_id: String,
}

struct Inner {
    config: MockConfig,
    base_url: String,
    counters: MockCounters,
    next_id: u64,
    sessions: HashMap<String, SessionState>,
    codes: HashMap<String, IssuedCode>,
    access_tokens: HashSet<String>,
    token_failures: HashMap<String, TokenFailure>,
    refresh_tokens: HashMap<String, RefreshState>,
    api_failure: Option<MockApiFailure>,
    api_failure_queue: VecDeque<MockApiFailure>,
    fixtures: HashMap<String, MockFixture>,
    fallback_fixture: Option<MockFixture>,
    request_log: Vec<MockApiRequest>,
}

/// Cloneable mock state handle. Control methods are synchronous and thread-safe.
#[derive(Clone)]
pub struct MockState {
    inner: Arc<Mutex<Inner>>,
}

impl MockState {
    fn new(config: MockConfig, base_url: String) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                config,
                base_url,
                counters: MockCounters::default(),
                next_id: 0,
                sessions: HashMap::new(),
                codes: HashMap::new(),
                access_tokens: HashSet::new(),
                token_failures: HashMap::new(),
                refresh_tokens: HashMap::new(),
                api_failure: None,
                api_failure_queue: VecDeque::new(),
                fixtures: HashMap::new(),
                fallback_fixture: None,
                request_log: Vec::new(),
            })),
        }
    }

    pub fn config(&self) -> MockConfig {
        self.inner.lock().expect("mock lock").config.clone()
    }

    pub fn counters(&self) -> MockCounters {
        self.inner.lock().expect("mock lock").counters.clone()
    }

    pub fn reset_counters(&self) {
        let mut inner = self.inner.lock().expect("mock lock");
        inner.counters = MockCounters::default();
        inner.request_log.clear();
    }

    /// Register a fixture by exact path (`/rest/v1/...`) or path+query.
    pub fn set_fixture(&self, path: impl Into<String>, fixture: MockFixture) {
        self.inner
            .lock()
            .expect("mock lock")
            .fixtures
            .insert(path.into(), fixture);
    }

    /// Alias for [`MockState::set_fixture`].
    pub fn set_path_fixture(&self, path: impl Into<String>, fixture: MockFixture) {
        self.set_fixture(path, fixture);
    }

    pub fn clear_fixtures(&self) {
        self.inner.lock().expect("mock lock").fixtures.clear();
    }

    /// Fixture returned for any unmatched API path when set.
    pub fn set_fallback_fixture(&self, fixture: Option<MockFixture>) {
        self.inner.lock().expect("mock lock").fallback_fixture = fixture;
    }

    pub fn requests(&self) -> Vec<MockApiRequest> {
        self.inner.lock().expect("mock lock").request_log.clone()
    }

    pub fn clear_requests(&self) {
        self.inner.lock().expect("mock lock").request_log.clear();
    }

    pub fn set_login_mode(&self, mode: LoginMode) {
        self.inner.lock().expect("mock lock").config.login_mode = mode;
    }

    pub fn set_require_no_session_retry(&self, value: bool) {
        self.inner
            .lock()
            .expect("mock lock")
            .config
            .require_no_session_retry = value;
    }

    pub fn set_affiliation_claim(&self, value: Option<Value>) {
        self.inner
            .lock()
            .expect("mock lock")
            .config
            .affiliation_claim = value;
    }

    pub fn set_refresh_includes_id_token(&self, value: bool) {
        self.inner
            .lock()
            .expect("mock lock")
            .config
            .refresh_includes_id_token = value;
    }

    /// Persistent API failure override (`None` clears it).
    pub fn set_api_failure(&self, failure: Option<MockApiFailure>) {
        self.inner.lock().expect("mock lock").api_failure = failure;
    }

    /// Queue a single failing API response before normal token/fixture checks.
    pub fn queue_api_failure(&self, failure: MockApiFailure) {
        self.inner
            .lock()
            .expect("mock lock")
            .api_failure_queue
            .push_back(failure);
    }

    /// Make a specific issued access token get 401 (default) or a bare 403.
    pub fn set_token_failure(&self, token: impl AsRef<str>, failure: TokenFailure) {
        self.inner
            .lock()
            .expect("mock lock")
            .token_failures
            .insert(token.as_ref().to_string(), failure);
    }

    /// Invalidate an issued access token (subsequent API calls get 401).
    pub fn invalidate_access_token(&self, token: &str) {
        self.inner
            .lock()
            .expect("mock lock")
            .access_tokens
            .remove(token);
    }

    /// Mint a valid access token directly for API-client tests.
    pub fn mint_access_token(&self) -> String {
        let mut inner = self.inner.lock().expect("mock lock");
        inner.next_id += 1;
        let token = format!("mock-access-{}", inner.next_id);
        inner.access_tokens.insert(token.clone());
        token
    }

    fn issue_tokens(
        inner: &mut Inner,
        include_id_token: bool,
        include_refresh: bool,
        client_id: &str,
    ) -> (String, Option<String>, Option<String>) {
        inner.next_id += 1;
        let id = inner.next_id;
        let access_token = format!("mock-access-{id}");
        inner.access_tokens.insert(access_token.clone());
        let refresh_token = if include_refresh {
            let token = format!("mock-refresh-{id}");
            inner.refresh_tokens.insert(
                token.clone(),
                RefreshState {
                    used: false,
                    client_id: client_id.to_string(),
                },
            );
            Some(token)
        } else {
            None
        };
        let id_token = if include_id_token {
            Some(build_id_token(&inner.config))
        } else {
            None
        };
        (access_token, refresh_token, id_token)
    }

    fn token_json(
        inner: &mut Inner,
        include_id_token: bool,
        include_refresh: bool,
        client_id: &str,
    ) -> Value {
        let (access_token, refresh_token, id_token) =
            Self::issue_tokens(inner, include_id_token, include_refresh, client_id);
        inner.counters.token_successes += 1;
        let mut body = Map::new();
        body.insert("access_token".into(), json!(access_token));
        if let Some(refresh) = refresh_token {
            body.insert("refresh_token".into(), json!(refresh));
        }
        if let Some(id) = id_token {
            body.insert("id_token".into(), json!(id));
        }
        body.insert("token_type".into(), json!("Bearer"));
        body.insert("expires_in".into(), json!(3600));
        body.insert("scope".into(), json!("openid"));
        body.insert("somtoday_api_url".into(), json!(inner.base_url));
        body.insert("somtoday_tenant".into(), json!(inner.config.tenant_uuid));
        Value::Object(body)
    }
}

fn b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn build_id_token(config: &MockConfig) -> String {
    let header = b64url(br#"{"alg":"none","typ":"JWT"}"#);
    let mut payload = Map::new();
    payload.insert("sub".into(), json!("fixture-user"));
    payload.insert("given_name".into(), json!("Fixture"));
    payload.insert("orgname".into(), json!(config.school_name));
    if let Some(affiliation) = &config.affiliation_claim {
        payload.insert("affiliation".into(), affiliation.clone());
    }
    if let Some(id) = &config.leerlingen_id {
        payload.insert(
            "leerlingen".into(),
            json!({ "ll": [{ "id": id, "gn": "Fixture", "nn": "Leerling" }] }),
        );
    }
    let payload_b64 = b64url(
        serde_json::to_string(&Value::Object(payload))
            .unwrap()
            .as_bytes(),
    );
    let signature = b64url(b"fixture");
    format!("{header}.{payload_b64}.{signature}")
}

fn header_str(headers: &HeaderMap, name: header::HeaderName) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(ToString::to_string)
}

fn build_response(
    status: StatusCode,
    content_type: &'static str,
    body: impl Into<String>,
    extra: &[(String, String)],
) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    for (name, value) in extra {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            headers.insert(name, value);
        }
    }
    (status, headers, body.into()).into_response()
}

fn html(status: StatusCode, body: impl Into<String>, extra: &[(String, String)]) -> Response {
    build_response(status, "text/html; charset=utf-8", body, extra)
}

fn json_response(status: StatusCode, body: &Value, extra: &[(String, String)]) -> Response {
    build_response(
        status,
        "application/json",
        serde_json::to_string(body).unwrap_or_else(|_| "{}".to_string()),
        extra,
    )
}

fn empty(status: StatusCode) -> Response {
    (status, "").into_response()
}

fn redirect(location: &str, extra: &[(String, String)]) -> Response {
    let mut headers = extra.to_vec();
    headers.push(("Location".to_string(), location.to_string()));
    build_response(StatusCode::FOUND, "text/plain; charset=utf-8", "", &headers)
}

fn session_cookie(sid: &str) -> Vec<(String, String)> {
    vec![(
        "Set-Cookie".to_string(),
        format!("{SESSION_COOKIE}={sid}; Path=/; HttpOnly"),
    )]
}

fn cookie_session(headers: &HeaderMap) -> Option<String> {
    let cookie = header_str(headers, header::COOKIE)?;
    for part in cookie.split(';') {
        let trimmed = part.trim();
        if let Some(value) = trimmed.strip_prefix(&format!("{SESSION_COOKIE}=")) {
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn bad_request(text: &str) -> Response {
    build_response(
        StatusCode::BAD_REQUEST,
        "text/plain; charset=utf-8",
        text,
        &[],
    )
}

const MOCK_PAGE_STYLE: &str = "<style>\
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f3f4f6;font-family:system-ui,sans-serif;color:#111827}\
main{width:min(360px,90vw);background:#fff;border:1px solid #e5e7eb;border-radius:16px;padding:28px;box-shadow:0 10px 30px rgba(0,0,0,.08)}\
h1{font-size:20px;margin:0 0 4px}p.sub{font-size:12px;color:#6b7280;margin:0 0 20px}\
label{display:block;font-size:12px;color:#374151;margin:12px 0 4px}\
input{box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font-size:14px}\
button{margin-top:18px;width:100%;padding:10px 12px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-size:14px;font-weight:600;cursor:pointer}\
#feedbackPanelERROR{margin:12px 0;padding:10px;border-radius:8px;background:#fee2e2;color:#991b1b;font-size:13px}\
a.ssoLink{display:block;margin-top:14px;text-align:center;color:#2563eb;font-size:13px}\
</style>";

fn login_page_html(mode: LoginMode, action: &str, error: Option<&str>) -> String {
    let error_html = error
        .map(|message| {
            format!(
                "<div id=\"feedbackPanelERROR\"><span>{}</span></div>",
                message
            )
        })
        .unwrap_or_default();
    let head = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Somtoday (mock)</title>{MOCK_PAGE_STYLE}</head><body><main><h1>Somtoday</h1><p class=\"sub\">Lokale mock-login voor Friday-repetitie</p>"
    );
    match mode {
        LoginMode::OneStep => format!(
            "{head}{error_html}<form id=\"signInForm\" method=\"post\" action=\"{action}\">\
             <label>Gebruikersnaam</label><input name=\"{USERNAME_FIELD}\" autocomplete=\"username\">\
             <label>Wachtwoord</label><input type=\"password\" name=\"{PASSWORD_FIELD}\" autocomplete=\"current-password\">\
             <button type=\"submit\">Inloggen</button></form>\
             <p class=\"sub\" style=\"margin-top:14px\">Mock: fixture.leerling / fixture-password-marker</p></main></body></html>"
        ),
        LoginMode::TwoStep => format!(
            "{head}{error_html}<form id=\"signInForm\" method=\"post\" action=\"/login/username\">\
             <label>Gebruikersnaam</label><input name=\"{USERNAME_FIELD}\" autocomplete=\"username\">\
             <button type=\"submit\">Volgende</button></form>\
             <p class=\"sub\" style=\"margin-top:14px\">Mock: fixture.leerling / fixture-password-marker</p></main></body></html>"
        ),
        LoginMode::SsoPage => format!(
            "{head}<a class=\"ssoLink\" href=\"{}\"><span>Fixture SSO</span></a></main></body></html>",
            "/ssoLink/fixture"
        ),
        LoginMode::SsoOnly => String::new(),
    }
}

fn password_page_html(error: Option<&str>) -> String {
    let error_html = error
        .map(|message| {
            format!(
                "<div id=\"feedbackPanelERROR\"><span>{}</span></div>",
                message
            )
        })
        .unwrap_or_default();
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Somtoday (mock)</title>{MOCK_PAGE_STYLE}</head><body><main><h1>Somtoday</h1><p class=\"sub\">Lokale mock-login voor Friday-repetitie</p>{error_html}<form id=\"signInForm\" method=\"post\" action=\"/login/password\">\
         <label>Wachtwoord</label><input type=\"password\" name=\"{PASSWORD_FIELD}\" autocomplete=\"current-password\"><button type=\"submit\">Inloggen</button>\
         </form><p class=\"sub\" style=\"margin-top:14px\">Mock: fixture.leerling / fixture-password-marker</p></main></body></html>"
    )
}

fn callback_location(inner: &mut Inner, session: &SessionState) -> String {
    inner.next_id += 1;
    let id = inner.next_id;
    let code = format!("mock-code-{id}");
    inner.codes.insert(
        code.clone(),
        IssuedCode {
            challenge: session.authorize_challenge.clone(),
            redirect_uri: session.redirect_uri.clone(),
            client_id: session.client_id.clone(),
            tenant_uuid: session.tenant_uuid.clone(),
            used: false,
        },
    );
    let separator = if session.response_mode.as_deref() == Some("fragment") {
        "#"
    } else {
        "?"
    };
    format!(
        "{}{}code={}&state={}",
        session.redirect_uri, separator, code, session.authorize_state
    )
}

fn claims_match(form: &HashMap<String, String>) -> bool {
    let Some(raw) = form.get("claims") else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    let Ok(expected) = serde_json::from_str::<Value>(CLAIMS) else {
        return false;
    };
    parsed == expected
}

async fn authorize_handler(
    State(state): State<MockState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let mut inner = state.inner.lock().expect("mock lock");
    inner.counters.authorize_gets += 1;
    inner.counters.authorize_user_agent = header_str(&headers, header::USER_AGENT);

    let client_id = params.get("client_id").map(String::as_str);
    let redirect_uri = params.get("redirect_uri").map(String::as_str);
    let client_ok = matches!(
        (client_id, redirect_uri),
        (Some(NATIVE_CLIENT_ID), Some(REDIRECT_URI))
            | (Some(WEB_CLIENT_ID), Some(WEB_REDIRECT_URI))
    );
    let session_ok = client_id != Some(NATIVE_CLIENT_ID)
        || params.get("session").map(String::as_str) == Some(SESSION_NO);
    let response_mode = params.get("response_mode").cloned();
    let response_mode_ok = response_mode
        .as_deref()
        .map(|mode| mode == "fragment" || mode == "query")
        .unwrap_or(true);
    let valid = params.get("response_type").map(String::as_str) == Some("code")
        && client_ok
        && session_ok
        && response_mode_ok
        && params.get("scope").map(String::as_str) == Some(SCOPE)
        && params
            .get("code_challenge")
            .map(|value| !value.is_empty())
            .unwrap_or(false)
        && params.get("code_challenge_method").map(String::as_str) == Some("S256")
        && params
            .get("state")
            .map(|value| !value.is_empty())
            .unwrap_or(false)
        && params
            .get("claims")
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .zip(serde_json::from_str::<Value>(CLAIMS).ok())
            .map(|(actual, expected)| actual == expected)
            .unwrap_or(false);
    if !valid {
        return bad_request("invalid_request");
    }

    inner.next_id += 1;
    let sid = format!("mock-session-{}", inner.next_id);
    let session = SessionState {
        authorize_challenge: params.get("code_challenge").cloned().unwrap_or_default(),
        authorize_state: params.get("state").cloned().unwrap_or_default(),
        redirect_uri: params.get("redirect_uri").cloned().unwrap_or_default(),
        client_id: client_id.unwrap_or("").to_string(),
        response_mode,
        tenant_uuid: params.get("tenant_uuid").cloned(),
        username: None,
    };
    inner.sessions.insert(sid.clone(), session);
    let cookie = session_cookie(&sid);
    let mode = inner.config.login_mode;
    match mode {
        LoginMode::SsoOnly => {
            let target = inner.config.sso_redirect_url.clone();
            redirect(&target, &cookie)
        }
        LoginMode::SsoPage => html(StatusCode::OK, login_page_html(mode, "", None), &cookie),
        LoginMode::OneStep => {
            let action = "/login/submit";
            html(StatusCode::OK, login_page_html(mode, action, None), &cookie)
        }
        LoginMode::TwoStep => {
            let action = "/login/username";
            html(StatusCode::OK, login_page_html(mode, action, None), &cookie)
        }
    }
}

async fn login_submit_handler(
    State(state): State<MockState>,
    headers: HeaderMap,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    let mut inner = state.inner.lock().expect("mock lock");
    inner.counters.login_posts += 1;
    inner.counters.password_user_agent = header_str(&headers, header::USER_AGENT);
    if form.contains_key(PASSWORD_FIELD) {
        inner.counters.password_submissions += 1;
    }
    let Some(sid) = cookie_session(&headers) else {
        return bad_request("missing_session");
    };
    let Some(session) = inner.sessions.get(&sid).cloned() else {
        return bad_request("unknown_session");
    };
    let username = form.get(USERNAME_FIELD).map(String::as_str).unwrap_or("");
    let password = form.get(PASSWORD_FIELD).map(String::as_str).unwrap_or("");
    if username == inner.config.valid_username && password == inner.config.valid_password {
        let location = callback_location(&mut inner, &session);
        inner.sessions.remove(&sid);
        redirect(&location, &session_cookie(&sid))
    } else {
        html(
            StatusCode::OK,
            login_page_html(
                LoginMode::OneStep,
                "/login/submit",
                Some("Onjuiste inloggegevens"),
            ),
            &session_cookie(&sid),
        )
    }
}

async fn login_username_handler(
    State(state): State<MockState>,
    headers: HeaderMap,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    let mut inner = state.inner.lock().expect("mock lock");
    inner.counters.login_posts += 1;
    inner.counters.username_submissions += 1;
    inner.counters.password_user_agent = header_str(&headers, header::USER_AGENT);
    let Some(sid) = cookie_session(&headers) else {
        return bad_request("missing_session");
    };
    let username = form.get(USERNAME_FIELD).cloned().unwrap_or_default();
    let valid_username = inner.config.valid_username.clone();
    let Some(session) = inner.sessions.get_mut(&sid) else {
        return bad_request("unknown_session");
    };
    if username.trim().is_empty() || username != valid_username {
        return html(
            StatusCode::OK,
            login_page_html(
                LoginMode::TwoStep,
                "/login/username",
                Some("Onbekende gebruiker"),
            ),
            &session_cookie(&sid),
        );
    }
    session.username = Some(username);
    redirect("/login/password", &session_cookie(&sid))
}

async fn password_page_handler(State(state): State<MockState>, headers: HeaderMap) -> Response {
    let inner = state.inner.lock().expect("mock lock");
    let Some(sid) = cookie_session(&headers) else {
        return bad_request("missing_session");
    };
    let Some(session) = inner.sessions.get(&sid) else {
        return bad_request("unknown_session");
    };
    if session.username.is_none() {
        return bad_request("username_first");
    }
    html(
        StatusCode::OK,
        password_page_html(None),
        &session_cookie(&sid),
    )
}

async fn login_password_handler(
    State(state): State<MockState>,
    headers: HeaderMap,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    let mut inner = state.inner.lock().expect("mock lock");
    inner.counters.login_posts += 1;
    inner.counters.password_user_agent = header_str(&headers, header::USER_AGENT);
    if form.contains_key(PASSWORD_FIELD) {
        inner.counters.password_submissions += 1;
    }
    let Some(sid) = cookie_session(&headers) else {
        return bad_request("missing_session");
    };
    let Some(session) = inner.sessions.get(&sid).cloned() else {
        return bad_request("unknown_session");
    };
    let valid_username = inner.config.valid_username.clone();
    let valid_password = inner.config.valid_password.clone();
    let password = form.get(PASSWORD_FIELD).map(String::as_str).unwrap_or("");
    if session.username.as_deref() == Some(valid_username.as_str()) && password == valid_password {
        let location = callback_location(&mut inner, &session);
        inner.sessions.remove(&sid);
        redirect(&location, &session_cookie(&sid))
    } else {
        html(
            StatusCode::OK,
            password_page_html(Some("Onjuiste inloggegevens")),
            &session_cookie(&sid),
        )
    }
}

async fn token_handler(
    State(state): State<MockState>,
    headers: HeaderMap,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    let mut inner = state.inner.lock().expect("mock lock");
    inner.counters.token_requests += 1;
    inner.counters.token_user_agent = header_str(&headers, header::USER_AGENT);
    inner.counters.token_accept = header_str(&headers, header::ACCEPT);

    match form.get("grant_type").map(String::as_str) {
        Some("authorization_code") => handle_code_exchange(&mut inner, &form),
        Some("refresh_token") => handle_refresh(&mut inner, &form),
        _ => json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "unsupported_grant_type"}),
            &[],
        ),
    }
}

fn handle_code_exchange(inner: &mut Inner, form: &HashMap<String, String>) -> Response {
    let client_id = form.get("client_id").map(String::as_str).unwrap_or("");
    let redirect_uri = form.get("redirect_uri").map(String::as_str).unwrap_or("");
    let client_ok = matches!(
        (client_id, redirect_uri),
        (NATIVE_CLIENT_ID, REDIRECT_URI) | (WEB_CLIENT_ID, WEB_REDIRECT_URI)
    );
    let scope_ok = form.get("scope").map(String::as_str) == Some(SCOPE);
    if !client_ok || !scope_ok || !claims_match(form) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "invalid_request"}),
            &[],
        );
    }
    let Some(code) = form.get("code").filter(|value| !value.is_empty()) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "invalid_request"}),
            &[],
        );
    };
    let verifier = form.get("code_verifier").map(String::as_str).unwrap_or("");
    let require_no_session = inner.config.require_no_session_retry;
    if require_no_session && form.get("session").map(String::as_str) != Some(SESSION_NO) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "invalid_request"}),
            &[],
        );
    }
    let Some(issued) = inner.codes.get(code) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "invalid_grant"}),
            &[],
        );
    };
    if issued.used
        || challenge_from_verifier(verifier) != issued.challenge
        || form.get("redirect_uri").map(String::as_str) != Some(issued.redirect_uri.as_str())
        || issued.client_id != client_id
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "invalid_grant"}),
            &[],
        );
    }
    if let (Some(submitted), Some(expected)) =
        (form.get("tenant_uuid"), issued.tenant_uuid.as_ref())
    {
        if submitted != expected {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({"error": "invalid_request"}),
                &[],
            );
        }
    }
    if let Some(issued) = inner.codes.get_mut(code) {
        issued.used = true;
    }
    let body = MockState::token_json(inner, true, true, client_id);
    json_response(StatusCode::OK, &body, &[])
}

fn handle_refresh(inner: &mut Inner, form: &HashMap<String, String>) -> Response {
    inner.counters.refresh_requests += 1;
    let client_id = form.get("client_id").cloned().unwrap_or_default();
    let scope_ok = form.get("scope").map(String::as_str) == Some(SCOPE);
    if !scope_ok || !claims_match(form) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "invalid_request"}),
            &[],
        );
    }
    let Some(refresh_token) = form
        .get("refresh_token")
        .filter(|value| !value.is_empty())
        .cloned()
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "invalid_request"}),
            &[],
        );
    };
    match inner.refresh_tokens.get_mut(&refresh_token) {
        None => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({"error": "invalid_grant"}),
                &[],
            )
        }
        Some(state) if state.used => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({"error": "invalid_grant"}),
                &[],
            )
        }
        Some(state) if state.client_id != client_id => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({"error": "invalid_client"}),
                &[],
            )
        }
        Some(state) => {
            state.used = true;
        }
    }
    let include_id = inner.config.refresh_includes_id_token;
    let body = MockState::token_json(inner, include_id, true, &client_id);
    json_response(StatusCode::OK, &body, &[])
}

fn failure_response(failure: MockApiFailure) -> Response {
    match failure {
        MockApiFailure::Unauthorized => empty(StatusCode::UNAUTHORIZED),
        MockApiFailure::ForbiddenWithBody => json_response(
            StatusCode::FORBIDDEN,
            &json!({"error": "forbidden", "message": "synthetic forbidden body"}),
            &[],
        ),
        MockApiFailure::ForbiddenEmpty => empty(StatusCode::FORBIDDEN),
        MockApiFailure::TooManyRequests { retry_after } => {
            let extra = retry_after
                .map(|value| vec![("Retry-After".to_string(), value)])
                .unwrap_or_default();
            json_response(
                StatusCode::TOO_MANY_REQUESTS,
                &json!({"error": "too_many_requests"}),
                &extra,
            )
        }
        MockApiFailure::ServerError => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({"error": "server_error"}),
            &[],
        ),
    }
}

fn check_api(state: &MockState, headers: &HeaderMap, uri: &Uri) -> Result<(), Response> {
    let mut inner = state.inner.lock().expect("mock lock");
    inner.counters.api_requests += 1;
    inner.counters.api_user_agent = header_str(headers, header::USER_AGENT);
    inner.counters.api_accept = header_str(headers, header::ACCEPT);
    let query = uri
        .query()
        .map(|raw| {
            url::form_urlencoded::parse(raw.as_bytes())
                .into_owned()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    inner.request_log.push(MockApiRequest {
        method: "GET".to_string(),
        path: uri.path().to_string(),
        query,
        range: header_str(headers, header::RANGE),
        accept: header_str(headers, header::ACCEPT),
    });

    if let Some(failure) = inner.api_failure_queue.pop_front() {
        return Err(failure_response(failure));
    }
    if let Some(failure) = inner.api_failure.clone() {
        return Err(failure_response(failure));
    }

    let token = header_str(headers, header::AUTHORIZATION)
        .and_then(|value| value.strip_prefix("Bearer ").map(ToString::to_string))
        .unwrap_or_default();
    if token.is_empty() || !inner.access_tokens.contains(&token) {
        return Err(empty(StatusCode::UNAUTHORIZED));
    }
    if let Some(failure) = inner.token_failures.get(&token) {
        return Err(match failure {
            TokenFailure::Unauthorized => empty(StatusCode::UNAUTHORIZED),
            TokenFailure::BareForbidden => empty(StatusCode::FORBIDDEN),
        });
    }
    Ok(())
}

fn fixture_response(state: &MockState, uri: &Uri) -> Option<Response> {
    let fixture = {
        let inner = state.inner.lock().expect("mock lock");
        let full = match uri.query() {
            Some(query) => format!("{}?{query}", uri.path()),
            None => uri.path().to_string(),
        };
        inner
            .fixtures
            .get(&full)
            .or_else(|| inner.fixtures.get(uri.path()))
            .or(inner.fallback_fixture.as_ref())
            .cloned()
    }?;
    let status = StatusCode::from_u16(fixture.status).unwrap_or(StatusCode::OK);
    match &fixture.body {
        Value::Null => Some(build_response(
            status,
            "application/json",
            "",
            &fixture.headers,
        )),
        Value::String(text) => Some(build_response(
            status,
            "text/plain; charset=utf-8",
            text.clone(),
            &fixture.headers,
        )),
        body => Some(json_response(status, body, &fixture.headers)),
    }
}

async fn account_me_handler(
    State(state): State<MockState>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if let Err(response) = check_api(&state, &headers, &uri) {
        return response;
    }
    if let Some(response) = fixture_response(&state, &uri) {
        return response;
    }
    json_response(
        StatusCode::OK,
        &json!({
            "$type": "Account",
            "id": 123456,
            "naam": "Fixture Leerling",
            "affiliation": "student",
            "email": "fixture@example.test"
        }),
        &[],
    )
}

fn item_json(id: usize) -> Value {
    json!({ "id": id, "name": format!("Synthetic item {id}") })
}

async fn items_handler(State(state): State<MockState>, headers: HeaderMap, uri: Uri) -> Response {
    if let Err(response) = check_api(&state, &headers, &uri) {
        return response;
    }
    if let Some(response) = fixture_response(&state, &uri) {
        return response;
    }
    let total = state.inner.lock().expect("mock lock").config.item_count;
    let range = header_str(&headers, header::RANGE).and_then(|value| {
        let rest = value.trim().strip_prefix("items=")?;
        let (start, end) = rest.split_once('-')?;
        Some((start.parse::<usize>().ok()?, end.parse::<usize>().ok()?))
    });
    match range {
        Some((start, requested_end)) => {
            if total == 0 || start >= total {
                return build_response(
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    "application/json",
                    json!({"items": []}).to_string(),
                    &[("Content-Range".to_string(), format!("items */{total}"))],
                );
            }
            let end = requested_end.min(total - 1);
            let items: Vec<Value> = (start..=end).map(item_json).collect();
            let body = json!({ "items": items });
            build_response(
                StatusCode::PARTIAL_CONTENT,
                "application/json",
                body.to_string(),
                &[(
                    "Content-Range".to_string(),
                    format!("items {start}-{end}/{total}"),
                )],
            )
        }
        None => {
            let items: Vec<Value> = (0..total).map(item_json).collect();
            json_response(StatusCode::OK, &json!({ "items": items }), &[])
        }
    }
}

async fn api_fallback_handler(
    State(state): State<MockState>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if let Err(response) = check_api(&state, &headers, &uri) {
        return response;
    }
    if let Some(response) = fixture_response(&state, &uri) {
        return response;
    }
    empty(StatusCode::NOT_FOUND)
}

fn build_router(state: MockState) -> Router {
    Router::new()
        .route("/oauth2/authorize", get(authorize_handler))
        .route("/oauth2/token", post(token_handler))
        .route("/login/submit", post(login_submit_handler))
        .route("/login/username", post(login_username_handler))
        .route(
            "/login/password",
            get(password_page_handler).post(login_password_handler),
        )
        .route("/rest/v1/account/me", get(account_me_handler))
        .route("/rest/v1/items", get(items_handler))
        .fallback(api_fallback_handler)
        .with_state(state)
}

/// In-process local mock server bound to `127.0.0.1:0`.
pub struct MockServer {
    addr: SocketAddr,
    base_url: String,
    state: MockState,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    join: Option<tokio::task::JoinHandle<()>>,
}

impl MockServer {
    pub async fn start() -> Self {
        Self::start_with_config(MockConfig::default()).await
    }

    pub async fn start_with_config(config: MockConfig) -> Self {
        Self::start_on(0, config).await
    }

    /// Start on a fixed loopback port (`0` = ephemeral) for local rehearsal
    /// (`somtoday-mock` binary). Never binds a public interface.
    pub async fn start_on(port: u16, config: MockConfig) -> Self {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .expect("bind mock Somtoday server");
        let addr = listener.local_addr().expect("mock server address");
        let base_url = format!("http://127.0.0.1:{}", addr.port());
        let state = MockState::new(config, base_url.clone());
        let app = build_router(state.clone());
        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        let join = tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.await;
                })
                .await;
        });
        Self {
            addr,
            base_url,
            state,
            shutdown: Some(shutdown_tx),
            join: Some(join),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn endpoints(&self) -> Endpoints {
        Endpoints::mock(&self.base_url)
    }

    pub fn state(&self) -> MockState {
        self.state.clone()
    }

    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(join) = self.join.take() {
            let _ = join.await;
        }
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(join) = self.join.take() {
            join.abort();
        }
    }
}
