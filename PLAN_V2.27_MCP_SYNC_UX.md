# Friday v2.26.2 → v2.27.0 — Plan for OpenCode (orchestrator + subagents)

> Written against `friday-main_2_.zip` (v2.26.2). Findings below are tagged **[verified]** (seen in the code, file named)
> or **[hypothesis]** (likely cause, must be proven by a failing test before fixing).
> Read `AGENTS.md`, `docs/MCP.md` and `docs/ARCHITECTURE.md` first. `AGENTS.md` always wins over this file.

## 0. Kickoff prompt (paste into OpenCode)

```text
Read PLAN_V2.27_MCP_SYNC_UX.md completely, then AGENTS.md, docs/MCP.md, docs/ARCHITECTURE.md.
You are the ORCHESTRATOR. Do not write feature code yourself except glue and conflict fixes.
Run the waves in section 3. Dispatch subagents in parallel only where the file-ownership table
(section 4) says lanes are disjoint. Every subagent gets the template in section 5.
Tests first: each bug starts as a failing test. Keep PLAN3_STATUS.md up to date (section 6).
Do NOT commit or push; at the end report and ask me. Verify everything yourself (section 7) before
you tell me it is done.
```

## 1. Hard rules (from AGENTS.md — violating any of these = task rejected)

1. `pnpm` only. Svelte 5 runes only. Dutch UI text. M3 tokens (`--m3-*`), shared primitives in `src/lib/components/`.
2. AI tools live in `shared/ai-spec/tools.json` (+ `prompt.nl.md`). Never hand-edit tool definitions in `web-ai-tools.ts`,
   `ai.ts`, `ai/tools.rs`, `ai_client.rs`. `ai-parity.test.ts` must stay green. `mcp/tools.rs` is a **hand-mirrored** table: update it too
   (and add the parity test from task M-5).
3. `src-tauri/src/client.rs` is the highest-risk file. Keep `force_refresh` staleness guard and the 30 s `acquire_refresh_lock` timeout.
4. Android sync: no third scheduler, no foreground service, `SyncStateManager` is the only writer of `sync_state.json`.
5. `crates/web-api` stays stateless (no DB, no sessions).
6. New dependencies need a one-line justification in the status file. App size matters (it already grew 15 → 35 MB): no drag-and-drop
   library, no date library, no icon pack besides `@lucide/svelte`.
7. Every grade value that leaves the app (AI tool, MCP, notification, search) goes through the hidden-grade/reveal filter
   (`filter_hidden_grades`, `grade-reveal.ts`). Every new tool that can return grades gets a test proving this.
8. Versions are bumped together in `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (`friday` entry) — only in the final step (→ `2.27.0`).
9. No commits/pushes unless the user asks (AGENTS.md §8). Work in the tree; lanes own disjoint files.
10. New `*.test.ts` files must be registered (see task T-3 — until then append to the `test` script in `package.json`).

## 2. What we found (read this before dispatching)

| # | Finding | Where | Tag |
|---|---------|-------|-----|
| F1 | MCP uses device time instead of Amsterdam time: `chrono::Local::now()` in `get_studiewijzers` (~L1408), `now_local_iso()` (~L1572), `set_homework_duration` (~L2091). This contradicts the rule at the top of `ai/time.rs`. | `src-tauri/src/mcp_server.rs` | verified |
| F2 | MCP `get_calendar_events` returns the raw serialized `CalendarEvent` (Magister `Start`/`Einde` strings, no timezone, nothing slimmed, no `meta`), while the in-app AI returns `slim_calendar_item` + `meta` via `ai/tools.rs`. Two shapes, no timezone info anywhere, no "what time is it now" tool → a harness in another timezone shifts everything by 1–2 h. | `mcp_server.rs` ~L1102, `ai/tools.rs` ~L768 | verified |
| F3 | There is **no** tool to delete or update a calendar event (only `create_calendar_event`). | `shared/ai-spec/tools.json` | verified |
| F4 | `get_grades` only has `top` (max 20, latest only). `get_calendar_events` has no school-year parameter and max 62 days per call. `get_absences` has no school year either. Only `get_full_grade_overview` takes `schoolyear_id`. No search tools exist at all. | `tools.json` | verified |
| F5 | MCP server binds `127.0.0.1` only and rejects non-loopback `Host` headers. | `mcp_server.rs` L52, L189, L453 | verified |
| F6 | Dashboard is hard-coded (`NextLessonHero`, grade banner, tomorrow/agenda section, week stats, `LevelCard`, `QuickGradeSliders`, `QuestsCard`, `FriendsCard`, `WrappedCard`, …). No layout setting exists. | `routes/dashboard/Dashboard.svelte` (1391 lines) | verified |
| F7 | `sectionIcon(id)` falls back to the circle-"i" (about) icon for `aiSchedule`, `sync`, `algemeen` and `demo`. That is the repeated "!" icon. `debug` uses a gear glyph, `ai` a sun glyph, `data`/`downloads` almost the same folder. | `src/lib/icons.ts` L139–164 | verified |
| F8 | Stocks portfolio is stored only in `localStorage` key `friday_stocks_v1`. `sync-service.ts` syncs `casino.state` but nothing for stocks → aandelen never sync. | `routes/spellen/Spellen.svelte` L43, `sync-service.ts` | verified |
| F9 | Sell pays out XP via `awardXp(floor(proceeds), {kind:"stock_sell", ref:"beurs"})` while the portfolio is device-local and the XP ledger syncs → selling the same lot on two devices pays twice. | `Spellen.svelte` ~L395 | verified code / hypothesis exploit |
| F10 | "Sold everything but it stays in the portfolio": `sellStock` removes whole lots correctly, so the leftover is probably a **dust lot** (the "Alles" chip sells an XP *amount*, converted to shares with rounding, leaving e.g. 1 micro-share) or a zero-qty lot kept by `sanitizePortfolio`. | `stocks.ts` `sellStock`, `positionSummaries`; `Spellen.svelte` `tradeStock` | hypothesis |
| F11 | Helper text under the trade form is 3 sentences. | `Spellen.svelte` ~L1163 | verified |
| F12 | XP: `creditCardXpOnce` and `seedCardXpOnce` have a fallback branch that **adds XP to the wallet even when the ledger rejected the entry** (`quests.set({...next, xp: rolled.xp + gain})`). The dedupe map `seen` is pruned (`pruneSeen`, `quests.ts` ~L387). `resetCollection()` clears opened/unlocked cards. `seedCardXpOnce` writes `seed:cards:<season>` with a *different amount* after a reset → ledger conflict → fallback adds XP anyway. | `quests-store.ts` ~L520–590, `quests.ts`, `grade-reveal.ts` L249 | verified code / hypothesis exploit |
| F13 | 23 places derive a date with `toISOString().slice(0,10)` / `.split("T")[0]` (UTC!). For a `Date` at local midnight in Amsterdam this returns the **previous day** → plan blocks land on the wrong day. Worst offenders: `AiSchedule.svelte` (L139, 286–287 `slice(0,19)`, 586, 670, 679, 787, 1324), `AiScheduleTimeline.svelte` L46, `AddAiScheduleItemModal.svelte` L48, `ai-schedule.ts` L667, `Calendar.svelte` L1094. | grep | verified |
| F14 | Update check exists (`updates.ts`, `updateStatus` store, 24 h TTL) but the UI only shows a dot in Settings → "Over de app". | `src/lib/updates.ts`, `Settings.svelte` | verified |
| F15 | Desktop notifications = Tauri tray + Rust 60 s `notify-tick` event that wakes a TS engine inside the webview. Needs the app process; unreliable when the window is hidden/closed. Android = Kotlin + Rust JNI `do_sync`. | `desktop_notify.rs`, `notify-engine.ts` | verified |
| F16 | `package.json` `test` is one giant `&&` chain (new tests must be added by hand, first failure hides the rest, `offline.test.ts` is listed **twice**). `AGENTS.md` says "6 frontend test files" (stale). `docs/MCP.md` is partly stale. | `package.json`, docs | verified |
| F17 | Huge files: `Settings.svelte` 5039 lines, `Grades.svelte` 5090, `Friends.svelte` 3233, `AiSchedule.svelte` 3081, `Calendar.svelte` 3008. Many lanes below touch `Settings.svelte` → conflict risk (solved by the "settings registration" rule in §4). | — | verified |

**Assumption to confirm in the report:** "homework sync does not work for aandelen" is read as "the cross-device sync does not carry the aandelen" (F8).
Lane S also audits the homework-related sync paths; if the user meant something else, document it in `PLAN3_STATUS.md`.

## 3. Waves

```
Wave 0  Baseline + reproduction tests (all read-only except new test files)
Wave 1  Foundations (parallel): T time+tests, I icons, U update popup, D1 dashboard-layout module, M-1/M-2 MCP transport+time
Wave 2  Features (parallel): D2 dashboard UI, X xp+stocks, P plan UX, M-3/M-4 MCP tools+search
Wave 3  S sync overhaul (after X) ‖ N desktop notifier service (independent)
Wave 4  Integration: Settings registration, docs, self-audit, version bump, final gates, report
```

Gate between waves: `pnpm check` clean, `pnpm test` green (also under the TZ matrix once T-2 exists), `cargo check --lib` clean.

### Wave 0 — baseline and reproduction (orchestrator + 4 explorers in parallel)

- **W0-1 baseline:** `pnpm install`, `pnpm check`, `pnpm exec prettier --check .`, `pnpm test`, `cd src-tauri && cargo check --lib && cargo test --lib`
  (note durations and pre-existing failures in `PLAN3_STATUS.md` so nobody gets blamed for them).
- **W0-2 time repro (Rust + TS):** failing tests for F1/F2/F13 (see T-1, M-1). Run Rust tests with `TZ=UTC` and `TZ=America/New_York`.
- **W0-3 XP/stocks repro:** failing tests for F9/F10/F12 (see X-1).
- **W0-4 map:** read-only report `fixes/PLAN3_MAP.md` (create `fixes/` if missing): (a) the final list of dashboard blocks and which data each one needs,
  (b) every icon used on the Settings page (location → icon), (c) which Rust code in `jni.rs`/`commands/notifications.rs` is Android-only vs reusable (for N),
  (d) the canonical way the app interprets Magister `Start`/`Einde` strings (look at `next-lesson.ts`, `calendar-changes.ts`, `ai-time.ts`, Calendar page) —
  **MCP must copy this convention exactly**; check whether Magister's strings carry a bogus `Z` suffix while being Amsterdam wall-clock,
  (e) whether `crates/web-api` allows `DELETE`/`PUT` on `personen/{id}/afspraken/*`.

## 4. File ownership and serial lanes

| Lane | Owns (only this lane edits these) |
|------|-----------------------------------|
| T | new `src/lib/local-date.ts` (+test), `scripts/run-tests.mjs`, UTC-slice fixes **everywhere** (T runs first, before P/X/S touch the same files), `package.json` `test` script |
| I | `src/lib/icons.ts`, new `src/lib/icons.test.ts`, `routes/dev/Gallery.svelte` |
| U | `src/lib/updates.ts`, new `src/lib/components/UpdateDialog.svelte`, mount line in `routes/+layout.svelte` |
| D1/D2 | new `src/lib/dashboard-layout.ts` (+test), new `src/lib/components/dashboard/*`, `routes/dashboard/Dashboard.svelte` |
| M (serial inside lane: M-1 → M-2 → M-3 → M-4 → M-5) | `src-tauri/src/mcp_server.rs`, `src-tauri/src/mcp/*`, `src-tauri/src/ai/time.rs`+`src/lib/ai-time.ts`, `shared/ai-spec/tools.json`, `ai/tools.rs`, `web-ai-tools.ts`, `router.json`, `docs/MCP.md` |
| X | `quests.ts`, `quests-store.ts`, `xp-ledger.ts`, `xp-rules.ts`, `grade-reveal.ts`, `stocks*.ts`, `routes/spellen/Spellen.svelte` |
| P | `routes/ai-schedule/*`, `lib/components/ai-schedule/*`, `plan-automation.ts`, `web-planner.ts`, `ai-schedule*.ts` |
| S | `sync-service.ts`, `sync-merge.ts`, `sync-codec.ts`, `sync-types.ts`, `sync-health.ts` |
| N | new `crates/friday-notifier/`, `src-tauri/src/desktop_notify.rs`, `notify-*.ts`, `shared/notify-spec/` |

**Settings registration rule.** `Settings.svelte` is owned by nobody. Each lane builds its settings UI as its own component under
`src/lib/components/settings/<Name>.svelte` and writes a 3-line registration snippet in its report. In Wave 4 one agent wires all snippets in
(serial), and may split the file into section components while doing so.

Other shared files (`tools.json`, `package.json`, `CHANGELOG.nl.md`, `AGENTS.md`) are touched only by the lane named above or by the orchestrator in Wave 4.

## 5. Subagent roles and the prompt template

Roles: **explorer** (read-only, writes a findings file), **tester** (writes failing tests first, runs the TZ matrix), **implementer-<lane>**,
**reviewer** (diff vs `AGENTS.md` + acceptance criteria + `svelte` MCP autofixer), **ui-verifier** (Playwright on `pnpm dev` :1420, 390×844 and 1280×800,
screenshots; DeepSeek has vision, use it; no console errors), **security-reviewer** (M-3, M-4, N).
Use MCP servers from AGENTS.md §9: `svelte`, `tailwindcss`, `tauri`, `context7`, `playwright`, `android-mcp-server` only for Kotlin.

Template for every dispatch:

```text
ROLE: <role> for lane <X>, task <ID>.
GOAL: <one sentence from this plan>.
OWN (may edit): <files>. DO NOT TOUCH: everything else, especially client.rs, Settings.svelte, tools.json (unless owned).
STEPS: 1) read the listed files 2) write/extend the failing test 3) implement 4) run: <commands> 5) fix until green.
DONE WHEN: <acceptance bullets copied from the task>.
REPORT (max 25 lines): files changed, tests added, commands run + result, open questions, Settings snippet (if any).
```

## 6. Status file the orchestrator keeps (`PLAN3_STATUS.md`)

Table with: task id · owner · state (todo/doing/review/done) · tests added · gates passed · notes/decisions · new dependencies (with justification).
Update after every subagent report. If a design fork appears, pick the simplest option that satisfies the acceptance bullets and write the decision down.

---

## 7. Workstreams

### T — Time correctness (Wave 1, first) — fixes F13, part of F1/F2, "plan lands on the wrong day"

- **T-1 helper.** `src/lib/local-date.ts`: `localDateKey(d: Date): string` (yyyy-MM-dd from local fields), `localIsoNoTz(d: Date): string` (yyyy-MM-ddTHH:mm:ss from local fields),
  `parseLocalDate(key): Date` (local noon to dodge DST edges), `addDays`. Reuse `ai-time.ts` Amsterdam helpers where "today" is meant. Unit tests with `TZ` set (see T-2).
- **T-2 TZ matrix + runner.** `scripts/run-tests.mjs`: discovers `src/**/*.test.ts`, picks the right `--import ./src/lib/test-hooks-register.ts` flag (copy the
  rule from today's chain: those files that currently use it), runs **all** files (no early exit), prints a summary, supports `--tz Europe/Amsterdam,UTC,America/Los_Angeles,Pacific/Auckland`.
  `pnpm test` → runner; `pnpm test:tz` → full matrix. Remove the duplicate `offline.test.ts`.
- **T-3 sweep.** Replace all 23 occurrences (`grep -rn "toISOString()\.\(slice\|split\)" src`): date keys → `localDateKey`, wall-clock strings → `localIsoNoTz`,
  keep `toISOString()` only where a true UTC instant is intended (comment why). Add `no-utc-date-slice.test.ts` that fails when the pattern reappears outside an allow-list.
- **Acceptance:** with `TZ=Europe/Amsterdam`, a `Date` at local 00:00 selected in the plan page yields that same day; `AddAiScheduleItemModal` `created_at/updated_at`
  are local-wall-clock like every other plan field; whole suite green under all four timezones.

### I — Icons (Wave 1) — fixes F7

- Replace the raw-SVG `sectionIcon()` with registry names rendered through `<Icon name=…/>` (Lucide, tree-shaken; add only the needed imports to `icons.ts`; check each name exists in the installed `@lucide/svelte`).
- Proposed unique mapping (OpenCode may swap for something better, but every section needs a **distinct, semantically right** icon, verified at 16 px in the Gallery):
  `ai`→sparkles · `aiSchedule`→calendar-clock · `sync`→cloud-sync (or refresh-cw) · `mcp`→plug-zap · `widgets`→layout-grid · `dashboard` (new)→layout-dashboard (must be visibly different from widgets; if not, pick another)
  · `algemeen`→sliders-horizontal · `agenda`→calendar · `cijfers`→graduation-cap · `thema`→palette · `meldingen`→bell · `data`→database · `downloads`→folder-down · `debug`→bug · `about`→info · `demo`→flask-conical.
- Also audit icons *inside* Settings (info tiles, warnings, buttons): same meaning may share an icon, different meanings may not (the three `alert` warnings are fine).
- `icons.test.ts`: every Settings section id (import the list, don't copy it) has an icon key, there is **no fallback**, keys are unique. Unknown id in dev → `console.error`.
- **Acceptance:** Gallery page shows all section icons in a grid; ui-verifier screenshots Settings (mobile list + desktop sidebar) with no two sections sharing an icon.

### U — Update popup (Wave 1) — fixes F14

- `UpdateDialog.svelte` (M3 dialog/sheet) mounted once in `+layout.svelte`. Shows when `updateStatus.status === "available"` and the version is not dismissed.
  Stores `friday-update-dismissed` (`{version, until}` in localStorage).
- Buttons: **Nu bijwerken** (opens the right place per platform: Android → release page/APK asset or the install channel in `docs/INSTALL.md`; Windows/Linux → release page;
  web/PWA → *different flow*: if the service worker has a waiting worker, button "Vernieuwen" does `skipWaiting` + reload, no GitHub link), **Later** (snooze 24 h), **Deze versie overslaan**.
  Show version + first ~10 lines of the release notes through `MarkdownRenderer` (sanitized).
- Never show: in demo mode, offline, during onboarding/login, while a grade reveal/pack opening/game is running (wait for dashboard idle ≥ 3 s).
- Setting "Update-melding tonen" (default on) as `settings/UpdatePrefs.svelte` snippet for "Over de app".
- Use ETag/`If-None-Match` on the GitHub call (cheaper against the rate limit). Dev-only preview: `?fake-update=9.9.9` guarded by `import.meta.env.DEV`.
- **Acceptance:** tests for show/snooze/skip/dismiss logic (pure functions in `updates.ts`, extend `updates.test.ts`); ui-verifier screenshot of the dialog on both viewports; "What's new" sheet after updating is not duplicated by this dialog.

### D — Editable dashboard (D1 in Wave 1, D2 in Wave 2) — fixes F6

- **D1 module** `src/lib/dashboard-layout.ts` (pure, no stores): `DashboardWidgetId` union; registry `{id, title, description, defaultOrder, needs: ("events"|"grades"|…)[], availability}`;
  `DashboardLayout = {version: 1, order: id[], hidden: id[]}`; `sanitizeLayout` (drop unknown ids, append new widgets at their default position, dedupe),
  `moveWidget(layout, id, toIndex)`, `moveUp/Down`, `toggleHidden`, `resetLayout`, `visibleWidgets(layout, ctx)`. Tests incl. forward-compat (new widget added in a later release appears for existing users).
- **D2 UI.**
  1. Extract every dashboard block into `src/lib/components/dashboard/<Widget>.svelte` (the big "tomorrow/agenda" and "week stats" blocks included). `Dashboard.svelte` becomes a thin shell:
     `{#each visible as id (id)} <svelte:component this={map[id]} …/> {/each}` with the existing `springIn` stagger.
  2. **Hidden widgets must not fetch.** Make the `Promise.allSettled` fan-out conditional on the visible widgets' `needs` (hero + tomorrow share `events`; fetch once).
  3. Settings section "Dashboard" (`settings/DashboardLayoutEditor.svelte`): list with switch (show/hide), ▲/▼ buttons (accessible), drag handle using pointer events (snap, auto-scroll, haptic-free), "Standaard herstellen".
     Optional: long-press on the dashboard → "Dashboard aanpassen" opens the same editor.
  4. Persist in `userSettings` (localStorage merge) and make sure it travels with the `settings` sync category (verify; if settings sync is allow-listed, add the key).
  5. Empty state when everything is hidden ("Je dashboard is leeg — pas het aan in Instellingen").
- **Acceptance:** layout survives reload and sync merge; demo mode works; hidden widget makes no network call (test with a fake client counting calls); ui-verifier screenshots editor + dashboard after reordering on both viewports.

### M — MCP and AI tools (serial lane M-1 → M-5)

**M-1 time correctness (Wave 1).** Fixes F1/F2.
- In `ai/time.rs` (+ mirror in `ai-time.ts`): add `amsterdam_offset_at_local(naive) -> Result<FixedOffset, Gap|Ambiguous>` and `to_amsterdam_iso(naive_or_instant)` if not already there. DST-aware (last Sunday of March/October rule already exists in the file).
- Replace every `chrono::Local::now()` in `mcp_server.rs` (and grep `Local::now`/`Utc::now` in the rest of `src-tauri/src` for user-facing uses) with `ai::time` helpers.
- **One output convention** for all MCP + in-app AI tools: `date` = `yyyy-MM-dd` (Amsterdam), `start`/`end` = ISO-8601 **with offset** (`2026-12-15T08:30:00+01:00`), every response carries `meta.tz = "Europe/Amsterdam"` and `meta.now`.
  Use the convention W0-4(d) found for interpreting Magister's strings (strip a bogus `Z` if it is wall-clock). **Inputs** accept naive (= Amsterdam), `Z`, or `±hh:mm` and are converted; DST gap/overlap → clear Dutch error with a suggested valid time.
- MCP `get_calendar_events` must use the same `slim_calendar_item` + `meta` + pagination as the in-app AI (one code path → one behaviour; also fewer tokens).
- New tool `get_server_info` (pack `core`, no scope needed): `{app_version, tz, now, utc_offset, person (id, name, class), current_schoolyear, scopes_granted, write_enabled, tool_count, limits}`.
  Tool descriptions of all date-taking tools say "Amsterdam-tijd" once, concisely.
- **Tests (Rust, run with `TZ=UTC` and `TZ=America/New_York`):** fixture event `2026-12-15T08:30:00` (and the `…0000000Z` variant if W0-4 says Magister sends it) → output `+01:00` in winter and `+02:00` on 2026-06-15; 2026-10-25 02:30 → ambiguous error; 2026-03-29 02:30 → gap error.

**M-2 LAN mode (Wave 1/2).** Setting "Toegang via lokaal netwerk" (default **off**). Fixes F5.
- Config `lan_access: bool` added to `set_mcp_server(...)`, `update_mcp_config(...)`, status → `{running, address, lan, urls: [...]}`; changing `lan_access` **rebinds** (today hot-update never rebinds). `src/lib/api.ts` wrappers updated.
- Off: bind `127.0.0.1` as today. On: bind `0.0.0.0:4721` and enforce **all** of:
  - peer address must be loopback or private (10/8, 172.16/12, 192.168/16, 169.254/16, fc00::/7, fe80::/10) — public peers get 403 even if the user port-forwards;
  - `Host` must be `localhost`, an IP literal in those ranges, or `*.local` (hostnames that are not local stay rejected → DNS-rebinding defence stays);
  - any `Origin` header → 403 (MCP clients are not browsers; blocks browser-based CSRF from LAN pages);
  - token ≥ 32 chars when LAN is on (generate/regenerate button), constant-time compare stays, failed-auth throttle (e.g. 10/min/IP → 429 for 60 s),
    max 16 concurrent connections, 5 s header-read timeout, existing 1 MiB body cap. (The server is hand-rolled HTTP/1.1 — check these limits exist; add them if not.)
- UI `settings/McpLanAccess.svelte`: switch, the reachable URLs (`http://192.168.x.x:4721/mcp`, copy button, detected private IPv4s; prefer `std` over a new crate unless several interfaces can't be listed — if you add `if-addrs`, justify it),
  Dutch warning: "Iedereen op je wifi die het token kent kan je gegevens lezen. Het verkeer is niet versleuteld (http)." Write access stays a separate switch and defaults off.
- Android/desktop notes in `docs/MCP.md`: server only runs while the app process runs (no foreground service!), Windows firewall prompt, `ufw allow 4721/tcp` for Linux.
- **Tests:** `is_private_peer`, `host_allowed`, throttle; integration tests on an ephemeral port: allowed `Host: 192.168.1.50:4721`, rejected `Host: evil.example`, rejected `Origin`, rejected public peer (unit-level), bearer still required.

**M-3 new write tools (Wave 2).** Fixes F3. Spec in `tools.json`, implemented in Rust `ai/tools.rs`, TS `web-ai-tools.ts`, MCP dispatch, `mcp/tools.rs`.
- `update_calendar_event(id, start?, einde?, omschrijving?, lokatie?, inhoud?, duurt_hele_dag?)` and `delete_calendar_event(id)`; `delete_calendar_events(ids[])` as a **preview-first** bulk tool (returns the list to be deleted; the user/harness confirms).
- Guards (all tested): only the user's own personal appointments (verify the discriminator with a fixture — Magister `Type`); **never** the hidden `Friday Sync` appointment (also never editable);
  lessons/school appointments are refused with a clear message; every delete returns a snapshot of what was removed; keep an in-memory undo (`undo_last_calendar_change`) that re-creates the snapshot.
- In-app AI: same confirmation flow as `create_calendar_event` (`PendingActionStore`, confirm card in `AIAssistant.svelte`). MCP: needs `allow_write`.
- Web: check `crates/web-api` proxy allow-list for `DELETE`/`PUT` on own `afspraken` only (W0-4(e)); extend narrowly if missing.

**M-4 completeness: other school years + search (Wave 2).** Fixes F4. Everything below must also appear in the web TS tools and respect hidden grades.
- `get_schoolyears` returns `{id, naam, start, einde, is_current}`.
- `get_grades(top≤100, skip, schoolyear_id?, vak?, since?)`; `get_calendar_events(…, schoolyear_id?)` — a school year expands to its date range and is **auto-chunked** in ≤62-day windows (max 3 parallel, polite delay, cached) with `next_offset`;
  `get_absences(…, schoolyear_id?)`; `get_assignments(…, schoolyear_id?)`. First verify with the real API what older years return (some schools hide old agenda data) — document the answer in `docs/MCP.md`, and make tools say "niet beschikbaar bij jouw school" instead of "geen resultaten".
- Search tools (all return `hits[{kind,id,date,title,snippet,score}]`, `next_offset`, and **`searched`** = which sources and date ranges were actually covered / skipped and why, so a model never claims "nothing found" after a partial search):
  - `search_everything(query, scopes?, start?, end?, schoolyear_id?, limit)` — calendar (omschrijving, vak, docent, lokaal, inhoud, opmerking), assignments, grades (vak, kolom, omschrijving), messages (onderwerp, afzender), notes, studiewijzers, bronnen, leermiddelen. Case/accents-insensitive, exact > prefix > substring, tolerate 1 typo for tokens ≥ 5 chars, Dutch stop words ignored. Sources outside the token's scopes are skipped and listed in `searched.skipped`.
  - `search_calendar(query?, vak?, docent?, lokaal?, only_tests?, only_homework?, start/end | schoolyear_id)`.
  - `search_grades(vak?, query?, schoolyear_id? | all_years, min?, max?, since?)`.
  - `search_messages(query, folder?, from?, to?)` — first check whether Magister has a server-side search param; otherwise filter the N most recent client-side and say so in `searched`.
  - Convenience tools that save round trips for weaker models: `get_day_overview(date)`, `get_week_overview(week_start)` (lessons + homework + tests + plan blocks + free slots), `find_upcoming_tests(weeks=6)` (reuse `test_detection`), `get_unfinished_homework()`, `list_subjects()`, `list_teachers()` (respect `redact_docent` and editable names).
- **Small-model budget (the in-app AI on Groq has an 8000 TPM limit):** do not add 12 tools to every request. Put them in a `search` pack and register trigger words in `shared/ai-spec/router.json` (+ `router-cases.json`); MCP exposes all packs.
  Each tool description ≤ 3 short Dutch sentences with one example; every result has `meta` and, when empty, a `hint` ("probeer een ruimer datumbereik / ander schooljaar").
- Stretch (only if time): `todos` tools through a webview bridge (todos are TS-owned; app must be running), because the `todos` scope exists but has no tools.

**M-5 hardening and docs (Wave 2/4).**
- Parity test: Rust test that loads `shared/ai-spec/tools.json` (`include_str!`) and asserts `mcp/tools.rs` has the same names, packs, scopes and write flags (the doc admits this table is hand-mirrored).
- Fix scope mapping: add an `info` scope (absences, studiewijzers, activities, bronnen, leermiddelen, profile) instead of mapping them to `agenda`.
- Refresh `docs/MCP.md` (HTTP is wired; tool count; LAN mode; time convention; search tools; scopes). Add `scripts/mcp-smoke.mjs`: JSON-RPC against a running server with a read-only token → `initialize`, `tools/list` (schemas valid JSON Schema), `get_server_info`, one call per read tool.
- **Acceptance for lane M:** wiremock-backed tests for every new tool; each grade-returning tool has a hidden-grade test; `cargo test --lib mcp` and `ai-parity.test.ts` green; manual check: start the app with `pnpm dev:tools`, enable LAN, call `get_server_info` from another device on the same wifi.

### X — XP and aandelen (Wave 2) — fixes F8–F12

- **X-1 failing tests first.** (a) open card → XP; `resetCollection()`; re-open → balance must not rise. (b) force `appendEntry` to reject → balance must not rise (today it does). (c) fill `seen` past the prune threshold → re-credit must be impossible.
  (d) `seedCardXpOnce` after reset with a different `missing` amount → balance unchanged. (e) two simulated devices sell the same legacy lot → only one payout. (f) "Alles" sell leaves no remainder (dust). (g) a seeded-PRNG property test: random sequence of {open card, reset, sync fail, sell, buy, merge} must never push the balance above the sum of unique legitimate ledger entries.
- **X-2 invariant: the ledger is the only source of truth.** The wallet balance is derived from the ledger; no code path may do `xp: x + gain` without a successful `appendEntry`.
  Delete the fallback branches in `creditCardXpOnce`/`seedCardXpOnce`; on ledger failure do nothing visible, log to `ai-diagnostics`-style ring buffer, retry on next app start. Grep for other `xp:` increments.
- **X-3 permanent card tombstones.** Eligibility = absence of ledger entry `card:<id>` (ledger entries are never pruned), **not** the prunable `seen` map. `resetCollection()` only hides cards; it keeps the credited set and shows the Dutch note "Je XP blijft behouden".
  When sync is enabled, do not credit card XP before the first successful sync of this session (queue instead, process after, idempotent by id) so a fresh device cannot re-credit.
  `seedCardXpOnce`: one deterministic id per season, content computed once, never re-seeded after a reset.
- **X-4 stocks as events, not a local blob.** Make trades append-only: `trade:<uuid>` records (buy/sell, ticker, qty, price, quote date, lot ids) stored per device (`stocks.trades.<deviceId>` segments, union-merge like the XP ledger segments) and derive lots by replaying trades in (quoteDate, id) order.
  XP effects (spend on buy, payout on sell) use ledger ids `stock:<tradeId>` so a trade can never pay twice. Migration: import the existing `friday_stocks_v1` lots once, with deterministic ids (hash of ticker+date+qty+cost) so two devices with the same legacy lots dedupe.
  New sync category `stocks` (default on; `mergeSyncCategories` already handles missing keys) — wiring in `sync-service.ts` is done by lane S, X delivers `stocksToSyncEntries`/`syncEntriesToStocks` + tests.
- **X-5 UI of the aandelen page.** Fix F10 (sell-all sells the exact share quantity, or removes lots below a dust threshold; also drop zero-qty lots in `sanitizePortfolio`; selling everything shows the empty state, no zero rows).
  Shorten the helper text (F11) to one line, e.g. "Kopen vanaf 50 XP · verkopen pas bij een latere slotkoers", with the rest behind an ⓘ popover.
  Modest UX pass: position cards with value/P&L chips, sell shortcuts (25/50/Alles), clearer "kan nog niet verkocht worden tot <datum>" state, tidy spacing. Keep M3 tokens and existing animations calm.
- **X-6 quest rollover clock.** `trusted-time.ts` says `quests.ts` still derives day keys from device-local time ("wave 2 switches…"). Check; if so, switch quest rollover to the trusted Amsterdam helpers.
- **Acceptance:** all X-1 tests green and kept as regression tests; no path increases XP without a ledger entry (grep + property test); selling everything leaves no row; helper text ≤ 1 line + popover.

### P — Plan UX (Wave 2, after T) — fixes "Friday's plan is poor for planning by hand"

Today: `AddAiScheduleItemModal` is a plain form (title, start, end, type, urgency, subject, minutes, description) inside a 3081-line `AiSchedule.svelte`.
Existing building blocks to reuse: `web-planner.ts` (`computeFreeSlots`, `generatePlan`, `extractUpcomingTests`, `planningWindow`), `plan-automation.ts` (levels `handmatig`/`voorstel`/`automatisch`, `proposeFromPlanner`).

- **P-1 split** `AiSchedule.svelte` into subcomponents (header/week bar, day timeline, suggestion tray, quick-add sheet, item sheet). No behaviour change; tests green before and after.
- **P-2 quick-add sheet** (bottom sheet on mobile, dialog on desktop): opens from a "+" on every day and by tapping a **free gap** on the timeline ("Vrij 15:30–17:00").
  Fields in this order: type chips (Leren · Huiswerk · Toets leren · Game/ontspanning · Pauze · Anders) → subject chips (subjects seen in the calendar) → duration chips (15/25/45/60/90 + stepper) →
  **start-time chips from `computeFreeSlots`** (respects lessons, blocked times, sleep, cutoff) with the first one preselected → big primary "Inplannen". Title auto-fills ("Leren: Wiskunde"), everything editable, one-tap path = 2 taps.
  Game blocks are normal blocks (no lecture); an optional soft daily-cap hint is allowed, never blocking.
- **P-3 suggestions.** A tray above the timeline, visible in **all** automation levels (suggestions are proposals; only `automatisch` may apply without a tap):
  tests in the next 3 weeks → "Toets Frans over 3 dagen — 2 blokken van 30 min inplannen" (use `extractUpcomingTests`, including tests only mentioned in homework text per `test-detection`);
  homework due soon with an estimated duration → "Huiswerk Wiskunde (≈30 min) vóór morgen"; long free gaps → "Vrij moment: game of pauze?". Accept = creates items + undo toast; dismiss = remembered for that day.
  Pure module `plan-suggestions.ts` with tests (no UI imports).
- **P-4 direct manipulation.** Drag block to move (snap 5 min), drag bottom edge to resize, tap → edit sheet, swipe or button to complete/delete with undo toast, "Kopieer naar andere dag", visual + blocking conflict detection with lessons/other blocks and an "Schuif naar eerstvolgende vrije moment" fix. Pointer events only, no library.
- **P-5 correctness.** All date math via `local-date.ts` (lane T already fixed the UTC slices — verify no regression); plan items created on a day always show on that day under every TZ in the matrix; `Bijwerken` keeps manual blocks untouched.
- **Acceptance:** `plan-quickadd.test.ts` (slot choice), `plan-suggestions.test.ts`, TZ matrix green; ui-verifier flow on 390×844: add a study block in ≤ 3 taps, accept a suggestion, drag a block, delete + undo — screenshots attached to the report.

### S — Sync overhaul (Wave 3, after X) — fixes "rough edges" (F8, wrong day, XP not going over cleanly)

Context: sync stores a document in a hidden Magister appointment (`Friday Sync`), entries `{key, category, rev, updatedAt, device, deleted, value}`; merge = higher `rev`, then `updatedAt`, then `device` (`sync-merge.ts`); XP ledger travels as per-device segments (union).
- **S-1 audit first** (explorer, report in `fixes/PLAN3_SYNC_AUDIT.md`): read `sync-service.ts` (1165 lines), `sync-codec.ts`, `sync-health.ts`, `offline-sync.ts`. List every failure mode: partial writes, retry/backoff, concurrent runs (`singleflight`), error surfacing, tombstones never pruned, document size vs the appointment's max length (measure with demo data; define a budget and a compaction rule), clock skew.
- **S-2 clock skew.** `updatedAt` comes from device clocks; use trusted time (`trusted-time.ts`) or a hybrid logical clock so a phone with a wrong clock cannot win every conflict.
- **S-3 wire stocks.** Add category `stocks` (from X-4) to collector/applier, the sync settings UI label and the category defaults. Test: two simulated devices, trade on both, merge → identical portfolio, no double payout.
- **S-4 plan items.** Round-trip `plan.<id>` items through the sync codec under the TZ matrix; guarantee item `start`/`end` strings are never re-interpreted (stored as local wall-clock strings, never `Date` objects).
- **S-5 XP over sync.** Ledger segments: verify idempotent re-import, no re-credit after a failed sync (X-2 invariant), clean behaviour when a device's first sync arrives late (X-3 queue).
- **S-6 failure UX.** A failed sync never changes balances/state, shows one calm retry state in `SyncHealthCard`, and retries with backoff; "Nu synchroniseren" shows progress and the last error in Dutch.
- **S-7 homework-related sync.** Check completion state, `set_homework_duration`, `related_assignment_id` survive sync and cleanup (also on web). Report anything wrong; fix only what is clearly broken.
- **Acceptance:** a merge/property test with 3 simulated devices (random ops, random failures, random clock skew ±10 min) converges to the same state on all devices and never mints XP; sync document size stays under the budget with demo data.

### N — Desktop notification service in Rust (Wave 3, independent) — fixes F15

Goal: notifications on Windows/Linux work when the app window is closed or hidden, with a tiny separate background process. The web build keeps the Web Notification API; Android stays Kotlin+Rust JNI.
**Single-writer rule (same lesson as Android §6):** exactly one component owns the seen-state. When the service is healthy, the in-app TS engine must stand down on desktop — never two notifiers.

- **N-1 map and refactor plan** (explorer, `fixes/PLAN3_NOTIFIER_MAP.md`): what in `jni.rs` (`do_sync`, `fetch_section`, `fetch_messages`, `fetch_recent_grades`, `polite_inter_section_delay`) and `commands/notifications.rs` is Android-gated vs reusable; where `secure_store.rs`/`TokenSetPersistence` live (they must be reachable from a binary without Tauri).
  Plan the mechanical move into `magister-core` or a new small crate using `pub use` re-exports so existing `crate::…` paths keep compiling. **Do not change behaviour in `client.rs`.** Also check the Cargo workspace layout (are profile overrides per package possible?).
- **N-2 crate `crates/friday-notifier`** (lib + bin, no `tauri` dependency): CLI `--once`, `--dry-run` (prints the notifications as JSON, used by tests), `--install`, `--uninstall`, `--status`, `--version`.
  Auth: refresh tokens with the **same** lock-file protocol and 30 s timeout as the app and `SyncWorker` (`token_refresh.lock`), never starts OAuth, on `is_rejected()` shows one "Inloggen vereist" notification and stops polling until the app logs in again (no loops); transient failures never wipe tokens.
- **N-3 shared diff spec.** Port `notify-diff.ts` to Rust; shared golden fixtures in `shared/notify-spec/*.json` (same idea as `ai-spec` parity) with a Rust test and a TS test over the same files. Categories: agenda changes, new grades, messages, assignments/deadlines.
  **Grade notifications must not leak values while grade-reveal hiding is on** (mirror what Android does; check `NotificationHelper` and the TS engine).
- **N-4 state and prefs.** `notify_state.json` in the app data dir (atomic write via tmp+rename, file lock, single instance lock). First run (and first run after switching from the TS engine) is a **silent baseline** — no flood of old items.
  The app writes `notify_prefs.json` (categories, night-sleep window, DND, master off, interval ≥ 15 min — reuse `sync_notification_preferences`); the service re-reads it every tick.
- **N-5 platform delivery.** `notify-rust` (check that the Linux backend is the pure-Rust `zbus` one so no `libdbus` dependency is needed). Click → launch/focus the app via the existing deep link (`m6loapp://…`), best-effort per OS. Windows toasts from an unpackaged exe need an AppUserModelID/Start-menu shortcut — handle in the installer step or document the limitation.
- **N-6 polling manners.** Default 15 min (floor 15), ±10 % jitter, polite delay between sections (existing helper), exponential backoff on errors up to 2 h, respect 429/503, skip the night window, write `notifier_heartbeat.json` every tick.
- **N-7 autostart.** `--install` registers the service itself (Linux: XDG autostart `.desktop` or a systemd **user** unit; Windows: HKCU `Run`; macOS: LaunchAgent), `--uninstall` removes it. No admin rights.
- **N-8 app integration.** Settings section `settings/DesktopNotifier.svelte`: status (actief / gestopt / niet geïnstalleerd), last check, last error, "Installeer/Verwijder achtergrondservice", "Testmelding". `notify-engine.ts` checks the heartbeat (< 3 min old → stand down; also stand down for the categories the service owns). `desktop_notify.rs` keeps tray/close-to-tray; the 60 s tick stays only as fallback when no service runs.
- **N-9 packaging.** Ship as a Tauri `bundle.externalBin` sidecar; extend `.github/workflows/release.yml` to build `friday-notifier-<target-triple>` for Windows and Linux; size target a few MB (measure; use `opt-level = "s"`, thin/fat LTO, `panic = "abort"`, `strip` only if profiles can be set for this package without touching the main app's speed-oriented profile — the user wants speed over size for the app itself).
- **N-10 security review** (security-reviewer): tokens only via keyring, no secrets/grade values in logs or state, file permissions 0600 on Unix, no network listener at all, state/prefs parsing is panic-free on corrupt files.
- **Acceptance:** `cargo test` for diff + state + lock + prefs; `--dry-run` golden tests; manual check on the Debian laptop: close the app window, change something in Magister (or use the fixtures), notification arrives within one interval, no duplicate from the TS engine, no flood on first start.

---

## 8. Wave 4 — integration, self-check, release

1. **Settings registration** (serial, one agent): wire all `settings/*.svelte` snippets (Dashboard, MCP LAN, update prefs, desktop notifier, sync stocks label, icon keys). While in there, split `Settings.svelte` into per-section components if it stays mechanical; ui-verifier checks every section on both viewports.
2. **Self-audit sweep** (explorer, then reviewer). Write `fixes/PLAN3_FOLLOWUPS.md`; implement only small, safe, clearly-correct items, list the rest. Start with what the planning pass already spotted:
   - stale docs: `AGENTS.md` test description ("6 frontend test files") and the repo map mentioning `fixes/`; `docs/MCP.md`;
   - the hand-rolled MCP HTTP parser (limits, timeouts, malformed requests) — fuzz a few malformed inputs;
   - other places where Rust uses `Local::now()` for user-facing dates;
   - missing hidden-grade tests on any tool/endpoint that returns grades (AI tools, MCP, export, widgets snapshot, notifications);
   - icons/labels/Dutch copy consistency, empty states, error messages that still show raw English/Rust errors;
   - accessibility basics on the new UI (focus order, labels, 44 px targets, reduced motion);
   - bundle size: run `scripts/apk-size-report.sh` and compare with `docs/BASELINE.md`; report growth from this plan;
   - dead code left behind by the dashboard/plan splits.
3. **Docs:** `docs/MCP.md`, `docs/ARCHITECTURE.md` (notifier, dashboard layout, stocks events), `AGENTS.md` (new commands, test runner, notifier single-writer rule), `README` mention of the update dialog/LAN MCP, `CHANGELOG.nl.md` in the existing format (run `changelog.test.ts`).
4. **Version bump to 2.27.0** in the three places (§1 rule 8).

## 9. Final gates (orchestrator runs these itself and pastes the results)

```bash
pnpm install && pnpm check && pnpm exec prettier --check .
pnpm test && pnpm test:tz            # all four timezones
cd src-tauri && cargo check --lib && cargo test --lib && cd ..
cd crates/friday-notifier && cargo test && cd ../..
cd crates/web-api && cargo test && cd ../..
node scripts/mcp-smoke.mjs           # against a running pnpm dev:tools app
pnpm build                           # + playwright: no console errors, manifest + service worker intact
```

Manual checks to list for the user (things only a human can do): LAN call from a second device, Windows toast click behaviour, Android update-dialog link, the Debian-laptop notifier test.

## 10. Final report format (what OpenCode sends back)

1. Per workstream: done / partly / not done, with the acceptance bullets ticked.
2. Decisions taken and new dependencies with justification.
3. Test counts before → after, TZ-matrix result, size delta.
4. Known limits and the follow-up list from the self-audit.
5. The questions it still has for the user, then ask whether to create commits (one per workstream, style `feat(scope): … (2.27.0)`).
