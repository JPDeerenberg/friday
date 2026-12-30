//! Stateless Friday web API.
//!
//! Core mode: no sessions, no database. Every request carries the browser's
//! own Magister tokens; the server only forwards (Tier A), exchanges codes,
//! or proxies auth grants. See plan v2.
//!
//! Routes (same-origin `/api` prefix; set `VITE_API_URL` for split hosting):
//! - `GET  /health`
//! - `POST /api/auth/login`    password-form login → token set (rate-limited)
//! - `POST /api/auth/sso/exchange` browser SSO code exchange → token set (rate-limited)
//! - `POST /api/auth/refresh`  refresh_token grant → fresh token set
//! - `POST /api/auth/logout`   no-op acknowledgement (stateless)
//! - `ANY  /api/magister/*`    Tier-A generic proxy

mod ai;
mod auth;
mod net_guard;
mod proxy;
mod quotes;
mod ratelimit;
mod schools;
#[cfg(feature = "somtoday")]
mod somtoday;

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, RawQuery, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use tokio::sync::Mutex;
use tower::limit::ConcurrencyLimitLayer;
use tower_http::cors::CorsLayer;
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::timeout::TimeoutLayer;

/// Budget for one non-streaming request (handler + body read).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Large uploads through the Magister proxy can legitimately take longer.
const PROXY_TIMEOUT: Duration = Duration::from_secs(120);
/// Bounds simultaneous in-flight request handlers. Tower's concurrency permit
/// is released when the handler future resolves, so long-lived SSE bodies do
/// not occupy a slot.
const MAX_CONCURRENT_REQUESTS: usize = 64;
/// Attachment uploads are buffered in memory (up to 25 MB each); a small
/// dedicated cap stops a burst of uploads from exhausting RAM.
const MAX_CONCURRENT_PROXY_REQUESTS: usize = 8;

/// Auth bodies are three short strings; 2 MB would be pure DoS surface.
const AUTH_BODY_LIMIT: usize = 8 * 1024;
/// Provider/key settings only.
const AI_META_BODY_LIMIT: usize = 16 * 1024;
/// Chat requests carry history + tool results, never files.
const AI_CHAT_BODY_LIMIT: usize = 2 * 1024 * 1024;
/// Message attachments are uploaded as multipart through the proxy route.
const MAGISTER_BODY_LIMIT: usize = 25 * 1024 * 1024;

#[derive(Clone)]
struct AppState {
    /// Redirect-disabled client for the login/authorize dance and
    /// `__resolve` link resolution.
    no_redirect: reqwest::Client,
    /// Magister proxy/token client: follows only redirects that stay on
    /// `https://*.magister.net` (30s timeout).
    http: reqwest::Client,
    /// Guarded client for non-streaming AI calls: exact-host allowlist,
    /// public-IP-only DNS resolver, no redirects, 60s total timeout.
    ai_http: reqwest::Client,
    /// Guarded client for AI SSE streaming: same guard, idle read timeout
    /// instead of a total timeout (long answers must not be cut off).
    ai_stream_http: reqwest::Client,
    /// Plain fixed-host client for Stooq EOD quotes (10s timeout): the host
    /// and symbols are compile-time constants in `quotes.rs`, so there is no
    /// user-controlled URL for the SSRF guard to police.
    quotes_http: reqwest::Client,
    /// One-hour in-memory EOD quote cache (bounded by the 30-ticker whitelist).
    quotes_cache: Arc<quotes::QuoteCache>,
    /// Request/failure budgets (login + all `/api/*` routes).
    limits: Arc<Mutex<ratelimit::Limiters>>,
    /// 24 h in-memory runtime school list cache (feature `somtoday` only).
    #[cfg(feature = "somtoday")]
    somtoday_schools: Arc<somtoday::SchoolsCache>,
    /// Short-lived in-memory Magister school picker search cache.
    magister_schools: Arc<schools::SchoolsCache>,
}

use std::sync::atomic::{AtomicU64, Ordering};

static REQ_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Short correlation ID matching a client-visible error to server logs.
/// Nanos + atomic counter, base32 (no confusables). Contains no secrets —
/// safe to show users and store in Render logs.
fn new_ref() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let mut x = nanos.wrapping_add(REQ_COUNTER.fetch_add(1, Ordering::Relaxed).wrapping_mul(0x9E3779B97F4A7C15));
    const CHARS: &[u8] = b"0123456789abcdefghijkmnopqrstuvwxyz"; // no l
    let mut s = String::with_capacity(8);
    for _ in 0..8 {
        s.push(CHARS[(x & 31) as usize] as char);
        x >>= 5;
    }
    s
}

fn error_json(status: StatusCode, message: &str, ref_: &str) -> axum::response::Response {
    (
        status,
        Json(serde_json::json!({ "error": message, "ref": ref_ })),
    )
        .into_response()
}

/// `Retry-After` is whole seconds; round up so a client never retries before
/// the window has actually reset.
fn retry_after_secs(retry: Duration) -> u64 {
    let secs = retry.as_secs() + u64::from(retry.subsec_nanos() > 0);
    secs.max(1)
}

/// 429 with a Dutch message and `Retry-After`. Logs the reason only — never
/// the client IP, the username or the body (S6).
fn rate_limited(retry: Duration, message: &'static str, reason: &'static str) -> Response {
    let cref = new_ref();
    eprintln!("[{cref}] rate limit hit ({reason})");
    let mut resp = error_json(StatusCode::TOO_MANY_REQUESTS, message, &cref);
    if let Ok(value) = HeaderValue::from_str(&retry_after_secs(retry).to_string()) {
        resp.headers_mut().insert(header::RETRY_AFTER, value);
    }
    resp
}

/// Real client IP behind a reverse proxy.
///
/// `X-Forwarded-For` is append-only: the immediate proxy appends the address
/// it saw, so only the **right-most** entry is trustworthy. Left-most entries
/// are supplied by the client and trivially spoofed. A missing or malformed
/// header falls back to the TCP peer from `ConnectInfo`.
fn client_ip(headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
    headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.rsplit(',').next())
        .and_then(|value| value.trim().parse::<IpAddr>().ok())
        .unwrap_or(peer.ip())
}

/// Hashed limiter keys: no usernames or school names are kept in memory, and
/// nothing here is ever logged.
fn login_keys(ip: IpAddr, school: &str, username: &str) -> (String, String) {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    school.trim().to_ascii_lowercase().hash(&mut hasher);
    username.trim().to_ascii_lowercase().hash(&mut hasher);
    let account = format!("{:x}", hasher.finish());
    (format!("login-pair:{ip}:{account}"), format!("login-fail:{account}"))
}

/// Global limiter for every `/api/*` route: per-IP first, then the server-wide
/// budget. Runs before body extraction, so rejected requests buffer nothing.
async fn api_rate_limit(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    req: Request,
    next: Next,
) -> Response {
    let ip = client_ip(&headers, addr);
    let blocked = {
        let mut limits = state.limits.lock().await;
        if let Err(retry) = limits.api_ip.check_with_retry(&format!("api-ip:{ip}")) {
            Some((retry, "api-ip"))
        } else if let Err(retry) = limits.api_global.check_with_retry("api-global") {
            Some((retry, "api-global"))
        } else {
            None
        }
    };
    if let Some((retry, reason)) = blocked {
        return rate_limited(retry, "Te veel verzoeken, probeer het later opnieuw.", reason);
    }
    next.run(req).await
}

async fn health() -> impl IntoResponse {
    Json(serde_json::json!({ "status": "ok", "version": env!("CARGO_PKG_VERSION") }))
}

/// Minimal keep-alive target for uptime monitors (cron-job.org and friends
/// FAIL jobs whose output exceeds ~1KB — their own blog recommends answering
/// pings with literally `OK`). Two bytes, no JSON, nothing to parse.
async fn ping() -> impl IntoResponse {
    (
        StatusCode::OK,
        [
            (axum::http::header::CONTENT_TYPE, "text/plain"),
            (axum::http::header::CACHE_CONTROL, "no-store"),
        ],
        "OK",
    )
}

/// Human-friendly root: uptime monitors (and curious browsers) hit `/`
/// first. Lists where the real endpoints live — no auth, no data.
async fn index() -> impl IntoResponse {
    Json(serde_json::json!({
        "service": "friday-web-api",
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "endpoints": {
            "health": "GET /health",
            "login": "POST /api/auth/login",
            "sso_exchange": "POST /api/auth/sso/exchange",
            "schools": "GET /api/auth/schools?q=...",
            "refresh": "POST /api/auth/refresh",
            "proxy": "ANY /api/magister/*",
            "ai": "POST /api/ai/chat, /api/ai/validate, /api/ai/models",
            "quotes": "GET /api/quotes?symbols=ASML,AAPL"
        }
    }))
}

#[derive(Debug, serde::Deserialize)]
struct LoginBody {
    school: Option<String>,
    #[serde(alias = "tenantId", alias = "tenant_id")]
    tenant_id: Option<String>,
    username: Option<String>,
    password: Option<String>,
}

#[axum::debug_handler]
async fn login(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Response {
    let school = body.school.unwrap_or_default();
    let tenant_raw = body.tenant_id.unwrap_or_default();
    let tenant_id = tenant_raw.trim();
    let tenant = if tenant_id.is_empty() {
        None
    } else {
        Some(tenant_id)
    };
    let username = body.username.unwrap_or_default();
    let ip = client_ip(&headers, addr);
    // Selected tenant ids map all display-name variants of one school to the
    // same login budgets; the legacy name-based flow still hashes the name.
    let key_school = tenant.unwrap_or(school.trim());
    let (pair_key, fail_key) = login_keys(ip, key_school, &username);

    // Three budgets, checked before any Magister I/O:
    // - per-account failures/hour (the real credential-guessing cap),
    // - per-IP attempts (stops stuffing many usernames from one client),
    // - per IP+account attempts (stops a fast burst on one account).
    let blocked = {
        let mut limits = state.limits.lock().await;
        if let Some(retry) = limits.login_failures.blocked_for(&fail_key) {
            Some((retry, "login-failures"))
        } else if let Err(retry) = limits.login_ip.check_with_retry(&format!("login-ip:{ip}")) {
            Some((retry, "login-ip"))
        } else if let Err(retry) = limits.login_pair.check_with_retry(&pair_key) {
            Some((retry, "login-pair"))
        } else {
            None
        }
    };
    if let Some((retry, reason)) = blocked {
        return rate_limited(retry, "Te veel inlogpogingen, probeer het later opnieuw.", reason);
    }

    match auth::password_login(
        &state.no_redirect,
        &school,
        tenant,
        &username,
        &body.password.unwrap_or_default(),
    )
    .await
    {
        Ok(ok) => {
            // Success proves the credentials; forget earlier failures.
            state.limits.lock().await.login_failures.clear(&fail_key);
            (StatusCode::OK, Json(serde_json::to_value(&ok).unwrap())).into_response()
        }
        Err(e) => {
            // Only genuine credential failures count. Upstream outages,
            // throttling and SSO/missing-field errors must not lock an
            // account out for an hour.
            if matches!(&e, auth::LoginError::Unauthorized(_)) {
                state.limits.lock().await.login_failures.record_failure(&fail_key);
            }
            let cref = new_ref();
            // LoginError details are pre-redacted at construction (sessionId,
            // PKCE values) or static Dutch strings — safe for Render logs.
            // Passwords, tokens and cookies never flow through here.
            eprintln!("[{cref}] login failed ({}): {}", e.status().as_u16(), e.log_detail());
            error_json(e.status(), e.message(), &cref)
        }
    }
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SsoExchangeBody {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    code_verifier: Option<String>,
    #[serde(default)]
    nonce: Option<String>,
}

/// Stateless Magister browser-SSO code exchange. The browser verifies the
/// redirect `state`; this route validates PKCE/nonce inputs before touching
/// the network or consuming the per-IP login budget, then returns the same
/// token shape as `/api/auth/login`.
#[axum::debug_handler]
async fn sso_exchange(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Result<Json<SsoExchangeBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        let cref = new_ref();
        return error_json(StatusCode::BAD_REQUEST, auth::SSO_INCOMPLETE_MESSAGE, &cref);
    };
    let code = body.code.unwrap_or_default();
    let code_verifier = body.code_verifier.unwrap_or_default();
    let nonce = body.nonce.unwrap_or_default();
    if !auth::valid_sso_exchange(&code, &code_verifier, &nonce) {
        let cref = new_ref();
        return error_json(StatusCode::BAD_REQUEST, auth::SSO_INCOMPLETE_MESSAGE, &cref);
    }

    let ip = client_ip(&headers, addr);
    let blocked = {
        let mut limits = state.limits.lock().await;
        limits
            .login_ip
            .check_with_retry(&format!("magister-sso-ip:{ip}"))
            .err()
    };
    if let Some(retry) = blocked {
        return rate_limited(
            retry,
            "Te veel inlogpogingen, probeer het later opnieuw.",
            "magister-sso-ip",
        );
    }

    match auth::sso_exchange(&state.no_redirect, &code, &code_verifier, &nonce).await {
        Ok(ok) => (StatusCode::OK, Json(serde_json::to_value(&ok).unwrap())).into_response(),
        Err(e) => {
            let status = e.status();
            let cref = new_ref();
            // Static reason only: no codes, verifiers, nonces, tokens or
            // upstream error bodies ever reach the logs.
            eprintln!(
                "[{cref}] magister sso exchange failed (HTTP {}): {}",
                status.as_u16(),
                e.reason()
            );
            error_json(status, e.message(), &cref)
        }
    }
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshBody {
    refresh_token: Option<String>,
    api_endpoint: Option<String>,
}

async fn refresh(State(_state): State<AppState>, Json(body): Json<RefreshBody>) -> impl IntoResponse {
    let rt = body.refresh_token.unwrap_or_default();
    if rt.is_empty() {
        let cref = new_ref();
        return error_json(StatusCode::BAD_REQUEST, "Geen refresh-token meegegeven.", &cref);
    }
    match magister_core::auth::AuthFlow::refresh_token(&rt).await {
        Ok(tok) => {
            let ts = magister_core::tokens::TokenSet::from_response(
                &tok,
                &body.api_endpoint.unwrap_or_default(),
            );
            let out = auth::SessionTokensOut {
                access_token: ts.access_token,
                refresh_token: if ts.refresh_token.is_empty() { rt } else { ts.refresh_token },
                expires_at: ts.expires_at.to_rfc3339(),
                api_endpoint: ts.api_endpoint,
                // Server never learns personId on refresh; browser keeps its own.
                person_id: None,
            };
            (StatusCode::OK, Json(serde_json::to_value(&out).unwrap())).into_response()
        }
        Err(magister_core::auth::AuthError::TokenRefreshRejected { status, body }) => {
            let cref = new_ref();
            // Rejected grant: expected lifecycle event (logged-out elsewhere),
            // not a fault. Log the ref + upstream status only, never the body
            // (it can echo token-adjacent values).
            eprintln!("[{cref}] refresh rejected by Magister (HTTP {status})");
            let _ = body;
            error_json(StatusCode::UNAUTHORIZED, "Sessie verlopen, log opnieuw in.", &cref)
        }
        Err(e) => {
            let cref = new_ref();
            eprintln!("[{cref}] refresh transient failure: {e}");
            error_json(
                StatusCode::BAD_GATEWAY,
                "Verversen mislukt, controleer je verbinding.",
                &cref,
            )
        }
    }
}

async fn logout() -> impl IntoResponse {
    // Stateless: nothing server-side to invalidate. The browser wipes its own
    // IndexedDB tokens. Acknowledged so WebBackend.logout() never fails online.
    Json(serde_json::json!({ "ok": true }))
}

/// BYO-key AI chat forward. The key travels per-request in memory only —
// never logged (not even the request body), never stored.
async fn ai_chat(State(state): State<AppState>, Json(body): Json<ai::ChatRequest>) -> impl IntoResponse {
    if body.stream {
        return match ai::chat_stream(&state.ai_stream_http, body).await {
            Ok(sse) => sse.into_response(),
            Err((status, msg)) => {
                let cref = new_ref();
                eprintln!("[{cref}] ai chat stream failed (HTTP {status}): {msg}");
                error_json(
                    StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                    &msg,
                    &cref,
                )
            }
        };
    }
    match ai::chat(&state.ai_http, body).await {
        Ok(out) => (StatusCode::OK, Json(serde_json::to_value(&out).unwrap())).into_response(),
        Err((status, msg)) => {
            let cref = new_ref();
            // Provider + status only: the message is user-safe Dutch, the key
            // and request body stay out of logs entirely.
            eprintln!("[{cref}] ai chat failed (HTTP {status}): {msg}");
            error_json(
                StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                &msg,
                &cref,
            )
        }
    }
}

async fn ai_validate(State(state): State<AppState>, Json(body): Json<ai::ValidateRequest>) -> impl IntoResponse {
    match ai::validate(&state.ai_http, body).await {
        Ok(_) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err((status, msg)) => {
            let cref = new_ref();
            eprintln!("[{cref}] ai validate failed (HTTP {status}): {msg}");
            error_json(
                StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                &msg,
                &cref,
            )
        }
    }
}

async fn ai_models(State(state): State<AppState>, Json(body): Json<ai::ValidateRequest>) -> impl IntoResponse {
    match ai::list_models(&state.ai_http, body).await {
        Ok(models) => (StatusCode::OK, Json(serde_json::json!({ "models": models }))).into_response(),
        Err((status, msg)) => {
            let cref = new_ref();
            eprintln!("[{cref}] ai models failed (HTTP {status}): {msg}");
            error_json(
                StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                &msg,
                &cref,
            )
        }
    }
}

#[derive(Debug, serde::Deserialize)]
struct QuotesQuery {
    symbols: Option<String>,
}

/// Latest EOD closes for the Beurs game from Stooq's daily CSV feed.
/// Symbols are validated against the whitelist in `quotes.rs` (anything
/// else is a 400); per-symbol upstream failures return in `errors` with
/// HTTP 200 so one bad symbol never blocks the rest. Runs inside the
/// `/api/*` rate-limit group; upstream fetches are cached for an hour.
async fn stock_quotes(
    State(state): State<AppState>,
    Query(query): Query<QuotesQuery>,
) -> Response {
    let tickers = match quotes::parse_symbols_param(query.symbols.as_deref()) {
        Ok(tickers) => tickers,
        Err(message) => {
            let cref = new_ref();
            return error_json(StatusCode::BAD_REQUEST, &message, &cref);
        }
    };
    let response = quotes::fetch_quotes(&state.quotes_http, &state.quotes_cache, &tickers).await;
    if !response.errors.is_empty() {
        let cref = new_ref();
        // Counts only: no upstream body, no client data beyond public tickers.
        eprintln!(
            "[{cref}] quotes: {} ok, {} mislukt",
            response.quotes.len(),
            response.errors.len()
        );
    }
    (StatusCode::OK, Json(serde_json::to_value(&response).unwrap())).into_response()
}

/// Resolve a Magister indirection link to its real target URL (see the
/// `__resolve` branch of `magister_proxy`). Mirrors desktop
/// `get_redirect_location`: 302 Location header first, JSON `location`
/// wrapper second. The target is returned, never fetched, so multi-MB
/// payloads never transit the proxy.
async fn resolve_link(http: &reqwest::Client, url: String, bearer: String) -> axum::response::Response {
    let resp = match http
        .get(&url)
        .header("Authorization", format!("Bearer {bearer}"))
        .header("Accept", "application/json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => {
            let cref = new_ref();
            // No URL: Magister paths can contain person ids (S6).
            eprintln!("[{cref}] resolve transport failure");
            return error_json(StatusCode::BAD_GATEWAY, "Magister is niet bereikbaar, probeer het later opnieuw.", &cref);
        }
    };
    if resp.status().is_redirection() {
        if let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
            return (StatusCode::OK, Json(serde_json::json!({ "location": loc }))).into_response();
        }
    }
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
        if let Some(loc) = json.get("location").and_then(|l| l.as_str()) {
            return (StatusCode::OK, Json(serde_json::json!({ "location": loc }))).into_response();
        }
    }
    let cref = new_ref();
    eprintln!("[{cref}] resolve: no target (upstream HTTP {status})");
    error_json(
        StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
        "Kon de link niet resolven.",
        &cref,
    )
}

async fn magister_proxy(
    State(state): State<AppState>,
    method: Method,
    Path(path): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    let bearer = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or_default();
    let endpoint = headers.get("x-magister-endpoint").and_then(|v| v.to_str().ok()).unwrap_or_default();
    if bearer.is_empty() || endpoint.is_empty() {
        let cref = new_ref();
        return error_json(StatusCode::BAD_REQUEST, "Ontbrekende sessiegegevens, log opnieuw in.", &cref);
    }
    // Resolve mode (?__resolve=1): Magister indirection links (launch URLs,
    // download/Self links) answer with a 302 or a {"location": ...} wrapper,
    // never bytes. Browsers follow the 302 silently into HTML, so resolve
    // server-side with the no-redirect client and return the target URL.
    // The `__resolve` marker itself is stripped before forwarding.
    let is_resolve = query
        .as_deref()
        .map(|q| q.split('&').any(|p| p == "__resolve" || p.starts_with("__resolve=")))
        .unwrap_or(false);
    let forward_q = if is_resolve {
        let clean: Vec<&str> = query
            .as_deref()
            .map(|q| q.split('&').filter(|p| *p != "__resolve" && !p.starts_with("__resolve=")).collect())
            .unwrap_or_default();
        if clean.is_empty() { None } else { Some(clean.join("&")) }
    } else {
        query.clone()
    };
    let url = match proxy::upstream_url(endpoint, &path, forward_q.as_deref()) {
        Ok(u) => u,
        Err(m) => {
            let cref = new_ref();
            return error_json(StatusCode::BAD_REQUEST, m, &cref);
        }
    };
    if is_resolve {
        return resolve_link(&state.no_redirect, url, bearer.to_string()).await;
    }
    let content_type = headers.get("content-type").and_then(|v| v.to_str().ok()).map(|s| s.to_string());
    match proxy::forward(&state.http, method.clone(), url, bearer.to_string(), content_type, body).await {
        Ok((status, ct, bytes)) => {
            let mut resp_headers = HeaderMap::new();
            if let Some(ct) = ct {
                if let Ok(value) = axum::http::HeaderValue::from_str(&ct) {
                    resp_headers.insert("content-type", value);
                }
            }
            // Expired-token signal: frontend refreshes and retries once.
            if status == 401 && proxy::is_expired_token_body(&String::from_utf8_lossy(&bytes)) {
                resp_headers.insert("x-token-expired", axum::http::HeaderValue::from_static("1"));
            }
            (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), resp_headers, bytes).into_response()
        }
        Err(_) => {
            // Transport failure only (statuses pass through above): log the
            // method, never headers/body (Bearer lives there) and never the
            // path (Magister person ids live there, S6).
            let cref = new_ref();
            eprintln!("[{cref}] proxy transport failure: {}", method.as_str());
            error_json(StatusCode::BAD_GATEWAY, "Magister is niet bereikbaar, probeer het later opnieuw.", &cref)
        }
    }
}

/// CORS from `ALLOWED_ORIGINS`. Unset means **no** cross-origin access (S5):
/// authentication is a per-request Bearer header, so the same-origin Caddy
/// deploy needs no CORS at all. Only the split Pages + Render setup sets it.
fn cors_layer(allowed_origins: Option<String>) -> CorsLayer {
    match allowed_origins {
        Some(list) => {
            let origins: Vec<_> = list
                .split(',')
                .filter_map(|o| o.trim().parse::<axum::http::HeaderValue>().ok())
                .collect();
            CorsLayer::new()
                .allow_origin(tower_http::cors::AllowOrigin::list(origins))
                .allow_methods(tower_http::cors::AllowMethods::mirror_request())
                .allow_headers(tower_http::cors::AllowHeaders::mirror_request())
        }
        None => {
            eprintln!("ALLOWED_ORIGINS not set: cross-origin access disabled");
            CorsLayer::new()
        }
    }
}

fn build_state() -> AppState {
    AppState {
        no_redirect: magister_core::tls::client_builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .build()
            .expect("proxy client build"),
        http: magister_core::tls::client_builder()
            .redirect(proxy::magister_redirect_policy())
            .timeout(Duration::from_secs(30))
            .build()
            .expect("proxy client build"),
        ai_http: net_guard::ai_client(),
        ai_stream_http: net_guard::ai_stream_client(),
        quotes_http: magister_core::tls::client_builder()
            .timeout(Duration::from_secs(10))
            .user_agent("Friday-Beurs/1.0")
            .build()
            .expect("quotes client build"),
        quotes_cache: Arc::new(quotes::QuoteCache::new()),
        limits: Arc::new(Mutex::new(ratelimit::Limiters::new())),
        #[cfg(feature = "somtoday")]
        somtoday_schools: Arc::new(somtoday::SchoolsCache::new()),
        magister_schools: Arc::new(schools::SchoolsCache::new()),
    }
}

fn build_router(state: AppState, cors: CorsLayer) -> Router {
    // Auth: tiny bodies, no-store + hardening headers on every response.
    let auth_routes = Router::new()
        .route("/api/auth/login", post(login))
        .route("/api/auth/sso/exchange", post(sso_exchange))
        .route("/api/auth/schools", get(schools::schools))
        .route("/api/auth/refresh", post(refresh))
        .route("/api/auth/logout", post(logout))
        .route_layer(DefaultBodyLimit::max(AUTH_BODY_LIMIT))
        .route_layer(TimeoutLayer::with_status_code(StatusCode::REQUEST_TIMEOUT, REQUEST_TIMEOUT))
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

    let ai_meta = Router::new()
        .route("/api/ai/validate", post(ai_validate))
        .route("/api/ai/models", post(ai_models))
        .route_layer(DefaultBodyLimit::max(AI_META_BODY_LIMIT))
        .route_layer(TimeoutLayer::with_status_code(StatusCode::REQUEST_TIMEOUT, REQUEST_TIMEOUT));

    // No timeout layer on the chat route: SSE bodies stay open after the
    // handler returns and must not be cut off. The guarded AI clients bound
    // connect/read time themselves, and the body limit bounds memory.
    let ai_chat_route = Router::new()
        .route("/api/ai/chat", post(ai_chat))
        .route_layer(DefaultBodyLimit::max(AI_CHAT_BODY_LIMIT));

    // 25 MB only here: message attachments are multipart uploads through the
    // generic proxy. Longer timeout than other routes for slow mobile uplinks.
    let magister_routes = Router::new()
        .route(
            "/api/magister/{*path}",
            get(magister_proxy)
                .post(magister_proxy)
                .put(magister_proxy)
                .patch(magister_proxy)
                .delete(magister_proxy),
        )
        .route_layer(DefaultBodyLimit::max(MAGISTER_BODY_LIMIT))
        .route_layer(TimeoutLayer::with_status_code(StatusCode::REQUEST_TIMEOUT, PROXY_TIMEOUT))
        // Outermost: hold the upload slot while the body is read.
        .route_layer(ConcurrencyLimitLayer::new(MAX_CONCURRENT_PROXY_REQUESTS));

    // Every /api/* request passes the per-IP + server-wide budget before a
    // body is read or a handler runs. The concurrency cap sits inside it, so
    // a saturated server never queues more than the rate limiter lets in.
    // `/health` and `/ping` stay outside both so a health check always answers.
    let api = Router::new()
        .merge(auth_routes)
        .merge(ai_meta)
        .merge(ai_chat_route)
        .merge(magister_routes)
        .merge(Router::new().route("/api/quotes", get(stock_quotes)));
    // Somtoday routes exist only with feature `somtoday` and sit inside the
    // same global `/api/*` rate-limit + concurrency group.
    #[cfg(feature = "somtoday")]
    let api = api.merge(somtoday::routes());
    let api = api
        .layer(ConcurrencyLimitLayer::new(MAX_CONCURRENT_REQUESTS))
        .layer(middleware::from_fn_with_state(state.clone(), api_rate_limit));

    Router::new()
        .route("/", get(index))
        .route("/ping", get(ping))
        .route("/health", get(health))
        .merge(api)
        .layer(cors)
        .with_state(state)
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(3000);
    let cors = cors_layer(std::env::var("ALLOWED_ORIGINS").ok());
    let app = build_router(build_state(), cors);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    eprintln!("web-api listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await.expect("bind");
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .await
        .expect("serve");
}

#[cfg(test)]
mod ref_tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn refs_are_short_alphanumeric_and_unique() {
        let refs: HashSet<String> = (0..1000).map(|_| new_ref()).collect();
        assert_eq!(refs.len(), 1000);
        for r in &refs {
            assert_eq!(r.len(), 8);
            assert!(r.chars().all(|c| c.is_ascii_alphanumeric() && c != 'l' && c != 'L'));
        }
    }

    fn peer() -> SocketAddr {
        "192.0.2.10:443".parse().unwrap()
    }

    fn xff(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", HeaderValue::from_str(value).unwrap());
        headers
    }

    #[test]
    fn client_ip_uses_rightmost_forwarded_for_entry() {
        // Only the address appended by the immediate proxy is trusted; the
        // left-most value is attacker-controlled and must be ignored.
        assert_eq!(
            client_ip(&xff("203.0.113.7, 198.51.100.9"), peer()),
            "198.51.100.9".parse::<IpAddr>().unwrap()
        );
        // Whitespace around the appended entry is tolerated.
        assert_eq!(
            client_ip(&xff("203.0.113.7 ,  198.51.100.9 "), peer()),
            "198.51.100.9".parse::<IpAddr>().unwrap()
        );
        // IPv6 works too.
        assert_eq!(
            client_ip(&xff("203.0.113.7, 2001:db8::1"), peer()),
            "2001:db8::1".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn client_ip_falls_back_to_peer_without_usable_header() {
        assert_eq!(client_ip(&HeaderMap::new(), peer()), peer().ip());
        // Malformed right-most entry: never fall back to a spoofable left one.
        assert_eq!(client_ip(&xff("198.51.100.9, not-an-ip"), peer()), peer().ip());
        assert_eq!(client_ip(&xff(""), peer()), peer().ip());
    }

    #[test]
    fn login_keys_are_per_account_and_per_ip() {
        let ip1: IpAddr = "198.51.100.9".parse().unwrap();
        let ip2: IpAddr = "198.51.100.10".parse().unwrap();
        let (pair_a, fail_a) = login_keys(ip1, "School", "User");
        let (pair_b, fail_b) = login_keys(ip2, "school", "user");
        // Same account, different client IP: only the failure counter is shared.
        assert_eq!(fail_a, fail_b);
        assert_ne!(pair_a, pair_b);
        // Case/whitespace normalize, so variants cannot multiply the budget.
        assert_eq!(login_keys(ip1, " School ", " USER ").1, fail_a);
        // Keys never contain the plaintext username or school.
        assert!(!fail_a.contains("user") && !fail_a.contains("school"));
    }

    #[test]
    fn retry_after_is_positive_whole_seconds() {
        assert_eq!(retry_after_secs(Duration::ZERO), 1);
        assert_eq!(retry_after_secs(Duration::from_millis(1)), 1);
        assert_eq!(retry_after_secs(Duration::from_millis(1500)), 2);
        assert_eq!(retry_after_secs(Duration::from_secs(59)), 59);
    }

    // ─── Router-level limits (S3/S4/S5/S7) ────────────────────────────────

    use axum::body::Body;
    use tower::ServiceExt;

    fn test_app(cors: CorsLayer) -> Router {
        build_router(build_state(), cors)
    }

    fn with_peer(mut req: Request) -> Request {
        // Production uses into_make_service_with_connect_info; oneshot tests
        // must insert the same extension themselves.
        req.extensions_mut()
            .insert(ConnectInfo("203.0.113.5:443".parse::<SocketAddr>().unwrap()));
        req
    }

    fn post_json(uri: &str, body: Vec<u8>) -> Request {
        Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap()
    }

    #[tokio::test]
    async fn auth_responses_set_hardening_headers() {
        let resp = test_app(CorsLayer::new())
            .oneshot(with_peer(post_json("/api/auth/logout", Vec::new())))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get(header::CACHE_CONTROL).unwrap(), "no-store");
        assert_eq!(resp.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
        assert_eq!(resp.headers().get(header::REFERRER_POLICY).unwrap(), "no-referrer");
    }

    #[tokio::test]
    async fn school_search_requires_three_characters() {
        for uri in ["/api/auth/schools", "/api/auth/schools?q=ab"] {
            let req = with_peer(
                Request::builder()
                    .method(Method::GET)
                    .uri(uri)
                    .body(Body::empty())
                    .unwrap(),
            );
            let resp = test_app(CorsLayer::new()).oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{uri}");
            let bytes = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
            let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert!(json["error"].as_str().unwrap().contains("3 letters"));
        }
    }

    #[tokio::test]
    async fn login_body_is_capped_at_8kb() {
        let too_big = vec![b'x'; AUTH_BODY_LIMIT + 1];
        let resp = test_app(CorsLayer::new())
            .oneshot(with_peer(post_json("/api/auth/login", too_big)))
            .await
            .unwrap();
        // 413 comes from the body-limit layer before any Magister I/O.
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn sso_exchange_route_rejects_malformed_requests_without_network() {
        let app = test_app(CorsLayer::new());
        let verifier = "a".repeat(64);
        let code_marker = "sso-code-marker";
        let nonce_marker = "NonceMarker12345678";
        let cases = [
            serde_json::json!({}),
            serde_json::json!({"code": code_marker, "codeVerifier": verifier}),
            serde_json::json!({"code": "has space", "codeVerifier": verifier, "nonce": nonce_marker}),
            serde_json::json!({"codeVerifier": verifier, "nonce": nonce_marker}),
            serde_json::json!({"code": code_marker, "codeVerifier": "short", "nonce": nonce_marker}),
            serde_json::json!({"code": code_marker, "codeVerifier": verifier, "nonce": "short"}),
            serde_json::json!({"code": code_marker, "codeVerifier": verifier, "nonce": "bad-nonce-marker!"}),
            serde_json::json!({"code": "c".repeat(2049), "codeVerifier": verifier, "nonce": nonce_marker}),
        ];
        for body in cases {
            let resp = app
                .clone()
                .oneshot(with_peer(post_json(
                    "/api/auth/sso/exchange",
                    serde_json::to_vec(&body).unwrap(),
                )))
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{body}");
            let bytes = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
            let text = String::from_utf8(bytes.to_vec()).unwrap();
            let json: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(json["error"], auth::SSO_INCOMPLETE_MESSAGE);
            assert!(json["ref"].as_str().is_some());
            assert!(!text.contains(code_marker));
            assert!(!text.contains(nonce_marker));
            assert!(!text.contains(&"a".repeat(43)));
            assert!(!text.contains(&"c".repeat(43)));
        }

        // Malformed JSON also answers 400 with the static message, never echo.
        let marker_body = b"{bad-json-marker".to_vec();
        let resp = app
            .clone()
            .oneshot(with_peer(post_json("/api/auth/sso/exchange", marker_body)))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(json["error"], auth::SSO_INCOMPLETE_MESSAGE);
        assert!(!text.contains("bad-json-marker"));
    }

    #[tokio::test]
    async fn ai_chat_body_is_capped_at_2mb() {
        let too_big = vec![b'x'; AI_CHAT_BODY_LIMIT + 1];
        let resp = test_app(CorsLayer::new())
            .oneshot(with_peer(post_json("/api/ai/chat", too_big)))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn magister_proxy_still_accepts_multipart_sized_bodies() {
        // 3 MB is above axum's 2 MB default: this proves the proxy route kept
        // its own 25 MB budget (attachment uploads must not regress).
        let body = vec![b'x'; 3 * 1024 * 1024];
        let resp = test_app(CorsLayer::new())
            .oneshot(with_peer(post_json("/api/magister/personen/1/berichten", body)))
            .await
            .unwrap();
        // No Bearer/endpoint headers: the handler answers 400 after reading
        // the body, which is exactly the point (it was not 413).
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn api_rate_limit_returns_429_with_retry_after() {
        let app = test_app(CorsLayer::new());
        let mut last = None;
        // 120/min per IP are allowed, the 121st is limited.
        for _ in 0..=120 {
            last = Some(
                app.clone()
                    .oneshot(with_peer(post_json("/api/auth/logout", Vec::new())))
                    .await
                    .unwrap(),
            );
        }
        let resp = last.unwrap();
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(resp.headers().get(header::RETRY_AFTER).is_some());
        let bytes = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(json["error"].as_str().unwrap().contains("Te veel"));
    }

    #[tokio::test]
    async fn cors_without_allowed_origins_denies_cross_origin() {
        let req = Request::builder()
            .uri("/health")
            .header("origin", "https://evil.example")
            .body(Body::empty())
            .unwrap();
        let resp = test_app(cors_layer(None)).oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(resp.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    }

    #[cfg(not(feature = "somtoday"))]
    #[tokio::test]
    async fn somtoday_routes_are_absent_without_feature() {
        for (method, uri) in [
            (Method::GET, "/api/somtoday/schools"),
            (Method::POST, "/api/somtoday/call"),
        ] {
            let req = with_peer(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .body(Body::empty())
                    .unwrap(),
            );
            let resp = test_app(CorsLayer::new()).oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{uri}");
        }
    }

    #[tokio::test]
    async fn cors_with_allowed_origins_mirrors_only_that_origin() {
        let req = Request::builder()
            .uri("/health")
            .header("origin", "https://fridayapp.nl")
            .body(Body::empty())
            .unwrap();
        let resp = test_app(cors_layer(Some("https://fridayapp.nl".into())))
            .oneshot(req)
            .await
            .unwrap();
        assert_eq!(
            resp.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(),
            "https://fridayapp.nl"
        );
    }
}
