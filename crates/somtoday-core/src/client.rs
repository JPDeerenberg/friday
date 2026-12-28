//! Read-only Somtoday REST client (GET only).
//!
//! Safety rules from plan v5 §3:
//! - data requests are GET only;
//! - one request at a time per session (shared mutex);
//! - 401 and empty-body 403 mean the token was rejected: refresh once via the
//!   [`TokenSource`] hook and retry once; never wipe tokens here;
//! - 403 with a non-empty body means "not available" ([`ClientError::ApiNotAvailable`])
//!   and is not retried;
//! - 429 honours `Retry-After` (bounded wait, one retry); stop after 3
//!   consecutive 401 or 429 responses;
//! - 5xx is a transient error;
//! - tokens/query strings are never logged or included in errors.

use std::collections::VecDeque;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, NaiveDateTime, Utc};
use rand::RngExt;
use serde_json::Value;

use crate::constants::{user_agent, ACCEPT, ACCEPT_JSON, API_PREFIX};

/// Default page size for ranged requests (server maximum is 100).
pub const PAGE_SIZE: usize = 100;
/// Safety cap on pages fetched by [`ApiClient::get_all`].
pub const MAX_PAGES: usize = 100;
/// Bounded retries for transient GET failures (5xx / network).
const MAX_TRANSIENT_RETRIES: u32 = 2;
const TRANSIENT_RETRY_BASE: Duration = Duration::from_millis(100);

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Error from the read-only API client. `Display` never contains URLs, query
/// strings, tokens or response bodies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientError {
    /// 403 with body or 404: the endpoint is unavailable for this account.
    ApiNotAvailable {
        status: u16,
    },
    /// Access token rejected (401 or bare 403) and retry after refresh failed.
    TokenRejected {
        status: u16,
    },
    /// Refresh hook rejected the refresh token (4xx).
    RefreshRejected {
        status: Option<u16>,
        oauth_error: Option<String>,
    },
    /// 429 (after Retry-After handling / retry).
    RateLimited {
        status: u16,
        retry_after: Option<Duration>,
    },
    /// 3 consecutive 401 or 429 responses: stop hammering the API.
    TooManyConsecutiveRejections {
        status: u16,
    },
    /// 5xx response: transient, tokens stay intact.
    ServerError {
        status: u16,
    },
    /// Other unexpected HTTP status.
    HttpStatus {
        status: u16,
    },
    Network,
    Decode,
    InvalidApiBase,
}

impl ClientError {
    /// True for a definitive session/token rejection (caller may prompt login).
    pub fn is_rejected(&self) -> bool {
        matches!(
            self,
            ClientError::TokenRejected { .. } | ClientError::RefreshRejected { .. }
        )
    }

    /// True for errors that may succeed on a later attempt; tokens must not be
    /// wiped for these.
    pub fn is_transient(&self) -> bool {
        match self {
            ClientError::RateLimited { .. }
            | ClientError::TooManyConsecutiveRejections { .. }
            | ClientError::ServerError { .. }
            | ClientError::Network
            | ClientError::Decode => true,
            ClientError::HttpStatus { status } => {
                *status == 408 || *status == 429 || (500..600).contains(status)
            }
            _ => false,
        }
    }
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ClientError::ApiNotAvailable { status } => {
                write!(f, "Somtoday endpoint niet beschikbaar (HTTP {status})")
            }
            ClientError::TokenRejected { status } => {
                write!(f, "Somtoday weigerde het toegangstoken (HTTP {status})")
            }
            ClientError::RefreshRejected {
                status,
                oauth_error,
            } => match (status, oauth_error) {
                (Some(status), Some(code)) => {
                    write!(f, "Somtoday weigerde de sessie (HTTP {status}, {code})")
                }
                (Some(status), None) => {
                    write!(f, "Somtoday weigerde de sessie (HTTP {status})")
                }
                _ => write!(f, "Somtoday weigerde de sessie"),
            },
            ClientError::RateLimited {
                status,
                retry_after,
            } => match retry_after {
                Some(wait) if !wait.is_zero() => write!(
                    f,
                    "Somtoday vraagt om later opnieuw te proberen (HTTP {status}, wacht {}s)",
                    wait.as_secs()
                ),
                _ => write!(
                    f,
                    "Somtoday vraagt om later opnieuw te proberen (HTTP {status})"
                ),
            },
            ClientError::TooManyConsecutiveRejections { status } => {
                write!(f, "Gestopt na herhaalde weigeringen (HTTP {status})")
            }
            ClientError::ServerError { status } => {
                write!(f, "Somtoday had een tijdelijke storing (HTTP {status})")
            }
            ClientError::HttpStatus { status } => {
                write!(f, "Somtoday gaf een onverwachte status (HTTP {status})")
            }
            ClientError::Network => write!(f, "Somtoday is niet bereikbaar"),
            ClientError::Decode => write!(f, "Somtoday gaf een ongeldig antwoord"),
            ClientError::InvalidApiBase => write!(f, "Ongeldig Somtoday API-adres"),
        }
    }
}

impl std::error::Error for ClientError {}

/// Hook for token management (desktop keyring / web session implement this in
/// later stages; tests use [`StaticTokenSource`]).
pub trait TokenSource: Send + Sync {
    fn access_token<'a>(&'a self) -> BoxFuture<'a, Result<String, ClientError>>;
    fn api_base_url<'a>(&'a self) -> BoxFuture<'a, Result<String, ClientError>>;
    /// Called after a 401 or bare 403 with the token that was rejected.
    /// Returns the new access token. Caller decides how to classify refresh
    /// failures (e.g. [`ClientError::RefreshRejected`]).
    fn refresh_after_rejection<'a>(
        &'a self,
        used_token: &'a str,
    ) -> BoxFuture<'a, Result<String, ClientError>>;
}

impl dyn TokenSource {
    /// Convenience wrapper to turn a token-endpoint [`crate::auth::TokenError`]
    /// into a [`ClientError`].
    pub fn map_refresh_error(error: crate::auth::TokenError) -> ClientError {
        match error {
            crate::auth::TokenError::Rejected {
                status,
                oauth_error,
            } => ClientError::RefreshRejected {
                status: Some(status),
                oauth_error,
            },
            crate::auth::TokenError::Transient { status, .. } => ClientError::ServerError {
                status: status.unwrap_or(503),
            },
        }
    }
}

#[derive(Debug)]
struct StaticState {
    current: String,
    rotations: VecDeque<String>,
    api_base: String,
}

/// Simple in-memory token source for tests and the local mock. `Debug` is
/// redacted.
pub struct StaticTokenSource {
    inner: Mutex<StaticState>,
}

impl fmt::Debug for StaticTokenSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let inner = self.inner.lock().ok();
        f.debug_struct("StaticTokenSource")
            .field("current", &"<redacted>")
            .field("rotations", &inner.as_ref().map(|s| s.rotations.len()))
            .field("api_base", &inner.as_ref().map(|s| s.api_base.as_str()))
            .finish()
    }
}

impl StaticTokenSource {
    pub fn new(access_token: impl Into<String>, api_base_url: impl Into<String>) -> Self {
        Self {
            inner: Mutex::new(StaticState {
                current: access_token.into(),
                rotations: VecDeque::new(),
                api_base: api_base_url.into(),
            }),
        }
    }

    /// Next access token returned by `refresh_after_rejection`.
    pub fn with_rotation(
        access_token: impl Into<String>,
        next_access_token: impl Into<String>,
        api_base_url: impl Into<String>,
    ) -> Self {
        let mut rotations = VecDeque::new();
        rotations.push_back(next_access_token.into());
        Self {
            inner: Mutex::new(StaticState {
                current: access_token.into(),
                rotations,
                api_base: api_base_url.into(),
            }),
        }
    }

    pub fn with_rotations<I, S>(
        access_token: impl Into<String>,
        next_tokens: I,
        api_base_url: impl Into<String>,
    ) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            inner: Mutex::new(StaticState {
                current: access_token.into(),
                rotations: next_tokens.into_iter().map(Into::into).collect(),
                api_base: api_base_url.into(),
            }),
        }
    }

    pub fn current_token(&self) -> Option<String> {
        self.inner.lock().ok().map(|state| state.current.clone())
    }
}

impl TokenSource for StaticTokenSource {
    fn access_token<'a>(&'a self) -> BoxFuture<'a, Result<String, ClientError>> {
        Box::pin(async move {
            let state = self.inner.lock().map_err(|_| ClientError::Network)?;
            Ok(state.current.clone())
        })
    }

    fn api_base_url<'a>(&'a self) -> BoxFuture<'a, Result<String, ClientError>> {
        Box::pin(async move {
            let state = self.inner.lock().map_err(|_| ClientError::Network)?;
            Ok(state.api_base.clone())
        })
    }

    fn refresh_after_rejection<'a>(
        &'a self,
        _used_token: &'a str,
    ) -> BoxFuture<'a, Result<String, ClientError>> {
        Box::pin(async move {
            let mut state = self.inner.lock().map_err(|_| ClientError::Network)?;
            if let Some(next) = state.rotations.pop_front() {
                state.current = next;
            }
            Ok(state.current.clone())
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Accept {
    #[default]
    Platinum,
    Json,
}

impl Accept {
    pub fn as_str(&self) -> &'static str {
        match self {
            Accept::Platinum => ACCEPT,
            Accept::Json => ACCEPT_JSON,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct GetOptions {
    pub accept: Accept,
    /// Raw Accept header override (e.g. binary/PDF endpoints).
    pub accept_header: Option<String>,
    /// Inclusive item range, sent as `Range: items=start-end`.
    pub range: Option<(u64, u64)>,
}

impl GetOptions {
    pub fn platinum() -> Self {
        Self::default()
    }

    pub fn json() -> Self {
        Self {
            accept: Accept::Json,
            ..Self::default()
        }
    }

    pub fn with_range(mut self, start: u64, end: u64) -> Self {
        self.range = Some((start, end));
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GetAllOptions {
    pub accept: Accept,
    pub page_size: usize,
    pub max_items: Option<usize>,
}

impl Default for GetAllOptions {
    fn default() -> Self {
        Self {
            accept: Accept::Platinum,
            page_size: PAGE_SIZE,
            max_items: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ApiResponse {
    pub status: u16,
    pub body: Value,
    pub content_range: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GetAllResult {
    pub items: Vec<Value>,
    pub total: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContentRange {
    pub start: u64,
    pub end: u64,
    pub total: Option<u64>,
}

/// Parse `Content-Range: items a-b/total` (total may be `*`).
pub fn parse_content_range(header: &str) -> Option<ContentRange> {
    let lower = header.to_ascii_lowercase();
    let items_at = lower.find("items")?;
    let rest = header[items_at + 5..].trim_start();
    let (start_str, after_start) = rest.split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let (end_str, after_slash) = after_start.split_once('/')?;
    let end = end_str.trim().parse::<u64>().ok()?;
    let total_str = after_slash.trim();
    let total = if total_str == "*" {
        None
    } else {
        Some(total_str.parse::<u64>().ok()?)
    };
    Some(ContentRange { start, end, total })
}

/// Accept a top-level array or `{ "items": [...] }`.
pub fn list_items(body: &Value) -> Vec<Value> {
    if let Some(array) = body.as_array() {
        return array.clone();
    }
    body.get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// Parse a `Retry-After` header value: delta-seconds or HTTP-date (IMF-fixdate
/// / RFC 2822), as a duration from `now` (clamped at zero).
pub fn parse_retry_after(value: &str, now: DateTime<Utc>) -> Option<Duration> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(seconds) = trimmed.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let target = DateTime::parse_from_rfc2822(trimmed)
        .ok()
        .map(|date| date.with_timezone(&Utc))
        .or_else(|| {
            NaiveDateTime::parse_from_str(trimmed, "%a, %d %b %Y %H:%M:%S GMT")
                .ok()
                .map(|naive| naive.and_utc())
        })?;
    let delta = target.signed_duration_since(now);
    if delta <= chrono::TimeDelta::zero() {
        Some(Duration::ZERO)
    } else {
        delta.to_std().ok()
    }
}

/// Parse a `Retry-After` header relative to the current time.
pub fn parse_retry_after_now(value: &str) -> Option<Duration> {
    parse_retry_after(value, Utc::now())
}

/// GET-only Somtoday REST client. Shares a request mutex per session.
pub struct ApiClient {
    http: reqwest::Client,
    tokens: Arc<dyn TokenSource>,
    lock: Arc<tokio::sync::Mutex<()>>,
    consecutive_rejections: Arc<AtomicU32>,
    max_retry_after_wait: Duration,
    transient_retry_base: Duration,
    max_pages: usize,
}

impl ApiClient {
    /// Build a client with the bundled-root TLS configuration from
    /// `magister-core`.
    pub fn new(tokens: Arc<dyn TokenSource>) -> Self {
        let http = magister_core::tls::client_builder()
            .timeout(Duration::from_secs(30))
            .build()
            .expect("failed to build reqwest client with bundled TLS roots");
        Self::with_http(http, tokens)
    }

    /// Use a pre-built reqwest client (tests / callers with custom timeouts).
    pub fn with_http(http: reqwest::Client, tokens: Arc<dyn TokenSource>) -> Self {
        Self {
            http,
            tokens,
            lock: Arc::new(tokio::sync::Mutex::new(())),
            consecutive_rejections: Arc::new(AtomicU32::new(0)),
            max_retry_after_wait: Duration::from_secs(60),
            transient_retry_base: TRANSIENT_RETRY_BASE,
            max_pages: MAX_PAGES,
        }
    }

    /// Share one request-series lock between clients of the same session.
    pub fn with_shared_lock(mut self, lock: Arc<tokio::sync::Mutex<()>>) -> Self {
        self.lock = lock;
        self
    }

    /// Handle to share the session lock with another client.
    pub fn shared_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(&self.lock)
    }

    /// Longest `Retry-After` wait this client will sleep for. If the server
    /// asks for longer, [`ClientError::RateLimited`] is returned immediately.
    pub fn with_max_retry_after_wait(mut self, max: Duration) -> Self {
        self.max_retry_after_wait = max;
        self
    }

    /// Override the `get_all` page safety cap (default 100).
    pub fn with_max_pages(mut self, max_pages: usize) -> Self {
        self.max_pages = max_pages.max(1);
        self
    }

    /// Reset the consecutive 401/429 counter (e.g. after a new login).
    pub fn reset_consecutive_rejections(&self) {
        self.consecutive_rejections.store(0, Ordering::SeqCst);
    }

    fn bump_rejection(&self, status: u16) -> Result<(), ClientError> {
        let count = self.consecutive_rejections.fetch_add(1, Ordering::SeqCst) + 1;
        if count >= 3 {
            Err(ClientError::TooManyConsecutiveRejections { status })
        } else {
            Ok(())
        }
    }

    fn reset_consecutive(&self) {
        self.consecutive_rejections.store(0, Ordering::SeqCst);
    }

    /// Small jittered backoff for transient failures; returns false once the
    /// bounded attempt budget is spent. Never triggers token refresh.
    async fn retry_transient(&self, retries: &mut u32) -> bool {
        if *retries >= MAX_TRANSIENT_RETRIES {
            return false;
        }
        *retries += 1;
        let base_ms = self.transient_retry_base.as_millis() as u64;
        if base_ms == 0 {
            return true;
        }
        let exponential = base_ms.saturating_mul(1u64 << (*retries - 1).min(8));
        let jitter = rand::rng().random_range(0..=base_ms);
        tokio::time::sleep(Duration::from_millis(exponential.saturating_add(jitter))).await;
        true
    }

    async fn prepare_url(
        &self,
        path: &str,
        query: Option<&[(&str, &str)]>,
    ) -> Result<(String, String), ClientError> {
        let token = self.tokens.access_token().await?;
        let base = self.tokens.api_base_url().await?;
        let base = base.trim().trim_end_matches('/');
        let suffix = path.trim_start_matches('/');
        let raw = format!("{base}{API_PREFIX}/{suffix}");
        let mut url = url::Url::parse(&raw).map_err(|_| ClientError::InvalidApiBase)?;
        if let Some(pairs) = query {
            let mut query_pairs = url.query_pairs_mut();
            for (key, value) in pairs {
                query_pairs.append_pair(key, value);
            }
        }
        Ok((url.to_string(), token))
    }

    async fn send_get(
        &self,
        url: &str,
        token: &str,
        options: &GetOptions,
        range: Option<(u64, u64)>,
    ) -> Result<reqwest::Response, ClientError> {
        let accept = options
            .accept_header
            .as_deref()
            .unwrap_or_else(|| options.accept.as_str());
        let mut request = self
            .http
            .get(url)
            .header(reqwest::header::USER_AGENT, user_agent())
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
            .header(reqwest::header::ACCEPT, accept);
        if let Some((start, end)) = range {
            request = request.header(reqwest::header::RANGE, format!("items={start}-{end}"));
        }
        request.send().await.map_err(|_| ClientError::Network)
    }

    async fn get_with_retry(
        &self,
        url: &str,
        mut token: String,
        options: &GetOptions,
        range: Option<(u64, u64)>,
    ) -> Result<ApiResponse, ClientError> {
        let mut refreshed = false;
        let mut retried_429 = false;
        let mut transient_retries = 0u32;
        loop {
            let response = match self.send_get(url, &token, options, range).await {
                Ok(response) => response,
                Err(error) => {
                    if self.retry_transient(&mut transient_retries).await {
                        continue;
                    }
                    return Err(error);
                }
            };
            let status = response.status().as_u16();
            match status {
                401 => {
                    self.bump_rejection(status)?;
                    if !refreshed {
                        token = self.tokens.refresh_after_rejection(&token).await?;
                        refreshed = true;
                        continue;
                    }
                    return Err(ClientError::TokenRejected { status: 401 });
                }
                403 => {
                    let body = match response.text().await {
                        Ok(body) => body,
                        Err(_) => {
                            if self.retry_transient(&mut transient_retries).await {
                                continue;
                            }
                            return Err(ClientError::Network);
                        }
                    };
                    self.reset_consecutive();
                    if body.trim().is_empty() {
                        if !refreshed {
                            token = self.tokens.refresh_after_rejection(&token).await?;
                            refreshed = true;
                            continue;
                        }
                        return Err(ClientError::TokenRejected { status: 403 });
                    }
                    return Err(ClientError::ApiNotAvailable { status: 403 });
                }
                404 => {
                    self.reset_consecutive();
                    return Err(ClientError::ApiNotAvailable { status: 404 });
                }
                429 => {
                    self.bump_rejection(status)?;
                    let retry_after = response
                        .headers()
                        .get(reqwest::header::RETRY_AFTER)
                        .and_then(|value| value.to_str().ok())
                        .and_then(parse_retry_after_now);
                    if retried_429 {
                        return Err(ClientError::RateLimited {
                            status: 429,
                            retry_after,
                        });
                    }
                    retried_429 = true;
                    let wait = retry_after.unwrap_or(Duration::from_secs(1));
                    if wait > self.max_retry_after_wait {
                        return Err(ClientError::RateLimited {
                            status: 429,
                            retry_after: Some(wait),
                        });
                    }
                    if !wait.is_zero() {
                        tokio::time::sleep(wait).await;
                    }
                    continue;
                }
                200 | 206 => {
                    self.reset_consecutive();
                    let content_range = response
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|value| value.to_str().ok())
                        .map(ToString::to_string);
                    let text = match response.text().await {
                        Ok(text) => text,
                        Err(_) => {
                            if self.retry_transient(&mut transient_retries).await {
                                continue;
                            }
                            return Err(ClientError::Network);
                        }
                    };
                    let body = if text.trim().is_empty() {
                        serde_json::json!({ "items": [] })
                    } else {
                        serde_json::from_str::<Value>(&text).map_err(|_| ClientError::Decode)?
                    };
                    return Ok(ApiResponse {
                        status,
                        body,
                        content_range,
                    });
                }
                204 => {
                    self.reset_consecutive();
                    return Ok(ApiResponse {
                        status,
                        body: serde_json::json!({ "items": [] }),
                        content_range: None,
                    });
                }
                500..=599 => {
                    self.reset_consecutive();
                    if self.retry_transient(&mut transient_retries).await {
                        continue;
                    }
                    return Err(ClientError::ServerError { status });
                }
                _ => {
                    self.reset_consecutive();
                    return Err(ClientError::HttpStatus { status });
                }
            }
        }
    }

    /// GET one path (relative to `/rest/v1`). Serialized per session.
    pub async fn get(
        &self,
        path: &str,
        query: Option<&[(&str, &str)]>,
        options: &GetOptions,
    ) -> Result<ApiResponse, ClientError> {
        let lock = Arc::clone(&self.lock);
        let _guard = lock.lock().await;
        let (url, token) = self.prepare_url(path, query).await?;
        self.get_with_retry(&url, token, options, options.range)
            .await
    }

    /// GET one path with plain JSON Accept.
    pub async fn get_json(
        &self,
        path: &str,
        query: Option<&[(&str, &str)]>,
    ) -> Result<ApiResponse, ClientError> {
        self.get(path, query, &GetOptions::json()).await
    }

    /// Fetch all pages using `Range: items=start-end` and follow
    /// `Content-Range: items a-b/total`. Accepts top-level arrays and
    /// `{items:[...]}`; stops on missing Content-Range, an empty page, no
    /// advance, or reaching `total`. Capped at `max_pages` (100).
    pub async fn get_all(
        &self,
        path: &str,
        query: Option<&[(&str, &str)]>,
        options: &GetAllOptions,
    ) -> Result<GetAllResult, ClientError> {
        let lock = Arc::clone(&self.lock);
        let _guard = lock.lock().await;
        let page_size = options.page_size.clamp(1, PAGE_SIZE) as u64;
        let max_items = options.max_items.map(|value| value as u64);
        let mut items: Vec<Value> = Vec::new();
        let mut total: Option<u64> = None;
        let mut start = 0u64;

        for _page in 0..self.max_pages {
            if let Some(limit) = max_items {
                if items.len() as u64 >= limit {
                    break;
                }
            }
            let remaining = max_items
                .map(|limit| limit.saturating_sub(items.len() as u64))
                .unwrap_or(page_size);
            let count = page_size.min(remaining).max(1);
            let end = start + count - 1;

            let (url, token) = self.prepare_url(path, query).await?;
            let page_options = GetOptions {
                accept: options.accept,
                accept_header: None,
                range: Some((start, end)),
            };
            let response = self
                .get_with_retry(&url, token, &page_options, Some((start, end)))
                .await?;
            let page_items = list_items(&response.body);
            let received = page_items.len() as u64;
            items.extend(page_items);
            if let Some(limit) = max_items {
                if items.len() as u64 >= limit {
                    items.truncate(limit as usize);
                    total = total.or(Some(limit));
                    break;
                }
            }
            let Some(range) = response
                .content_range
                .as_deref()
                .and_then(parse_content_range)
            else {
                break;
            };
            total = range.total.or(total);
            let next = range.end + 1;
            if received == 0 || next <= start {
                break;
            }
            if let Some(total_count) = total {
                if next >= total_count {
                    break;
                }
            }
            start = next;
        }

        let total = total.or(Some(items.len() as u64));
        Ok(GetAllResult { items, total })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn content_range_parsing() {
        assert_eq!(
            parse_content_range("items 0-99/250"),
            Some(ContentRange {
                start: 0,
                end: 99,
                total: Some(250)
            })
        );
        assert_eq!(
            parse_content_range("Items 100-149/*"),
            Some(ContentRange {
                start: 100,
                end: 149,
                total: None
            })
        );
        assert_eq!(parse_content_range("bytes 0-10/20"), None);
        assert_eq!(
            parse_content_range("items 5-4/20"),
            Some(ContentRange {
                start: 5,
                end: 4,
                total: Some(20)
            })
        );
        assert_eq!(parse_content_range("garbage"), None);
    }

    #[test]
    fn list_items_accepts_array_and_object() {
        let array = serde_json::json!([{"id": 1}, {"id": 2}]);
        assert_eq!(list_items(&array).len(), 2);
        let obj = serde_json::json!({"items": [{"id": 3}]});
        assert_eq!(list_items(&obj).len(), 1);
        assert!(list_items(&serde_json::json!({"other": []})).is_empty());
        assert!(list_items(&serde_json::json!(null)).is_empty());
    }

    #[test]
    fn retry_after_seconds_and_http_date() {
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 3, 4, 5).unwrap();
        assert_eq!(parse_retry_after("0", now), Some(Duration::ZERO));
        assert_eq!(parse_retry_after("12", now), Some(Duration::from_secs(12)));
        assert_eq!(
            parse_retry_after("Fri, 02 Jan 2026 03:04:17 GMT", now),
            Some(Duration::from_secs(12))
        );
        // Past date clamps to zero.
        assert_eq!(
            parse_retry_after("Fri, 02 Jan 2026 03:03:00 GMT", now),
            Some(Duration::ZERO)
        );
        assert_eq!(parse_retry_after("not-a-date", now), None);
        assert_eq!(parse_retry_after("", now), None);
    }

    #[test]
    fn error_classification() {
        assert!(ClientError::TokenRejected { status: 401 }.is_rejected());
        assert!(!ClientError::TokenRejected { status: 401 }.is_transient());
        assert!(ClientError::RefreshRejected {
            status: Some(400),
            oauth_error: Some("invalid_grant".into())
        }
        .is_rejected());
        assert!(ClientError::ServerError { status: 500 }.is_transient());
        assert!(ClientError::Network.is_transient());
        assert!(ClientError::RateLimited {
            status: 429,
            retry_after: None
        }
        .is_transient());
        assert!(ClientError::TooManyConsecutiveRejections { status: 429 }.is_transient());
        let unavailable = ClientError::ApiNotAvailable { status: 403 };
        assert!(!unavailable.is_rejected());
        assert!(!unavailable.is_transient());
    }

    #[tokio::test]
    async fn transient_retry_budget_is_two_attempts() {
        let source = Arc::new(StaticTokenSource::new("secret", "https://api.somtoday.nl"));
        let mut client = ApiClient::new(source);
        client.transient_retry_base = Duration::ZERO;
        let mut retries = 0u32;
        assert!(client.retry_transient(&mut retries).await);
        assert!(client.retry_transient(&mut retries).await);
        assert!(!client.retry_transient(&mut retries).await);
        assert_eq!(retries, MAX_TRANSIENT_RETRIES);
    }

    #[test]
    fn static_token_source_is_redacted() {
        let source = StaticTokenSource::with_rotation(
            "secret-access-marker",
            "secret-next-marker",
            "https://api.somtoday.nl",
        );
        let debug = format!("{source:?}");
        assert!(!debug.contains("secret-access-marker"));
        assert!(!debug.contains("secret-next-marker"));
        assert_eq!(
            source.current_token().as_deref(),
            Some("secret-access-marker")
        );
    }
}
