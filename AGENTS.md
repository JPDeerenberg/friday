# Friday — AI Agent Guidelines

> Companion for humans: [README.md](./README.md) (live demo, self-hosting, contributing).
> This file is the operational reference for AI coding agents working in this repo.

## 1. Quick commands

```bash
pnpm install                    # install frontend deps (pnpm only, never npm/yarn)
pnpm dev                        # Vite dev server on :1420 (LAN-reachable, phone testing)
pnpm build                      # frontend-only static build → build/
pnpm check                      # svelte-kit sync + svelte-check (type-check)
pnpm exec prettier --check ./path/to/file  # prettier + prettier-plugin-svelte on touched files
pnpm test                       # all src/**/*.test.ts via scripts/run-tests.mjs (node, no early exit)
pnpm test:tz                    # full TZ matrix: Europe/Amsterdam, UTC, America/Los_Angeles, Pacific/Auckland
pnpm tauri dev                  # full desktop app (frontend + Rust backend)
pnpm dev:tools                  # = tauri dev + devtools feature + `src-tauri/tauri.devtools.conf.json` (MCP automation bridge; use this one, see §9)
pnpm tauri build                # desktop production binary
pnpm tauri android build --apk --target aarch64 --split-per-abi  # Android APK, arm64 only (needs Android SDK + JDK 17)
bash scripts/build-mac.sh       # macOS universal .app/.dmg, ad-hoc signed (macOS only)
bash scripts/build-ios-ipa.sh   # unsigned iOS IPA for Sideloadly (macOS + full Xcode)
pnpm build && node scripts/check-sw-precache.mjs  # verify service-worker precache (shell + routes, no PDF/DOCX)

cd src-tauri && cargo check --lib   # fast Rust compile check (~30s)
cd src-tauri && cargo test --lib    # Rust tests (wiremock; full build takes several minutes)
cd crates/magister-core && cargo test    # shared Magister protocol crate
cd crates/friday-auth && cargo test     # shared Tauri-free auth/client/token crate
cd crates/friday-notifier && cargo test # standalone desktop notification service
cd crates/somtoday-core && cargo test   # Somtoday protocol crate (mock-flow tests included)
cd crates/web-api && cargo test         # stateless web API tests
cd crates/web-api && PORT=3000 cargo run   # stateless web API for web dev (add --features somtoday for Somtoday routes)
python3 scripts/security-report.py         # refresh dependabot-alerts.md from all GitHub security surfaces
GROQ_API_KEY=... node scripts/ai-eval.mjs   # Groq compact-layout eval: 20 questions/model, first request only, 30 s apart; no key prints "not run"
~/.local/bin/render deploys create srv-dbhga7o473hc739tvkl0 --wait --confirm  # redeploy hosted web-api (see §8)
```

- Node 22+, pnpm 9+, stable Rust toolchain (Render/Docker web-api builder uses `rust:1.94-bookworm`). Android builds need Android SDK + JDK 17; macOS builds need macOS (full Xcode for iOS; `xcodegen`/CocoaPods/`libimobiledevice` for iOS).
- `pnpm test` runs `scripts/run-tests.mjs`: discovers every `src/**/*.test.ts`, errors on duplicates, applies `--import ./src/lib/test-hooks-register.ts` to the files that need DOM shims (see the allow-list in the runner), runs files in parallel (up to 4) per timezone without early exit and prints a summary. `pnpm test:tz` runs the same suite sequentially under `Europe/Amsterdam,UTC,America/Los_Angeles,Pacific/Auckland`. New `*.test.ts` files are picked up automatically.
- When everything is valid: bump version (`package.json` + `src-tauri/Cargo.toml` + `src-tauri/Cargo.lock`) and commit. `src-tauri/tauri.conf.json` version field is stale — leave it (release workflow syncs it; Android Gradle reads `package.json`). A Render web-api redeploy does not need a version bump (§8).

### Android emulator (local)

- Start: `~/android-sdk/emulator/emulator -avd friday -no-audio -no-boot-anim -gpu swiftshader_indirect &` (add `-no-window` for headless). Wait: `adb wait-for-device && adb shell getprop sys.boot_completed` (`1` = ready, ~40 s cold). Stop: `adb emu kill`.
- The `friday` AVD is **x86_64**, so the arm64 release APK won't install (`INSTALL_FAILED_NO_MATCHING_ABIS`). Build an x86_64 debug APK with JDK 17: `JAVA_HOME=/home/joris/.local/jdk17 ANDROID_HOME=$HOME/android-sdk pnpm tauri android build --apk --target x86_64 --debug --split-per-abi`; output `src-tauri/gen/android/app/build/outputs/apk/x86_64/debug/app-x86_64-debug.apk` (debug-signed). Package is `com.joris.friday` (not `nl.joris.friday`), activity `.MainActivity`.
- `pnpm tauri android build` modifies the tracked `src-tauri/gen/android/app/src/main/AndroidManifest.xml` (duplicates auto-generated deep-link filters); restore after building: `git checkout -- src-tauri/gen/android/app/src/main/AndroidManifest.xml`.
- Install/run: `adb install -r <apk>`, `adb shell am start -n com.joris.friday/.MainActivity`, logcat `adb logcat -s RustStdoutStderr:* Friday:*` (also `FridayDnd:*`, `FridaySyncWorker:*`, `FridaySyncAlarm:*`).
- Useful adb grants for device checks: `adb shell pm grant com.joris.friday android.permission.POST_NOTIFICATIONS`, `adb shell cmd notification allow_dnd com.joris.friday`, `adb shell appops set com.joris.friday SCHEDULE_EXACT_ALARM allow`, `adb shell cmd deviceidle whitelist +com.joris.friday`.
- DND Doze test: `adb shell dumpsys deviceidle enable`, `adb shell dumpsys deviceidle force-idle`, check `adb shell settings get global zen_mode` / `adb shell dumpsys notification | grep 'Friday – lessen'` / `adb shell dumpsys alarm | grep DND_RECONCILE`, then undo with `adb shell dumpsys deviceidle unforce`.
- WebView inspection (debug builds): `adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof com.joris.friday | tr -d '\r')`, then `curl http://127.0.0.1:9222/json/list`; demo mode is reachable from the login screen (`Bekijk demo`). If `android-mcp-server` is not connected (check `opencode mcp list`), adb is the supported path; no emulator MCP server is installed by default.
- UI checks: `adb shell uiautomator dump /sdcard/window.xml` + `adb pull`. The emulator's 3-button nav overlaps the app's bottom nav, so target nav buttons at their top edge or use WebView DevTools/sidebar.

## 2. What this repo is

Friday is an unofficial Magister school client (agenda, grades, messages, assignments, absences, etc.) with an optional read-only Somtoday provider (web; desktop behind opt-in feature flags) and several distributable forms from one SvelteKit codebase:

| Form                                                                                                                                                                                                      | How it runs                                                  | Auth                                                                                                     | Backend                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| **Desktop** (Windows/Linux via `pnpm tauri build`; macOS universal DMG via `scripts/build-mac.sh`/CI)                                                                                                     | Tauri v2 webview + Rust (optional `friday-notifier` sidecar) | OAuth in system browser, `m6loapp://` deep-link callback                                                 | Rust commands in `src-tauri/`               |
| **Android** (APK via `pnpm tauri android build --apk --target aarch64 --split-per-abi`; CI release + F-Droid repo)                                                                                        | Tauri v2 + Kotlin                                            | Same OAuth deep-link                                                                                     | Rust + Kotlin (`SyncWorker`, JNI)           |
| **iOS** (unsigned IPA via `scripts/build-ios-ipa.sh`/CI, sideloaded with Sideloadly; `FridayWidget` widget extension, compile-verified, on-device under sideload unverified; iOS notifications not wired) | Tauri v2 + Rust                                              | Same OAuth deep-link                                                                                     | Rust commands in `src-tauri/`               |
| **Web / PWA** (live at https://fridayapp.nl, self-hostable)                                                                                                                                               | Static SvelteKit SPA + stateless `web-api`                   | Magister school+username+password form (one login call, never stored); optional read-only Somtoday login | `crates/web-api` (Axum, no DB, no sessions) |

Dutch UI throughout. AI is opt-in with the user's own provider key; MCP is native-only; the web/PWA has offline cache and a `?demo=1` fictional-data mode. Unofficial Magister client — see README disclaimer.

## 3. Repo map

```
src/                          SvelteKit SPA (adapter-static, SPA fallback index.html, PWA service worker)
  routes/                     dashboard, calendar, grades, messages, assignments,
                              afwezigheid, activiteiten, bronnen, leermiddelen,
                              studiewijzers, ai-schedule, todos, friends, spellen,
                              profile, settings, login, dev (gallery)
  lib/                        api.ts (Tauri invoke wrappers), backend.ts (Tauri/Web seam),
                              web-session.ts / web-tier-b.ts (web transport + aggregation),
                              provider.ts + somtoday-*.ts (Magister/Somtoday provider seam),
                              stores.ts (global state), cache.ts (TTL IndexedDB),
                              offline*.ts (persistent offline IndexedDB fallback),
                              demo/ (isolated fictional demo data), grades/,
                              components/*.svelte + components/dashboard/* +
                              components/ai-schedule/* + components/settings/*.svelte
                              (M3 design system / page widgets), local-date.ts,
                              updates.ts + components/UpdateDialog.svelte,
                              dashboard-layout.ts + dashboard-data.ts, web-planner.ts,
                              test-detection.ts, plan-*.ts, stocks-*.ts, notify-*.ts,
                              sync-*.ts, friends-*.ts, todos*.ts, xp-*.ts, quests*.ts,
                              cards*.ts, games/, trusted-time.ts, sanitize.ts,
                              markdown.ts, ...
                              AI support modules: ai.ts (web loop wiring),
                              web-ai-tools.ts (web Tier-B tool executor),
                              ai-loop.ts (profile rounds, compact expansion,
                              formatResult, dedupe, tool_use_failed retry,
                              activity/text hooks), ai-profile.ts (profiles +
                              toolLayout), ai-spec.ts (static/dynamic prompt),
                              ai-compact.ts (six compact tool defs + expandCall),
                              ai-format.ts (compact plain-text results),
                              ai-prefetch.ts (compact prefetch planner),
                              ai-budget.ts (per-profile result/turn caps),
                              ai-args.ts (arg/name repair), ai-errors.ts (taxonomy +
                              Dutch messages), ai-time.ts (Europe/Amsterdam NOW),
                              ai-router.ts (legacy pack router), ai-context.ts,
                              ai-schedule*.ts (Friday's Plan),
                              ai-notes.ts + web-ai-notes-store.ts (AI Geheugen),
                              ai-chats.ts + web-ai-chats-store.ts (chat persistence),
                              ai-files.ts (paged attachment text), ai-diagnostics.ts
                              (ring buffer), web-ai-store.ts /
                              web-ai-schedule-store.ts; ai-stream tests (SSE framing)
  app.css / app.html / hooks.client.ts / service-worker.js / ...
scripts/                      run-tests.mjs (discovery + TZ matrix), mcp-smoke.mjs,
                              ai-eval.mjs (Groq compact-layout eval), apk-size-report.sh,
                              build-mac.sh, build-ios-ipa.sh, changelog-section.mjs,
                              check-sw-precache.mjs, fetch-somtoday-refs.sh,
                              security-report.py, pkg-run.js
shared/ai-spec/               tools.json (54 tools), compact.json, prompt.nl.md, profiles.json,
                              prefetch.json, router.json + *-cases.json / test-signals*.json
shared/notify-spec/           golden notification diff fixtures (Rust + TS parity)
shared/somtoday-fixtures/     shared Somtoday map/flow fixture JSON
static/                       icons, manifest.webmanifest (PWA, nl), .well-known
                              (assetlinks.json, apple-app-site-association)
site/                         static landing/security/robots/sitemap files copied to gh-pages
src-tauri/src/                Rust backend (Tauri v2), commands registered in lib.rs
  commands/*.rs               activities, ai, ai_notes, ai_schedule, assignments, auth,
                              bronnen, calendar, diagnostics, export, files, grades,
                              leermiddelen, messages, notifications, quotes,
                              studiewijzers, widget_snapshot
  models/*.rs                 PascalCase Magister JSON → snake_case (serde renames)
  client.rs                   re-exports friday_auth + Tauri host shims (see §5)
  auth.rs / tls.rs            re-export magister_core (see §5)
  secure_store.rs             re-exports friday_auth::secure_store
  somtoday.rs / share_file.rs optional Somtoday commands / platform share helper
  bin/friday-mcp.rs           stdio MCP launcher (Cargo feature `mcp`, not default)
  mcp_server.rs / mcp/        built-in loopback/LAN HTTP MCP server, hand-mirrored
                              tool table, hidden-grade egress filter, auth/scopes/audit
  ai/                         args, attachment_reader, budget (TurnBudget, same caps
                              as TS), compact (compact tools), format (format_result),
                              grade_calc, prefetch, profile (profiles + tool_layout),
                              providers/{openai,anthropic,gemini}, rate_limit, router,
                              schedule, spec (include_str! of shared/ai-spec, static/
                              dynamic prompt), test_detection, time (Amsterdam), tools
  ai_client.rs                desktop provider calls / streaming / layout resolution
  desktop_notify.rs           tray + 60s fallback tick (notifier service owns when fresh)
  jni.rs                      Android-only JNI glue (shared Tokio runtime)
src-tauri/gen/android/        Kotlin: MainActivity, SyncWorker, SyncAlarmReceiver,
                              SyncStateManager, NotificationHelper, DndScheduler/Receiver,
                              CalendarChanges/PendingCalendarChanges, widgets,
                              Boot/Battery receivers, FridayBridge, ShareHelper
src-tauri/gen/apple/          generated Xcode project + iOS widget (FridayWidget)
src-tauri/gen/macos-widget/   macOS WidgetKit extension sources/project
crates/
  magister-core/              shared protocol: Magister auth flow, TLS, TokenSet, jsparser
  friday-auth/                Tauri-free client/session/secure_store/token-refresh lock
                              (shared by src-tauri and friday-notifier)
  friday-notifier/            standalone desktop notification service (lib + bin,
                              zbus notify-rust, no tauri; own release profile)
  somtoday-core/              Somtoday protocol: OAuth/PKCE, web form login, read-only
                              client, map/ops, optional mock + shared fixtures
  web-api/                    stateless Axum API: /, /health, /ping, /api/auth/*,
                              /api/magister/* proxy, /api/ai/*, /api/quotes, optional
                              /api/somtoday/* (feature `somtoday`); rate limits,
                              SSRF guard, Groq wire budget; Dockerfile included
  spike-password-login/       one-off login experiment, not shipped
Dockerfile.web / Caddyfile / docker-compose.yml   VPS self-host stack (Caddy TLS +
                              static SPA + /api reverse proxy to internal web-api)
crates/web-api/Dockerfile / render.yaml           split hosting: Render Docker service
                              (Blueprint `friday-api`; live service `friday-api-kdz4`, §8)
.github/workflows/
  deploy-web.yml              main → gh-pages branch (GitHub Pages custom domain
                              fridayapp.nl, build + site/ landing pages, VITE_SOMTODAY=1,
                              VITE_API_URL default https://friday-api-kdz4.onrender.com/api,
                              preserves /fdroid and CNAME)
  release.yml                 manual dispatch → draft GitHub Release: Windows/Linux/macOS
                              desktop, arm64 Android APK + F-Droid repo (gh-pages/fdroid),
                              unsigned iOS IPA; enforces 20 MiB APK budget
  security-audit.yml          scheduled/PR/manual: cargo audit (src-tauri, web-api,
                              magister-core) + pnpm audit --prod --audit-level=high
docs/                         ARCHITECTURE, BASELINE, INSTALL, MCP, NOTIFIER, PRIVACY,
                              SELF-HOSTING, WIDGETS (+ screenshots in docs/img/)
.opencode/plugins/            env-protection.js, pnpm-guard.js (auto-loaded hooks, §9)
fixes/                        local (gitignored) notes — don't delete: klaar/ has fix
                              notes + FRIDAY_AUTH_LOGOUT_DIAGNOSIS*.md and
                              friday-logout-sync-diagnosis.md; app-size/baseline.md;
                              speed/animations.md; SOMTODAY_INTEGRATION_PLAN_v5.md
```

## 4. Architecture & data flow

- **Routing**: custom, not file-based. `src/routes/+page.svelte` lazy-loads page components keyed by `$currentPage` store (`src/lib/stores.ts`: `currentPage`, `navigationStack`, `resumedAt`, `restoreStatus`). `+layout.svelte` owns auth-callback events and the hidden→visible resume signal. Pages/settings/widgets are capability-filtered per provider (`provider.ts`, `capability-ui.ts`).
- **Desktop/Android/iOS data path**: Svelte → `src/lib/api.ts` (`invoke()`) → Rust command (`src-tauri/src/commands/`) → `MagisterClient` (`client.rs`) → Magister REST (Somtoday desktop commands are optional behind the `somtoday` Cargo feature). Commands are `#[tauri::command]` functions (mostly `async`, some sync); most return `Result<T, String>`, a few return plain values.
- **Web data path**: Svelte → `backend.ts`/`web-session.ts` (`fetch`) → `web-api` (`/api/magister/*` Tier-A passthrough, `/api/auth/*` login/refresh/logout/schools, `/api/ai/*` validate/models/chat proxy, `/api/quotes`, optional `/api/somtoday/*` with feature `somtoday`) → Magister/SomToday/AI providers. Tokens stay in browser IndexedDB (`friday-session`); server holds nothing. Tier-B aggregation (grades shaping, planner, Somtoday map/ops, web export) runs in TypeScript (`web-tier-b.ts`, `somtoday-web.ts`, etc.); Tier-C auth/AI has dedicated endpoints. CORS is fail-closed: only origins listed in `ALLOWED_ORIGINS` get cross-origin access (same-origin Caddy needs none).
- **AI**: Web runs the TypeScript loop (`src/lib/ai.ts`, `ai-loop.ts`, `web-ai-tools.ts`); desktop/Android/iOS run the native loop (`src-tauri/src/commands/ai.rs`, `ai_client.rs`). Both pick `toolLayout` (compact for Groq/Groq host or `lite`, else full), render one static prompt per layout plus a per-turn dynamic block (NOW once per turn, notes, context; compact prefetch results) inserted before the newest user message, and call the provider directly (native) or through the `web-api` AI proxy (web). Shared behaviour is driven by `shared/ai-spec/` JSON + `prompt.nl.md` and `*-cases.json` fixtures run by both TS and Rust tests; see §10.
- **Build variants**: `BASE_PATH` env controls subpath (optional, for subdirectory hosting only). GitHub Pages serves fridayapp.nl at root, so do Tauri/Caddy/dev builds — leave `BASE_PATH` unset. `VITE_API_URL` is baked at web build time (`/api` default for same-origin Caddy; deploy-web defaults to `https://friday-api-kdz4.onrender.com/api` unless repo variable `VITE_API_URL` overrides). `vite.config.js` proxies `/api` → `WEB_API_TARGET` (default `http://localhost:3000`) in dev; `TAURI_ENV_PLATFORM` sets `__NATIVE_BUILD__` (drops web-only PDF/DOCX chunks from native builds) and disables SW registration. Somtoday is opt-in: frontend `VITE_SOMTODAY=1` (set in deploy-web and Dockerfile.web; default off), web-api `--features somtoday` (Dockerfile builds it; default off), desktop Cargo features `somtoday`/`somtoday-probe`/`somtoday-mock` (none default; mock never ships).
- **State & caching**: global state in `src/lib/stores.ts` (writable stores, `$store` in templates). App data cached to IndexedDB via `idb` (`cacheGet`/`cacheRefresh`, 5–30 min TTL, stale-while-revalidate); `offline.ts`/`offline-sync.ts` keep a separate no-TTL fallback copy (`friday-offline`) for network failures (Magister only; Somtoday stays live-only). Settings in `localStorage` (merge strategy); only the explicit allow-list in `sync-types.ts` travels in the `settings` sync category (secrets like `mcpToken` and device prefs stay local). Dashboard is layout-driven (`dashboard-layout.ts`): hidden widgets don't fetch, visible needs are fetched once via `dashboard-data.ts` with `Promise.allSettled()` (per-section errors). Demo mode (`?demo=1`) isolates storage/IndexedDB names and never touches real data. `trusted-time.ts` anchors daily/weekly rollover to server `Date` headers + a high-water mark.
- **Sync**: Friday Sync stores a document in a hidden Magister appointment (`Friday Sync`); entries merge by HLC/updatedAt/device (`sync-merge.ts`), tombstones persist with GC, budget preflight rejects oversized docs. XP ledger rides as per-device segments (`xp-ledger.ts`); stocks are append-only events (`trade:<uuid>` buys, `trade:sell:<hash>` sells, `trade:legacy:<hash>` legacy; `stocks-sync.ts`, `stocks-store.ts`) replayed deterministically so a trade pays at most once. Plan items are opaque local wall-clock strings.
- **Notifications / desktop notifier single-writer rule**: Android is Kotlin-only (`SyncWorker`/`SyncStateManager`, `NotificationHelper`). Web uses the TS engine (`notify-engine.ts` + `notify-diff.ts`, seen-state in IndexedDB `friday-notify`) with the Web Notification API. On desktop, when the Rust `friday-notifier` service heartbeat (`notifier_heartbeat.json`) is fresh (<3 min), the in-app TS engine must stand down and never deliver the categories the service owns; the 60 s Rust `notify-tick` + tray is only the fallback when no service runs. The service shares `friday-auth` (keyring tokens, 30 s `token_refresh.lock`) and never starts OAuth or clears tokens; hidden grade values must never leak into notifications/state/fixtures. Never add server-side web push or move Android notifications into TS.
- **Styling**: Tailwind CSS 4 + Material 3 semantic tokens (`--m3-*` in `src/app.css`). Dark default, AMOLED via `.mode-amoled`. Utility-first, `@apply` sparingly. Shared primitives in `src/lib/components/` (Button, Card, Chip, Switch, …).

## 5. Auth & token lifecycle — read this before touching `client.rs`

The implementation now lives in `crates/friday-auth` (Tauri-free) and `src-tauri/src/client.rs` re-exports it plus the Tauri host shims; the invariants below are unchanged and apply to the shared crate. The logout diagnosis docs are local under `fixes/klaar/` (`FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md` / `V2`–`V4`, `friday-logout-sync-diagnosis.md`).

- **`force_refresh(client, stale_access_token)` must keep its staleness guard.** N concurrent 401s (Dashboard fires ~6) queue on the client mutex; only the caller whose token is still live may trigger a real `refresh_token` grant. Removing the guard turns one expiry into N sequential token rotations and invites rate-limiting + races.
- **`acquire_refresh_lock` timeout is 30s — do not lower it.** The foreground app and background `SyncWorker` are separate processes sharing one rotating refresh token via the `token_refresh.lock` file. `AuthFlow::refresh_token()` has no internal timeout; a legitimate refresh under degraded network easily exceeds 5s. Failing open early causes a genuine `invalid_grant` → `restore_session()` wipes tokens (correct behavior for a dead session, catastrophic for a live one).
- Only `force_refresh` (used by lock-free `get_with_shared`/`get_bytes_with_shared`) force-expires. The `get`/`post`/`put`/`delete`/`patch` methods run under an already-held lock — leave them as-is. `jni.rs do_sync` batches one retry per sync, not per fetch.
- `TokenSet` shape/expiry lives in `magister-core` (`tokens.rs`); `client.rs` re-exports it. `TokenSetPersistence` splits secrets (OS keyring via `secure_store`) from metadata (`tokens.json`). `load_detailed()` distinguishes logged-out (`Ok(None)`) from transient store failure (`Err` → UI `unavailable`, retry, never wipe). `restore_session` wipes only on `is_rejected()` (`TokenRefreshRejected`/`NotAuthenticated`), never on transient failures.
- `GET` path is lock-free by design (`RequestContext`: clone http+token, drop lock, fetch unlocked, one forced-refresh-and-retry). Writes and OAuth stay fully serialized under the client mutex.
- Somtoday uses separate auth/session paths in `crates/somtoday-core` (web via `/api/somtoday/*`, desktop behind `somtoday` feature); it never shares or clears Magister tokens.

## 6. Android sync & DND — do not add schedulers

Two drivers, one execution path. Keep it that way:

- **Primary**: self-rescheduling `AlarmManager` exact-alarm chain (`SyncAlarmReceiver`, `setExactAndAllowWhileIdle`, re-armed at `now + interval`). **Backstop**: slow `PeriodicWorkRequest` (60 min) in case the chain is cancelled. Both funnel into `SyncWorker.doRemoteWork()` under `syncLock` + `SyncStateManager`'s `@Synchronized` read-diff-write. There is **no foreground `SyncService`** (removed deliberately). Never add a third scheduler or enqueue a `SyncWorker` on app resume — two unsynchronized writers to `sync_state.json` caused the historical duplicate/missing-notifications bug.
- **Interval floor 15 min**: `MainActivity.MIN_SYNC_INTERVAL_MINUTES = 15L`; 900 s / 15 min clamps in `Settings.svelte`, `stores.ts`, `commands/notifications.rs`, `MainActivity` (`900..86400`) and `SyncAlarmReceiver`.
- **Exact alarms**: sync and DND use `setExactAndAllowWhileIdle()` when allowed. From Android 12 / API 31 (`Build.VERSION_CODES.S`; `targetSdk 36`) this needs user-granted `SCHEDULE_EXACT_ALARM`; `MainActivity.onResume()` prompts once and re-arms (Settings also links to the exact-alarm screen). Without grant it falls back to inexact `setAndAllowWhileIdle()` (Doze may defer hours). Never declare `USE_EXACT_ALARM` (Play Store risk).
- **`SyncStateManager` is a shared singleton `object`** — every read-then-write of `sync_state.json`/`cachedState` goes through its locking, no side paths.
- **JNI** (`Java_com_joris_friday_*` in `jni.rs`): one shared Tokio runtime, never per-call. `set_data_dir()` (not `AppHandle`) wires the SyncWorker's token store location.

## 7. Conventions

**Frontend (Svelte 5 / TS):** runes (`$state`/`$derived`/`$effect`), no legacy reactive `let`. API via `#lib/api.ts`, try/catch with string errors. `Promise.allSettled()` for parallel fetches. Dutch user-facing text. Sanitize remote HTML at the boundary (`sanitize.ts`, DOMPurify); every `{@html}` gets already-safe markup. Tauri events (`auth-callback`/`auth-success`/`auth-error`) listened in `$effect` with cleanup. Keep `src-tauri/src/ai/grade_calc.rs` in sync with `src/lib/grades/predictor.ts` (Rust port). AI tools + prompt come from `shared/ai-spec/` (`tools.json`, `compact.json`, `prefetch.json`, `profiles.json`, `prompt.nl.md`) — never hand-edit defs or prompt text in `web-ai-tools.ts`/`ai.ts`/`tools.rs`/`ai_client.rs`; `pnpm test` runs `ai-parity.test.ts` which fails on drift. Shared AI behaviour gets a `*-cases.json` (or `test-signals*.json`) fixture in `shared/ai-spec/` read by both TS and Rust tests. AI mirrors: `ai-budget.ts` ↔ `ai/budget.rs` (same caps), `ai-time.ts` ↔ `ai/time.rs` (Amsterdam), `ai-profile.ts` ↔ `ai/profile.rs`, `ai-spec.ts` ↔ `ai/spec.rs` (static/dynamic prompt), `ai-compact.ts` ↔ `ai/compact.rs`, `ai-format.ts` ↔ `ai/format.rs`, `ai-prefetch.ts` ↔ `ai/prefetch.rs`, `ai-args.ts` ↔ `ai/args.rs`, `ai-errors.ts` ↔ `ai/rate_limit.rs` (rate-limit parsing/messages), `ai-router.ts` ↔ `ai/router.rs` (legacy, not used for chat tool selection), web loop (`ai-loop.ts`) ↔ desktop loop (`commands/ai.rs`; rounds 8 for lite, 12 for standard/full); notes `ai_notes.json` ↔ `friday-ai-notes` IDB; chats live in `friday-ai-chats` IDB on both builds (cleared on logout); diagnostics ring buffer (50, no content/keys) via `ai-diagnostics.ts` ↔ `get/clear_ai_diagnostics`. Desktop streams via provider `chat_stream` and emits `ai-activity` events the UI renders live; web streams via `aiProxyStreamChat` SSE with plain-JSON fallback. Somtoday protocol lives in `crates/somtoday-core`; web maps/ops in `src/lib/somtoday-*.ts`, desktop commands in `src-tauri/src/somtoday.rs`.

**Backend (Rust):** `#[tauri::command]`, `State<'_, SharedClient>`, `Result<T, String>`, `.map_err(|e| e.to_string())?`. Lock via `.lock().await`. Serde `PascalCase` renames; `*Response { Items: Vec<T> }` wrappers. `MagisterClient::new()` has a 30s timeout — reuse it, don't build ad-hoc clients.

**MCP & time:** tool definitions stay in `shared/ai-spec/tools.json` (+ `prompt.nl.md`/`router.json`); the hand-mirrored 54-tool table in `mcp/tools.rs` has a Rust parity test and must stay in sync (names, packs, scopes, write flags). MCP/AI dates are Europe/Amsterdam: naive input = Amsterdam wall-clock, `Z`/offset = instant, output `yyyy-MM-dd` + ISO with offset and `meta.tz`/`meta.now`; DST gap/overlap gives a Dutch error. Static prompts contain no date/time; NOW renders once per turn in the dynamic block. `mcp_server.rs` loopback default (`127.0.0.1:4721/mcp`), LAN mode only private peers + local Host + no Origin + token ≥32 chars + throttle; writes also require `allow_write` and scopes. Grade-returning tools go through `filter_hidden_grades` / `grade-reveal.ts` fail-closed. Never use `toISOString().slice(0,10)` for local dates: use `src/lib/local-date.ts` (guard test `no-utc-date-slice.test.ts`).

**Web/API:** `web-api` stays stateless (no DB, no sessions, per-request Bearer). CORS fails closed: `ALLOWED_ORIGINS` unset/empty = no cross-origin access; set comma-separated origins for split Pages+Render, while same-origin Caddy needs none (comments in `.env.example`/`docker-compose.yml` saying "Unset = permissive" are stale). Keep `/health` (JSON `status` + web-api crate `version`) and `/ping` (2-byte `OK` for size-limited uptime monitors); `/` is a JSON endpoint index. Body-size caps, concurrency limits, per-IP/global rate limits with `429` + `Retry-After`, SSRF host guard for AI proxy, fixed-host `/api/quotes`, and optional `/api/somtoday/*` are intentional — don't weaken them.

**Docs & notes:** `docs/` holds architecture, install, self-hosting, privacy, MCP, notifier, widgets and baseline. `fixes/` is local/gitignored — `fixes/klaar/` has fix notes and the auth/logout diagnosis docs (`FRIDAY_AUTH_LOGOUT_DIAGNOSIS*.md`, `friday-logout-sync-diagnosis.md`), plus `fixes/app-size/baseline.md`, `fixes/speed/animations.md`, and `fixes/SOMTODAY_INTEGRATION_PLAN_v5.md`; don't delete them.

## 8. Versioning, commits & deployments

- Version lives in three places, bump together: `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (`[[package]] name = "friday"` entry). `src-tauri/tauri.conf.json` version field is stale — leave it (release workflow syncs it; Android Gradle reads `package.json`).
- Commit style: `fix(scope): … (x.y.z)` / `feat(scope): … (x.y.z)`, e.g. `fix(auth): dedupe concurrent refresh storm (2.9.5)`.
- Only commit/amend/push/PR on explicit request. Before committing: `git status`, `git diff`, stage only intended files, never commit secrets.
- **Pushing to GitHub requires explicit permission from the repository owner.** Local commits are allowed without asking unless the user explicitly requests a push. Never run `git push`, force-push, push tags, create/merge PRs, dispatch workflows, or start releases without asking and waiting for the owner's explicit yes — even if a plan or instructions file the user provides says pushing or running the release workflow is allowed.
  - **Approval workflow (OpenCode `github-guard` + `.githooks/pre-push`):** run the normal command (`git push ...`, `gh pr create ...`, etc.). The guard blocks it and tells the AI to stop, ask the user in chat, and wait for an explicit yes. After the user says yes, rerun the exact command with ` -accepted-by-user` appended (e.g. `git push origin main -accepted-by-user`); the plugin strips the marker before execution, sets `FRIDAY_PUSH_ACCEPTED_BY_USER=1` for the pre-push hook, and OpenCode still shows the user an `ask` permission prompt (`.opencode/opencode.jsonc`).
  - Compound/shell-chained guarded commands (`cd x && git push ...`, `;`, `|`, `$(...)`, backticks, newlines) are rejected even with the marker; use the shell tool's working directory instead of `cd ... &&`.
  - `git push <args> -accepted-by-user` is not a real git flag: it works only through the guarded OpenCode shell plugin; raw git rejects it and `.githooks/pre-push` blocks pushes without the env flag.
  - This is a strong speed bump inside OpenCode, not an OS security boundary; credentials/OS isolation remain the final control (`--no-verify`, direct env vars, or non-OpenCode tools can bypass it).
- **GitHub Pages frontend:** `deploy-web.yml` runs on push to `main` for frontend/shared/static/site/config paths (or manual dispatch): builds with `VITE_SOMTODAY=1` and `VITE_API_URL = vars.VITE_API_URL || https://friday-api-kdz4.onrender.com/api`, overlays `build/` + `site/` onto `gh-pages` (preserves `/fdroid` and `CNAME`), and pushes. No version bump needed.
- **Render web API (active service):** `friday-api-kdz4`, id `srv-dbhga7o473hc739tvkl0`, URL `https://friday-api-kdz4.onrender.com`, branch `main`, Dockerfile `./crates/web-api/Dockerfile` (built with `--features somtoday`), region Frankfurt, free plan, health check `/health`, autoDeploy on commit. `render.yaml` is the Blueprint for new/self-hosted services (`friday-api`); other `friday-api-*` services in the workspace may be suspended — always target the active ID. Render CLI is at `~/.local/bin/render` (authenticated). AutoDeploy is configured, but the live deploy can lag behind `main`; verify the newest deploy's commit and redeploy explicitly when needed.
  - After committing/pushing changes that affect `web-api` or the web AI proxy (`crates/web-api/**`, proxy behaviour), redeploy explicitly — **no version bump required**:
    ```bash
    ~/.local/bin/render deploys create srv-dbhga7o473hc739tvkl0 --wait --confirm
    ```
    `--wait` streams build/deploy logs and exits non-zero if the deploy fails; default deploys latest `main` (use `--commit <sha>` to pin a commit, `--clear-cache` to bust Docker cache). Expect a few minutes for the Rust image build/deploy. Free instances sleep after ~15 min idle, so the first request after idle can take 30–60 s or briefly return 503 while waking.
  - Verify: `~/.local/bin/render deploys list srv-dbhga7o473hc739tvkl0 --output json` (newest deploy `status: "live"` with the intended commit), `~/.local/bin/render logs --resources srv-dbhga7o473hc739tvkl0 --tail` (or `--limit 100`), `curl -fsS https://friday-api-kdz4.onrender.com/health` (JSON `{"status":"ok","version":"..."}`; `version` is the `web-api` crate version, currently `0.1.0`, not the app version), and `curl -fsS https://friday-api-kdz4.onrender.com/ping` (`OK`).
- **Release / VPS:** `release.yml` is manual dispatch only and creates a draft GitHub Release with Windows/Linux/macOS desktop builds, arm64 Android APK + F-Droid repo, and unsigned iOS IPA. Self-hosted VPS stack: `docker compose up -d --build` after `cp .env.example .env` (`DOMAIN`, optional `ALLOWED_ORIGINS`, `RUST_LOG`); Caddy terminates TLS, serves the static SPA and proxies `/api/*` to the internal `web-api` (see `docs/SELF-HOSTING.md`). Known stale, so the VPS build currently fails: `Dockerfile.web` still `COPY`s the removed `svelte.config.js` (SvelteKit config is inline in `vite.config.js`); `.env.example`/`docker-compose.yml` "Unset = permissive" CORS comments are stale (API fails closed, §7).

## 9. MCP & plugin routing — use these, don't guess

Check `opencode mcp list` for the servers available in this session (connected set is session-dependent). Call their tools directly when the trigger matches; don't re-explain, don't ask permission.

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
- Rust `commands/`/`client.rs`/Somtoday work → `context7` (Axum/Tauri docs) + `gh_grep` for patterns; never invent Magister or Somtoday endpoints — check `client.rs`/`magister-core` or `crates/somtoday-core` first.
- Android sync/DND work → read §6 + `fixes/` first, then `android-mcp-server` only for device/Kotlin checks.
- Secrets: tokens live in OS keyring / browser IndexedDB (§5). Never `read`/`grep`/shell-cat `.env`, `tokens.json`, `token_refresh.lock`, `sync_state.json` — the `env-protection` plugin blocks the `read` tool on those files; avoiding grep/shell reads is policy, not enforced.
- Package manager is `pnpm` only (§1) — the `pnpm-guard` plugin blocks `npm`/`yarn`/`pnpm dlx` in shell commands (`npx -y` stays allowed for MCP servers).

Plugins (`.opencode/plugins/`, auto-loaded hooks, no prompt incantation needed): `env-protection.js` (blocks the `read` tool on `.env`, `tokens.json`, `token_refresh.lock`, `sync_state.json`), `pnpm-guard.js` (blocks npm/yarn/pnpm dlx).

## 10. AI architecture (profiles, layouts, compact tools, loop)

- **Profiles** live in `shared/ai-spec/profiles.json`: `lite` (7,500 input target, 2,000 history, 3,000 result / 9,000 turn caps, 1,536 max tokens, 8 rounds), `standard` (10,000, 8,000, 4,000/16,000, 2,048, 12 rounds), `full` (input cap unchanged, 24,000 history, 6,000/24,000, 8,192, 12 rounds). `ai-profile.ts` ↔ `ai/profile.rs`; auto picks `lite` for provider `groq` and `(^|[-_/])(1b|3b|7b|8b|small|flash-lite|gemma|gpt-oss-20b)($|[-_/])` models (`mini` removed); the user can override in Settings → AI-modus.
- **Layouts & prompt**: `toolLayout(provider, baseUrl, profileName)` returns `compact` for provider `groq`, host `api.groq.com`, or profile `lite` — even AI mode `full`; otherwise `full`. Compact always uses `lite` budgets via `profileForLayout`, whatever the mode; Settings → "Test met tools" goes through the same layout. `prompt.nl.md` is static per layout: `full` = HEAD + all PACK sections + TAIL_SHARED; `compact` = HEAD + COMPACT + TAIL_SHARED; no-tools = HEAD + NO_TOOLS + TAIL_SHARED. `DYNAMIC` (NOW sentence, notes, screen context) renders per turn via `renderDynamicBlock`; NOW is computed once per turn for all rounds/retries. Message order: static system prompt, older history, summary + recent facts system messages, dynamic system block, newest user message. Static prompts contain no date/time, so consecutive turns send byte-identical static prompt + tool list. `ai-spec.ts` ↔ `ai/spec.rs`.
- **Tools**: chat loops no longer route by packs (`router.ts`/`router.rs` + `router.json` remain with tests but are not used for chat tool selection). `full` offers every settings-allowed tool plus `plan_toevoegen` (same bulk-add semantics); `compact` offers the six tools from `shared/ai-spec/compact.json`: `agenda` (`start`/`end` → calendar events + AI schedule + assignments, merging results and noting failed/disabled parts), `zoek` (`search_everything`), `cijfers` (current school-year grade overview, optional `vak` filter), `plan_toevoegen` (items array, default `study_block`), `plan_wijzig` (`klaar`/`verwijder`, only `start` → move, otherwise update), and `run` (`tool` + optional `args` object or JSON string; description lists allowed real tools with `?` optional args, excluding covered/disabled tools). `ai-compact.ts` ↔ `ai/compact.rs` run `compact-cases.json`. `expandCall`/`expand_call` validates and expands compact calls before write detection, caps, staging, scope checks, diagnostics and trace; the model's original call name/id stays in the conversation with exactly one tool result per id; real allowed tools pass through; unknown/disabled/nested `run` targets are refused; missing required args return the full schema.
- **Results & prefetch**: `formatResult(value, maxChars)` renders compact model-facing text (tables `key|key` + rows, objects as `key: value` with nested arrays as tables, one-level flattening, datetimes `yyyy-MM-dd HH:mm`, newlines/`|` sanitized, id columns never dropped, whole rows dropped from the end with `(+N meer; gebruik offset)`, strings capped, errors stay JSON); UI, staged actions and trace keep structured data. `ai-format.ts` ↔ `ai/format.rs` run `format-cases.json`. In `compact` layout only, the newest user message is matched with whole-word rules from `prefetch.json` (`toets`/`toetsen`/`proefwerk`/`test` → upcoming tests 4 weeks; `cijfer`/`cijfers`/`gemiddelde`/`grade` → grade overview; `huiswerk`/`homework` → unfinished homework; `vandaag`/`morgen`/`rooster`/`les`/weekdays → agenda today+7; `plan`/`studieblok` → AI schedule today+7): at most 2 prefetches, only read tools from the spec that are settings-allowed, each result capped at 1,500 chars, errors ignored, result added under "Vooraf opgehaald" in the dynamic block and recorded in trace; a wrong match never changes which tools are offered. `ai-prefetch.ts` ↔ `ai/prefetch.rs` run `prefetch-cases.json`.
- **Batch plan writes**: `plan_toevoegen` with >3 items stages one `plan_add_batch` pending action and writes nothing; ≤3 items write directly as before. Validation is all-or-nothing (including lesson overlap), max 25 items; a batch counts as one plan write (per-turn cap 10). The preview card lists title + date/time per block with "Alles toevoegen"/"Annuleren"; confirm writes the batch once (second confirm fails), cancel writes nothing, and one grouped undo reverts the whole batch. All write routes (direct, `run`, compact, batch) keep confirmation, settings/scope checks, per-turn cap and undo; the model is told nothing was added yet.
- **Loop checks** (`ai-loop.ts` ↔ `commands/ai.rs`): reply verification nudges and the "Er is nog niets gewijzigd." replacement are gone (empty-reply fallback and the rounds-exhausted tools-disabled closing call remain). Identical calls reuse cached results; max rounds come from the profile (8 lite, 12 standard/full). Argument repair (`ai-args.ts` ↔ `ai/args.rs`) runs before dispatch: scalar coercion, Dutch dates/times, fuzzy tool names (distance ≤ 2). On Groq `tool_use_failed`, retry once with a system hint naming the problem (unknown tool → offered tool/`run`; bad args → error; closing round → text only). Rate-limit waiting/retry (up to 90 s) stays; on context overflow or an oversized-token 429 both loops trim history once and downgrade one profile step (`full`→`standard`→`lite`, lite is the floor), with a notice; reaching `lite` also switches layout to `compact`.
- **Wire safety** (`crates/web-api/src/ai.rs` ↔ `src-tauri/src/ai/providers/openai.rs`): on Groq, `fit_wire_budget` with tools present never drops tool definitions or cuts the system prompt — it drops the oldest whole history turns, then shortens the oldest tool results, then returns a clear Dutch "verzoek te groot" error; requests without tools keep the old trim order. The input budget is the profile `inputTargetTokens` (default/capped at 8,000) minus `max_tokens`; Groq output is capped at 2,048 tokens and `gpt-oss` models send `reasoning_effort: "low"`. Provider errors preserve a `tool_use_failed` marker even when the body lacks a machine `type`. Budget tests hold compact static prompt + tools ≤ 3,000 estimated tokens (`chars / 3.5`) and the first tool-result request + `maxTokens` under 8,000.
- **Rate limits** (`ai-errors.ts` ↔ `ai/rate_limit.rs`): parse Groq/OpenAI 429 text (`TPM/TPD/RPM/RPD`, limit/used/requested, “try again in 35s / 1m3.5s”), wait up to 90 s with a Dutch status line, and stop with a Dutch limit message for TPD/RPD (daily) or waits over 90 s (window/daily). Shared scrubbed fixtures: `rate-limit-cases.json`. Do not log or show raw provider text to users.
- **Planner** (`web-planner.ts` ↔ `ai/schedule.rs`): planning window is today through coming Sunday + following full week; test detection scans that window (from yesterday) through +28 days beyond window end and reads lesson info types/notes/homework text with confidence high/medium/low (shared detector also accepts assignment-title signals where callers provide them); placement balances across days under a 150/240-minute daily cap instead of earliest/latest-fit. Shared cases: `test-detection-cases.json`; settings accept `maxStudyMinutesPerDay` / `maxStudyMinutesFreeDay`.
- **Eval** `scripts/ai-eval.mjs`: 20 Dutch student questions with expected first tool/arguments (compact tools or `run` target); sends only the first model request per question, 30 s apart, defaults to Groq API IDs `openai/gpt-oss-20b` + `openai/gpt-oss-120b` sequentially once each (or `--model`; short aliases `gpt-oss-20b`/`gpt-oss-120b` accepted), fixed NOW clock, no retries, and prints "not run" without `GROQ_API_KEY`.
- When changing any of these, run `pnpm test` (parity, profile, compact, format, prefetch, router, args, budget, error, rate-limit, test-detection) and `cd src-tauri && cargo test --lib` (profile, compact, format, prefetch, router, args, rate_limit, test_detection, schedule, ai provider/commands), plus `cd crates/web-api && cargo test` (wire budget, reasoning_effort, tool_use_failed marker).

## 11. Tooling — formatter & GitHub CLI

- **Formatter:** OpenCode auto-formats edited files (`"formatter": true` in global `opencode.jsonc`). Frontend = prettier 3 + `prettier-plugin-svelte` (devDeps, `.prettierrc`); Rust = `rustfmt`/`cargo fmt`. Existing files predate prettier/rustfmt — don't bulk-reformat; format touched files only (`pnpm exec prettier --check ./path/to/file`, `cd src-tauri && cargo fmt --check`; repo-wide checks can fail on untouched legacy files).
- **`gh` CLI** (`/usr/bin/gh` on PATH, no sudo install): authenticated agent access to issues, PRs, and Actions. Prefer `gh` over inventing URLs:
  - `gh issue list --repo jpdeerenberg/friday` / `gh issue view <n>` / `gh issue create`
  - `gh pr list|view|create|checkout` (see also `opencode pr <number>`)
  - `gh run list --workflow=release.yml` / `gh run view <id> --log-failed` (triage `deploy-web.yml`/`release.yml`/`security-audit.yml` failures with this, not the GitHub web UI)
  - Scope reads first (`view`/`list`), write (`create`/`merge`) only on explicit request — same rule as commits (§8). Outward actions (PRs, releases, workflow dispatches, pushes) need explicit owner permission per §8.
- **`render` CLI** (`~/.local/bin/render`, authenticated): active web-api service `friday-api-kdz4` (`srv-dbhga7o473hc739tvkl0`). Redeploy with `render deploys create srv-dbhga7o473hc739tvkl0 --wait --confirm` after pushes affecting `web-api` or the web AI proxy; verify with `render deploys list srv-dbhga7o473hc739tvkl0 --output json`, `render logs --resources srv-dbhga7o473hc739tvkl0 --tail` (live stream; `--limit 100` for one-shot), and the `/health` + `/ping` curls in §8. See §8 for service details and free-tier sleep behaviour.

## 12. Size budget (Android)

- **Build command:** `pnpm tauri android build --apk --target aarch64 --split-per-abi` for every release/local build. A plain `--apk` build packages four ABIs (~4× the native code); never build 4 ABIs locally.
- **Budget:** CI fails the Android release job when the APK is above **20 MB** (`APK_SIZE_BUDGET_MB` in `.github/workflows/release.yml`, 20 × 1024 × 1024 bytes; v2.24.1 measures 16.74 MiB). Every release prints `scripts/apk-size-report.sh` into the job summary and the log.
- **Before adding** a dependency with native code or a big JS library, measure with `scripts/apk-size-report.sh <apk>` on an arm64 build and keep the change only if it actually helps (or is worth the cost).
- **Do not set `panic = "abort"` in `src-tauri`**: `jni.rs` and `secure_store.rs` rely on `catch_unwind`, and `magister-core/src/tls.rs` expects a panic to kill only one task. (The standalone `friday-notifier` crate keeps its own separate abort release profile.) Do not lower the Rust release `opt-level` either — speed wins over size there.
- **APK file size ≠ installed size** on the phone. The budget covers the downloaded APK; both metrics and the before/after numbers are in [fixes/app-size/baseline.md](fixes/app-size/baseline.md).
