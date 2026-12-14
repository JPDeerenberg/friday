# Widgets (Phase 8)

Home-screen widgets for Friday: next lessons, today's tests, due homework/todos,
the next study block, level/XP, and — only on explicit opt-in — grades the user
has actually opened.

## Status

| Platform | Status |
| --- | --- |
| Android | Implemented in `src-tauri/gen/android/` (RemoteViews, see below), including size-adaptive layouts (small/medium/large) and a per-widget configure screen (long-press → widget settings). Compile-verified by the Release workflow's Android job. |
| iOS | WidgetKit extension (`FridayWidget`, systemSmall/Medium/Large) in `src-tauri/gen/apple/`, reading the same `snapshot.json` from the shared App Group container (`group.com.joris.friday`). Compile-verified by the Release workflow's iOS job (`--no-sign`); on-device behavior under free-team sideload signing (App Group provisioning) is **not yet verified** — see the iOS section. |
| macOS | **No widget.** The desktop app has no WidgetKit extension target (Tauri desktop bundles are not Xcode projects); use the in-app dashboard/tray instead. |
| Snapshot writer (TS → `snapshot.json`) | Implemented: the Dashboard calls `writeWidgetSnapshot` (`widget-snapshot-writer.ts`) whenever dashboard data loads; the Rust `write_widget_snapshot` command persists it (Android `filesDir`, iOS also the App Group container). Sections are gated by **Instellingen → Widgets**; grades additionally require the explicit opt-in there and only ever contain opened grades. |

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
4. **macOS:** no widget (see Status table).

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
