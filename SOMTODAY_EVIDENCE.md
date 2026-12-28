# Somtoday integration — evidence log

Plan: `fixes/SOMTODAY_INTEGRATION_PLAN_v5.md` (checked against Friday 2.27.0).
Reference checkouts fetched with `scripts/fetch-somtoday-refs.sh` (pinned commits).
Line numbers refer to the pinned files under `somtoday-refs/`.

## Stage 0 — reference inventory and licence notes

- `somtoday-refs/somtoday-mcp` — MIT (licence file present) — native login, refresh, client, errors.
- `somtoday-refs/ha-somtoday` — MIT — paste login, refresh rotation, status handling.
- `somtoday-refs/server` / `home-assistant-somtoday` — MIT — second check.
- `somtoday-refs/somtomorrow` — Unlicense — homework, grades.
- `somtoday-refs/somtodayapi_python` — MIT — password form post notes (do not copy username-then-password branch).
- `somtoday-refs/somtoday-login` — no licence — learn only, do not copy code/comments.
- `somtoday-refs/cyfer-plugins`, `leerling-source` — no licence — field names only, do not copy code.
- `somtoday-refs/organisaties.json` — GPL-3 — do not copy data into repo; runtime fetch only.
- `somtoday-refs/somtoday-api-docs`, `somtoday.js` — legacy/history only; do not follow.

## Stage 1 — core and mock

### OAuth constants and authorize request

- Native client id `somtoday-leerling-native`: `somtoday-refs/somtoday-mcp/src/constants.ts:3`.
- Redirect URI `somtoday://nl.topicus.somtoday.leerling/oauth/callback`: `somtoday-mcp/src/constants.ts:5-6`.
- Authorize endpoint `https://inloggen.somtoday.nl/oauth2/authorize`: `somtoday-mcp/src/constants.ts:8`.
- Token endpoint `https://inloggen.somtoday.nl/oauth2/token`: `somtoday-mcp/src/constants.ts:9`.
- Default API base `https://api.somtoday.nl`, prefix `/rest/v1`: `somtoday-mcp/src/constants.ts:11-12`.
- Platinum Accept header value: `somtoday-mcp/src/constants.ts:14`.
- Scope `openid`: `somtoday-mcp/src/constants.ts:20`.
- Claims JSON shape (`id_token.given_name/leerlingen/orgname/affiliation.values = ["student","parent/guardian"]`): `somtoday-mcp/src/constants.ts:22-29`.
- `session=no_session`: `somtoday-mcp/src/constants.ts:30`.
- Authorize query params `response_type=code`, `client_id`, `redirect_uri`, `scope`, `code_challenge`, `code_challenge_method=S256`, `state`, optional `tenant_uuid`, `session`, `claims`: `somtoday-mcp/src/auth/authorize.ts:17-31`.
- PKCE verifier generation/constraints, SHA-256 base64url challenge, state generation: `somtoday-mcp/src/pkce.ts:4-42`.

### Token exchange and refresh

- Code exchange form fields `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier`, `client_id`, `scope`, `claims`: `somtoday-mcp/src/auth/tokens.ts:56-65`.
- On exchange failure retry once with `session=no_session` (and optional `tenant_uuid`): `somtoday-mcp/src/auth/tokens.ts:66-89`.
- Refresh form `grant_type=refresh_token`, `refresh_token`, `client_id`, `scope`, `claims`; comment that refresh tokens are single-use and no client-id fallback retry: `somtoday-mcp/src/auth/tokens.ts:91-125`.
- Token response parsing: `access_token`, `refresh_token` (keep previous if omitted), `expires_in` required; `id_token` JWT shape check; `somtoday_api_url`, `somtoday_tenant`, `orgname` claim: `somtoday-mcp/src/auth/tokens.ts:31-43`, `147-170`.
- `leerlingen` id_token claim for student id is a JSON string (parsed client-side) with a `.ll[]` array whose entries have a numeric `id`: `somtoday-login/docs/somtoday-api/auth.md:34-46`; also referenced as `leerlingen.ll[].id` in `somtoday-mcp/ouder-portal.openapi.yaml:482`. Parser accepts both a JSON string and an object/array shape. `affiliation` claim extraction is tolerant of string and array shapes (`somtoday-login/docs/somtoday-api/auth.md:29-30`).
- `somtoday_api_url` accepted only for `https` hosts `somtoday.nl` / `*.somtoday.nl`, else default: `somtoday-mcp/src/auth/tokens.ts:195-216`.
- Rotated refresh token persisted before using the new access token; unpersisted fallback kept in memory; not-found vs rejection handling: `somtoday-mcp/src/auth/session.ts:123-145`, `157-205`, `210-265`. Plan additionally requires the 30 s refresh lock and staleness guard from Friday AGENTS §5.
- Candidate client id embedded in refresh JWT and bare-403 retry in `ha-somtoday`: `somtoday-refs/ha-somtoday/custom_components/somtoday/auth.py:251-318`.

### API client behaviour

- Data requests are GET only, with `Authorization: Bearer`, Accept header, optional `Range: items=start-end`: `somtoday-mcp/src/api/client.ts:164-185`.
- Paging: `Range` pages of at most 100, follow `Content-Range: items a-b/total`, stop on missing range/empty/no advance; accept top-level array or `{items}`: `somtoday-mcp/src/api/client.ts:105-145`, `234-249`, `269-276`.
- `403` or `404` with a body is "not available"; `401` or bare-empty-body `403` triggers refresh once and retry; 204/empty body returns empty items: `somtoday-mcp/src/api/client.ts:66-103`, `188-208`, `211-226`.
- Plan adds: one request at a time per session, honour `Retry-After`, stop after 3 consecutive 401/429.

### Mock and fixtures

- Synthetic fixtures only (plan §3.7). Mock feature must live in `somtoday-core` behind cargo feature `mock` (never default/release) and cover authorize page, one-step/two-step login forms, SSO redirect, wrong password, `somtoday://` callback, token rotation, API synthetic data, 401/403/429/500/206 (`somtoday-login` form fields: see Stage 3 below; `somtoday-mcp` API pagination/statuses above).

### Conflict records

- `somtoday-login/lib/somtoday.ts:13-14` uses `client_id=somtoday-leerling-web` and `https://leerling.somtoday.nl/oauth/callback`, while plan §4 and `somtoday-mcp/src/constants.ts:3-6` use the native client and `somtoday://` redirect. **Follow plan/mcp**: native client + PKCE + `somtoday://`.
- `somtoday-login/lib/somtoday.ts:146-157` sends `prompt=login`; plan authorize params omit `prompt`. **Follow plan**: no `prompt`.
- `ha-somtoday` omits `tenant_uuid` (auth.py:153-176); plan web password login requires `tenant_uuid=<school>` and desktop has no school picker. **Follow plan**.
- `ha-somtoday` retries a refresh token POST once on HTTP 403 (auth.py:251-293), and derives `client_id` from the refresh token; plan says never resend a spent refresh token and use the same `client_id`, with `somtoday-mcp` also warning against retrying with another client id. **Follow plan/mcp**: single refresh attempt with the issuing (native) client id; 4xx rejection vs 5xx/network transient (no automatic token POST retry).
- `somtoday-login` refresh omits `claims`/`scope` details (lib/somtoday.ts:279-295); plan requires same `client_id`, `scope`, `claims`. **Follow plan/mcp**.
- `somtoday-login` treats non-inloggen/leerling hosts as external SSO (lib/somtoday.ts:82-88); plan says a **non-Somtoday host** is SSO. **Follow plan**: host must equal `somtoday.nl` or end with `.somtoday.nl`.

## Stage 2 — desktop login

- Login window approach mirrors existing Magister window: `src-tauri/src/commands/auth.rs:29-104` (WebviewWindowBuilder, external URL, `on_navigation` callback interception, emit success/error, destroy window); capabilities list login windows in `src-tauri/capabilities/default.json:4-10`.
- Somtoday callback prefix to intercept: `somtoday://nl.topicus.somtoday.leerling/oauth/callback` (`somtoday-mcp/src/constants.ts:5-6`; callback detection also `somtoday-mcp/src/auth/redirect.ts:9-39`).
- Window must be `incognito(true)`, no script injection, no devtools, no registered `somtoday://` scheme; hidden/school picker by Somtoday itself.
- Paste fallback instructions follow `ha-somtoday/README.md:119-165` (open link, sign in, paste `location:`/address starting with `somtoday://`, whole header line allowed). Extracting code from paste should be forgiving of surrounding text (`ha-somtoday/custom_components/somtoday/auth.py:193-248`).
- Somtoday secrets stored via `friday_auth::secure_store::{set_secret,get_secret,delete_secret}` under new `somtoday_*` names (plan §5); existing secure store API at `crates/friday-auth/src/secure_store.rs:209-241`; re-export in `src-tauri/src/secure_store.rs:1-9`.
- Refresh invariants from AGENTS §5 / `crates/friday-auth/src/client.rs`: staleness guard (`force_refresh`), 30 s refresh lock (`acquire_refresh_lock` at client.rs:859-907), rejected refresh never wipes tokens, store failure is not logged-out (`session.rs` restore semantics).
- Existing frontend auth listener `auth-success` in `src/routes/+layout.svelte:~791` (see also `src/routes/login/Login.svelte:100-130` manual URL paste flow). Provider engine will be gated in Stage 6; `VITE_SOMTODAY=1` and cargo feature `somtoday` off by default.
- Student id claims are optional/partial in practice: when the `leerlingen` id_token claim has no usable id, `GET /rest/v1/account/me?additional=restricties` returns `additionalObjects.restricties.items[]` with numeric `leerlingId` per linked child: `somtoday-refs/somtoday-mcp/src/api/account.ts:14-35`, field model `somtoday-refs/somtoday-mcp/src/api/types.ts:3-18`; `GET /account/me` is also the session end-to-end check in `somtoday-refs/somtoday-mcp/src/tools/auth-status.ts:34-41`.
- Native desktop authorize URL deliberately omits `tenant_uuid` so Somtoday shows its own school picker: `somtoday-refs/ha-somtoday/custom_components/somtoday/auth.py:153-173` (matches plan §7 Stage 2; conflicts with web plan `tenant_uuid=<school>` only where desktop has no school field).
- Paste fallback DevTools instructions (open login link in a fresh browser tab/private window, sign in, DevTools Network + Preserve log, search `somtoday://`, copy whole `location:` line, whole line accepted): `somtoday-refs/ha-somtoday/README.md:119-152`; forgiving extraction of `code`/`state`/`error` and bare code: `somtoday-refs/ha-somtoday/custom_components/somtoday/auth.py:176-231`.
- Tauri desktop webview window methods available for the login window: webview window `.incognito(true)`, `.devtools(false)`, `.center()` and `.on_navigation(...)` (`tauri` 2.x API reflected by existing `src-tauri/src/commands/auth.rs:41-91` usage).

## Stage 3 — web password login

### Form-parsing login loop

- Form field names `usernameFieldPanel:usernameFieldPanel_body:usernameField` and `passwordFieldPanel:passwordFieldPanel_body:passwordField`: `somtoday-login/lib/somtoday.ts:17-18`.
- Login page parsing: strip `<script>`, locate `<form id="signInForm">` or first form, read `action` from HTML (absolute vs page URL), detect username/password fields, extract SSO links containing `ssoLink` with provider label span, extract error `feedbackPanelERROR`: `somtoday-login/lib/somtoday.ts:127-144`.
- Open authorize with manual redirects (max 8 hops), no hard-coded form URLs: `somtoday-login/lib/somtoday.ts:146-168`.
- POST form fields `loginLink=x`, username if present, password if present, with `Origin: https://inloggen.somtoday.nl` and `Referer`; cookies held in a jar: `somtoday-login/lib/somtoday.ts:102-112`, `235-248`; cookie jar abstraction in Friday `crates/magister-core/src/cookies.rs:11-65`.
- Chase redirects (max 8 hops), stop on callback code or external login host: `somtoday-login/lib/somtoday.ts:171-188`; callback code parsing `72-80`; external host check `82-88` (plan narrows this to non-Somtoday hosts).
- Loop at most 4 steps, send password at most once, wrong password after password sent and no code, SSO provider handling: `somtoday-login/lib/somtoday.ts:227-266`.
- Plan overrides: native client id/PKCE/`somtoday://` redirect, `state` verification when returned, `tenant_uuid=<school>`; username-first step must include the entered username (do not copy `somtodayapi_python` bug referenced in plan §0).

### School list

- Runtime fetch URL `https://raw.githubusercontent.com/NONtoday/organisaties.json/main/organisaties.json`; shape `[0].instellingen[]` with `uuid`, `naam`, `plaats`: verified in `somtoday-refs/organisaties.json/organisaties.json:1` (array first element `instellingen`), plan §4 requires 24 h cache.

### Friday web constraints and existing patterns

- Existing web login server route and body limit: `crates/web-api/src/main.rs:228-294`; refresh route `296-337`; logout `339-344`; auth router/body limit/headers `604-621`; limiter keys `ratelimit.rs:136-184`; API rate limit middleware `main.rs:161-181`.
- Web session storage in IndexedDB, refresh/retry, expiry handling: `src/lib/web-session.ts:1-29`, `172-215`; `WebBackend.login` cold-start retry pattern: `src/lib/backend.ts:386-440`; `refresh` `697-729`; `parseJsonResponse` `94-109`; `probeWebServerHealth` / circuit breaker `web-circuit.ts`.
- Web login screen has Magister/Somtoday choice needed: `src/routes/login/Login.svelte:31-115` (web form), `142-225` (desktop/manual URL area); `isTauri` detection `38`.
- Docker build copies crates individually; add `COPY crates/somtoday-core` in same commit as dependency: `crates/web-api/Dockerfile:8-10` (currently only `magister-core` and `web-api`).
- Existing `/api/magister` proxy stays Magister-only (plan §5); `main.rs:638-653`.
- Credential-free live test (`#[ignore]`, GET only) required by plan §7 Stage 3; must print only field/link names presence.

### Conflict records

- Plan's native-client form login vs `somtoday-login` web client (`lib/somtoday.ts:13-14`): **follow plan** (native authorize URL with PKCE, form parsing loop from reference).
- `somtoday-login` caches `detectSignIn` for 10 min (`197-207`); plan requires server school list cached 24 h and per-login detection; **follow plan**.
- `somtoday-login` treats missing password field + providers as automatic SSO (`229-232`); plan says an SSO button on first page does not by itself mean SSO — if username field exists, submit username first; only redirect to non-Somtoday host means SSO message (`plan §4.6`). **Follow plan**.
- Plan §5 parenthetical "a rejected refresh never wipes tokens" vs AGENTS.md §5 / Magister `restore_session` semantics: **follow AGENTS/Magister** — `restore_session` (and web `restoreWebSession`) clears the stored session only on an explicit refresh rejection (401 / `is_rejected()`); transient/network/5xx/store failures keep tokens and report `unavailable`; a mid-session data-request 401 triggers one refresh and does not itself wipe tokens unless that refresh is rejected. Stage 2 desktop code and Stage 3 web refresh follow this reading. Confirmed with caller instructions; no disagreement.
- Stage 2/3 desktop and web share `somtoday-core`'s single-POST guarantees: `password_login` marks `password_sent = true` before the form POST (`crates/somtoday-core/src/password.rs:719-725`, mirroring `somtoday-login/lib/somtoday.ts:235-248`) and `refresh_access_token` performs exactly one token POST (`crates/somtoday-core/src/auth.rs:1005-1044`, mirroring `somtoday-mcp/src/auth/tokens.ts:91-125`). **Follow plan**: never wrap the web login/refresh POST in a retrying fetch.
- Web password login uses the native authorize URL with `tenant_uuid=<school>` and PKCE/state/no_session/claims (`somtoday-mcp/src/auth/authorize.ts:17-31`, `somtoday-mcp/src/constants.ts:3-30`); form action is read from the HTML (`somtoday-login/lib/somtoday.ts:127-144`) and headers/cookies follow `somtoday-login/lib/somtoday.ts:90-126`; manual redirect cap 8 (`146-188`); password at most once (`227-266`); username fields `usernameFieldPanel:usernameFieldPanel_body:usernameField` / `passwordFieldPanel:passwordFieldPanel_body:passwordField` (`17-18`). Recorded before coding Stage 3 `password.rs`/web-api routes.
- Student id fallback (when the `leerlingen` id_token claim is absent) is `GET /rest/v1/account/me?additional=restricties` → `additionalObjects.restricties.items[].leerlingId` (`somtoday-mcp/src/api/account.ts:14-35`, `somtoday-mcp/src/api/types.ts:3-18`; also Stage 2 evidence). Web-api resolves this identically to desktop Stage 2.
- Token response/refresh field names and metadata: `access_token`, `refresh_token`, `expires_in`, optional `id_token`, `somtoday_api_url`, `somtoday_tenant` (`somtoday-mcp/src/auth/tokens.ts:31-43`, `147-170`; `195-216`), refresh form `grant_type=refresh_token`, `refresh_token`, `client_id`, `scope`, `claims` (`somtoday-mcp/src/auth/tokens.ts:91-125`). Browser token payload returns only access/refresh/expiry/apiBaseUrl/clientId plus non-secret metadata; never `id_token` or password.
- School list runtime URL/shape `[0].instellingen[]` with `uuid`, `naam`, `plaats` (`somtoday-refs/organisaties.json/organisaties.json:1`); server fetches at runtime and caches 24 h in memory (no bundled/derived school data copied into repo; GPL-3 file remains data-only).

## Stage 4 — probe report, privacy sanitizer and login tracing

Checked before coding Stage 4a against the same pinned `somtoday-refs/` checkouts.
Plan §7 Stage 4 defines the report privacy rules; the endpoints/params below come
from the references. No real student data is used: fixtures are synthetic.

### Login tracing (safe fields only; plan §4 and §7 Stage 4)

- OAuth authorize/token endpoints, native client id, redirect URI, scope and
  claims constants: `somtoday-mcp/src/constants.ts:3-30`. Honest
  `User-Agent` and `Accept` headers: `somtoday-mcp/src/constants.ts:14-15`,
  existing `crates/somtoday-core/src/constants.rs:24-41`.
- Token exchange form fields and single retry with `session=no_session`:
  `somtoday-mcp/src/auth/tokens.ts:56-89`; refresh form fields and single-use
  refresh token warning: `somtoday-mcp/src/auth/tokens.ts:91-125`.
- Login page field names `usernameFieldPanel:usernameFieldPanel_body:usernameField`
  and `passwordFieldPanel:passwordFieldPanel_body:passwordField`:
  `somtoday-login/lib/somtoday.ts:17-18`.
- Login form action is read from HTML, SSO links contain `ssoLink`:
  `somtoday-login/lib/somtoday.ts:127-144`; manual redirect loop max 8 hops:
  `146-188`; form POST fields `loginLink=x`, username/password names, password
  submitted at most once: `235-265`.
- Callback parsing (`code`, `state`, OAuth `error` only):
  `somtoday-mcp/src/auth/redirect.ts:9-39` (also existing crate Stage 1/2
  evidence). Token response fields `access_token`, `refresh_token`,
  `expires_in`, `id_token`, `somtoday_api_url`, `somtoday_tenant`:
  `somtoday-mcp/src/auth/tokens.ts:31-43`, `147-170`; refresh response may omit
  `id_token` and `refresh_token`: `somtoday-mcp/src/auth/tokens.ts:31-43`,
  `somtoday-login/lib/somtoday.ts:200-220`.
- Safe trace content required by plan §7 Stage 4: host/path + HTTP status per
  GET/POST/redirect hop; login field **names** and presence booleans; state
  verified/error class; OAuth `error` code only (never description/body/token/
  code/query/password/verifier/cookie); token response claim **names**,
  `expires_in` numeric, refresh present/rotated flag, overall success/error
  class. Query strings are stripped; `host_path` uses only parsed host + path.

### Planned read-only GET endpoints (GET only, one request each, 500 ms apart)

Header rules verified: `Authorization: Bearer`, `Accept:
application/vnd.topicus.platinum+json; charset=utf-8`, optional `Range:
items=start-end` (`somtoday-mcp/src/api/client.ts:167-183`; constants
`somtoday-mcp/src/constants.ts:14-15`). Plan §3 rules: one request at a time,
honour `Retry-After`, stop after 3 consecutive 401/429, 403 with body / 404 =
unavailable, 401 or empty-body 403 = token rejected-refresh once-retry once,
GET only.

| # | Domain / endpoint | Query / headers | Evidence |
|---|---|---|---|
| 1 | `GET /rest/v1/account/me?additional=restricties` | `additional=restricties`; response `additionalObjects.restricties.items[]` with `leerlingId`, booleans `huiswerkBekijkenAan`, `roosterBekijkenAan`, `cijfersBekijkenAan` | `somtoday-mcp/src/api/account.ts:16-18,23-35`; types `somtoday-mcp/src/api/types.ts:3-18` |
| 2 | `GET /rest/v1/leerlingen/{student}?additional=stamgroep` | `additional=stamgroep` | `somtoday-mcp/src/api/profile.ts:18-33` |
| 3 | `GET /rest/v1/leerlingen/verzorger/schoolgegevens` | none; list via `items` | `somtoday-mcp/src/api/profile.ts:73-78`; also `somtoday-mcp/src/auth/login.ts:121` |
| 4 | `GET /rest/v1/schooljaren/huidig` | none; bare object | `somtoday-login/lib/somtoday.ts:600`, `624`; `ha-somtoday/custom_components/somtoday/api.py:185-188`; `somtomorrow/modules/auth.py:187-195` |
| 5 | `GET /rest/v1/plaatsingen?leerling={student}&additional=vestiging` | `leerling`, `additional=vestiging`; list via `items`, fields `UUID`, `huidig`, `vanafDatum`, `schooljaar.naam` | `ha-somtoday/custom_components/somtoday/api.py:190-195`; `somtoday-mcp/src/api/results.ts:266-296`, `somtoday-mcp/src/api/grades.ts:89-94`, fixture `somtoday-mcp/test/data/grades-overview.test.ts:11-28` |
| 6 | `GET /rest/v1/afspraakitems/{student}/jaar/{isoYear}/week/{isoWeek}?additional=docentAfkortingen` | one GET per ISO week-year/week for weeks -4..+4 relative to Europe/Amsterdam today; `additional=docentAfkortingen` | `somtomorrow/modules/schedule.py:50`; `somtoday-mcp/src/api/lessons.ts:72-76`; `somtoday-mcp/src/api/schedule.ts:468-484` (no query there; schedule list endpoint has optional `additional` per docs `somtoday-login/docs/somtoday-api/endpoints.md:58`) |
| 7 | `GET /rest/v1/afspraken?begindatum={mondayWeek-4}&einddatum={sundayWeek+4}&sort=asc-beginDatumTijd&additional=vak&additional=docentAfkortingen&additional=leerlingen` | same Monday..Sunday range; sort `asc-beginDatumTijd`; repeated `additional` | `home-assistant-somtoday/custom_components/somtoday/api.py:322-334`; alternate sort `asc-id` in `ha-somtoday/custom_components/somtoday/api.py:108-127` (conflict recorded below) |
| 8a | `GET /rest/v1/studiewijzeritemafspraaktoekenningen` | per ISO week -1..+2: `geenDifferentiatieOfGedifferentieerdVoorLeerling={student}`, `jaarWeek={year}~{week}`, repeated `additional` from `HOMEWORK_ADDITIONALS` | `somtoday-mcp/src/constants.ts:38-45`; `somtoday-mcp/src/api/homework.ts:39-49,126-145`; `ha-somtoday/.../api.py:149-163` |
| 8b | `GET /rest/v1/studiewijzeritemdagtoekenningen` | same as 8a (`jaarWeek`) | same refs; `home-assistant-somtoday/.../api.py:247-250` |
| 8c | `GET /rest/v1/studiewijzeritemweektoekenningen` | per ISO week -1..+2: same `geenDifferentiatie...`, repeated `additional`, `weeknummer={week}` | `somtoday-mcp/src/api/homework.ts:130-144`; `somtoday-mcp/src/constants.ts:38-45` |
| 9 | `GET /rest/v1/geldendvoortgangsdossierresultaten/leerling/{student}` | repeated `type` = `Toetskolom`, `DeeltoetsKolom`, `Werkstukcijferkolom`, `Advieskolom`; repeated `additional` = `vaknaam`, `resultaatkolom`, `naamalternatiefniveau`, `vakuuid`, `lichtinguuid`; `sort=desc-geldendResultaatCijferInvoer` | `somtoday-mcp/src/constants.ts:47-62`; `somtoday-mcp/src/api/grades.ts:61-77`; `home-assistant-somtoday/.../grades.py:14-21`; `somtoday-login/lib/somtoday.ts:303-306,634` |
| 10 | `GET /rest/v1/geldendvoortgangsdossierresultaten/leerling/cijferoverzicht/{student}?plaatsing={uuid}` | `plaatsing` current `UUID` (`huidig==true`, fallback first) and one previous placement from step 5; skipped entry if unavailable; bare object `cijferperioden[]`, `vakResultaten[]` | `somtoday-mcp/src/api/results.ts:336-351`; placement selection `results.ts:301-315`; test `somtoday-mcp/test/data/grades-overview.test.ts:78-82,123-131` |
| 11 | `GET /rest/v1/vakkeuzes/plaatsing/{uuid}/vakgemiddelden` | current placement `UUID`; bare object `gemiddelden[]` | `ha-somtoday/.../api.py:222-227`; `somtoday-mcp/src/api/grades.ts:95-102` |
| 12 | `GET /rest/v1/boodschappen/conversaties` | `alle=true`; repeated `additional` = `verzondenDoorGebruiker`, `verzenderCorrespondent`, `ontvangerCorrespondenten`, `aantalExtraOntvangers`, `actiefVoorGebruiker` | `somtoday-mcp/src/api/messages.ts:11-17,109-117`; `ha-somtoday/.../api.py:260-275` |
| 13 | `GET /rest/v1/leerlingen/{student}/registratieOverzicht?periode=SCHOOLJAAR` | `periode=SCHOOLJAAR` (required; other values/omitted = HTTP 500 per verified note) | `somtoday-mcp/src/api/absence.ts:44-54`; `ha-somtoday/.../api.py:229-235`; `home-assistant-somtoday/.../api.py:200-220` |
| 14 | `GET /rest/v1/vakanties/leerling/{student}` | none; list | `somtoday-mcp/src/api/schedule.ts:311-316`; `ha-somtoday/.../api.py:181-184`; `home-assistant-somtoday/.../api.py:195-198` |

### Status / field evidence relevant to probe questions

- Cancelled lessons: `status` / `statusNotifications[].status` `"4007"`,
  `wijzigingOmschrijving` like `"Les vervalt"`, legacy `afspraakStatus`
  (e.g. `GEANNULEERD` / `ACTIEF`):
  `somtoday-login/docs/somtoday-api/shapes.md:60-80,290-326`;
  `somtoday-login/vendor/cyfer-plugin-types/api.ts:287-331`;
  `home-assistant-somtoday/.../models.py:20-24` and `calendar.py:70-75`.
- Tests: `afspraakItemType` values include `ROOSTERTOETS`, `EXAMEN`,
  `ROOSTER` (`somtoday-login/docs/somtoday-api/shapes.md:60`);
  `huiswerkType` `HUISWERK`/`TOETS`/`GROTE_TOETS`/`LESSTOF`
  (`somtoday-login/docs/somtoday-api/shapes.md:124-145`).
- Grades/labels/retakes: `formattedResultaat`, `formattedEerstePoging`,
  `formattedHerkansing1/2`, `isLabel`, `label`, `labelAfkorting`,
  `resultaatLabelAfkorting`, `datumInvoer*`, `herkansing`, `cijfer`:
  `somtoday-login/docs/somtoday-api/shapes.md:183-198`;
  `home-assistant-somtoday/.../grades.py:24-47`;
  `ha-somtoday/.../records.py:335-360` (`herkansing`: `"Geen"` means none).
- Allowed raw scalar keys and pattern rules are from plan §7 Stage 4
  (`fixes/SOMTODAY_INTEGRATION_PLAN_v5.md:178-186`): booleans anywhere;
  strings/numbers only for `$type`, `type`, `afspraakItemType`,
  `bijzonderheid`, `huiswerkType`, `status`, `afspraakStatus`,
  `statusNotifications[].status`, `herkansing`, `affiliation`, `rel`,
  `inschrijfStatus`. All other values are never emitted raw; grade/label/
  result and date-like values emit digit→`9`/letter→`a` patterns; for
  `wijzigingOmschrijving` only a `verval` boolean is emitted.

### Conflict records (Stage 4)

- Legacy `/afspraken` sort: `ha-somtoday/.../api.py:122` uses `asc-id`;
  `home-assistant-somtoday/.../api.py:327` uses `asc-beginDatumTijd`.
  **Follow `asc-beginDatumTijd`** (chronological; prompt preference and newer
  portal reference).
- School data path: `somtoday-mcp/src/api/profile.ts:75` and
  `somtoday-mcp/src/auth/login.ts:121` use
  `/leerlingen/verzorger/schoolgegevens`; `somtomorrow/modules/auth.py:174`
  uses `/leerlingen/{student_id}/schoolgegevens`.
  **Follow `somtoday-mcp`** `/leerlingen/verzorger/schoolgegevens` (portal
  reference precedence; probe report records chosen template).
- Latest grades additionals: `somtoday-mcp/src/constants.ts:54-60` uses all
  five (`vaknaam`, `resultaatkolom`, `naamalternatiefniveau`, `vakuuid`,
  `lichtinguuid`); `ha-somtoday/.../api.py:211-218` omits `resultaatkolom`,
  `vakuuid`, `lichtinguuid`; `home-assistant-somtoday/.../grades.py:17-20`
  uses `vaknaam`, `resultaatkolom` only. **Follow `somtoday-mcp`** full
  five-additional set (plan/prompt).
- Homework query shape: `somtoday-mcp/src/api/homework.ts:128-144` uses
  `jaarWeek={year}~{week}` for afspraak/dag and `weeknummer={week}` for week
  with `HOMEWORK_ADDITIONALS` (`somtoday-mcp/src/constants.ts:38-45`);
  `ha-somtoday` uses `begintNaOfOp` and different additionals;
  `home-assistant-somtoday` uses `begintNaOfOp` + `swigemaaktVinkjes` etc.
  **Follow `somtoday-mcp`** plan-specified week windows and query fields.
- Conversations additionals: `somtoday-mcp` includes
  `ontvangerCorrespondenten` and `aantalExtraOntvangers`
  (`somtoday-mcp/src/api/messages.ts:11-17`); `ha-somtoday/.../api.py:270-273`
  only has three. **Follow `somtoday-mcp`** full five.
- Timetable week endpoint `additional`: `somtomorrow/modules/schedule.py:50`
  adds `additional=docentAfkortingen`; `somtoday-mcp/src/api/lessons.ts:74`
  sends no query. **Follow `somtomorrow`** (prompt-specified and observed).
- Holidays endpoint variants/fallbacks (`accept=json`, `/vakanties/verzorger`)
  exist in `somtoday-mcp/src/api/schedule.ts:291-395`; probe sends only the
  primary platinum GET `/vakanties/leerling/{student}` (one GET per plan).

### Stage 4a implementation notes (documented design choices)

- `LoginTrace` lives in `crates/somtoday-core/src/trace.rs` and is re-exported
  from `probe` (and `auth`). It stores only sanitized host/path events, exact
  login field names/booleans, state outcome, sanitized OAuth `error` codes,
  id_token claim names, numeric `expires_in`, refresh present/rotated booleans
  and fixed error classes. `password_login_traced`,
  `exchange_code_traced`, `refresh_access_token_traced` add traces while the
  original functions delegate unchanged.
- Date/ISO-week helpers (`amsterdam_time`) implement the modern EU DST rule
  (last Sunday March 01:00 UTC → +02:00; last Sunday October 01:00 UTC →
  +01:00) without UTC date slicing. Probe report `generated_at` is UTC RFC3339
  metadata only; all probe calendar calculations use the Amsterdam local date.
- Pattern design: digits → `9`, ASCII (and other) letters → `a`; punctuation
  and length are preserved (`"7,5"` → `"9,9"`, `"V"` → `"a"`,
  `"2026-10-01T10:00:00Z"` → `"9999-99-99a99:99:99a"`).
  `wijzigingOmschrijving` emits only `contains_verval` (case-insensitive
  lowercase `verval` substring), never raw or patterned text. Object keys with
  unexpected characters/length are replaced by an opaque `key_<hash>`.
- Probe order is exactly the 34 planned GETs above (account first, weeks -4..+4,
  legacy range Monday week -4..Sunday week +4, homework weeks -1..+2, grades,
  overview current+previous, averages, conversations, absence, holidays).
  `403` with body / `404` records unavailable and skips the rest of that
  domain only; transient 5xx/429/network/decode records the failure and skips
  the rest of that domain while other domains continue; token rejection or
  `TooManyConsecutiveRejections` stops remaining planned entries with a
  `token_rejected` / `too_many_rejections` skip reason. 500 ms spacing is
  configurable through `ProbeOptions::min_interval`.
- Question heuristics are tolerant: cancelled = `status`/`statusNotifications
  [].status` `"4007"`, legacy cancelled status text, or
  `wijzigingOmschrijving` containing `verval`; test = timetable/test types
  containing `TOETS`/`EXAMEN` or homework `huiswerkType` test values / non-empty
  `toetssoort`; letter grade = `isLabel: true` or letters in grade result/label
  fields; retake = non-empty `herkansing` other than `"Geen"` (or non-empty
  object/array / `herkansingsnummer` > 0). Each is `None` when no relevant
  domain response was observed.
- Mapper health is passed through from `ProbeOptions::mapper_health`; Stage 5
  fills real mapper counts.
- Mock feature adds synthetic per-path/path+query fixtures (status/body/headers),
  an optional fallback fixture, and a request log (path/query/range/accept only,
  no Authorization header) for probe order/count/interval tests. Existing mock
  tests and defaults remain unchanged.
# Somtoday Stage 4b — test mode app wiring, UI and save/refresh/wipe

Plan: `fixes/SOMTODAY_INTEGRATION_PLAN_v5.md` §1–§7 (Stage 4 + STOP B/C).
Stage 4a core was implemented concurrently in `crates/somtoday-core` (`probe.rs`,
`trace.rs`, traced login functions, `map.rs`). This file records only the
Stage 4b app/UI wiring; the orchestrator merges it into `SOMTODAY_EVIDENCE.md`.

## Evidence / reference notes

- No new Somtoday request shapes were added here: the desktop probe uses
  `somtoday_core::probe::run_probe_with_login` with the existing GET-only
  plan from Stage 4a; the web probe uses `POST /api/somtoday/probe/run` with the
  browser's stored `accessToken`, `apiBaseUrl` and `studentId`.
- Desktop login now uses `auth::exchange_code_traced` (same single exchange as
  Stage 2; `crates/somtoday-core/src/auth.rs:1145`). The optional post-login
  GET-only page inspection uses `password::inspect_login_page`
  (`crates/somtoday-core/src/password.rs:495`), matching the Stage 3
  authorize-page GET notes; it never posts a form and is bounded by a 5 s
  timeout. Field names / SSO presence are recorded via
  `LoginTrace::record_login_page` (Stage 4a `trace.rs`), never values.
- Web login with `probe: true` uses `password::password_login_traced`
  (single password POST, Stage 3 invariants); failure reports use
  `ProbeReport::login_failure` + `password::password_error_class`.
- Desktop refresh test uses `auth::refresh_access_token_traced` once under the
  existing `somtoday_refresh.lock` (30 s timeout) and staleness guard; rotated
  tokens are persisted through the existing keyring session store before
  returning; rejected grants clear stored/memory session, transient failures
  keep tokens. Web refresh test reuses the existing health-probe-then-single-
  POST `WebBackend.somtodayRefresh` path; no probe refresh route was added.

## Feature and runtime gates

- `src-tauri/Cargo.toml`: `somtoday-probe = ["somtoday"]` (off by default;
  test/dev only, remove in Stage 7).
- `crates/web-api/Cargo.toml`: `somtoday-probe = ["somtoday"]` (off by default;
  additionally requires runtime env `SOMTODAY_PROBE=1`, otherwise every probe
  route returns 404; never on by default).
- Frontend: `VITE_SOMTODAY=1` remains the build-time opt-in; test mode UI is
  shown only when that flag AND the backend probe capability are available
  (desktop: `somtoday_probe_available` returns `true` only with
  `somtoday-probe` on desktop; web: `GET /api/somtoday/probe/available` returns
  `{"enabled":true}` only when feature compiled and `SOMTODAY_PROBE=1`).
  Demo mode continues to hide the Somtoday path. With the flag or probe
  unavailable the existing login UI/markup/behavior is unchanged.

## Desktop (`src-tauri`) additions

Commands registered in `src-tauri/src/lib.rs` (all exist in default builds;
disabled stubs return safe Dutch errors / `false` when the feature is off):

- `somtoday_probe_available() -> bool`: `true` only with `somtoday-probe` on
  desktop.
- `somtoday_probe_run() -> Result<serde_json::Value, String>`: validates/loads
  the stored desktop session, refreshes if near expiry, resolves `studentId`
  (stored or `GET account/me?additional=restricties`), runs
  `run_probe_with_login` with `ProbeOptions::default()` (500 ms interval) via
  a `DesktopTokenSource` (401/bare-403 goes through the existing 30 s lock +
  staleness guard and persists rotated tokens before retry), attaches the
  latest `LoginTrace`. Not-logged-in / rejected / store unavailable / missing
  student id return `ProbeReport::login_failure(last_trace, safe_class)` as
  `Ok(JSON)` so the UI can show and save a failure report.
- `somtoday_probe_failure_report(error?: String) -> Result<serde_json::Value, String>`:
  builds `ProbeReport::login_failure(last_trace, safe_class)`; the raw `error`
  argument is ignored (never logged/included); error class is sanitized
  identifier-shaped from the safe trace or `login_failed`.
- `somtoday_probe_refresh() -> Result<serde_json::Value, String>`: returns
  `{ ok, refreshTokenPresent, rotated, detail?, loginTrace? }` only (never
  tokens). Rejected refresh clears stored+memory session and returns
  `detail: "Sessie verlopen, log opnieuw in."`; transient keeps tokens and
  returns `detail: "Somtoday is even niet bereikbaar."`.
- `somtoday_probe_save(reportJson: String) -> Result<String, String>`: parses
  JSON value, requires an object, 10 MB cap, pretty-prints, opens blocking OS
  save dialog with default filename
  `somtoday-testrapport-<local yyyy-MM-dd>.json` and JSON filter, writes UTF-8,
  returns chosen path; cancel returns `"Opslaan geannuleerd."`.
- Wipe: reuses `logout_somtoday` (now also clears the in-memory login trace)
  plus UI/local state reset; full Stage 6 wipe (all `friday-*` stores) is
  still delegated to the shared wipe utility later.
- Login trace is stored on every desktop login completion/failure (callback
  parse/state error, paste parse/missing flow, exchange/student-id/store
  failure, success), replacing the previous trace.

## Web API (`crates/web-api`) additions

Probe routes are registered only with feature `somtoday-probe`; each handler
additionally checks `std::env::var("SOMTODAY_PROBE") == Ok("1")` per request
and returns 404 otherwise. They sit inside the existing `/api/*` global rate
limit + concurrency group and have no-store / nosniff / no-referrer headers.

- `GET /api/somtoday/probe/available`: 200
  `{"enabled":true,"version":"<pkg version>"}` when feature + env on, else
  404 `{"error":"Somtoday-testmodus is niet ingeschakeld.","ref":...}`.
- `POST /api/somtoday/login` (existing route) accepts optional camelCase
  `probe: bool` (default false). When feature+env probe enabled and
  `probe:true`: uses `password_login_traced` (still exactly one password POST,
  no retry); success JSON adds `loginTrace`; failure JSON keeps
  `{error, ref}` and adds `loginTrace` + `report` (`ProbeReport::login_failure`
  with safe error class). Missing-field 400 with probe also returns a
  trace/report; rate-limited 429 unchanged. Without probe flag/env behavior is
  exactly unchanged (same body limit 8 KB, timeout 60 s).
- `POST /api/somtoday/probe/run` body (256 KB limit, 240 s route timeout):
  `{ accessToken, apiBaseUrl, studentId, loginTrace? }` (camelCase). Validates
  non-empty bounded access token (no whitespace/control), `apiBaseUrl` must
  pass `somtoday_core::constants::validate_api_base` (`https` + `somtoday.nl`
  host only; the mock-only `somtoday-mock` build also allows the exact
  configured loopback `SOMTODAY_MOCK_URL` for rehearsals), and `studentId`
  digits only (bounded). Uses `StaticTokenSource` + bundled TLS `ApiClient`,
  `run_probe_with_login` with `ProbeOptions::default()`, attaches supplied
  deserializable `LoginTrace` or default; returns report JSON. No secrets are
  stored/logged; only safe ref/status/reason lines are logged on errors.
- No new probe refresh/save route: web refresh test uses existing
  `POST /api/somtoday/refresh` (after `probeServerHealth`); web save is a
  browser Blob download.

## Frontend additions

- `src/lib/somtoday-probe.ts`: pure helpers — local-date report filename
  (`somtoday-testrapport-YYYY-MM-DD.json`, via `localDateKey`, not UTC
  slicing), report parse/serialize validation, normalized summary view for
  core snake_case report shape (`metadata`/`login`/`requests`/
  `mapper_health`/`questions`), login trace summary (field names, claims,
  `expires_in`, refresh present/rotated, error codes, event lines), mapper
  health and yes/no question rows, refresh-test result whitelist/merge into a
  report copy, Dutch status/fallback helpers.
- `src/lib/somtoday-probe-api.ts`: single-attempt Tauri invoke/fetch wrappers
  for desktop commands and web routes; web login failure extraction; web
  refresh test helper (`runSomtodayWebRefreshTest`: health probe via existing
  Somtoday refresh path, one POST, `saveWebSession` before return, rotates
  compare; 401 clears `clearWebSession`, transient keeps it); web JSON Blob
  download; wipe helpers (desktop `logout_somtoday`, web `clearWebSession`).
- `src/lib/backend.ts`: `WebApiError` gained optional `probeReport`/
  `loginTrace` fields; `WebBackend` gained `somtodayProbeAvailable`,
  `somtodayLoginProbe` (one POST with `probe:true`, no retry), and
  `somtodayProbeRun` (one POST, no retry, 300 s client timeout). Existing
  login/refresh/Magister paths unchanged.
- `src/lib/components/SomtodayProbe.svelte`: test-mode UI — Dutch consent
  card (read-only GET every 500 ms; report contains only masked patterns,
  paths/types and allowed enum values; report saveable on login failure;
  unofficial not affiliated; consent state only, never submitted/stored),
  renders existing login controls as children (disabled in parent until
  consent when probe available), auto-runs probe after desktop/web auth
  success or shows “Start test” for an existing session, captures login-failure
  report (desktop command / web response report or local fallback), busy text
  “Testmodus bezig (ongeveer 20-30 seconden)…”, summary tables + collapsible
  raw redacted JSON, “Rapport opslaan”, “Verversen testen” (merge result,
  update trace flags, session-lost handling), two-step “Alles wissen”
  confirmation resetting state/consent and notifying parent to reset summary.
- `src/routes/login/Login.svelte`: detects probe availability on mount;
  requires consent for Somtoday login actions when probe available; routes web
  login through `somtodayLoginProbe` in probe mode; signals probe events from
  desktop auth-success/auth-error listeners and web login results; resets
  local summaries on wipe/session loss.

## Verification (run on 2026-12-16)

- `cd src-tauri && cargo check --lib` — ok
- `cd src-tauri && cargo test --lib` — 302 passed
- `cd src-tauri && cargo test --lib --features somtoday` — 313 passed
- `cd src-tauri && cargo test --lib --features somtoday-probe` — 313 passed
- `cd src-tauri && cargo check --lib --features somtoday-probe,somtoday-mock` — ok
- `cd crates/web-api && cargo test` — 89 passed
- `cd crates/web-api && cargo test --features somtoday` — 96 passed
- `cd crates/web-api && cargo test --features somtoday-probe` — 99 passed
- `cd crates/web-api && cargo check --features somtoday-probe,somtoday-mock` — ok
- `pnpm check` — 0 errors / 0 warnings
- `pnpm test` — 117/117 files passed
- `pnpm test:tz` — 117/117 files passed in all four zones
- `VITE_SOMTODAY=1 pnpm build` — ok
- Playwright smoke (web test mode with `PORT=3000 SOMTODAY_PROBE=1 cargo run
  --features somtoday-probe` + `VITE_SOMTODAY=1 pnpm dev` at `/`): Somtoday
  tab shows the Dutch consent card + unofficial disclaimer, login button
  disabled until “Ik geef toestemming voor de testmodus.” is checked, then
  enabled; two-step “Alles wissen” confirmation appears. (Mock login/report/
  refresh/save UI flow is covered by unit-tested helpers/wrappers; full live
  STOP B rehearsal remains a user step.)
- Formatting: `prettier --check` on all touched frontend files ok; `rustfmt
  --check` on touched Rust files ok.

## UI access instructions

- Desktop test build (test/dev only):
  `VITE_SOMTODAY=1 pnpm tauri dev -- --features somtoday-probe`
  (rehearsal against local mock: add `,somtoday-mock` and set
  `SOMTODAY_MOCK_URL=http://127.0.0.1:<port>`). Open the Somtoday tab, read
  and check “Ik geef toestemming voor de testmodus.”, log in (window or paste
  fallback), wait for the report, use “Rapport opslaan”, “Verversen testen”
  and “Alles wissen”.
- Web test mode (test/dev only, local):
  `cd crates/web-api && PORT=3000 SOMTODAY_PROBE=1 cargo run --features somtoday-probe`
  (rehearsal mock: `--features somtoday-probe,somtoday-mock` + mock env), then
  `VITE_SOMTODAY=1 pnpm dev` (leave `VITE_API_URL` unset; dev proxy `/api` →
  port 3000). Open the Somtoday tab, consent, pick school/search, log in;
  report/refresh/save/wipe behave as above (save downloads
  `somtoday-testrapport-YYYY-MM-DD.json`).
- Never run these commands with release builds or on the public server:
  Stage 7 removes the probe features/env and this UI gate.

## Uncertainties / follow-ups

- Stage 6 full wipe (all `friday-*` IndexedDB + localStorage keys + revoke)
  is not yet wired here; current “Alles wissen” clears the Somtoday desktop
  keyring session (`logout_somtoday`) / web session (`clearWebSession`) and the
  probe UI/parent state only, as scoped for Stage 4b.
- Desktop login page inspection after login is best-effort (5 s timeout) and
  only runs when the token metadata carries `tenant_uuid`; if it fails the
  login still succeeds and the trace simply lacks the page field summary.
- Web probe refresh has no dedicated probe route; the UI merges the refresh
  result into the report client-side (the existing `/api/somtoday/refresh`
  response stays unchanged and never returns `loginTrace`).
- `somtoday_core::map` (Stage 5, concurrent) was mid-write during one early
  check; final checks above passed with the completed file.
# Somtoday integration — Stage 5 evidence (mappers)

Plan: `fixes/SOMTODAY_INTEGRATION_PLAN_v5.md` (Stage 5 table lines 189–216; architecture §6 lines 137–146).
All line references are `file:line` under `somtoday-refs/` unless prefixed. All values in Stage 5 fixtures are synthetic.

## Source hierarchy used for this stage

1. Real-session report (none yet; not available at Stage 5).
2. Portal models (`ha-somtoday/custom_components/somtoday/{models,records,const,api}.py`): field names and normalisation.
3. `somtoday-mcp/src/api/*.ts`: requests, payload field spellings, link ids, status codes.
4. `home-assistant-somtoday`, `somtoday-login/docs/somtoday-api/`, `leerling-source` (field names / behaviour only; no code copied).

---

## 1. Endpoints used by the ops (Stage 1–4 refs; reused by mappers)

- `GET /rest/v1/account/me?additional=restricties`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:86-98` (bare `RAccount`); restricties under `additionalObjects.restricties.items[]` with `leerlingId`, `huiswerkBekijkenAan`, `roosterBekijkenAan`, `cijfersBekijkenAan`, `vestigingsId` and other booleans: `somtoday-refs/somtoday-mcp/src/api/account.ts:14-35`, `somtoday-mcp/src/api/types.ts:3-18`; account fields `gebruikersnaam`, `persoon`, `additionalObjects.restricties/impersonated/adres`: `somtoday-refs/somtoday-login/docs/somtoday-api/shapes.md:9-33`.
- `GET /rest/v1/leerlingen`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:100-106`; items have `UUID`, `roepnaam`, `achternaam`: `somtoday-refs/ha-somtoday/custom_components/somtoday/models.py:215-225`; payload fixture shape `somtoday-refs/ha-somtoday/tests/payloads.py:33-48`.
- `GET /rest/v1/leerlingen/{id}?additional=stamgroep`: `somtoday-refs/somtoday-mcp/src/api/profile.ts:18-34`; fields `UUID`, `roepnaam`, `achternaam`, `leerlingnummer`, `geboortedatum`, `email`, `mobielNummer`, `additionalObjects.stamgroep` (`RawLeerling`: `profile.ts:7-16`); `RLeerling` fields `roepnaam`, `tussenvoegsel`/`voorvoegsel`, `achternaam`, `leerlingnummer`, `geboortedatum`, `email`: `somtoday-refs/somtoday-login/docs/somtoday-api/shapes.md:35-43`; self-link id extraction: `ha-somtoday/.../models.py:159-166`.
- `GET /rest/v1/leerlingen/verzorger/schoolgegevens`: `somtoday-refs/somtoday-mcp/src/api/profile.ts:73-78`; fields `leerlingId`, `instellingsnaam`, `huidigeVestiging`, `straat`, `postcode`, `plaats`, `telefoonnummer`, `email`, `leerjaar`, `loopbaan`, `opleidingNaam`, `stamgroepnaam`, `mentoren`: `profile.ts:36-52`.
- `GET /rest/v1/schooljaren/huidig`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:185-188`; bare object fields `naam`, `vanafDatum`, `totDatum`, `isHuidig`: `somtoday-refs/somtoday-login/docs/somtoday-api/shapes.md:47-49`; parser reads `vanafDatum`/`totDatum`/`naam`: `ha-somtoday/.../records.py:101-109`; endpoint table `somtoday-login/docs/somtoday-api/endpoints.md:48-50`.
- `GET /rest/v1/plaatsingen?leerling={id}` (+ `additional=vestiging`): `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:190-195`, `somtoday-mcp/src/api/results.ts:271-297`, `somtoday-login/docs/somtoday-api/endpoints.md:188`; fields `UUID`, `vanafDatum`, `totDatum`, `huidig`, `leerling`, `stamgroepnaam`, `opleidingsnaam`, `leerjaar`, `schooljaar.naam`, `vestiging.naam`: `somtoday-login/docs/somtoday-api/shapes.md:151-158`, `ha-somtoday/.../records.py:133-142`, `somtoday-mcp/src/api/types.ts:76-79`; sorting by `vanafDatum` desc: `somtoday-mcp/src/api/results.ts:283-296`; placement date parsing in leerling client: `leerling-source/libs/leerling/store/src/lib/plaatsing/plaatsing-model.ts:15-31`; middleware haircut raw shape `results.ts:247-257`.
- `GET /rest/v1/vakkeuzes?actiefOpPeildatum={date}&leerling={id}`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:197-202`; mapping `vakkeuzes` items `vak.afkorting`/`vak.naam` to subject names: `ha-somtoday/.../records.py:145-153`; `vak.UUID` used for averages: `somtoday-mcp/src/api/results.ts:320-334`, `somtoday-mcp/src/api/grades.ts:85-103`.
- `GET /rest/v1/boodschappen/conversaties`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:260-275`, `somtoday-mcp/src/api/messages.ts:109-118`; query additionals `verzondenDoorGebruiker`, `verzenderCorrespondent`, `ontvangerCorrespondenten`, `aantalExtraOntvangers`, `actiefVoorGebruiker`: `messages.ts:11-17`, `somtoday-login/docs/somtoday-api/endpoints.md:96-109`. Read-only: portal marks read only on explicit POST `boodschappen/conversatie/{id}/markeerGelezen`: `ha-somtoday/api.py:260-266`, `somtoday-login/docs/somtoday-api/endpoints.md:88-90`. Reply/detail/extra recipients endpoints documented in `endpoints.md:85-94`; extra recipients `somtoday-mcp/src/api/messages.ts:129-137`.
- `GET /rest/v1/leerlingen/{id}/registratieOverzicht?periode=SCHOOLJAAR`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:229-235`, `somtoday-mcp/src/api/absence.ts:44-54`, `somtoday-login/docs/somtoday-api/endpoints.md:225`; `periode` enum `ZEVEN_DAGEN|DERTIG_DAGEN|CIJFERPERIODE|SCHOOLJAAR`: `endpoints.md:228`; bare grouped object docs `somtoday-login/docs/somtoday-api/shapes.md:211-215`.
- `GET /rest/v1/geldendvoortgangsdossierresultaten/leerling/{id}` / `GET /rest/v1/geldendexamendossierresultaten/leerling/{id}`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:204-220`, `somtoday-mcp/src/api/results.ts:8-11,219-235`, endpoint table `somtoday-login/docs/somtoday-api/endpoints.md:191-206`; query `type=Toetskolom/DeeltoetsKolom/Werkstukcijferkolom/Advieskolom`, additional `vaknaam`, `resultaatkolom`, `naamalternatiefniveau`, `vakuuid`, `lichtinguuid`, sort `desc-geldendResultaatCijferInvoer`: `somtoday-mcp/src/api/results.ts:13-26`, `somtoday-mcp/src/api/grades.ts:46-67`, `somtoday-login/docs/somtoday-api/endpoints.md:201-207`.
- `GET /rest/v1/vakkeuzes/plaatsing/{uuid}/vakgemiddelden`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:222-227`, `somtoday-mcp/src/api/grades.ts:85-103`, `somtoday-login/docs/somtoday-api/endpoints.md:190`; response shape `gemiddelden[]` + `voortgangsdossierGemiddelde`: `somtoday-login/docs/somtoday-api/shapes.md:164-179`, `ha-somtoday/.../records.py:413-442`.
- `GET /rest/v1/afspraken?tot=&van=&sort=asc-id&additional=vak&additional=docentAfkortingen&additional=leerlingen`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:108-127`; appointment item fields `beginDatumTijd`, `eindDatumTijd`, `beginLesuur`, `eindLesuur`, `locatie`, `titel`, `omschrijving`, `statusNotifications`, `additionalObjects.vak`, `additionalObjects.docentAfkortingen`, `additionalObjects.leerlingen`, `afspraakStatus`: `ha-somtoday/.../models.py:243-280`; fixture shape `ha-somtoday/tests/payloads.py:68-136`.
- `GET /rest/v1/afspraakitems/{leerlingId}/jaar/{jaar}/week/{week}`: `somtoday-refs/somtoday-mcp/src/api/lessons.ts:67-77`, `somtoday-mcp/src/api/schedule.ts:452-523`; top-level item fields `uniqueIdentifier`, `afspraakItemType` (`INDIVIDUEEL|ROOSTER|PRIVE|BESCHERMD|EXTERN|OUDERAVOND|EXAMEN|ROOSTERTOETS|ONBEKEND`), `beginDatumTijd`, `eindDatumTijd`, `beginLesuur`, `eindLesuur`, `titel`, `omschrijving`, `locatie`, `vak`, `docentNamen`, `lesgroepen`, `bijlagen`, `statusNotifications`, `status`, `wijzigingOmschrijving`, `onlineDeelname`: `somtoday-login/docs/somtoday-api/shapes.md:53-80`, `somtoday-mcp/src/api/schedule.ts:22-43`, `somtoday-mcp/src/api/types.ts:20-31`; cancel status `"4007"` (`CANCELLED_STATUS`): `somtoday-mcp/src/api/schedule.ts:55-56,121-124`; `statusNotifications` status/message: `schedule.ts:21,120`; responder uses `type: item.afspraakItemType`, `uitgevallen` when notification status is 4007: `somtoday-mcp/src/api/lessons.ts:23-53`; map schedule item fields `begin/eind/lesuur/type/vak/vakAfkorting/titel/locatie/docenten/lesgroepen/omschrijving/wijziging/meldingen/uitgevallen/online/bijlagen`: `schedule.ts:92-131`.
- `GET /rest/v1/studiewijzeritemafspraaktoekenningen`, `/studiewijzeritemdagtoekenningen`, `/studiewijzeritemweektoekenningen`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:129-173,243-254`, `somtoday-mcp/src/api/homework.ts:116-158`, `somtoday-login/docs/somtoday-api/endpoints.md:136-180`; query `geenDifferentiatieOfGedifferentieerdVoorLeerling`, `additional=leerlingen/swigemaaktVinkjes/lesgroep/leerlingenMetInleveringStatus/leerlingProjectgroep/studiewijzerId`, `jaarWeek={yyyy~ww}`, `weeknummer={ww}`, `studiewijzerItem.heeftInleverperiode=true` for hand-ins: `somtoday-mcp/src/api/homework.ts:39-56`, `homework.ts:208-241`, `somtoday-login/docs/somtoday-api/shapes.md:125-147`; fields `datumTijd`, `weeknummerVanaf`, `weeknummerTm`, `sortering`, `lesgroep` (`naam`, `vak.{UUID,naam,afkorting}`), `studiewijzerItem` (`onderwerp`, `huiswerkType`, `omschrijving`, `leerdoelen`, `tijdsindicatie`, `notitie`, `toetsSoort`, `lesmateriaal`, `bijlagen`, `externeMaterialen`, `inlevermomenten[]` with `startGeldigheid`/`eindGeldigheid`/`inleveringenAantal`/`inleveringenVerwacht`), `additionalObjects.leerlingen/swigemaaktVinkjes/leerlingenMetInleveringStatus/leerlingProjectgroep`: `somtoday-mcp/src/api/studiewijzer.ts:5-93`, `somtoday-login/docs/somtoday-api/shapes.md:125-147`; homework parser `ha-somtoday/.../models.py:320-359`; homework type values and mapping (`HUISWERK`, `TOETS`, `GROTE_TOETS`, `LESSTOF`): `ha-somtoday/.../const.py:111-155`; map homework fields `subject/huiswerkType/onderwerp/omschrijving/datumTijd/.../bijlagen`: `somtoday-mcp/src/api/homework.ts:91-114`.
- Attachments (`bijlagen`): raw `RawBijlage` with `links`, `omschrijving`, `sortering`, `assemblyResults[]` (`assemblyFileType`, `fileName`, `fileUrl`, `sslUrl`, `fileSize`, `fileExtension`, `contentType`), `bestand` (`bestandsnaam`, `bestandsgrootte`, `publicUrl`, `bestanddataId`): `somtoday-mcp/src/api/studiewijzer.ts:31-59,61-66`; normalized attachment fields: `studiewijzer.ts:107-119,177-248`; messages `bijlages` spelling: `somtoday-login/docs/somtoday-api/shapes.md:110`.
- `GET /rest/v1/vakanties/leerling/{id}`: `somtoday-refs/ha-somtoday/custom_components/somtoday/api.py:181-183`, `somtoday-mcp/src/api/schedule.ts:141,288-397`; fields `naam`, `beginDatum`, `eindDatum` (fallbacks `startDatum`/`totDatum`/`vanafDatum`): `somtoday-mcp/src/api/schedule.ts:44-51`, `ha-somtoday/.../records.py:77-85`, docs `shapes.md:84-89`.

---

## 2. Timetable → Friday `CalendarEvent` (`src/lib/types.ts:116-147`)

- Stable `Id`: plan says stable positive hash of `uniqueIdentifier` below 2^53: `fixes/SOMTODAY_INTEGRATION_PLAN_v5.md:195`; `uniqueIdentifier` field: `somtoday-login/docs/somtoday-api/shapes.md:59`, `somtoday-mcp/src/api/lessons.ts:20`. Legacy appointments identify themselves via `links[rel=self].id`: `ha-somtoday/.../models.py:159-166`, `somtoday-mcp/src/api/simplify.ts` (`linkId` used throughout).
- `Start`, `Einde` ← `beginDatumTijd`, `eindDatumTijd`: plan `§7:196`; refs `ha-somtoday/.../models.py:249-250,264-265`, `somtoday-mcp/src/api/schedule.ts:106-107`; naive timestamps are Amsterdam wall-clock (`parse_local_datetime`): `ha-somtoday/.../records.py:22-38`; RFC3339 with offset parsed as instant: `ha-somtoday/.../models.py:128-147`.
- `LesuurVan`, `LesuurTotMet` ← `beginLesuur`, `eindLesuur`: plan `§7:197`; `somtoday-login/docs/somtoday-api/shapes.md:62`, `somtoday-mcp/src/api/schedule.ts:28-29`.
- `Omschrijving` ← `titel`; `Inhoud` ← sanitized `omschrijving`: plan `§7:198`; fields `shapes.md:63`, `models.py:266,278`; HTML stripping/whitespace in portal `clean_text`: `ha-somtoday/.../models.py:150-156`; `somtoday-mcp` `htmlToPlain(raw.omschrijving)`: `schedule.ts:118`; frontend boundary sanitizer already sanitizes `Inhoud`/`Omschrijving`: `src/lib/api.ts:186-190`.
- `Lokatie` ← `locatie`; `Vakken[].Naam` ← `vak.naam`; `Docenten[].Naam` ← `docentNamen` / `additionalObjects.docentAfkortingen`: plan `§7:199`; refs `somtoday-mcp/src/api/schedule.ts:30,33-36,113-114`, `ha-somtoday/.../models.py:252-269`, `shapes.md:64-66`; subject also under `additionalObjects.vak` on `/afspraken`: `ha-somtoday/tests/payloads.py:75-85`.
- `InfoType`: tests from `ROOSTERTOETS`, `EXAMEN`: plan `§7:200`; `afspraakItemType` values `somtoday-login/docs/somtoday-api/shapes.md:60`, `lessons.ts:23-49`; Friday enum values `InfoType 1=Huiswerk, 2=Proefwerk, 3=Tentamen`: plan `§5:135`, `src-tauri/src/models/calendar.rs:183-199`.
- `Status`: `5` when `status` or `statusNotifications[].status` is `"4007"`; plan `§7:201`; `status`/`statusNotifications:[{status,message}]`: `somtoday-login/docs/somtoday-api/shapes.md:72,80`, `somtoday-mcp/src/api/types.ts:20-31`, `schedule.ts:21,55-56,120-124`, `lessons.ts:49-52`; legacy fallback `afspraakStatus` with values `ACTIEF|NORMAAL|GEANNULEERD|VERVALLEN|UITVAL|VERPLAATST|GEWIJZIGD`: `ha-somtoday/.../const.py:148-159`; plan open point on cancelled status `§8:249`.
- `Type`/`Subtype`/`IsOnlineDeelname`/`WeergaveType`/`Aard`: target fields `src/lib/types.ts:125-129`; demo values `Type:13`, `Subtype:0`, `Status:1/4`, `WeergaveType:1`: `src/lib/demo/fixtures.ts:439-477`; online flag `onlineDeelname`: `somtoday-mcp/src/api/schedule.ts:33,125`; `afspraakItemType` categories: `shapes.md:60`.
- `Bijlagen`/`HeeftBijlagen`: attachment mapping above `studiewijzer.ts:42-59,177-248`; target `CalendarAttachment` `src/lib/types.ts:184-190`.
- `Links`/`self_url`: legacy link shape `{id, rel, type, href}`: `ha-somtoday/tests/payloads.py:24-31`; target `Link {Rel,Href}` / `self_url` `src/lib/types.ts:164-167,145`; web `selfUrlFromLinks` + `mergeAbsencesIntoEvents`: `src/lib/web-tier-b.ts:198-225`.
- `Chalkboard/Notes` fields (`Aantekening`, `Opmerking`, `Afgerond`, `HerhaalStatus`) have no Somtoday source in the references; defaults `null`/`false`/`null` and counted in mapper health.

## 3. Absences → Friday `Absence` (`src/lib/types.ts:169-180`)

- Portal `mapRegistraties` flattens `registratieOverzicht` buckets: `ongeoorloofdAfwezig`, `geoorloofdAfwezig`, `afwezigWaarnemingen`, `teLaat`, `verwijderd`, `huiswerkNietGemaakt`, `materiaalNietInOrde`: `somtoday-refs/ha-somtoday/custom_components/somtoday/records.py:446-454,488-520`; same category list `somtoday-mcp/src/api/absence.ts:6-14`; second check categories `ABSENCE_BUCKETS`/`LESSON_BUCKETS`: `home-assistant-somtoday/custom_components/somtoday/absences.py:44-56`.
- Per registration fields `registratieId`, `registratieSoort`, `begin`, `eind`, `omschrijving`, `geoorloofd`, `afgehandeld`, `afspraak` / `afspraken[]` (`beginDatumTijd`, `beginLesuur`, `titel`, `vak.{naam,afkorting}`): `somtoday-mcp/src/api/absence.ts:16-33`, `ha-somtoday/.../records.py:493-519`; lesson bucket rows carry lesson fields `beginDatumTijd`/`begin`/`vak`/`beginLesuur`/`locatie`: `home-assistant-somtoday/.../absences.py:137-161`; bare object grouping docs `somtoday-login/docs/somtoday-api/shapes.md:211-215`.
- Friday target fields `Id`, `Start`, `Eind`, `Lesuur`, `Geoorloofd`, `AfspraakId`, `Omschrijving`, `Verantwoordingtype`, `Code`, `Afspraak`: `src/lib/types.ts:169-180`; demo shape and values `src/lib/demo/fixtures.ts:483-513`; merging via `AfspraakId`/`Afspraak.Id`: `src/lib/web-tier-b.ts:204-225`; classification filters use `Verantwoordingtype` values (2 late, 3 sick, 4 removed, 7 books, 8 homework) and `Code` (`L`, `S`, `Z`, `V`): `src/lib/absence-stats.ts:1-68`, `src/routes/afwezigheid/Afwezigheid.svelte:135-196,348,364`; Magister enum values in `src-tauri/src/models/calendar.rs:249-263`.
- Sort newest first: `ha-somtoday/.../records.py:520` (`sorted(... key=r.start, reverse=True)`); handling missing start / tolerance: `home-assistant-somtoday/.../absences.py:107-114` (Stage 5 keeps record with empty Start and counts it per plan `§7:191`).

## 4. Grades → Friday `Grade` / `CijferKolom` (`src/lib/types.ts:10-65`)

- Raw result fields (`RawResult`/`RGeldendResultaat`): `cijfer`, `formattedResultaat`, `formattedEerstePoging`, `formattedHerkansing1/2`, `datumInvoer`, `datumInvoerEerstePoging`, `datumInvoerHerkansing1/2`, `herkansing`, `herkansingsnummer`, `isLabel`, `isCijfer`, `isVoldoende`, `label`, `labelAfkorting`, `omschrijving`, `bijzonderheid`, `periode`, `toetscode`, `toetssoort`, `type`, `volgnummer`, `weging`, `examenWeging`, `additionalObjects.vaknaam`, `resultaatkolom`, `vakuuid`, `lichtinguuid`, `naamalternatiefniveau`, `naamstandaardniveau`, `heeftalternatiefniveau`, `leerjaar`, `periodeAfkorting`, `toetssoortafkorting`: `somtoday-mcp/src/api/results.ts:28-77`; portal parse: `ha-somtoday/.../records.py:329-380`; shapes doc `somtoday-login/docs/somtoday-api/shapes.md:183-198`; OpenAPI `GeldendResultaat` `somtoday-mcp/ouder-portal.openapi.yaml:2367-2500`.
- `CijferStr`, `IsVoldoende` ← `formattedResultaat`, `isVoldoende`: plan `§7:205`; `ha-somtoday/.../records.py:336,351-353`; `somtoday-mcp/src/api/results.ts:198,201`; label grades have `isLabel`/`label` fallback: `results.ts:196-203`, `somtoday-login/lib/somtoday.ts:316-322`.
- `Weging` ← `weging` (exam dossier: `examenWeging`): plan `§7:206`, OpenAPI `results.ts:186-217`; fields `weging`, `examenWeging`: `results.ts:63-64`, `shapes.md:189`; plan `§5:134` says null `Weging` counts as 1; frontend effective weight `src/lib/grades/scale.ts:94-102`, `src/lib/grades/se.ts:158-161`.
- `TeltMee` false when `bijzonderheid == "TeltNietMee"`; `Vrijstelling`/`Inhalen` from `bijzonderheid` `Vrijstelling`/`NietGemaakt`: plan `§7:207-208`; `bijzonderheid` union `'TeltNietMee' | 'NietGemaakt' | 'Vrijstelling'`: `leerling-source/libs/leerling/store/src/lib/resultaat/geldendresultaat-model.ts:85`; UI handling of those values: `.../overzicht-gemiddelde-aria-label.pipe.ts:16,25`, `.../overzicht-resultaat-aria-label.pipe.ts:14-16`, `.../examen-gemiddelde-tooltip.pipe.ts:16-19`; `isNietGemaakt`: `somtoday-mcp/src/api/results.ts:180-183`, `retakes.ts:24-30`.
- `DatumIngevoerd` priority `datumInvoerHerkansing2`, else `datumInvoerHerkansing1`, else `datumInvoerEerstePoging`: plan `§7:209`; fields `results.ts:38-40`, `shapes.md:186-196`; portal fallback uses `datumInvoer` or `datumInvoerEerstePoging`: `ha-somtoday/.../records.py:359-361`, `somtoday-login/lib/somtoday.ts:338-340`; conflict recorded below.
- `Vak` = `{Id, Afkorting, Omschrijving, Volgnr}` (`src/lib/types.ts:60-65`, AGENTS §5 `src/AGENTS` plan `§5:134`); `Vak.Omschrijving` from `additionalObjects.vaknaam` or subject on `vakkeuze`: plan `§7:210`; `additionalObjects.vaknaam` `results.ts:66`; portal resolves short `vaknaam` through `vakkeuzes` map: `ha-somtoday/.../records.py:339-347`, `records.py:145-153`; `vakkeuze.vak.{UUID,naam,afkorting}` in averages/overview: `somtoday-mcp/src/api/results.ts:320-334`, `types.ts:81-84`.
- `CijferKolom` from result column type and `toetscode`; averages `KolomSoort` 2: plan `§7:211`; `toetscode`, `toetssoort`, `type`, `volgnummer`, `additionalObjects.resultaatkolom` (`results.ts:59-70,186-217`); Magister `CijferKolom` target fields `src/lib/types.ts:38-50`, `src-tauri/src/models/grades.rs:80-105`; average columns identified by `KolomSoort === 2` in frontend `src/lib/grades/compare.ts:24-42`, demo `src/lib/demo/fixtures.ts:162-176`.
- `CijferPeriode` `{Id, Naam, VolgNummer, Start, Einde}`: target `src/lib/types.ts:52-58`; raw `periode` + `additionalObjects.periodeAfkorting`: `results.ts:58,72`; portal period: `records.py:355`.
- `description`, `test_date`, `extra_weight`, `hiddenSince`: frontend computed fields `src/lib/types.ts:28-35`; demo maps `description` from column description, `test_date:null`, `extra_weight:null`, `hiddenSince:null`: `src/lib/demo/fixtures.ts:178-219`; `omschrijving` raw `results.ts:52`; `examenWeging` raw `results.ts:64`.
- Averages: if Friday's differs from Somtoday's, show Somtoday's: plan `§7:213`; frontend already displays school average vs computed using `schoolAverages`/`compareWithSchool`: `src/lib/grades/compare.ts:24-74`, `src/routes/grades/Grades.svelte:447-462`; averages response `gemiddelden[].vakkeuze.vak.{naam,afkorting}`, `voortgangsdossierResultaat.{formattedResultaat,cijfer,isVoldoende}`, `niveauOmschrijving`, `afwijkendNiveauOmschrijving`: `records.py:413-442`, `somtoday-login/docs/somtoday-api/shapes.md:164-179`.
- Recent grades endpoint `GET /personen/{id}/cijfers/laatste` is Magister-only; Somtoday latest grades use the progress dossier endpoint with sort `desc-geldendResultaatCijferInvoer`: `somtoday-mcp/src/api/results.ts:219-235`, `home-assistant-somtoday/custom_components/somtoday/grades.py:14-46`.

## 5. Homework / assignments

- Plan says attach homework to matching lesson, unmatched become own entries; `HUISWERK→1`, `TOETS→2`, `GROTE_TOETS→3`, `LESSTOF→0`: plan `§7:214`; Friday `InfoType` values `src/lib/types.ts:131`, `src-tauri/src/models/calendar.rs:183-199`; homework item fields and `huiswerkType` values: `somtoday-login/docs/somtoday-api/shapes.md:125-147`, `ha-somtoday/.../const.py:125-143`, `ha-somtoday/.../models.py:320-359`.
- Matching lesson by appointment relation/time: per-lesson endpoint returns `afspraak` with `beginDatumTijd`/`eindDatumTijd`/`locatie`: `ha-somtoday/.../models.py:337-342`, `ha-somtoday/tests/payloads.py:137-147`; lessons `beginDatumTijd` + `vak` + `uniqueIdentifier`: `shapes.md:55-72`; `afspraak` raw in homework `ha-somtoday/.../records.py:201-232`; homework map fields `subject/huiswerkType/onderwerp/omschrijving/datumTijd/startGeldigheid/eindGeldigheid/inleveringenAantal/inleveringenVerwacht/bijlagen`: `somtoday-mcp/src/api/homework.ts:24-37,91-114`.
- Target `Assignment`/`AssignmentVersion`/`AssignmentAttachment`: `src/lib/types.ts:194-250`; demo shape `src/lib/demo/fixtures.ts:626-763`; assignment status semantics `src/lib/assignments.ts:1-140`; `status` field values 0–5 `src-tauri/src/models/assignments.rs:184-197`; hand-in window fields `inlevermomenten[].startGeldigheid/eindGeldigheid/inleveringenAantal/inleveringenVerwacht`: `somtoday-mcp/src/api/studiewijzer.ts:84-92`, `types.ts:42-53`; status `leerlingenMetInleveringStatus` values `TE_BEOORDELEN|IN_BEHANDELING|AKKOORD|HEROPEND`: `shapes.md:143-147`, `studiewijzer.ts:96-100`; hand-in list endpoint and query: `somtoday-mcp/src/api/assignments.ts:133-160`, `homework.ts:52-56`.

## 6. Messages

- Two folders "Postvak IN" and "Verzonden", never mark as read: plan `§7:215`; `MessagesFolder` target `src/lib/types.ts:316-326`; demo folders `src/lib/demo/fixtures.ts:516-540`; folder ids synthetic stable (`1` inbox, `2` sent) documented in code.
- Conversation/boodschap shapes: `RawConversatie` `{boodschappen?: RawBoodschap[], datumOudsteOngelezenBoodschap}` `boodschappen?: RawBoodschap[]` and `datumOudsteOngelezenBoodschap`: `somtoday-mcp/src/api/messages.ts:45-48`; `RawBoodschap` fields `links`, `verzendDatum`, `wijzigingsDatum`, `onderwerp`, `inhoud`, `mimeType`, `prioriteit`, `notificatieType`, `draft`, `bijlages`, `additionalObjects.{verzondenDoorGebruiker,verzenderCorrespondent,ontvangerCorrespondenten,aantalExtraOntvangers,isOuderavondUitnodiging}`: `messages.ts:25-43`, `somtoday-login/docs/somtoday-api/shapes.md:92-116`; portal parser `parse_conversation`: `ha-somtoday/.../records.py:564-672`; `mapMessage` fields `id/verzendDatum/onderwerp/van/doorJou/aan/inhoud/prioriteit/bijlagen`: `somtoday-mcp/src/api/messages.ts:86-107`; fallback sender `"Automatisch bericht"`: `messages.ts:50`, `records.py:661-662`; message id from self/koppeling link: `records.py:605-618`; conversation id uses oldest message link id: `messages.ts:56-61`, `records.py:646`.
- Target `Message` fields `id, onderwerp, mapId, afzender, heeftPrioriteit, heeftBijlagen, isGelezen, verzondenOp, doorgestuurdOp, beantwoordOp, links, inhoud, ontvangers, kopieOntvangers, blindeKopieOntvangers`: `src/lib/types.ts:255-293`; demo shape `src/lib/demo/fixtures.ts:542-623`; attachment shape for message attachments `src/lib/types.ts:295-306` (Stage 5 maps conversations; attachment listing endpoint raw refs in §1/§2).
- Never mark read: portal only marks on explicit POST `boodschappen/conversatie/{id}/markeerGelezen`: `ha-somtoday/.../api.py:260-266`, `somtoday-login/docs/somtoday-api/endpoints.md:88-90`; unread marker field `datumOudsteOngelezenBoodschap` `records.py:664`.

## 7. Account / schoolyear / student metadata

- Target `Account` `{UuId, Persoon:{Id,Roepnaam,Tussenvoegsel,Achternaam,OfficieleVoornamen,Voorletters,OfficieleTussenvoegsels,OfficieleAchternaam,Geboortedatum,GeboorteAchternaam,GeboortenaamTussenvoegsel,GebruikGeboortenaam}, Groep:[{Naam,Privileges:[{Naam,AccessType}],Links}]}`: `src/lib/types.ts:341-371`; demo shape `src/lib/demo/fixtures.ts:820-839`; frontend reads `account.Persoon.Roepnaam`: `src/routes/dashboard/Dashboard.svelte:276-290`, `src/lib/components/AIAssistant.svelte:120`.
- Somtoday `/account/me`: `gebruikersnaam`, `persoon`, `additionalObjects.restricties.items[]`; `REloRestricties` booleans list + `leerlingId`: `somtoday-login/docs/somtoday-api/shapes.md:9-33`; `loadChildren` + `restricties.items[].leerlingId/...Aan` booleans: `somtoday-mcp/src/api/account.ts:14-44`; payload sample `ha-somtoday/tests/payloads.py:51-57`.
- Student fields `roepnaam`, `tussenvoegsel`/`voorvoegsel`, `achternaam`, `leerlingnummer`, `geboortedatum`, `email`, `mobielNummer`, `UUID`, `additionalObjects.stamgroep`: `somtoday-login/docs/somtoday-api/shapes.md:35-43`, `somtoday-mcp/src/api/profile.ts:7-34`, `ha-somtoday/.../models.py:215-225`; school metadata `instellingsnaam`, `huidigeVestiging`, `mentoren`, `leerjaar`, `opleidingNaam`, `stamgroepnaam`, `straat`, `postcode`, `plaats`, `telefoonnummer`: `profile.ts:36-78`; leerling schoolgegevens `schoolgegevens` field list `leerling-source/libs/leerling/store/src/lib/plaatsing/plaatsing-model.ts:54-104`.
- Schoolyear target `Schoolyear` fields `id, studie, groep, lesperiode, profielen, persoonlijke_mentor, begin, einde, is_zitten_blijver, indicatie, opleiding_code, is_hoofd_aanmelding`: `src/lib/types.ts:78-112`; demo shape `src/lib/demo/fixtures.ts:350-375`; Somtoday schoolyear `naam`, `vanafDatum`, `totDatum`, `isHuidig`: `shapes.md:47-49`, `records.py:101-109`; placement fields for class/programme/location/year: `shapes.md:151-158`, `records.py:133-142`; `Schoolyear.id` stable hash of placement UUID: plan `§6:145`.

## 8. Date/time format decisions (no UTC slicing)

- Plan: dates follow `src/lib/local-date.ts` and AGENTS.md, no UTC slicing; reuse Magister output format from `src/lib/demo/fixtures.ts`: plan `§1:71`; `AGENTS.md` §7 ("Never use `toISOString().slice(0,10)` for local dates"); `src/lib/local-date.ts:1-25` says Magister agenda values are local wall-clock strings without timezone and `localIsoNoTz` emits `yyyy-MM-ddTHH:mm:ss`.
- Existing Friday AI time conversion already emits Amsterdam-local ISO-8601 with explicit offset: `src-tauri/src/ai/time.rs:98-117,170-207`, tests `src-tauri/src/ai/tools.rs:8369-8379` (`2026-12-15T08:30:00` → `2026-12-15T08:30:00+01:00`, summer `+02:00`).
- Stage 5 decision: full date-times are emitted as `yyyy-MM-ddTHH:mm:ss+01:00` / `+02:00` (Europe/Amsterdam wall-clock with numeric offset; whole seconds); date-only calendar fields (`Schoolyear.begin/einde`, placement dates) are emitted as `yyyy-MM-dd`. This matches `ai/time.rs` format, preserves the local calendar day in characters 0–10 for `weekStats.ts:220-230` / `schoolyears.ts`, parses identically via `new Date(...)` to the demo's `toISOString()` strings, and never slices UTC. Incorrect/odd timestamps (DST gap/overlap) fall back deterministically (`+02:00` for gap, `+01:00` for overlap) instead of failing the record.

## 9. Conflict records (Stage 5)

- **Date entry priority**: portal `ha-somtoday`/`somtoday-login` read `datumInvoer or datumInvoerEerstePoging` (`records.py:359-361`, `somtoday-login/lib/somtoday.ts:338-340`), while plan `§7:209` explicitly requires `datumInvoerHerkansing2` → `…Herkansing1` → `…EerstePoging`. **Follow plan**, with `datumInvoer` only as a last fallback after the three plan fields. Recorded before code.
- **Missing homework type**: `somtoday-mcp` defaults missing `huiswerkType` to `HUISWERK` (`studiewijzer.ts:304`), portal `ha-somtoday` maps unknown to `UNKNOWN` (`models.py:195-212`). Plan `§7:191` says missing/unknown fields leave default and count them. **Follow plan**: missing/unknown → `InfoType 0`, health counter increments.
- **Null `Weging`**: plan facts `§5:134` say null counts as 1; frontend `scale.ts:94-102` also treats null numeric weight as 1 (letters as 0). Stage 5 emits `1` for missing numeric weight (and preserves explicit `0` / letter grade weights); recorded here.
- **`Status` fallback**: `4007` → `Status 5` per plan `§7:201`; legacy `afspraakStatus` text statuses are mapped conservatively (`GEANNULEERD|VERVALLEN|UITVAL` → 4) per plan open point `§8:249`, otherwise 1. Recorded.
- **Sanitized text**: portal `clean_text`/`htmlToPlain` strip HTML to plain text (`models.py:150-156`, `schedule.ts:118`); frontend sanitizes `Inhoud`/`Omschrijving` again at boundary (`src/lib/api.ts:186-190`). Stage 5 strips tags/decodes entities and HTML-escapes plain text for `Inhoud` and `messages.inhoud` so `{@html}` use is safe even before the frontend boundary. Recorded.
- **Stable synthetic folder ids**: Somtoday has no `/berichten/mappen/alle` endpoint; plan requires two folders "Postvak IN" and "Verzonden". Use stable ids `1` and `2` with synthetic links; recorded in map.rs docs and fixtures.
- **No target shapes for Placement/Holiday**: `types.ts` only defines `Schoolyear`; Stage 5 exposes `map_placements` and `map_holidays` with documented JSON shapes, and maps schoolyears to `Schoolyear`.
# Somtoday integration — Stage 6 evidence (read-only ops wiring)

Plan: `fixes/SOMTODAY_INTEGRATION_PLAN_v5.md` §1–§6, §7 Stage 6.
All line references below are under `somtoday-refs/` unless prefixed. All test
data is synthetic (`shared/somtoday-fixtures/`); no real student data is used.

## 1. Read-only data requests used by `somtoday_core::ops`

Every op is GET-only through `ApiClient` (`crates/somtoday-core/src/client.rs`),
which serializes requests per session, sends the honest `User-Agent: Friday/<version>`,
sends `Accept: application/vnd.topicus.platinum+json; charset=utf-8`, pages with
`Range: items=a-b` following `Content-Range`, retries once after one refresh on
401 / bare-403, treats 403-with-body and 404 as unavailable, honours
`Retry-After`, and stops after 3 consecutive 401/429. Those behaviours are
recorded in `SOMTODAY_EVIDENCE.md` Stage 1 with refs
`somtoday-mcp/src/api/client.ts:66-103,105-145,164-208,211-226,234-249,269-276`
and `client.ts:167-183` (GET only, Authorization + Accept + Range), and plan
§3 rule 4/5. No op POSTs/PUTs/DELETEs and no op marks anything read
(`somtoday-login/docs/somtoday-api/endpoints.md:88-90,154-164` are write
endpoints deliberately not called; message read marking is only an explicit POST
per `ha-somtoday/custom_components/somtoday/api.py:260-266`).

### Account (`op=account`)

- `GET /rest/v1/account/me?additional=restricties`: `somtoday-mcp/src/api/account.ts:14-18`;
  restricties items with `leerlingId` and boolean flags:
  `somtoday-mcp/src/api/account.ts:19-35`, `somtoday-login/docs/somtoday-api/shapes.md:9-33`.
- `GET /rest/v1/leerlingen/{student}?additional=stamgroep`:
  `somtoday-mcp/src/api/profile.ts:18-34`; fields `roepnaam`, `achternaam`,
  `geboortedatum`, `email`, `additionalObjects.stamgroep`:
  `somtoday-mcp/src/api/profile.ts:7-16`, `shapes.md:35-43`.
- `GET /rest/v1/leerlingen/verzorger/schoolgegevens` (best effort, paginated):
  `somtoday-mcp/src/api/profile.ts:73-78`; fields `instellingsnaam`,
  `huidigeVestiging`, `stamgroepnaam`, etc.: `profile.ts:36-52`.
- Decision: account/me is required; student and schoolgegevens are best effort
  (403/404 or transient failure yields `None` and the account mapper still
  emits `Account`). Output is `map_account(account_me, Some(student), Some(school))`.

### School years and placements (`op=schoolyears`, `op=grades` lookup)

- `GET /rest/v1/schooljaren/huidig`: `ha-somtoday/custom_components/somtoday/api.py:185-188`;
  bare object `naam`, `vanafDatum`, `totDatum`, `isHuidig`:
  `somtoday-login/docs/somtoday-api/shapes.md:47-49`.
- `GET /rest/v1/plaatsingen?leerling={student}&additional=vestiging`:
  `ha-somtoday/custom_components/somtoday/api.py:190-195`,
  `somtoday-mcp/src/api/results.ts:271-278`; fields `UUID`, `huidig`,
  `vanafDatum`, `totDatum`, `schooljaar.naam`, `vestiging.naam`:
  `results.ts:247-257`, `shapes.md:151-158`.
- Decision: `schoolyears` calls current year and placements (best effort
  current year; placements required) and returns
  `map_schoolyears(placements, Some(current))`. `grades` takes numeric
  `schoolyearId`, refetches placements (no server state), computes the same
  stable `Schoolyear.id` as the mapper (`map.rs` `stable_id` over placement
  `UUID`, plan §6 line 145), and selects the matching placement `UUID`; if no
  match exists it returns the safe `not_found`/404-style op error rather than
  an empty result. Placements are considered with the mapper's exact UUID
  preference (`UUID` then `uuid`).

### Grades and averages (`op=grades`, `op=recent_grades`)

- Latest progress-dossier results:
  `GET /rest/v1/geldendvoortgangsdossierresultaten/leerling/{student}` with
  repeated `type=Toetskolom&type=Deeltoetskolom&type=Werkstukcijferkolom&type=Advieskolom`,
  repeated `additional=vaknaam/resultaatkolom/naamalternatiefniveau/vakuuid/lichtinguuid`,
  `sort=desc-geldendResultaatCijferInvoer`:
  `somtoday-mcp/src/constants.ts:47-62`,
  `somtoday-mcp/src/api/grades.ts:61-77`,
  `somtoday-mcp/src/api/results.ts:13-26,219-235`,
  `somtoday-login/docs/somtoday-api/endpoints.md:191-206`.
- Pagination (`get_all`, `Range`/`Content-Range`):
  `somtoday-mcp/src/api/client.ts:105-153`, `results.ts:229-233`.
- Subject averages:
  `GET /rest/v1/vakkeuzes/plaatsing/{placementUuid}/vakgemiddelden`:
  `ha-somtoday/custom_components/somtoday/api.py:222-227`,
  `somtoday-mcp/src/api/grades.ts:85-103`,
  `somtoday-login/docs/somtoday-api/endpoints.md:190`; shape
  `gemiddelden[].vakkeuze.vak` + `voortgangsdossierResultaat.formattedResultaat`:
  `somtoday-login/docs/somtoday-api/shapes.md:164-179`,
  `ha-somtoday/custom_components/somtoday/records.py:413-442`.
- Decision: `grades` adds the resolved `plaatsing={uuid}` query alongside the
  latest-results query (contract/evidence: the generated API supports the
  placement selector on the learner results endpoint; placement-scoped
  endpoints use the placement `UUID`, `endpoints.md:188`) and fetches all
  progress results for that placement plus, best effort, that placement's
  `vakgemiddelden`. If averages return 403/404 (or fail transiently), only the
  grades are mapped with `map_grades`; otherwise `map_grades_with_averages`
  adds `KolomSoort=2` average rows (`SOMTODAY_EVIDENCE_STAGE5.md` §4).
  `recent_grades` uses the same latest-results query without a placement
  (`somtoday-mcp/src/api/results.ts:219-235`), maps with `map_recent_grades`,
  and returns the newest `top` rows (default 50, capped 1000; mapper already
  sorts by `DatumIngevoerd` newest first and cap protects memory/turn budgets).

### Calendar / timetable with homework and absences (`op=calendar`)

- Timetable week:
  `GET /rest/v1/afspraakitems/{student}/jaar/{isoYear}/week/{isoWeek}?additional=docentAfkortingen`:
  `somtomorrow/modules/schedule.py:50`; ISO week-year/week semantics:
  `somtoday-login/docs/somtoday-api/endpoints.md:58`,
  `somtoday-login/docs/somtoday-api/shapes.md:53-80`; items carry
  `uniqueIdentifier`, `afspraakItemType`, `beginDatumTijd`, `eindDatumTijd`,
  `status`, `statusNotifications`:
  `somtoday-login/docs/somtoday-api/shapes.md:57-72`,
  `somtoday-mcp/src/api/schedule.ts:22-43,55-56,121-124`.
- Homework three endpoints per week with
  `geenDifferentiatieOfGedifferentieerdVoorLeerling={student}`,
  `jaarWeek={year}~{week}` for afspraak/dag and `weeknummer={week}` for week,
  plus repeated `additional` from `HOMEWORK_ADDITIONALS`
  (`leerlingen`, `swigemaaktVinkjes`, `lesgroep`,
  `leerlingenMetInleveringStatus`, `leerlingProjectgroep`, `studiewijzerId`):
  `somtoday-mcp/src/constants.ts:38-45`,
  `somtoday-mcp/src/api/homework.ts:39-49,116-145`,
  `somtoday-login/docs/somtoday-api/endpoints.md:136-150`; item shape
  `studiewijzerItem.{onderwerp,huiswerkType,omschrijving,inlevermomenten,bijlagen}`:
  `somtoday-login/docs/somtoday-api/shapes.md:125-147`.
- Absences:
  `GET /rest/v1/leerlingen/{student}/registratieOverzicht?periode=SCHOOLJAAR`:
  `somtoday-mcp/src/api/absence.ts:44-54`,
  `ha-somtoday/custom_components/somtoday/api.py:229-235`,
  `somtoday-login/docs/somtoday-api/endpoints.md:225-228`; grouped buckets and
  fields `registratieId`, `begin`, `eind`, `omschrijving`, `geoorloofd`,
  `afspraak`/`afspraken`: `somtoday-mcp/src/api/absence.ts:16-33`,
  `somtoday-login/docs/somtoday-api/shapes.md:211-215`.
- Decision: `start`/`end` are validated `yyyy-MM-dd` Amsterdam local dates.
  All unique ISO week (year, week) pairs overlapping `[start,end]` are fetched
  once each (using `amsterdam_time::iso_week_for_date`), and the same week set
  drives the three homework lists. Work is sequential through the single shared
  `ApiClient` request lock. Timetable items and homework are combined into
  `{items:[...]}` wrappers and mapped with `map_calendar_with_homework`.
  Absences are fetched best effort for the school year; when unavailable the
  raw timetable+homework result is kept without failing the page. When
  available, `map_calendar_with_absences` is run on the raw timetable plus the
  absences payload to obtain each event's `merged_absence` (matching
  `AfspraakId` to `Id`), and those `merged_absence` values are copied onto the
  corresponding timetable+homework mapped events by `Id` (the homework merge
  is done first because the mapper functions take raw Somtoday input). Final
  events are filtered to those whose Amsterdam calendar `Start` date (or, for
  an event without `Start`, its `Einde` date) lies inclusively within the
  requested `[start,end]` window; this keeps unmatched homework and events from
  adjacent week days from leaking outside the range.

### Absences (`op=absences`)

- Same `registratieOverzicht?periode=SCHOOLJAAR` request and mapping
  (`map_absences`). Optional `van`/`tot` validated `yyyy-MM-dd`; when provided,
  absences are filtered to records whose `Start`..`Eind` interval overlaps the
  inclusive range (missing bounds are treated conservatively as overlapping).

### Messages (`op=message_folders`, `op=messages`, `op=message`)

- Conversations list:
  `GET /rest/v1/boodschappen/conversaties` with `alle=true` and repeated
  `additional=verzondenDoorGebruiker`, `verzenderCorrespondent`,
  `ontvangerCorrespondenten`, `aantalExtraOntvangers`, `actiefVoorGebruiker`:
  `somtoday-mcp/src/api/messages.ts:11-17,109-118`,
  `somtoday-login/docs/somtoday-api/endpoints.md:85-107`.
  Conversation/boodschap shapes: `messages.ts:25-48`, `shapes.md:92-116`;
  portal mapping: `ha-somtoday/custom_components/somtoday/records.py:564-672`.
- Decision: folders are the two synthetic stable ids from the mapper
  (`1` "Postvak IN", `2` "Verzonden"); `map_message_folders(raw)` derives the
  unread count from conversations and links `somtoday:berichten/1|2`
  (`SOMTODAY_EVIDENCE_STAGE5.md` §6). `message_folders` treats conversation
  fetch as best effort and returns folders with unread 0 if unavailable.
- `messages`: folder comes from `link` matching `somtoday:berichten/1|2` or
  `berichten/mappen/1|2/berichten`, else numeric/string `folderId`, default 1.
  Fetch all conversations, map to `Message[]` (mapper assigns `mapId` 1/2 from
  `verzondenDoorGebruiker`), filter to requested folder, apply optional
  case-insensitive `query` over subject, sender name, content, and recipient
  display names, then `skip` (default 0) and `top` (default 50, capped 1000).
  Never marks read.
- `message`: accepts `selfLink` (e.g. `berichten/berichten/77`), numeric/string
  `id`, or `link`; fetches all conversations and matches the conversation whose
  mapped `id` or `links.self.href` matches, then returns
  `map_message_detail(conversation)`. If no conversation matches, falls back to
  matching a mapped single-message row with the same id/self link; otherwise
  returns a safe `not_found` error. Never marks read.
- Message attachments are deliberately not a Stage 6 op (plan §6 op list);
  message `heeftBijlagen`/`bijlagen` links remain read-only metadata.

## 2. Error classification and secret-free output

- `OpsError` carries a safe static `class` (`invalid_args`, `not_found`,
  `not_available`, `token_rejected`, `refresh_rejected`, `rate_limited`,
  `transient`, `invalid_base`, `unsupported_op`, `decode`), an HTTP status
  hint for HTTP routes, and a Dutch user message. It never contains tokens,
  query strings, URLs with queries, response bodies, student ids in logs or
  request paths in errors. `Debug` is safe/derived only from these static
  fields.
- Client errors map deterministically: `ApiNotAvailable` → `not_available`
  (HTTP 403/404), `TokenRejected`/`RefreshRejected` → `token_rejected` /
  `refresh_rejected` (HTTP 401), `RateLimited`/`TooManyConsecutiveRejections`
  → `rate_limited` (HTTP 429), `ServerError`/`Network`/`Decode` → `transient`
  (HTTP 502), `InvalidApiBase` → `invalid_base` (HTTP 400). Unknown op names
  fail with `unsupported_op` (HTTP 400) before any network request.
- Desktop `somtoday_call(op, args)` reuses the stored keyring session through
  the existing `DesktopTokenSource` refresh lock/staleness guard so a 401/403
  during an op rotates once and persists before use (AGENTS §5). The web
  `POST /api/somtoday/call` route is stateless: it accepts the browser's access
  token/API base/student id, validates the API base via
  `validate_api_base` (loopback only under `somtoday-mock`, matching the probe
  route pattern), builds a `StaticTokenSource` + bundled-TLS `ApiClient`, calls
  `ops::dispatch`, and drops all request values after the response. No request
  body/token/query is logged; logs carry only a short ref, status and safe
  class. Hardening headers (`Cache-Control: no-store`, `nosniff`,
  `no-referrer`), body limit, timeout and the global `/api/*` limiter/concurrency
  group match the existing Somtoday routes.
# Somtoday Stage 6C — Frontend capability gating evidence

Scope: UI/page/widget/settings capability gating + read-only write hiding.
No edits to `src/lib/provider.ts`, `src/lib/api.ts`, `src/lib/backend.ts`,
`src/lib/web-session.ts`, `src/routes/+layout.svelte`, `src/routes/+page.svelte`,
`src/routes/login/Login.svelte`, `src/lib/components/SomtodayProbe.svelte`,
`crates/` or `src-tauri/`. No commits.

## New helpers/tests

- `src/lib/capability-ui.ts` — pure capability helpers:
  - `featureAvailable`, `attachmentsAvailable` (Magister-only downloads/attachments),
    `calendarDetailFetchAvailable` (Magister-only `getCalendarEvent` detail fetch)
  - `filterSettingsSections`, `filterStartPageOptions`, `filterDashboardWidgets`,
    `isWidgetAllowed`, `pickDefaultSettingsSection`, `moveWidgetInVisibleOrder`
- `src/lib/capability-ui.test.ts` — Node tests for filters, defaults, read-only
  detection, widget/need filtering, and dashboard-editor reordering with
  unsupported widgets interspersed.
- `src/lib/dashboard-layout.ts` — `DashboardContext.allowedWidgets`; unsupported
  widgets are unavailable in `visibleWidgets`/`visibleNeeds` (and therefore
  cannot render or request their datasets).

## Hidden/gated UI for Somtoday (all capabilities false)

### Dashboard

- `src/routes/dashboard/Dashboard.svelte`
  - `widgetContext.allowedWidgets = $capabilities.widgets` and loader
    `visibleNeeds(..., { allowedWidgets: caps.widgets })`.
    - Render list uses `visibleWidgets` filtered by capability.
    - Somtoday hides `tomorrow` (assignments), `friends` (friends) and
      `blackjack` (games/spellen); their components never mount and
      `fetchDashboardData` never requests `getAssignments`/friends data.
  - `writeWidgetSnapshot` and `loadTodos` are inside
    `if (caps.features.widgetSnapshots)` — Somtoday never calls the Rust widget
    snapshot writer or todo fetcher.
  - Existing empty-state when no widgets are visible; unknown widget map entry
    guarded.
- `src/lib/components/settings/DashboardLayoutEditor.svelte`
  - Lists/reorders/toggles only ids in `$capabilities.widgets`; unsupported
    stored ids remain in layout storage untouched, never shown or enableable.
  - Reorder uses `moveWidgetInVisibleOrder`; up/down disabled bounds use the
    filtered list; games hint hidden unless `features.games`.

### Calendar (read-only UI)

- `src/routes/calendar/Calendar.svelte`
  - `writesEnabled = $capabilities.features.writes`.
  - Hidden when !writes: new-appointment header button, appointment modal,
    detail drawer edit button, delete button, "Bewerken"/local override editor
    and save button, homework done toggle (day list + detail drawer), local
    override localStorage load/save.
  - Read-only notice in Dutch: "Alleen lezen — wijzigingen en bijlagen zijn
    niet beschikbaar."
  - Write functions (`createAppointment`, `deleteAppointment`,
    `toggleDone`, `saveLocalOverride`) guard on `writesEnabled` as defense.
  - `attachmentsEnabled = attachmentsAvailable($capabilities)`: attachment
    download buttons/section hidden for Somtoday; `handleDownload` guarded.
  - `detailFetchEnabled = calendarDetailFetchAvailable($capabilities)`:
    `openDetail` uses the already-loaded calendar event for Somtoday instead of
    calling `getCalendarEvent` (not a Somtoday op); Magister keeps its fetch.
  - Read-only path keeps timetable, week/day views, holidays, absences and
    local display/settings toggles.

### Messages (read-only UI)

- `src/routes/messages/Messages.svelte`
  - Keeps folder list, message list/detail, search, local filters, refresh.
  - Hidden when !writes: desktop "Nieuw" button, mobile new-message icon,
    reply buttons (desktop/mobile), compose modal.
  - Read-only notice in Dutch: "Alleen lezen — berichten bewerken of versturen
    is niet beschikbaar."
  - `attachmentsEnabled`: attachment block, attachment download buttons and
    `getMessageAttachments` call skipped for Somtoday; compose upload/input
    only exists in hidden compose modal and is guarded.
  - Guards on `sendMessage`, `uploadMessageAttachment`, `downloadFile`,
    `searchContacts`, `markMessagesAsRead` (skipped when !writes; 6B also makes
    it a silent no-op) and attachment loading.
  - `getMessageFolders`/`getMessages`/`getMessageDetail` remain supported reads.

### Settings

- `src/routes/settings/Settings.svelte`
  - Sections nav/render filtered by `$capabilities.settingsSections`
    (`filterSettingsSections`). For Somtoday visible: `dashboard`, `algemeen`,
    `agenda`, `cijfers`, `thema` (+ existing `about`/`demo` pseudo-sections);
    hidden: `ai`, `aiSchedule`, `sync`, `mcp`, `widgets`, `meldingen`, `data`.
  - Default active section uses `pickDefaultSettingsSection(isWeb,
    $capabilities.settingsSections)` and a reactive fallback effect if the
    active section becomes hidden.
  - `startPage` select options filtered with `filterStartPageOptions` by
    `$capabilities.pages`; stored value falls back visually if unsupported.
  - `gamesEnabled` setting hidden when `!features.games`.
  - Unconditional `onMount` side effects gated:
    - offline last run/info (`features.offlineSave`)
    - sync interval/night-sleep/disable-all notifications, notification
      permission, DND access + visibility listener (`features.notifications`)
    - `getAiConfig` and model refresh (`features.aiChat`)
    - AI notes load/listener in second `onMount` (`features.aiChat`)
    - sync-status `$effect` (`features.crossDeviceSync`)
  - Debug panel (sync debug, Rust log/clear actions) hidden unless
    `features.crossDeviceSync || features.notifications`.
  - Direct action functions additionally guard capability flags: MCP status/
    enable (`mcp`), sync (`crossDeviceSync`), offline cleanup/save/clear
    (`offlineSave`), export/log clear (`exportData`), download dir
    (`offlineSave || exportData`), notifications test/permission/DND
    (`notifications`), AI config/tests/notes/diag/chats (`aiChat`).
  - AI, sync, MCP, widgets, notifications and data/export/offline sections are
    not rendered for Somtoday; their controls cannot be selected or invoked.
- `src/lib/components/settings/McpLanAccess.svelte` — effect/refresh/toggle
  guarded by `features.mcp`; markup not rendered when false.
- `src/lib/components/settings/DesktopNotifier.svelte` — `supported` includes
  `features.desktopNotifier`; onMount/refresh/install/uninstall/test guarded;
  markup not rendered when false.
- `src/lib/components/settings/UpdatePrefs.svelte` — toggle guarded/hidden when
  `features.notifications` is false.

### Unchanged read-only pages / hidden pages

- `src/routes/grades/Grades.svelte` — read-only already; uses
  `getSchoolyears`/`getGrades`/`getBulkGradeExtraInfo` (Somtoday mapper
  contract); hidden-grade local memory/preview local; no write/export/offline
  API controls found.
- `src/routes/afwezigheid/Afwezigheid.svelte` — read-only already; only
  `getSchoolyears`/`getAbsences`; existing empty/error handling.
- `assignments`, `leermiddelen`, `bronnen`, `studiewijzers`, `activiteiten`,
  `ai-schedule`, `todos`, `friends`, `spellen`, `profile` routes are left to
  6B route/nav guards; not edited.

## Verification

- `pnpm check` — 0 errors, 0 warnings.
- `pnpm test` — 119/119 files passed.
- `pnpm test:tz` — 119/119 files in all 4 zones
  (Europe/Amsterdam, UTC, America/Los_Angeles, Pacific/Auckland).
- `pnpm exec prettier --check` on new/changed clean-origin files passed
  (`capability-ui.ts`, `capability-ui.test.ts`, `dashboard-layout.ts`,
  `Dashboard.svelte`, `Messages.svelte`, settings components). `Calendar.svelte`
  and `Settings.svelte` were already Prettier-dirty at HEAD; left unformatted
  to avoid bulk-reformatting unrelated lines (per AGENTS.md).

## Notes/uncertainties

- `src/routes/+page.svelte`/`+layout.svelte` route guards and `api.ts`/provider
  wiring belong to 6B; this stage assumes those guard hidden pages and expose
  `capabilities`/`currentCapabilities` as landed during this work.
- Settings `getCurrentVersion()`/GitHub repo metadata fetch and update-check
  controls in About remain (local app/update metadata, not provider data);
  `UpdatePrefs` is hidden for Somtoday via notifications capability.
- `Attachments` is treated as Magister-only using `provider === "magister"`
  because the capability contract has no dedicated attachment feature.
# Somtoday integration — Stage 6B evidence (frontend capability map, data wiring, wipe)

Plan: `fixes/SOMTODAY_INTEGRATION_PLAN_v5.md` §1–§7 (Stage 6 + STOP B).
Scope: frontend provider contract, `api.ts` read-only data wiring, auth/restore,
layout/route gating, logout/full wipe. Backend ops (`somtoday_call` /
`POST /api/somtoday/call`) are implemented by Stage 6A; mappers by Stage 5.
No real student data was used; tests use synthetic fixtures.

## 1. Capability map (`src/lib/provider.ts`)

Exported contract (imported by Stage 6C UI):

- `Provider`, `CapabilityFeature`, `ProviderCapabilities`
- `MAGISTER_CAPABILITIES`, `SOMTODAY_CAPABILITIES`
- `capabilitiesFor(provider)`, `activeProvider`, `capabilities`
- `setActiveProvider(provider)`, `can(feature)`, `currentCapabilities()`
- Backwards-compatible `normalizeProvider`, `sessionProvider`,
  `isSomtodaySession` (missing/unknown provider -> `"magister"`).

Somtoday v1 (all features `false`): pages `dashboard`, `calendar`, `grades`,
`messages`, `afwezigheid`, `settings`; widgets `nextLesson`, `gradesBanner`,
`weekStats`, `level`, `quickGrades`, `quests`, `wrapped`, `absenceStats`;
settings sections `dashboard`, `algemeen`, `agenda`, `cijfers`, `thema`.
Magister allows every page/widget/settings section and every feature.

## 2. Data op mapping (`src/lib/api.ts`)

Every ported read branches on `get(activeProvider) === "somtoday"` and goes
through `somtodayCall<T>(op, args)`:

- Desktop: `invoke("somtoday_call", { op, args })` (no Magister tokens).
- Web: `loadWebSession()` (Somtoday session only), pre-call refresh with the
  existing single-flight `mustRefresh` when locally expired, then
  `WebBackend.somtodayCall(tokens, op, args)` -> `POST ${base}/somtoday/call`
  with camelCase body `{ op, args, accessToken, apiBaseUrl, studentId }`.
  On `WebApiError` 401: one forced refresh through `mustRefresh` and one retry;
  a rejected refresh clears the web session (`doRefresh` -> `clearWebSession`,
  provider resets to `magister`). Cold-start/breaker semantics match the
  existing web read path (`withServerStartingRetry`, breaker respected).
  `WebBackend.somtodayCall` itself makes one attempt, parses JSON with
  `parseJsonResponse`, preserves 401/403/429 status/ref and never retries.

| Frontend API read                                 | Somtoday op          | Args                                        | Boundary handling                                                                                                                                                                                           |
| ------------------------------------------------- | -------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getAccount`                                      | `account`            | `{}`                                        | `Account` from mapper                                                                                                                                                                                       |
| `getPersonId`                                     | (session, not an op) | —                                           | web: stored session `studentId`/`personId` numeric; desktop: `somtoday_session_summary` `studentId` -> nonnegative int; cached per desktop session; fallback `account.Persoon.Id`; Dutch error when missing |
| `getProfilePicture`                               | —                    | —                                           | returns `null` (no photo op)                                                                                                                                                                                |
| `getCalendarEvents` / `getCalendarEventsLiveOnly` | `calendar`           | `{ start, end }`                            | each event `sanitizeCalendarEvent` (`Inhoud`)                                                                                                                                                               |
| `getAbsences`                                     | `absences`           | `{ van, tot }`                              | each `Omschrijving` sanitized                                                                                                                                                                               |
| `getSchoolyears`                                  | `schoolyears`        | `{ start, end }` (omitted when undefined)   | `Schoolyear[]` from mapper                                                                                                                                                                                  |
| `getGrades`                                       | `grades`             | `{ schoolyearId, peildatum: einde }`        | no hidden-grade memory reconciliation for Somtoday                                                                                                                                                          |
| `getGradeExtraInfo`                               | —                    | —                                           | neutral `{ Weging:null, WerkInformatieOmschrijving:null, KolomOmschrijving:null, WerkinformatieDatumIngevoerd:null }`, no network                                                                           |
| `getBulkGradeExtraInfo`                           | —                    | —                                           | `{}`, no network                                                                                                                                                                                            |
| `getRecentGrades`                                 | `recent_grades`      | `{ top }`                                   | `Grade[]` from mapper                                                                                                                                                                                       |
| `getMessageFolders`                               | `message_folders`    | `{}`                                        | `MessagesFolder[]` from mapper                                                                                                                                                                              |
| `getMessages`                                     | `messages`           | `{ link: berichtenLink, top, skip, query }` | each `sanitizeMessage` (`inhoud`)                                                                                                                                                                           |
| `getMessageDetail`                                | `message`            | `{ selfLink }`                              | `sanitizeMessage` (`inhoud`)                                                                                                                                                                                |
| `getMessageAttachments`                           | —                    | —                                           | `[]`, no network (attachments not ported)                                                                                                                                                                   |

Notes / guards:

- `markMessagesAsRead` resolves silently for Somtoday BEFORE `guardWrite()`,
  without fetch/invoke/breaker/afterWrite (plan §2/§5: never mark read).
- All writes (`createCalendarEvent`, `updateCalendarEvent`,
  `deleteCalendarEvent`, `toggleCalendarEventDone`, `uploadMessageAttachment`,
  `sendMessage`, `moveMessagesToFolder`, `deleteMessages`, `handInAssignment`,
  `uploadAssignmentAttachment`, `subscribeActivityElement`,
  `unsubscribeActivityElement`, sync/MCP/notification/export wrappers) reject
  with `Error("Deze Somtoday-koppeling is alleen-lezen.")` or an equivalent
  safe Dutch unsupported message; none reaches Magister proxy/invoke.
- Non-ported reads are defensive: assignments/leermiddelen/activities/bronnen/
  studiewijzers/profile list reads return `[]`/neutral defaults; detail reads
  and launch/download helpers throw
  `"Dit onderdeel is niet beschikbaar voor Somtoday."`; `getSyncHealth`
  returns `{supported:false}`; `getCalendarEvent` throws and Calendar's
  existing catch falls back to the list item.
- Offline storage (`src/lib/offline.ts`): `withOfflineMeta`,
  `withOfflineRangeMeta`, `saveFile`, `kvPut`, identity/download-path helpers,
  `updateStored`, policy/prune/persist helpers bypass storage when Somtoday
  is active, so reads stay live-only and no `friday-offline` writes/attachments
  happen. `logout` still clears the DB via the full wipe.
- `widget-snapshot-writer.ts` returns `false` for Somtoday (no widget
  snapshots); layout gates notify engine/ticks/tick listener, desktop tray/
  autostart prefs, MCP, friend/plan deep links, offline sync, auto-sync, AI
  config/assistant. `stores.ts` skips desktop `notify_prefs.json` writes for
  Somtoday.

## 3. Auth / restore / provider sync

- Web session (`web-session.ts`) syncs `activeProvider` on
  `loadWebSession` / `saveWebSession` / `clearWebSession` (missing provider or
  no session -> `magister`; demo remains `magister`). `mustRefresh` is exported
  (and aliased as `forceRefreshWebSession`) so Somtoday 401 retry reuses the
  existing cross-tab single-flight lock and single-use token rotation.
- `+layout.svelte` web restore reads the stored provider first: Somtoday
  sessions restore into the app shell (`setActiveProvider("somtoday")`,
  account/student id, no offline identity/sync/notify); rejected refresh
  resets to Magister; transient failure keeps Somtoday + unavailable overlay.
- Desktop restore checks `somtoday_session_summary` (keyring only, no network;
  disabled/invalid commands caught as absent) before Magister
  `restoreSession`. An authenticated Somtoday summary calls
  `restore_somtoday_session`; restored -> provider Somtoday + account/student
  id; unavailable -> Somtoday unavailable overlay; logged_out -> reset
  Magister. Magister restore path is unchanged when no Somtoday session exists.
- Login (`Login.svelte`): normal Somtoday desktop/web login sets active
  provider and enters the app (`getAccount`/`getPersonId` via api.ts). In test
  mode (`somtodayProbeAvailable`), success signals `SomtodayProbe` and stays on
  the test screen so the report can be shown/saved/refreshed/wiped. Desktop
  paste login now also signals probe success. Magister login resets provider to
  `magister`.
- `+layout.svelte` filters `navGroups`, bottom nav, profile/settings links by
  `capabilities.pages`, guards `navigate()`, and resets `currentPage` to
  `dashboard` when the provider does not allow it; `+page.svelte` also refuses
  to load pages not in `capabilities.pages`.

## 4. Full wipe inventory and revoke gap

`logout()` (`api.ts`) calls `wipeAllLocalData()` with a best-effort
`beforeWipe`:

- Web: Magister `webBackend().logout(tokens)` only for a Magister session;
  then `clearWebSession()` (which now closes its IndexedDB connection so the
  DB can be deleted). Somtoday web has no server session/revoke route in the
  evidence; local session clear + full wipe is the complete logout.
- Desktop: best-effort `invoke("logout")` and `invoke("logout_somtoday")` (each
  try/catch, never blocks wipe).
- Probe "Alles wissen": `SomtodayProbe.svelte` -> `wipeSomtodayProbeDesktop/Web`
  -> shared `logout()` full wipe; component clears report/session/consent
  state and resets provider to Magister.

Wipe coverage is owned by `src/lib/wipe-all.ts` (Stage 6 prep):

- every known/indexed `friday-*` and `friday_*` IndexedDB database:
  `friday-ai`, `friday-ai-chats`, `friday-ai-notes`, `friday-ai-schedule`,
  `friday-cache`, `friday-grade-memory`, `friday-hidden-grades`,
  `friday-notify`, `friday-offline`, `friday-session`, `friday-todos`,
  `friday-token-refresh`;
- every Friday `localStorage` key (explicit unprefixed list including
  `user_settings`, `letter_grade_scan`, grade/calendar/bronnen/grades UI keys +
  all `friday_*`/`friday-*` keys: quests/XP, sync settings/meta/lease,
  casino, stocks, trusted-time marks, notification prefs, friends, teacher
  names, onboarding/changelog/install, pending todo/plan, grade reveal,
  widget snapshot, effects tier, AI mode/chats, plan suggestions, update
  checks/dismissed) and Friday `sessionStorage` (`demo:active`);
- every Friday Cache Storage entry (`friday-*` / `friday_*`);
- in-memory stores reset via module resets (settings, effects, grade reveal,
  quests/XP, trusted time, todos, AI fallback maps, friends/games/stocks,
  offline status, AI diagnostics/files/context, web circuit, sync cleanup).
- Demo logout remains `exitDemo()` (demo isolation already prefixes DBs and
  uses memory storage).

Best-effort revoke gap (recorded, no endpoint invented): the plan allows token
revoke, but Stage evidence contains no verified Somtoday revoke endpoint/route
for Friday's native public client (and no web server-side logout route).
Therefore no POST is sent to an invented endpoint. Somtoday refresh/access
tokens are removed from the keyring (desktop `logout_somtoday`) or browser
IndexedDB (`clearWebSession`) and all local data is wiped; the already-rotated
refresh token is left to expire/be rejected upstream. If a verified revoke
endpoint is added later, it belongs in `beforeWipe` next to the existing hooks.

## 5. Tests / verification

- `src/lib/provider.test.ts`: capability maps (Magister all allowed, Somtoday
  out-of-scope false/absent), reactive store switching and backwards-compatible
  normalization.
- `src/lib/somtoday-backend.test.ts`: `WebBackend.somtodayCall` body/URL/raw
  value/401/429/no-internal-retry; web-session provider sync on save/load/clear.
- `src/lib/somtoday-data.test.ts`: all nine ops dispatch with exact args,
  sanitized output, 401 refresh-and-retry-once, rejected-refresh session clear,
  silent `markMessagesAsRead` no-op, all writes reject read-only without calls,
  non-ported reads safe/no Magister calls, offline bypass with no DB/file write,
  desktop `somtoday_call` + session summary student id, web/desktop/probe full
  wipe (session/localStorage/provider reset; no desktop notify prefs writes).
- `pnpm check` (svelte-check) passes; `pnpm test` and `pnpm test:tz` pass all
  120 test files across the TZ matrix.

---

# STOP B rehearsal notes (orchestrator + browser/mock verification)

- Runnable mock binary: `crates/somtoday-core/src/bin/somtoday-mock.rs` (feature `mock`, synthetic fixtures from `shared/somtoday-fixtures`, loopback-only fixed port via `SOMTODAY_MOCK_PORT`, login modes via `SOMTODAY_MOCK_LOGIN_MODE`, per-domain failure injection via `SOMTODAY_MOCK_FAIL`/`SOMTODAY_MOCK_FAIL_STATUS`). Login pages carry a minimal inline style + synthetic credential hint; parser strips `<style>` blocks like `<script>` blocks so CSS tokens cannot be mistaken for form/error markup.
- Browser mock rehearsal covered: Somtoday web login (one-step, two-step, wrong password, SSO-page refusal exact Dutch message), normal app entry vs probe test-mode entry, dashboard/calendar/grades/messages/absence fixture rendering, restricted nav/widget/settings capability map, read-only UI notices, probe report with homework endpoints, refresh-test rotation, failure report with no password leak, logout wipe.
- Fixes from rehearsal: normal Somtoday login no longer requires probe consent (consent/checked = test mode only); `Messages.svelte` renders missing `verzondenOp` as `—`; wipe closes cached IndexedDB connections (`closeFridayDb` in all DB-holding modules) before deletion; probe computes mapper health automatically from observed responses when no injected mapper health is supplied.
- Desktop release build completed with `--ignore-version-mismatches`; that flag is required because the repo pins frontend Tauri packages at 2.13.0 against Rust `tauri` 2.12.2 in `Cargo.lock` (pre-existing mismatch).

---

# Current status and remaining open points (2026-12-28)

## Browser SSO live verification

- The web browser SSO login flow was live-verified by the tester using a Fioretti Google account: the browser uses the public `somtoday-leerling-web` client with PKCE S256, `redirect_uri=https://leerling.somtoday.nl/oauth/callback`, `response_mode=fragment` (`crates/somtoday-core/src/auth.rs:345-380`, `src/lib/somtoday-web.ts`), the tester pastes the returned callback URL/fragment, state is verified locally, and the code is exchanged server-side via `POST /api/somtoday/sso/exchange` (`crates/web-api/src/somtoday.rs:858-921`, `src/lib/backend.ts:1024-1050`). Mock/unit coverage exists in `crates/somtoday-core/tests/mock_flow.rs` and `src/lib/somtoday-web.test.ts`/`somtoday-backend.test.ts`.
- The Magister login module-bundle authcode fix (commit `8f1a6c9`) is unrelated to Somtoday.
- Web password login (form-parsing flow) remains mock-verified only; it was not exercised by the live account.

## Cancellation mapping audit

- References support two sources for cancelled lessons: new `status` / `statusNotifications[].status` `"4007"` (`somtoday-login/docs/somtoday-api/shapes.md:72`, `somtoday-mcp/src/api/schedule.ts:55-56,121-124`, `lessons.ts:49-52`, `cyfer-plugins/types/api.ts:293-326`) and legacy `afspraakStatus` text (`ha-somtoday/custom_components/somtoday/const.py:148-159`; observed values `ACTIEF`/`NORMAAL`, `GEANNULEERD`/`VERVALLEN`/`UITVAL`, `VERPLAATST`/`GEWIJZIGD`). Plan v5 §7 Stage 5 maps `"4007"` to `Status 5` and §8 keeps legacy `afspraakStatus` as the backup.
- `crates/somtoday-core/src/map.rs` maps either `"4007"` source to `Status 5`, legacy cancelled text (`GEANNULEERD`/`VERVALLEN`/`UITVAL`, case/whitespace tolerant) to `Status 4`, and scheduled/moved/unknown/malformed values to `Status 1` without dropping the record. Focused unit test `calendar_status_handles_4007_and_legacy_cancelled_values` covers both paths and malformed/unknown fields. Whether student accounts actually emit `"4007"` vs only legacy text still needs a real STOP C report.

## Refresh-token lifetime audit (plan §8 open point)

- The token response's required `expires_in` is the **access-token** lifetime (~3600 s per `somtoday-mcp/ouder-portal.openapi.yaml:18-24,1732-1756`); Friday parses it into `TokenSet.expires_at` (`crates/somtoday-core/src/auth.rs:854-864,959`) and records numeric `expires_in` in the safe login trace (`crates/somtoday-core/src/trace.rs:58-75,255-281`).
- No reference or observed token response schema exposes a refresh-token lifetime/expiry field: `somtoday-mcp`'s observed `TokenResponse` schema lists only `access_token`, `refresh_token`, `id_token`, `token_type`, `expires_in`, `scope`, `somtoday_api_url`, `somtoday_oop_url`, `somtoday_organisatie_afkorting`, `somtoday_tenant` and notes "No live refresh POST was captured" (`ouder-portal.openapi.yaml:1729-1760`). `ha-somtoday` only notes that refresh tokens are JWT-shaped and decodes the unverified `client_id` claim for routing (`ha-somtoday/custom_components/somtoday/auth.py:251-318`); no reference relies on an `exp` or lifetime claim.
- Therefore Friday does not derive or hardcode a refresh-token lifetime. Storage keeps the rotating refresh token until a single refresh grant is rejected upstream (rejection clears the session; transient failures keep it; `crates/friday-auth` lock/staleness invariants). Recording the real refresh-token lifetime (e.g. observing first rejection after idle, or safely inspecting metadata returned by the real token endpoint/refresh JWT payload without logging tokens) requires a real STOP C session and is not implemented.

## Remaining blockers

- **Somtoday upstream API 502s:** live data reads can fail with upstream 502s after login; Friday surfaces upstream call detail separately from Render cold-start retries (commit `4487674`), but full mapper validation against a live account is still blocked.
- **STOP C real-session comparison needed:** one real student session must still compare a week timetable (including cancellations, tests), grades/averages, homework, a message and absences with the official app, and test refresh.
- **Web password flow only mock-verified:** live login worked via SSO; the password form flow still needs a real password-account session (or explicit experimental labeling).
- **Probe/test mode still dev-only:** `somtoday-probe` and `somtoday-mock` remain opt-in features (`SOMTODAY_PROBE=1` runtime gate on web probe routes), not enabled in release builds; Stage 7 removal/cleanup after STOP C is still pending.
- **No verified revoke endpoint:** logout/wipe clears local tokens and evidence (desktop keyring/web IndexedDB) but sends no invented revoke POST; the rotated refresh token is left to expire/be rejected upstream.
- **Stage 7 cleanup pending:** remove test/probe mode and fix fixtures from the real-session report; desktop release currently compiles no Somtoday features, web release builds `web-api --features somtoday` only.

## Release build guard audit (2026-12-28)

- `crates/somtoday-core/Cargo.toml`, `crates/web-api/Cargo.toml` and `src-tauri/Cargo.toml` all have no default feature enabling Somtoday (`default = []` for core/web-api; `src-tauri` has `somtoday`/`somtoday-probe`/`somtoday-mock` opt-in only). `somtoday-core`'s `mock` feature is reachable only through `somtoday-mock`; the `somtoday-mock` binary has `required-features = ["mock"]`.
- `crates/web-api/Dockerfile` builds `cargo build --release --features somtoday` (no `somtoday-probe`/`somtoday-mock`); Render uses that Dockerfile. `.github/workflows/release.yml` desktop (`tauri-action`) and Android (`pnpm tauri android build --apk --target aarch64 --split-per-abi`) use default features (no Somtoday feature enabled at all in desktop/Android releases); `.github/workflows/deploy-web.yml` sets only the frontend `VITE_SOMTODAY=1` build flag and uses the same web-api service. `somtoday-probe` additionally requires runtime `SOMTODAY_PROBE=1` on web. No release config change was needed; keep release builds feature-explicit and never add `somtoday-probe`/`somtoday-mock` to defaults or Docker/workflow commands.
