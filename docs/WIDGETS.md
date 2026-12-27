# Widgets (Phase 8)

Home-screen widgets for Friday: next lessons, today's tests, due homework/todos,
the next study block, level/XP, and — only on explicit opt-in — grades the user
has actually opened.

## Status

| Platform | Status |
| --- | --- |
| Android | Implemented in `src-tauri/gen/android/` (RemoteViews, see below), including size-adaptive layouts (small/medium/large) and a per-widget configure screen (long-press → widget settings). Compile-verified by the Release workflow's Android job. |
| iOS | WidgetKit extension (`FridayWidget`, systemSmall/Medium/Large) in `src-tauri/gen/apple/`, reading the same `snapshot.json` from the shared App Group container (`group.com.joris.friday`). Compile-verified by the Release workflow's iOS job (`--no-sign`); on-device behavior under free-team sideload signing (App Group provisioning) is **not yet verified** — see the iOS section. |
| macOS | Implemented: WidgetKit extension (`FridayMacWidget`, systemSmall/Medium/Large) in `src-tauri/gen/macos-widget/`, built by `scripts/build-mac.sh` and embedded into `Friday.app/Contents/PlugIns/` (the DMG is rebuilt so it ships the widget), reading the same `snapshot.json` from the shared App Group container (`group.com.joris.friday`, Rust FFI write enabled on macOS too). Compile-verified by the Release workflow's macOS job (`FRIDAY_REQUIRE_MAC_WIDGET=1` + a DMG-content check that mounts the DMG and asserts the `.appex`). **Runtime caveat:** ad-hoc-signed builds have no team to provision the App Group, so the widget may not register at all or may stay on its placeholder — see the macOS section. |
| Windows/Linux | **No widget, by design.** Neither OS offers a WidgetKit-style embeddable widget platform for third-party desktop apps, so none is invented here; desktop users on Windows/Linux get the tray icon + notifications instead. |
| Snapshot writer (TS → `snapshot.json`) | Implemented: the Dashboard calls `writeWidgetSnapshot` (`widget-snapshot-writer.ts`) whenever dashboard data loads; the Rust `write_widget_snapshot` command persists it (Android `filesDir`, iOS/macOS also the App Group container). Sections are gated by **Instellingen → Widgets**; grades additionally require the explicit opt-in there and only ever contain opened grades. |

## The snapshot contract

One platform-neutral JSON blob, built by the pure, import-free
`buildWidgetSnapshot` in `src/lib/widget-snapshot.ts` and stored as
`snapshot.json` (Android reads it from `filesDir`):

```jsonc
{
  "version": 1,
  "generatedAt": "2026-11-09T10:00:00.000Z",
  "level": 3, "xp": 1234,
  "nextLessons":  [{ "subject": "Wiskunde", "start": "...", "end": "...", "room": "B214", "teacher": null, "lessonHour": 4 }],
  "todayTests":   [{ "subject": "Wiskunde", "title": "...", "start": "..." }],
  "homeworkDue":  [{ "title": "Opgave 12", "subject": "wi", "due": "..." }],
  "todosDue":     [{ "title": "Boek terugbrengen", "due": "2026-11-10" }],
  "nextPlanBlock": { "title": "...", "itemType": "study_block", "start": "...", "end": "..." } ,
  "grades":       [{ "id": 123, "subject": "Wiskunde", "value": "7,5", "date": "..." }]
}
```

Guarantees (enforced and tested in `src/lib/widget-snapshot.test.ts`):

- **Hidden grades never leak.** The `grades` section is present only when
  `showGradesInWidgets === true` *and* the grade id is in `openedGradeIds`
  (grade-reveal's opened set, see `grade-reveal.ts`). Missing/empty opened set
  fails closed. Unrevealed grades are absent entirely — no value, subject or
  date. Callers with grade-reveal switched off must pass the ids they consider
  visible; there is deliberately no shortcut.
- **Whitelist only.** Every section is rebuilt field-by-field. Tokens, message
  bodies and any other extra input fields cannot reach the file — the input
  types do not even declare them.
- **Sorted and capped:** at most 10 items per section (lessons/tests/homework/
  todos soonest-first, grades newest-first), text fields length-capped, and
  the serialized JSON is always < 50 KB (`MAX_WIDGET_SNAPSHOT_BYTES` = 49,000
  with a final drop-to-fit pass).

## Android (RemoteViews, no Glance)

Per AGENTS.md §12 the widget uses framework `RemoteViews` — no Glance
dependency, no new native/JS weight against the 20 MB APK budget.

| File | Role |
| --- | --- |
| `src-tauri/gen/android/app/src/main/java/com/joris/friday/FridayWidgetProvider.kt` | `AppWidgetProvider`; `onUpdate` (widget just placed) delegates to the one refresh entry point. |
| `…/com/joris/friday/WidgetUpdater.kt` | Reads `filesDir/snapshot.json`, builds title + ≤6 lines, pushes `RemoteViews` to every placed widget. Never throws. |
| `…/res/layout/widget_friday.xml` | Title + lines `TextView`s in a padded `LinearLayout`. |
| `…/res/drawable/widget_background.xml` | Rounded-rect shape background (no image assets). |
| `…/res/xml/widget_friday_info.xml` | Provider metadata: `updatePeriodMillis="0"`, 4×2 cells, resizable. |
| `AndroidManifest.xml` | `.FridayWidgetProvider` receiver with the `APPWIDGET_UPDATE` filter. |

Customization (per widget): long-press the placed widget → widget settings
(or the launcher's edit affordance) opens `WidgetConfigActivity`
(`android:configure`), where the user toggles lessen/huiswerk/taken/planblok/
level+XP/cijfers (alleen geopende; default uit) and a light background, per
widget id (`friday_widget_prefs`). `WidgetUpdater.refreshWidget` applies
those choices plus a size bucket (small ≤2 lines, medium 5 lines + Agenda/
Cijfers shortcut chips, large 9 lines + chips) derived from the widget's
current `AppWidgetOptions`. The app-wide **Instellingen → Widgets** toggles
gate what enters the snapshot in the first place (belt and braces: a section
must be enabled in both places to show).

Refresh model — **no new scheduler** (AGENTS.md §6): `updatePeriodMillis="0"`
turns off the system's periodic widget updates entirely. The single trigger is
one line in the existing sync path, `WidgetUpdater.refresh(applicationContext)`
at the end of `SyncWorker.processSyncResult` (after notifications and DND
scheduling, inside the existing try/catch; `refresh` itself also swallows
everything). The exact-alarm chain + 60-minute backstop already guarantee this
runs on the normal sync cadence; adding a widget alarm/timer would recreate
the two-writers class of bug §6 forbids.

Tapping the widget opens `MainActivity` with the existing notification-tap
extra (`target_page=calendar`, consumed once by
`MainActivity.rememberNotificationTap`) via an immutable `PendingIntent` —
the same pattern as `NotificationHelper`.

The TS/Rust writer is wired: the Dashboard calls
`writeWidgetSnapshot(...)` whenever dashboard data loads (gated by
Instellingen → Widgets), the Rust `write_widget_snapshot` command stores
`filesDir/snapshot.json` atomically, and the existing sync path repaints via
`WidgetUpdater.refresh`. Before the first dashboard load (or with the file
absent) the widget paints the placeholder line ("Open Friday voor je
rooster").

## iOS — WidgetKit extension (implemented, sideload signing caveat)

Implemented as described in the original plan, with these concrete choices:

1. **Extension target** `FridayWidget` in `src-tauri/gen/apple/project.yml`
   (XcodeGen is the source of truth; CI runs `xcodegen generate` before the
   iOS build) with a `StaticConfiguration` timeline provider in
   `systemSmall` / `systemMedium` / `systemLarge`. It decodes the shared
   `snapshot.json` (Codable mirror) and renders `Text` views only — no
   network, tokens, or Magister calls from the extension, ever. Tap opens
   the app via the `friday://` scheme.
2. **App Group** `group.com.joris.friday` (entitlements on both targets).
   The app writes the same snapshot into the group container from Rust
   (`write_widget_snapshot` → Foundation FFI
   `containerURL(forSecurityApplicationGroupIdentifier:)`), best-effort: if
   the group is unavailable the write is skipped and the widget keeps its
   placeholder.
3. **Reloads:** timeline policy `.after(now + 15 min)` — WidgetKit budgets
   reloads, and there is no reload API called from the app side (deliberately
   no fragile WidgetCenter FFI). Expect up to ~15 minutes of staleness.
4. **macOS:** the same design ships as a desktop widget embedded in
   `Friday.app` — see the macOS section below.

### Sideloading / App-ID quota risk (unchanged, still applies)

- A widget extension is a **separate target with its own App ID**, and the
  App Group identifier consumes further provisioning quota.
- Under a **free** Apple ID / sideloading (Sideloadly, AltStore, SideStore,
  Xcode free provisioning), App Groups may not provision at all: the
  `--no-sign` CI build compiles, but a free-team-signed install can fail to
  register the group (widget then shows its placeholder forever) or eat the
  App-ID quota the main app needs. Installs also expire after ~7 days.
- If the group/container does not resolve on your device, the widget cannot
  read data — that is expected under free signing, not a bug to chase.
  Long-lived, reliable App Groups want a **paid Apple Developer Program**
  membership. Until then the PWA (fridayapp.nl → Add to Home Screen) remains
  the zero-signing iPhone route.

## macOS — desktop widget embedded in Friday.app (implemented, ad-hoc signing caveat)

The desktop widget is a second WidgetKit extension, built not as part of a
Tauri Xcode project (desktop bundles have none) but as a small standalone
XcodeGen project that `scripts/build-mac.sh` builds and embeds after the
Tauri build:

1. **Extension target** `FridayMacWidget` in
   `src-tauri/gen/macos-widget/project.yml` (XcodeGen is the source of
   truth; the generated `.xcodeproj` is gitignored). App-extension,
   deployment target macOS 15.0, bundle id `com.joris.friday.macwidget`,
   `StaticConfiguration` with `systemSmall` / `systemMedium` /
   `systemLarge`. The Swift snapshot model and rendering are the macOS twin
   of the iOS widget (`FridayMacWidget.swift` mirrors
   `gen/apple/FridayWidget/FridayWidget.swift` — keep them in sync): it
   decodes the shared `snapshot.json`, renders `Text` views only, never
   touches the network or tokens, taps open `friday://`, and schedules the
   next timeline reload ~15 minutes out (WidgetKit budgets reloads; expect
   up to ~15 minutes of staleness, same as iOS).
2. **App Group** `group.com.joris.friday`, same as iOS. The app side is the
   existing Rust FFI in `widget_snapshot.rs`, now also compiled for macOS
   (`cfg(any(target_os = "ios", target_os = "macos"))`): writes are
   best-effort, and a missing group simply leaves the placeholder. The
   extension carries the entitlement from its entitlements file (baked in
   by `xcodebuild`); the **app** gets it from
   `src-tauri/gen/macos-widget/Friday.entitlements`, applied by the build
   script's `codesign` step (see below) rather than via Tauri bundler
   config, so a plain `pnpm tauri build` desktop flow is unchanged.
3. **Embedding flow** (`scripts/build-mac.sh`, after `pnpm tauri build`):
   `xcodegen generate` → `xcodebuild` (Release, universal
   `arm64 x86_64` to match the universal app, ad-hoc identity `-`) → copy
   `FridayMacWidget.appex` into `Friday.app/Contents/PlugIns/` → ad-hoc
   sign deep → re-sign per bundle, innermost first (the `.appex` with its
   widget entitlements, then the outer app with `Friday.entitlements`) →
   `codesign --verify --deep --strict` → rebuild the DMG with `hdiutil`
   from the signed app (plus an `/Applications` symlink) so the shipped DMG
   contains the widget. Tauri's own DMG is created before embedding, so it
   is replaced only after a successful rebuild (to a temp file first); a
   rebuild failure keeps Tauri's DMG and warns.
4. **Failure policy:** embedding is **best-effort locally** — without
   `xcodegen`/full Xcode, or on any widget-build/signing failure, the
   script prints a loud warning and still ships the plain app+DMG (the
   pre-existing macOS build cannot be broken by the widget). CI is strict:
   the Release workflow's `build-macos` job installs xcodegen and runs the
   script with `FRIDAY_REQUIRE_MAC_WIDGET=1` (any widget failure exits
   nonzero), then mounts the DMG and asserts
   `Friday.app/Contents/PlugIns/FridayMacWidget.appex` exists — so the
   macOS job compile-verifies the Swift extension, the entitlements
   signing, and the DMG contents on every Release.
5. **Windows/Linux:** no widget, deliberately (see Status table). There is
   no OS-level embeddable-widget platform for third-party desktop apps on
   either OS; the tray icon + desktop notifications are the surface there.

### Signing caveat (read this before reporting "the widget doesn't appear")

Shipped macOS builds are **ad-hoc signed with no Apple team** (see
INSTALL.md). App Groups are provisioned per team, so under ad-hoc/no-team
signing `containerURL(forSecurityApplicationGroupIdentifier:)` may return
`nil` even with the entitlement present in both signatures — the app-side
write is then skipped and the widget keeps its placeholder — and macOS may
not register the widget in the Notification Center gallery at all. That is
a signing/provisioning limitation, not a code path to debug: reliable
registration and group-container access want the app + extension signed
with the same real team (Developer ID, or a free Personal Team in a local
Xcode build). The embedding, entitlements, and DMG contents are
compile-/content-verified in CI; on-device registration under ad-hoc
signing is explicitly **not** guaranteed. To add the widget on a Mac where
it does register: Notification Center (click the date/time at the
top-right) → Edit Widgets → Friday; install the app in `/Applications`
first.

## Verification checklist (when toolchains are available)

- `node src/lib/widget-snapshot.test.ts` — invariant/cap tests (runs anywhere).
- Android: `pnpm tauri android build --apk --target aarch64 --split-per-abi`
  (arm64 only, AGENTS.md §12), place the widget, confirm placeholder →
  content after a sync, confirm no `PeriodicWork`/alarm exists for widgets,
  and re-check the APK still fits the 20 MB budget
  (`scripts/apk-size-report.sh`).
- iOS (future): build the extension in Xcode, confirm the App Group container
  file appears after a sync, and that killing/reinstalling the sideload does
  not corrupt the main app's provisioning.
- macOS: `bash scripts/build-mac.sh` on a Mac with xcodegen + full Xcode
  (or the CI `build-macos` job, which runs with
  `FRIDAY_REQUIRE_MAC_WIDGET=1` and mounts the DMG to assert the `.appex`).
  Confirm `Friday.app/Contents/PlugIns/FridayMacWidget.appex` exists and
  `codesign -d --entitlements :-` shows `application-groups` on both the
  app and the `.appex`. On a real Mac, add the Friday widget from
  Notification Center and confirm placeholder → content after a dashboard
  load; expect possible non-registration under ad-hoc signing (see the
  macOS signing caveat) and verify definitively with a team-signed build.
