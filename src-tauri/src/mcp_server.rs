//! Built-in MCP server (loopback HTTP) — the in-app transport for the MCP
//! core in [`crate::mcp`].
//!
//! Hand-rolled HTTP/1.1 over a tokio `TcpListener` (no new dependencies; see
//! AGENTS.md §12 for the size budget). Default binds `127.0.0.1:4721`; opt-in
//! LAN mode binds `0.0.0.0:4721` with peer/Host allow-lists, Origin rejection,
//! 32+ char token, failed-auth throttling and connection/header limits. One
//! request per connection (`Connection: close`). Routes:
//!
//! - `GET /health` → `200 {"status":"ok"}`, unauthenticated (liveness probe).
//! - `POST /mcp` → one JSON-RPC request. Auth is
//!   `Authorization: Bearer <token>` checked against the configured token
//!   ([`McpConfig::authorize_bearer_header`]). A missing/wrong token gets HTTP
//!   `401` (JSON-RPC `-32001`); 10 failures/min/IP → `429` for 60 s.
//! - any `Origin` header or disallowed `Host` → `403` (CSRF/DNS-rebinding
//!   defence; Host allow-list depends on LAN mode).
//! - everything else → `404`. Bodies over 1 MiB → `413`; header timeout 5 s;
//!   max 16 concurrent connections.
//!
//! `tools/call` authorization (scopes + `allow_write`) and audit recording
//! reuse the `mcp` core; dispatch itself lives here because it needs the
//! running app's `SharedClient` and managed AI states. The stdio core
//! (`McpServer::handle_line`, `friday-mcp` binary, feature `mcp`) is
//! unchanged and still answers `-32003` — it has no app to dispatch against.
//!
//! Scopes: the Settings contract carries no scope list, so an enabled server
//! grants [`Scope::ALL`] to the configured token (local user configures both
//! sides); writes additionally require the `allow_write` toggle. Plan
//! settings (`get_plan_settings`, `run_update_ai_schedule`, `get_free_slots`)
//! use [`ScheduleSettings::default()`] — the frontend plan settings are not
//! part of the `set_mcp_server` contract.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration as StdDuration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{watch, Mutex as TokioMutex, RwLock as TokioRwLock, Semaphore};

use crate::client::SharedClient;
use crate::commands::ai_notes::AiNotesState;
use crate::commands::ai_schedule::AiScheduleState;
use crate::mcp::{
    authorize_tool, filter_hidden_grades, host_allowed, is_loopback_peer, is_private_peer,
    tool_def, AuditLog, AuthThrottle, McpConfig, Scope, ToolDeny,
};
use crate::models::ai_schedule::{
    AiScheduleItem, AiScheduleItemType, AiScheduleSource, AiScheduleStatus, DurationSource,
};

pub const MCP_PORT: u16 = 4721;
pub const MCP_ADDRESS: &str = "http://127.0.0.1:4721/mcp";
const MAX_BODY_BYTES: usize = 1024 * 1024;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const HEADER_TIMEOUT: StdDuration = StdDuration::from_secs(5);
const MAX_CONCURRENT_CONNECTIONS: usize = 16;
const MIN_LAN_TOKEN_LEN: usize = 32;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub running: bool,
    pub address: String,
    pub lan: bool,
    pub urls: Vec<String>,
}

/// Live configuration a running (or next-to-run) server consults per request.
/// Mutated by `update_mcp_config` without rebinding the listener; changing
/// `lan_access` rebinds instead (off: 127.0.0.1, on: 0.0.0.0).
#[derive(Clone)]
struct ServerConfigData {
    mcp: McpConfig,
    person_id: i64,
    opened_grade_ids: HashSet<i64>,
    lan_access: bool,
}

impl ServerConfigData {
    fn new(token: String, allow_write: bool, person_id: i64, opened_grade_ids: Vec<i64>) -> Self {
        Self::with_lan(token, allow_write, person_id, opened_grade_ids, false)
    }

    fn with_lan(
        token: String,
        allow_write: bool,
        person_id: i64,
        opened_grade_ids: Vec<i64>,
        lan_access: bool,
    ) -> Self {
        let mcp = if allow_write {
            McpConfig::with_write(token, Scope::ALL)
        } else {
            McpConfig::read_only(token, Scope::ALL)
        };
        Self {
            mcp,
            person_id,
            opened_grade_ids: opened_grade_ids.into_iter().collect(),
            lan_access,
        }
    }
}

/// Everything dispatch needs from the running app. `None` fields degrade to
/// graceful tool errors (never panics) — used by tests without a Tauri app.
#[derive(Clone, Default)]
struct DispatchCtx {
    client: Option<SharedClient>,
    schedule: Option<Arc<AiScheduleState>>,
    notes: Option<Arc<AiNotesState>>,
    app: Option<AppHandle>,
}

impl DispatchCtx {
    fn from_app(app: &AppHandle) -> Self {
        Self {
            client: app.try_state::<SharedClient>().map(|s| (*s).clone()),
            schedule: app.try_state::<AiScheduleState>().map(|s| {
                Arc::new(AiScheduleState {
                    items: s.items.clone(),
                    undo: s.undo.clone(),
                    path: s.path.clone(),
                })
            }),
            notes: app.try_state::<AiNotesState>().map(|s| {
                Arc::new(AiNotesState {
                    notes: s.notes.clone(),
                    path: s.path.clone(),
                })
            }),
            app: Some(app.clone()),
        }
    }

    fn schedule(&self) -> Result<&AiScheduleState, String> {
        self.schedule
            .as_deref()
            .ok_or_else(|| "AI-planning niet beschikbaar (geen app-state).".to_string())
    }

    fn notes(&self) -> Result<&AiNotesState, String> {
        self.notes
            .as_deref()
            .ok_or_else(|| "Notities niet beschikbaar (geen app-state).".to_string())
    }

    fn emit_schedule_changed(&self) {
        if let Some(app) = &self.app {
            let _ = app.emit("ai-schedule-changed", json!({ "source": "mcp" }));
        }
    }

    fn emit_notes_changed(&self, data: &Value) {
        if let Some(app) = &self.app {
            if let Some(rev) = data.get("revision").and_then(|v| v.as_u64()) {
                let _ = app.emit("ai-notes-changed", json!({ "revision": rev }));
            }
        }
    }
}

struct ServerShared {
    config: Arc<TokioRwLock<ServerConfigData>>,
    ctx: DispatchCtx,
    audit: Arc<std::sync::Mutex<AuditLog>>,
    lan_access: bool,
    throttle: std::sync::Mutex<AuthThrottle>,
    conn_limit: Arc<Semaphore>,
}

struct RunningServer {
    config: Arc<TokioRwLock<ServerConfigData>>,
    shutdown: watch::Sender<bool>,
    exited: Arc<std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>>,
    addr: std::net::SocketAddr,
    lan_access: bool,
}

fn global_server() -> &'static std::sync::Mutex<Option<RunningServer>> {
    static SERVER: std::sync::OnceLock<std::sync::Mutex<Option<RunningServer>>> =
        std::sync::OnceLock::new();
    SERVER.get_or_init(|| std::sync::Mutex::new(None))
}

async fn stop_running(handle: RunningServer) {
    let _ = handle.shutdown.send(true);
    let rx = handle.exited.lock().ok().and_then(|mut g| g.take());
    if let Some(rx) = rx {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), rx).await;
    }
}

async fn take_running() -> Option<RunningServer> {
    let taken = global_server().lock().ok().and_then(|mut g| g.take());
    if let Some(handle) = &taken {
        let _ = handle.shutdown.send(true);
        let rx = handle.exited.lock().ok().and_then(|mut g| g.take());
        if let Some(rx) = rx {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), rx).await;
        }
    }
    taken
}

async fn start_server(
    ctx: DispatchCtx,
    config: ServerConfigData,
    port: u16,
) -> Result<RunningServer, String> {
    let lan_access = config.lan_access;
    let bind_ip = if lan_access { "0.0.0.0" } else { "127.0.0.1" };
    let listener = TcpListener::bind((bind_ip, port))
        .await
        .map_err(|e| format!("Kon MCP-server niet binden op {}:{}: {}", bind_ip, port, e))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("Kon MCP-luisteradres niet bepalen: {}", e))?;
    let config = Arc::new(TokioRwLock::new(config));
    let shared = Arc::new(ServerShared {
        config: config.clone(),
        ctx,
        audit: Arc::new(std::sync::Mutex::new(AuditLog::new())),
        lan_access,
        throttle: std::sync::Mutex::new(AuthThrottle::new()),
        conn_limit: Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS)),
    });
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (exited_tx, exited_rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        accept_loop(listener, shared, shutdown_rx).await;
        let _ = exited_tx.send(());
    });
    Ok(RunningServer {
        config,
        shutdown: shutdown_tx,
        exited: Arc::new(std::sync::Mutex::new(Some(exited_rx))),
        addr,
        lan_access,
    })
}

async fn accept_loop(
    listener: TcpListener,
    shared: Arc<ServerShared>,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            biased;
            _ = shutdown.changed() => {
                if *shutdown.borrow() { break; }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, peer)) => {
                        // Cap concurrent connections; excess clients are dropped.
                        let Ok(permit) = shared.conn_limit.clone().try_acquire_owned() else {
                            drop(stream);
                            continue;
                        };
                        let shared = shared.clone();
                        tokio::spawn(async move {
                            let _permit = permit;
                            let _ = handle_connection(stream, shared, peer).await;
                        });
                    }
                    Err(_) => {
                        // Transient accept error: don't spin hot.
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
}

// ─── LAN URL / address helpers ──────────────────────────────────────────────

fn loopback_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/mcp")
}

/// Detected non-loopback private IPv4 addresses. Uses the std-only UDP route
/// trick: connecting a UDP socket does not send packets; `local_addr()` gives
/// the primary outbound interface address. Lists one address without adding
/// an interface-enumeration crate (no new dependencies).
pub fn detected_private_ipv4s() -> Vec<Ipv4Addr> {
    let mut out: Vec<Ipv4Addr> = Vec::new();
    for target in ["8.8.8.8:80", "1.1.1.1:80"] {
        let Ok(sock) = std::net::UdpSocket::bind(("0.0.0.0", 0)) else {
            continue;
        };
        if sock.connect(target).is_err() {
            continue;
        }
        let Ok(local) = sock.local_addr() else {
            continue;
        };
        if let IpAddr::V4(v4) = local.ip() {
            if !v4.is_loopback()
                && !v4.is_unspecified()
                && (v4.is_private() || v4.is_link_local())
                && !out.contains(&v4)
            {
                out.push(v4);
            }
        }
    }
    out
}

fn urls_for(port: u16, lan_access: bool) -> Vec<String> {
    let mut urls = vec![loopback_url(port)];
    if lan_access {
        for ip in detected_private_ipv4s() {
            let url = format!("http://{ip}:{port}/mcp");
            if !urls.contains(&url) {
                urls.push(url);
            }
        }
    }
    urls
}

fn validate_lan_token(token: &str, lan_access: bool) -> Result<(), String> {
    if lan_access && token.trim().chars().count() < MIN_LAN_TOKEN_LEN {
        return Err(format!(
            "MCP-token moet minstens {} tekens zijn voor toegang via het lokale netwerk.",
            MIN_LAN_TOKEN_LEN
        ));
    }
    Ok(())
}

// ─── Tauri commands ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn set_mcp_server(
    app: AppHandle,
    enabled: bool,
    token: String,
    allow_write: bool,
    person_id: i64,
    opened_grade_ids: Vec<i64>,
    lan_access: Option<bool>,
) -> Result<String, String> {
    if !enabled {
        take_running().await;
        return Ok("MCP-server gestopt.".to_string());
    }
    let lan_access = lan_access.unwrap_or(false);
    if token.trim().is_empty() {
        return Err("MCP-token is verplicht om de server te starten.".to_string());
    }
    validate_lan_token(&token, lan_access)?;
    // Idempotent re-invoke (the frontend effect re-fires on any settings
    // change): identical config while running is a no-op, no rebind.
    {
        let existing = global_server()
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|r| r.config.clone()));
        if let Some(config) = existing {
            let current = config.read().await;
            let opened_set: HashSet<i64> = opened_grade_ids.iter().copied().collect();
            if current.mcp.allow_write() == allow_write
                && current.person_id == person_id
                && current.opened_grade_ids == opened_set
                && current.lan_access == lan_access
                && current.mcp.authorize_token(Some(&token))
            {
                return Ok(format!("MCP-server actief: {}", loopback_url(MCP_PORT)));
            }
        }
    }
    // Restart: an already-running listener is replaced wholesale so the new
    // token/toggles/person/lan bind take effect immediately.
    take_running().await;
    let config =
        ServerConfigData::with_lan(token, allow_write, person_id, opened_grade_ids, lan_access);
    let running = start_server(DispatchCtx::from_app(&app), config, MCP_PORT).await?;
    let mut guard = global_server().lock().map_err(|e| e.to_string())?;
    *guard = Some(running);
    Ok(format!("MCP-server actief: {}", loopback_url(MCP_PORT)))
}

#[tauri::command]
pub fn get_mcp_server_status() -> McpServerStatus {
    let guard = global_server().lock().ok();
    match guard.as_ref().and_then(|g| g.as_ref()) {
        Some(running) => {
            let port = running.addr.port();
            let lan = running.lan_access;
            McpServerStatus {
                running: true,
                address: loopback_url(port),
                lan,
                urls: urls_for(port, lan),
            }
        }
        None => McpServerStatus {
            running: false,
            address: MCP_ADDRESS.to_string(),
            lan: false,
            urls: Vec::new(),
        },
    }
}

#[tauri::command]
pub async fn update_mcp_config(
    app: AppHandle,
    token: String,
    allow_write: bool,
    person_id: i64,
    opened_grade_ids: Vec<i64>,
    lan_access: Option<bool>,
) -> Result<(), String> {
    // Hot-update without rebinding, except when lan_access changes: the bind
    // address must switch between 127.0.0.1 and 0.0.0.0, so restart the
    // listener on the same port. No-op when the server is stopped.
    let existing = {
        let guard = global_server().lock().map_err(|e| e.to_string())?;
        guard
            .as_ref()
            .map(|r| (r.config.clone(), r.addr.port(), r.lan_access))
    };
    let Some((config, port, current_lan)) = existing else {
        return Ok(());
    };
    let new_lan = lan_access.unwrap_or(current_lan);
    validate_lan_token(&token, new_lan)?;
    if new_lan != current_lan {
        take_running().await;
        let cfg =
            ServerConfigData::with_lan(token, allow_write, person_id, opened_grade_ids, new_lan);
        let running = start_server(DispatchCtx::from_app(&app), cfg, port).await?;
        let mut guard = global_server().lock().map_err(|e| e.to_string())?;
        *guard = Some(running);
        return Ok(());
    }
    *config.write().await =
        ServerConfigData::with_lan(token, allow_write, person_id, opened_grade_ids, new_lan);
    Ok(())
}

// ─── HTTP layer ─────────────────────────────────────────────────────────────

struct HttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn handle_connection(
    stream: tokio::net::TcpStream,
    shared: Arc<ServerShared>,
    peer: SocketAddr,
) -> std::io::Result<()> {
    let peer_allowed = if shared.lan_access {
        is_private_peer(&peer)
    } else {
        is_loopback_peer(&peer)
    };
    if !peer_allowed {
        // Reject before reading; public peers get 403 even with port-forwarding.
        let body = rpc_error_body(Value::Null, -32002, "forbidden");
        let response = format!(
            "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let mut stream = stream;
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.flush().await;
        let _ = stream.shutdown().await;
        return Ok(());
    }
    let mut reader = BufReader::new(stream);
    let request = match read_request(&mut reader).await {
        Ok(Some(req)) => req,
        Ok(None) => {
            // Peer closed without a request, timed out, or we already answered (413).
            return Ok(());
        }
        Err(_) => return Ok(()),
    };
    let (status, body) = route(&request, &shared, peer.ip()).await;
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        _ => "Internal Server Error",
    };
    let extra = if status == 429 {
        "Retry-After: 60\r\n"
    } else {
        ""
    };
    let response = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
        status,
        reason,
        extra,
        body.len(),
        body
    );
    reader.get_mut().write_all(response.as_bytes()).await?;
    reader.get_mut().flush().await?;
    let _ = reader.get_mut().shutdown().await;
    Ok(())
}

async fn read_head(
    reader: &mut BufReader<tokio::net::TcpStream>,
) -> Option<(String, String, HashMap<String, String>)> {
    let mut line = String::new();
    let n = reader.read_line(&mut line).await.ok()?;
    if n == 0 {
        return None;
    }
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let raw_path = parts.next().unwrap_or("").to_string();
    let path = raw_path.split('?').next().unwrap_or("").to_string();
    if method.is_empty() || path.is_empty() {
        return None;
    }
    let mut headers: HashMap<String, String> = HashMap::new();
    let mut header_bytes = line.len();
    loop {
        let mut hline = String::new();
        let n = reader.read_line(&mut hline).await.ok()?;
        if n == 0 {
            return None;
        }
        header_bytes += n;
        if header_bytes > MAX_HEADER_BYTES {
            return None;
        }
        let trimmed = hline.trim_end();
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    Some((method, path, headers))
}

async fn read_request(
    reader: &mut BufReader<tokio::net::TcpStream>,
) -> Result<Option<HttpRequest>, std::io::Error> {
    let (method, path, headers) =
        match tokio::time::timeout(HEADER_TIMEOUT, read_head(reader)).await {
            Ok(Some(h)) => h,
            _ => return Ok(None),
        };
    let mut body = Vec::new();
    if let Some(len) = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
    {
        if len > MAX_BODY_BYTES {
            return Ok(Some(HttpRequest {
                method,
                path: "\0too-large".to_string(),
                headers,
                body,
            }));
        }
        body = vec![0u8; len];
        let read = tokio::time::timeout(HEADER_TIMEOUT, reader.read_exact(&mut body)).await;
        if !matches!(read, Ok(Ok(_))) {
            return Ok(None);
        }
    }
    Ok(Some(HttpRequest {
        method,
        path,
        headers,
        body,
    }))
}

fn rpc_error_body(id: Value, code: i64, message: &str) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    })
    .to_string()
}

async fn route(request: &HttpRequest, shared: &ServerShared, peer_ip: IpAddr) -> (u16, String) {
    if request.path == "\0too-large" {
        return (
            413,
            rpc_error_body(Value::Null, -32600, "request too large"),
        );
    }
    // MCP clients are never browsers: any Origin header is rejected (blocks
    // browser-based CSRF from pages on the LAN).
    if request.headers.contains_key("origin") {
        return (403, rpc_error_body(Value::Null, -32002, "forbidden"));
    }
    // DNS-rebinding defence: Host must be localhost / private IP literal /
    // *.local (LAN on) or loopback only (LAN off).
    if !host_allowed(
        request.headers.get("host").map(|s| s.as_str()),
        shared.lan_access,
    ) {
        return (403, rpc_error_body(Value::Null, -32002, "forbidden"));
    }
    let now = Instant::now();
    let blocked = shared
        .throttle
        .lock()
        .map(|mut t| t.is_blocked_at(peer_ip, now))
        .unwrap_or(false);
    if blocked {
        return (
            429,
            rpc_error_body(
                Value::Null,
                -32001,
                "too many failed authentication attempts",
            ),
        );
    }
    let cfg = shared.config.read().await;
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/health") => (200, "{\"status\":\"ok\"}".to_string()),
        ("POST", "/mcp") => {
            let parsed: Result<Value, _> = serde_json::from_slice(&request.body);
            let authorized = cfg
                .mcp
                .authorize_bearer_header(request.headers.get("authorization").map(|s| s.as_str()));
            if !authorized {
                if let Ok(mut throttle) = shared.throttle.lock() {
                    throttle.record_failure(peer_ip, Instant::now());
                }
                let (method, id) = match &parsed {
                    Ok(v) => (
                        v.get("method")
                            .and_then(|m| m.as_str())
                            .unwrap_or("")
                            .to_string(),
                        v.get("id").cloned().unwrap_or(Value::Null),
                    ),
                    Err(_) => (String::new(), Value::Null),
                };
                if let Ok(mut audit) = shared.audit.lock() {
                    let tool = if method == "tools/call" {
                        parsed
                            .as_ref()
                            .ok()
                            .and_then(|v| v.get("params"))
                            .and_then(|p| p.get("name"))
                            .and_then(|n| n.as_str())
                            .unwrap_or("")
                            .to_string()
                    } else {
                        method.clone()
                    };
                    let scope = tool_def(&tool).and_then(|d| d.scopes.first().copied());
                    audit.record(&tool, scope, false);
                }
                return (401, rpc_error_body(id, -32001, "unauthorized"));
            }
            if let Ok(mut throttle) = shared.throttle.lock() {
                throttle.record_success(peer_ip);
            }
            let value = match parsed {
                Ok(v) => v,
                Err(_) => {
                    return (
                        200,
                        rpc_error_body(Value::Null, crate::mcp::PARSE_ERROR, "Parse error"),
                    )
                }
            };
            drop(cfg);
            match handle_rpc_value(shared, &value).await {
                Some(response) => (200, serde_json::to_string(&response).unwrap_or_default()),
                None => (202, String::new()),
            }
        }
        _ => (404, "{\"error\":\"not found\"}".to_string()),
    }
}

// ─── JSON-RPC layer ──────────────────────────────────────────────────────────

async fn handle_rpc_value(shared: &ServerShared, value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    let method = obj.get("method").and_then(|v| v.as_str())?;
    if !obj.contains_key("id") {
        return None; // notification: no response, no dispatch
    }
    let id = obj.get("id").cloned().unwrap_or(Value::Null);
    let params = obj.get("params").cloned().unwrap_or(Value::Null);
    let cfg = shared.config.read().await.clone();
    let response = match method {
        "initialize" => {
            let requested = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-03-26");
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": requested,
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "friday-mcp", "version": env!("CARGO_PKG_VERSION") },
                },
            })
        }
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": tools_list_body(&cfg) },
        }),
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let known = tool_def(&name);
            let scope = known.and_then(|d| d.scopes.first().copied());
            match authorize_tool(&cfg.mcp, &name) {
                Ok(def) => {
                    record_audit(shared, &name, scope, true);
                    // Defensive double-check (core already gated above).
                    if def.write && !cfg.mcp.allow_write() {
                        return Some(json!({
                            "jsonrpc": "2.0", "id": id,
                            "error": { "code": -32002, "message": "forbidden" },
                        }));
                    }
                    match dispatch_tool(&shared.ctx, &cfg, &name, &args).await {
                        Ok(data) => {
                            let data = crate::ai::time::attach_meta(data);
                            json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "content": [{ "type": "text", "text": serde_json::to_string(&data).unwrap_or_default() }],
                                    "isError": false,
                                },
                            })
                        }
                        Err(e) => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": e }],
                                "isError": true,
                            },
                        }),
                    }
                }
                Err(ToolDeny::UnknownTool) => {
                    record_audit(shared, &name, None, false);
                    json!({
                        "jsonrpc": "2.0", "id": id,
                        "error": { "code": -32602, "message": "unknown tool" },
                    })
                }
                Err(_) => {
                    record_audit(shared, &name, scope, false);
                    json!({
                        "jsonrpc": "2.0", "id": id,
                        "error": { "code": -32002, "message": "forbidden" },
                    })
                }
            }
        }
        _ => json!({
            "jsonrpc": "2.0", "id": id,
            "error": { "code": -32601, "message": "Method not found" },
        }),
    };
    Some(response)
}

fn record_audit(shared: &ServerShared, tool: &str, scope: Option<Scope>, allowed: bool) {
    if let Ok(mut audit) = shared.audit.lock() {
        audit.record(tool, scope, allowed);
    }
}

/// `tools/list` enriched with description + inputSchema from the shared AI
/// spec (`crate::ai::spec` parses `shared/ai-spec/tools.json` via
/// `include_str!` — from `src-tauri/src/mcp_server.rs` the path would be
/// `../../shared/ai-spec/tools.json`; reusing the spec module avoids a
/// second parse). Friday extensions are kept.
fn tools_list_body(cfg: &ServerConfigData) -> Vec<Value> {
    let specs = crate::ai::spec::tool_specs();
    crate::mcp::TOOL_DEFS
        .iter()
        .filter(|def| authorize_tool(&cfg.mcp, def.name).is_ok())
        .map(|def| {
            let spec = specs.iter().find(|s| s.name == def.name);
            let (description, schema) = match spec {
                Some(s) => (
                    s.description.clone(),
                    if s.parameters.is_object() {
                        s.parameters.clone()
                    } else {
                        json!({ "type": "object", "properties": {} })
                    },
                ),
                None => (String::new(), json!({ "type": "object", "properties": {} })),
            };
            json!({
                "name": def.name,
                "description": description,
                "inputSchema": schema,
                "annotations": {
                    "readOnlyHint": !def.write,
                    "destructiveHint": def.write,
                },
                "x-friday-pack": def.pack,
                "x-friday-scopes": def.scopes.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
            })
        })
        .collect()
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

fn err<T>(msg: impl Into<String>) -> Result<T, String> {
    Err(msg.into())
}

async fn resolve_person_id(ctx: &DispatchCtx, cfg: &ServerConfigData) -> Result<i64, String> {
    if cfg.person_id != 0 {
        return Ok(cfg.person_id);
    }
    if let Some(client) = &ctx.client {
        let c = client.lock().await;
        if let Some(pid) = c.token_set.as_ref().and_then(|t| t.person_id) {
            return Ok(pid);
        }
    }
    err("Geen person_id bekend (niet ingelogd of niet geconfigureerd).")
}

fn require_client(ctx: &DispatchCtx) -> Result<&SharedClient, String> {
    ctx.client
        .as_ref()
        .ok_or_else(|| "Magister-client niet beschikbaar (geen app-state).".to_string())
}

fn sarg<'a>(args: &'a Value, key: &str) -> &'a str {
    args.get(key).and_then(|v| v.as_str()).unwrap_or("")
}

fn iarg(args: &Value, key: &str) -> Option<i64> {
    args.get(key).and_then(|v| v.as_i64()).or_else(|| {
        args.get(key)
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse().ok())
    })
}

fn date10(s: &str) -> &str {
    if s.len() >= 10 {
        &s[0..10]
    } else {
        s
    }
}

fn default_window() -> (String, String) {
    let win = crate::ai::time::context_window(&crate::ai::time::today_amsterdam());
    (win.start, win.end)
}

/// Remove `Beoordeling` keys (assignment grade verdicts) from raw JSON echoes.
fn strip_beoordeling(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|k, _| !k.eq_ignore_ascii_case("beoordeling"));
            for v in map.values_mut() {
                strip_beoordeling(v);
            }
        }
        Value::Array(arr) => {
            for v in arr.iter_mut() {
                strip_beoordeling(v);
            }
        }
        _ => {}
    }
}

async fn dispatch_tool(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    // Defensive write gate (authorization already ran in the RPC layer).
    if let Some(def) = tool_def(name) {
        if def.write && !cfg.mcp.allow_write() {
            return err("Schrijftoegang is uitgeschakeld voor deze MCP-server.");
        }
    }
    match name {
        // ── Server/connection info (no extra scope) ──
        "get_server_info" => dispatch_server_info(ctx, cfg).await,
        // ── Calendar list, grades, schoolyears, assignments/absences and search tools
        //    share the in-app AI executor (slim_calendar_item + meta + pagination +
        //    hidden-grade filter via opened_grade_ids). ──
        "get_calendar_events"
        | "get_grades"
        | "get_schoolyears"
        | "get_assignments"
        | "get_absences"
        | "search_everything"
        | "search_calendar"
        | "search_grades"
        | "search_messages" => {
            let prepared = prepare_ai_tool_args(ctx, cfg, name, args).await?;
            dispatch_via_ai_tool(ctx, cfg, name, prepared).await
        }
        "get_day_overview"
        | "get_week_overview"
        | "find_upcoming_tests"
        | "get_unfinished_homework"
        | "list_subjects"
        | "list_teachers" => dispatch_overview_tool(ctx, cfg, name, args).await,
        // ── Notes (desktop ai_notes.json via the managed state) ──
        "read_notes" => Ok(crate::commands::ai_notes::ai_read_notes(ctx.notes()?).await),
        "append_note" => {
            let text = sarg(args, "text").trim();
            if text.is_empty() {
                return err("Geen tekst opgegeven om te onthouden.");
            }
            let section = args
                .get("section")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let data =
                crate::commands::ai_notes::ai_append_note(ctx.notes()?, section, text.to_string())
                    .await?;
            ctx.emit_notes_changed(&data);
            Ok(data)
        }
        "edit_note" => {
            let data = crate::commands::ai_notes::ai_edit_note(
                ctx.notes()?,
                sarg(args, "old_text").to_string(),
                sarg(args, "new_text").to_string(),
            )
            .await?;
            ctx.emit_notes_changed(&data);
            Ok(data)
        }
        "replace_notes" => {
            let rev = args
                .get("expected_revision")
                .and_then(|v| v.as_u64())
                .unwrap_or(u64::MAX);
            let data = crate::commands::ai_notes::ai_replace_notes(
                ctx.notes()?,
                sarg(args, "content").to_string(),
                rev,
            )
            .await?;
            ctx.emit_notes_changed(&data);
            Ok(data)
        }
        // ── AI schedule / plan ──
        "get_ai_schedule"
        | "create_ai_schedule_item"
        | "update_ai_schedule_item"
        | "complete_ai_schedule_item"
        | "dismiss_ai_schedule_item"
        | "delete_ai_schedule_item"
        | "move_ai_schedule_item"
        | "set_homework_duration"
        | "run_update_ai_schedule"
        | "get_plan_settings"
        | "get_free_slots"
        | "undo_last_ai_plan_change" => dispatch_schedule_tool(ctx, cfg, name, args).await,
        // ── Writes with real Magister side effects (commands/*.rs paths) ──
        "create_calendar_event" => dispatch_create_calendar_event(ctx, cfg, args).await,
        "update_calendar_event"
        | "delete_calendar_event"
        | "delete_calendar_events"
        | "undo_last_calendar_change" => dispatch_calendar_write(ctx, cfg, name, args).await,
        "send_message" => dispatch_send_message(ctx, args).await,
        "mark_messages_read" => dispatch_mark_messages_read(ctx, args).await,
        // ── Tools whose canonical Rust implementation is the AI executor ──
        "list_files" | "read_attachment_text" | "download_file" => {
            dispatch_via_ai_tool(ctx, cfg, name, args.clone()).await
        }
        "calculate_grade_scenario" => {
            let args = preprocess_scenario_grades(ctx, cfg, args).await?;
            dispatch_via_ai_tool(ctx, cfg, name, args).await
        }
        _ => dispatch_magister_read(ctx, cfg, name, args).await,
    }
}

/// Delegate to `ai::tools::execute_tool` under the locked client. The pending
/// store is throwaway here: write tools that would stage a pending action
/// (`send_message`, `mark_messages_read`, `create_calendar_event` and the
/// calendar update/delete/undo tools) are intercepted before this point and
/// execute for real after MCP authorization.
async fn dispatch_via_ai_tool(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    name: &str,
    args: Value,
) -> Result<Value, String> {
    let client = require_client(ctx)?.clone();
    let person_id = resolve_person_id(ctx, cfg).await?;
    let pending: crate::ai::tools::PendingActionStore = std::sync::Mutex::new(HashMap::new());
    let mut c = client.lock().await;
    if c.token_set.is_none() {
        return err("Niet geauthentiseerd bij Magister.");
    }
    let result = crate::ai::tools::execute_tool_with_opened_grades(
        &mut c,
        name,
        &args,
        person_id,
        &pending,
        &cfg.opened_grade_ids,
    )
    .await;
    if result.success {
        Ok(result.data)
    } else {
        Err(result
            .error
            .unwrap_or_else(|| "Tool-aanroep mislukt.".to_string()))
    }
}

/// Search and overview tools run through the shared AI executor with the
/// token's scopes applied per source (outside scopes are skipped and listed
/// in `searched.skipped`), plus the desktop notes content for search_everything.
async fn prepare_ai_tool_args(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    if name != "search_everything" {
        return Ok(args.clone());
    }
    let source_scope = |source: &str| -> Option<Scope> {
        match source {
            "calendar" => Some(Scope::Agenda),
            "assignments" => Some(Scope::Huiswerk),
            "grades" => Some(Scope::Cijfers),
            "messages" => Some(Scope::Berichten),
            "notes" => Some(Scope::Notities),
            "studiewijzers" | "bronnen" | "leermiddelen" => Some(Scope::Info),
            _ => None,
        }
    };
    let all_sources = [
        "calendar",
        "assignments",
        "grades",
        "messages",
        "notes",
        "studiewijzers",
        "bronnen",
        "leermiddelen",
    ];
    let requested: Vec<String> = match args.get("scopes").and_then(|v| v.as_array()) {
        Some(arr) => arr
            .iter()
            .filter_map(|v| v.as_str())
            .map(str::to_string)
            .filter(|s| all_sources.contains(&s.as_str()))
            .collect(),
        None => all_sources.iter().map(|s| s.to_string()).collect(),
    };
    let mut allowed = Vec::new();
    let mut skipped = Vec::new();
    for source in requested {
        match source_scope(&source) {
            Some(scope) if !cfg.mcp.has_scope(scope) => skipped.push(json!({
                "source": source,
                "reason": format!("geen token-scope '{}'", scope.as_str()),
            })),
            _ => allowed.push(source),
        }
    }
    let mut out = args.as_object().cloned().unwrap_or_default();
    out.insert("scopes".to_string(), json!(allowed));
    out.insert("_skipped_sources".to_string(), Value::Array(skipped));
    if allowed.iter().any(|s| s == "notes") {
        if let Ok(notes) = ctx.notes() {
            let snapshot = crate::commands::ai_notes::ai_read_notes(notes).await;
            if let Some(content) = snapshot.get("content").and_then(|v| v.as_str()) {
                out.insert(
                    "_notes_content".to_string(),
                    Value::String(content.to_string()),
                );
            }
            if let Some(updated) = snapshot.get("updated_at").and_then(|v| v.as_str()) {
                out.insert(
                    "_notes_updated_at".to_string(),
                    Value::String(updated.to_string()),
                );
            }
        }
    }
    Ok(Value::Object(out))
}

async fn dispatch_overview_tool(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let client = require_client(ctx)?.clone();
    let person_id = resolve_person_id(ctx, cfg).await?;
    let schedule_items: Vec<crate::models::ai_schedule::AiScheduleItem> = match &ctx.schedule {
        Some(schedule) => schedule.items.read().await.clone(),
        None => Vec::new(),
    };
    let mut c = client.lock().await;
    if c.token_set.is_none() {
        return err("Niet geauthentiseerd bij Magister.");
    }
    let result = crate::ai::tools::execute_overview_tool(
        &mut c,
        name,
        args,
        person_id,
        &schedule_items,
        &crate::ai::schedule::ScheduleSettings::default(),
        Some(&cfg.opened_grade_ids),
    )
    .await;
    if result.success {
        Ok(result.data)
    } else {
        Err(result
            .error
            .unwrap_or_else(|| "Tool-aanroep mislukt.".to_string()))
    }
}

/// `get_server_info`: time/zone, person, current school year, granted scopes,
/// write posture, tool count and server limits. Best-effort Magister lookups
/// degrade to nulls when offline/unauthenticated.
async fn dispatch_server_info(ctx: &DispatchCtx, cfg: &ServerConfigData) -> Result<Value, String> {
    let now = crate::ai::time::now_amsterdam();
    let iso = now.iso.clone();
    let utc_offset = now.utc_offset.clone();
    let pid = match resolve_person_id(ctx, cfg).await {
        Ok(p) => p,
        Err(_) => cfg.person_id,
    };
    let mut person = crate::ai::tools::person_from_profile(pid, None);
    let mut current_schoolyear = Value::Null;
    if pid != 0 {
        if let Some(client) = &ctx.client {
            if let Ok(profile) =
                crate::client::get_with_shared(client, &format!("personen/{}", pid)).await
            {
                person = crate::ai::tools::person_from_profile(pid, Some(&profile));
            }
            let today = crate::ai::time::today_amsterdam();
            if let Ok(data) = crate::client::get_with_shared(
                client,
                &format!(
                    "leerlingen/{}/aanmeldingen?begin=2013-01-01&einde={}",
                    pid, today
                ),
            )
            .await
            {
                current_schoolyear = crate::ai::tools::pick_current_schoolyear(&data, &today);
            }
        }
    }
    Ok(json!({
        "app_version": env!("CARGO_PKG_VERSION"),
        "tz": now.tz,
        "now": iso,
        "utc_offset": utc_offset,
        "person": person,
        "current_schoolyear": current_schoolyear,
        "scopes_granted": cfg.mcp.scopes().iter().map(|s| s.as_str()).collect::<Vec<_>>(),
        "write_enabled": cfg.mcp.allow_write(),
        "tool_count": crate::mcp::TOOL_DEFS.len(),
        "limits": crate::ai::tools::server_limits(),
    }))
}

/// For `calculate_grade_scenario` without an explicit `grades` array, resolve
/// the subject's *revealed* grades first (hidden-grade filter) and inject
/// them, so the executor never averages over unrevealed grades.
async fn preprocess_scenario_grades(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    args: &Value,
) -> Result<Value, String> {
    if args.get("grades").is_some() {
        return Ok(args.clone());
    }
    let schoolyear_id = iarg(args, "schoolyear_id").unwrap_or(0);
    let subject = sarg(args, "subject").trim().to_string();
    if schoolyear_id == 0 || subject.is_empty() {
        return Ok(args.clone()); // executor will produce the guidance error
    }
    let client = require_client(ctx)?.clone();
    let person_id = resolve_person_id(ctx, cfg).await?;
    let peildatum = date10(sarg(args, "peildatum"));
    let peildatum = if peildatum.is_empty() {
        crate::ai::time::today_amsterdam()
    } else {
        peildatum.to_string()
    };
    let path = format!(
        "personen/{}/aanmeldingen/{}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum={}",
        person_id, schoolyear_id, peildatum
    );
    let data = crate::client::get_with_shared(&client, &path)
        .await
        .map_err(|e| e.to_string())?;
    let vakken = data
        .get("CijferVakken")
        .or_else(|| {
            data.get("CijferOverzicht")
                .and_then(|c| c.get("CijferVakken"))
        })
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let subject_lc = subject.to_lowercase();
    let named = |vak: &Value| -> String {
        vak.get("Vak")
            .and_then(|v| v.get("Omschrijving").or_else(|| v.get("Afkorting")))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let vak = vakken
        .iter()
        .find(|v| named(v).to_lowercase().contains(&subject_lc))
        .cloned();
    let mut grades = Vec::new();
    if let Some(vak) = vak {
        let cijfers = vak
            .get("Cijfers")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        for c in crate::mcp::filter_hidden_grades_json(&cijfers, &cfg.opened_grade_ids) {
            if c.get("TeltMee").and_then(|v| v.as_bool()) == Some(false) {
                continue;
            }
            let Some(val) = crate::ai::grade_calc::parse_dutch_grade(
                c.get("CijferStr").and_then(|v| v.as_str()).unwrap_or(""),
            ) else {
                continue;
            };
            let weight = c.get("Weging").and_then(|v| v.as_f64()).unwrap_or(1.0);
            grades.push(json!({ "value": val, "weight": weight }));
        }
    }
    let mut out = args.as_object().cloned().unwrap_or_default();
    out.insert("grades".to_string(), Value::Array(grades));
    Ok(Value::Object(out))
}

// ─── Writes (commands/*.rs semantics) ────────────────────────────────────────

async fn dispatch_create_calendar_event(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    args: &Value,
) -> Result<Value, String> {
    let start_raw = sarg(args, "start").trim();
    let einde_raw = sarg(args, "einde").trim();
    let omschrijving = sarg(args, "omschrijving").trim().to_string();
    if start_raw.is_empty() || einde_raw.is_empty() || omschrijving.is_empty() {
        return err("Start, einde en omschrijving zijn verplicht.");
    }
    let start = crate::ai::time::to_amsterdam_iso(start_raw)?;
    let einde = crate::ai::time::to_amsterdam_iso(einde_raw)?;
    let client = require_client(ctx)?.clone();
    let person_id = resolve_person_id(ctx, cfg).await?;
    let clean = |k: &str| -> Option<String> {
        args.get(k)
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let inhoud = clean("inhoud");
    // InfoType coherence rule from commands/calendar.rs (live-probed).
    let info_type = if inhoud.is_some() { 6 } else { 0 };
    let body = serde_json::to_value(crate::models::calendar::CreateCalendarEvent {
        start,
        einde,
        duurt_hele_dag: args
            .get("duurt_hele_dag")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        omschrijving: omschrijving.clone(),
        lokatie: clean("lokatie"),
        inhoud,
        event_type: 1,
        status: 2,
        info_type,
    })
    .map_err(|e| e.to_string())?;
    let mut c = client.lock().await;
    c.post(&format!("personen/{}/afspraken", person_id), &body)
        .await
        .map_err(|e| e.to_string())?;
    Ok(json!({ "status": "aangemaakt", "omschrijving": omschrijving }))
}

async fn dispatch_calendar_write(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let client = require_client(ctx)?.clone();
    let person_id = resolve_person_id(ctx, cfg).await?;
    let mut c = client.lock().await;
    if c.token_set.is_none() {
        return err("Niet geauthenticeerd bij Magister.");
    }
    match name {
        "update_calendar_event" => {
            crate::ai::tools::calendar_update_direct(&mut c, person_id, args).await
        }
        "delete_calendar_event" => {
            crate::ai::tools::calendar_delete_direct(&mut c, person_id, args).await
        }
        "delete_calendar_events" => {
            crate::ai::tools::calendar_bulk_delete_direct(&mut c, person_id, args).await
        }
        "undo_last_calendar_change" => {
            crate::ai::tools::calendar_undo_direct(&mut c, person_id).await
        }
        _ => err(format!("Onbekende agendawrite: {}", name)),
    }
}

async fn dispatch_send_message(ctx: &DispatchCtx, args: &Value) -> Result<Value, String> {
    let subject = sarg(args, "subject").trim().to_string();
    let body_text = sarg(args, "body").to_string();
    if subject.is_empty() || body_text.trim().is_empty() {
        return err("Bericht ontbreekt: onderwerp en inhoud zijn verplicht.");
    }
    let mut ids: Vec<i64> = Vec::new();
    if let Some(arr) = args.get("recipients").and_then(|v| v.as_array()) {
        for r in arr {
            if let Some(id) = r.as_i64() {
                ids.push(id);
            } else if let Some(id) = r
                .get("id")
                .and_then(|v| v.as_i64())
                .or_else(|| r.get("Id").and_then(|v| v.as_i64()))
            {
                ids.push(id);
            }
        }
    }
    if ids.is_empty() {
        return err("Minstens één ontvanger is verplicht.");
    }
    let client = require_client(ctx)?.clone();
    let to_refs = |ids: &[i64]| -> Vec<crate::models::messages::ContactRef> {
        ids.iter()
            .map(|id| crate::models::messages::ContactRef {
                id: *id,
                ref_type: "persoon".to_string(),
            })
            .collect()
    };
    let request = crate::models::messages::SendMessageRequest {
        ontvangers: to_refs(&ids),
        kopie_ontvangers: Vec::new(),
        blinde_kopie_ontvangers: Vec::new(),
        heeft_prioriteit: false,
        inhoud: body_text,
        onderwerp: subject.clone(),
        verzend_optie: "standaard".to_string(),
        gerelateerd_bericht_id: None,
        bijlagen: Vec::new(),
    };
    let body = serde_json::to_value(&request).map_err(|e| e.to_string())?;
    let mut c = client.lock().await;
    c.post("berichten/berichten", &body)
        .await
        .map_err(|e| e.to_string())?;
    Ok(json!({ "status": "verzonden", "subject": subject, "recipients": ids.len() }))
}

async fn dispatch_mark_messages_read(ctx: &DispatchCtx, args: &Value) -> Result<Value, String> {
    let mut ids: Vec<i64> = Vec::new();
    if let Some(arr) = args.get("message_ids").and_then(|v| v.as_array()) {
        for v in arr {
            if let Some(id) = v.as_i64() {
                ids.push(id);
            } else if let Some(id) = v
                .get("id")
                .and_then(|x| x.as_i64())
                .or_else(|| v.get("message_id").and_then(|x| x.as_i64()))
            {
                ids.push(id);
            }
        }
    }
    if ids.is_empty() {
        return err("Geen geldige bericht-ID's opgegeven.");
    }
    let client = require_client(ctx)?.clone();
    let body = json!({
        "berichten": ids.iter().map(|id| json!({
            "berichtId": id,
            "operations": [{ "op": "replace", "path": "/IsGelezen", "value": true }],
        })).collect::<Vec<_>>(),
    });
    let mut c = client.lock().await;
    c.patch("berichten/berichten", &body)
        .await
        .map_err(|e| e.to_string())?;
    Ok(json!({ "status": "gemarkeerd", "aantal": ids.len() }))
}

// ─── Magister reads (typed command DTOs via get_with_shared) ────────────────

fn parse_grades_value(data: &Value) -> Result<Vec<crate::models::grades::Grade>, String> {
    use crate::models::grades::GradesResponse;
    if let Some(arr) = data["Items"]
        .as_array()
        .or_else(|| data["items"].as_array())
    {
        return serde_json::from_value(Value::Array(arr.clone())).map_err(|e| e.to_string());
    }
    if let Some(arr) = data.as_array() {
        return serde_json::from_value(Value::Array(arr.clone())).map_err(|e| e.to_string());
    }
    let vakken = data["CijferVakken"]
        .as_array()
        .or_else(|| data["CijferOverzicht"]["CijferVakken"].as_array());
    if let Some(vakken) = vakken {
        let mut all = Vec::new();
        for vak in vakken {
            if let Some(cijfers) = vak["Cijfers"].as_array() {
                for c in cijfers {
                    if let Ok(g) = serde_json::from_value::<crate::models::grades::Grade>(c.clone())
                    {
                        all.push(g);
                    }
                }
            }
        }
        return Ok(all);
    }
    serde_json::from_value::<GradesResponse>(data.clone())
        .map(|r| r.items)
        .map_err(|e| e.to_string())
}

fn paginate_value(items: Value, args: &Value) -> Value {
    if args.get("offset").is_none() && args.get("limit").is_none() {
        return items;
    }
    let offset = iarg(args, "offset").unwrap_or(0).max(0) as usize;
    let limit = iarg(args, "limit").unwrap_or(200).clamp(1, 200) as usize;
    let arr = items.as_array().cloned().unwrap_or_default();
    let total = arr.len();
    let page: Vec<Value> = arr.into_iter().skip(offset).take(limit).collect();
    let count = page.len();
    json!({ "items": page, "count": count, "total": total })
}

async fn dispatch_magister_read(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let client = require_client(ctx)?.clone();
    let person_id = resolve_person_id(ctx, cfg).await?;
    let get = |path: String| {
        let client = client.clone();
        async move {
            crate::client::get_with_shared(&client, &path)
                .await
                .map_err(|e| e.to_string())
        }
    };
    match name {
        "get_calendar_event_detail" => {
            let id = iarg(args, "id")
                .or_else(|| iarg(args, "event_id"))
                .unwrap_or(0);
            if id == 0 {
                return err("Geen geldig agenda-item ID opgegeven.");
            }
            let data = get(format!("personen/{}/afspraken/{}", person_id, id)).await?;
            let mut event: crate::models::calendar::CalendarEvent =
                serde_json::from_value(data).map_err(|e| e.to_string())?;
            event.self_url = Some(format!("personen/{}/afspraken/{}", person_id, id));
            let mut value = serde_json::to_value(&event).map_err(|e| e.to_string())?;
            let start_iso = crate::ai::tools::normalize_magister_event_time(&event.start);
            let end_iso = crate::ai::tools::normalize_magister_event_time(&event.einde);
            if let Some(obj) = value.as_object_mut() {
                if !start_iso.is_empty() {
                    obj.insert("start".to_string(), Value::String(start_iso.clone()));
                    obj.insert("Start".to_string(), Value::String(start_iso.clone()));
                    if let Some(date) = start_iso.get(0..10) {
                        obj.insert("date".to_string(), Value::String(date.to_string()));
                    }
                }
                if !end_iso.is_empty() {
                    obj.insert("end".to_string(), Value::String(end_iso.clone()));
                    obj.insert("Einde".to_string(), Value::String(end_iso));
                }
            }
            Ok(value)
        }
        "get_grades" => {
            let top = iarg(args, "top").unwrap_or(10).clamp(1, 20);
            let data = get(format!(
                "personen/{}/cijfers/laatste?top={}&skip=0",
                person_id, top
            ))
            .await?;
            let items = parse_grades_value(&data)?;
            let kept = filter_hidden_grades(&items, &cfg.opened_grade_ids);
            serde_json::to_value(&kept).map_err(|e| e.to_string())
        }
        "get_full_grade_overview" => {
            let schoolyear_id = iarg(args, "schoolyear_id").unwrap_or(0);
            if schoolyear_id == 0 {
                return err("schoolyear_id is verplicht (zie get_schoolyears).");
            }
            let einde = date10(sarg(args, "einde"));
            let peildatum = if einde.is_empty() {
                crate::ai::time::today_amsterdam()
            } else {
                einde.to_string()
            };
            let path = format!(
                "personen/{}/aanmeldingen/{}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum={}",
                person_id, schoolyear_id, peildatum
            );
            let data = get(path).await?;
            let vakken = data
                .get("CijferVakken")
                .or_else(|| {
                    data.get("CijferOverzicht")
                        .and_then(|c| c.get("CijferVakken"))
                })
                .and_then(|v| v.as_array())
                .cloned();
            match vakken {
                Some(vakken) => {
                    let out: Vec<Value> = vakken
                        .iter()
                        .map(|vak| {
                            let cijfers = vak
                                .get("Cijfers")
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            let kept = crate::mcp::filter_hidden_grades_json(
                                &cijfers,
                                &cfg.opened_grade_ids,
                            );
                            // Gemiddelde is dropped: derived from possibly
                            // hidden grades (see mcp/filter.rs).
                            json!({
                                "vak": vak.get("Vak").and_then(|v| v.get("Omschrijving"))
                                    .or_else(|| vak.get("Vak").and_then(|v| v.get("Afkorting"))),
                                "cijfers": kept,
                            })
                        })
                        .collect();
                    let count = out.len();
                    Ok(json!({ "vakken": out, "count": count, "peildatum": peildatum }))
                }
                None => {
                    let items = parse_grades_value(&data)?;
                    let kept = filter_hidden_grades(&items, &cfg.opened_grade_ids);
                    Ok(
                        json!({ "items": serde_json::to_value(&kept).unwrap_or(Value::Null), "peildatum": peildatum }),
                    )
                }
            }
        }
        "get_schoolyears" => {
            let (start, end) = (sarg(args, "start"), sarg(args, "end"));
            let path = if !start.is_empty() && !end.is_empty() {
                format!(
                    "leerlingen/{}/aanmeldingen?begin={}&einde={}",
                    person_id,
                    date10(start),
                    date10(end)
                )
            } else {
                format!("leerlingen/{}/aanmeldingen/", person_id)
            };
            let data = get(path).await?;
            let items: Vec<crate::models::schoolyears::Schoolyear> = data["Items"]
                .as_array()
                .or_else(|| data["items"].as_array())
                .map(|a| serde_json::from_value(Value::Array(a.clone())))
                .or_else(|| {
                    data.as_array()
                        .map(|a| serde_json::from_value(Value::Array(a.clone())))
                })
                .unwrap_or_else(|| {
                    serde_json::from_value::<crate::models::schoolyears::SchoolyearsResponse>(
                        data.clone(),
                    )
                    .map(|r| r.items)
                })
                .map_err(|e| e.to_string())?;
            serde_json::to_value(&items).map_err(|e| e.to_string())
        }
        "get_assignments" => {
            let (def_start, def_end) = default_window();
            let start_s = sarg(args, "start");
            let end_s = sarg(args, "end");
            let start = if start_s.is_empty() {
                &def_start
            } else {
                start_s
            };
            let end = if end_s.is_empty() { &def_end } else { end_s };
            let raw = crate::commands::assignments::fetch_assignment_items(
                &client, person_id, start, end,
            )
            .await
            .map_err(|e| e.to_string())?;
            let mut parsed: Vec<crate::models::assignments::Assignment> = Vec::new();
            for v in raw {
                parsed.push(serde_json::from_value(v).map_err(|e| e.to_string())?);
            }
            let mut value = serde_json::to_value(&parsed).map_err(|e| e.to_string())?;
            strip_beoordeling(&mut value);
            Ok(paginate_value(value, args))
        }
        "get_assignment_detail" => {
            let id = iarg(args, "assignment_id").unwrap_or(0);
            if id == 0 {
                return err("Geen geldig opdracht-ID opgegeven.");
            }
            let data = get(format!("personen/{}/opdrachten/{}", person_id, id)).await?;
            let parsed: crate::models::assignments::Assignment =
                serde_json::from_value(data).map_err(|e| e.to_string())?;
            let mut value = serde_json::to_value(&parsed).map_err(|e| e.to_string())?;
            strip_beoordeling(&mut value);
            Ok(value)
        }
        "get_messages" => {
            let folders_data = get("berichten/mappen/alle".to_string()).await?;
            let folders = folders_data
                .get("Items")
                .or_else(|| folders_data.get("items"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if folders.is_empty() {
                return err("Geen mappen gevonden.");
            }
            let folder_arg = sarg(args, "folder").trim().to_string();
            let folder = if !folder_arg.is_empty() {
                folders
                    .iter()
                    .find(|f| {
                        f.get("Naam")
                            .or_else(|| f.get("naam"))
                            .and_then(|v| v.as_str())
                            .map(|n| n.eq_ignore_ascii_case(&folder_arg))
                            .unwrap_or(false)
                    })
                    .cloned()
                    .or_else(|| folders.first().cloned())
            } else {
                folders.first().cloned()
            }
            .ok_or_else(|| "Geen map gevonden.".to_string())?;
            let link = folder
                .get("Links")
                .and_then(|l| l.as_array())
                .and_then(|a| a.first())
                .and_then(|l| l.get("Href").or_else(|| l.get("href")))
                .and_then(|v| v.as_str())
                .or_else(|| {
                    folder
                        .get("links")
                        .and_then(|l| l.get("berichten"))
                        .and_then(|b| b.get("href"))
                        .and_then(|v| v.as_str())
                })
                .or_else(|| {
                    folder
                        .get("Links")
                        .and_then(|l| l.get("berichten"))
                        .and_then(|b| b.get("href"))
                        .and_then(|v| v.as_str())
                })
                .unwrap_or("")
                .to_string();
            let link = if link.is_empty() {
                let fid = folder
                    .get("Id")
                    .or_else(|| folder.get("id"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                if fid != 0 {
                    format!("berichten/mappen/{}/berichten", fid)
                } else {
                    link
                }
            } else {
                link.trim_start_matches("/api/").to_string()
            };
            let top = iarg(args, "top").unwrap_or(10).clamp(1, 100);
            let path = format!("{}?top={}&skip=0", link.trim_start_matches('/'), top);
            let data = get(path).await?;
            let resp: crate::models::messages::MessagesResponse =
                serde_json::from_value(data).map_err(|e| e.to_string())?;
            serde_json::to_value(&resp.items.unwrap_or_default()).map_err(|e| e.to_string())
        }
        "get_message_content" => {
            let id = iarg(args, "message_id").unwrap_or(0);
            if id == 0 {
                return err("Geen geldig bericht-ID opgegeven.");
            }
            let data = get(format!("berichten/{}", id)).await?;
            match serde_json::from_value::<crate::models::messages::Bericht>(data.clone()) {
                Ok(parsed) => serde_json::to_value(&parsed).map_err(|e| e.to_string()),
                Err(_) => Ok(data),
            }
        }
        "get_absences" => {
            let (def_start, def_end) = default_window();
            let start_s = sarg(args, "start");
            let end_s = sarg(args, "end");
            let start = date10(if start_s.is_empty() {
                def_start.as_str()
            } else {
                start_s
            });
            let end = date10(if end_s.is_empty() {
                def_end.as_str()
            } else {
                end_s
            });
            let data = get(format!(
                "personen/{}/absenties?van={}&tot={}",
                person_id, start, end
            ))
            .await?;
            let resp: crate::models::calendar::AbsencesResponse =
                serde_json::from_value(data).map_err(|e| e.to_string())?;
            serde_json::to_value(&resp.items).map_err(|e| e.to_string())
        }
        "get_studiewijzers" => {
            let now = crate::ai::time::today_amsterdam();
            let sw = get(format!(
                "leerlingen/{}/studiewijzers?peildatum={}",
                person_id, now
            ))
            .await;
            let proj = get(format!(
                "leerlingen/{}/projecten?peildatum={}",
                person_id, now
            ))
            .await;
            let mut all: Vec<Value> = Vec::new();
            for res in [sw, proj] {
                if let Ok(data) = res {
                    if let Ok(parsed) = serde_json::from_value::<
                        crate::models::studiewijzers::StudiewijzersResponse,
                    >(data)
                    {
                        all.extend(
                            serde_json::to_value(&parsed.items)
                                .unwrap_or(Value::Null)
                                .as_array()
                                .cloned()
                                .unwrap_or_default(),
                        );
                    }
                }
            }
            Ok(Value::Array(all))
        }
        "get_activities" => {
            let data = get(format!("personen/{}/activiteiten", person_id)).await?;
            let resp: crate::models::activities::ActivitiesResponse =
                serde_json::from_value(data).map_err(|e| e.to_string())?;
            serde_json::to_value(&resp.items).map_err(|e| e.to_string())
        }
        "get_bronnen" => {
            let data = get(format!("personen/{}/bronnen?soort=0", person_id)).await?;
            let resp: crate::models::bronnen::ExternalBronSourcesResponse =
                serde_json::from_value(data).map_err(|e| e.to_string())?;
            serde_json::to_value(&resp.items).map_err(|e| e.to_string())
        }
        "get_leermiddelen" => {
            let data = get(format!("personen/{}/lesmateriaal", person_id)).await?;
            let resp: crate::models::leermiddelen::LeermiddelenResponse =
                serde_json::from_value(data).map_err(|e| e.to_string())?;
            serde_json::to_value(&resp.items).map_err(|e| e.to_string())
        }
        "get_profile_info" => {
            let data = get(format!("personen/{}/profiel", person_id)).await?;
            let parsed: crate::models::account::ProfileInfo =
                serde_json::from_value(data).map_err(|e| e.to_string())?;
            serde_json::to_value(&parsed).map_err(|e| e.to_string())
        }
        "get_today_summary" => dispatch_today_summary(ctx, cfg, person_id).await,
        _ => err(format!("Onbekende tool: {}", name)),
    }
}

async fn dispatch_today_summary(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    person_id: i64,
) -> Result<Value, String> {
    let client = require_client(ctx)?.clone();
    let today = crate::ai::time::today_amsterdam();
    let next_week = crate::ai::time::add_days(&today, 7);
    let mut summary = serde_json::Map::new();

    // Date-only tot is end-of-day inclusive on Magister's side, so
    // tot=tomorrow would leak tomorrow's lessons into "today". Bound the
    // window explicitly to today 00:00–23:59 local.
    let day_start = format!("{today}T00:00:00");
    let day_end = format!("{today}T23:59:59");
    if let Ok(data) = crate::client::get_with_shared(
        &client,
        &format!(
            "personen/{}/afspraken?tot={}&van={}",
            person_id, day_end, day_start
        ),
    )
    .await
    {
        if let Some(arr) = data.get("Items").and_then(|v| v.as_array()).cloned() {
            // Magister's van/tot range is week-granular (the app filters by
            // day client-side too): keep only items starting today.
            // Start is UTC ("...Z"); the UTC date prefix matches the
            // Amsterdam date except for late-evening edge cases.
            let mut kept: Vec<Value> = arr
                .into_iter()
                .filter(|i| i.get("Omschrijving").and_then(|v| v.as_str()) != Some("Friday Sync"))
                .filter(|i| {
                    i.get("Start")
                        .and_then(|v| v.as_str())
                        .and_then(crate::ai::time::magister_time_to_amsterdam_iso)
                        .map(|iso| iso.starts_with(&today))
                        .unwrap_or(false)
                })
                .collect();
            for item in &mut kept {
                crate::ai::tools::normalize_event_times_in_place(item);
            }
            summary.insert("vandaag_lessen".to_string(), Value::Array(kept));
        }
    }
    if let Ok(data) = crate::client::get_with_shared(
        &client,
        &format!("personen/{}/cijfers/laatste?top=5&skip=0", person_id),
    )
    .await
    {
        if let Ok(items) = parse_grades_value(&data) {
            let kept = filter_hidden_grades(&items, &cfg.opened_grade_ids);
            summary.insert(
                "recente_cijfers".to_string(),
                serde_json::to_value(&kept).unwrap_or(Value::Null),
            );
        }
    }
    if let Ok(raw) =
        crate::commands::assignments::fetch_assignment_items(&client, person_id, &today, &next_week)
            .await
    {
        let mut vals: Vec<Value> = raw.into_iter().take(20).collect();
        for v in &mut vals {
            strip_beoordeling(v);
        }
        summary.insert("aankomende_opdrachten".to_string(), Value::Array(vals));
    }
    if let Ok(folders) = crate::client::get_with_shared(&client, "berichten/mappen/alle").await {
        let unread = folders
            .get("Items")
            .or_else(|| folders.get("items"))
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|f| {
                        f.get("aantalOngelezen")
                            .or_else(|| f.get("AantalOngelezen"))
                            .or_else(|| f.get("aantal_ongelezen"))
                            .and_then(|v| v.as_i64())
                    })
                    .sum::<i64>()
            })
            .unwrap_or(0);
        summary.insert(
            "ongelezen_berichten".to_string(),
            Value::Number(unread.into()),
        );
    }
    if let Ok(data) = crate::client::get_with_shared(
        &client,
        &format!(
            "personen/{}/absenties?tot={}&van={}",
            person_id, day_end, day_start
        ),
    )
    .await
    {
        let items = data.get("Items").cloned().unwrap_or(Value::Array(vec![]));
        summary.insert("vandaag_absenties".to_string(), items);
    }
    Ok(Value::Object(summary))
}

// ─── AI schedule / plan tools ───────────────────────────────────────────────

fn now_local_iso() -> String {
    crate::ai::time::now_amsterdam_wall_iso()
}

fn item_type_from(s: &str, fallback: AiScheduleItemType) -> AiScheduleItemType {
    match s {
        "assignment_work" => AiScheduleItemType::AssignmentWork,
        "study_block" => AiScheduleItemType::StudyBlock,
        "homework_review" => AiScheduleItemType::HomeworkReview,
        "custom" => AiScheduleItemType::Custom,
        "break" => AiScheduleItemType::Break,
        "free_time" => AiScheduleItemType::FreeTime,
        "sleep" => AiScheduleItemType::Sleep,
        _ => fallback,
    }
}

async fn push_undo(
    schedule: &AiScheduleState,
    op: &str,
    item_id: String,
    before: Option<AiScheduleItem>,
    after: Option<AiScheduleItem>,
) {
    if let Ok(mut log) = schedule.undo.lock() {
        log.push(crate::commands::ai_schedule::UndoEntry {
            op: op.to_string(),
            item_id,
            before,
            after,
        });
        while log.len() > crate::commands::ai_schedule::UNDO_LIMIT {
            log.remove(0);
        }
    }
}

async fn day_lessons(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    day: chrono::NaiveDate,
) -> (Vec<crate::models::calendar::CalendarEvent>, bool) {
    let Some(client) = &ctx.client else {
        return (Vec::new(), false);
    };
    let person_id = match resolve_person_id(ctx, cfg).await {
        Ok(p) => p,
        Err(_) => return (Vec::new(), false),
    };
    let day_str = day.format("%Y-%m-%d").to_string();
    match crate::commands::ai_schedule::fetch_magister_events_inner(
        client.clone(),
        person_id,
        &day_str,
        &day_str,
    )
    .await
    {
        Ok(lessons) => (lessons, true),
        Err(_) => (Vec::new(), false),
    }
}

fn lesson_overlap(
    lessons: &[crate::models::calendar::CalendarEvent],
    start: &str,
    end: &str,
) -> Option<String> {
    let s = crate::ai::schedule::iso_to_naive(start)?;
    let e = crate::ai::schedule::iso_to_naive(end)?;
    for ev in lessons {
        if ev.status == 4 || ev.status == 5 {
            continue;
        }
        if let (Some(ls), Some(le)) = (
            crate::ai::schedule::iso_to_naive(&ev.start),
            crate::ai::schedule::iso_to_naive(&ev.einde),
        ) {
            if ls < e && s < le {
                return Some(
                    ev.omschrijving
                        .clone()
                        .filter(|o| !o.trim().is_empty())
                        .unwrap_or_else(|| format!("les {}", ev.id)),
                );
            }
        }
    }
    None
}

fn slot_json(slot: &crate::ai::schedule::FreeSlot) -> Value {
    let start = crate::ai::time::naive_to_amsterdam_iso(slot.start)
        .unwrap_or_else(|_| crate::ai::schedule::naive_to_iso(slot.start));
    let end = crate::ai::time::naive_to_amsterdam_iso(slot.end)
        .unwrap_or_else(|_| crate::ai::schedule::naive_to_iso(slot.end));
    json!({
        "start": start,
        "end": end,
        "minutes": (slot.end - slot.start).num_minutes().max(0),
        "date": slot.start.format("%Y-%m-%d").to_string(),
    })
}

async fn suggest_free_slots(
    schedule: &AiScheduleState,
    lessons: &[crate::models::calendar::CalendarEvent],
    day: chrono::NaiveDate,
    min_minutes: i64,
    count: usize,
) -> Vec<Value> {
    let settings = crate::ai::schedule::ScheduleSettings::default();
    let items = schedule.items.read().await;
    let locked = crate::commands::ai_schedule::locked_items_in_window(&items, day, day);
    drop(items);
    crate::ai::schedule::compute_free_slots(day, day, lessons, &locked, &settings)
        .iter()
        .filter(|s| (s.end - s.start).num_minutes() >= min_minutes)
        .take(count)
        .map(slot_json)
        .collect()
}

async fn dispatch_schedule_tool(
    ctx: &DispatchCtx,
    cfg: &ServerConfigData,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let schedule = ctx.schedule()?;
    match name {
        "get_ai_schedule" => {
            let range = crate::ai::tools::resolve_calendar_range(
                date10(sarg(args, "start")),
                date10(sarg(args, "end")),
                &crate::ai::time::today_amsterdam(),
            )?;
            let s = crate::ai::schedule::iso_to_naive(&format!("{}T00:00:00", range.start))
                .ok_or("Ongeldige start datum")?;
            let e = crate::ai::schedule::iso_to_naive(&format!("{}T23:59:59", range.effective_end))
                .ok_or("Ongeldige eind datum")?;
            let items = schedule.items.read().await;
            let mut filtered: Vec<Value> = items
                .iter()
                .filter(|item| {
                    matches!(
                        (
                            crate::ai::schedule::iso_to_naive(&item.start),
                            crate::ai::schedule::iso_to_naive(&item.end)
                        ),
                        (Some(is), Some(ie)) if ie >= s && is <= e
                    )
                })
                .map(|item| serde_json::to_value(item).unwrap_or(Value::Null))
                .collect();
            filtered.sort_by(|a, b| {
                a.get("start")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .cmp(b.get("start").and_then(|v| v.as_str()).unwrap_or(""))
            });
            let offset = iarg(args, "offset").unwrap_or(0).max(0) as usize;
            let limit = iarg(args, "limit").unwrap_or(60).clamp(1, 200) as usize;
            let total = filtered.len();
            let (page, truncated, next_offset) =
                crate::ai::tools::paginate_slice(&filtered, offset, limit);
            let count = page.len();
            Ok(json!({
                "items": page,
                "count": count,
                "meta": {
                    "requested": { "start": range.start, "end": range.end },
                    "effective": { "start": range.start, "end": range.effective_end },
                    "clamped": range.clamped,
                    "total": total,
                    "truncated": truncated,
                    "next_offset": next_offset,
                },
            }))
        }
        "create_ai_schedule_item" => {
            let title = sarg(args, "title").trim().to_string();
            if title.is_empty() {
                return err("Titel is verplicht.");
            }
            let item_type = item_type_from(sarg(args, "item_type"), AiScheduleItemType::Custom);
            let start = crate::ai::time::to_amsterdam_wall(sarg(args, "start"))?;
            let end = crate::ai::time::to_amsterdam_wall(sarg(args, "end"))?;
            let urgency = iarg(args, "urgency").unwrap_or(3);
            if !(1..=5).contains(&urgency) {
                return err("Urgency moet 1-5 zijn.");
            }
            let now = now_local_iso();
            let estimated = iarg(args, "estimated_minutes").map(|v| v.max(0) as u32);
            let item = AiScheduleItem {
                id: format!(
                    "ai-{}-{}",
                    chrono::Utc::now().timestamp_millis(),
                    rand::RngExt::random::<u32>(&mut rand::rng())
                ),
                title,
                description: args
                    .get("description")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                location: None,
                item_type,
                start: start.clone(),
                end: end.clone(),
                status: AiScheduleStatus::Planned,
                urgency: urgency as u8,
                related_assignment_id: iarg(args, "related_assignment_id"),
                related_calendar_event_id: iarg(args, "related_calendar_event_id"),
                related_subject: args
                    .get("related_subject")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                estimated_minutes: estimated,
                duration_source: estimated.map(|_| DurationSource::AiEstimated),
                source: AiScheduleSource::AiChat,
                created_at: now.clone(),
                updated_at: now,
                completed_at: None,
            };
            let (s, e) = (
                crate::ai::schedule::iso_to_naive(&item.start).ok_or("Ongeldige start datum.")?,
                crate::ai::schedule::iso_to_naive(&item.end).ok_or("Ongeldige eind datum.")?,
            );
            if e <= s {
                return err("Eind moet na start liggen.");
            }
            let plannable = item.item_type != AiScheduleItemType::FreeTime
                && item.item_type != AiScheduleItemType::Sleep;
            if plannable {
                let items = schedule.items.read().await;
                if let Some(conflict) =
                    crate::commands::ai_schedule::find_overlap(&items, &item.start, &item.end, None)
                {
                    return err(format!(
                        "Overlap: er staat al '{}' gepland op dit tijdstip.",
                        conflict
                    ));
                }
            }
            let (lessons, _checked) = day_lessons(ctx, cfg, s.date()).await;
            if plannable {
                if let Some(les) = lesson_overlap(&lessons, &item.start, &item.end) {
                    return err(format!("Overlap met les '{}'.", les));
                }
            }
            let mut items = schedule.items.write().await;
            items.push(item.clone());
            schedule.save(&items);
            drop(items);
            push_undo(
                schedule,
                "create_ai_schedule_item",
                item.id.clone(),
                None,
                Some(item.clone()),
            )
            .await;
            ctx.emit_schedule_changed();
            serde_json::to_value(&item).map_err(|e| e.to_string())
        }
        "update_ai_schedule_item" => {
            let id = sarg(args, "id").to_string();
            if id.is_empty() {
                return err("ID is verplicht.");
            }
            let before = {
                let items = schedule.items.read().await;
                items
                    .iter()
                    .find(|i| i.id == id)
                    .cloned()
                    .ok_or_else(|| format!("Item '{}' niet gevonden.", id))?
            };
            let mut item = before.clone();
            if let Some(v) = args.get("title").and_then(|v| v.as_str()) {
                item.title = v.to_string();
            }
            if let Some(v) = args.get("description").and_then(|v| v.as_str()) {
                item.description = Some(v.to_string());
            }
            if let Some(v) = args.get("item_type").and_then(|v| v.as_str()) {
                item.item_type = item_type_from(v, item.item_type.clone());
            }
            if let Some(v) = args.get("start").and_then(|v| v.as_str()) {
                item.start = crate::ai::time::to_amsterdam_wall(v)?;
            }
            if let Some(v) = args.get("end").and_then(|v| v.as_str()) {
                item.end = crate::ai::time::to_amsterdam_wall(v)?;
            }
            if let Some(v) = iarg(args, "urgency") {
                if !(1..=5).contains(&v) {
                    return err("Urgency moet 1-5 zijn.");
                }
                item.urgency = v as u8;
            }
            if let Some(v) = iarg(args, "estimated_minutes") {
                item.estimated_minutes = Some(v.max(0) as u32);
                item.duration_source = Some(DurationSource::AiEstimated);
            }
            if let Some(v) = args.get("status").and_then(|v| v.as_str()) {
                item.status = match v {
                    "planned" => AiScheduleStatus::Planned,
                    "in_progress" => AiScheduleStatus::InProgress,
                    "completed" => AiScheduleStatus::Completed,
                    "dismissed" => AiScheduleStatus::Dismissed,
                    _ => item.status.clone(),
                };
                if item.status == AiScheduleStatus::Completed && item.completed_at.is_none() {
                    item.completed_at = Some(now_local_iso());
                }
                if item.status != AiScheduleStatus::Completed {
                    item.completed_at = None;
                }
            }
            let (s, e) = (
                crate::ai::schedule::iso_to_naive(&item.start).ok_or("Ongeldige start datum.")?,
                crate::ai::schedule::iso_to_naive(&item.end).ok_or("Ongeldige eind datum.")?,
            );
            if e <= s {
                return err("Eind moet na start liggen.");
            }
            let time_changed = item.start != before.start
                || item.end != before.end
                || item.item_type != before.item_type;
            let plannable = item.item_type != AiScheduleItemType::FreeTime
                && item.item_type != AiScheduleItemType::Sleep
                && item.status != AiScheduleStatus::Completed
                && item.status != AiScheduleStatus::Dismissed;
            if time_changed && plannable {
                {
                    let items = schedule.items.read().await;
                    if let Some(conflict) = crate::commands::ai_schedule::find_overlap(
                        &items,
                        &item.start,
                        &item.end,
                        Some(&id),
                    ) {
                        return err(format!(
                            "Overlap: er staat al '{}' gepland op dit tijdstip.",
                            conflict
                        ));
                    }
                }
                let (lessons, _c) = day_lessons(ctx, cfg, s.date()).await;
                if let Some(les) = lesson_overlap(&lessons, &item.start, &item.end) {
                    return err(format!("Overlap met les '{}'.", les));
                }
            }
            item.updated_at = now_local_iso();
            {
                let mut items = schedule.items.write().await;
                let idx = items
                    .iter()
                    .position(|i| i.id == id)
                    .ok_or_else(|| format!("Item '{}' niet gevonden.", id))?;
                items[idx] = item.clone();
                schedule.save(&items);
            }
            push_undo(
                schedule,
                "update_ai_schedule_item",
                id.clone(),
                Some(before),
                Some(item.clone()),
            )
            .await;
            ctx.emit_schedule_changed();
            serde_json::to_value(&item).map_err(|e| e.to_string())
        }
        "complete_ai_schedule_item" | "dismiss_ai_schedule_item" => {
            let id = sarg(args, "id").to_string();
            let done = name == "complete_ai_schedule_item";
            let mut items = schedule.items.write().await;
            let item = items
                .iter_mut()
                .find(|i| i.id == id)
                .ok_or_else(|| format!("Item '{}' niet gevonden.", id))?;
            let before = item.clone();
            if done {
                item.status = AiScheduleStatus::Completed;
                item.completed_at = Some(now_local_iso());
            } else {
                item.status = AiScheduleStatus::Dismissed;
            }
            item.updated_at = now_local_iso();
            let after = item.clone();
            schedule.save(&items);
            drop(items);
            push_undo(schedule, name, id.clone(), Some(before), Some(after)).await;
            ctx.emit_schedule_changed();
            Ok(json!({ "id": id, "status": if done { "completed" } else { "dismissed" } }))
        }
        "delete_ai_schedule_item" => {
            let id = sarg(args, "id").to_string();
            if id.is_empty() {
                return err("ID is verplicht.");
            }
            let mut items = schedule.items.write().await;
            match items.iter().position(|i| i.id == id) {
                Some(idx) => {
                    let before = items.remove(idx);
                    schedule.save(&items);
                    drop(items);
                    push_undo(schedule, name, id.clone(), Some(before), None).await;
                    ctx.emit_schedule_changed();
                    Ok(json!({ "id": id, "status": "deleted" }))
                }
                None => Ok(json!({ "id": id, "status": "deleted", "already_gone": true })),
            }
        }
        "move_ai_schedule_item" => {
            let id = sarg(args, "id").to_string();
            let new_start = sarg(args, "new_start").to_string();
            if id.is_empty() || new_start.is_empty() {
                return err("ID en new_start zijn verplicht.");
            }
            let before = {
                let items = schedule.items.read().await;
                items
                    .iter()
                    .find(|i| i.id == id)
                    .cloned()
                    .ok_or_else(|| format!("Item '{}' niet gevonden.", id))?
            };
            let (old_s, old_e) = (
                crate::ai::schedule::iso_to_naive(&before.start)
                    .ok_or("Item heeft een ongeldige start datum.")?,
                crate::ai::schedule::iso_to_naive(&before.end)
                    .ok_or("Item heeft een ongeldige eind datum.")?,
            );
            let duration = old_e - old_s;
            if duration.num_seconds() <= 0 {
                return err("Item heeft geen positieve duur.");
            }
            let new_start = crate::ai::time::to_amsterdam_wall(&new_start)?;
            let new_s = crate::ai::schedule::iso_to_naive(&new_start)
                .ok_or("Ongeldige new_start (verwacht ISO 8601).")?;
            let new_start_str = crate::ai::schedule::naive_to_iso(new_s);
            let new_end_str = crate::ai::schedule::naive_to_iso(new_s + duration);
            {
                let items = schedule.items.read().await;
                if let Some(conflict) = crate::commands::ai_schedule::find_overlap(
                    &items,
                    &new_start_str,
                    &new_end_str,
                    Some(&id),
                ) {
                    return err(format!(
                        "Overlap: er staat al '{}' gepland op dit tijdstip.",
                        conflict
                    ));
                }
            }
            let (lessons, _c) = day_lessons(ctx, cfg, new_s.date()).await;
            if let Some(les) = lesson_overlap(&lessons, &new_start_str, &new_end_str) {
                return err(format!("Overlap met les '{}'.", les));
            }
            let mut item = before.clone();
            item.start = new_start_str;
            item.end = new_end_str;
            item.updated_at = now_local_iso();
            {
                let mut items = schedule.items.write().await;
                let idx = items
                    .iter()
                    .position(|i| i.id == id)
                    .ok_or_else(|| format!("Item '{}' niet gevonden.", id))?;
                items[idx] = item.clone();
                schedule.save(&items);
            }
            push_undo(schedule, name, id.clone(), Some(before), Some(item.clone())).await;
            ctx.emit_schedule_changed();
            serde_json::to_value(&item).map_err(|e| e.to_string())
        }
        "set_homework_duration" => {
            let assignment_id = iarg(args, "assignment_id");
            let estimated_minutes = iarg(args, "estimated_minutes");
            let (Some(assignment_id), Some(estimated_minutes)) = (assignment_id, estimated_minutes)
            else {
                return err("assignment_id en estimated_minutes zijn verplicht.");
            };
            if !(1..=600).contains(&estimated_minutes) {
                return err("Ongeldige duur (1-600).");
            }
            let urgency = iarg(args, "urgency");
            if let Some(u) = urgency {
                if !(1..=5).contains(&u) {
                    return err("Urgency moet 1-5 zijn.");
                }
            }
            let now = now_local_iso();
            let mut items = schedule.items.write().await;
            if let Some(item) = items
                .iter_mut()
                .find(|i| i.related_assignment_id == Some(assignment_id))
            {
                let before = item.clone();
                item.estimated_minutes = Some(estimated_minutes as u32);
                item.duration_source = Some(DurationSource::UserEntered);
                if let Some(u) = urgency {
                    item.urgency = u as u8;
                }
                item.updated_at = now;
                let cloned = item.clone();
                schedule.save(&items);
                drop(items);
                push_undo(
                    schedule,
                    name,
                    cloned.id.clone(),
                    Some(before),
                    Some(cloned.clone()),
                )
                .await;
                ctx.emit_schedule_changed();
                return serde_json::to_value(&cloned).map_err(|e| e.to_string());
            }
            let end_dt = crate::ai::schedule::iso_to_naive(&now)
                .unwrap_or_else(|| crate::ai::time::now_amsterdam_naive())
                + chrono::Duration::minutes(estimated_minutes);
            let new_item = AiScheduleItem {
                id: format!("work-{}-manual", assignment_id),
                title: format!("Huiswerk {}", assignment_id),
                description: Some("Duur ingesteld via MCP".to_string()),
                location: None,
                item_type: AiScheduleItemType::AssignmentWork,
                start: now.clone(),
                end: crate::ai::schedule::naive_to_iso(end_dt),
                status: AiScheduleStatus::Planned,
                urgency: urgency.unwrap_or(3) as u8,
                related_assignment_id: Some(assignment_id),
                related_calendar_event_id: None,
                related_subject: args
                    .get("subject")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                estimated_minutes: Some(estimated_minutes as u32),
                duration_source: Some(DurationSource::UserEntered),
                source: AiScheduleSource::User,
                created_at: now.clone(),
                updated_at: now,
                completed_at: None,
            };
            items.push(new_item.clone());
            schedule.save(&items);
            drop(items);
            push_undo(
                schedule,
                name,
                new_item.id.clone(),
                None,
                Some(new_item.clone()),
            )
            .await;
            ctx.emit_schedule_changed();
            serde_json::to_value(&new_item).map_err(|e| e.to_string())
        }
        "run_update_ai_schedule" => {
            let client = require_client(ctx)?.clone();
            let person_id = resolve_person_id(ctx, cfg).await?;
            let settings = crate::ai::schedule::ScheduleSettings::default();
            let updated = crate::commands::ai_schedule::perform_update_inner(
                schedule, client, person_id, settings,
            )
            .await?;
            let vals: Vec<Value> = updated
                .iter()
                .map(|i| serde_json::to_value(i).unwrap_or(Value::Null))
                .collect();
            let total = vals.len();
            let (page, truncated, _) = crate::ai::tools::paginate_slice(&vals, 0, 60);
            let (mut n_study, mut n_work, mut n_review) = (0usize, 0usize, 0usize);
            let mut tests_covered: Vec<String> = Vec::new();
            for it in &updated {
                match it.item_type {
                    AiScheduleItemType::StudyBlock => {
                        n_study += 1;
                        if it.id.starts_with("study-test-") {
                            let entry = format!(
                                "{} ({})",
                                it.related_subject
                                    .clone()
                                    .unwrap_or_else(|| "onbekend vak".to_string()),
                                it.start.get(0..10).unwrap_or("?")
                            );
                            if !tests_covered.contains(&entry) {
                                tests_covered.push(entry);
                            }
                        }
                    }
                    AiScheduleItemType::AssignmentWork => n_work += 1,
                    AiScheduleItemType::HomeworkReview => n_review += 1,
                    _ => {}
                }
            }
            ctx.emit_schedule_changed();
            let count = page.len();
            Ok(json!({
                "items": page,
                "count": count,
                "total": total,
                "truncated": truncated,
                "message": "Planning bijgewerkt voor deze week + volgende week.",
                "summary": {
                    "study_blocks": n_study,
                    "work_blocks": n_work,
                    "review_blocks": n_review,
                    "tests_covered": tests_covered,
                },
            }))
        }
        "get_plan_settings" => {
            let settings = crate::ai::schedule::ScheduleSettings::default();
            Ok(json!({
                "bedtime": settings.bedtime,
                "wake_time": settings.wake_time,
                "blocked_times": settings.blocked_times.iter().map(|b| json!({
                    "day": b.day, "start": b.start, "end": b.end
                })).collect::<Vec<_>>(),
                "after_school_buffer_min": settings.after_school_buffer_min,
                "plan_in_school_gaps": settings.plan_in_school_gaps,
                "max_study_minutes_per_day": settings.max_study_minutes_per_day,
                "max_study_minutes_free_day": settings.max_study_minutes_free_day,
            }))
        }
        "get_free_slots" => {
            let date_arg = date10(sarg(args, "date"));
            let end_arg = date10(sarg(args, "end"));
            let min_minutes = iarg(args, "min_minutes").unwrap_or(0).max(0);
            let start_day = chrono::NaiveDate::parse_from_str(date_arg, "%Y-%m-%d")
                .map_err(|_| format!("Ongeldige datum '{}' (verwacht yyyy-MM-dd).", date_arg))?;
            let end_day = if end_arg.is_empty() {
                start_day
            } else {
                chrono::NaiveDate::parse_from_str(end_arg, "%Y-%m-%d").map_err(|_| {
                    format!("Ongeldige einddatum '{}' (verwacht yyyy-MM-dd).", end_arg)
                })?
            };
            if end_day < start_day {
                return err("Einddatum ligt voor startdatum. Wissel ze om.");
            }
            if (end_day - start_day).num_days() > crate::ai::tools::CALENDAR_MAX_SPAN_DAYS {
                return err("Bereik te groot. Vernauw het bereik.");
            }
            let (lessons, lessons_checked) = day_lessons(ctx, cfg, start_day).await;
            let lessons = if end_day == start_day {
                lessons
            } else {
                // Multi-day: fetch the whole range when a client is present.
                match (&ctx.client, resolve_person_id(ctx, cfg).await) {
                    (Some(client), Ok(pid)) => {
                        crate::commands::ai_schedule::fetch_magister_events_inner(
                            client.clone(),
                            pid,
                            &start_day.format("%Y-%m-%d").to_string(),
                            &end_day.format("%Y-%m-%d").to_string(),
                        )
                        .await
                        .unwrap_or_default()
                    }
                    _ => lessons,
                }
            };
            let settings = crate::ai::schedule::ScheduleSettings::default();
            let locked = {
                let items = schedule.items.read().await;
                crate::commands::ai_schedule::locked_items_in_window(&items, start_day, end_day)
            };
            let slots = crate::ai::schedule::compute_free_slots(
                start_day, end_day, &lessons, &locked, &settings,
            );
            let all: Vec<Value> = slots
                .iter()
                .filter(|s| (s.end - s.start).num_minutes() >= min_minutes)
                .map(slot_json)
                .collect();
            let total = all.len();
            let shown: Vec<Value> = all.into_iter().take(60).collect();
            let count = shown.len();
            Ok(json!({
                "slots": shown,
                "count": count,
                "total": total,
                "truncated": total > count,
                "lessons_checked": lessons_checked,
            }))
        }
        "undo_last_ai_plan_change" => {
            let entry = schedule.undo.lock().ok().and_then(|mut log| log.pop());
            let entry = match entry {
                Some(e) => e,
                None => return err("Niets om ongedaan te maken."),
            };
            let mut items = schedule.items.write().await;
            if entry.before.is_none() && entry.after.is_some() {
                items.retain(|i| i.id != entry.item_id);
            } else if let Some(before) = &entry.before {
                match items.iter().position(|i| i.id == entry.item_id) {
                    Some(idx) => items[idx] = before.clone(),
                    None => items.push(before.clone()),
                }
            }
            schedule.save(&items);
            drop(items);
            ctx.emit_schedule_changed();
            Ok(json!({
                "undone": { "op": entry.op, "item_id": entry.item_id },
                "item": entry.before.map(|b| serde_json::to_value(&b).unwrap_or(Value::Null)),
            }))
        }
        _ => err(format!("Onbekende schedule tool: {}", name)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt as _;

    async fn start_test_server() -> (RunningServer, std::net::SocketAddr) {
        let running = start_server(
            DispatchCtx::default(),
            ServerConfigData::new("test-token".to_string(), false, 0, vec![]),
            0,
        )
        .await
        .expect("test server binds on an ephemeral port");
        let addr = running.addr;
        (running, addr)
    }

    async fn raw_http(addr: std::net::SocketAddr, request: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(addr).await.expect("connect");
        stream.write_all(request.as_bytes()).await.expect("write");
        let mut buf = String::new();
        // Server closes after one request (Connection: close).
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            stream.read_to_string(&mut buf),
        )
        .await;
        buf
    }

    fn split_response(resp: &str) -> (u16, Value) {
        let (head, body) = resp.split_once("\r\n\r\n").expect("http framing");
        let status: u16 = head
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .expect("status code");
        let value = if body.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(body).expect("json body")
        };
        (status, value)
    }

    fn post_mcp(body: &str, token: Option<&str>) -> String {
        post_mcp_host("127.0.0.1", None, body, token)
    }

    fn post_mcp_host(host: &str, origin: Option<&str>, body: &str, token: Option<&str>) -> String {
        let auth = match token {
            Some(t) => format!("Authorization: Bearer {}\r\n", t),
            None => String::new(),
        };
        let origin_hdr = match origin {
            Some(o) => format!("Origin: {}\r\n", o),
            None => String::new(),
        };
        format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\n{}{}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            host,
            origin_hdr,
            auth,
            body.len(),
            body
        )
    }

    #[tokio::test]
    async fn health_ok_and_unknown_route_404() {
        let (running, addr) = start_test_server().await;
        let resp = raw_http(addr, "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        let (status, body) = split_response(&resp);
        assert_eq!(status, 200);
        assert_eq!(body["status"], "ok");

        let resp = raw_http(addr, "GET /nope HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        let (status, _) = split_response(&resp);
        assert_eq!(status, 404);
        stop_running(running).await;
    }

    #[tokio::test]
    async fn unauthorized_without_token_is_401_rpc_minus_32001() {
        let (running, addr) = start_test_server().await;
        let body =
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}).to_string();
        let resp = raw_http(addr, &post_mcp(&body, None)).await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 401);
        assert_eq!(value["error"]["code"], -32001);
        assert_eq!(value["id"], 1);

        let resp = raw_http(addr, &post_mcp(&body, Some("wrong"))).await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 401);
        assert_eq!(value["error"]["code"], -32001);
        stop_running(running).await;
    }

    #[tokio::test]
    async fn initialize_ping_and_tools_list_with_token() {
        let (running, addr) = start_test_server().await;
        let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}}).to_string();
        let resp = raw_http(addr, &post_mcp(&init, Some("test-token"))).await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 200);
        assert_eq!(value["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(value["result"]["serverInfo"]["name"], "friday-mcp");

        let ping = json!({"jsonrpc": "2.0", "id": 2, "method": "ping", "params": {}}).to_string();
        let resp = raw_http(addr, &post_mcp(&ping, Some("test-token"))).await;
        let (_, value) = split_response(&resp);
        assert_eq!(value["result"], json!({}));

        let list =
            json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {}}).to_string();
        let resp = raw_http(addr, &post_mcp(&list, Some("test-token"))).await;
        let (_, value) = split_response(&resp);
        let tools = value["result"]["tools"].as_array().expect("tools array");
        assert!(!tools.is_empty());
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert!(names.contains(&"get_calendar_events"), "got: {:?}", names);
        assert!(names.contains(&"get_today_summary"));
        assert!(
            !names.contains(&"send_message"),
            "write leaked while allow_write=false"
        );
        // Enrichment from tools.json: descriptions + real schemas present.
        let cal = tools
            .iter()
            .find(|t| t["name"] == "get_calendar_events")
            .unwrap();
        assert!(!cal["description"].as_str().unwrap_or("").is_empty());
        assert!(cal["inputSchema"]["properties"]["start"].is_object());
        assert_eq!(cal["x-friday-pack"], "calendar");
        stop_running(running).await;
    }

    #[tokio::test]
    async fn tools_call_unknown_write_denied_and_read_without_login() {
        let (running, addr) = start_test_server().await;
        let unknown = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "no_such_tool", "arguments": {}}}).to_string();
        let resp = raw_http(addr, &post_mcp(&unknown, Some("test-token"))).await;
        let (_, value) = split_response(&resp);
        assert_eq!(value["error"]["code"], -32602);

        let write = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "send_message", "arguments": {"subject": "x", "body": "y", "recipients": [{"id": 1}]}}}).to_string();
        let resp = raw_http(addr, &post_mcp(&write, Some("test-token"))).await;
        let (_, value) = split_response(&resp);
        assert_eq!(value["error"]["code"], -32002);

        // Read tool with no logged-in client: graceful isError, no panic/hang.
        let read = json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "get_calendar_events", "arguments": {}}}).to_string();
        let resp = raw_http(addr, &post_mcp(&read, Some("test-token"))).await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 200);
        assert_eq!(value["result"]["isError"], true);
        stop_running(running).await;
    }

    #[tokio::test]
    async fn oversized_body_gets_413() {
        let (running, addr) = start_test_server().await;
        let req = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer test-token\r\nContent-Length: {}\r\n\r\n",
            MAX_BODY_BYTES + 1
        );
        let resp = raw_http(addr, &req).await;
        let (status, _) = split_response(&resp);
        assert_eq!(status, 413);
        stop_running(running).await;
    }

    fn lan_token() -> String {
        "lan-test-token-0123456789abcdef0123456789".to_string()
    }

    async fn start_lan_test_server() -> (RunningServer, SocketAddr) {
        let running = start_server(
            DispatchCtx::default(),
            ServerConfigData::with_lan(lan_token(), false, 0, vec![], true),
            0,
        )
        .await
        .expect("LAN test server binds on an ephemeral port");
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), running.addr.port());
        (running, addr)
    }

    #[test]
    fn lan_token_minimum_length() {
        assert!(validate_lan_token("short", true).is_err());
        assert!(validate_lan_token(&lan_token(), true).is_ok());
        assert!(validate_lan_token("short", false).is_ok());
    }

    #[tokio::test]
    async fn lan_server_accepts_private_host_and_rejects_evil_host_origin_and_public_peer() {
        let (running, addr) = start_lan_test_server().await;
        assert!(running.addr.ip().is_unspecified(), "LAN binds 0.0.0.0");
        let body =
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}).to_string();

        // Allowed private IP Host header over an allowed peer.
        let resp = raw_http(
            addr,
            &post_mcp_host("192.168.1.50:4721", None, &body, Some(&lan_token())),
        )
        .await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 200, "value: {value}");
        assert_eq!(value["result"]["protocolVersion"], "2025-03-26");

        // Unknown hostname rejected (DNS rebinding).
        let resp = raw_http(
            addr,
            &post_mcp_host("evil.example", None, &body, Some(&lan_token())),
        )
        .await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 403);
        assert_eq!(value["error"]["code"], -32002);

        // Any Origin header rejected.
        let resp = raw_http(
            addr,
            &post_mcp_host(
                "192.168.1.50:4721",
                Some("https://evil.example"),
                &body,
                Some(&lan_token()),
            ),
        )
        .await;
        let (status, _) = split_response(&resp);
        assert_eq!(status, 403);

        // Bearer still required on LAN.
        let resp = raw_http(addr, &post_mcp_host("192.168.1.50:4721", None, &body, None)).await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 401);
        assert_eq!(value["error"]["code"], -32001);

        // Public peers are denied before any HTTP handling (unit-level policy).
        assert!(!is_private_peer(&"8.8.8.8:1234".parse().unwrap()));
        stop_running(running).await;
    }

    #[tokio::test]
    async fn rebind_changes_bind_address_between_lan_off_and_on() {
        // Reserve an ephemeral port, then start off -> on -> off on the same port.
        let probe = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);

        let running = start_server(
            DispatchCtx::default(),
            ServerConfigData::new("test-token".to_string(), false, 0, vec![]),
            port,
        )
        .await
        .expect("LAN off binds loopback");
        assert_eq!(running.addr.ip(), IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)));
        stop_running(running).await;

        let running = start_server(
            DispatchCtx::default(),
            ServerConfigData::with_lan(lan_token(), false, 0, vec![], true),
            port,
        )
        .await
        .expect("LAN on rebinds 0.0.0.0 on same port");
        assert!(running.addr.ip().is_unspecified());
        stop_running(running).await;

        let running = start_server(
            DispatchCtx::default(),
            ServerConfigData::new("test-token".to_string(), false, 0, vec![]),
            port,
        )
        .await
        .expect("LAN off rebinds loopback on same port");
        assert_eq!(running.addr.ip(), IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)));
        stop_running(running).await;
    }

    #[tokio::test]
    async fn get_server_info_returns_time_person_scopes_and_meta() {
        let (running, addr) = start_test_server().await;
        let call = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "get_server_info", "arguments": {}}
        })
        .to_string();
        let resp = raw_http(addr, &post_mcp(&call, Some("test-token"))).await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 200);
        assert_eq!(value["result"]["isError"], false);
        let text = value["result"]["content"][0]["text"].as_str().unwrap();
        let data: Value = serde_json::from_str(text).unwrap();
        assert_eq!(data["tz"], "Europe/Amsterdam");
        assert!(data["now"].as_str().unwrap().contains('T'));
        assert_eq!(data["meta"]["tz"], "Europe/Amsterdam");
        assert_eq!(data["tool_count"], 54);
        assert_eq!(data["write_enabled"], false);
        assert!(data["scopes_granted"].as_array().unwrap().len() >= 8);
        assert_eq!(data["person"]["id"], 0);
        assert!(data["limits"]["max_body_bytes"].as_u64().is_some());
        stop_running(running).await;
    }

    #[tokio::test]
    async fn mcp_calendar_events_uses_unified_slim_meta_shape() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/personen/123/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{
                    "Id": 7, "Start": "2026-12-15T08:30:00", "Einde": "2026-12-15T09:20:00",
                    "Type": 13, "Status": 2, "Vakken": [{"Naam": "Wiskunde"}],
                    "Docenten": [{"Id": 9, "Docentcode": "JNS", "Naam": "Jan Jansen"}],
                    "Lokalen": [{"Naam": "A101"}], "Omschrijving": "Paragraaf 3.4",
                    "Inhoud": null, "Afgerond": false
                }]
            })))
            .mount(&mock)
            .await;
        let mut client = crate::client::MagisterClient::new();
        client.token_set = Some(crate::client::TokenSet {
            access_token: "mock_access_token".to_string(),
            id_token: "mock_id_token".to_string(),
            refresh_token: "mock_refresh_token".to_string(),
            expires_at: chrono::Utc::now() + chrono::Duration::seconds(3600),
            api_endpoint: mock.uri(),
            person_id: Some(123),
            account_uuid: None,
        });
        let ctx = DispatchCtx {
            client: Some(Arc::new(tokio::sync::Mutex::new(client))),
            ..Default::default()
        };
        let running = start_server(
            ctx,
            ServerConfigData::new("test-token".to_string(), false, 0, vec![]),
            0,
        )
        .await
        .expect("server binds");
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), running.addr.port());
        let call = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "get_calendar_events", "arguments": {
                "start": "2026-12-15", "end": "2026-12-15"
            }}
        })
        .to_string();
        let resp = raw_http(addr, &post_mcp(&call, Some("test-token"))).await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 200);
        assert_eq!(value["result"]["isError"], false);
        let text = value["result"]["content"][0]["text"].as_str().unwrap();
        let data: Value = serde_json::from_str(text).unwrap();
        assert_eq!(data["items"][0]["date"], "2026-12-15");
        assert_eq!(data["items"][0]["start"], "2026-12-15T08:30:00+01:00");
        assert_eq!(data["items"][0]["end"], "2026-12-15T09:20:00+01:00");
        assert_eq!(data["meta"]["tz"], "Europe/Amsterdam");
        assert!(data["meta"]["now"].as_str().unwrap().contains('T'));
        stop_running(running).await;
    }

    fn test_client_for(mock: &wiremock::MockServer, pid: i64) -> crate::client::MagisterClient {
        let mut client = crate::client::MagisterClient::new();
        client.token_set = Some(crate::client::TokenSet {
            access_token: "mock_access_token".to_string(),
            id_token: "mock_id_token".to_string(),
            refresh_token: "mock_refresh_token".to_string(),
            expires_at: chrono::Utc::now() + chrono::Duration::seconds(3600),
            api_endpoint: mock.uri(),
            person_id: Some(pid),
            account_uuid: None,
        });
        client
    }

    async fn call_mcp_tool(addr: SocketAddr, token: &str, name: &str, arguments: Value) -> Value {
        let call = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": name, "arguments": arguments}
        })
        .to_string();
        let resp = raw_http(addr, &post_mcp(&call, Some(token))).await;
        let (status, value) = split_response(&resp);
        assert_eq!(status, 200, "http status for {name}: {value}");
        value
    }

    fn mcp_tool_data(value: &Value) -> Value {
        assert_eq!(value["result"]["isError"], false, "tool error: {value}");
        let text = value["result"]["content"][0]["text"].as_str().unwrap();
        serde_json::from_str(text).unwrap()
    }

    fn mcp_tool_error_text(value: &Value) -> String {
        assert_eq!(
            value["result"]["isError"], true,
            "expected tool error: {value}"
        );
        value["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .to_string()
    }

    #[tokio::test]
    async fn mcp_calendar_write_tools_gated_by_allow_write_and_listed_by_flag() {
        let (read_only, addr) = start_test_server().await;
        let list =
            json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}).to_string();
        let resp = raw_http(addr, &post_mcp(&list, Some("test-token"))).await;
        let (_, value) = split_response(&resp);
        let names: Vec<&str> = value["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        for write_tool in [
            "update_calendar_event",
            "delete_calendar_event",
            "delete_calendar_events",
            "undo_last_calendar_change",
        ] {
            assert!(
                !names.contains(&write_tool),
                "{write_tool} leaked while allow_write=false"
            );
            let call =
                call_mcp_tool(addr, "test-token", write_tool, json!({"id": 1, "ids": [1]})).await;
            assert_eq!(
                call["error"]["code"], -32002,
                "{write_tool} must require allow_write"
            );
        }
        stop_running(read_only).await;

        let running = start_server(
            DispatchCtx::default(),
            ServerConfigData::new("test-token".to_string(), true, 0, vec![]),
            0,
        )
        .await
        .expect("write server binds");
        let write_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), running.addr.port());
        let resp = raw_http(write_addr, &post_mcp(&list, Some("test-token"))).await;
        let (_, value) = split_response(&resp);
        let tools = value["result"]["tools"].as_array().unwrap();
        for write_tool in [
            "update_calendar_event",
            "delete_calendar_event",
            "delete_calendar_events",
            "undo_last_calendar_change",
        ] {
            let tool = tools
                .iter()
                .find(|t| t["name"] == write_tool)
                .unwrap_or_else(|| panic!("{write_tool} missing in write tools/list"));
            assert_eq!(tool["annotations"]["readOnlyHint"], false);
            assert_eq!(tool["annotations"]["destructiveHint"], true);
            assert!(!tool["description"].as_str().unwrap_or("").is_empty());
            assert!(tool["inputSchema"].is_object());
        }
        let bulk = tools
            .iter()
            .find(|t| t["name"] == "delete_calendar_events")
            .unwrap();
        assert!(bulk["inputSchema"]["properties"]["ids"].is_object());
        assert!(bulk["inputSchema"]["properties"]["confirm"].is_object());
        stop_running(running).await;
    }

    #[tokio::test]
    async fn mcp_calendar_update_delete_preview_guard_and_undo_dispatch() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let mock = MockServer::start().await;
        let personal = json!({
            "Id": 91,
            "Start": "2026-12-15T15:00:00",
            "Einde": "2026-12-15T16:00:00",
            "DuurtHeleDag": false,
            "Omschrijving": "Mijn afspraak",
            "Lokatie": "Thuis",
            "Type": 1,
            "Status": 2,
            "InfoType": 0,
            "Inhoud": null,
            "Afgerond": false,
        });
        Mock::given(method("GET"))
            .and(path("/personen/901/afspraken/91"))
            .respond_with(ResponseTemplate::new(200).set_body_json(personal.clone()))
            .mount(&mock)
            .await;
        Mock::given(method("PUT"))
            .and(path("/personen/901/afspraken/91"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(&mock)
            .await;
        Mock::given(method("DELETE"))
            .and(path("/personen/901/afspraken/91"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(&mock)
            .await;
        Mock::given(method("POST"))
            .and(path("/personen/901/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(&mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/afspraken/92"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Id": 92, "Start": "2026-12-15T08:30:00", "Einde": "2026-12-15T09:20:00",
                "Type": 13, "Status": 2, "Omschrijving": "Wiskunde", "Vakken": [{"Naam": "Wiskunde"}],
                "Inhoud": null, "Afgerond": false, "InfoType": 0, "DuurtHeleDag": false,
            })))
            .mount(&mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/afspraken/93"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Id": 93, "Start": "2026-12-15T03:00:00", "Einde": "2026-12-15T03:01:00",
                "Type": 1, "Status": 2, "Omschrijving": "Friday Sync",
                "Inhoud": "FSY2E|chunk", "Afgerond": false, "InfoType": 6,
                "DuurtHeleDag": false,
            })))
            .mount(&mock)
            .await;

        let ctx = DispatchCtx {
            client: Some(Arc::new(tokio::sync::Mutex::new(test_client_for(
                &mock, 901,
            )))),
            ..Default::default()
        };
        let running = start_server(
            ctx,
            ServerConfigData::new("test-token".to_string(), true, 901, vec![]),
            0,
        )
        .await
        .expect("server binds");
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), running.addr.port());

        let updated = call_mcp_tool(
            addr,
            "test-token",
            "update_calendar_event",
            json!({"id": 91, "omschrijving": "Gewijzigd", "inhoud": "Nieuwe info"}),
        )
        .await;
        let data = mcp_tool_data(&updated);
        assert_eq!(data["status"], "gewijzigd");
        assert_eq!(data["snapshot"]["omschrijving"], "Mijn afspraak");
        assert_eq!(data["meta"]["tz"], "Europe/Amsterdam");
        let puts: Vec<_> = mock
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.method == wiremock::http::Method::PUT)
            .collect();
        assert_eq!(puts.len(), 1);
        let put_body: Value = serde_json::from_slice(&puts[0].body).unwrap();
        assert_eq!(put_body["Omschrijving"], "Gewijzigd");
        assert_eq!(put_body["InfoType"], 6);

        let preview = call_mcp_tool(
            addr,
            "test-token",
            "delete_calendar_events",
            json!({"ids": [91]}),
        )
        .await;
        let preview_data = mcp_tool_data(&preview);
        assert_eq!(preview_data["status"], "preview");
        assert_eq!(preview_data["count"], 1);
        assert_eq!(preview_data["events"][0]["omschrijving"], "Mijn afspraak");
        let deletes_before = mock
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.method == wiremock::http::Method::DELETE)
            .count();
        assert_eq!(deletes_before, 0, "preview must not delete");

        let deleted = call_mcp_tool(
            addr,
            "test-token",
            "delete_calendar_events",
            json!({"ids": [91], "confirm": true}),
        )
        .await;
        let deleted_data = mcp_tool_data(&deleted);
        assert_eq!(deleted_data["status"], "verwijderd");
        assert_eq!(
            deleted_data["snapshots"][0]["omschrijving"],
            "Mijn afspraak"
        );

        let undo = call_mcp_tool(addr, "test-token", "undo_last_calendar_change", json!({})).await;
        let undo_data = mcp_tool_data(&undo);
        assert_eq!(undo_data["status"], "ongedaan_gemaakt");
        assert_eq!(undo_data["action"], "delete");
        assert_eq!(undo_data["count"], 1);
        let posts: Vec<_> = mock
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.method == wiremock::http::Method::POST)
            .collect();
        assert_eq!(posts.len(), 1);
        let post_body: Value = serde_json::from_slice(&posts[0].body).unwrap();
        assert_eq!(post_body["Omschrijving"], "Mijn afspraak");
        assert_eq!(post_body["Type"], 1);

        let refused_lesson = call_mcp_tool(
            addr,
            "test-token",
            "delete_calendar_event",
            json!({"id": 92}),
        )
        .await;
        let lesson_err = mcp_tool_error_text(&refused_lesson);
        assert!(lesson_err.contains("les"), "got: {lesson_err}");

        let refused_sync = call_mcp_tool(
            addr,
            "test-token",
            "update_calendar_event",
            json!({"id": 93, "omschrijving": "x"}),
        )
        .await;
        let sync_err = mcp_tool_error_text(&refused_sync);
        assert!(sync_err.contains("Friday Sync"), "got: {sync_err}");

        let deletes_after = mock
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.method == wiremock::http::Method::DELETE)
            .count();
        assert_eq!(deletes_after, 1);
        stop_running(running).await;
    }

    #[tokio::test]
    async fn failed_auth_throttle_returns_429_after_ten_failures() {
        let (running, addr) = start_test_server().await;
        let body =
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}).to_string();
        for _ in 0..10 {
            let resp = raw_http(addr, &post_mcp(&body, Some("wrong"))).await;
            let (status, _) = split_response(&resp);
            assert_eq!(status, 401);
        }
        // Even the correct token is blocked for 60 s now.
        let resp = raw_http(addr, &post_mcp(&body, Some("test-token"))).await;
        let (status, _) = split_response(&resp);
        assert_eq!(status, 429);
        stop_running(running).await;
    }

    fn schedule_ctx_item() -> crate::models::ai_schedule::AiScheduleItem {
        crate::models::ai_schedule::AiScheduleItem {
            id: "plan-1".to_string(),
            title: "Leren".to_string(),
            description: None,
            location: None,
            item_type: crate::models::ai_schedule::AiScheduleItemType::StudyBlock,
            start: "2026-01-12T15:00:00".to_string(),
            end: "2026-01-12T16:00:00".to_string(),
            status: crate::models::ai_schedule::AiScheduleStatus::Planned,
            urgency: 3,
            related_assignment_id: None,
            related_calendar_event_id: None,
            related_subject: Some("Wiskunde".to_string()),
            estimated_minutes: Some(60),
            duration_source: None,
            source: crate::models::ai_schedule::AiScheduleSource::User,
            created_at: "2026-01-01T00:00:00".to_string(),
            updated_at: "2026-01-01T00:00:00".to_string(),
            completed_at: None,
        }
    }

    #[tokio::test]
    async fn mcp_schoolyear_tools_shape_chunking_and_unavailable_hints() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/leerlingen/901/aanmeldingen"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [
                    {"Id": 77, "Naam": "2025-2026", "Begin": "2025-08-25", "Einde": "2026-07-05", "IsActief": true},
                    {"Id": 88, "Naam": "2024-2025", "Begin": "2024-08-26", "Einde": "2025-07-06", "IsActief": false}
                ]
            })))
            .mount(&mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{
                    "Id": 7, "Start": "2026-01-12T08:30:00", "Einde": "2026-01-12T09:20:00",
                    "Type": 13, "Status": 2, "Vakken": [{"Naam": "Wiskunde"}],
                    "Docenten": [{"Id": 9, "Docentcode": "JNS", "Naam": "Jan Jansen"}],
                    "Lokalen": [{"Naam": "A101"}], "Omschrijving": "Les",
                    "Inhoud": null, "Afgerond": false
                }]
            })))
            .mount(&mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/absenties"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "Items": [] })))
            .mount(&mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/opdrachten"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "Items": [] })))
            .mount(&mock)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/personen/901/aanmeldingen/77/cijfers/cijferoverzichtvooraanmelding",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "CijferVakken": [{
                    "Vak": {"Id": 1, "Omschrijving": "Wiskunde", "Afkorting": "Wi"},
                    "Cijfers": [{
                        "CijferId": 11, "CijferStr": "8,0", "DatumIngevoerd": "2026-01-10",
                        "Weging": 2, "CijferKolom": {"Titel": "Toets 1", "Weging": 2}
                    }]
                }]
            })))
            .mount(&mock)
            .await;
        let ctx = DispatchCtx {
            client: Some(Arc::new(tokio::sync::Mutex::new(test_client_for(
                &mock, 901,
            )))),
            ..Default::default()
        };
        let running = start_server(
            ctx,
            ServerConfigData::new("test-token".to_string(), false, 901, vec![11]),
            0,
        )
        .await
        .expect("server binds");
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), running.addr.port());

        let years =
            mcp_tool_data(&call_mcp_tool(addr, "test-token", "get_schoolyears", json!({})).await);
        assert_eq!(years["items"].as_array().unwrap().len(), 2);
        assert_eq!(years["items"][0]["id"], 77);
        assert_eq!(years["items"][0]["naam"], "2025-2026");
        assert_eq!(years["items"][0]["start"], "2025-08-25");
        assert_eq!(years["items"][0]["einde"], "2026-07-05");
        assert_eq!(years["items"][0]["is_current"], true);
        assert_eq!(years["items"][1]["is_current"], false);
        assert_eq!(years["meta"]["tz"], "Europe/Amsterdam");

        let grades = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "get_grades",
                json!({"schoolyear_id": 77, "top": 100}),
            )
            .await,
        );
        assert_eq!(grades["items"][0]["vak"], "Wiskunde");
        assert_eq!(grades["items"][0]["cijfer"], "8,0");
        assert_eq!(grades["items"][0]["id"], 11);
        assert_eq!(grades["meta"]["source"], "schoolyear");

        let calendar = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "get_calendar_events",
                json!({"schoolyear_id": 77, "limit": 10}),
            )
            .await,
        );
        assert_eq!(calendar["items"].as_array().unwrap().len(), 1);
        assert_eq!(calendar["items"][0]["date"], "2026-01-12");
        assert_eq!(calendar["items"][0]["start"], "2026-01-12T08:30:00+01:00");
        assert!(calendar["meta"]["chunks"].as_u64().unwrap() >= 5);
        let calendar_requests = mock
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.url.path() == "/personen/901/afspraken")
            .count();
        assert_eq!(
            calendar_requests,
            calendar["meta"]["chunks"].as_u64().unwrap() as usize
        );

        let assignments = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "get_assignments",
                json!({"schoolyear_id": 77}),
            )
            .await,
        );
        assert_eq!(assignments["count"], 0);
        assert!(assignments["hint"]
            .as_str()
            .unwrap()
            .contains("niet beschikbaar bij jouw school"));
        let absences = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "get_absences",
                json!({"schoolyear_id": 77}),
            )
            .await,
        );
        assert_eq!(absences["count"], 0);
        assert!(absences["hint"]
            .as_str()
            .unwrap()
            .contains("niet beschikbaar bij jouw school"));

        for (tool, args) in [
            ("get_calendar_events", json!({"schoolyear_id": 999})),
            ("get_grades", json!({"schoolyear_id": 999})),
            ("get_assignments", json!({"schoolyear_id": 999})),
            ("get_absences", json!({"schoolyear_id": 999})),
        ] {
            let data = mcp_tool_data(&call_mcp_tool(addr, "test-token", tool, args).await);
            assert!(
                data["hint"]
                    .as_str()
                    .unwrap_or("")
                    .contains("niet beschikbaar bij jouw school"),
                "{tool}: {data}"
            );
        }
        stop_running(running).await;
    }

    async fn mount_search_fixture(mock: &wiremock::MockServer) {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, ResponseTemplate};
        Mock::given(method("GET"))
            .and(path("/leerlingen/901/aanmeldingen"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{"Id": 77, "Naam": "2025-2026", "Begin": "2025-08-25", "Einde": "2026-07-05", "IsActief": true}]
            })))
            .mount(mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{
                    "Id": 7, "Start": "2026-01-12T08:30:00", "Einde": "2026-01-12T09:20:00",
                    "Type": 13, "Status": 2, "Vakken": [{"Naam": "Wiskunde"}],
                    "Docenten": [{"Id": 9, "Docentcode": "JNS", "Naam": "Jan Jansen"}],
                    "Lokalen": [{"Naam": "A101"}], "Omschrijving": "Wiskunde toets",
                    "Inhoud": "Huiswerk voor hoofdstuk 3", "Opmerking": null, "Aantekening": null,
                    "InfoType": 2, "Afgerond": false
                }]
            })))
            .mount(mock)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/personen/901/aanmeldingen/77/cijfers/cijferoverzichtvooraanmelding",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "CijferVakken": [{
                    "Vak": {"Id": 1, "Omschrijving": "Wiskunde", "Afkorting": "Wi"},
                    "Cijfers": [
                        {"CijferId": 11, "CijferStr": "8,0", "DatumIngevoerd": "2026-01-10", "Weging": 2, "CijferKolom": {"Titel": "Toets 1"}},
                        {"CijferId": 424242, "CijferStr": "9,9", "DatumIngevoerd": "2026-01-11", "Weging": 1, "CijferKolom": {"Titel": "Geheim"}}
                    ]
                }]
            })))
            .mount(mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/cijfers/laatste"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [
                    {"CijferId": 11, "CijferStr": "8,0", "DatumIngevoerd": "2026-01-10", "CijferKolom": {"Titel": "Toets 1"}},
                    {"CijferId": 424242, "CijferStr": "9,9", "DatumIngevoerd": "2026-01-11", "CijferKolom": {"Titel": "Geheim"}}
                ]
            })))
            .mount(mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/berichten/mappen/alle"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{"Id": 1, "Naam": "Postvak IN", "Links": [{"Href": "berichten/mappen/1/berichten"}]}]
            })))
            .mount(mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/berichten/mappen/1/berichten/berichten"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{
                    "Id": 5, "Onderwerp": "Wiskunde toets",
                    "Afzender": {"Naam": "Mevrouw Janssen"},
                    "DatumVerzonden": "2026-01-11T10:00:00", "IsGelezen": false
                }]
            })))
            .mount(mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/leerlingen/901/studiewijzers"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{"Id": 3, "Titel": "Wiskunde planner", "Omschrijving": "Hoofdstuk 3", "Van": "2026-01-05"}]
            })))
            .mount(mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/bronnen"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{"Id": 4, "Naam": "Wiskunde uitleg", "Url": "https://example.test/wis", "Datum": "2026-01-02"}]
            })))
            .mount(mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/lesmateriaal"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{"Id": 6, "Titel": "Wiskunde boek", "Vak": {"Omschrijving": "Wiskunde"}}]
            })))
            .mount(mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/opdrachten"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{"Id": 10, "Titel": "Wiskunde werkblad", "Vak": "Wiskunde", "InleverenVoor": "2026-01-12", "Afgesloten": false}]
            })))
            .mount(mock)
            .await;
    }

    #[tokio::test]
    async fn mcp_search_tools_notes_and_hidden_grades() {
        use wiremock::MockServer;
        let mock = MockServer::start().await;
        mount_search_fixture(&mock).await;
        let notes_dir =
            std::env::temp_dir().join(format!("friday-mcp-notes-{}", std::process::id()));
        let notes_state = Arc::new(crate::commands::ai_notes::AiNotesState::new(notes_dir));
        {
            let mut notes = notes_state.notes.write().await;
            notes.content = "## Voorkeuren\n- Wiskunde leren in de ochtend".to_string();
        }
        let ctx = DispatchCtx {
            client: Some(Arc::new(tokio::sync::Mutex::new(test_client_for(
                &mock, 901,
            )))),
            notes: Some(notes_state),
            ..Default::default()
        };
        let running = start_server(
            ctx,
            ServerConfigData::new("test-token".to_string(), false, 901, vec![11]),
            0,
        )
        .await
        .expect("server binds");
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), running.addr.port());

        let cal = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "search_calendar",
                json!({"query": "wiskunde", "start": "2026-01-01", "end": "2026-01-31"}),
            )
            .await,
        );
        assert_eq!(cal["hits"][0]["kind"], "calendar");
        assert_eq!(cal["hits"][0]["date"], "2026-01-12");
        assert_eq!(cal["searched"]["sources"][0]["name"], "calendar");
        assert_eq!(cal["searched"]["sources"][0]["covered"], true);
        let cal_json = serde_json::to_string(&cal).unwrap();
        assert!(!cal_json.contains("Jan Jansen"), "teacher name leaked");

        let grades = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "search_grades",
                json!({"vak": "wiskunde", "schoolyear_id": 77}),
            )
            .await,
        );
        assert_eq!(grades["hits"].as_array().unwrap().len(), 1);
        assert_eq!(grades["hits"][0]["kind"], "grade");
        assert!(grades["hits"][0]["title"].as_str().unwrap().contains("8,0"));
        let grades_json = serde_json::to_string(&grades).unwrap();
        assert!(
            !grades_json.contains("9,9"),
            "hidden grade leaked: {grades_json}"
        );
        assert!(!grades_json.contains("424242"), "hidden id leaked");
        assert_eq!(grades["searched"]["sources"][0]["hidden_filtered"], 1);

        let recent = mcp_tool_data(
            &call_mcp_tool(addr, "test-token", "get_grades", json!({"top": 10})).await,
        );
        assert_eq!(recent["items"].as_array().unwrap().len(), 1);
        let recent_json = serde_json::to_string(&recent).unwrap();
        assert!(!recent_json.contains("9,9"));
        assert!(recent_json.contains("8,0"));

        let overview = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "get_full_grade_overview",
                json!({"schoolyear_id": 77, "einde": "2026-07-05"}),
            )
            .await,
        );
        let overview_json = serde_json::to_string(&overview).unwrap();
        assert!(
            !overview_json.contains("9,9"),
            "overview leaked hidden grade"
        );
        assert!(!overview_json.contains("424242"));
        assert!(overview_json.contains("8,0"));

        let summary =
            mcp_tool_data(&call_mcp_tool(addr, "test-token", "get_today_summary", json!({})).await);
        let summary_json = serde_json::to_string(&summary).unwrap();
        assert!(!summary_json.contains("9,9"), "summary leaked hidden grade");
        assert!(!summary_json.contains("424242"));
        assert!(summary_json.contains("8,0"));

        let messages = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "search_messages",
                json!({"query": "wiskunde"}),
            )
            .await,
        );
        assert_eq!(messages["hits"][0]["kind"], "message");
        assert_eq!(messages["hits"][0]["title"], "Wiskunde toets");
        assert_eq!(
            messages["searched"]["sources"][0]["server_side_search"],
            true
        );
        let msg_requests = mock.received_requests().await.unwrap();
        assert!(msg_requests.iter().any(|r| {
            r.url.path() == "/berichten/mappen/1/berichten/berichten"
                && r.url.query().unwrap_or("").contains("trefwoorden=wiskunde")
        }));

        let everything = mcp_tool_data(&call_mcp_tool(
            addr,
            "test-token",
            "search_everything",
            json!({
                "query": "wiskunde",
                "scopes": ["calendar", "grades", "messages", "notes", "studiewijzers", "bronnen", "leermiddelen"],
                "start": "2026-01-01",
                "end": "2026-01-31",
                "schoolyear_id": 77
            }),
        )
        .await);
        let kinds: Vec<&str> = everything["hits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["kind"].as_str().unwrap())
            .collect();
        for kind in [
            "calendar",
            "grade",
            "message",
            "note",
            "studiewijzer",
            "bron",
            "leermiddel",
        ] {
            assert!(kinds.contains(&kind), "missing kind {kind}: {kinds:?}");
        }
        let everything_json = serde_json::to_string(&everything).unwrap();
        assert!(!everything_json.contains("9,9"));
        assert!(!everything_json.contains("424242"));
        assert!(everything_json.contains("8,0"));
        assert!(everything["searched"]["sources"].as_array().unwrap().len() >= 7);
        assert!(everything["searched"]["skipped"]
            .as_array()
            .unwrap()
            .is_empty());

        let empty = mcp_tool_data(&call_mcp_tool(
            addr,
            "test-token",
            "search_everything",
            json!({"query": "onvindbaarxyz", "scopes": ["calendar"], "start": "2026-01-01", "end": "2026-01-31"}),
        )
        .await);
        assert_eq!(empty["hits"].as_array().unwrap().len(), 0);
        assert!(empty["hint"]
            .as_str()
            .unwrap()
            .contains("probeer een ruimer datumbereik / ander schooljaar"));
        stop_running(running).await;

        // Fail-closed with an empty opened set: no grade value/id may leak.
        let mock2 = MockServer::start().await;
        mount_search_fixture(&mock2).await;
        let ctx2 = DispatchCtx {
            client: Some(Arc::new(tokio::sync::Mutex::new(test_client_for(
                &mock2, 901,
            )))),
            ..Default::default()
        };
        let closed = start_server(
            ctx2,
            ServerConfigData::new("test-token".to_string(), false, 901, vec![]),
            0,
        )
        .await
        .expect("server binds");
        let addr2 = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), closed.addr.port());
        let hidden = mcp_tool_data(
            &call_mcp_tool(
                addr2,
                "test-token",
                "search_grades",
                json!({"vak": "wiskunde", "schoolyear_id": 77}),
            )
            .await,
        );
        assert_eq!(hidden["hits"].as_array().unwrap().len(), 0);
        assert!(hidden["hint"]
            .as_str()
            .unwrap()
            .contains("verborgen cijfers"));
        let hidden_json = serde_json::to_string(&hidden).unwrap();
        assert!(!hidden_json.contains("8,0"));
        assert!(!hidden_json.contains("9,9"));
        let hidden_recent = mcp_tool_data(
            &call_mcp_tool(addr2, "test-token", "get_grades", json!({"top": 10})).await,
        );
        assert_eq!(hidden_recent["items"].as_array().unwrap().len(), 0);
        let hidden_recent_json = serde_json::to_string(&hidden_recent).unwrap();
        assert!(!hidden_recent_json.contains("8,0"));
        assert!(!hidden_recent_json.contains("9,9"));
        stop_running(closed).await;
    }

    #[tokio::test]
    async fn mcp_search_everything_lists_sources_outside_token_scopes_as_skipped() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/personen/901/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{
                    "Id": 7, "Start": "2026-01-12T08:30:00", "Einde": "2026-01-12T09:20:00",
                    "Type": 13, "Status": 2, "Vakken": [{"Naam": "Wiskunde"}],
                    "Omschrijving": "Wiskunde les", "Inhoud": null, "Afgerond": false
                }]
            })))
            .mount(&mock)
            .await;
        let ctx = DispatchCtx {
            client: Some(Arc::new(tokio::sync::Mutex::new(test_client_for(
                &mock, 901,
            )))),
            ..Default::default()
        };
        let cfg = ServerConfigData {
            mcp: McpConfig::read_only("test-token", &[Scope::Agenda]),
            person_id: 901,
            opened_grade_ids: HashSet::new(),
            lan_access: false,
        };
        let running = start_server(ctx, cfg, 0).await.expect("server binds");
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), running.addr.port());
        let data = mcp_tool_data(&call_mcp_tool(
            addr,
            "test-token",
            "search_everything",
            json!({"query": "wiskunde", "scopes": ["calendar", "grades", "messages"], "start": "2026-01-01", "end": "2026-01-31"}),
        )
        .await);
        let kinds: Vec<&str> = data["hits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["kind"].as_str().unwrap())
            .collect();
        assert!(kinds.contains(&"calendar"));
        assert!(!kinds.contains(&"grade"));
        assert!(!kinds.contains(&"message"));
        let skipped = data["searched"]["skipped"].as_array().unwrap();
        assert!(skipped.iter().any(|s| s["source"] == "grades"
            && s["reason"]
                .as_str()
                .unwrap()
                .contains("geen token-scope 'cijfers'")));
        assert!(skipped.iter().any(|s| s["source"] == "messages"
            && s["reason"]
                .as_str()
                .unwrap()
                .contains("geen token-scope 'berichten'")));
        stop_running(running).await;
    }

    #[tokio::test]
    async fn mcp_convenience_tools_wiremock() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let mock = MockServer::start().await;
        let events = json!({
            "Items": [
                {"Id": 1, "Start": "2026-12-20T08:30:00", "Einde": "2026-12-20T09:20:00", "Type": 13, "Status": 2, "InfoType": 2, "Vakken": [{"Naam": "Wiskunde"}], "Docenten": [{"Id": 1, "Docentcode": "JNS", "Naam": "Jan Jansen"}], "Omschrijving": "Wiskunde proefwerk", "Inhoud": null, "Afgerond": false},
                {"Id": 2, "Start": "2026-01-12T08:30:00", "Einde": "2026-01-12T09:20:00", "Type": 13, "Status": 2, "InfoType": 1, "Vakken": [{"Naam": "Wiskunde"}], "Docenten": [{"Id": 2, "Docentcode": "PIET", "Naam": "Piet Pietersen"}], "Omschrijving": "Wiskunde les", "Inhoud": "Lees blz 3", "Afgerond": false},
                {"Id": 3, "Start": "2026-01-12T10:00:00", "Einde": "2026-01-12T10:50:00", "Type": 13, "Status": 2, "InfoType": 0, "Vakken": [{"Naam": "Frans"}], "Docenten": [{"Id": 3, "Naam": "Anna Bakker"}], "Omschrijving": "Frans les", "Inhoud": null, "Afgerond": false},
                {"Id": 4, "Start": "2026-01-12T11:00:00", "Einde": "2026-01-12T11:50:00", "Type": 13, "Status": 2, "InfoType": 2, "Vakken": [{"Naam": "Frans"}], "Docenten": [{"Id": 3, "Naam": "Anna Bakker"}], "Omschrijving": "Frans toets", "Inhoud": null, "Afgerond": false},
                {"Id": 5, "Start": "2026-12-16T08:30:00", "Einde": "2026-12-16T09:20:00", "Type": 13, "Status": 2, "InfoType": 1, "Vakken": [{"Naam": "Engels"}], "Docenten": [{"Id": 4, "Docentcode": "BV", "Naam": "Bart de Vries"}], "Omschrijving": "Engels huiswerk", "Inhoud": "Woorden leren", "Afgerond": false}
            ]
        });
        Mock::given(method("GET"))
            .and(path("/personen/901/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(events))
            .mount(&mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/personen/901/opdrachten"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [
                    {"Id": 10, "Titel": "Werkblad", "Vak": "Wiskunde", "InleverenVoor": "2026-01-12", "Afgesloten": false, "IngeleverdOp": null},
                    {"Id": 11, "Titel": "Verslag", "Vak": "Frans", "InleverenVoor": "2026-12-20", "Afgesloten": false, "IngeleverdOp": null},
                    {"Id": 12, "Titel": "Klaar", "Vak": "Duits", "InleverenVoor": "2026-12-21", "Afgesloten": true, "IngeleverdOp": null},
                    {"Id": 13, "Titel": "Werkblad", "Vak": "Wiskunde", "InleverenVoor": "2026-12-18", "Afgesloten": false, "IngeleverdOp": null}
                ]
            })))
            .mount(&mock)
            .await;
        Mock::given(method("GET"))
            .and(path("/leerlingen/901/aanmeldingen"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "Items": [{"Id": 77, "Naam": "2026-2027", "Begin": "2026-08-24", "Einde": "2027-07-04", "IsActief": true}]
            })))
            .mount(&mock)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/personen/901/aanmeldingen/77/cijfers/cijferoverzichtvooraanmelding",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "CijferVakken": [
                    {"Vak": {"Id": 1, "Omschrijving": "Wiskunde", "Afkorting": "Wi"}, "Cijfers": []},
                    {"Vak": {"Id": 2, "Omschrijving": "Frans", "Afkorting": "Fa"}, "Cijfers": []}
                ]
            })))
            .mount(&mock)
            .await;
        let schedule = Arc::new(AiScheduleState {
            items: Arc::new(tokio::sync::RwLock::new(vec![schedule_ctx_item()])),
            undo: Arc::new(std::sync::Mutex::new(vec![])),
            path: std::path::PathBuf::from("/tmp/friday-mcp-test-schedule.json"),
        });
        let ctx = DispatchCtx {
            client: Some(Arc::new(tokio::sync::Mutex::new(test_client_for(
                &mock, 901,
            )))),
            schedule: Some(schedule),
            ..Default::default()
        };
        let running = start_server(
            ctx,
            ServerConfigData::new("test-token".to_string(), false, 901, vec![]),
            0,
        )
        .await
        .expect("server binds");
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), running.addr.port());

        let day = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "get_day_overview",
                json!({"date": "2026-01-12"}),
            )
            .await,
        );
        assert_eq!(day["date"], "2026-01-12");
        assert_eq!(day["lessons"].as_array().unwrap().len(), 3);
        assert_eq!(day["tests"].as_array().unwrap().len(), 1);
        assert_eq!(day["plan_blocks"].as_array().unwrap().len(), 1);
        assert!(day["homework"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["source"] == "calendar"));
        assert!(day["homework"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["id"] == 10));
        assert!(!day["free_slots"].as_array().unwrap().is_empty());
        assert_eq!(day["meta"]["tz"], "Europe/Amsterdam");

        let week = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "get_week_overview",
                json!({"week_start": "2026-01-12"}),
            )
            .await,
        );
        assert_eq!(week["days"].as_array().unwrap().len(), 7);
        assert_eq!(week["days"][0]["date"], "2026-01-12");
        assert_eq!(week["days"][0]["lessons"].as_array().unwrap().len(), 3);
        assert_eq!(week["days"][0]["plan_blocks"].as_array().unwrap().len(), 1);
        assert!(week["days"][0]["homework"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["id"] == 10));

        let tests = mcp_tool_data(
            &call_mcp_tool(
                addr,
                "test-token",
                "find_upcoming_tests",
                json!({"weeks": 6}),
            )
            .await,
        );
        let tests_arr = tests["items"].as_array().unwrap();
        assert!(tests_arr.iter().any(|t| t["vak"] == "Wiskunde"));
        assert!(tests_arr
            .iter()
            .all(|t| t["confidence"].is_string() || t["confidence"].is_null()));
        assert!(tests_arr
            .iter()
            .any(|t| t["omschrijving"] == "Wiskunde proefwerk"));

        let hw = mcp_tool_data(
            &call_mcp_tool(addr, "test-token", "get_unfinished_homework", json!({})).await,
        );
        let hw_json = serde_json::to_string(&hw).unwrap();
        assert!(hw["count"].as_u64().unwrap() >= 3);
        assert!(hw_json.contains("Werkblad"));
        assert!(hw_json.contains("Verslag"));
        assert!(hw_json.contains("Engels huiswerk"));
        assert!(!hw_json.contains("Klaar"));

        let subjects =
            mcp_tool_data(&call_mcp_tool(addr, "test-token", "list_subjects", json!({})).await);
        let names: Vec<&str> = subjects["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["naam"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"Wiskunde") && names.contains(&"Frans"));

        let teachers =
            mcp_tool_data(&call_mcp_tool(addr, "test-token", "list_teachers", json!({})).await);
        let teacher_json = serde_json::to_string(&teachers).unwrap();
        assert!(teacher_json.contains("JNS"));
        assert!(teacher_json.contains("Bakker"));
        assert!(!teacher_json.contains("Jan Jansen"));
        assert!(!teacher_json.contains("Anna Bakker"));
        stop_running(running).await;
    }
}
