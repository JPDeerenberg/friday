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
- **Safari on iPhone/iPad:** _Share → Add to Home Screen_. The PWA is the no-Mac route; a native (unsigned, Sideloadly-signed) IPA also exists — see [iPhone/iPad native app](#iphoneipad-native-app--unsigned-ipa-via-sideloadly) below.

The web version needs an internet connection for live Magister data. Recent data can be served from the browser's offline cache, but writes (sending a message, handing in homework) still need the server.

Schools that log in through single sign-on cannot use the web password form. Use the desktop or Android app for those schools.

## Other channels (planned / not yet available)

These are documented so the status is honest and searchable; do not expect them to work today.

- **Winget (planned):** Friday is not in Winget yet. The GitHub installer is the supported Windows channel; it is unsigned, so SmartScreen shows a warning (see above).
- **macOS (available, ad-hoc):** every Release ships a universal (Intel + Apple silicon) `.dmg`, ad-hoc signed and **not notarized**. macOS 15+ may block the first launch; use _System Settings → Privacy & Security → Open Anyway_ after a blocked attempt (the old Control-click bypass no longer works), or `xattr -dr com.apple.quarantine /Applications/Friday.app`. See [macOS](#macos--dmg-download-ad-hoc-not-notarized) below.
- **Flathub (planned):** the Flathub app ID will be `nl.fridayapp.Friday` (the Android ID stays `com.joris.friday`). Flathub builds from source and needs `--share=network`, `--socket=wayland`, `--socket=fallback-x11`, `--device=dri` and `--talk-name=org.freedesktop.secrets` so the OS keyring works in the sandbox. Not submitted yet.
- **iPhone/iPad (available, sideload):** an unsigned native IPA is built by the Release workflow and published as the `friday-ios-unsigned-ipa` Actions artifact; sign it with [Sideloadly](https://sideloadly.io/) on a Mac with a free Apple ID (~7-day expiry, max ~3 sideloaded apps). The PWA via Safari → _Share → Add to Home Screen_ remains the no-Mac alternative (iOS web push only works for installed PWAs on iOS 16.4+, with no background sync or widgets). See [iPhone/iPad native app](#iphoneipad-native-app--unsigned-ipa-via-sideloadly) below.
- **32-bit Android:** no `armeabi-v7a` APK. Only arm64 phones are supported.

## Self-hosting

To run your own frontend and API, see [SELF-HOSTING.md](SELF-HOSTING.md). The API is stateless and needs no database for core mode.

## Updates

- **Android via F-Droid or Obtainium:** update through that app.
- **APK, Windows and Linux:** download the newer release from GitHub and install it over the existing version.
- **Web/PWA:** reload the page; the service worker picks up the new build.
- **macOS:** download the newer `.dmg` from the Release and replace the app (ad-hoc signed updates are manual — there is no in-app updater).
- **iPhone (Sideloadly):** download the new unsigned IPA and re-sign/reinstall with Sideloadly before the old signature's ~7-day expiry lapses.

Friday checks GitHub's release API about once a day for a newer version. There is no silent background updater: the app only tells you that a newer release exists and links to it.

## Data and uninstalling

See [PRIVACY.md](PRIVACY.md) for what is stored where. Logging out clears the session and cached app data; uninstalling the app removes its local data. Magister itself keeps your school data, independent of Friday.

## macOS — DMG download (ad-hoc, not notarized)

Every Release ships `Friday_<version>_universal.dmg` (Intel + Apple silicon), built by the `build-macos` job on a `macos-15` runner and verified end-to-end on 2026-12-13 (Release run 49181272694). The app is **ad-hoc signed, not notarized** — there is no paid Developer ID — so Gatekeeper may block the first launch on another Mac:

1. Drag `Friday.app` to Applications (or run it from the DMG).
2. If macOS blocks the launch, open _System Settings → Privacy & Security_ and choose **Open Anyway** (macOS 15+; the old Control-click → Open bypass no longer works). Terminal alternative: `xattr -dr com.apple.quarantine /Applications/Friday.app`.
3. Log in and smoke-test dashboard → grades → calendar once.

### macOS widget

The DMG build embeds a desktop widget (`FridayMacWidget.appex` inside `Friday.app`) when the build machine has xcodegen + full Xcode; `scripts/build-mac.sh` skips it with a warning otherwise (CI always builds it, strictly). To add it on your Mac: install `Friday.app` in `/Applications`, then Notification Center (click the date/time at the top-right) → _Edit Widgets_ → **Friday**. **Caveat:** shipped DMGs are ad-hoc signed with no Apple team, so macOS may not register the widget, or may not let it read the shared App Group container (it then shows "Open Friday voor je rooster", or doesn't appear at all) — reliable widget registration needs a team-signed build. Windows/Linux have no equivalent widget (tray + notifications instead). Details and the full build flow: [WIDGETS.md](WIDGETS.md).

### Build it yourself on a Mac

Prerequisites: Node 22+, pnpm 9+, stable Rust (`rustup default stable`) with `rustup target add aarch64-apple-darwin x86_64-apple-darwin`. Full Xcode is not required for the desktop target (embedding the macOS widget additionally wants `brew install xcodegen` + full Xcode, and is skipped with a warning without them).

```bash
pnpm install
bash scripts/build-mac.sh   # universal .app + .dmg, ad-hoc signed
```

The script takes the version from `package.json` (temporarily synced into `src-tauri/tauri.conf.json` for the bundler and restored on exit — that field stays stale in the repo, see AGENTS.md §8), runs `pnpm tauri build --target universal-apple-darwin --bundles app,dmg`, ad-hoc signs the `.app` (`codesign --force --deep -s -`, verified with `codesign --verify`), and prints the artifact paths. For a developer smoke test instead of the packaged app, use `pnpm dev:tools` (not plain `pnpm tauri dev`) — see AGENTS.md §9.

Not verified beyond the CI build: tokens use the OS keychain/keyring on desktop (see the Linux note above); exact macOS Keychain behaviour and tray/notification behaviour in the packaged build still deserve a first-launch check on a real Mac.

## iPhone/iPad native app — unsigned IPA via Sideloadly

There is a native iOS build, but it is **unsigned by design**: the Release workflow's `build-ios` job (verified 2026-12-13, run 49181272694, 9m42s) builds `Friday-<version>.ipa` with `pnpm tauri ios build --target aarch64 --debug --no-sign` and uploads it as the **`friday-ios-unsigned-ipa` workflow artifact** (Actions tab → the Release run → Artifacts; GitHub sign-in may be required to download artifacts). Tauri packs `Payload/Friday.app` into the IPA. You re-sign it on a Mac with Sideloadly and a free Apple ID (checklist below). The PWA via Safari remains the supported no-Mac alternative.

Known limitations of the sideloaded native app (from the Phase 0 source inspection; re-check on your device):

- **Tokens:** `keyring` (v1 Keychain backend) is compiled for iOS with no plaintext fallback, but Keychain behaviour inside a sideloaded Tauri app has not been exercised on a real free-account install yet. If login does not persist, report it rather than working around it.
- **Notifications/widgets:** none wired for iOS today (no push, no App Groups — free signing does not grant Associated Domains/App Groups/push anyway).
- **Haptics:** silent — `card-feedback.ts` routes haptics through `navigator.vibrate`, which has no iOS bridge. Known gap, not a regression.
- **Universal links:** the `m6loapp://` OAuth callback is the login path; drop/ignore the `https://fridayapp.nl/` associated-domain host for sideload builds (needs a paid team). See [Universal links](#universal-links-aasa) below.
- **Safe areas:** `viewport-fit=cover` plus `env(safe-area-inset-bottom)` padding is in place; confirm notch/home-indicator behaviour in the checklist smoke test.

### Free Apple ID limits

Verify each against your own account/device at signing time:

- **7-day signing expiry:** apps signed with a free Apple ID reportedly stop launching after about 7 days and must be re-signed (reinstalled via Sideloadly) before the expiry lapses. Note the signing date and re-sign early.
- **Max 3 active sideloaded apps:** a free account/device reportedly allows at most 3 active sideloaded apps at once — installing a fourth can revoke/remove an existing one.
- **Weekly cap on new App IDs:** creating new App IDs is rate-limited per week, and each app/extension burns one. Budget App IDs before adding extensions/widgets.

### Sideloadly checklist

1. Download `Friday-<version>.ipa` from the Release workflow run's `friday-ios-unsigned-ipa` artifact (see above), and install [Sideloadly](https://sideloadly.io/) on the Mac. Connect the iPhone by cable (same machine/account you will sign with).
2. On the iPhone, enable **Developer Mode** (_Settings → Privacy & Security → Developer Mode_).
3. In Sideloadly, select the IPA, sign in with your (free) Apple ID, and install. Watch for App ID quota errors — if signing fails on quota, free up an old App ID/app rather than retrying blindly.
4. On the iPhone, trust the developer profile: _Settings → General → VPN & Device Management_ → trust your Apple ID profile.
5. Launch Friday. The signing date starts the ~7-day clock — write the re-sign date down.
6. Log in. This is the OAuth deep-link test: the system browser should hand back via `m6loapp://oauth2redirect`. If the redirect never returns, stop and report it (the password-login fallback exists in the web build, but that means the API host sees the password for one login request — see [PRIVACY.md](PRIVACY.md) — so do not silently switch paths).
7. Open dashboard → grades → calendar, then open a grade reveal. Confirm: no unrevealed grade values are shown anywhere before opening; the layout respects the notch/home-indicator (safe areas); scrolling works without rubber-band/pinch-zoom glitches.
8. Confirm haptics during a reveal — expected **silent** today (see limitations above). Report it as a known gap, not a regression.
9. Before the 7-day expiry: re-sign/reinstall via Sideloadly and re-check steps 4–8 still pass.

## Release pipeline — macOS and iOS build tooling (Phase 9)

Maintainer section: how the Apple artifacts are produced and where they land. Both are verified in CI (Release run 49181272694, 2026-12-13): the macOS build is ad-hoc signed and **not notarized**, and the iOS IPA is **unsigned** until Sideloadly re-signs it with a free Apple ID (see the checklist above).

### Local scripts

```bash
bash scripts/build-mac.sh                   # universal .app + .dmg, ad-hoc signed
bash scripts/build-ios-ipa.sh               # Route A: unsigned archive -> build/Friday-<version>.ipa
bash scripts/build-ios-ipa.sh --debugging   # Route B: debugging export (Personal Team)
bash scripts/build-ios-ipa.sh --help
```

- `scripts/build-mac.sh` runs `pnpm tauri build --target universal-apple-darwin --bundles app,dmg`, takes the version from `package.json` (temporarily synced into `src-tauri/tauri.conf.json` for the bundler and restored on exit — that field stays stale in the repo, see AGENTS.md §8), ad-hoc signs the `.app` (`codesign -s -`), and prints the artifact paths. Needs Node 22+, pnpm 9+, and rustup with `aarch64-apple-darwin` and `x86_64-apple-darwin` installed.
- `scripts/build-ios-ipa.sh` Route A (default) runs `pnpm tauri ios build --target aarch64 --debug --no-sign` — Tauri's own unsigned path; a raw `xcodebuild archive` does **not** work because Tauri's _Build Rust Code_ phase needs the parent `tauri ios build` process (see the script header). It then publishes the produced IPA (already packed as `Payload/Friday.app`) as `build/Friday-<version>.ipa` for Sideloadly. Route B (`--debugging`) instead runs `pnpm tauri ios build --target aarch64 --export-method debugging`, which needs a free Personal Team selected in Xcode, and copies the exported IPA to the same path. Route A is verified in CI (run 49181272694); Route B remains a local-Mac option. Without full Xcode the script prints the missing prerequisites and exits nonzero without building anything.
- **`.cargo/config.toml` warning:** `src-tauri/.cargo/config.toml` contains machine-specific Linux NDK linker paths (`/home/joris/...`) for the Android targets. They are inert on macOS and in CI (they only apply to `*-linux-android` targets) — do not copy those paths into a Mac setup or "fix" them from a Mac build.
- The existing Windows/Linux/Android release jobs and the Android 20 MiB APK gate (`APK_SIZE_BUDGET_MB`, `scripts/apk-size-report.sh`) are unchanged by the Apple tooling.

### CI (`.github/workflows/release.yml`)

- **`build-macos`** (`macos-15`): installs Node/pnpm/Rust (both `apple-darwin` targets), runs `scripts/build-mac.sh`, and attaches the universal `.dmg` to the draft GitHub release created by `create-release`. Ad-hoc signed, not notarized — first launch on another Mac needs the quarantine step described above. Verified green in run 49181272694 (18m22s).
- **`build-ios`** (`macos-15`): installs Node/pnpm/Rust (both `apple-ios` targets) plus `xcodegen`, `cocoapods`, and `libimobiledevice` via Homebrew; generates the iOS project with `pnpm tauri ios init --ci` only if `src-tauri/gen/apple` is absent (it is committed, so the shipped project is used); then runs `scripts/build-ios-ipa.sh` (Route A). There is no skip gate — a broken build fails the job. On success the unsigned IPA is uploaded **as a workflow artifact only** (`friday-ios-unsigned-ipa`, with `if-no-files-found: error`) — deliberately not a release asset, because it is unsigned until Sideloadly re-signs it. Download it from the workflow run's Artifacts section, then follow the Sideloadly checklist above (roughly 7-day re-signing, at most ~3 sideloaded apps). Verified green in run 49181272694 (9m42s); the produced `Friday-2.26.0.ipa` was inspected locally (Payload structure, bundle `com.joris.friday`, version 2.26.0, no embedded provisioning profile).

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
