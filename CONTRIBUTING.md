# Contributing

Friday is a one-maintainer student project. Small, focused issues and pull requests are the easiest to review. Dutch UI text is the norm; code comments follow the surrounding file (Dutch or English), and documentation is in English.

## Setup

Requirements: **Node 22+**, **pnpm 9+** and a stable **Rust** toolchain. Android work also needs the Android SDK and JDK 17.

```bash
pnpm install
pnpm dev          # frontend at http://localhost:1420
pnpm tauri dev    # full desktop app
```

For the web build, run the API in a second terminal:

```bash
cd crates/web-api && PORT=3000 cargo run
```

Use pnpm only. The repository's `pnpm-guard` plugin blocks npm and yarn on purpose.

## Checks

Run the checks for what you touched:

```bash
pnpm check                          # svelte-kit sync + svelte-check
pnpm test                           # frontend tests (node built-in runner)
pnpm exec prettier --check <files>  # formatting for touched files
cd src-tauri && cargo check --lib
cd src-tauri && cargo test --lib
cd src-tauri && cargo fmt --check
cd crates/web-api && cargo test
```

Some older files predate Prettier or rustfmt, so a repository-wide check can fail on files you did not change. Format your own changes and leave unrelated files alone. Do not bulk-reformat the codebase.

For Android, build the arm64 release the same way CI does:

```bash
pnpm tauri android build --apk --target aarch64 --split-per-abi
```

A plain `--apk` build packages four ABIs and produces a much larger APK.

## Rules that matter

- **Do not weaken the auth invariants in `src-tauri/src/client.rs`.** Read [AGENTS.md](AGENTS.md) §5 and [fixes/FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md](fixes/FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md) before touching token refresh or logout.
- **Android sync and DND have one execution path.** Do not add another scheduler or enqueue a sync worker on app resume; see [AGENTS.md](AGENTS.md) §6.
- **Keep Rust and TypeScript mirrors in sync.** Examples: `src-tauri/src/ai/grade_calc.rs` ↔ `src/lib/grades/predictor.ts`, `ai/budget.rs` ↔ `ai-budget.ts`, `ai/time.rs` ↔ `ai-time.ts`, and the shared AI spec in `shared/ai-spec/`.
- **Keep the web API stateless.** No database, no sessions; tokens stay in the browser and travel per request.
- **Never commit secrets.** Do not commit tokens, API keys, `.env` files, keystores, signing passwords or personal data. Use fake data for tests and screenshots.
- **No new analytics or advertising SDKs** without a privacy review and an update to [docs/PRIVACY.md](docs/PRIVACY.md).

## Style and commits

- Svelte 5 runes; no legacy `$:` reactivity.
- Tailwind utility-first with the Material 3 tokens in `src/app.css`.
- Dutch user-facing text; code comments follow the surrounding file (Dutch or English). Documentation is in English.
- Use `Promise.allSettled()` for parallel page fetches.
- Keep Rust commands as `#[tauri::command] … -> Result<T, String>`.
- Commit style: `fix(scope): … (x.y.z)` or `feat(scope): … (x.y.z)`, for example `fix(auth): dedupe concurrent refresh storm (2.24.1)`.

When a release is prepared, bump the version in `package.json`, `src-tauri/Cargo.toml` and the `friday` entry in `src-tauri/Cargo.lock`. Leave the stale `version` field in `src-tauri/tauri.conf.json` alone; the release workflow syncs it.

## Documentation

If a change is user-visible:

- add a student-readable line to [CHANGELOG.nl.md](CHANGELOG.nl.md);
- update [README.md](README.md) if it is a selling point (keep the Dutch and English parts in sync; Dutch is the source);
- update [docs/PRIVACY.md](docs/PRIVACY.md) if data storage or network behavior changes;
- add or update screenshots only when they come from real demo mode, never mock-ups.

Developer details, architecture and Android-specific rules live in [AGENTS.md](AGENTS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Pull requests

Describe what changed, why, and which checks you ran. Include device/browser details for UI or platform-specific changes. If you cannot verify something (for example, no Android phone available), say so explicitly rather than claiming it works. Small PRs with a clear scope land fastest.
