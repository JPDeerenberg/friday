# Desktop notification service (`friday-notifier`)

Standalone background process (no Tauri, own `Cargo.toml`/`Cargo.lock`/target)
that polls Magister and shows native desktop notifications even when the
Friday window is closed or hidden. Android stays Kotlin + Rust JNI; the web
build keeps the Web Notification API.

## Single-writer rule

Exactly one notifier owns the seen-state on desktop:

- When `notifier_heartbeat.json` is fresh (< 3 min old), the in-app TS engine
  (`notify-engine.ts`) skips every tick (`reason: "service"`), and the Rust
  60 s `notify-tick` fallback in `desktop_notify.rs` stops emitting ticks.
- When the heartbeat is missing/stale, the in-app engine and the 60 s tick
  resume as fallback.
- The service keeps a single-instance lock (`notifier.lock`) and a state lock
  (`notify_state.lock`) so `--once` and the daemon never double-notify.

## Auth and token safety

- Uses `friday-auth` (`TokenSetPersistence::load_detailed`,
  `migrate_legacy_tokens`, `MagisterClient::set_data_dir`) — the same OS
  keyring layout, legacy migration, `token_refresh.lock` protocol, 30 s lock
  timeout and refresh staleness guard as the app and Android `SyncWorker`.
- Never starts OAuth and never calls `TokenSetPersistence::clear`. A rejected
  refresh does **not** wipe tokens. Tokens only live in the OS keyring;
  `tokens.json` remains metadata only.
- On `is_rejected()` the service shows one Dutch **"Inloggen vereist"**
  notification, records a non-secret auth-pause marker (token-store mtime+size)
  in `notify_state.json`, and stops network polling. When the app logs in again
  (`tokens.json` changes) the next tick resumes automatically. Transient store
  or network errors keep tokens and back off.
- Logs never include token values, person ids, school URLs or notification
  titles/bodies (dependency logs are filtered out; errors are mapped to short
  Dutch labels).

## Files in the app data dir

Same dir as the Tauri app (`~/.local/share/com.joris.friday` on Linux,
`%APPDATA%/com.joris.friday` on Windows, Application Support on macOS), or
`--data-dir <dir>` / `FRIDAY_DATA_DIR`.

| File | Writer | Purpose |
|---|---|---|
| `notify_prefs.json` | app (`write_desktop_notify_prefs` / desktop `sync_notification_preferences` / night/disable/interval commands) | categories, master switch, night window, DND flag, interval ≥ 15 min, `gradeReveal`, `openedGradeIds`; re-read every tick |
| `notify_state.json` | service | seen baseline (`messages/grades/assignments/calendar`, `notifiedDeadlines`, `missingGrades`, `calendarSyncedAt`, `lastSync`, auth-pause marker) |
| `notifier_heartbeat.json` | service | pid, version, `lastCheck`, `lastSuccess`, `lastError`, `consecutiveFailures`, `nextCheck`, `intervalMinutes`, `authRequired`, `skipped`, `failedSections` |
| `notify_state.lock` / `notifier.lock` | service | advisory `flock` locks |

`notify_state.json`, `notify_prefs.json`, `notifier_heartbeat.json` are written
atomically (temp + fsync + rename) with mode `0600` on Unix. Corrupt files
never panic: corrupt state is treated as a silent first run, corrupt prefs
fall back to fail-closed defaults (grade reveal on, empty opened set).

First run — including the first run after switching away from the TS engine —
records a silent baseline per section; no flood of old items.

## Diff parity and hidden-grade safety

Pure diff port of `src/lib/notify-diff.ts` with shared golden fixtures in
`shared/notify-spec/*.json` (run by TS `notify-spec.test.ts` and Rust
`diff::tests::shared_golden_fixtures_match_ts` + `--dry-run` CLI integration
tests):

- message / grade / assignment+deadline / calendar change detection, titles,
  bodies, relevance score, Amsterdam midnight window overlap, `parseMagisterDate`,
  night-sleep window (`Europe/Amsterdam`, small CET/CEST rule, no chrono-tz).
- **Grade reveal fail-closed:** when `gradeReveal` is on (default/missing state
  also behaves as on), an unopened grade notification is `Nieuw cijfer` /
  `Open Friday om je cijfer te bekijken` (batch: `… nieuwe cijfers` /
  `Open Friday om je nieuwe cijfers te bekijken`) — no grade value, course or
  column detail. Revealed (opened) grades and `gradeReveal: false` show the
  normal Android-parity text. Persisted baseline grades keep only `{CijferId}`
  (no grade values in state).
- **School-hidden grades:** grade ids that disappear from a successful fetch are
  remembered in `missingGrades` for 10 days (`hidden-grades.ts`
  `HIDDEN_GRADE_DAYS`); a returning grade is never announced as new, and the
  marker is pruned after 10 days. A failed grades fetch keeps the previous
  baseline.

## Polling

- Default 15 min, hard floor 15 min, ±10 % jitter (`poll_delay_ms`).
- Sequential order `calendar → grades → messages → assignments`, 300–800 ms
  jittered pause between sections, one 2 s retry on transient network errors,
  bounded background 429 retry policy (same helpers as Android `do_sync`),
  stop the cascade on 429.
- Exponential backoff on errors up to 2 h (jitter capped at 2 h); 429/503
  failures go through the same failed-section/all-failed error path.
- Skips polling during night-sleep window and when master switch is off.
- Heartbeat written on every tick (including skipped/error/auth ticks).
- Deliver first, then persist state (crash before save doesn't swallow events).

## CLI

```
friday-notifier                    # long-running service (default)
friday-notifier --once             # one poll, JSON result, exit
friday-notifier --dry-run --input shared/notify-spec/<case>.json
                                   # pure diff -> JSON {events,state}; no network/state
friday-notifier --dry-run          # live fetch without delivery/state write
friday-notifier --install          # per-user autostart, no admin
friday-notifier --uninstall        # remove autostart + stop daemon best-effort
friday-notifier --status           # JSON status/heartbeat
friday-notifier --version
--data-dir <dir>                   # override app data dir
```

## Delivery, click and autostart

- `notify-rust` 4 with default-features off + feature `z` (pure-Rust `zbus`
  backend on Linux; no `libdbus` dependency). Windows uses
  `tauri-winrt-notification`, macOS `mac-notification-sys`.
- Click waits for the notification action and opens
  `m6loapp://notification?page=…&type=…&id=…` via `xdg-open` (Linux),
  `cmd /C start` (Windows) or `open` (macOS), best-effort. Desktop deep-link
  scheme registration for notification URLs is not wired in the app yet, so if
  the OS has no handler for `m6loapp://` nothing happens (manual check noted).
- **Windows limitation:** toasts from an unpackaged `.exe` need an
  AppUserModelID backed by a Start-menu shortcut with the same AUMID for
  reliable display and click activation. Without that shortcut Windows may
  show a generic toast or only open the protocol handler. Documented for the
  installer step.
- Autostart without admin rights:
  - Linux: `$XDG_CONFIG_HOME/autostart/friday-notifier.desktop`
    (or `~/.config/autostart/…`) with `Exec="<exe>" --data-dir "<dir>"`.
  - Windows: `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, value
    `FridayNotifier`.
  - macOS: `~/Library/LaunchAgents/com.joris.friday.notifier.plist`
    (`RunAtLoad`, `KeepAlive`).

## Packaging

- `src-tauri/tauri.conf.json` has `bundle.externalBin: ["binaries/friday-notifier"]`.
- Release workflow builds `crates/friday-notifier` (own release profile:
  `opt-level = "s"`, `lto = true`, `panic = "abort"`, `strip = true`) and copies
  `friday-notifier-<target-triple>[.exe]` into `src-tauri/binaries/` for the
  Windows/Linux desktop matrix; macOS builds a lipo'd
  `friday-notifier-universal-apple-darwin`. The main app keeps its speed
  profile and unwind panics (AGENTS §12).
- Local desktop bundle builds need the sidecar present first:
  `cargo build --release --manifest-path crates/friday-notifier/Cargo.toml` and
  copy to `src-tauri/binaries/friday-notifier-<target-triple>`. Small tracked
  placeholders in `src-tauri/binaries/` satisfy Tauri's build-script existence
  check for `cargo check --lib` and mobile builds; the release workflow
  overwrites the desktop placeholders with the real binaries before bundling.
  Tauri app commands locate the sidecar next to the main executable
  (`friday-notifier` or `friday-notifier-<triple>`).

## Manual checks

- Debian laptop: install service in Settings → Meldingen, close the window,
  change something in Magister (or use fixtures), confirm notification arrives
  within one interval, no duplicate from TS engine, no flood on first start.
- Click a notification: confirm app opens/focuses if `m6loapp://` handler is
  registered.
- Windows toast appearance/click with and without Start-menu AUMID shortcut.
