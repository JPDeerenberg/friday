//! Web password login for Somtoday (form-post loop).
//!
//! Implemented from the behaviour described in plan v5 §4 "Web password login"
//! and the evidence log (Stage 3 form parsing notes). No code is copied from
//! unlicensed references. Key safety rules:
//! - password is submitted at most once per login attempt (never retried);
//! - redirects are followed manually (at most 8 hops);
//! - form action URLs are always read from the HTML, never hard-coded;
//! - honest User-Agent `Friday/<version>`;
//! - no password/token/code/query ever appears in error text or logs.

use std::fmt;
use std::time::Duration;

use magister_core::cookies::Jar;
use url::Url;

use crate::auth::{
    auth_error_class, exchange_code_into, parse_callback_url, AuthError, AuthFlow, TokenSet,
};
use crate::constants::{is_somtoday_host, user_agent, Endpoints};
use crate::trace::{LoginPageTrace, LoginTrace, StateCheck};

/// Exact username input name from the Somtoday login page
/// (`somtoday-login/lib/somtoday.ts:17`, evidence Stage 3).
pub const USERNAME_FIELD: &str = "usernameFieldPanel:usernameFieldPanel_body:usernameField";
/// Exact password input name from the Somtoday login page
/// (`somtoday-login/lib/somtoday.ts:18`, evidence Stage 3).
pub const PASSWORD_FIELD: &str = "passwordFieldPanel:passwordFieldPanel_body:passwordField";

const MAX_REDIRECTS: usize = 8;
const MAX_STEPS: usize = 4;
const ORIGIN_HEADER: &str = "https://inloggen.somtoday.nl";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(30);

/// Parsed sign-in page (or next form) extracted from the HTML.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedLoginPage {
    /// Resolved form action URL (from the HTML `action` attribute, resolved
    /// relative to the page URL; falls back to the page URL).
    pub action: String,
    pub has_username: bool,
    pub has_password: bool,
    /// Exact `name` attribute to submit for the username field when present.
    pub username_field: Option<String>,
    /// Exact `name` attribute to submit for the password field when present.
    pub password_field: Option<String>,
    pub sso_providers: Vec<String>,
    pub error: Option<String>,
}

impl ParsedLoginPage {
    /// No credential fields, but SSO provider links are present.
    pub fn is_sso_only(&self) -> bool {
        !self.has_username && !self.has_password && !self.sso_providers.is_empty()
    }
}

/// Errors from [`password_login`]. All `Display` messages are secret-free.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PasswordLoginError {
    BadRequest(&'static str),
    WrongCredentials,
    SsoRequired,
    NoLoginForm,
    LoginFailed,
    LoginIncomplete,
    TooManyRedirects,
    InvalidRedirect,
    HttpStatus(u16),
    Network,
    Auth(AuthError),
}

impl fmt::Display for PasswordLoginError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PasswordLoginError::BadRequest(detail) => {
                write!(f, "Ongeldige login-aanvraag ({detail}).")
            }
            PasswordLoginError::WrongCredentials => {
                write!(f, "Onjuiste gebruikersnaam of wachtwoord.")
            }
            PasswordLoginError::SsoRequired => write!(
                f,
                "Deze school logt in via single sign-on. Gebruik de desktop-app."
            ),
            PasswordLoginError::NoLoginForm => write!(f, "Geen inlogformulier gevonden."),
            PasswordLoginError::LoginFailed => write!(f, "Inloggen mislukt."),
            PasswordLoginError::LoginIncomplete => write!(f, "Inloggen is niet afgerond."),
            PasswordLoginError::TooManyRedirects => {
                write!(f, "Te veel doorverwijzingen tijdens het inloggen.")
            }
            PasswordLoginError::InvalidRedirect => {
                write!(f, "Onverwachte doorverwijzing tijdens het inloggen.")
            }
            PasswordLoginError::HttpStatus(status) => {
                write!(f, "Somtoday gaf een onverwachte status (HTTP {status}).")
            }
            PasswordLoginError::Network => write!(f, "Somtoday is niet bereikbaar."),
            PasswordLoginError::Auth(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for PasswordLoginError {}

impl From<AuthError> for PasswordLoginError {
    fn from(value: AuthError) -> Self {
        PasswordLoginError::Auth(value)
    }
}

fn find_ci(haystack: &str, needle: &str) -> Option<usize> {
    haystack
        .to_ascii_lowercase()
        .find(&needle.to_ascii_lowercase())
}

fn strip_blocks(html: &str, open_tag: &str, close_tag: &str) -> String {
    let mut out = String::new();
    let mut rest = html;
    loop {
        let Some(start) = find_ci(rest, open_tag) else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        let Some(open_end) = after.find('>') else {
            break;
        };
        let after_open = &after[open_end + 1..];
        let Some(close) = find_ci(after_open, close_tag) else {
            break;
        };
        let Some(close_end) = after_open[close..].find('>') else {
            break;
        };
        rest = &after_open[close + close_end + 1..];
    }
    out
}

fn strip_script_blocks(html: &str) -> String {
    strip_blocks(html, "<script", "</script")
}

fn strip_non_markup_blocks(html: &str) -> String {
    let no_scripts = strip_script_blocks(html);
    strip_blocks(&no_scripts, "<style", "</style")
}

/// Decode basic HTML entities (named + numeric).
pub fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';').filter(|idx| *idx <= 12) {
            let entity = &after[..semi];
            let decoded = match entity {
                "amp" => Some('&'),
                "quot" => Some('"'),
                "apos" | "#039" | "#39" => Some('\''),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "nbsp" => Some(' '),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &after[semi + 1..];
            } else {
                out.push('&');
                rest = after;
            }
        } else {
            out.push('&');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn find_tag_end(html: &str, start: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut quote: Option<u8> = None;
    let mut index = start;
    while index < bytes.len() {
        let byte = bytes[index];
        match quote {
            Some(q) if byte == q => quote = None,
            Some(_) => {}
            None if byte == b'"' || byte == b'\'' => quote = Some(byte),
            None if byte == b'>' => return Some(index),
            None => {}
        }
        index += 1;
    }
    None
}

fn attr_value(tag: &str, wanted: &str) -> Option<String> {
    let bytes = tag.as_bytes();
    let mut index = 1usize; // skip '<'
    while index < bytes.len()
        && !bytes[index].is_ascii_whitespace()
        && bytes[index] != b'>'
        && bytes[index] != b'/'
    {
        index += 1;
    }
    while index < bytes.len() {
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() || bytes[index] == b'>' || bytes[index] == b'/' {
            break;
        }
        let name_start = index;
        while index < bytes.len()
            && !bytes[index].is_ascii_whitespace()
            && bytes[index] != b'='
            && bytes[index] != b'>'
            && bytes[index] != b'/'
        {
            index += 1;
        }
        let name = &tag[name_start..index];
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index < bytes.len() && bytes[index] == b'=' {
            index += 1;
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                index += 1;
            }
            if index >= bytes.len() {
                break;
            }
            let value: &str;
            if bytes[index] == b'"' || bytes[index] == b'\'' {
                let quote = bytes[index];
                index += 1;
                let value_start = index;
                while index < bytes.len() && bytes[index] != quote {
                    index += 1;
                }
                value = &tag[value_start..index];
                if index < bytes.len() {
                    index += 1;
                }
            } else {
                let value_start = index;
                while index < bytes.len()
                    && !bytes[index].is_ascii_whitespace()
                    && bytes[index] != b'>'
                {
                    index += 1;
                }
                value = &tag[value_start..index];
            }
            if name.eq_ignore_ascii_case(wanted) {
                return Some(decode_html_entities(value));
            }
        } else if name.eq_ignore_ascii_case(wanted) {
            return Some(String::new());
        }
    }
    None
}

fn find_form_tag(document: &str) -> Option<String> {
    let mut search_from = 0usize;
    let mut first: Option<String> = None;
    loop {
        let Some(relative) = find_ci(&document[search_from..], "<form") else {
            break;
        };
        let start = search_from + relative;
        let after_name = start + 5;
        let next_byte = document.as_bytes().get(after_name).copied();
        if !matches!(next_byte, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')) {
            search_from = after_name;
            continue;
        }
        let Some(end) = find_tag_end(document, start) else {
            break;
        };
        let tag = document[start..=end].to_string();
        if attr_value(&tag, "id")
            .map(|id| id.eq_ignore_ascii_case("signInForm"))
            .unwrap_or(false)
        {
            return Some(tag);
        }
        if first.is_none() {
            first = Some(tag);
        }
        search_from = end + 1;
    }
    first
}

fn strip_tags(input: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

fn extract_span_text(fragment: &str) -> Option<String> {
    let lower = fragment.to_ascii_lowercase();
    let span_start = lower.find("<span")?;
    let open_end = lower[span_start..].find('>')? + span_start;
    let after_open = &fragment[open_end + 1..];
    let close_rel = find_ci(after_open, "</span")?;
    let inner = &after_open[..close_rel];
    let text = decode_html_entities(strip_tags(inner).trim());
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn extract_sso_providers(document: &str) -> Vec<String> {
    let mut providers = Vec::new();
    let mut search_from = 0usize;
    loop {
        let Some(relative) = find_ci(&document[search_from..], "<a") else {
            break;
        };
        let start = search_from + relative;
        let after_name = start + 2;
        if !matches!(
            document.as_bytes().get(after_name),
            Some(b' ' | b'\t' | b'\r' | b'\n' | b'>')
        ) {
            search_from = after_name;
            continue;
        }
        let Some(tag_end) = find_tag_end(document, start) else {
            break;
        };
        let tag = &document[start..=tag_end];
        let href = attr_value(tag, "href").unwrap_or_default();
        if href.contains("ssoLink") {
            let inner_start = tag_end + 1;
            let rest = &document[inner_start..];
            let close_rel = find_ci(rest, "</a");
            let inner = match close_rel {
                Some(rel) => &rest[..rel],
                None => rest,
            };
            let label = extract_span_text(inner).unwrap_or_else(|| {
                let text = decode_html_entities(strip_tags(inner).trim());
                if text.is_empty() {
                    "SSO".to_string()
                } else {
                    text
                }
            });
            providers.push(label);
            search_from = match close_rel {
                Some(rel) => inner_start + rel + 3,
                None => inner_start,
            };
        } else {
            search_from = tag_end + 1;
        }
    }
    providers
}

fn extract_error(document: &str) -> Option<String> {
    let lower = document.to_ascii_lowercase();
    let marker = lower.find("feedbackpanelerror")?;
    let tail = &document[marker..];
    let lower_tail = &lower[marker..];
    let span_start = lower_tail.find("<span")?;
    let open_end = lower_tail[span_start..].find('>')? + span_start;
    let after_open = &tail[open_end + 1..];
    let lower_after = &lower_tail[open_end + 1..];
    let close_rel = lower_after.find("</span")?;
    let text = decode_html_entities(strip_tags(&after_open[..close_rel]).trim());
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

#[derive(Debug, Clone)]
struct InputTag {
    name: Option<String>,
    input_type: String,
    id: String,
    disabled: bool,
}

fn valid_field_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 120
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '-' | '.'))
}

fn extract_input_tags(document: &str) -> Vec<InputTag> {
    let mut inputs = Vec::new();
    let mut search_from = 0usize;
    loop {
        let Some(relative) = find_ci(&document[search_from..], "<input") else {
            break;
        };
        let start = search_from + relative;
        let after_name = start + 6;
        if !matches!(
            document.as_bytes().get(after_name),
            Some(b' ' | b'\t' | b'\r' | b'\n' | b'/' | b'>')
        ) {
            search_from = after_name;
            continue;
        }
        let Some(end) = find_tag_end(&document, start) else {
            break;
        };
        let tag = &document[start..=end];
        let name = attr_value(tag, "name")
            .map(|value| value.trim().to_string())
            .filter(|value| valid_field_name(value));
        let input_type = attr_value(tag, "type")
            .unwrap_or_else(|| "text".to_string())
            .trim()
            .to_ascii_lowercase();
        let id = attr_value(tag, "id").unwrap_or_default();
        let disabled = attr_value(tag, "disabled").is_some();
        inputs.push(InputTag {
            name,
            input_type,
            id,
            disabled,
        });
        search_from = end + 1;
    }
    inputs
}

fn find_credential_fields(document: &str) -> (Option<String>, Option<String>) {
    let inputs = extract_input_tags(document);
    let username = inputs
        .iter()
        .find(|input| !input.disabled && input.name.as_deref() == Some(USERNAME_FIELD))
        .and_then(|input| input.name.clone())
        .or_else(|| {
            inputs.iter().find_map(|input| {
                if input.disabled {
                    return None;
                }
                let name = input.name.as_deref()?;
                let lower = name.to_ascii_lowercase();
                let id = input.id.to_ascii_lowercase();
                let looks_like_user = lower.contains("username")
                    || lower.contains("gebruikersnaam")
                    || id.contains("usernamefield")
                    || input.input_type == "email";
                if looks_like_user && !lower.contains("remember") {
                    Some(name.to_string())
                } else {
                    None
                }
            })
        });
    let password = inputs
        .iter()
        .find(|input| !input.disabled && input.name.as_deref() == Some(PASSWORD_FIELD))
        .and_then(|input| input.name.clone())
        .or_else(|| {
            inputs.iter().find_map(|input| {
                if input.disabled {
                    return None;
                }
                let name = input.name.as_deref()?;
                let lower = name.to_ascii_lowercase();
                let looks_like_password = input.input_type == "password"
                    || lower.contains("password")
                    || lower.contains("wachtwoord");
                if looks_like_password && !lower.contains("remember") && !lower.contains("forgot") {
                    Some(name.to_string())
                } else {
                    None
                }
            })
        });
    (username, password)
}

/// Parse a Somtoday sign-in page. `<script>` blocks are stripped first, the
/// form is taken from `<form id="signInForm">` (or the first `<form>`), its
/// `action` is resolved relative to `page_url`, fields and `ssoLink` provider
/// labels are detected, and `feedbackPanelERROR` text is extracted.
pub fn parse_login_page(page_url: &str, html: &str) -> ParsedLoginPage {
    let document = strip_non_markup_blocks(html);
    let form_tag = find_form_tag(&document);
    let action = form_tag
        .as_deref()
        .and_then(|tag| attr_value(tag, "action"))
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(|action| {
            Url::parse(page_url)
                .ok()
                .and_then(|base| base.join(&action).ok())
                .map(|resolved| resolved.to_string())
                .unwrap_or(action)
        })
        .unwrap_or_else(|| page_url.to_string());

    let (username_field, password_field) = find_credential_fields(&document);

    ParsedLoginPage {
        action,
        has_username: username_field.is_some(),
        has_password: password_field.is_some(),
        username_field,
        password_field,
        sso_providers: extract_sso_providers(&document),
        error: extract_error(&document),
    }
}

/// Safe field names (`name` attributes) found in the document, never values.
/// Scripts are stripped first; names are limited to simple identifier shape.
pub fn extract_field_names(html: &str) -> Vec<String> {
    let document = strip_non_markup_blocks(html);
    let mut names = Vec::new();
    let mut search_from = 0usize;
    loop {
        let Some(relative) = find_ci(&document[search_from..], "<input") else {
            break;
        };
        let start = search_from + relative;
        let after_name = start + 6;
        if !matches!(
            document.as_bytes().get(after_name),
            Some(b' ' | b'\t' | b'\r' | b'\n' | b'/' | b'>')
        ) {
            search_from = after_name;
            continue;
        }
        let Some(end) = find_tag_end(&document, start) else {
            break;
        };
        let tag = &document[start..=end];
        if let Some(name) = attr_value(tag, "name") {
            let trimmed = name.trim();
            if !trimmed.is_empty()
                && trimmed.len() <= 120
                && trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '-' | '.'))
                && !names.iter().any(|existing| existing == trimmed)
            {
                names.push(trimmed.to_string());
            }
        }
        search_from = end + 1;
    }
    names
}

/// Credential-free, GET-only inspection of one school's login page.
///
/// Follows at most 8 manual redirects using a cookie jar, never posts a form,
/// and records only host/path + status in `trace` (no query values, HTML,
/// cookies, state or code). Used by the `#[ignore]` live test at STOP A.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoginPageInspection {
    /// `GET host/path -> status` lines (plus `REDIRECT host/path (external)`).
    pub trace: Vec<String>,
    pub page_host_path: Option<String>,
    pub has_username: bool,
    pub has_password: bool,
    pub field_names: Vec<String>,
    pub sso_providers: Vec<String>,
    pub error_present: bool,
}

fn host_path(url: &str) -> String {
    match Url::parse(url) {
        Ok(parsed) => format!("{}{}", parsed.host_str().unwrap_or("?"), parsed.path()),
        Err(_) => "ongeldige-url".to_string(),
    }
}

/// Fetch the login page for `school_uuid` with GET requests only (no password
/// POST, no token exchange). See [`LoginPageInspection`].
pub async fn inspect_login_page(
    endpoints: &Endpoints,
    school_uuid: Option<&str>,
) -> Result<LoginPageInspection, PasswordLoginError> {
    let flow_client = magister_core::tls::client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(LOGIN_TIMEOUT)
        .build()
        .map_err(|_| PasswordLoginError::Network)?;
    let flow = AuthFlow::new();
    let mut jar = Jar::default();
    let mut current_url = flow.authorize_url_with(endpoints, school_uuid);
    let mut trace = Vec::new();
    let mut hops = 0usize;

    loop {
        if hops >= MAX_REDIRECTS {
            return Err(PasswordLoginError::TooManyRedirects);
        }
        hops += 1;
        let response = flow_get(&flow_client, &current_url, &mut jar).await?;
        let status = response.status().as_u16();
        trace.push(format!("GET {} -> {status}", host_path(&current_url)));
        if is_redirect_status(status) {
            let Some(location) = location_header(&response) else {
                return Err(PasswordLoginError::HttpStatus(status));
            };
            let next = resolve_location(&current_url, &location);
            if is_callback_url(&next) {
                return Ok(LoginPageInspection {
                    trace,
                    page_host_path: None,
                    has_username: false,
                    has_password: false,
                    field_names: Vec::new(),
                    sso_providers: Vec::new(),
                    error_present: false,
                });
            }
            if !is_trusted_redirect_url(&next, endpoints) {
                trace.push(format!("REDIRECT {} (external)", host_path(&next)));
                return Ok(LoginPageInspection {
                    trace,
                    page_host_path: None,
                    has_username: false,
                    has_password: false,
                    field_names: Vec::new(),
                    sso_providers: Vec::new(),
                    error_present: false,
                });
            }
            current_url = next;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(PasswordLoginError::HttpStatus(status));
        }
        let html = response
            .text()
            .await
            .map_err(|_| PasswordLoginError::Network)?;
        let page = parse_login_page(&current_url, &html);
        let field_names = extract_field_names(&html);
        return Ok(LoginPageInspection {
            trace,
            page_host_path: Some(host_path(&current_url)),
            has_username: page.has_username,
            has_password: page.has_password,
            field_names,
            sso_providers: page.sso_providers,
            error_present: page.error.is_some(),
        });
    }
}

fn resolve_location(base: &str, location: &str) -> String {
    Url::parse(base)
        .ok()
        .and_then(|base| base.join(location.trim()).ok())
        .map(|url| url.to_string())
        .unwrap_or_else(|| location.trim().to_string())
}

fn is_callback_url(url: &str) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    match parsed.scheme().to_ascii_lowercase().as_str() {
        "somtoday" => {
            parsed
                .host_str()
                .map(|host| host.eq_ignore_ascii_case("nl.topicus.somtoday.leerling"))
                .unwrap_or(false)
                && parsed.path().ends_with("/callback")
        }
        "somtodayleerling" => parsed
            .host_str()
            .map(|host| host.eq_ignore_ascii_case("oauth"))
            .unwrap_or(false),
        _ => false,
    }
}

fn is_trusted_login_host(host: &str, endpoints: &Endpoints) -> bool {
    if is_somtoday_host(host) {
        return true;
    }
    endpoints.allow_insecure_loopback
        && matches!(
            host.trim_matches(|c| c == '[' || c == ']'),
            "127.0.0.1" | "localhost" | "::1"
        )
}

fn is_trusted_redirect_url(url: &str, endpoints: &Endpoints) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    parsed
        .host_str()
        .map(|host| is_trusted_login_host(host, endpoints))
        .unwrap_or(false)
}

async fn flow_get(
    client: &reqwest::Client,
    url: &str,
    jar: &mut Jar,
) -> Result<reqwest::Response, PasswordLoginError> {
    let mut request = client
        .get(url)
        .header(reqwest::header::USER_AGENT, user_agent())
        .header(reqwest::header::ACCEPT, "text/html,application/json");
    let cookie = jar.header_value();
    if !cookie.is_empty() {
        request = request.header(reqwest::header::COOKIE, cookie);
    }
    let response = request
        .send()
        .await
        .map_err(|_| PasswordLoginError::Network)?;
    jar.store_from_response(&response);
    Ok(response)
}

fn form_body(fields: &[(&str, &str)]) -> String {
    // Synchronous on purpose: `Serializer` is !Send and must not be part of
    // the async state machine (web-api axum handlers require Send futures).
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in fields {
        serializer.append_pair(key, value);
    }
    serializer.finish()
}

async fn flow_post(
    client: &reqwest::Client,
    url: &str,
    fields: &[(&str, &str)],
    referer: &str,
    jar: &mut Jar,
) -> Result<reqwest::Response, PasswordLoginError> {
    let body = form_body(fields);
    let mut request = client
        .post(url)
        .header(reqwest::header::USER_AGENT, user_agent())
        .header(reqwest::header::ACCEPT, "text/html,application/json")
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .header(reqwest::header::ORIGIN, ORIGIN_HEADER)
        .header(reqwest::header::REFERER, referer)
        .body(body);
    let cookie = jar.header_value();
    if !cookie.is_empty() {
        request = request.header(reqwest::header::COOKIE, cookie);
    }
    let response = request
        .send()
        .await
        .map_err(|_| PasswordLoginError::Network)?;
    jar.store_from_response(&response);
    Ok(response)
}

fn location_header(response: &reqwest::Response) -> Option<String> {
    response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
}

fn is_redirect_status(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

/// Secret-free classification of a password-login error (safe for reports).
pub fn password_error_class(error: &PasswordLoginError) -> String {
    match error {
        PasswordLoginError::BadRequest(_) => "bad_request".to_string(),
        PasswordLoginError::WrongCredentials => "wrong_credentials".to_string(),
        PasswordLoginError::SsoRequired => "sso_required".to_string(),
        PasswordLoginError::NoLoginForm => "no_login_form".to_string(),
        PasswordLoginError::LoginFailed => "login_failed".to_string(),
        PasswordLoginError::LoginIncomplete => "login_incomplete".to_string(),
        PasswordLoginError::TooManyRedirects => "too_many_redirects".to_string(),
        PasswordLoginError::InvalidRedirect => "invalid_redirect".to_string(),
        PasswordLoginError::HttpStatus(status) => format!("http_status_{status}"),
        PasswordLoginError::Network => "network".to_string(),
        PasswordLoginError::Auth(error) => auth_error_class(error),
    }
}

fn record_login_page_trace(trace: &mut LoginTrace, html: &str, page: &ParsedLoginPage) {
    trace.record_login_page(LoginPageTrace {
        field_names: extract_field_names(html),
        has_username: page.has_username,
        has_password: page.has_password,
        sso_links_present: !page.sso_providers.is_empty(),
        sso_provider_count: page.sso_providers.len(),
    });
}

fn record_callback_error(trace: &mut LoginTrace, error: &AuthError) {
    if let AuthError::OAuthError(code) = error {
        trace.record_oauth_error_code(code);
    }
}

fn verify_state_traced(
    flow: &AuthFlow,
    returned: Option<&str>,
    trace: &mut LoginTrace,
) -> Result<(), AuthError> {
    let present = returned
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_some();
    let result = flow.verify_state(returned);
    let outcome = match (&result, present) {
        (Ok(()), true) => StateCheck::Verified,
        (Ok(()), false) => StateCheck::Missing,
        (Err(_), _) => StateCheck::Mismatch,
    };
    trace.set_state(outcome);
    result
}

async fn flow_get_traced(
    client: &reqwest::Client,
    url: &str,
    jar: &mut Jar,
    trace: &mut LoginTrace,
) -> Result<reqwest::Response, PasswordLoginError> {
    match flow_get(client, url, jar).await {
        Ok(response) => {
            trace.record_url_event("get", url, Some(response.status().as_u16()), None);
            Ok(response)
        }
        Err(error) => {
            trace.record_url_event("get", url, None, Some("network"));
            Err(error)
        }
    }
}

async fn flow_post_traced(
    client: &reqwest::Client,
    url: &str,
    fields: &[(&str, &str)],
    referer: &str,
    jar: &mut Jar,
    note: &str,
    trace: &mut LoginTrace,
) -> Result<reqwest::Response, PasswordLoginError> {
    match flow_post(client, url, fields, referer, jar).await {
        Ok(response) => {
            trace.record_url_event("post", url, Some(response.status().as_u16()), Some(note));
            Ok(response)
        }
        Err(error) => {
            trace.record_url_event("post", url, None, Some("network"));
            Err(error)
        }
    }
}

enum ChaseOutcome {
    Tokens(TokenSet),
    Page { url: String, page: ParsedLoginPage },
}

#[allow(clippy::too_many_arguments)]
async fn chase_response(
    flow_client: &reqwest::Client,
    http: &reqwest::Client,
    endpoints: &Endpoints,
    flow: &AuthFlow,
    school_uuid: &str,
    jar: &mut Jar,
    initial_response: reqwest::Response,
    base_url: &str,
    trace: &mut LoginTrace,
) -> Result<ChaseOutcome, PasswordLoginError> {
    let mut response = initial_response;
    let mut current_url = base_url.to_string();
    let mut hops = 0usize;

    loop {
        let status = response.status().as_u16();
        if is_redirect_status(status) {
            if hops >= MAX_REDIRECTS {
                return Err(PasswordLoginError::TooManyRedirects);
            }
            hops += 1;
            let Some(location) = location_header(&response) else {
                return Err(PasswordLoginError::HttpStatus(status));
            };
            let next = resolve_location(&current_url, &location);
            if is_callback_url(&next) {
                trace.record_url_event("callback", &next, Some(status), Some("parsed"));
                let callback = match parse_callback_url(&next) {
                    Ok(callback) => callback,
                    Err(error) => {
                        record_callback_error(trace, &error);
                        return Err(PasswordLoginError::Auth(error));
                    }
                };
                verify_state_traced(flow, callback.state.as_deref(), trace)
                    .map_err(PasswordLoginError::Auth)?;
                let tokens = exchange_code_into(
                    http,
                    endpoints,
                    &callback.code,
                    &flow.code_verifier,
                    Some(school_uuid),
                    trace,
                )
                .await
                .map_err(PasswordLoginError::Auth)?;
                return Ok(ChaseOutcome::Tokens(tokens));
            }
            if !is_trusted_redirect_url(&next, endpoints) {
                // A redirect to any non-Somtoday host (e.g. school SSO /
                // Microsoft / Google) means this school uses SSO.
                trace.record_url_event("redirect", &next, Some(status), Some("external_sso"));
                return Err(PasswordLoginError::SsoRequired);
            }
            trace.record_url_event("redirect", &next, Some(status), None);
            current_url = next;
            response = flow_get_traced(flow_client, &current_url, jar, trace).await?;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(PasswordLoginError::HttpStatus(status));
        }
        let html = response
            .text()
            .await
            .map_err(|_| PasswordLoginError::Network)?;
        let page = parse_login_page(&current_url, &html);
        record_login_page_trace(trace, &html, &page);
        trace.record_url_event("page", &current_url, Some(status), Some("form_parsed"));
        return Ok(ChaseOutcome::Page {
            url: current_url,
            page,
        });
    }
}

async fn password_login_into(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    school_uuid: &str,
    username: &str,
    password: &str,
    trace: &mut LoginTrace,
) -> Result<TokenSet, PasswordLoginError> {
    let school_uuid = school_uuid.trim();
    if school_uuid.is_empty() || username.trim().is_empty() || password.is_empty() {
        return Err(PasswordLoginError::BadRequest("inloggegevens"));
    }

    let flow_client = magister_core::tls::client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(LOGIN_TIMEOUT)
        .build()
        .map_err(|_| PasswordLoginError::Network)?;
    let flow = AuthFlow::new();
    let mut jar = Jar::default();
    let authorize_url = flow.authorize_url_with(endpoints, Some(school_uuid));

    // 1. Open the authorize URL with manual redirects.
    let mut current_url = authorize_url;
    let mut hops = 0usize;
    let (mut current_url, mut page) = loop {
        if hops >= MAX_REDIRECTS {
            return Err(PasswordLoginError::TooManyRedirects);
        }
        hops += 1;
        let response = flow_get_traced(&flow_client, &current_url, &mut jar, trace).await?;
        let status = response.status().as_u16();
        if is_redirect_status(status) {
            let Some(location) = location_header(&response) else {
                return Err(PasswordLoginError::HttpStatus(status));
            };
            let next = resolve_location(&current_url, &location);
            if is_callback_url(&next) {
                // Unusual before login, but handle consistently.
                trace.record_url_event("callback", &next, Some(status), Some("parsed"));
                let callback = match parse_callback_url(&next) {
                    Ok(callback) => callback,
                    Err(error) => {
                        record_callback_error(trace, &error);
                        return Err(PasswordLoginError::Auth(error));
                    }
                };
                verify_state_traced(&flow, callback.state.as_deref(), trace)
                    .map_err(PasswordLoginError::Auth)?;
                let tokens = exchange_code_into(
                    http,
                    endpoints,
                    &callback.code,
                    &flow.code_verifier,
                    Some(school_uuid),
                    trace,
                )
                .await
                .map_err(PasswordLoginError::Auth)?;
                return Ok(tokens);
            }
            if !is_trusted_redirect_url(&next, endpoints) {
                trace.record_url_event("redirect", &next, Some(status), Some("external_sso"));
                return Err(PasswordLoginError::SsoRequired);
            }
            trace.record_url_event("redirect", &next, Some(status), None);
            current_url = next;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(PasswordLoginError::HttpStatus(status));
        }
        let html = response
            .text()
            .await
            .map_err(|_| PasswordLoginError::Network)?;
        let page = parse_login_page(&current_url, &html);
        record_login_page_trace(trace, &html, &page);
        trace.record_url_event("page", &current_url, Some(status), Some("form_parsed"));
        break (current_url, page);
    };

    // 2. Form-submit loop (at most 4 steps; password at most once).
    let mut password_sent = false;
    for _step in 0..MAX_STEPS {
        if page.error.is_some() {
            return Err(if password_sent {
                PasswordLoginError::WrongCredentials
            } else {
                PasswordLoginError::LoginFailed
            });
        }
        if !page.has_username && !page.has_password {
            if !page.sso_providers.is_empty() {
                return Err(PasswordLoginError::SsoRequired);
            }
            return Err(PasswordLoginError::NoLoginForm);
        }
        if page.has_password && password_sent {
            return Err(PasswordLoginError::WrongCredentials);
        }

        let send_password = page.has_password && !password_sent;
        let username_field = page.username_field.clone();
        let password_field = page.password_field.clone();
        let mut fields: Vec<(&str, &str)> = vec![("loginLink", "x")];
        if page.has_username {
            if let Some(field) = username_field.as_deref() {
                fields.push((field, username));
            } else {
                fields.push((USERNAME_FIELD, username));
            }
        }
        if send_password {
            if let Some(field) = password_field.as_deref() {
                fields.push((field, password));
            } else {
                fields.push((PASSWORD_FIELD, password));
            }
            // Mark before sending: a network/HTTP failure never retries it.
            password_sent = true;
        }
        let post_note = if send_password {
            "password_form"
        } else if page.has_username {
            "username_form"
        } else {
            "form_post"
        };

        let response = flow_post_traced(
            &flow_client,
            &page.action,
            &fields,
            &current_url,
            &mut jar,
            post_note,
            trace,
        )
        .await?;
        match chase_response(
            &flow_client,
            http,
            endpoints,
            &flow,
            school_uuid,
            &mut jar,
            response,
            &page.action,
            trace,
        )
        .await?
        {
            ChaseOutcome::Tokens(tokens) => return Ok(tokens),
            ChaseOutcome::Page { url, page: next } => {
                current_url = url;
                page = next;
            }
        }
    }

    Err(PasswordLoginError::LoginIncomplete)
}

/// Log in with a school UUID + username + password, recording a safe
/// [`LoginTrace`]. Existing [`password_login`] delegates here unchanged.
pub async fn password_login_traced(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    school_uuid: &str,
    username: &str,
    password: &str,
) -> (Result<TokenSet, PasswordLoginError>, LoginTrace) {
    let mut trace = LoginTrace::default();
    let result =
        password_login_into(http, endpoints, school_uuid, username, password, &mut trace).await;
    match &result {
        Ok(_) => trace.finish_success(),
        Err(PasswordLoginError::Auth(AuthError::OAuthError(code))) => {
            trace.record_oauth_error_code(code);
            trace.finish_error(password_error_class(&PasswordLoginError::Auth(
                AuthError::OAuthError(code.clone()),
            )));
        }
        Err(error) => trace.finish_error(password_error_class(error)),
    }
    (result, trace)
}

/// Log in to Somtoday with a school UUID + username + password (web route).
///
/// Uses the native authorize URL with PKCE + `tenant_uuid`, reads the sign-in
/// form action from the HTML, follows redirects manually (max 8 hops) with a
/// cookie jar, submits the username first when the page asks for it, and
/// submits the password at most once. `http` is used for the token endpoint;
/// the login-page requests use a dedicated manual-redirect client built from
/// [`magister_core::tls::client_builder`].
pub async fn password_login(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    school_uuid: &str,
    username: &str,
    password: &str,
) -> Result<TokenSet, PasswordLoginError> {
    password_login_traced(http, endpoints, school_uuid, username, password)
        .await
        .0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_one_step_form_and_resolves_action() {
        let html = r#"
            <html><head><script>var x = "<form action='/wrong'>";</script></head>
            <body>
              <form id="signInForm" method="post" action="/login/submit?amp=1&amp;x=2">
                <input name="usernameFieldPanel:usernameFieldPanel_body:usernameField" />
                <input name="passwordFieldPanel:passwordFieldPanel_body:passwordField" />
                <a href="/oauth2/ssoLink?provider=x"><span>School &amp; Co SSO</span></a>
              </form>
            </body></html>
        "#;
        let page = parse_login_page("https://inloggen.somtoday.nl/oauth2/authorize?x=1", html);
        assert_eq!(
            page.action,
            "https://inloggen.somtoday.nl/login/submit?amp=1&x=2"
        );
        assert!(page.has_username);
        assert!(page.has_password);
        assert_eq!(page.sso_providers, vec!["School & Co SSO"]);
        assert_eq!(page.error, None);
        assert!(!page.is_sso_only());
    }

    #[test]
    fn parses_alternative_credential_field_names() {
        let html = r#"
            <form id="signInForm" method="post" action="/login">
              <input type="text" name="loginUsername" />
              <input type="password" name="loginSecret" />
              <a href="/oauth2/ssoLink?provider=x"><span>School SSO</span></a>
            </form>
        "#;
        let page = parse_login_page("https://inloggen.somtoday.nl/", html);
        assert!(page.has_username);
        assert!(page.has_password);
        assert_eq!(page.username_field.as_deref(), Some("loginUsername"));
        assert_eq!(page.password_field.as_deref(), Some("loginSecret"));
    }

    #[test]
    fn parses_password_only_page_with_error_and_relative_action() {
        let html = r#"
            <form method="post" action="login/password">
              <div id="feedbackPanelERROR"><span>Onjuiste inloggegevens</span></div>
              <input name="passwordFieldPanel:passwordFieldPanel_body:passwordField">
            </form>
        "#;
        let page = parse_login_page("https://inloggen.somtoday.nl/auth/step1", html);
        assert_eq!(
            page.action,
            "https://inloggen.somtoday.nl/auth/login/password"
        );
        assert!(!page.has_username);
        assert!(page.has_password);
        assert_eq!(page.error.as_deref(), Some("Onjuiste inloggegevens"));
    }

    #[test]
    fn parses_sso_only_page_and_ignores_scripts() {
        let html = r#"
            <script>document.write('<input name="usernameFieldPanel:usernameFieldPanel_body:usernameField">');</script>
            <a class="sso" href="/ssoLink/azure"><span>Microsoft Azure</span></a>
        "#;
        let page = parse_login_page("https://inloggen.somtoday.nl/oauth2/authorize?x=1", html);
        assert!(!page.has_username);
        assert!(!page.has_password);
        assert_eq!(page.sso_providers, vec!["Microsoft Azure"]);
        assert!(page.is_sso_only());
        assert_eq!(
            page.action,
            "https://inloggen.somtoday.nl/oauth2/authorize?x=1"
        );
    }

    #[test]
    fn prefers_sign_in_form_over_first_form() {
        let html = r#"
            <form action="/other"><input name="x"></form>
            <FORM response_id="x" ID='signInForm' ACTION='/signin'>
              <input name="passwordFieldPanel:passwordFieldPanel_body:passwordField">
            </FORM>
        "#;
        let page = parse_login_page("https://inloggen.somtoday.nl/", html);
        assert_eq!(page.action, "https://inloggen.somtoday.nl/signin");
    }

    #[test]
    fn decodes_basic_entities() {
        assert_eq!(
            decode_html_entities("a &amp; b &quot;c&quot; &#039;d&#039; &lt;e&gt; &#x41;"),
            "a & b \"c\" 'd' <e> A"
        );
    }

    #[test]
    fn extracts_safe_input_field_names_only() {
        let html = r#"
            <script>document.write('<input name="scriptedField">');</script>
            <input name="usernameFieldPanel:usernameFieldPanel_body:usernameField" value="secret-marker">
            <input value="only-value">
            <INPUT NAME="passwordFieldPanel:passwordFieldPanel_body:passwordField">
            <input name="bad name with spaces" value="x">
            <input name="usernameFieldPanel:usernameFieldPanel_body:usernameField">
        "#;
        let names = extract_field_names(html);
        assert_eq!(
            names,
            vec![
                "usernameFieldPanel:usernameFieldPanel_body:usernameField".to_string(),
                "passwordFieldPanel:passwordFieldPanel_body:passwordField".to_string(),
            ]
        );
        assert!(!names.iter().any(|name| name.contains("secret-marker")));
        assert!(!names.iter().any(|name| name == "scriptedField"));
    }

    #[test]
    fn state_verification_trace_never_stores_state_or_verifier_values() {
        let flow = AuthFlow::from_parts("MARKER-VERIFIER-XYZ", "MARKER-STATE-ABC");
        let mut trace = LoginTrace::default();
        verify_state_traced(&flow, Some("MARKER-STATE-ABC"), &mut trace).unwrap();
        assert_eq!(trace.state, Some(StateCheck::Verified));
        let mismatch = verify_state_traced(&flow, Some("MARKER-OTHER-STATE"), &mut trace);
        assert_eq!(mismatch, Err(AuthError::StateMismatch));
        assert_eq!(trace.state, Some(StateCheck::Mismatch));
        verify_state_traced(&flow, None, &mut trace).unwrap();
        assert_eq!(trace.state, Some(StateCheck::Missing));
        let rendered = format!("{:?} {}", trace, serde_json::to_string(&trace).unwrap());
        for marker in [
            "MARKER-VERIFIER-XYZ",
            "MARKER-STATE-ABC",
            "MARKER-OTHER-STATE",
        ] {
            assert!(!rendered.contains(marker));
        }
    }
}
