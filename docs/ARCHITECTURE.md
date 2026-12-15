# Architecture

Friday is one SvelteKit single-page app with three ways to reach Magister. The UI, stores and pages are shared; only the transport seam differs.

| Form      | UI runs in                | Backend                            | Magister access          |
| --------- | ------------------------- | ---------------------------------- | ------------------------ |
| Desktop   | Tauri v2 webview          | Rust commands in `src-tauri/`      | Directly from the device |
| Android   | Tauri v2 webview + Kotlin | Rust commands + Kotlin sync worker | Directly from the device |
| Web / PWA | Browser                   | Stateless `crates/web-api` (Axum)  | Through the API proxy    |

## Frontend

- **Framework:** Svelte 5 with runes (`$state`, `$derived`, `$effect`), Tailwind CSS 4 and Material 3 semantic tokens (`--m3-*` in `src/app.css`). Dutch UI text.
- **Routing:** custom, not SvelteKit file routing. `src/routes/+page.svelte` lazy-loads page components based on the `currentPage` store. The navigation stack and resume signal live in `src/lib/stores.ts`.
- **State:** global stores in `src/lib/stores.ts`; settings in `localStorage`; app data in IndexedDB through `src/lib/cache.ts` and `src/lib/offline.ts`.
- **Caching:** short TTLs (5–30 minutes) with stale-while-revalidate. Parallel dashboard fetches use `Promise.allSettled()` so one failing section does not take down the rest.
- **Dashboard layout:** `src/lib/dashboard-layout.ts` is a pure widget registry + layout sanitizer (`order`/`hidden`, forward-compatible). `Dashboard.svelte` is a thin shell over `components/dashboard/*`; `dashboard-data.ts` fetches only the needs of visible widgets. Persisted in `userSettings.dashboardLayout` and synced with the `settings` category.
- **Dates:** `src/lib/local-date.ts` provides local `yyyy-MM-dd` and wall-clock helpers; `ai-time.ts` owns Europe/Amsterdam "now". UTC slices are guarded by `no-utc-date-slice.test.ts`.
- **Updates:** `updates.ts` handles the GitHub check (ETag/304), show/dismiss/snooze/skip logic; `components/UpdateDialog.svelte` is mounted once in `+layout.svelte` and uses `MarkdownRenderer` for release notes.
- **HTML safety:** remote HTML is sanitized at the data boundary with DOMPurify (`src/lib/sanitize.ts`). Every `{@html}` receives already-safe markup.

## Data paths

```text
Browser / PWA ──fetch──▶ crates/web-api (Axum, stateless) ──▶ Magister REST
Desktop / Android ──invoke──▶ src-tauri (Tauri v2 commands) ──▶ Magister REST
```

### Desktop and Android

Svelte calls `src/lib/api.ts`, which uses Tauri `invoke()` to reach a command in `src-tauri/src/commands/*`. The command uses the shared `MagisterClient` (`src-tauri/src/client.rs`) for HTTP and token handling, then returns typed data to the frontend.

### Web

Svelte uses `src/lib/backend.ts` and `src/lib/web-session.ts` to call `crates/web-api`. Most Magister reads go through the Tier-A passthrough at `/api/magister/*`; login, refresh, logout and AI have dedicated endpoints. Grades and planner aggregation that would otherwise need many round-trips run in TypeScript (`src/lib/web-tier-b.ts`, `src/lib/web-planner.ts`).

The API is stateless: it has no database and no sessions. Tokens stay in the browser and travel per request as a `Bearer` header. See [PRIVACY.md](PRIVACY.md) for what the server can see.

## Login and tokens

| App               | Flow                                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop / Android | OAuth in the system browser, `m6loapp://` deep-link callback. Secrets go to the OS credential store (`secure_store`); non-secret metadata goes to `tokens.json`.     |
| Web               | School + username + password form → one `/api/auth/login` call. The password is used for that call and discarded; tokens go to browser IndexedDB (`friday-session`). |

Refresh tokens rotate and are single-use. The Rust client deduplicates concurrent refreshes (the dashboard fans out several requests on resume) and serializes foreground-app and Android `SyncWorker` refreshes through a 30-second cross-process file lock. Removing either guard causes a genuine `invalid_grant` and logs the user out.

The invariants are documented in [AGENTS.md](../AGENTS.md) §5 and in [fixes/FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md](../fixes/FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md). Do not change `client.rs` without reading both.

## Rust backend

- `src-tauri/src/lib.rs` registers commands with `generate_handler!`.
- `commands/*` are thin `#[tauri::command]` wrappers returning `Result<T, String>`.
- `models/*` map Magister's PascalCase JSON to snake_case with serde renames.
- `crates/friday-auth` owns the Tauri-free token lifecycle, keyring secure store, session persistence and the 30 s `token_refresh.lock` refresh protocol. `src-tauri/src/client.rs` and `secure_store.rs` re-export it plus Tauri host shims, so the invariants in AGENTS §5 remain in one place.
- `auth.rs`, `tls.rs` handle OAuth/TLS (re-exporting `magister-core`); `jni.rs` is Android-only glue.
- `ai/` contains the native AI loop, providers, attachment reader, planner, budgets and time handling (Europe/Amsterdam).
- `mcp_server.rs` + `mcp/` implement the built-in loopback/LAN HTTP MCP server: bearer token, scopes incl. `info`, `allow_write`, hidden-grade egress filter, audit ring, LAN guards (private peer, local Host, no Origin, token ≥32 chars, auth throttle). `mcp/tools.rs` is hand-mirrored from `shared/ai-spec/tools.json` and pinned by a parity test.

## Friday Sync

Friday Sync stores a JSON document in a hidden Magister appointment (`Friday Sync`). Each entry is `{key, category, rev, updatedAt, device, deleted, value}`; merge uses HLC/trusted-time stamps with device tie-break, tombstones persist and are GC'd after 90 days, and a budget preflight rejects documents that would exceed the chunk limit. Settings sync uses an explicit allow-list (`SYNCED_SETTING_KEYS`; secrets such as `mcpToken` and device preferences never sync). The XP ledger travels as per-device segments; stocks are append-only `trade:<uuid>` events (`stocks-sync.ts`) replayed deterministically so a trade can pay XP at most once. Plan items stay opaque local wall-clock strings.

## Desktop notification service

`crates/friday-notifier` is a standalone binary (no Tauri dependency, own release profile) that shares `friday-auth` for keyring tokens and refresh locking. It polls Magister on a ≥15 min jittered interval, computes diffs from shared golden fixtures (`shared/notify-spec/`), never leaks hidden grade values, and delivers via `notify-rust` (pure-Rust zbus backend). **Single-writer rule:** when `notifier_heartbeat.json` is newer than 3 minutes, the in-app TS engine stands down for the categories the service owns; the Tauri tray + 60 s `notify-tick` remains only as fallback. The service's first run is a silent baseline; `--install`/`--uninstall` manage per-user autostart; packaging uses a Tauri `externalBin` sidecar. See `docs/NOTIFIER.md`.

## Web API

`crates/web-api` is an Axum service with:

- `/health` (JSON) and `/ping` (tiny `OK` body for uptime monitors);
- `/api/auth/*` for password login, refresh and logout;
- `/api/magister/*` as a Bearer-authenticated proxy;
- `/api/ai/*` for validate, models and chat (including streaming).

It holds nothing between requests. CORS is fail-closed: only origins listed in `ALLOWED_ORIGINS` may call it cross-origin (same-origin needs nothing). See [SELF-HOSTING.md](SELF-HOSTING.md).

## Android sync and Do Not Disturb

Android has two drivers but one execution path:

- a self-rescheduling exact-alarm chain (`SyncAlarmReceiver`) as the primary driver;
- a slow periodic WorkManager request (60 minutes) as a backstop.

Both call `SyncWorker.doRemoteWork()` under the same lock and update `sync_state.json` only through the shared `SyncStateManager`. There is deliberately no foreground sync service and no third scheduler. The 15-minute interval floor is enforced in the UI and in Kotlin/Rust.

Do Not Disturb uses the same exact-alarm mechanism and needs the user-granted `SCHEDULE_EXACT_ALARM` permission on Android 13+. Details and rules are in [AGENTS.md](../AGENTS.md) §6.

## AI

- Tool definitions and the system prompt come from `shared/ai-spec/` (`tools.json`, `prompt.nl.md`). Both the TypeScript and Rust sides render the same spec, and the hand-mirrored MCP table is parity-tested against it. Tools are grouped into packs (`core`, `calendar`, `homework`, `tests`, `grades`, `messages`, `plan`, `notes`, `reminders`, `info`, `search`); MCP exposes all packs, the in-app router picks packs per request.
- Dates are Europe/Amsterdam wall-clock: naive input is Amsterdam, `Z`/offset is an instant, output carries ISO offset plus `meta.tz`/`meta.now`.
- Profiles (`lite`, `standard`, `full`) and the deterministic tool router live in `shared/ai-spec/profiles.json` and `router.json`.
- The native loop is in `src-tauri/src/commands/ai.rs`; the web loop is in `src/lib/ai-loop.ts`. Both have the same round limit and verification rules.
- On desktop and Android, AI requests go from the device to the chosen provider. On web, they pass through `/api/ai/*`, carrying the user's API key and prompts. The API does not store either.

## Project layout

```text
src/                       SvelteKit SPA — routes/*, lib/* (api, stores, cache, ai, planner)
static/                    icons and PWA manifest
src-tauri/src/             Rust backend — commands/*, models/*, client.rs, auth.rs,
                           tls.rs, secure_store.rs, ai/*, mcp*, desktop_notify.rs, jni.rs
src-tauri/gen/android/     Kotlin — MainActivity, SyncWorker, SyncAlarmReceiver,
                           SyncStateManager, NotificationHelper, DndScheduler/Receiver
crates/magister-core/      shared protocol: auth flow, TLS, TokenSet, jsparser
crates/friday-auth/        Tauri-free client/session/secure_store/refresh lock
crates/friday-notifier/    standalone desktop notification service (zbus)
crates/web-api/            stateless Axum API and Dockerfile
shared/ai-spec/            tools, prompt, profiles, router (+ cases)
shared/notify-spec/        golden notifier diff fixtures (Rust + TS)
Dockerfile.web / Caddyfile / docker-compose.yml   VPS stack
.github/workflows/         deploy-web.yml (Pages), release.yml (desktop + Android)
```

## Build variants

- `VITE_API_URL` is baked into the web build. Leave it unset for a same-origin Caddy deploy; set it to the API URL for split Pages + Render hosting.
- `BASE_PATH` is only for hosting under a subpath. The Tauri, dev and fridayapp.nl builds use the root and leave it unset.
- `TAURI_ENV_PLATFORM` enables the compile-time `__NATIVE_BUILD__` flag. It keeps web-only chunks (pdf.js, mammoth) out of native builds; native PDF/DOCX reading happens in Rust.
- Local Android release builds must use `pnpm tauri android build --apk --target aarch64 --split-per-abi`. A plain `--apk` build packages four ABIs.

## Further reading

- [AGENTS.md](../AGENTS.md) — operational rules for developers and AI agents.
- [fixes/app-size/baseline.md](../fixes/app-size/baseline.md) — build-size measurements and decisions.
- [SELF-HOSTING.md](SELF-HOSTING.md) — deployment and local development.
- [PRIVACY.md](PRIVACY.md) and [../SECURITY.md](../SECURITY.md) — data handling and reporting.
