# Friday MCP (Phase 7.1 core + built-in HTTP server)

Status: **built-in loopback HTTP server in the app (`127.0.0.1:4721`, enable
via Settings → MCP) with real `tools/call` dispatch for all 39 tools; the
protocol/auth/filter core in `src-tauri/src/mcp/` is now always compiled
(inert until started) and the stdio launcher binary remains for development
behind the `mcp` Cargo feature (its dispatch is still `-32003` — it has no app
to run against).** Desktop/Android/iOS native builds only; never the web
build. Nothing here touches `client.rs` or the stateless `web-api`.

## Architecture

```text
MCP client ── JSON-RPC lines ──▶ friday-mcp binary (stdio launcher)
                                      │
                                      ▼
                              mcp::McpServer          ◀── this core
                                │  handle_line(line) -> Option<String>
                                ├─ auth.rs    bearer compare, scopes, audit
                                ├─ tools.rs   tool table (mirrors tools.json)
                                └─ filter.rs  hidden-grade egress filter
                                      │
                                      ▼
                              tool dispatch ──▶ mcp_server.rs (built-in HTTP)
                                              └─▶ NOT WIRED on stdio (-32003)
```

- `McpServer::handle_line` is pure and testable: one JSON-RPC line in, one
  serialized response line out (`None` for blank lines and notifications).
  `run_stdio_loop` drives it over any `BufRead`/`Write`; the `friday-mcp`
  binary (see “stdio launcher” below) wires stdin/stdout to it. It needs no
  Tauri app — it is a pure stdio shim over the core.
- `process_stdio_line(line)` is the fail-closed one-shot shim: deny-all
  config, so every request is an auth failure. The `friday-mcp` launcher
  builds an `McpServer` with a real token instead.
- Dependencies: serde + std only. No `rmcp`, no new `hyper` dependency
  (`hyper` exists in `Cargo.lock` only transitively; `rmcp` is absent), and
  the `mcp` feature pulls in nothing (`mcp = []`).

## Methods handled

| Method                  | Behaviour                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `initialize`            | Auth required; echoes the client's `protocolVersion` (default `2025-03-26`), returns `friday-mcp` serverInfo |
| `ping`                  | Auth required; returns `{}`                                                                                  |
| `tools/list`            | Auth required; lists only tools the token may call (scope + write flag)                                      |
| `tools/call`            | Authorizes + audits, then dispatches in the built-in HTTP server (stdio core still `-32003`); tool execution errors return MCP `isError: true` content |
| notifications (no `id`) | No response, no dispatch                                                                                     |
| anything else           | `-32601` method not found (after auth)                                                                       |

Error codes: `-32700` parse error, `-32600` invalid request, `-32601`
method not found, `-32602` invalid params (unknown tool), `-32001`
unauthorized, `-32002` forbidden (scope or write denied), `-32003` tool
dispatch not wired in this build.

`tools/list` entries (built-in HTTP server) carry `name`, `description` and a
real `inputSchema` from `shared/ai-spec/tools.json` (via `ai::spec`), plus
read/destructive hints and the extensions `x-friday-pack` / `x-friday-scopes`.
The stdio core still emits empty descriptions/schemas.

## Token and scopes

The MCP token is Friday-local configuration. It is **not** a Magister
token, never goes to Magister or `crates/web-api`, and does not touch the
auth invariants in AGENTS.md §5 (`client.rs` is untouched). Comparison is
constant-time (`constant_time_eq`); an empty/unconfigured token authorizes
nothing.

On stdio there are no HTTP headers, so for this core step the client
presents the token as `params._auth_token` (or `auth_token`). The future
HTTP transport uses `Authorization: Bearer …`
(`McpConfig::authorize_bearer_header`). ⚠️ A token inside JSON-RPC params
can end up in client logs — never log request lines, and the wiring step
should move stdio token delivery to the environment/inherited fd or rely
on trusted process spawn. This params field is a core-step bootstrap, not
the final transport story.

Scopes are closed and Dutch: `agenda`, `huiswerk`, `cijfers`,
`berichten`, `plan`, `todos`, `notities`, `xp`. Reads need the tool's
scope; **writes additionally need the explicit `allow_write` flag**
(`McpConfig::read_only` is the default posture). Unknown tools are denied.

Tool table (`tools.rs`, 39 tools mirroring `shared/ai-spec/tools.json`):

| Pack     | Tools | Scope     | Writes                                                       |
| -------- | ----- | --------- | ------------------------------------------------------------ |
| calendar | 3     | agenda    | `create_calendar_event`                                      |
| core     | 1     | multi\*   | —                                                            |
| grades   | 4     | cijfers   | —                                                            |
| homework | 6     | huiswerk  | `set_homework_duration`                                      |
| messages | 4     | berichten | `send_message`, `mark_messages_read`                         |
| notes    | 4     | notities  | `append_note`, `edit_note`, `replace_notes`                  |
| plan     | 11    | plan      | create/update/complete/dismiss/delete/move/run/undo schedule |
| info     | 6     | agenda†   | —                                                            |

\* `get_today_summary` requires agenda + huiswerk + cijfers + berichten.
† Known limitation: the closed scope list has no `info`/`profiel` scope, so
read-only info tools (absences, studiewijzers, activities, bronnen,
leermiddelen, profile info) map to `agenda` for now. Gating
`get_profile_info` behind `agenda` is a mismatch to fix (add a scope)
before dispatch is wired. `todos` and `xp` scopes exist but have no tools
yet. The table is hand-mirrored — pin counts by test today, parity-check
against `tools.json` before dispatch (the AI parity test does not cover
this const).

## Hidden grades

`filter::filter_hidden_grades` is the egress gate for grade values: given
grades plus the revealed/opened id set, only revealed grades survive —
unrevealed grades are **removed entirely** (no value, no placeholder, no
id), averages are dropped too (derived from possibly-hidden grades), and
entries without a parseable id are dropped (fail-closed). This is stricter
than the in-app reveal UI (`src/lib/grade-reveal.ts`), deliberately: an
external MCP consumer has no reveal context.

The opened set is TS-owned (`localStorage` grade-reveal state). The Rust
core does not read it; a future dispatcher running in the app must supply
it. JSON-shaped payloads use `filter_hidden_grades_json`
(`CijferId`/`id` keys).

## Audit log

`AuditLog` is a fixed-capacity ring buffer (default 128) of
`{tool, scope, allowed, at_unix_secs}`. It records `tools/call`
authorizations and denied requests. By construction it cannot hold
arguments, content, or tokens — there are no such fields.

## Loopback / HTTP (built-in server, `src-tauri/src/mcp_server.rs`)

Hand-rolled HTTP/1.1 over a tokio `TcpListener` bound to `127.0.0.1:4721`
only (no new dependencies; one request per connection). Routes: `GET /health`
→ `200 {"status":"ok"}` unauthenticated; `POST /mcp` → JSON-RPC (bodies over
1 MiB → `413`); everything else `404`. Auth is `Authorization: Bearer <token>`;
a missing/wrong token gets HTTP `401` with a JSON-RPC `-32001` body, and a
non-loopback `Host` header (DNS-rebinding defence) gets `403`/`-32002`.
Lifecycle commands: `set_mcp_server(enabled, token, allow_write, personId,
openedGradeIds)`, `get_mcp_server_status()` → `{running, address}`,
`update_mcp_config(...)` (hot-update without rebinding). An enabled server
grants all scopes to the configured token; writes additionally need the
Settings toggle. Dispatch reuses the Magister command paths/DTOs, the AI
executor for `list_files`/`read_attachment_text`/`download_file`/
`calculate_grade_scenario`, the managed AI-notes/AI-schedule states, and
`filter_hidden_grades` with the opened-grade set from config (fail-closed:
empty set drops all grade values). Plan tools use default plan settings —
frontend plan settings are not part of the MCP contract. The stdio loop
below remains the development transport.

## “App must be running” data

Some data lives only in the webview/TypeScript layer: todos and XP
(`src/lib/todos*.ts`, xp ledger — IndexedDB/`localStorage`), web AI notes
and chats (IndexedDB), and the grade-reveal opened set. The Rust core
cannot serve those on its own. Any future dispatch must run inside (or
ask) the running app for TS-owned data; the Rust core provides protocol,
authorization, filtering and audit only. Desktop Rust-owned data (e.g. AI
notes in `ai_notes.json`) is the exception a future dispatcher may read
directly.

## Enabling

In the app: **Settings → MCP** (native builds only) — generates/stores the
token locally, toggles `allow_write`, and starts/stops the server; the
opened-grade set from grade-reveal is passed through for the grade filter.
For development/tests:

```bash
cd src-tauri
cargo check --lib                  # default build incl. built-in server
cargo check --lib --features mcp   # + stdio core feature (binary below)
cargo test --lib mcp               # unit tests: core + HTTP server (default build)
```

The stdio launcher binary is described in the last section.

## Security limits (honest list)

- Built-in HTTP dispatch is live, but the stdio binary still cannot dispatch
  (`-32003`); stdio token-in-params is a bootstrap mechanism with logging
  caveats above. Plan tools ignore the frontend plan settings (defaults).
- Token storage/provisioning is unspecified here (future wiring must keep
  it out of the repo/log files, OS keyring like other secrets).
- `info`→`agenda` scope mapping and empty `tools/list` descriptions/schemas
  are placeholders, not production authorization.
- The hidden-grade filter is only as good as the revealed set supplied by
  the future in-app dispatcher; the core never derives it itself.
- `web-api` remains stateless (no DB, no sessions, per-request Bearer);
  MCP adds nothing server-side and must not be routed through it.

## stdio launcher (`friday-mcp`)

`src-tauri/src/bin/friday-mcp.rs` is a pure stdio shim over the core: no
Tauri app, no Magister client, no data access. It builds an `McpServer`
from environment variables and runs `run_stdio_loop` on stdin/stdout
(diagnostics on stderr only — stdout carries JSON-RPC lines exclusively).

Build (feature-gated; the default build still produces only the `friday`
bin — the `[[bin]]` entry carries `required-features = ["mcp"]`):

```bash
cd src-tauri
cargo build --features mcp --bin friday-mcp
# → target/debug/friday-mcp   (or target/release/friday-mcp)
```

Environment:

| Variable                 | Required | Meaning                                                                                                                                                                                          |
| ------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FRIDAY_MCP_TOKEN`       | yes      | Expected MCP token. Unset or empty → usage printed to stderr, exit code 2. Clients must still present the same token per request as `params._auth_token` (core semantics; stdio has no headers). |
| `FRIDAY_MCP_ALLOW_WRITE` | no       | Exactly `1` authorizes write tools (they appear in `tools/list` and pass `tools/call` authorization). Any other value keeps the launcher read-only.                                              |

The launcher grants **all scopes** (`Scope::ALL`): the token holder is the
local user who spawned the process. Scope narrowing via env is not
implemented. The audit ring buffer lives only in the launcher process
memory and is discarded on exit — there is no persistence or inspection API
yet.

Example session (`initialize` without `_auth_token` fails `-32001` by core
design; every request must present the token):

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"_auth_token":"test","protocolVersion":"2025-03-26"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"_auth_token":"test"}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"_auth_token":"test","name":"get_grades","arguments":{}}}' \
  | FRIDAY_MCP_TOKEN=test ./target/debug/friday-mcp
```

Expected: id 1 → `result` with `serverInfo.name = "friday-mcp"`; id 2 →
`result.tools` (read tools only, unless `FRIDAY_MCP_ALLOW_WRITE=1`); the
notification → no response line; id 3 → `error.code = -32003` (authorized,
audit-logged, but dispatch is not wired — see limits below).

OpenCode (`opencode.jsonc`, V2 `mcp.servers` shape):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "friday": {
        "type": "local",
        "command": [
          "/absolute/path/to/friday/src-tauri/target/debug/friday-mcp",
        ],
        "environment": {
          "FRIDAY_MCP_TOKEN": "{env:FRIDAY_MCP_TOKEN}",
          // "FRIDAY_MCP_ALLOW_WRITE": "1" // only if write tools are wanted
        },
      },
    },
  },
}
```

Caveat: a stock MCP client (including OpenCode) does not send
`params._auth_token`, so its handshake gets `-32001` against this core
until token presentation moves into the launcher (e.g. trusting the spawn
environment) or the client learns the field. The snippet shows the wiring
shape, not a working end-to-end handshake today.

Honest limits:

- **`tools/call` is still not wired.** An authorized call (read or write)
  is audit-logged and answered `-32003`; nothing reads or changes Friday
  data, and the running app is neither needed nor consulted. The next step
  is a Tauri IPC bridge (or an in-app dispatcher) that supplies the data —
  including TS-owned data that requires the app to be running, and the
  grade-reveal opened set for `filter_hidden_grades`.
- No HTTP transport; token-in-params logging caveats from “Token and
  scopes” apply unchanged.
- Token provisioning/storage is the operator's problem (environment
  variable only); keep it out of the repo and logs.
