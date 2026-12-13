# Widgets (Phase 8)

Home-screen widgets for Friday: next lessons, today's tests, due homework/todos,
the next study block, level/XP, and — only on explicit opt-in — grades the user
has actually opened.

## Status

| Platform | Status |
| --- | --- |
| Android | Implemented in `src-tauri/gen/android/` (RemoteViews, see below). **Not compile-verified** — no Android SDK build was run for this change; verify with the usual `pnpm tauri android build` before shipping. |
| iOS / macOS | **Not implemented.** There is no `src-tauri/gen/apple/` and no Xcode on the development machine (verified in Phase 0), so no WidgetKit extension exists yet. Plan below; do not hand-edit generated Xcode project files — create the extension target in Xcode when one is available. |
| Snapshot writer (TS → `snapshot.json`) | **TODO.** `buildWidgetSnapshot` exists and is tested, but nothing writes the file yet (out of scope for the Phase 8 Android change). Until a writer lands, the Android widget shows its placeholder lines. |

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

Still to wire (next step, deliberately not in this change): the TS/Rust writer
that calls `buildWidgetSnapshot(...)` + `serializeWidgetSnapshot(...)` and
stores the result at `filesDir/snapshot.json` whenever the dashboard data
changes. Until then `WidgetUpdater` paints placeholder lines
("Open Friday voor je rooster") and does nothing else.

## iOS / macOS plan (needs Xcode + a signing decision)

Prerequisite: a Mac with Xcode. `src-tauri/gen/apple/` does not exist yet;
`pnpm tauri ios init` (or opening the generated project) is where the widget
extension target gets created **in Xcode** — never by hand-editing the
generated `project.pbxproj`.

Intended design, mirroring Android so only one snapshot format exists:

1. **WidgetKit extension target** (`FridayWidgets`) with a `StaticConfiguration`
   timeline provider in the families `systemSmall` / `systemMedium`.
2. **App Group** (e.g. `group.com.joris.friday`) shared between app and
   extension. The app writes the same `snapshot.json` into the group
   container; the extension's timeline provider only decodes it (Codable
   mirror of the schema above) and renders `Text` views. No network, no
   tokens, no Magister calls from the extension — ever.
3. **Reloads** via `WidgetCenter.shared.reloadAllTimelines()` called from the
   same single sync path that rewrites the snapshot (the iOS analogue of the
   `SyncWorker` hook). No extension-side timers beyond WidgetKit's own
   budget; entries carry the snapshot's `generatedAt` so stale data is obvious.
4. Tap opens the app (default `Link`/`widgetURL` to the app), landing on the
   calendar — matching Android's behaviour.

### Sideloading / App-ID quota risk (decide before building)

- A widget extension is a **separate target with its own App ID**, and the
  App Group identifier consumes further provisioning quota.
- Under a **free** Apple ID / sideloading (AltStore, SideStore, Xcode free
  provisioning), App IDs are capped (weekly-reset quotas, installs expiring
  after 7 days, and App Groups are restricted/unavailable in free
  provisioning profiles). In practice the widget extension + App Group are
  likely to either not register or eat the quota needed by the main app —
  i.e. sideloaded iOS widgets are fragile by construction, and a broken
  7-day expiry will silently blank the widget.
- **Fallback (recommended until there is a paid account):** ship widgets on
  **macOS and Android only**, and point iOS users at the web/PWA build
  (fridayapp.nl), which needs no signing at all. Revisit iOS widgets only
  with a **paid Apple Developer Program** membership, where App Groups and
  long-lived provisioning are routine — at that point the plan above applies
  unchanged, including the shared `snapshot.json`.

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
