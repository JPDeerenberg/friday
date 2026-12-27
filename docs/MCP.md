# Friday MCP (Phase 7.1 core + built-in HTTP server)

Status: **built-in HTTP server in the app (default loopback-only
`127.0.0.1:4721`; opt-in LAN mode on `0.0.0.0:4721`, enable via Settings →
MCP) with real `tools/call` dispatch for all 54 tools; the protocol/auth/filter
core in `src-tauri/src/mcp/` is always compiled (inert until started) and the
stdio launcher binary remains for development behind the `mcp` Cargo feature
(its dispatch is still `-32003` — it has no app to run against).**
Desktop/Android/iOS native builds only; never the web build. Nothing here
touches `client.rs` or the stateless `web-api`.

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

| Method                  | Behaviour                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `initialize`            | Auth required; echoes the client's `protocolVersion` (default `2025-03-26`), returns `friday-mcp` serverInfo                                           |
| `ping`                  | Auth required; returns `{}`                                                                                                                            |
| `tools/list`            | Auth required; lists only tools the token may call (scope + write flag)                                                                                |
| `tools/call`            | Authorizes + audits, then dispatches in the built-in HTTP server (stdio core still `-32003`); tool execution errors return MCP `isError: true` content |
| notifications (no `id`) | No response, no dispatch                                                                                                                               |
| anything else           | `-32601` method not found (after auth)                                                                                                                 |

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

On stdio there are no HTTP headers, so for the stdio core the client
presents the token as `params._auth_token` (or `auth_token`). The built-in
HTTP transport uses `Authorization: Bearer …`
(`McpConfig::authorize_bearer_header`). ⚠️ A token inside JSON-RPC params
can end up in client logs — never log request lines, and prefer the HTTP
transport or trusted process spawn for real clients. The params field is a
stdio-core bootstrap, not the final stdio transport story.

Scopes are closed and Dutch: `agenda`, `huiswerk`, `cijfers`,
`berichten`, `plan`, `todos`, `notities`, `xp`, `info`. Reads need the tool's
scope; **writes additionally need the explicit `allow_write` flag**
(`McpConfig::read_only` is the default posture). Unknown tools are denied.
`get_server_info` needs no scope: it reports the configured timezone/current
time, person (id/name/class), current school year, granted scopes,
`write_enabled`, `tool_count` and server `limits`.

Tool table (`tools.rs`, 54 tools mirroring `shared/ai-spec/tools.json`; a
Rust parity test asserts names, packs, scopes and write flags against the
shared JSON, including per-tool `scopes` and `write` fields):

| Pack     | Tools | Scope                 | Writes                                                                                                                           |
| -------- | ----- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| calendar | 7     | agenda                | `create_calendar_event`, `update_calendar_event`, `delete_calendar_event`, `delete_calendar_events`, `undo_last_calendar_change` |
| core     | 2     | multi\*               | —                                                                                                                                |
| grades   | 4     | cijfers               | —                                                                                                                                |
| homework | 6     | huiswerk              | `set_homework_duration`                                                                                                          |
| messages | 4     | berichten             | `send_message`, `mark_messages_read`                                                                                             |
| notes    | 4     | notities              | `append_note`, `edit_note`, `replace_notes`                                                                                      |
| plan     | 11    | plan                  | create/update/complete/dismiss/delete/move/run/undo schedule                                                                     |
| info     | 6     | info                  | —                                                                                                                                |
| search   | 10    | multi (zie hieronder) | —                                                                                                                                |

\* `get_today_summary` requires agenda + huiswerk + cijfers + berichten;
`get_server_info` requires no scope. `get_current_time` remains available in
the in-app AI executor as a compatibility/legacy helper; the documented time
source for MCP clients is `get_server_info` plus `meta.tz`/`meta.now` on every
tool response.

Search pack scopes: `search_calendar`, `find_upcoming_tests` and
`list_teachers` need `agenda`; `search_grades`/`list_subjects` need `cijfers`;
`search_messages` needs `berichten`; `get_day_overview` and
`get_week_overview` need `agenda` + `huiswerk` + `plan`;
`get_unfinished_homework` needs `agenda` + `huiswerk`.
`search_everything` itself needs no scope but filters per source against the
token's scopes: sources outside the token scopes are not fetched and are
listed in `searched.skipped` with a reason. `todos` and `xp` scopes exist but
have no MCP tools yet. The `search` pack keeps these completeness tools out
of small-model requests via the router; MCP exposes all packs.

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

## HTTP (built-in server, `src-tauri/src/mcp_server.rs`)

Hand-rolled HTTP/1.1 over a tokio `TcpListener` (no new dependencies; one
request per connection). Routes: `GET /health` → `200 {"status":"ok"}`
unauthenticated; `POST /mcp` → JSON-RPC (bodies over 1 MiB → `413`);
everything else `404`. Auth is `Authorization: Bearer <token>`; a
missing/wrong token gets HTTP `401` with a JSON-RPC `-32001` body. Failed
auth is throttled per IP: 10 failures within a minute block the IP for 60 s
with HTTP `429` (+ `Retry-After: 60`).

**LAN mode (`lan_access`, default off; Settings → MCP → Toegang via lokaal
netwerk).** Off binds `127.0.0.1:4721`. On binds `0.0.0.0:4721` and enforces
all of:

- peer address is loopback or private (`10/8`, `172.16/12`, `192.168/16`,
  `169.254/16`, `fc00::/7`, `fe80::/10`; public peers get `403` even with a
  port-forward);
- `Host` is `localhost`, an IP literal in those ranges, or `*.local`; other
  hostnames stay rejected (DNS-rebinding defence);
- any `Origin` header → `403` (MCP clients are not browsers; blocks
  browser-based CSRF from LAN pages);
- token must be at least 32 characters when LAN is enabled (constant-time
  compare stays); the Settings UI can generate/regenerate a 48-char token;
- max 16 concurrent connections, 5 s header-read timeout, 1 MiB body cap,
  header cap 16 KiB.

Lifecycle commands: `set_mcp_server(enabled, token, allow_write, personId,
openedGradeIds, lanAccess?)` and `update_mcp_config(token, allow_write,
personId, openedGradeIds, lanAccess?)` (`lanAccess` defaults to false/current
so old callers keep working); changing `lanAccess` **rebinds** the listener on
the same port (off ↔ on), while other config changes hot-update without a
rebind. `get_mcp_server_status()` → `{running, address, lan, urls}` where
`urls` lists the loopback URL plus detected private IPv4 URLs when LAN is on.
Private IPv4 detection is std-only (UDP-route `local_addr()`), so it reports
the primary outbound interface address without adding an interface-enumeration
crate; multi-interface listing would need a new dependency.

An enabled server grants all scopes to the configured token; writes
additionally need the Settings toggle. Calendar writes
(`update_calendar_event`, `delete_calendar_event`, `delete_calendar_events`,
`undo_last_calendar_change`) only touch the user's own personal appointments
(Type 1): lessons, school-wide appointments and the hidden `Friday Sync`
document are refused with a Dutch error. Deletes return a snapshot of what was
removed and can be reverted with `undo_last_calendar_change` (in-memory,
recreates the snapshot). `delete_calendar_events` is preview-first: without
`confirm: true` it only returns the events that would be deleted; a second call
with `confirm: true` performs the delete. All four require `allow_write` and
are omitted from `tools/list` in read-only mode. Dispatch reuses the Magister command
paths/DTOs, the AI executor for `get_calendar_events`/`list_files`/
`read_attachment_text`/`download_file`/`calculate_grade_scenario`, the managed
AI-notes/AI-schedule states, and `filter_hidden_grades` with the opened-grade
set from config (fail-closed: empty set drops all grade values). Plan tools use
default plan settings — frontend plan settings are not part of the MCP
contract. The stdio loop below remains the development transport.

### Completeness, school years and search (M-4)

- `get_schoolyears` returns `{items: [{id, naam, start, einde, is_current}]}`.
- `get_grades` accepts `top` (max 100), `skip`, `schoolyear_id`, `vak` and
  `since`; without `schoolyear_id` it uses the recent-grades endpoint, with
  `schoolyear_id` the full grade overview for that year. Hidden grades are
  filtered fail-closed (`filter_hidden_grades`) in `get_grades`,
  `search_grades` and `search_everything`; MCP only ever emits grade ids in
  the configured opened-grade set.
- `get_calendar_events`, `get_absences` and `get_assignments` accept
  `schoolyear_id`. A school year expands to its full date range;
  `get_calendar_events` auto-chunks ranges into ≤62-day windows, fetches at
  most 3 chunks in parallel with a short polite delay between batches,
  caches chunks for 5 minutes, deduplicates by event id and keeps the normal
  `offset`/`limit`/`next_offset` pagination plus `meta.chunks`.
- **Older school years:** all tools use the same Magister endpoints for older
  years. Some schools hide older agenda/grade data; in that case endpoints
  return empty lists (or an error for a chunk, recorded in
  `meta.chunk_errors`). The tools then return an empty result with the Dutch
  hint "niet beschikbaar bij jouw school" (and the standard "probeer een
  ruimer datumbereik / ander schooljaar") instead of silently claiming
  "geen resultaten". An unknown `schoolyear_id` from `get_schoolyears` gets
  the same hint. This behaviour is covered with wiremock fixtures; it was
  not live-verified against a real school account in this run — manual check
  with an older school year is recommended.
- Search tools: `search_everything(query, scopes?, start?, end?,
schoolyear_id?, limit, offset)`, `search_calendar(query?, vak?, docent?,
lokaal?, only_tests?, only_homework?, start/end | schoolyear_id)`,
  `search_grades(vak?, query?, schoolyear_id? | all_years, min?, max?,
since?)` and `search_messages(query, folder?, from?, to?)`. All return
  `{hits: [{kind, id, date, title, snippet, score}], count, total,
next_offset, searched, hint?, meta}`. `searched` lists each source with
  status (`ok`/`empty`/`skipped`/`error`), covered range and match counts,
  plus `searched.skipped` for skipped sources and reasons (token scopes,
  unavailable school year, errors) so a model never claims "nothing found"
  after a partial search. Matching is case- and accent-insensitive with
  exact word > prefix > substring > one-typo tolerance (tokens ≥5 chars) and
  Dutch/English stopwords ignored. Calendar snippets never expose
  unredacted teacher names. Message search uses Magister's server-side
  `trefwoorden` query parameter on the folder endpoint (top 100 recent
  matches) and says so in `searched` (`server_side_search: true`,
  `param: "trefwoorden"`).
- Convenience tools: `get_day_overview(date)`, `get_week_overview(week_start)`
  (lessons + homework + tests + plan blocks + free slots),
  `find_upcoming_tests(weeks=6)` (uses shared `test_detection`),
  `get_unfinished_homework()`, `list_subjects()` and `list_teachers()`
  (teacher names are redacted to code/last-name; the web AI twin additionally
  applies the user's editable teacher aliases). Every result carries `meta`
  and an empty `hint`.
- Small-model budget: all ten tools live in the `search` pack; Dutch trigger
  words in `shared/ai-spec/router.json` select it deterministically. Each new
  description is at most three short Dutch sentences with one example.

**Platform notes:** the server only runs while the app process runs — Android
has no foreground service for it (the OS may pause/kill the app in the
background). On Windows the first LAN bind may trigger a firewall prompt;
allow Friday on private networks. On Linux with ufw: `ufw allow 4721/tcp`
(only needed for LAN mode; default loopback mode never needs a firewall rule).

## Time and output convention (M-1)

All AI/MCP tool success responses carry `meta.tz = "Europe/Amsterdam"` and
`meta.now` (ISO-8601 with offset). Date fields are Amsterdam `yyyy-MM-dd`.
Calendar `start`/`end` are ISO-8601 with explicit `+01:00`/`+02:00` offset
(e.g. `2026-12-15T08:30:00+01:00`), computed by the shared Rust/TS
Amsterdam helpers in `ai/time.rs` / `ai-time.ts` independent of the device
timezone.

**Magister string interpretation (W0-4(d)):** naive strings (no zone) are
Europe/Amsterdam wall-clock; `Z` or `±hh:mm` strings are genuine UTC instants
converted to Amsterdam (including `.0000000Z` fixtures); no code strips a
`Z`. **Inputs** accept naive (= Amsterdam), `Z`, or `±hh:mm`; `Z`/offset is
converted. A DST gap (e.g. `2026-03-29T02:30:00`) or overlap
(`2026-10-25T02:30:00`) returns a clear Dutch error with a concrete valid
suggestion (`03:30+02:00`, or `+02:00`/`+01:00` respectively). Plan item
`start`/`end` fields remain stored as Amsterdam wall-clock strings without
offset (sync contract); inputs with `Z`/offset are converted to that wall
format.

MCP `get_calendar_events` now uses the same `slim_calendar_item` + `meta` +
pagination code path as the in-app AI (`ai/tools.rs`), including the 62-day
clamp, `days`, `truncated`/`next_offset` and hidden-grade-safe redaction.
`get_server_info` returns `{app_version, tz, now, utc_offset, person
{id,name,class}, current_schoolyear, scopes_granted, write_enabled,
tool_count, limits}`; the `limits` object advertises the body/span/pagination/
throttle/connection/header bounds. All date-taking tool descriptions mention
Amsterdam-tijd once concisely.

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
The LAN switch lives in `src/lib/components/settings/McpLanAccess.svelte`
(registered in Settings): it shows the reachable URLs with copy buttons,
detected private IPv4 addresses and the Dutch plaintext warning. Write access
stays a separate switch and defaults off. For development/tests:

```bash
cd src-tauri
cargo check --lib                  # default build incl. built-in server
cargo check --lib --features mcp   # + stdio core feature (binary below)
cargo test --lib mcp               # unit tests: core + HTTP server (default build)
```

The stdio launcher binary is described in the last section.

## Smoke test (`scripts/mcp-smoke.mjs`)

With the app running (`pnpm dev:tools`) and MCP enabled (Settings → MCP),
run a read-only JSON-RPC smoke test:

```bash
node scripts/mcp-smoke.mjs --url http://127.0.0.1:4721/mcp --token "$FRIDAY_MCP_TOKEN"
# or: FRIDAY_MCP_URL=... FRIDAY_MCP_TOKEN=... node scripts/mcp-smoke.mjs
node scripts/mcp-smoke.mjs --help
```

It performs `initialize`, `notifications/initialized`, `tools/list`
(validating every tool's name/description/inputSchema JSON-Schema-ish shape
and that a read-only config exposes only read tools), `get_server_info`
(checking `meta.tz` and `tool_count`) and one `tools/call` per read tool
(from `tools/list`, with harmless placeholder arguments). Protocol/schema/
HTTP failures exit non-zero; normal per-tool data errors (for example
offline/not logged in) are reported but do not fail the protocol smoke run.

## Security limits (honest list)

- Built-in HTTP dispatch is live, but the stdio binary still cannot dispatch
  (`-32003`); stdio token-in-params is a bootstrap mechanism with logging
  caveats above. Plan tools ignore the frontend plan settings (defaults).
- Token storage/provisioning: the token is a Friday-local setting in the app
  (never Magister/web-api, never logged); the stdio launcher reads it from
  env. Keep it out of the repo/log files.
- Empty `tools/list` descriptions/schemas only apply to the stdio core, the
  built-in HTTP server enriches them from `tools.json`. The tool table in
  `mcp/tools.rs` is still hand-maintained but parity-checked by a Rust test
  against `shared/ai-spec/tools.json` (names, packs, scopes, write flags).
- The hidden-grade filter is only as good as the opened set supplied by the
  in-app state (`grade-reveal`/`localStorage`); the core never derives it
  itself.
- The hand-rolled HTTP parser still lacks chunked request bodies (only
  `Content-Length` is supported); all documented limits are enforced.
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
