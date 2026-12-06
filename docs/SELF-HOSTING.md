# Self-hosting and local development

Friday has two self-hosted shapes and a local development setup. All of them use the same code in this repository.

## Option A — full stack on a VPS (recommended)

Frontend and API on one machine, one domain, automatic HTTPS through Caddy. The API is stateless: no database and no volumes are needed for core mode.

```bash
cp .env.example .env   # set DOMAIN=friday.example.com
docker compose up -d --build
```

Requirements:

- a VPS with ports 80 and 443 open to the internet;
- a DNS A-record for your domain pointing at the VPS;
- Docker with the Compose plugin.

What runs:

- `web` — Caddy serves the static SvelteKit build and proxies `/api/*` to `web-api` on the same origin;
- `web-api` — the stateless Axum service; it is not published to the host, only reachable through Caddy.

Later updates:

```bash
git pull
docker compose up -d --build
```

### Environment variables

| Variable          | Required | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOMAIN`          | yes      | Bare domain (no scheme). Caddy provisions and renews HTTPS for it.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ALLOWED_ORIGINS` | no       | Comma-separated origins allowed to call the API cross-origin. If the variable is absent (or empty), the server **fails closed**: no cross-origin callers are allowed. Same-origin Caddy needs nothing; split hosting (GitHub Pages + Render) must set your frontend origin. Authentication uses per-request `Bearer` headers and never cookies. |
| `RUST_LOG`        | no       | Log verbosity for `web-api` (default `info`).                                                                                                                                                                                                                                                                                                                                                                                                                          |

The repository's `render.yaml` sets `ALLOWED_ORIGINS` for the hosted Pages + Render setup. A missing value is fail-closed: same-origin deployments work, split deployments get no cross-origin access until you set it. If you expose the API to the internet, keep it behind HTTPS and review [SECURITY.md](../SECURITY.md).

## Option B — free tier (GitHub Pages + Render)

Split hosting: static frontend on Pages, API on Render.

1. **API:** in Render, choose _Blueprints → New_ and point it at your fork. `render.yaml` defines a free Frankfurt Docker service (`dockerfilePath: ./crates/web-api/Dockerfile`, health check `/health`). Note the public URL, for example `https://friday-api-xyz.onrender.com`.
2. **Frontend:** fork the repository and enable Pages (Settings → Pages → _Deploy from a branch_, `gh-pages`). `deploy-web.yml` builds on every `main` push, and `release.yml` keeps the F-Droid repository on the same branch.
3. Set the API URL in the repository's _Settings → Variables → Actions_ as `VITE_API_URL=https://<your-service>.onrender.com/api`. Without it, the workflow falls back to the hosted default.
4. Your app is live at your Pages URL (project URL `https://<you>.github.io/<repo>/` or a custom domain).

Render does not allow changing the region of an existing service. Frankfurt is closest to Magister (NL); create a new service if you need another region.

### Free-tier sleep

Render sleeps free services after roughly 15 minutes without traffic. The first request after that receives a `503` from Render's edge (not from Friday; `/ping` itself never returns a 503) while the instance wakes up, usually within 30–60 seconds.

- Keep a pinger (cron-job.org or an uptime monitor) on `GET /ping` with an interval of **10 minutes or less** and the maximum request timeout.
- The web app already probes `/ping` at startup and shows a "De server wordt opgestart, even geduld…" state with automatic retries (about 60–90 seconds). A manual refresh is not needed.
- If you see a row of `503`s in your monitor, check Render's **Events/Logs** to see whether the service slept, was suspended, was mid-deploy, or restarted after an OOM or failed health check.

## Local development

Prerequisites: **Node 22+**, **pnpm 9+** and a stable Rust toolchain. Android builds additionally need the **Android SDK + JDK 17**.

```bash
pnpm install          # frontend dependencies (pnpm only, never npm or yarn)

# Desktop app (Tauri: webview + Rust backend)
pnpm tauri dev

# Web app, two terminals:
cd crates/web-api && PORT=3000 cargo run   # API on :3000
pnpm dev                                    # frontend on :1420
```

`pnpm dev` listens on all interfaces so you can open `http://<your-lan-ip>:1420` on a phone. The Vite dev server proxies `/api` to `WEB_API_TARGET` (default `http://localhost:3000`), so the phone uses the proxy on your machine too.

Useful commands:

```bash
pnpm build                      # static frontend build → build/
pnpm check                      # svelte-kit sync + svelte-check
pnpm test                       # frontend tests (node built-in runner)
pnpm tauri build                # desktop production binary
pnpm tauri android build --apk --target aarch64 --split-per-abi  # Android APK, arm64 only
cd src-tauri && cargo check --lib   # fast Rust check
cd src-tauri && cargo test --lib    # Rust tests
cd crates/web-api && cargo test     # API tests
```

A plain `pnpm tauri android build --apk` without `--target aarch64 --split-per-abi` packages four ABIs and produces a much larger APK. Use the command above for local release testing and CI.

## Verifying a deployment

```bash
curl -s https://your-domain/health
curl -s https://your-domain/ping
```

- `/health` returns JSON with the service status.
- `/ping` returns the two-byte body `OK`; it is intentionally small for uptime monitors.

If you use split hosting, you **must** set `ALLOWED_ORIGINS` to your frontend origin; the API is fail-closed by default. The API must be reachable over HTTPS, and the frontend must have been built with the matching `VITE_API_URL`.

## Security and privacy notes

The API sees more than a static website: on the web build it handles the Magister password once during login, then the per-request Bearer tokens, Magister request paths, and AI API keys plus prompts. It keeps no database and no sessions, but application and hosting logs can still contain IP addresses and request paths. See [PRIVACY.md](PRIVACY.md) for the full per-platform description and [../SECURITY.md](../SECURITY.md) for reporting vulnerabilities.

When you self-host, you are the operator. Keep the server updated, use HTTPS, limit who can read the logs, and tell your users what your instance sees. Do not add analytics or third-party scripts without updating the privacy documentation.
