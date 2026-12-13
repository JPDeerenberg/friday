# Baseline — Phase 0 (2026-12-13)

Recorded for PLAN.md Phase 0 on this machine. Nothing unrelated was fixed
during this run; failures below are pre-existing until a human says
otherwise. This file plus the Apple section in [INSTALL.md](INSTALL.md) are
the only files changed by this spike.

- Repo version: `2.25.2` (`package.json`, `src-tauri/Cargo.toml`)
- Branch / HEAD at run time: `fix/friends-tests` @ `bb02e04`
  (`fix(friends): show tests that Magister does not timetable (2.25.2)`)
- Working tree before the run: clean (`git status --short` empty)
- Date: 2026-12-13 (CET)

## Environment

| Tool                                               | Result on this machine                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OS                                                 | macOS 15.5 (Build 24F74), arm64 (`Darwin 24.5.0 arm64`)                                                                                                      |
| Node                                               | `v22.23.5`                                                                                                                                                   |
| pnpm                                               | `9.15.9` (`~/.local/bin/pnpm`)                                                                                                                               |
| cargo / rustc                                      | `1.100.1` / `1.100.1` (`~/.cargo/bin/cargo`, `~/.cargo/bin/rustup`)                                                                                          |
| `xcrun` / `xcodebuild` paths                       | `/usr/bin/xcrun`, `/usr/bin/xcodebuild` (present as shims)                                                                                                   |
| Xcode.app                                          | **Not installed** — no `/Applications/Xcode*.app`; `xcode-select -p` → `/Library/Developer/CommandLineTools`                                                 |
| `xcodebuild -version`                              | **Fail (exit 1):** `tool 'xcodebuild' requires Xcode, but active developer directory '/Library/Developer/CommandLineTools' is a command line tools instance` |
| `xcrun --version`                                  | `xcrun version 70.` (Command Line Tools only)                                                                                                                |
| `xcrun simctl`                                     | **Unavailable:** `unable to find utility "simctl", not a developer tool or in PATH`                                                                          |
| `rustup target list --installed`                   | `aarch64-apple-darwin` only — **no** `aarch64-apple-ios`, **no** `aarch64-apple-ios-sim`                                                                     |
| `src-tauri/gen/apple`                              | Absent (`src-tauri/gen/` contains only `android/` and `schemas/`) — `pnpm tauri ios init` has not been run                                                   |
| `codesign` / `xattr`                               | Present (`/usr/bin/codesign`, `/usr/bin/xattr`)                                                                                                              |
| `scripts/build-ios-ipa.sh`, `scripts/build-mac.sh` | Absent (Phase 9 artifacts, not created here)                                                                                                                 |

## Baseline commands (exact results)

Run sequentially in `/Users/kenta/code/friday`. Exit codes are the trailing
`EXIT:$?` echo of each run.

| #   | Command                        | Result   | Exit | Notes                                                              |
| --- | ------------------------------ | -------- | ---- | ------------------------------------------------------------------ |
| 1   | `pnpm check`                   | **PASS** | 0    | `svelte-check found 0 errors and 0 warnings`                       |
| 2   | `pnpm test`                    | **PASS** | 0    | Full chain in `package.json` completed; see TAP summary below      |
| 3   | `pnpm exec prettier --check .` | **FAIL** | 1    | `Code style issues found in 118 files.` — first warnings below     |
| 4   | `pnpm build`                   | **PASS** | 0    | Vite SSR + client + service-worker builds; `Wrote site to "build"` |

### 1. `pnpm check` — PASS (exit 0)

```text
> friday@2.25.2 check /Users/kenta/code/friday
> svelte-kit sync && svelte-check --tsconfig ./tsconfig.json
svelte-check found 0 errors and 0 warnings
```

No first error to record.

### 2. `pnpm test` — PASS (exit 0)

The whole `&&` chain from `package.json` (all `*.test.ts` files, some via
`--import ./src/lib/test-hooks-register.ts`) ran to completion. Parsed TAP
summaries from the captured output: 70 summary blocks, **844 pass / 0 fail**,
no `not ok` lines. (The chain lists `offline.test.ts` twice, so distinct-file
count is not 70; the pass/fail totals above are what the runner printed.)

One non-failing log line appeared mid-run and did not fail any test:

```text
[Notify] desktop window API unavailable ReferenceError: window is not defined
    at Module.getCurrentWindow (.../@tauri-apps/api/window.js:110:23)
    at file:///.../src/lib/notify-adapters.ts:343:27
```

Recorded verbatim; **not investigated/fixed** (out of Phase 0 scope).

### 3. `pnpm exec prettier --check .` — FAIL (exit 1)

Pre-existing, per AGENTS.md §11 ("Existing files predate prettier — don't
bulk-reformat"). First warnings, verbatim order:

```text
Checking formatting...
[warn] .opencode/plugins/env-protection.js
[warn] .opencode/plugins/pnpm-guard.js
[warn] .prettierrc
[warn] docs/SELF-HOSTING.md
[warn] pnpm-lock.yaml
[warn] scripts/pkg-run.js
[warn] site/welkom/welkom.css
[warn] src-tauri/capabilities/default.json
[warn] src-tauri/gen/schemas/acl-manifests.json
[warn] src-tauri/gen/schemas/capabilities.json
[warn] src-tauri/gen/schemas/desktop-schema.json
[warn] src-tauri/gen/schemas/macOS-schema.json
[warn] src/app.css
[warn] src/app.html
[warn] src/lib/activities.test.ts
[warn] src/lib/activities.ts
... (118 files total)
[warn] Code style issues found in 118 files. Run Prettier with --write to fix.
```

### 4. `pnpm build` — PASS (exit 0)

```text
vite v8.4.1 building ssr environment for production...
✓ 4949 modules transformed.
✓ built in 3.41s
vite v8.4.1 building client environment for production...
✓ 5427 modules transformed.
✓ built in 5.05s
Building service worker
✓ 23 modules transformed.
✓ built in 19ms
> Using @sveltejs/adapter-static
Wrote site to "build"
✔ done
```

Only warning (build still succeeds):

```text
[INEFFECTIVE_DYNAMIC_IMPORT] node_modules/.pnpm/@tauri-apps+plugin-deep-link@2.6.3/node_modules/@tauri-apps/plugin-deep-link/dist-js/index.js is dynamically imported by src/routes/+layout.svelte but also statically imported by src/routes/+layout.svelte, dynamic import will not move module into another chunk.
```

`build/index.html`, `build/manifest.webmanifest` and
`build/service-worker.js` exist after the run.

## Not run in this spike (not verified)

Per the task scope for this run (frontend baseline + tooling presence, **no
long builds**), the following PLAN.md Phase 0 steps were **not** executed.
Their status is therefore **not verified**, not passed:

- `pnpm install` (deps were already present; `node_modules` used as-is)
- `cd src-tauri && cargo check --lib` / `cargo test --lib` (PLAN 0.1)
- `pnpm tauri build --bundles app,dmg` and any macOS `.app` smoke test
  (`pnpm dev:tools` login → dashboard → grades → calendar) (PLAN 0.2)
- `rustup target add aarch64-apple-ios aarch64-apple-ios-sim`,
  `pnpm tauri ios init`, iOS Simulator run/screenshots, any IPA build
  (PLAN 0.3) — also blocked here by the missing full Xcode (see above)
- Playwright "before" screenshots of `src/routes/dev/Gallery.svelte`
  into `docs/img/baseline/` (PLAN 0.1) — directory does not exist;
  `Gallery.svelte` itself does exist
- Any Sideloadly / on-device step (human-only, see INSTALL.md)

Phase 0 exit criteria ("Mac `.app` runs, iOS Simulator shows the real UI,
an IPA exists") are therefore **not met by this spike**; they remain open.

## PLAN 0.3 claim verification (read-only source inspection)

Legend: **Confirmed in source** = the code/config says what PLAN.md claims.
**Not verified** = could not be proven on this machine (no Xcode, no iOS
Rust targets, no `gen/apple`, no simulator/device run).

| PLAN 0.3 claim                                                                                                                                                                                                                       | Verdict                                                            | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keyring` uses `v1` for every non-Android target, i.e. also iOS; iOS Keychain backend must be confirmed, tokens must never fall back to plaintext                                                                                    | Source part **confirmed**; iOS Keychain working = **not verified** | `src-tauri/Cargo.toml:95-96` — `[target.'cfg(not(target_os = "android"))'.dependencies] keyring = { version = "4.1", features = ["v1"] }` (iOS is not Android, so included). `src-tauri/src/secure_store.rs:84-87` non-Android `ensure_store()` is a no-op ("`v1` store selected lazily"); `:156-161` non-Android path uses `keyring::Entry`. No iOS-specific `secure_store` implementation exists. No plaintext-file fallback exists **in `secure_store.rs`** — `get/set/delete_secret` propagate errors (`:170-202`). Whether keyring v1 actually works against the iOS Keychain in a Tauri app: **not verified** (nothing compiled or run for iOS).                                        |
| `jni.rs` / `ndk-context` are Android-only and already cfg-gated; verify nothing else leaks                                                                                                                                           | **Mostly confirmed, one leak candidate**                           | `src-tauri/Cargo.toml:20-21` `ndk-context` is under `[target.'cfg(target_os = "android")'.dependencies]`; `src-tauri/src/lib.rs:13-14` `#[cfg(target_os = "android")] pub mod jni;`; `secure_store.rs` JNI/`ndk_context` uses are all `cfg(target_os = "android")`. **Exception:** the `jni` crate itself (`Cargo.toml:80`, `jni = "0.21.1"`) is **unconditional**, not target-gated — an iOS build would still try to compile it. Whether it breaks an iOS compile: **not verified**.                                                                                                                                                                                                        |
| `tauri-plugin-notification` / `autostart` excluded for iOS; `desktop.json` is desktop-only; iOS needs its own capability only for what it really needs                                                                               | **Confirmed in source**                                            | `Cargo.toml:100-102` both plugins under `cfg(not(any(target_os = "android", target_os = "ios")))`. `lib.rs:74-83` same cfg gates `tauri_plugin_notification::init()` + `autostart::init(...)` (macOS `LaunchAgent`, `--hidden`). `src-tauri/capabilities/desktop.json:5,8-9` — `platforms: ["linux", "windows", "macOS"]`, permissions `notification:default`, `autostart:default`. `capabilities/default.json` has neither permission. Only two capability files exist (`default.json`, `desktop.json`) — **no** `mobile`/`ios` capability file. `desktop_notify.rs:115-118` iOS/Android `setup()` is a no-op. iOS notification story: none wired today (decision still open, PLAN Phase 3). |
| Deep link: `plugins.deep-link.mobile` has `m6loapp://oauth2redirect` + `https://fridayapp.nl/`; universal links need the Associated Domains entitlement, which free Apple IDs don't get — drop the https host for the sideload build | Config **confirmed**; entitlement/free-ID effect **not verified**  | `src-tauri/tauri.conf.json:50-62` — mobile deep-link entries exactly as claimed (`m6loapp`/`oauth2redirect`, `https`/`fridayapp.nl`, path `/`). `lib.rs:130-152` `#[cfg(mobile)]` `on_open_url`: `m6loapp` scheme → emits `auth-callback`; `friend=` URLs → queued + `friend-link` event. No `*.entitlements` file exists anywhere in the repo and there is no `gen/apple` project, so there is currently **no entitlement to inspect**. The free-Apple-ID/Associated-Domains limitation is taken from PLAN.md only: **not verified** on this machine (no Xcode/device).                                                                                                                      |
| Haptics: `card-feedback.ts` uses `navigator.vibrate`, which does nothing on iOS; add a native bridge (`UIImpactFeedbackGenerator` etc.)                                                                                              | Source mechanism **confirmed**; iOS behaviour **not verified**     | `src/lib/card-feedback.ts:269-275` `buzz()` calls `navigator.vibrate?.(pattern)` in a try/catch; `:281-308` `uiHaptic` and `haptic.{impact,charge,tick}` all route through `buzz()`. No native haptics command/plugin exists in the inspected Rust (`lib.rs` handler list has none). That `navigator.vibrate` is a no-op in iOS WKWebView: **not verified** (no simulator/device), consistent with PLAN.md.                                                                                                                                                                                                                                                                                   |
| Safe areas/viewport: `app.html` should have `viewport-fit=cover`, bottom nav should respect `env(safe-area-inset-bottom)`, no pinch zoom                                                                                             | **Confirmed in source** (runtime behaviour not verified)           | `src/app.html:26` — `viewport-fit=cover` present. `src/routes/+layout.svelte:871` sets `maximum-scale=1.0, user-scalable=no, viewport-fit=cover` at runtime; `:1477` bottom padding `calc(64px + env(safe-area-inset-bottom))`. `src/lib/components/BottomNav.svelte:41` — `pb-[env(safe-area-inset-bottom)]`. Additional inset uses in `Friends.svelte`, `QuestToast.svelte`, `WrappedStory.svelte`, `PackReveal.svelte` (grep). Rubber-band scroll / pinch behaviour in WKWebView: **not verified**.                                                                                                                                                                                        |
| macOS desktop capability already lists `macOS`; tray/notification/autostart "should work"                                                                                                                                            | Capability **confirmed**; working macOS build **not verified**     | `capabilities/desktop.json:5` includes `"macOS"`. No macOS build was run in this spike (see "Not run" above), and full Xcode is absent, so "works on macOS" is **not verified**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### Summary of blockers before any iOS spike step can proceed

1. Install full Xcode (Command Line Tools alone provide neither
   `xcodebuild` nor `simctl`) — machine change, human decision.
2. `rustup target add aarch64-apple-ios aarch64-apple-ios-sim`.
3. `pnpm tauri ios init` to create `src-tauri/gen/apple` (absent today).
4. Decide/resolve the unconditional `jni` crate dep (`Cargo.toml:80`) and
   prove/disprove the keyring-v1 iOS Keychain backend — both currently
   **not verified**.
5. Decide the iOS login path (OAuth deep link vs web password-login
   fallback — human/privacy decision, PLAN open decision 5) and the iOS
   notification story (no capability/plugin wired today).
