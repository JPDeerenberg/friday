//! friday-mcp — stdio launcher for the Friday MCP core (`friday_lib::mcp`).
//!
//! Pure stdio shim: no Tauri app, no Magister client. It constructs an
//! `McpServer` from environment configuration and feeds stdin lines to
//! `run_stdio_loop`. Tool *dispatch* is not wired in this build: an
//! authorized `tools/call` is audit-logged and answered `-32003` until a
//! Tauri IPC bridge to the running app exists (see docs/MCP.md).
//!
//! Environment:
//! - `FRIDAY_MCP_TOKEN` (required, non-empty): the expected MCP token.
//!   Clients still present the same token per request as
//!   `params._auth_token` (stdio has no headers; core semantics).
//! - `FRIDAY_MCP_ALLOW_WRITE=1`: also authorize write tools. Any other
//!   value (or unset) keeps the server read-only.
//!
//! The launcher grants `Scope::ALL` — the token holder is the local user
//! spawning this process — with writes additionally gated by the env flag
//! above. All diagnostics go to stderr; stdout carries only JSON-RPC lines.

use friday_lib::mcp::{run_stdio_loop, McpConfig, McpServer, Scope};
use std::io;
use std::process::ExitCode;

const USAGE: &str = "\
Usage: friday-mcp  (reads JSON-RPC lines on stdin, writes responses on stdout)

Required environment:
  FRIDAY_MCP_TOKEN=<token>   expected MCP token; clients present it per
                             request as params._auth_token

Optional environment:
  FRIDAY_MCP_ALLOW_WRITE=1   authorize write tools (default: read-only)
";

fn main() -> ExitCode {
    let token = match std::env::var("FRIDAY_MCP_TOKEN") {
        Ok(token) if !token.is_empty() => token,
        _ => {
            eprint!("{USAGE}");
            return ExitCode::from(2);
        }
    };

    let allow_write = std::env::var("FRIDAY_MCP_ALLOW_WRITE").as_deref() == Ok("1");
    let config = if allow_write {
        McpConfig::with_write(token, Scope::ALL)
    } else {
        McpConfig::read_only(token, Scope::ALL)
    };

    let mut server = McpServer::new(config);
    let stdin = io::stdin();
    let stdout = io::stdout();
    match run_stdio_loop(stdin.lock(), stdout.lock(), &mut server) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("friday-mcp: stdio loop error: {err}");
            ExitCode::FAILURE
        }
    }
}
