# Friday — AI Agent Guidelines

> Companion for humans: [README.md](./README.md) (live demo, self-hosting, contributing).
> This file is the operational reference for AI coding agents working in this repo.

## 1. Quick commands

```bash
pnpm install                    # install frontend deps (pnpm only, never npm/yarn)
pnpm dev                        # Vite dev server on :1420 (LAN-reachable, phone testing)
pnpm build                      # frontend-only static build → build/
pnpm check                      # svelte-kit sync + svelte-check (type-check)
pnpm exec prettier --check .    # frontend format check (prettier + prettier-plugin-svelte)
pnpm test                       # all src/**/*.test.ts via scripts/run-tests.mjs (node --test, no early exit)
pnpm test:tz                    # full TZ matrix: Europe/Amsterdam, UTC, America/Los_Angeles, Pacific/Auckland
pnpm tauri dev                  # full desktop app (frontend + Rust backend)
pnpm dev:tools                  # = tauri dev + devtools feature + `src-tauri/tauri.devtools.conf.json` (MCP automation bridge; use this one, see §9)
pnpm tauri build                # desktop production binary
pnpm tauri android build --apk --target aarch64 --split-per-abi  # Android APK, arm64 only (needs Android SDK + JDK 17)

cd src-tauri && cargo check --lib   # fast Rust compile check (~30s)
cd src-tauri && cargo test --lib    # Rust tests (wiremock; full build takes several minutes)
cd crates/friday-auth && cargo test     # shared Tauri-free auth/client/token crate
cd crates/friday-notifier && cargo test # standalone desktop notification service
cd crates/web-api && cargo test         # stateless web API tests
cd crates/web-api && PORT=3000 cargo run   # stateless web API for web dev
python3 scripts/security-report.py         # refresh dependabot-alerts.md from all GitHub security surfaces
```

- Node 22+, pnpm 9+, stable Rust toolchain. Android builds need Android SDK + JDK 17.
- `pnpm test` runs `scripts/run-tests.mjs`: discovers every `src/**/*.test.ts`, dedupes, applies `--import ./src/lib/test-hooks-register.ts` to the files that need DOM shims (see the allow-list in the runner), runs all files without early exit and prints a summary. `pnpm test:tz` runs the same suite sequentially under `Europe/Amsterdam,UTC,America/Los_Angeles,Pacific/Auckland`. New `*.test.ts` files are picked up automatically.
- When everything is valid: bump version (`package.json` + `src-tauri/Cargo.toml` + `src-tauri/Cargo.lock`) and commit. `src-tauri/tauri.conf.json` version field is stale — leave it.

## 2. What this repo is

Friday is a Magister school client (agenda, grades, messages, assignments, absences) with three distributable forms from one SvelteKit codebase:

| Form                                                                                                | How it runs                                | Auth                                                             | Backend                                     |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------- |
| **Desktop** (Windows/Linux via `pnpm tauri build`)                                                  | Tauri v2 webview + Rust                    | OAuth in system browser, `m6loapp://` deep-link callback         | Rust commands in `src-tauri/`               |
| **Android** (APK via `pnpm tauri android build --apk --target aarch64 --split-per-abi`, CI release) | Tauri v2 + Kotlin                          | Same OAuth deep-link                                             | Rust + Kotlin (`SyncWorker`, JNI)           |
| **Web / PWA** (live at https://fridayapp.nl, self-hostable)                                         | Static SvelteKit SPA + stateless `web-api` | School + username + password form (one login call, never stored) | `crates/web-api` (Axum, no DB, no sessions) |

Dutch UI throughout. Unofficial Magister client — see README disclaimer.

## 3. Repo map

```
src/                          SvelteKit SPA (adapter-static, SPA fallback index.html)
  routes/                     dashboard, calendar, grades, messages, assignments,
                              afwezigheid, activiteiten, bronnen, leermiddelen,
                              studiewijzers, ai-schedule, profile, settings, login
  lib/                        api.ts (Tauri invoke wrappers), backend.ts (Tauri/Web seam),
                              web-session.ts / web-tier-b.ts (web transport + aggregation),
                              stores.ts (global state), cache.ts (IndexedDB), grades/,
                              components/*.svelte (M3 design system), ai.ts, web-planner.ts
                              AI support modules: ai-time.ts (Europe/Amsterdam NOW),
                              ai-budget.ts (6000/24000-char result caps), ai-errors.ts
                              (taxonomy + Dutch messages), ai-loop.ts (web tool loop:
                              8 rounds, dedupe, trim-retry, activity/text hooks),
                              ai-notes.ts + web-ai-notes-store.ts (AI Geheugen facade),
                              ai-chats.ts + web-ai-chats-store.ts (chat persistence),
                              ai-files.ts (paged attachment text), ai-diagnostics.ts
                              (ring buffer), ai-spec.ts (shared prompt/tools renderer),
                              ai-stream tests (SSE framing)
                              local-date.ts (local yyyy-MM-dd / wall-clock helpers,
                              no UTC slicing), updates.ts + components/UpdateDialog.svelte,
                              dashboard-layout.ts + components/dashboard/*,
                              dashboard components: settings/*.svelte snippets,
                              components/settings/*.svelte, plan-quickadd.ts,
                              plan-suggestions.ts, stocks-sync.ts/stocks-store.ts,
                              notify-*.ts (diff/engine/desktop/spec), sync-*.ts
  app.css / app.html / service-worker.js / ...
scripts/                      run-tests.mjs (discovery + TZ matrix), mcp-smoke.mjs,
                              apk-size-report.sh, security-report.py, ...
shared/ai-spec/               tools.json, prompt.nl.md, profiles.json, router.json + cases
shared/notify-spec/           golden notification diff fixtures (Rust + TS parity)
static/                       icons, manifest.webmanifest (PWA, nl)
src-tauri/src/                Rust backend (Tauri v2)
  lib.rs / main.rs            command registration via generate_handler!
  commands/*.rs               activities, ai, ai_schedule, assignments, auth, bronnen,
                              calendar, diagnostics, export, grades, leermiddelen,
                              messages, studiewijzers, notifications
  models/*.rs                 PascalCase Magister JSON → snake_case (serde renames)
  client.rs                   re-exports friday_auth + Tauri host shims (see §5)
  secure_store.rs             re-exports friday_auth::secure_store
  mcp_server.rs / mcp/        built-in loopback/LAN HTTP MCP server, hand-mirrored
                              tool table, hidden-grade egress filter
  ai/                         attachment_reader, grade_calc, schedule, tools, providers,
                              budget (TurnBudget, same caps as TS), time (Amsterdam),
                              spec (include_str! of shared/ai-spec)
  desktop_notify.rs           tray + 60s fallback tick (notifier service owns when fresh)
  auth.rs / tls.rs / jni.rs
crates/
  magister-core/              shared protocol: auth flow, TLS, TokenSet, jsparser
  friday-auth/                Tauri-free client/session/secure_store/token-refresh lock
                              (shared by src-tauri and friday-notifier)
  friday-notifier/            standalone desktop notification service (lib + bin,
                              zbus notify-rust, no tauri; own release profile)
  web-api/                    stateless Axum API: /health, /ping, /api/auth/*,
                              /api/magister/* proxy, AI endpoints (Dockerfile included)
  spike-password-login/       one-off login experiment, not shipped
src-tauri/gen/android/        Kotlin: MainActivity, SyncWorker, SyncAlarmReceiver,
                              SyncStateManager, NotificationHelper, DndScheduler/Receiver
Dockerfile.web / Caddyfile / docker-compose.yml   VPS self-host stack
crates/web-api/Dockerfile / render.yaml           free-tier self-host pieces
.github/workflows/
  deploy-web.yml              main → GitHub Pages (custom domain fridayapp.nl, VITE_API_URL baked at build)
  release.yml                 manual dispatch → draft GitHub release (Windows, Linux, Android)
fixes/                        diagnosis docs (e.g. FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md) — read
                              the relevant one before touching auth/sync
```

## 4. Architecture & data flow

- **Routing**: custom, not file-based. `src/routes/+page.svelte` lazy-loads page components keyed by `$currentPage` store (`src/lib/stores.ts`: `currentPage`, `navigationStack`, `resumedAt`, `restoreStatus`). `+layout.svelte` owns auth-callback events and the hidden→visible resume signal.
- **Desktop/Android data path**: Svelte → `src/lib/api.ts` (`invoke()`) → Rust command (`src-tauri/src/commands/`) → `MagisterClient` (`client.rs`) → Magister REST. All commands `async`, errors are `Result<T, String>`.
- **Web data path**: Svelte → `backend.ts`/`web-session.ts` (`fetch`) → `web-api` (`/api/magister/*` Tier-A passthrough, `/api/auth/*` grants) → Magister. Tokens stay in browser IndexedDB; server holds nothing. Tier-B aggregation (grades shaping, planner) runs in TypeScript (`web-tier-b.ts`); Tier-C (auth/AI/export) has dedicated endpoints.
- **Build variants**: `BASE_PATH` env controls subpath (optional, for subdirectory hosting only). GitHub Pages serves fridayapp.nl at root, so do Tauri/Caddy/dev builds — leave `BASE_PATH` unset. `VITE_API_URL` is baked at web build time (`/api` default for same-origin Caddy, full URL for split Pages+Render hosting). `vite.config.js` proxies `/api` → `WEB_API_TARGET` (default `localhost:3000`) in dev.
- **State & caching**: global state in `src/lib/stores.ts` (writable stores, `$store` in templates). App data cached to IndexedDB via `idb` (`cacheGet`/`cacheRefresh`, 5–30 min TTL, stale-while-revalidate). Settings in `localStorage` (merge strategy); only the explicit allow-list in `sync-types.ts` travels in the `settings` sync category (secrets like `mcpToken` and device prefs stay local). Dashboard is layout-driven (`dashboard-layout.ts`): hidden widgets don't fetch, visible needs are fetched once via `dashboard-data.ts` with `Promise.allSettled()` (per-section errors).
- **Sync**: Friday Sync stores a document in a hidden Magister appointment (`Friday Sync`); entries merge by HLC/updatedAt/device (`sync-merge.ts`), tombstones persist with GC, budget preflight rejects oversized docs. XP ledger rides as per-device segments (`xp-ledger.ts`); stocks are append-only `trade:<uuid>` events (`stocks-sync.ts`, `stocks-store.ts`) replayed deterministically so a trade pays at most once. Plan items are opaque local wall-clock strings.
- **Notifications / desktop notifier single-writer rule**: Android is Kotlin-only (`SyncWorker`/`SyncStateManager`, `NotificationHelper`). Web uses the TS engine (`notify-engine.ts` + `notify-diff.ts`, seen-state in IndexedDB `friday-notify`) with the Web Notification API. On desktop, when the Rust `friday-notifier` service heartbeat (`notifier_heartbeat.json`) is fresh (<3 min), the in-app TS engine must stand down and never deliver the categories the service owns; the 60 s Rust `notify-tick` + tray is only the fallback when no service runs. The service shares `friday-auth` (keyring tokens, 30 s `token_refresh.lock`) and never starts OAuth or clears tokens; hidden grade values must never leak into notifications/state/fixtures. Never add server-side web push or move Android notifications into TS.
- **Styling**: Tailwind CSS 4 + Material 3 semantic tokens (`--m3-*` in `src/app.css`). Dark default, AMOLED via `.mode-amoled`. Utility-first, `@apply` sparingly. Shared primitives in `src/lib/components/` (Button, Card, Chip, Switch, …).

## 5. Auth & token lifecycle — read this before touching `client.rs`

The implementation now lives in `crates/friday-auth` (Tauri-free) and `src-tauri/src/client.rs` re-exports it plus the Tauri host shims; the invariants below are unchanged and apply to the shared crate. Two fixed logout bugs document the invariants (see `fixes/FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md`):

- **`force_refresh(client, stale_access_token)` must keep its staleness guard.** N concurrent 401s (Dashboard fires ~6) queue on the client mutex; only the caller whose token is still live may trigger a real `refresh_token` grant. Removing the guard turns one expiry into N sequential token rotations and invites rate-limiting + races.
- **`acquire_refresh_lock` timeout is 30s — do not lower it.** The foreground app and background `SyncWorker` are separate processes sharing one rotating refresh token via the `token_refresh.lock` file. `AuthFlow::refresh_token()` has no internal timeout; a legitimate refresh under degraded network easily exceeds 5s. Failing open early causes a genuine `invalid_grant` → `restore_session()` wipes tokens (correct behavior for a dead session, catastrophic for a live one).
- Only `force_refresh` (used by lock-free `get_with_shared`/`get_bytes_with_shared`) force-expires. The `get`/`post`/`put`/`delete`/`patch` methods run under an already-held lock — leave them as-is. `jni.rs do_sync` batches one retry per sync, not per fetch.
- `TokenSet` shape/expiry lives in `magister-core` (`tokens.rs`); `client.rs` re-exports it. `TokenSetPersistence` splits secrets (OS keyring via `secure_store`) from metadata (`tokens.json`). `load_detailed()` distinguishes logged-out (`Ok(None)`) from transient store failure (`Err` → UI `unavailable`, retry, never wipe). `restore_session` wipes only on `is_rejected()` (`TokenRefreshRejected`/`NotAuthenticated`), never on transient failures.
- `GET` path is lock-free by design (`RequestContext`: clone http+token, drop lock, fetch unlocked, one forced-refresh-and-retry). Writes and OAuth stay fully serialized under the client mutex.

## 6. Android sync & DND — do not add schedulers

Two drivers, one execution path. Keep it that way:

- **Primary**: self-rescheduling `AlarmManager` exact-alarm chain (`SyncAlarmReceiver`, `setExactAndAllowWhileIdle`, re-armed at `now + interval`). **Backstop**: slow `PeriodicWorkRequest` (60 min) in case the chain is cancelled. Both funnel into `SyncWorker.doRemoteWork()` under `syncLock` + `SyncStateManager`'s `@Synchronized` read-diff-write. There is **no foreground `SyncService`** (removed deliberately). Never add a third scheduler or enqueue a `SyncWorker` on app resume — two unsynchronized writers to `sync_state.json` caused the historical duplicate/missing-notifications bug.
- **Interval floor 15 min** (`MIN_PERIODIC_INTERVAL_MILLIS`). Clamp in both `Settings.svelte` and Kotlin/Rust.
- **Exact alarms**: both sync and DND use `setExactAndAllowWhileIdle()`. On Android 13+ (`targetSdk 36`) this needs user-granted `SCHEDULE_EXACT_ALARM`; `MainActivity.onResume()` prompts once and re-arms. Without grant it falls back to inexact (Doze may defer hours). Never declare `USE_EXACT_ALARM` (Play Store risk).
- **`SyncStateManager` is a shared singleton `object`** — every read-then-write of `sync_state.json`/`cachedState` goes through its locking, no side paths.
- **JNI** (`Java_com_joris_friday_*` in `jni.rs`): one shared Tokio runtime, never per-call. `set_data_dir()` (not `AppHandle`) wires the SyncWorker's token store location.

## 7. Conventions

**Frontend (Svelte 5 / TS):** runes (`$state`/`$derived`/`$effect`), no legacy reactive `let`. API via `#lib/api.ts`, try/catch with string errors. `Promise.allSettled()` for parallel fetches. Dutch user-facing text. Sanitize remote HTML at the boundary (`sanitize.ts`, DOMPurify); every `{@html}` gets already-safe markup. Tauri events (`auth-callback`/`auth-success`/`auth-error`) listened in `$effect` with cleanup. Keep `src-tauri/src/ai/grade_calc.rs` in sync with `src/lib/grades/predictor.ts` (Rust port). AI tools + system prompt come from `shared/ai-spec/` (`tools.json`, `prompt.nl.md`) — never hand-edit defs or prompt text in `web-ai-tools.ts`/`ai.ts`/`tools.rs`/`ai_client.rs`; `pnpm test` runs `ai-parity.test.ts` which fails on drift. AI mirrors: `ai-budget.ts` ↔ `ai/budget.rs` (same caps), `ai-time.ts` ↔ `ai/time.rs` (Amsterdam), web loop (`ai-loop.ts`) ↔ desktop loop (`commands/ai.rs`, 8 rounds both); notes `ai_notes.json` ↔ `friday-ai-notes` IDB; chats live in `friday-ai-chats` IDB on both builds (cleared on logout); diagnostics ring buffer (50, no content/keys) via `ai-diagnostics.ts` ↔ `get/clear_ai_diagnostics`. Desktop streams via provider `chat_stream` and emits `ai-activity` events the UI renders live; web streams via `aiProxyStreamChat` SSE with plain-JSON fallback.

**Backend (Rust):** `#[tauri::command]`, `State<'_, SharedClient>`, `Result<T, String>`, `.map_err(|e| e.to_string())?`. Lock via `.lock().await`. Serde `PascalCase` renames; `*Response { Items: Vec<T> }` wrappers. `MagisterClient::new()` has a 30s timeout — reuse it, don't build ad-hoc clients.

**MCP & time:** tool definitions stay in `shared/ai-spec/tools.json` (+ `prompt.nl.md`/`router.json`); the hand-mirrored table in `mcp/tools.rs` has a Rust parity test and must stay in sync (names, packs, scopes, write flags). MCP/AI dates are Europe/Amsterdam: naive input = Amsterdam wall-clock, `Z`/offset = instant, output `yyyy-MM-dd` + ISO with offset and `meta.tz`/`meta.now`; DST gap/overlap gives a Dutch error. `mcp_server.rs` loopback default, LAN mode only private peers + local Host + no Origin + token ≥32 chars + throttle. Grade-returning tools go through `filter_hidden_grades` / `grade-reveal.ts` fail-closed. Never use `toISOString().slice(0,10)` for local dates: use `src/lib/local-date.ts` (guard test `no-utc-date-slice.test.ts`).

**Web/API:** `web-api` stays stateless (no DB, no sessions, per-request Bearer). CORS `ALLOWED_ORIGINS` unset = permissive is intentional. Keep `/health` (JSON) and `/ping` (2-byte `OK` for size-limited uptime monitors).

**Docs:** `fixes/klaar/` holds finished fix notes; the top-level `fixes/*.md` diagnosis files are the record — don't delete them.

## 8. Versioning & commits

- Version lives in three places, bump together: `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (`[[package]] name = "friday"` entry).
- Commit style: `fix(scope): … (x.y.z)` / `feat(scope): … (x.y.z)`, e.g. `fix(auth): dedupe concurrent refresh storm (2.9.5)`.
- Only commit/amend/push/PR on explicit request. Before committing: `git status`, `git diff`, stage only intended files, never commit secrets.

## 9. MCP & plugin routing — use these, don't guess

All servers below are already connected (`opencode mcp list` = 9). Call their tools directly when the trigger matches; don't re-explain, don't ask permission.

| Server               | Trigger — use when…                                                                                                                                                          | Skip when…                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `svelte`             | Svelte 5 runes, SvelteKit routing/build, `svelte-check` errors, new components in `src/lib/components/` or `src/routes/`. Run its autofixer before sending Svelte code back. | Rust/Kotlin-only change.                                  |
| `tailwindcss`        | Tailwind 4 utilities, M3 tokens (`--m3-*` in `src/app.css`), dark/AMOLED variants.                                                                                           | Inline styles would do; Rust/Python files.                |
| `tauri`              | Tauri v2 commands, plugins (`deep-link`, `opener`, `dialog`, `log`), capabilities, `tauri.conf` / Android target config.                                                     | Pure web/PWA question with no Tauri surface.              |
| `android-mcp-server` | Only when touching `src-tauri/gen/android/` Kotlin, `SyncWorker`/alarms/DND, or needing emulator/device state.                                                               | Desktop/web-only work.                                    |
| `context7`           | Versioned library docs: Axum, `idb`, Vite, SvelteKit, Tauri APIs, CLI flags. `resolve-library-id` first, one concept per `query-docs`. Prefer over websearch for API syntax. | Refactoring, business logic, code review.                 |
| `tavily`             | Current info beyond cutoff: Magister API changes, store/Play policies, CVEs, release news.                                                                                   | Anything answerable from repo or library docs.            |
| `playwright`         | After frontend changes: verify via `pnpm dev` (`:1420`) or `pnpm build` output — page renders, no console errors, PWA `manifest`/`service-worker` intact.                    | Rust-only or Kotlin-only change.                          |
| `gh_grep`            | Unsure of a Tauri/Svelte/Rust pattern — search real GitHub usage examples.                                                                                                   | You already have authoritative docs from `context7`/repo. |
| `docx-mcp`           | Never in this repo. No `.docx` workflow here.                                                                                                                                | Always.                                                   |

Rules:

- Frontend component work → `svelte` + `tailwindcss`; verify with `playwright`, not just `pnpm check`.
- Driving the desktop app with the `tauri_*` MCP tools → `pnpm dev:tools` (§1), never plain `pnpm tauri dev`. It merges `src-tauri/tauri.devtools.conf.json`, which adds the `mcp-bridge:default` capability the bridge needs to return script results. That permission cannot live in `capabilities/default.json`: the plugin is optional, so a non-devtools `cargo check`/`tauri build` fails with `Permission mcp-bridge:default not found`. After the app is up, `driver_session` (port 9223) → `webview_*`/`ipc_*`. `webview_interact`'s `swipe` does not produce usable `PointerEvent`s for the card gestures; dispatch `PointerEvent`s via `webview_execute_js` instead.
- Rust `commands/`/`client.rs` work → `context7` (Axum/Tauri docs) + `gh_grep` for patterns; never invent Magister endpoints — check `client.rs`/`magister-core` first.
- Android sync/DND work → read §6 + `fixes/` first, then `android-mcp-server` only for device/Kotlin checks.
- Secrets: tokens live in OS keyring / browser IndexedDB (§5). Never `read`/`grep` `.env`, `tokens.json`, `sync_state.json` — the `env-protection` plugin blocks this.
- Package manager is `pnpm` only (§1) — the `pnpm-guard` plugin blocks `npm`/`yarn` in shell commands (`npx -y` stays allowed for MCP servers).

Plugins (`.opencode/plugins/`, auto-loaded hooks, no prompt incantation needed): `env-protection.js` (blocks secret-file reads), `pnpm-guard.js` (blocks npm/yarn).

## 10. AI architecture (profiles, packs, router, loop)

- **Profiles** live in `shared/ai-spec/profiles.json`: `lite` (Groq/8B, 4k input target, 2k history, 1.5k result / 6k turn caps, 1024 max tokens), `standard` (10k target, 8k history, 4k/16k, 2048), `full` (today's 24k history, 6k/24k, 8192). `ai-profile.ts` ↔ `ai/profile.rs`; auto picks lite for Groq and `(1b|3b|7b|8b|mini|small|flash-lite|gemma)` models; the user can override in Settings → AI-modus.
- **Tool packs**: every tool in `tools.json` carries a `pack` (`core`, `calendar`, `homework`, `tests`, `grades`, `messages`, `plan`, `notes`, `reminders`, `info`, `search`). `shared/ai-spec/router.json` holds the Dutch keyword rules; `ai-router.ts` ↔ `ai/router.rs` select packs deterministically (no LLM call), always keep `core`, and trim whole packs to the profile's tool cap. Update both sides and `router-cases.json` when adding a tool. The `search` pack holds the completeness tools (calendar/grades/messages/everything search, day/week overview, upcoming tests, unfinished homework, subjects/teachers) so weak models don't get every schema on each request; MCP exposes all packs.
- **Prompt** `prompt.nl.md` is CORE + optional `PACK_*` sections. `full` keeps the `{{TOOL_LIST}}` block; `packs`/`core` rely on tool schemas and send only the selected packs (`core` = plan + tests). `ai-spec.ts` ↔ `ai/spec.rs` render the same section order.
- **Budgets**: `ai-budget.ts` ↔ `ai/budget.rs` take per-profile result/turn caps; `fitHistoryForRequest` uses the profile history budget; lite summarizes dropped turns deterministically (no extra LLM call).
- **Loop checks** (`ai-loop.ts` ↔ `commands/ai.rs`): no-tool replies are verified before accepting "done" — promises or missing write actions trigger up to two nudges; false write claims are replaced with "Er is nog niets gewijzigd."; identical calls reuse the cached result; profiles set max rounds (12/12, lite 8). Argument repair (`ai-args.ts` ↔ `ai/args.rs`) runs before dispatch: scalar coercion, Dutch dates/times, fuzzy tool names (distance ≤ 2).
- **Rate limits** (`ai-errors.ts` ↔ `ai/rate_limit.rs`): parse Groq/OpenAI 429 text (`TPM/TPD/RPM/RPD`, limit/used/requested, “try again in 35s / 1m3.5s”), wait up to 90 s with a Dutch status line, and stop with the daily-limit message for TPD/RPD or longer waits. Shared scrubbed fixtures: `rate-limit-cases.json`. Do not log or show raw provider text to users.
- **Planner** (`web-planner.ts` ↔ `ai/schedule.rs`): test detection scans 35 days and reads lesson notes + homework text + assignment titles with confidence high/medium/low; placement balances across days under a 150/240-minute daily cap instead of earliest/latest-fit. Shared cases: `test-detection-cases.json`; settings accept `maxStudyMinutesPerDay` / `maxStudyMinutesFreeDay`.
- When changing any of these, run `pnpm test` (parity, router, args, budget) and `cd src-tauri && cargo test --lib` (profile, router, args, test_detection, schedule).

## 11. Tooling — formatter & GitHub CLI

- **Formatter:** OpenCode auto-formats edited files (`"formatter": true` in global `opencode.jsonc`). Frontend = prettier 3 + `prettier-plugin-svelte` (devDeps, `.prettierrc`); Rust = `rustfmt`/`cargo fmt`. Existing files predate prettier — don't bulk-reformat; formatting applies to new edits. Check with `pnpm exec prettier --check .` and `cargo fmt --check`.
- **`gh` CLI** (`~/.local/bin/gh`, no sudo install): authenticated agent access to issues, PRs, and Actions. Prefer `gh` over inventing URLs:
  - `gh issue list --repo jpdeerenberg/friday` / `gh issue view <n>` / `gh issue create`
  - `gh pr list|view|create|checkout` (see also `opencode pr <number>`)
  - `gh run list --workflow=release.yml` / `gh run view <id> --log-failed` (triage `deploy-web.yml`/`release.yml` failures with this, not the GitHub web UI)
  - Scope reads first (`view`/`list`), write (`create`/`merge`) only on explicit request — same rule as commits (§8).

## 12. Size budget (Android)

- **Build command:** `pnpm tauri android build --apk --target aarch64 --split-per-abi` for every release/local build. A plain `--apk` build packages four ABIs (~4× the native code); never build 4 ABIs locally.
- **Budget:** CI fails the Android release job when the APK is above **20 MB** (`APK_SIZE_BUDGET_MB` in `.github/workflows/release.yml`, 20 × 1024 × 1024 bytes; v2.24.1 measures 16.74 MiB). Every release prints `scripts/apk-size-report.sh` into the job summary and the log.
- **Before adding** a dependency with native code or a big JS library, measure with `scripts/apk-size-report.sh <apk>` on an arm64 build and keep the change only if it actually helps (or is worth the cost).
- **Do not set `panic = "abort"`**: `jni.rs` and `secure_store.rs` rely on `catch_unwind`, and `magister-core/src/tls.rs` expects a panic to kill only one task. Do not lower the Rust release `opt-level` either — speed wins over size there.
- **APK file size ≠ installed size** on the phone. The budget covers the downloaded APK; both metrics and the before/after numbers are in [fixes/app-size/baseline.md](fixes/app-size/baseline.md).
