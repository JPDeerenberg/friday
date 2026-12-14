//! Built-in MCP server (loopback HTTP) — the in-app transport for the MCP
//! core in [`crate::mcp`].
//!
//! Hand-rolled HTTP/1.1 over a tokio `TcpListener` bound to `127.0.0.1` only
//! (no new dependencies; see AGENTS.md §12 for the size budget). One request
//! per connection (`Connection: close`). Routes:
//!
//! - `GET /health` → `200 {"status":"ok"}`, unauthenticated (liveness probe).
//! - `POST /mcp` → one JSON-RPC request. Auth is
//!   `Authorization: Bearer <token>` checked against the configured token
//!   ([`McpConfig::authorize_bearer_header`]). **Choice:** a missing/wrong
//!   token gets HTTP `401` whose body is a JSON-RPC error `-32001`
//!   ("unauthorized"), `id: null` when the request id could not be parsed.
//!   A non-loopback `Host` header (DNS-rebinding defence) gets HTTP `403`
//!   with JSON-RPC `-32002`.
//! - everything else → `404`. Bodies over 1 MiB → `413`.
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
use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{watch, Mutex as TokioMutex, RwLock as TokioRwLock};

use crate::client::SharedClient;
use crate::commands::ai_notes::AiNotesState;
use crate::commands::ai_schedule::AiScheduleState;
use crate::mcp::{
    authorize_tool, filter_hidden_grades, tool_def, AuditLog, McpConfig, Scope, ToolDeny,
};
use crate::models::ai_schedule::{
    AiScheduleItem, AiScheduleItemType, AiScheduleSource, AiScheduleStatus, DurationSource,
};

pub const MCP_PORT: u16 = 4721;
pub const MCP_ADDRESS: &str = "http://127.0.0.1:4721/mcp";
const MAX_BODY_BYTES: usize = 1024 * 1024;
const MAX_HEADER_BYTES: usize = 16 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub running: bool,
    pub address: String,
}

/// Live configuration a running (or next-to-run) server consults per request.
/// Mutated by `update_mcp_config` without rebinding the listener.
#[derive(Clone)]
struct ServerConfigData {
    mcp: McpConfig,
    person_id: i64,
    opened_grade_ids: HashSet<i64>,
}

impl ServerConfigData {
    fn new(token: String, allow_write: bool, person_id: i64, opened_grade_ids: Vec<i64>) -> Self {
        let mcp = if allow_write {
            McpConfig::with_write(token, Scope::ALL)
        } else {
            McpConfig::read_only(token, Scope::ALL)
        };
        Self {
            mcp,
            person_id,
            opened_grade_ids: opened_grade_ids.into_iter().collect(),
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
}

struct RunningServer {
    config: Arc<TokioRwLock<ServerConfigData>>,
    shutdown: watch::Sender<bool>,
    exited: Arc<std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>>,
    addr: std::net::SocketAddr,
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
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("Kon MCP-server niet binden op 127.0.0.1:{}: {}", port, e))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("Kon MCP-luisteradres niet bepalen: {}", e))?;
    let config = Arc::new(TokioRwLock::new(config));
    let shared = Arc::new(ServerShared {
        config: config.clone(),
        ctx,
        audit: Arc::new(std::sync::Mutex::new(AuditLog::new())),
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
                    Ok((stream, _peer)) => {
                        let shared = shared.clone();
                        tokio::spawn(async move {
                            let _ = handle_connection(stream, shared).await;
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

// ─── Tauri commands ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn set_mcp_server(
    app: AppHandle,
    enabled: bool,
    token: String,
    allow_write: bool,
    person_id: i64,
    opened_grade_ids: Vec<i64>,
) -> Result<String, String> {
    if !enabled {
        take_running().await;
        return Ok("MCP-server gestopt.".to_string());
    }
    if token.trim().is_empty() {
        return Err("MCP-token is verplicht om de server te starten.".to_string());
    }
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
                && current.mcp.authorize_token(Some(&token))
            {
                return Ok(format!("MCP-server actief: {}", MCP_ADDRESS));
            }
        }
    }
    // Restart: an already-running listener is replaced wholesale so the new
    // token/toggles/person take effect immediately.
    take_running().await;
    let config = ServerConfigData::new(token, allow_write, person_id, opened_grade_ids);
    let running = start_server(DispatchCtx::from_app(&app), config, MCP_PORT).await?;
    let mut guard = global_server().lock().map_err(|e| e.to_string())?;
    *guard = Some(running);
    Ok(format!("MCP-server actief: {}", MCP_ADDRESS))
}

#[tauri::command]
pub fn get_mcp_server_status() -> McpServerStatus {
    let running = global_server().lock().map(|g| g.is_some()).unwrap_or(false);
    McpServerStatus {
        running,
        address: MCP_ADDRESS.to_string(),
    }
}

#[tauri::command]
pub async fn update_mcp_config(
    token: String,
    allow_write: bool,
    person_id: i64,
    opened_grade_ids: Vec<i64>,
) -> Result<(), String> {
    // Hot-update without rebinding; no-op when the server is stopped.
    let config = {
        let guard = global_server().lock().map_err(|e| e.to_string())?;
        guard.as_ref().map(|r| r.config.clone())
    };
    if let Some(config) = config {
        *config.write().await =
            ServerConfigData::new(token, allow_write, person_id, opened_grade_ids);
    }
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
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    let request = match read_request(&mut reader).await {
        Ok(Some(req)) => req,
        Ok(None) => {
            // Peer closed without a request, or we already answered (413).
            return Ok(());
        }
        Err(_) => return Ok(()),
    };
    let (status, body) = route(&request, &shared).await;
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    };
    let response = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        status,
        reason,
        body.len(),
        body
    );
    reader.get_mut().write_all(response.as_bytes()).await?;
    reader.get_mut().flush().await?;
    let _ = reader.get_mut().shutdown().await;
    Ok(())
}

async fn read_request(
    reader: &mut BufReader<tokio::net::TcpStream>,
) -> Result<Option<HttpRequest>, std::io::Error> {
    use tokio::time::{timeout, Duration};
    let mut line = String::new();
    let n = timeout(Duration::from_secs(10), reader.read_line(&mut line)).await;
    let Ok(Ok(n)) = n else { return Ok(None) };
    if n == 0 {
        return Ok(None);
    }
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let raw_path = parts.next().unwrap_or("").to_string();
    let path = raw_path.split('?').next().unwrap_or("").to_string();
    if method.is_empty() || path.is_empty() {
        return Ok(None);
    }
    let mut headers: HashMap<String, String> = HashMap::new();
    let mut header_bytes = line.len();
    loop {
        let mut hline = String::new();
        let n = timeout(Duration::from_secs(10), reader.read_line(&mut hline)).await;
        let Ok(Ok(n)) = n else { return Ok(None) };
        if n == 0 {
            return Ok(None);
        }
        header_bytes += n;
        if header_bytes > MAX_HEADER_BYTES {
            return Ok(None);
        }
        let trimmed = hline.trim_end();
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let mut body = Vec::new();
    if let Some(len) = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
    {
        if len > MAX_BODY_BYTES {
            // Answered by the caller path: signal via a synthetic request is
            // complex; instead write the 413 here and close. We do that by
            // returning a marker request the router rejects — simpler: write
            // directly and return None after peeking is not possible on the
            // buffered reader, so use a dedicated sentinel path.
            return Ok(Some(HttpRequest {
                method,
                path: "\0too-large".to_string(),
                headers,
                body,
            }));
        }
        body = vec![0u8; len];
        if reader.read_exact(&mut body).await.is_err() {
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

async fn route(request: &HttpRequest, shared: &ServerShared) -> (u16, String) {
    if request.path == "\0too-large" {
        return (
            413,
            rpc_error_body(Value::Null, -32600, "request too large"),
        );
    }
    let cfg = shared.config.read().await;
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/health") => (200, "{\"status\":\"ok\"}".to_string()),
        ("POST", "/mcp") => {
            // DNS-rebinding defence: only loopback Host headers pass.
            if let Some(host) = request.headers.get("host") {
                if !crate::mcp::validate_host_header(Some(host)) {
                    return (403, rpc_error_body(Value::Null, -32002, "forbidden"));
                }
            }
            let parsed: Result<Value, _> = serde_json::from_slice(&request.body);
            let authorized = cfg
                .mcp
                .authorize_bearer_header(request.headers.get("authorization").map(|s| s.as_str()));
            if !authorized {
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
                        Ok(data) => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": serde_json::to_string(&data).unwrap_or_default() }],
                                "isError": false,
                            },
                        }),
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
/// store is throwaway here: the three write tools this would stage
/// (`send_message`, `mark_messages_read`, `create_calendar_event`) are
/// intercepted before this point and execute for real.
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
    let result = crate::ai::tools::execute_tool(&mut c, name, &args, person_id, &pending).await;
    if result.success {
        Ok(result.data)
    } else {
        Err(result
            .error
            .unwrap_or_else(|| "Tool-aanroep mislukt.".to_string()))
    }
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
    let start = sarg(args, "start").to_string();
    let einde = sarg(args, "einde").to_string();
    let omschrijving = sarg(args, "omschrijving").trim().to_string();
    if start.is_empty() || einde.is_empty() || omschrijving.is_empty() {
        return err("Start, einde en omschrijving zijn verplicht.");
    }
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
        "get_calendar_events" => {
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
            let events_url = format!("personen/{}/afspraken?tot={}&van={}", person_id, end, start);
            let absences_url =
                format!("personen/{}/absenties?tot={}&van={}", person_id, end, start);
            let (events_data, absences_data) =
                tokio::try_join!(get(events_url), get(absences_url))?;
            // Magister wraps the list in {Items:[...]} (CalendarEventsResponse,
            // same as commands/calendar.rs) — deserializing a bare Vec here
            // fails every calendar call with "invalid type: map".
            let mut events: Vec<crate::models::calendar::CalendarEvent> =
                serde_json::from_value::<crate::models::calendar::CalendarEventsResponse>(
                    events_data,
                )
                .map(|r| r.items)
                .map_err(|e| e.to_string())?;
            let absences: Vec<crate::models::calendar::Absence> =
                serde_json::from_value::<crate::models::calendar::AbsencesResponse>(absences_data)
                    .map(|r| r.items)
                    .unwrap_or_default();
            for absence in &absences {
                if let Some(afspraak) = &absence.afspraak {
                    if let Some(event) = events.iter_mut().find(|e| e.id == afspraak.id) {
                        event.merged_absence = Some(absence.clone());
                    }
                }
            }
            for event in &mut events {
                if let Some(links) = &event.links {
                    event.self_url = links
                        .iter()
                        .find(|l| l.rel == "Self")
                        .map(|l| l.href.replace("/api/", ""));
                }
            }
            // Never leak the hidden cross-device sync appointments over MCP.
            events.retain(|e| e.omschrijving.as_deref() != Some("Friday Sync"));
            let value = serde_json::to_value(&events).map_err(|e| e.to_string())?;
            Ok(paginate_value(value, args))
        }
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
            serde_json::to_value(&event).map_err(|e| e.to_string())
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
            let now = chrono::Local::now().format("%Y-%m-%d").to_string();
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
            let kept: Vec<Value> = arr
                .into_iter()
                .filter(|i| i.get("Omschrijving").and_then(|v| v.as_str()) != Some("Friday Sync"))
                .filter(|i| {
                    i.get("Start")
                        .and_then(|v| v.as_str())
                        .map(|s| s.len() >= 10 && &s[..10] == today.as_str())
                        .unwrap_or(false)
                })
                .collect();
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
    chrono::Local::now()
        .naive_local()
        .format("%Y-%m-%dT%H:%M:%S")
        .to_string()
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
    json!({
        "start": crate::ai::schedule::naive_to_iso(slot.start),
        "end": crate::ai::schedule::naive_to_iso(slot.end),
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
            let start = sarg(args, "start").to_string();
            let end = sarg(args, "end").to_string();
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
                item.start = v.to_string();
            }
            if let Some(v) = args.get("end").and_then(|v| v.as_str()) {
                item.end = v.to_string();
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
                .unwrap_or(chrono::Local::now().naive_local())
                + chrono::Duration::minutes(estimated_minutes);
            let new_item = AiScheduleItem {
                id: format!("work-{}-manual", assignment_id),
                title: format!("Huiswerk {}", assignment_id),
                description: Some("Duur ingesteld via MCP".to_string()),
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
            std::time::Duration::from_secs(5),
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
        let auth = match token {
            Some(t) => format!("Authorization: Bearer {}\r\n", t),
            None => String::new(),
        };
        format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n{}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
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
}
