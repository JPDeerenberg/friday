//! Friday MCP core — protocol, auth, scopes, filtering.
//!
//! Always compiled (no dependencies beyond serde + std) and inert until the
//! built-in loopback HTTP server (`crate::mcp_server`) is started from the
//! app. This module implements the pure JSON-RPC surface, bearer/scope
//! authorization, the hidden-grade egress filter and the audit ring buffer.
//! Tool *dispatch* lives in `crate::mcp_server` (it needs the running app's
//! Magister client); this core's `tools/call` still authorizes, audits, then
//! answers "not wired" (-32003), which is what the feature-gated stdio
//! launcher binary (`src/bin/friday-mcp.rs`, behind
//! `required-features = ["mcp"]`) serves — see docs/MCP.md.
//!
//! Token presentation on stdio: MCP stdio has no headers, so for this core
//! step the client presents the token as `params._auth_token` (or
//! `auth_token`). The future HTTP transport uses `Authorization: Bearer`
//! via [`auth::McpConfig::authorize_bearer_header`]. Never log request
//! lines: they may carry the presented token.

pub mod auth;
pub mod filter;
pub mod tools;

pub use auth::{AuditEntry, AuditLog, DenyReason, McpConfig, Scope};
pub use filter::{filter_hidden_grades, filter_hidden_grades_json};
pub use tools::{authorize_tool, tool_def, ToolDeny, TOOL_DEFS};

use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::net::{IpAddr, SocketAddr};

/// The only address MCP may ever bind (future HTTP transport): loopback.
pub const LOOPBACK_BIND: &str = "127.0.0.1";

pub const PARSE_ERROR: i64 = -32700;
pub const INVALID_REQUEST: i64 = -32600;
pub const METHOD_NOT_FOUND: i64 = -32601;
pub const INVALID_PARAMS: i64 = -32602;
pub const ERR_UNAUTHORIZED: i64 = -32001;
pub const ERR_FORBIDDEN: i64 = -32002;
pub const ERR_NOT_WIRED: i64 = -32003;

const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

impl JsonRpcResponse {
    fn success(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
        }
    }

    fn error(id: Value, code: i64, message: &str) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
            }),
        }
    }
}

/// True for hosts that are loopback by construction. `"localhost"` is
/// accepted as the conventional loopback name; anything else (including
/// `0.0.0.0`) is rejected. For the future HTTP transport, validate the
/// `Host` header with [`validate_host_header`] before handling requests.
pub fn is_loopback_host(host: &str) -> bool {
    let host = host.trim();
    host == LOOPBACK_BIND || host.eq_ignore_ascii_case("localhost")
}

/// Validate a `Host` header value (`host` or `host:port`, `[v6]:port`
/// tolerated): true only for loopback hosts.
pub fn validate_host_header(host_header: Option<&str>) -> bool {
    let Some(host_header) = host_header else {
        return false;
    };
    let raw = host_header.trim();
    let host = if let Some(rest) = raw.strip_prefix('[') {
        // IPv6 literal: only "::1" is loopback.
        match rest.split(']').next() {
            Some(v6) => v6,
            None => return false,
        }
    } else {
        raw.split(':').next().unwrap_or("")
    };
    is_loopback_host(host) || host == "::1"
}

pub fn is_loopback_addr(addr: &SocketAddr) -> bool {
    addr.ip().is_loopback() || matches!(addr.ip(), IpAddr::V4(v4) if v4.octets()[0] == 127)
}

pub fn loopback_socket_addr(port: u16) -> SocketAddr {
    SocketAddr::new(
        IpAddr::V4(LOOPBACK_BIND.parse().expect("loopback const")),
        port,
    )
}

fn presented_token(params: Option<&Value>) -> Option<String> {
    params?
        .get("_auth_token")
        .or_else(|| params.and_then(|p| p.get("auth_token")))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Stateful server core: config + audit across lines. A real stdio/HTTP
/// loop (next step) must retain one instance per connection.
#[derive(Debug, Clone)]
pub struct McpServer {
    config: McpConfig,
    audit: AuditLog,
}

impl McpServer {
    pub fn new(config: McpConfig) -> Self {
        Self {
            config,
            audit: AuditLog::new(),
        }
    }

    pub fn with_audit(config: McpConfig, audit: AuditLog) -> Self {
        Self { config, audit }
    }

    pub fn config(&self) -> &McpConfig {
        &self.config
    }

    pub fn audit(&self) -> &AuditLog {
        &self.audit
    }

    pub fn audit_snapshot(&self) -> Vec<AuditEntry> {
        self.audit.snapshot()
    }

    /// Handle one JSON-RPC line. Returns `None` for blank lines and
    /// notifications (requests without `id` get no response, per JSON-RPC).
    pub fn handle_line(&mut self, line: &str) -> Option<String> {
        if line.trim().is_empty() {
            return None;
        }
        let value: Value = match serde_json::from_str(line) {
            Ok(value) => value,
            Err(_) => {
                let resp = JsonRpcResponse::error(Value::Null, PARSE_ERROR, "Parse error");
                return Some(serde_json::to_string(&resp).unwrap_or_default());
            }
        };
        let Some(obj) = value.as_object() else {
            let resp = JsonRpcResponse::error(Value::Null, INVALID_REQUEST, "Invalid Request");
            return Some(serde_json::to_string(&resp).unwrap_or_default());
        };
        let Some(method) = obj.get("method").and_then(Value::as_str) else {
            let id = obj.get("id").cloned().unwrap_or(Value::Null);
            let resp = JsonRpcResponse::error(id, INVALID_REQUEST, "Invalid Request");
            return Some(serde_json::to_string(&resp).unwrap_or_default());
        };
        if !obj.contains_key("id") {
            return None; // notification: no response, no dispatch
        }
        let id = obj.get("id").cloned().unwrap_or(Value::Null);
        let params = obj.get("params").cloned();
        let response = self.handle_request(id, method, params.as_ref());
        Some(serde_json::to_string(&response).unwrap_or_default())
    }

    fn handle_request(
        &mut self,
        id: Value,
        method: &str,
        params: Option<&Value>,
    ) -> JsonRpcResponse {
        let authorized = self
            .config
            .authorize_token(presented_token(params).as_deref());
        let unauthorized = |server: &mut Self| {
            server.audit.record(method, None, false);
            JsonRpcResponse::error(Value::Null, ERR_UNAUTHORIZED, "unauthorized")
        };

        match method {
            "initialize" => {
                if !authorized {
                    let mut resp = unauthorized(self);
                    resp.id = id;
                    return resp;
                }
                let requested = params
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(Value::as_str)
                    .unwrap_or(DEFAULT_PROTOCOL_VERSION);
                JsonRpcResponse::success(
                    id,
                    json!({
                        "protocolVersion": requested,
                        "capabilities": { "tools": {} },
                        "serverInfo": {
                            "name": "friday-mcp",
                            "version": env!("CARGO_PKG_VERSION"),
                        },
                    }),
                )
            }
            "ping" => {
                if !authorized {
                    let mut resp = unauthorized(self);
                    resp.id = id;
                    return resp;
                }
                JsonRpcResponse::success(id, json!({}))
            }
            "tools/list" => {
                if !authorized {
                    let mut resp = unauthorized(self);
                    resp.id = id;
                    return resp;
                }
                let list: Vec<Value> = TOOL_DEFS
                    .iter()
                    .filter(|def| authorize_tool(&self.config, def.name).is_ok())
                    .map(|def| {
                        json!({
                            "name": def.name,
                            "description": "",
                            "inputSchema": { "type": "object", "properties": {} },
                            "annotations": {
                                "readOnlyHint": !def.write,
                                "destructiveHint": def.write,
                            },
                            "x-friday-pack": def.pack,
                            "x-friday-scopes": def.scopes.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
                        })
                    })
                    .collect();
                JsonRpcResponse::success(id, json!({ "tools": list }))
            }
            "tools/call" => {
                let tool_name = params
                    .and_then(|p| p.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let scope = tool_def(tool_name).and_then(|def| def.scopes.first().copied());
                if !authorized {
                    self.audit.record(tool_name, scope, false);
                    return JsonRpcResponse::error(id, ERR_UNAUTHORIZED, "unauthorized");
                }
                match authorize_tool(&self.config, tool_name) {
                    Ok(_) => {
                        self.audit.record(tool_name, scope, true);
                        JsonRpcResponse::error(
                            id,
                            ERR_NOT_WIRED,
                            "tool dispatch is not wired in this build yet",
                        )
                    }
                    Err(ToolDeny::UnknownTool) => {
                        self.audit.record(tool_name, None, false);
                        JsonRpcResponse::error(id, INVALID_PARAMS, "unknown tool")
                    }
                    Err(_) => {
                        self.audit.record(tool_name, scope, false);
                        JsonRpcResponse::error(id, ERR_FORBIDDEN, "forbidden")
                    }
                }
            }
            _ => {
                if !authorized {
                    let mut resp = unauthorized(self);
                    resp.id = id;
                    return resp;
                }
                JsonRpcResponse::error(id, METHOD_NOT_FOUND, "Method not found")
            }
        }
    }
}

/// Pure one-shot stdio handler with a deny-all config: every request is an
/// auth failure. This is the fail-closed default; the `friday-mcp` binary
/// constructs an [`McpServer`] with a real token instead. Notifications and
/// blank lines still return `None`.
pub fn process_stdio_line(line: &str) -> Option<String> {
    McpServer::new(McpConfig::deny_all()).handle_line(line)
}

/// One-shot handler with an explicit config (audit discarded; use
/// [`McpServer`] to retain the audit log across lines).
pub fn process_stdio_line_with(
    line: &str,
    config: &McpConfig,
    audit: &mut AuditLog,
) -> Option<String> {
    let mut server = McpServer::with_audit(config.clone(), std::mem::take(audit));
    let out = server.handle_line(line);
    *audit = server.audit;
    out
}

/// Line loop over any buffered reader/writer. The `friday-mcp` binary
/// (`feature = "mcp"`) wires stdin/stdout to this.
pub fn run_stdio_loop<R: BufRead, W: Write>(
    reader: R,
    mut writer: W,
    server: &mut McpServer,
) -> std::io::Result<()> {
    for line in reader.lines() {
        let line = line?;
        if let Some(response) = server.handle_line(&line) {
            writer.write_all(response.as_bytes())?;
            writer.write_all(b"\n")?;
            writer.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server() -> McpServer {
        // Agenda + cijfers, read-only: no berichten/plan scope, no writes.
        McpServer::new(McpConfig::read_only(
            "test-token",
            &[Scope::Agenda, Scope::Cijfers],
        ))
    }

    fn line(id: i64, method: &str, params: Value) -> String {
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string()
    }

    fn authed(id: i64, method: &str) -> String {
        line(id, method, json!({"_auth_token": "test-token"}))
    }

    fn parse(out: &Option<String>) -> Value {
        serde_json::from_str(out.as_deref().expect("expected a response")).unwrap()
    }

    #[test]
    fn pure_stdio_line_is_deny_all_auth_fail() {
        let out = process_stdio_line(&authed(1, "tools/list"));
        let v = parse(&out);
        assert_eq!(v["id"], 1);
        assert_eq!(v["error"]["code"], ERR_UNAUTHORIZED);
        // Blank lines and notifications still get no response.
        assert_eq!(process_stdio_line("  "), None);
        assert_eq!(
            process_stdio_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#),
            None
        );
    }

    #[test]
    fn initialize_and_ping_when_authorized() {
        let mut srv = server();
        let v = parse(&srv.handle_line(&line(
            1,
            "initialize",
            json!({"_auth_token": "test-token", "protocolVersion": "2025-03-26"}),
        )));
        assert_eq!(v["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(v["result"]["serverInfo"]["name"], "friday-mcp");
        assert!(v["result"]["capabilities"]["tools"].is_object());

        let v = parse(&srv.handle_line(&authed(2, "ping")));
        assert_eq!(v["result"], json!({}));

        let v = parse(&srv.handle_line(&line(3, "ping", json!({"_auth_token": "wrong"}))));
        assert_eq!(v["error"]["code"], ERR_UNAUTHORIZED);
    }

    #[test]
    fn tools_list_filtered_by_scope_and_write_flag() {
        let mut srv = server();
        let v = parse(&srv.handle_line(&authed(1, "tools/list")));
        let names: Vec<&str> = v["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"get_calendar_events"));
        assert!(names.contains(&"get_grades"));
        assert!(
            !names.contains(&"create_calendar_event"),
            "write leaked in read-only list"
        );
        assert!(
            !names.contains(&"get_ai_schedule"),
            "plan scope not granted"
        );
        assert!(
            !names.contains(&"send_message"),
            "berichten scope not granted"
        );
        for tool in v["result"]["tools"].as_array().unwrap() {
            assert_eq!(tool["inputSchema"]["type"], "object");
        }
    }

    #[test]
    fn tools_call_write_denied_by_default_and_audited() {
        let mut srv = McpServer::new(McpConfig::read_only("test-token", &[Scope::Berichten]));
        let v = parse(&srv.handle_line(&line(
            7,
            "tools/call",
            json!({"_auth_token": "test-token", "name": "send_message", "arguments": {"subject": "x"}}),
        )));
        assert_eq!(v["id"], 7);
        assert_eq!(v["error"]["code"], ERR_FORBIDDEN);
        let snap = srv.audit_snapshot();
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0].tool, "send_message");
        assert_eq!(snap[0].scope.as_deref(), Some("berichten"));
        assert!(!snap[0].allowed);
        // No argument/content may reach the audit log.
        let json = serde_json::to_string(&snap).unwrap();
        assert!(!json.contains("\"x\""));
    }

    #[test]
    fn tools_call_authorized_but_not_wired() {
        let mut srv = server();
        let v = parse(&srv.handle_line(&line(
            8,
            "tools/call",
            json!({"_auth_token": "test-token", "name": "get_grades", "arguments": {}}),
        )));
        assert_eq!(v["error"]["code"], ERR_NOT_WIRED);
        let snap = srv.audit_snapshot();
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0].tool, "get_grades");
        assert!(snap[0].allowed);
    }

    #[test]
    fn tools_call_authorized_write_but_not_wired() {
        // Dispatch honesty for writes too: even with `allow_write`, an
        // authorized write is audit-logged then answered -32003 — never a
        // success-shaped result. Unknown tools stay -32602, audited as denied.
        let mut srv = McpServer::new(McpConfig::with_write("test-token", Scope::ALL));
        let v = parse(&srv.handle_line(&line(
            10,
            "tools/call",
            json!({"_auth_token": "test-token", "name": "send_message", "arguments": {"subject": "x"}}),
        )));
        assert_eq!(v["id"], 10);
        assert_eq!(v["error"]["code"], ERR_NOT_WIRED);
        assert!(v.get("result").is_none());

        let v = parse(&srv.handle_line(&line(
            11,
            "tools/call",
            json!({"_auth_token": "test-token", "name": "no_such_tool", "arguments": {}}),
        )));
        assert_eq!(v["error"]["code"], INVALID_PARAMS);

        let snap = srv.audit_snapshot();
        assert_eq!(snap.len(), 2);
        assert_eq!(snap[0].tool, "send_message");
        assert!(snap[0].allowed);
        assert_eq!(snap[1].tool, "no_such_tool");
        assert!(!snap[1].allowed);
        // No argument/content may reach the audit log.
        let json = serde_json::to_string(&snap).unwrap();
        assert!(!json.contains("\"x\""));
    }

    #[test]
    fn tools_call_without_token_auth_fails_and_audits() {
        let mut srv = server();
        let v = parse(&srv.handle_line(&line(
            9,
            "tools/call",
            json!({"name": "get_grades", "arguments": {}}),
        )));
        assert_eq!(v["error"]["code"], ERR_UNAUTHORIZED);
        assert!(!srv.audit_snapshot()[0].allowed);
    }

    #[test]
    fn parse_errors_notifications_and_unknown_method() {
        let mut srv = server();
        let v = parse(&srv.handle_line("not json"));
        assert_eq!(v["error"]["code"], PARSE_ERROR);
        assert_eq!(v["id"], Value::Null);

        assert_eq!(
            srv.handle_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#),
            None
        );
        assert_eq!(srv.handle_line(""), None);

        let v = parse(&srv.handle_line(&authed(4, "bogus/method")));
        assert_eq!(v["error"]["code"], METHOD_NOT_FOUND);
    }

    #[test]
    fn loopback_validation() {
        assert_eq!(LOOPBACK_BIND, "127.0.0.1");
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("localhost"));
        assert!(!is_loopback_host("0.0.0.0"));
        assert!(!is_loopback_host("192.168.1.10"));
        assert!(!is_loopback_host("friday.example.com"));
        assert!(validate_host_header(Some("127.0.0.1:7717")));
        assert!(validate_host_header(Some("localhost:7717")));
        assert!(validate_host_header(Some("[::1]:7717")));
        assert!(!validate_host_header(Some("evil.com:7717")));
        assert!(!validate_host_header(Some("10.0.0.2")));
        assert!(!validate_host_header(None));
        assert!(is_loopback_addr(&"127.0.0.1:7717".parse().unwrap()));
        assert!(!is_loopback_addr(&"0.0.0.0:7717".parse().unwrap()));
        assert_eq!(loopback_socket_addr(7717).ip().to_string(), "127.0.0.1");
    }

    #[test]
    fn stdio_loop_roundtrip() {
        use std::io::Cursor;
        let mut srv = server();
        let input = format!("{}\n{}\n\n", authed(1, "initialize"), authed(2, "ping"));
        let mut out = Vec::new();
        run_stdio_loop(Cursor::new(input), &mut out, &mut srv).unwrap();
        let text = String::from_utf8(out).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(serde_json::from_str::<Value>(lines[0]).unwrap()["id"], 1);
        assert_eq!(serde_json::from_str::<Value>(lines[1]).unwrap()["id"], 2);
    }
}
