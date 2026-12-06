# Security policy

Friday handles Magister credentials and school data, so security reports are welcome. This is a one-maintainer student project; I read every report but cannot promise a fixed response time or a bug bounty.

## Supported versions

| Version                           | Supported                                         |
| --------------------------------- | ------------------------------------------------- |
| Latest release (currently 2.24.x) | Yes                                               |
| `main` branch                     | Yes, for issues that also affect the next release |
| Older releases                    | No; please reproduce on the latest release first  |

Only the official builds from [JPDeerenberg/friday](https://github.com/JPDeerenberg/friday) and the hosted service at `fridayapp.nl` are covered. A self-hosted instance is operated by whoever runs it; report problems there to that operator, unless the bug is in the shared code.

## Reporting a vulnerability

**Preferred: GitHub private vulnerability reporting.** Open [GitHub private vulnerability reporting](https://github.com/JPDeerenberg/friday/security/advisories/new), or go to the repository's **Security** tab and choose **Report a vulnerability**. This keeps the details private and gives us a place to coordinate a fix.

If GitHub private reporting is unavailable, email `security@fridayapp.nl`. This address is the intended security contact; if it bounces or is no longer correct, use GitHub private reporting instead and the maintainer should update this file with the final address.

Please include:

- affected version and platform (Android, Windows, Linux, web/PWA, or the web API);
- a short description of the impact;
- reproduction steps or a proof of concept;
- whether the issue affects the hosted service, a self-hosted instance, or only the app;
- any relevant logs with tokens, passwords, names and school identifiers removed.

Do not open a public issue for a vulnerability. Do not include real passwords, Magister tokens, API keys, grades, messages or other students' data.

## Scope

In scope:

- the code in this repository (`src/`, `src-tauri/`, `crates/`, workflows and configuration);
- the hosted web app and API at `fridayapp.nl` and its API origin;
- official Android APKs and Windows/Linux release builds;
- authentication, token storage, the Magister proxy, AI proxying and local data handling.

Out of scope:

- Magister or Iddink systems and accounts — report those to Magister;
- vulnerabilities in third-party AI providers, GitHub, Render, Caddy or other dependencies that are already fixed upstream (tell us if Friday is affected, but the upstream project owns the fix);
- denial of service, spam or brute-force testing against the hosted service;
- social engineering, phishing or physical access;
- issues that require a compromised device, rooted device, malicious browser extension or admin access to the user's machine;
- self-hosted instances, unless the same code is exploitable on the official hosted service.

## What the hosted server can see

The hosted web API is stateless: it has no database and no session store. During normal web use it can see the Magister password in memory for the single login call, the per-request Bearer tokens, Magister request paths (which can include person IDs) and response data, and the AI API key plus prompts when AI is used. Application logs may contain client IP addresses and request paths; the hosting provider may keep its own access logs. The native apps do not use this server and talk to Magister directly.

See [docs/PRIVACY.md](docs/PRIVACY.md) for the full per-platform breakdown.

## Testing rules

- Test only with your own Magister account and your own API keys.
- Do not access, modify or retain another person's data.
- Do not run destructive tests, denial-of-service tests or automated high-volume scans against the hosted service.
- Stop as soon as you have enough evidence to demonstrate the issue.
- Give the maintainer a reasonable chance to fix the issue before publishing details.

## After a report

I will try to confirm the issue, reproduce it on the latest version, and prepare a fix. If the issue affects users, I may publish a short advisory or release note after a fix is available. Credit is given on request; let me know how you want to be named. There is no monetary reward.
