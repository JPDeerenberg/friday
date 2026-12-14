# Install Friday

Friday ships as an Android app, a Windows/Linux desktop app and a web app/PWA. Pick one channel and stay with it, so updates come from the same place.

## Android

Friday is available from three Android channels:

### F-Droid repository

Add this repository in F-Droid:

```text
https://fridayapp.nl/fdroid/repo
```

In F-Droid: _Settings → Repositories → **+**_ and paste the URL. Then search for **Friday** and install it.

<p>
  <a href="https://fridayapp.nl/fdroid/repo">
    <img src="https://fridayapp.nl/fdroid/repo/index.png" alt="QR-code voor de Friday F-Droid-repository" width="140" />
  </a>
</p>

The same repository is also published on GitHub Pages at `https://jpdeerenberg.github.io/friday/fdroid/repo`.

### Obtainium

If you use [Obtainium](https://github.com/ImranR98/Obtainium), add the GitHub release page:

[Add Friday to Obtainium](https://apps.obtainium.imranr.dev/redirect.html?r=obtainium://add/https://github.com/JPDeerenberg/friday)

The redirect page opens Obtainium when it is installed and offers a download link otherwise. New GitHub releases become available in Obtainium without a separate store account.

### APK

Download the latest APK from [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest). The asset is named `friday_<versionCode>.apk`. Android may ask you to allow installation from your browser or file manager.

**Verify the signature (optional).** Official release APKs are signed with certificate SHA-256 `a78c487208a97ffb2dadf9a69bdec2a6c0050b2f99ef528ed43a01dd5c5687a3` (DN `CN=Joris Deerenberg, O=Friday App`). Check with `apksigner verify --print-certs friday_<versionCode>.apk`; only install a build whose fingerprint matches.

**arm64 only.** Friday is built for 64-bit ARM phones (`arm64-v8a`). 32-bit ARM (`armeabi-v7a`) and x86 devices cannot install this APK. Most phones from the last several years are arm64; check the architecture if you are unsure.

Android features that are not in the web version:

- background sync with notifications for new grades, messages and homework deadlines;
- automatic Do Not Disturb during lessons (requires the Android DND permission);
- exact-alarm scheduling for sync and DND (Android 13+ asks for permission; without it Android may delay background work).

## Windows

Download the installer from [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest) and run it. The app is not code-signed, so Windows SmartScreen can show a warning:

1. Choose **More info**.
2. Choose **Run anyway**.

Only install a build from the official `JPDeerenberg/friday` releases page.

## Linux

Download the installer for your distribution or the AppImage from [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest).

For an AppImage, make it executable first:

```bash
chmod +x Friday*.AppImage
./Friday*.AppImage
```

The desktop app stores Magister tokens in the OS credential store (Secret Service on most desktops, Credential Manager on Windows). On minimal desktops without a running keyring service, login persistence may not work; install and unlock a compatible keyring first.

## Web and PWA

Open [fridayapp.nl](https://fridayapp.nl) in a modern browser. No installation is required.

To install it as an app:

- **Chrome/Edge (desktop or Android):** use the install icon in the address bar, or the browser menu → _Install Friday_ / _Add to Home screen_.
- **Safari on iPhone/iPad:** _Share → Add to Home Screen_. There is no native iOS app; the PWA is the supported iPhone route.

The web version needs an internet connection for live Magister data. Recent data can be served from the browser's offline cache, but writes (sending a message, handing in homework) still need the server.

Schools that log in through single sign-on cannot use the web password form. Use the desktop or Android app for those schools.

## Other channels (planned / not yet available)

These are documented so the status is honest and searchable; do not expect them to work today.

- **Winget (planned):** Friday is not in Winget yet. The GitHub installer is the supported Windows channel; it is unsigned, so SmartScreen shows a warning (see above).
- **macOS (planned):** there is no official macOS build or notarized `.dmg` yet. If an unsigned build is published later, macOS 15+ requires _System Settings → Privacy & Security → Open Anyway_; the old Control-click bypass no longer works. `xattr -dr com.apple.quarantine /Applications/Friday.app` is the terminal alternative. Only use a build that someone with a Mac has tested.
- **Flathub (planned):** the Flathub app ID will be `nl.fridayapp.Friday` (the Android ID stays `com.joris.friday`). Flathub builds from source and needs `--share=network`, `--socket=wayland`, `--socket=fallback-x11`, `--device=dri` and `--talk-name=org.freedesktop.secrets` so the OS keyring works in the sandbox. Not submitted yet.
- **iPhone/iPad:** no native app or IPA. Use the PWA via Safari → _Share → Add to Home Screen_. iOS web push only works for installed PWAs on iOS 16.4+, and there is no background sync or widgets.
- **32-bit Android:** no `armeabi-v7a` APK. Only arm64 phones are supported.

## Self-hosting

To run your own frontend and API, see [SELF-HOSTING.md](SELF-HOSTING.md). The API is stateless and needs no database for core mode.

## Updates

- **Android via F-Droid or Obtainium:** update through that app.
- **APK, Windows and Linux:** download the newer release from GitHub and install it over the existing version.
- **Web/PWA:** reload the page; the service worker picks up the new build.

Friday checks GitHub's release API about once a day for a newer version. There is no silent background updater: the app only tells you that a newer release exists and links to it.

## Data and uninstalling

See [PRIVACY.md](PRIVACY.md) for what is stored where. Logging out clears the session and cached app data; uninstalling the app removes its local data. Magister itself keeps your school data, independent of Friday.

## macOS — local ad-hoc build (spike, not a release)

There is still **no official, notarized macOS build** (see "planned" above). The steps below are the PLAN.md Phase 0 spike procedure for building and running Friday locally on a Mac. On the machine used for the 2026-12-13 spike, `pnpm tauri build` was **not run** (task scope: no long builds) and full Xcode was not installed, so an actual `.app` from these steps is **not verified** there — see [BASELINE.md](BASELINE.md).

Prerequisites on the Mac: Node 22+ (`node --version`), `pnpm` 9+ (`pnpm --version`), a stable Rust toolchain (`rustup default stable`), and — for anything beyond the plain desktop target — full Xcode (`xcodebuild -version` must succeed; Command Line Tools alone are not enough). The spike machine had only Command Line Tools: `xcodebuild` failed with "requires Xcode, but active developer directory '/Library/Developer/CommandLineTools' is a command line tools instance", and `xcrun simctl` was unavailable.

1. Install frontend dependencies and build the desktop app bundle:

   ```bash
   pnpm install
   pnpm tauri build --bundles app,dmg
   ```

   The exact bundle output path was **not verified** in the spike; locate the result with e.g. `find src-tauri/target -name "Friday.app" -o -name "*.dmg" | head`.

2. Ad-hoc sign the app (no paid developer certificate; `-s -` means "sign with an ad-hoc identity"):

   ```bash
   codesign --force --deep -s - /path/to/Friday.app
   ```

   Optionally verify the signature afterwards:

   ```bash
   codesign --verify --deep --strict /path/to/Friday.app
   ```

3. If Gatekeeper still blocks the first launch, remove the quarantine attribute:

   ```bash
   xattr -dr com.apple.quarantine /path/to/Friday.app
   ```

   On macOS 15+ the graphical alternative is _System Settings → Privacy & Security → Open Anyway_ after a blocked launch attempt (the old Control-click → Open bypass no longer works); see the macOS note above.

4. Smoke test (developer run, instead of the packaged app): `pnpm dev:tools`, then log in and open dashboard → grades → calendar. `pnpm dev:tools` (not plain `pnpm tauri dev`) is the documented way to run desktop with the automation bridge; see AGENTS.md §9. This smoke test was **not verified** in the spike.

Notes: an ad-hoc signature is not notarization — Gatekeeper warnings on other Macs are expected. The desktop capability file already lists macOS (`src-tauri/capabilities/desktop.json`, platforms `linux`/`windows`/`macOS`, with `notification:default` and `autostart:default`), and the notification/autostart plugins plus tray are compiled for macOS in `src-tauri/Cargo.toml`/`lib.rs` (excluded only for Android/iOS) — but that they fully work in a packaged macOS build is **not verified** until step 4 is run on a real Mac build. Tokens are stored via the OS keychain/keyring on desktop (see the Linux note above); the exact macOS Keychain behaviour of the packaged build is **not verified**.

## iPhone/iPad native app — spike only (not shipped)

The supported iPhone route today remains the PWA via Safari (see "Web and PWA" above). A native iOS build is a PLAN.md Phase 0 spike; **no IPA exists yet** and nothing below was produced on the spike machine. Full evidence is in [BASELINE.md](BASELINE.md); this section is the human-facing summary.

> **Update 2026-12-14:** the spike completed — Xcode 16.4 is installed, `src-tauri/gen/apple` exists (committed), the app builds/runs in the iOS Simulator, and an unsigned IPA is produced by `scripts/build-ios-ipa.sh` (see "Release pipeline" below). The table below is the original 2026-12-13 read-only record; the Sideloadly checklist is the current install path.

### Verified in the spike (2026-12-13, read-only source inspection)

| Question                             | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Can the Rust crate target iOS today? | **Not verified.** The spike machine has no full Xcode (Command Line Tools only), `rustup target list --installed` shows only `aarch64-apple-darwin` (no `aarch64-apple-ios` / `aarch64-apple-ios-sim`), and `src-tauri/gen/apple` does not exist (`pnpm tauri ios init` was not run). No iOS compile was attempted.                                                                                                                                                                                   |
| Where do tokens live on iOS?         | `keyring` with the `v1` feature is enabled for every non-Android target (`src-tauri/Cargo.toml`), which includes iOS, and `secure_store.rs` has no iOS-specific implementation and no plaintext fallback (errors propagate). Whether the keyring `v1` Keychain backend actually works inside a Tauri iOS app is **not verified**.                                                                                                                                                                     |
| Android-only code leaking into iOS?  | `ndk-context` and the `jni.rs` module are Android-gated, but the `jni` **crate** dependency in `Cargo.toml` is unconditional — a possible iOS compile leak that is **not verified** either way.                                                                                                                                                                                                                                                                                                       |
| Notifications/autostart on iOS?      | None wired: both plugins are excluded for iOS in `Cargo.toml` and `lib.rs`, and there is no mobile/iOS capability file (only `default.json` and desktop-only `desktop.json`). An iOS notification story still has to be decided.                                                                                                                                                                                                                                                                      |
| Deep links / universal links?        | `tauri.conf.json` registers `m6loapp://oauth2redirect` **and** an `https://fridayapp.nl/` host for mobile; the Rust `#[cfg(mobile)]` handler routes `m6loapp` to `auth-callback`. There are **no entitlement files** in the repo and no generated Apple project to inspect. Per PLAN.md, universal links need the Associated Domains entitlement, which free Apple IDs don't get, so the https host should be dropped for a sideload build — **not verified** on a device/free account in this spike. |
| Haptics?                             | `card-feedback.ts` routes all haptics through `navigator.vibrate`, for which there is no native iOS bridge yet. PLAN.md notes this does nothing on iOS; on-device behaviour is **not verified** (no simulator/device available in the spike).                                                                                                                                                                                                                                                         |
| Safe areas / viewport?               | In source: `viewport-fit=cover` in `app.html`, pinch zoom disabled at runtime in `+layout.svelte`, and bottom-nav/content padding uses `env(safe-area-inset-bottom)` in several components. Visual/scroll behaviour in WKWebView is **not verified**.                                                                                                                                                                                                                                                 |

### Missing before an IPA can even be attempted

1. Install full Xcode on the Mac (`xcodebuild -version` succeeding is the check).
2. `rustup target add aarch64-apple-ios aarch64-apple-ios-sim`
3. `pnpm tauri ios init` (creates `src-tauri/gen/apple`).
4. Get the Rust crate to compile for `target_os = "ios"` (see the `jni` crate and keyring rows above; resolve, don't assume).
5. Decide the iOS login path with the human before shipping: OAuth system-browser deep link, or the web password-login fallback (`web-session.ts` + `crates/web-api`). The fallback means the API host sees the password for one login request (see [PRIVACY.md](PRIVACY.md)) — flag this to the device owner first. **Not verified** which path works reliably on iOS.
6. Only then: Simulator run (`pnpm tauri ios dev` or `xcodebuild` + `xcrun simctl`), screenshots, and an IPA. PLAN.md names two routes to try, in order — Route A: unsigned archive zipped as `Payload/` → `.ipa`, re-signed by Sideloadly; Route B: `pnpm tauri ios build --export-method debugging` with a Personal Team. The helper scripts (`scripts/build-ios-ipa.sh`, `scripts/build-mac.sh`) do not exist yet (Phase 9). Both routes are **not verified**.

### Free Apple ID limits (documented from PLAN.md — not verified on a free account)

Verify each of these against your own account/device at signing time; none were exercised in the spike because no signing, install or device step was possible:

- **7-day signing expiry:** apps signed with a free Apple ID reportedly stop launching after about 7 days and must be re-signed (reinstalled via Sideloadly) before the expiry lapses. Note the date you signed and re-sign early.
- **Max 3 active sideloaded apps:** a free account/device reportedly allows at most 3 active sideloaded apps at once — installing a fourth can revoke/remove an existing one.
- **Weekly cap on new App IDs:** creating new App IDs is rate-limited per week, and each app/extension (e.g. a future home-screen widget in Phase 8) burns one. Budget App IDs before adding extensions/widgets; this may be the binding constraint for widgets (App Groups/extra App IDs under Sideloadly are a known spike risk in PLAN.md Phase 8).
- Capabilities that free/personal signing may not grant — Associated Domains (universal links), App Groups, push — are **not verified** here; treat the https deep-link host and any widget/App-Group plan as blocked until proven on a real free-account install.

### Sideloadly checklist (human-only step)

An agent cannot do these steps; a human with the iPhone performs them once an unsigned/debugging IPA exists (`build/Friday-<version>.ipa` from `scripts/build-ios-ipa.sh`, or the `friday-ios-unsigned-ipa` workflow artifact). Check items off in order:

1. Install [Sideloadly](https://sideloadly.io/) on the Mac and connect the iPhone by cable (same machine/account you will sign with).
2. On the iPhone, enable **Developer Mode** (iOS asks for this before sideloaded developer apps run; it lives under _Settings → Privacy & Security → Developer Mode_ on current iOS versions — exact path **not verified** in the spike).
3. In Sideloadly, select the IPA, sign in with your (free) Apple ID, and install. Watch for App ID quota errors — if signing fails on quota, free up an old App ID/app rather than retrying blindly (quota figures above are **not verified**).
4. On the iPhone, trust the developer profile: _Settings → General → VPN & Device Management_ → trust your Apple ID profile.
5. Launch Friday. The signing date starts the ~7-day clock — write the re-sign date down.
6. Log in. This is the OAuth deep-link test: the system browser should hand back via `m6loapp://oauth2redirect`. If the redirect never returns, stop and decide the password-login fallback question above (privacy tradeoff) instead of working around it silently.
7. Open dashboard → grades → calendar, then open a grade reveal. Confirm: no unrevealed grade values are shown anywhere before opening; the layout respects the notch/home-indicator (safe areas); scrolling has no rubber-band/pinch-zoom glitches.
8. Confirm haptics during a reveal — expected **silent** today (`navigator.vibrate` has no iOS bridge; see table above). Report it as a known gap, not a regression.
9. If/when widgets ship: add one, change data in the app, confirm it refreshes, and confirm hidden/unrevealed grades never appear. App Groups/extra App IDs may fail under a free account — report the exact Sideloadly/Xcode error rather than debugging blind.
10. Before the 7-day expiry: re-sign/reinstall via Sideloadly and re-check steps 4–8 still pass.

## Release pipeline — macOS and iOS build tooling (Phase 9)

Maintainer section: how the Apple artifacts are produced and where they land. The end-user status above is unchanged — the macOS build is ad-hoc signed and **not notarized**, and the iOS IPA is **unsigned** until Sideloadly re-signs it with a free Apple ID (see the checklist above).

### Local scripts

```bash
bash scripts/build-mac.sh                   # universal .app + .dmg, ad-hoc signed
bash scripts/build-ios-ipa.sh               # Route A: unsigned IPA (tauri --no-sign) -> build/Friday-<version>.ipa
bash scripts/build-ios-ipa.sh --debugging   # Route B: debugging export (Personal Team)
bash scripts/build-ios-ipa.sh --help
```

- `scripts/build-mac.sh` runs `pnpm tauri build --target universal-apple-darwin --bundles app,dmg`, takes the version from `package.json` (temporarily synced into `src-tauri/tauri.conf.json` for the bundler and restored on exit — that field stays stale in the repo, see AGENTS.md §8), ad-hoc signs the `.app` (`codesign -s -`), and prints the artifact paths. Needs Node 22+, pnpm 9+, and rustup with `aarch64-apple-darwin` and `x86_64-apple-darwin` installed.
- `scripts/build-ios-ipa.sh` Route A runs `pnpm tauri ios build --target aarch64 --debug --no-sign` and publishes Tauri's IPA as `build/Friday-<version>.ipa` for Sideloadly. (A raw `xcodebuild archive` does **not** work on Tauri's generated project: its Rust build phase needs the `tauri ios build` parent process, and signing env vars are not forwarded by the Tauri CLI.) Route B (`--debugging`) instead runs `pnpm tauri ios build --target aarch64 --export-method debugging`, which needs a free Personal Team selected in Xcode, and copies the exported IPA to the same path. Route A is verified end-to-end (Xcode 16.4, 2026-12-13/14); on a machine without Xcode/`gen/apple` the script prints the missing prerequisites and exits nonzero without building anything. `pnpm tauri ios init` additionally needs `xcodegen`, `pod` (CocoaPods) and `idevice_id` on PATH (Homebrew on CI runners).
- **`.cargo/config.toml` warning:** `src-tauri/.cargo/config.toml` contains machine-specific Linux NDK linker paths (`/home/joris/...`) for the Android targets. They are inert on macOS and in CI (they only apply to `*-linux-android` targets) — do not copy those paths into a Mac setup or "fix" them from a Mac build.
- The existing Windows/Linux/Android release jobs and the Android 20 MiB APK gate (`APK_SIZE_BUDGET_MB`, `scripts/apk-size-report.sh`) are unchanged by the Apple tooling.

### CI (`.github/workflows/release.yml`)

- **`build-macos`** (`macos-15`, pinned instead of floating `macos-latest` so the Xcode 16.x line proven locally is what runs): installs Node/pnpm/Rust (both `apple-darwin` targets), runs `scripts/build-mac.sh`, and attaches the universal `.dmg` to the draft GitHub release created by `create-release`. Ad-hoc signed, not notarized — first launch on another Mac needs the quarantine step described above.
- **`build-ios`** (`macos-15`): brew-installs `xcodegen cocoapods libimobiledevice`, runs `pnpm install`, generates the Xcode project only if missing (`pnpm tauri ios init --ci` when `src-tauri/gen/apple` is absent — it is committed since 2.26.0, so this is a safety net), then `scripts/build-ios-ipa.sh`. Failures fail the job loudly (no silent skip). On success the unsigned IPA is uploaded **as a workflow artifact only** (`friday-ios-unsigned-ipa`, with `if-no-files-found: error`) — deliberately not a release asset, because it is unsigned until Sideloadly re-signs it. Download it from the workflow run's Artifacts section, then follow the Sideloadly checklist above (roughly 7-day re-signing, at most ~3 sideloaded apps).

## Universal links (AASA)

Maintainer section. iOS Universal Links let an `https://fridayapp.nl/` link open the native app instead of Safari. This is separate from the `m6loapp://oauth2redirect` custom scheme used for Magister OAuth login, which already works and is not changed by anything here. Friend links have the form `https://fridayapp.nl/#friend=…`; plain `https://fridayapp.nl/` links are not supposed to open the app.

### Live status before this change (checked 2026-12-13)

- `GET https://fridayapp.nl/.well-known/apple-app-site-association` returned **404** (GitHub Pages “Page not found”) — no `appIDs` were published, so no iOS device could associate the domain with the app.
- `GET https://fridayapp.nl/.well-known/assetlinks.json` returned **200** with one statement: package `com.joris.friday`, SHA-256 fingerprint `A7:8C:48:72:08:A9:7F:FB:2D:AD:F9:A6:9B:DE:C2:A6:C0:05:0B:2F:99:EF:52:8E:D4:3A:01:DD:5C:56:87:A3`. That is the release certificate documented in “Verify the signature” under [Android](#android) above (same fingerprint, lower-case without colons there). The Android file already exists in the repo at `static/.well-known/assetlinks.json` and is live, so it was **not** recreated and needs no placeholder fingerprint. Note that a build signed with a different key (for example a local debug/sideload signing key) will not verify against that fingerprint until its own fingerprint is added to the list.

### The file and the format chosen

`static/.well-known/apple-app-site-association` (no `.json` extension) now contains strict JSON in Apple's current format — `applinks.details[]` with `appIDs` plus `components`, not the legacy `appID` + `paths` format (Apple advises against mixing the two in one entry):

```json
{
  "applinks": {
    "details": [
      {
        "appIDs": ["TEAMID.com.joris.friday"],
        "components": [
          {
            "/": "*",
            "#": "friend=*"
          }
        ]
      }
    ]
  }
}
```

Format evidence (Apple's “Supporting associated domains” page and its `applinks.details` components reference): in a component, `/` matches the URL **path**, `?` matches the query, and `#` matches the **fragment** (written without the leading `#`); `*` matches zero or more characters; a component only matches when **all** of its keys match. So `{"/": "*", "#": "friend=*"}` opens the app only for URLs whose fragment starts with `friend=`. The path is left unconstrained (`*` is also the default when the key is absent): the SPA serves one root document, and `*` avoids any empty-path-vs-`/` normalisation mismatch for the bare domain. All discrimination is done by the fragment. Fragments are matched on the device by iOS — they are never sent to the server, so the web server only ever sees the AASA file request, not the `friend=…` value. To tighten this to the root path only after on-device testing, change the path pattern from `"*"` to `"/"`. No `_comment` or other extra top-level fields are used (JSON has no comments, and the file stays minimal/spec-shaped); there is no legacy `paths: ["/"]` fallback because the modern `components` format is the supported way to match a fragment.

### Replace `TEAMID` before this can work (required step)

`"TEAMID.com.joris.friday"` is a literal placeholder. The Team ID prefix is per signing team and cannot be known from this repo, so iOS will ignore this file until the real 10-character Team ID of the signing team replaces `TEAMID`. Get it from a signed build or from Xcode:

```bash
codesign -dv --verbose=4 /path/to/Friday.app 2>&1 | grep TeamIdentifier
```

Alternatively, the 10-character Team ID is shown under the team's membership details (developer.apple.com account page) and alongside the free Personal Team in Xcode → Settings → Accounts. Edit only the string in `static/.well-known/apple-app-site-association`, re-validate the JSON (e.g. `python3 -c "import json; json.load(open('static/.well-known/apple-app-site-association'))"`), and deploy (next subsection). The bundle ID part (`com.joris.friday`) matches `identifier` in `src-tauri/tauri.conf.json` and must not change. The app side also has to keep the `applinks:fridayapp.nl` Associated Domains entitlement (currently in `src-tauri/gen/apple/friday_iOS/friday_iOS.entitlements`); without that entitlement on the installed build, this file does nothing.

### How it is deployed

No server change is needed. `static/` is copied into the static build root: `pnpm build` (adapter-static) copies `static/` into `build/`, so the file lands at `build/.well-known/apple-app-site-association`.

- **GitHub Pages (fridayapp.nl today):** `.github/workflows/deploy-web.yml` triggers on pushes touching `static/**`, builds with `pnpm build`, and rsyncs `source/build/` onto the `gh-pages` branch root (only `/fdroid`, `/.git`, `/.nojekyll` and `/CNAME` are excluded), which Pages serves at `https://fridayapp.nl/`. The already-live `assetlinks.json` in the same directory proves this path works for `.well-known/` files.
- **Self-hosted / Caddy:** `Dockerfile.web` copies `static`, runs `pnpm build`, and copies `/app/build` to `/srv`; `Caddyfile` serves that directory with `root * /srv` and `try_files {path} /index.html`. An existing `.well-known/` file in the build root is served directly before the SPA fallback applies — verify the response body is the JSON, not `index.html` (see below).

### Verification steps

1. After replacing `TEAMID` and deploying, the AASA URL must return HTTP 200 with the JSON body, no redirect, and not an HTML error/fallback page:

   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" https://fridayapp.nl/.well-known/apple-app-site-association
   curl -s https://fridayapp.nl/.well-known/apple-app-site-association
   curl -sI https://fridayapp.nl/.well-known/apple-app-site-association
   ```

   `curl -A "MyAgent-Bot/*" …` is the user-agent Apple recommends in TN3155 when debugging how their fetcher sees the file. iPhones normally read the file from Apple's CDN rather than your origin, so CDN propagation can take up to ~24 hours and devices may only re-check about weekly after install — a correct `curl` result with a still-failing device usually means “wait / reinstall”, not “edit the file again”.
2. Simulator smoke test (needs full Xcode, see the spike notes above): install the build, then `xcrun simctl openurl booted "https://fridayapp.nl/#friend=test"`. If the simulator insists on opening Safari, test from a link inside another app (Notes/Messages) in the simulator instead — universal links trigger from a user tap in another app, not from typing in Safari's address bar or while Friday itself is frontmost.
3. Real device (the deciding test): install a build that carries the `applinks:fridayapp.nl` entitlement, send yourself a `https://fridayapp.nl/#friend=…` link in Messages/Notes/e-mail, and tap it. Expected: Friday opens and receives the friend payload. Expected non-matches: plain `https://fridayapp.nl/` and `https://fridayapp.nl/#other` stay in the browser, because only the `friend=*` fragment component matches. Long-pressing a matching link should also offer/open the app without a redirect page.

### Free Apple ID caveat

The spike findings above (iPhone/iPad table) already flag this and it is **not verified** on a free account: capabilities such as Associated Domains may not be granted to free/personal signing (Route A Sideloadly re-signing or Route B Personal Team debugging). If Xcode/Sideloadly strips or rejects the Associated Domains entitlement, the installed app has no `applinks:` claim and will never match this AASA file, however correct the deployed JSON is — the link simply stays in Safari. Reliable Universal Links normally need a paid Apple Developer team, which is also where the real Team ID for the placeholder replacement comes from. Do not “fix” a free-account failure by widening the AASA patterns; fix the signing entitlement instead.
