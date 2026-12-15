# PLAN v2.27 status (final)

Version: 2.27.0. Baseline (2026-12-15, v2.26.2 @ ff0a137): pnpm check 0 errors/5 warnings; prettier 132 pre-existing unformatted files; pnpm test green; cargo test --lib 264 passed. Final: check 0 errors/0 warnings; prettier 131 pre-existing unformatted files (not bulk-reformatted); 109 frontend test files green in all 4 TZs; src-tauri 299 + doc/auth tests, friday-auth 40, friday-notifier 38 (35+3), web-api 88; `pnpm build` green; Playwright demo loads, manifest+SW reachable, only pre-existing CSP meta console notice.
GitHub at start: 0 open vulnerability alerts; open PRs = #71 macOS objc_msgSend fix + 7 dependabot bumps (untouched).

| Task | Owner | State | Tests added | Gates passed | Notes / decisions |
|------|-------|-------|-------------|--------------|-------------------|
| W0-1 baseline | orchestrator | done | — | check, prettier, test, cargo check/test | recorded above |
| W0-4 map | explorer | done | — | — | fixes/PLAN3_MAP.md |
| T-1/T-2/T-3 | T | done | local-date, no-utc-date-slice | test, test:tz 109x4, check | scripts/run-tests.mjs; 0 duplicate offline; wrapped DST fix |
| I | I | done | icons.test.ts | check, playwright gallery | 16 unique Lucide icons; no fallback; Settings wired |
| U | U | done | updates.test.ts (12 new) | check, playwright 2 viewports | UpdateDialog + UpdatePrefs; SW SKIP_WAITING listener added |
| D1 | D1 | done | dashboard-layout.test.ts (32) | test, check | 11 widgets registry |
| D2 | D2 | done | dashboard-data.test.ts (8) | test, check, build, settings wired | 11 extracted components; conditional fetch; editor |
| M-1/M-2 | M | done | Rust time/DST/LAN + TS ai-time | cargo test mcp UTC+NY, check | Amsterdam output+meta, unified slim calendar, get_server_info, LAN guards, McpLanAccess; api/stores/+layout wired |
| M-3 | M | done | Rust+TS calendar write/delete/undo/guard tests | cargo test, test runner, check | update/delete/bulk preview-first/undo; personal Type=1 only; Friday Sync blocked; in-app confirm cards |
| M-4/M-5 | M | done | wiremock for all new tools; hidden-grade for grade tools; parity; router | cargo 299, 109 files, check | 54 tools total; schoolyears/filters/chunking; 10 search-pack tools; info scope; parity test; docs/MCP.md; scripts/mcp-smoke.mjs; old-year behavior fixture-tested not live-verified |
| X | X | done | 7 new/extended X test files incl property | test:tz, check | ledger-as-truth, tombstones, pending queue, synced stock trades, dust/UI fixes, Amsterdam quest rollover |
| P | P | done | plan-quickadd, plan-suggestions | test:tz 109x4, check, playwright flow | AiSchedule split; quick-add 2 taps; tray; pointer drag/resize/conflict; undo; TZ-safe |
| S-1 audit | explorer | done | — | — | fixes/PLAN3_SYNC_AUDIT.md |
| S-2..S-7 | S | done | sync-protocol/stocks/settings/failure/plan/homework/budget/xp | 109 files x4 TZ | trusted-time HLC, allow-list settings, stocks category, tombstones+GC, budget+compaction, cross-tab lease, Dutch errors/backoff, SyncHealthCard |
| N-1 map | explorer | done | — | — | fixes/PLAN3_NOTIFIER_MAP.md |
| N-auth | N | done | friday-auth 40 tests | friday-auth test, src-tauri 299 | crates/friday-auth; re-exports preserve client.rs paths/invariants |
| N-notifier | N | done | notifier 38 + shared fixtures + TS hidden/prefs tests | notifier test/build release 4.2MB, src-tauri, check | crates/friday-notifier, shared/notify-spec, hidden-grade fail-closed, state/prefs/autostart/zbus, DesktopNotifier wired, externalBin+release.yml, docs/NOTIFIER.md |
| Wave 4 integration | orchestrator + agent | done | — | check, build, test:tz, cargo tests | Settings snippets wired; docs AGENTS/ARCHITECTURE/README/MCP/NOTIFIER; CHANGELOG 2.27.0; version bump; fixes/PLAN3_FOLLOWUPS.md |

New dependencies:
- `notify-rust 4` (notifier crate only, `default-features=false, features=["z"]`): pure-Rust zbus backend for desktop toasts, no libdbus; notifier release binary measured 4.2 MB.
- No new frontend/app dependencies; private IPv4 LAN detection uses std UDP route probe (no if-addrs).

Notes:
- Settings.svelte wired via snippets, not split into section components; pre-existing prettier drift untouched.
- Self-audit follow-ups in fixes/PLAN3_FOLLOWUPS.md.
- No commits or pushes made.
