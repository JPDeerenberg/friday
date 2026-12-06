//! Magister API client.
//! (Behoud alle bestaande code, voeg de nieuwe methode toe.)

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::auth::{AuthFlow, TokenResponse};
use crate::secure_store;
use std::path::{Path, PathBuf};

// Token shape + expiry math live in magister-core (shared with web-api).
// Re-exported here so every existing `crate::client::TokenSet` path —
// including struct-literal construction in tests — keeps working unchanged.
pub use magister_core::tokens::TokenSet;

/// The Magister API client — manages auth tokens and makes requests.
pub struct MagisterClient {
    pub http: reqwest::Client,
    pub token_set: Option<TokenSet>,
    pub auth_flow: Option<AuthFlow>,
    /// Test-only override for the OAuth token endpoint, so
    /// `ensure_valid_token` can be exercised against a local mock server
    /// instead of the real `accounts.magister.net`. Always `None` in
    /// production (`new()`); set only by tests.
    token_endpoint_override: Option<String>,
    /// Set once at app startup via set_app_handle(). Needed so ensure_valid_token()
    /// can persist a mid-session refresh to disk (bug: refreshed tokens were only
    /// kept in memory, tokens.json was only written at login/logout/restore).
    app_handle: Option<tauri::AppHandle>,
    /// Set directly via `set_data_dir()` by callers that have no `AppHandle`
    /// (the background SyncWorker's isolated client in `jni.rs`) but still
    /// need to know where the on-disk token store lives, for the
    /// cross-process refresh lock in `ensure_valid_token`.
    data_dir: Option<PathBuf>,
}

/// Non-secret token metadata persisted to `tokens.json`. The actual token
/// values (access/id/refresh) live in the OS keyring, see [`TokenSetPersistence`].
#[derive(Debug, Clone, Serialize, Deserialize)]
struct TokenMetadata {
    expires_at: DateTime<Utc>,
    api_endpoint: String,
    person_id: Option<i64>,
    account_uuid: Option<String>,
}

impl From<&TokenSet> for TokenMetadata {
    fn from(ts: &TokenSet) -> Self {
        Self {
            expires_at: ts.expires_at,
            api_endpoint: ts.api_endpoint.clone(),
            person_id: ts.person_id,
            account_uuid: ts.account_uuid.clone(),
        }
    }
}

/// Split persistence of a [`TokenSet`]: secrets go to the OS keyring
/// ([`crate::secure_store`]), the non-secret metadata goes to `tokens.json`.
///
/// This keeps long-lived secrets (refresh token) out of plaintext JSON files.
///
/// Since E1b the three secrets live in ONE keyring entry
/// ([`secure_store::USER_SESSION_V2`]) as a JSON value. A single
/// `set_password` is atomic from this side, so the old partial state (e.g.
/// only the refresh token survived a killed write) cannot be produced by
/// `save` anymore. The three legacy per-secret entries are still read for
/// migration and deleted by `clear`.
pub struct TokenSetPersistence;

/// Secrets stored together in the single v2 keyring entry. No `Debug`: these
/// values must never end up in a log line.
#[derive(Serialize, Deserialize)]
struct SessionSecrets {
    access_token: String,
    id_token: String,
    refresh_token: String,
}

/// Legacy per-secret keyring entries. Read for migration; `save` no longer
/// writes them. Order is stable so diagnostic logs list the same names.
const LEGACY_TOKEN_KEYS: [&str; 3] = [
    secure_store::USER_ACCESS_TOKEN,
    secure_store::USER_ID_TOKEN,
    secure_store::USER_REFRESH_TOKEN,
];

/// Minimal seam over the OS credential store so the persistence logic can be
/// unit-tested without a real Keychain/Keystore. Implementations must never
/// log values.
trait SecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}

/// Production adapter: the platform store wrapped by [`crate::secure_store`].
struct OsSecretStore;

impl SecretStore for OsSecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        secure_store::get_secret(key)
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        secure_store::set_secret(key, value)
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        secure_store::delete_secret(key)
    }
}

/// Name of the process for diagnostics: `sync` in the Android `:sync`
/// process (WorkManager), `ui` everywhere else. Only Android has a second
/// process; `/proc/self/cmdline` there is e.g.
/// `com.joris.friday:sync\0`.
fn process_label() -> String {
    #[cfg(target_os = "android")]
    {
        if let Ok(raw) = std::fs::read("/proc/self/cmdline") {
            let cmdline = String::from_utf8_lossy(&raw);
            let name = cmdline.split('\0').next().unwrap_or_default();
            if name.rsplit_once(':').map(|(_, suffix)| suffix) == Some("sync") {
                return "sync".to_string();
            }
        }
    }
    "ui".to_string()
}

/// `tokens.json` modification time (Unix seconds), to correlate a broken
/// keyring read with the last metadata write. `None` when missing/unreadable.
fn tokens_json_mtime_unix(data_dir: &Path) -> Option<u64> {
    std::fs::metadata(data_dir.join("tokens.json"))
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
}

fn mtime_label(data_dir: &Path) -> String {
    tokens_json_mtime_unix(data_dir)
        .map(|v| v.to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

fn read_token_metadata(data_dir: &Path) -> Option<TokenMetadata> {
    let raw = std::fs::read_to_string(data_dir.join("tokens.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

fn expires_at_label(meta: &TokenMetadata) -> String {
    meta.expires_at
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// Compact, secret-free summary for failure logs: process, which storage
/// layout answered, present/missing key *names*, `tokens.json` mtime and the
/// stored expiry. Values, person ids and school hostnames are never included.
///
/// Best-effort: a failing keyring read is reported as `error` instead of
/// turning the diagnostic itself into an error.
pub(crate) fn token_store_diagnostic(data_dir: &Path) -> String {
    let layout = match secure_store::get_secret(secure_store::USER_SESSION_V2) {
        Ok(Some(_)) => "v2:present",
        Ok(None) => "v2:missing",
        Err(_) => "v2:error",
    };
    let legacy = LEGACY_TOKEN_KEYS
        .iter()
        .map(|key| {
            let state = match secure_store::get_secret(key) {
                Ok(Some(_)) => "present",
                Ok(None) => "missing",
                Err(_) => "error",
            };
            format!("{key}:{state}")
        })
        .collect::<Vec<_>>()
        .join(",");
    let expires_at = read_token_metadata(data_dir)
        .map(|meta| expires_at_label(&meta))
        .unwrap_or_else(|| "unknown".to_string());
    format!(
        "process={} store={} legacy=[{}] tokens_json_mtime={} expires_at={}",
        process_label(),
        layout,
        legacy,
        mtime_label(data_dir),
        expires_at
    )
}

impl TokenSetPersistence {
    /// Persist both halves. Errors are best-effort logged, never fatal.
    pub fn save(data_dir: &Path, ts: &TokenSet) {
        Self::save_with(&OsSecretStore, data_dir, ts);
    }

    /// Testable core of [`Self::save`]: write the metadata file, then store
    /// all three secrets in ONE keyring entry.
    fn save_with(store: &dyn SecretStore, data_dir: &Path, ts: &TokenSet) {
        let _ = std::fs::create_dir_all(data_dir);
        let meta = TokenMetadata::from(ts);
        if let Ok(data) = serde_json::to_string_pretty(&meta) {
            let path = data_dir.join("tokens.json");
            if let Err(e) = std::fs::write(&path, data) {
                log::error!("Failed to write token metadata: {}", e);
            }
        }
        let secrets = SessionSecrets {
            access_token: ts.access_token.clone(),
            id_token: ts.id_token.clone(),
            refresh_token: ts.refresh_token.clone(),
        };
        match serde_json::to_string(&secrets) {
            Ok(json) => {
                if let Err(e) = store.set(secure_store::USER_SESSION_V2, &json) {
                    log::error!(
                        "Failed to store {} in keyring (process={}): {}",
                        secure_store::USER_SESSION_V2,
                        process_label(),
                        e
                    );
                }
            }
            Err(e) => log::error!(
                "Failed to serialize {} (process={}): {}",
                secure_store::USER_SESSION_V2,
                process_label(),
                e
            ),
        }
    }

    /// Load both halves, distinguishing "no stored session" from "store
    /// unreadable". Callers that decide between logged-out vs offline must
    /// use this, not `load()`.
    ///
    /// - `Ok(None)` — genuinely no session: no `tokens.json` metadata, no
    ///   keyring entry at all (e.g. wiped store), or the refresh token is
    ///   gone. A missing refresh token is logged as `session lost`; a
    ///   background sync can stop retrying, while the foreground
    ///   `restore_session` decides to show the login screen.
    /// - `Err(msg)` — a session may exist but could not be read (corrupt
    ///   metadata file, corrupt v2 JSON, keyring backend failure or Android
    ///   ndk-context not ready). Tokens must be kept on disk and the UI must
    ///   report `unavailable` (retry), never force re-login for what is
    ///   usually a transient store hiccup at cold boot.
    ///
    /// Legacy layout (one key per secret): a complete set is migrated to v2
    /// and the legacy entries are deleted only after that write succeeded.
    /// When the refresh token exists but access/id is missing, the set is
    /// self-healed with `expires_at = now`, so `ensure_valid_token` refreshes
    /// immediately instead of retrying the partial store forever.
    pub fn load_detailed(data_dir: &Path) -> Result<Option<TokenSet>, String> {
        Self::load_detailed_with(&OsSecretStore, data_dir)
    }

    /// Testable core of [`Self::load_detailed`].
    fn load_detailed_with(
        store: &dyn SecretStore,
        data_dir: &Path,
    ) -> Result<Option<TokenSet>, String> {
        let raw = match std::fs::read_to_string(data_dir.join("tokens.json")) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("tokens.json unreadable: {e}")),
        };
        let meta: TokenMetadata =
            serde_json::from_str(&raw).map_err(|e| format!("tokens.json corrupt: {e}"))?;

        let process = process_label();
        let mtime = mtime_label(data_dir);
        let expires_at = expires_at_label(&meta);

        let v2 = store
            .get(secure_store::USER_SESSION_V2)
            .map_err(|e| format!("keyring {} unreadable: {e}", secure_store::USER_SESSION_V2))?;
        if let Some(json) = v2 {
            let secrets: SessionSecrets = serde_json::from_str(&json)
                .map_err(|e| format!("keyring {} corrupt: {e}", secure_store::USER_SESSION_V2))?;
            log::debug!(
                "token store: process={} store=v2 loaded present=[access_token,id_token,refresh_token] tokens_json_mtime={} expires_at={}",
                process,
                mtime,
                expires_at
            );
            return Ok(Some(TokenSet {
                access_token: secrets.access_token,
                id_token: secrets.id_token,
                refresh_token: secrets.refresh_token,
                expires_at: meta.expires_at,
                api_endpoint: meta.api_endpoint,
                person_id: meta.person_id,
                account_uuid: meta.account_uuid,
            }));
        }

        // No v2 entry: read the legacy per-secret layout. This is the
        // migration path and the only place a partial set can still exist.
        let mut present: Vec<&str> = Vec::new();
        let mut missing: Vec<&str> = Vec::new();
        let mut access_token: Option<String> = None;
        let mut id_token: Option<String> = None;
        let mut refresh_token: Option<String> = None;
        for key in LEGACY_TOKEN_KEYS {
            match store.get(key) {
                Ok(Some(value)) => {
                    present.push(key);
                    if key == secure_store::USER_ACCESS_TOKEN {
                        access_token = Some(value);
                    } else if key == secure_store::USER_ID_TOKEN {
                        id_token = Some(value);
                    } else {
                        refresh_token = Some(value);
                    }
                }
                Ok(None) => missing.push(key),
                Err(e) => return Err(format!("keyring {key} unreadable: {e}")),
            }
        }
        let present_names = if present.is_empty() {
            "none".to_string()
        } else {
            present.join(",")
        };
        let missing_names = if missing.is_empty() {
            "none".to_string()
        } else {
            missing.join(",")
        };

        let Some(refresh_token) = refresh_token else {
            // Without a refresh token nothing can recover this session.
            // `Ok(None)` (logged out) rather than `Err` keeps a background
            // sync from retrying this forever; only `restore_session`
            // decides to show the login screen.
            if present.is_empty() {
                log::info!(
                    "token store: process={} store=legacy empty (present=[{}] missing=[{}]) tokens_json_mtime={} expires_at={}",
                    process,
                    present_names,
                    missing_names,
                    mtime,
                    expires_at
                );
            } else {
                log::warn!(
                    "token store: process={} store=legacy session lost: missing refresh_token (present=[{}] missing=[{}]) tokens_json_mtime={} expires_at={}",
                    process,
                    present_names,
                    missing_names,
                    mtime,
                    expires_at
                );
            }
            return Ok(None);
        };

        if access_token.is_none() || id_token.is_none() {
            // Self-heal: the refresh token alone is enough to get a fresh
            // access/id token. `expires_at = now` makes `ensure_valid_token`
            // refresh immediately; the refreshed set is then persisted as v2.
            log::warn!(
                "token store: process={} store=legacy self-heal: refresh_token present but access/id missing (present=[{}] missing=[{}]) tokens_json_mtime={} expires_at={}",
                process,
                present_names,
                missing_names,
                mtime,
                expires_at
            );
            return Ok(Some(TokenSet {
                access_token: access_token.unwrap_or_default(),
                id_token: id_token.unwrap_or_default(),
                refresh_token,
                expires_at: Utc::now(),
                api_endpoint: meta.api_endpoint,
                person_id: meta.person_id,
                account_uuid: meta.account_uuid,
            }));
        }

        let token_set = TokenSet {
            access_token: access_token.unwrap_or_default(),
            id_token: id_token.unwrap_or_default(),
            refresh_token,
            expires_at: meta.expires_at,
            api_endpoint: meta.api_endpoint,
            person_id: meta.person_id,
            account_uuid: meta.account_uuid,
        };

        // Complete legacy set: migrate to one v2 entry, then remove the
        // legacy keys. Deletion only happens after the v2 write succeeded,
        // so an interrupted migration always leaves a readable layout.
        let secrets = SessionSecrets {
            access_token: token_set.access_token.clone(),
            id_token: token_set.id_token.clone(),
            refresh_token: token_set.refresh_token.clone(),
        };
        match serde_json::to_string(&secrets) {
            Ok(json) => match store.set(secure_store::USER_SESSION_V2, &json) {
                Ok(()) => {
                    log::info!(
                        "token store: process={} store=legacy migrated to v2 (present=[{}] missing=[{}]) tokens_json_mtime={} expires_at={}",
                        process,
                        present_names,
                        missing_names,
                        mtime,
                        expires_at
                    );
                    for key in LEGACY_TOKEN_KEYS {
                        if let Err(e) = store.delete(key) {
                            log::warn!(
                                "token store: process={} failed to delete legacy {} after v2 migration: {}",
                                process,
                                key,
                                e
                            );
                        }
                    }
                }
                Err(e) => log::error!(
                    "token store: process={} failed to store {} during migration: {} (legacy kept)",
                    process,
                    secure_store::USER_SESSION_V2,
                    e
                ),
            },
            Err(e) => log::error!(
                "token store: process={} failed to serialize {}: {} (legacy kept)",
                process,
                secure_store::USER_SESSION_V2,
                e
            ),
        }
        Ok(Some(token_set))
    }

    /// Load both halves. Returns `None` if no usable session exists.
    /// Prefer `load_detailed()` wherever logged-out vs unavailable matters.
    pub fn load(data_dir: &Path) -> Option<TokenSet> {
        Self::load_detailed(data_dir).ok().flatten()
    }

    /// Remove the metadata file and every keyring entry.
    fn clear(data_dir: &Path) {
        Self::clear_with(&OsSecretStore, data_dir);
    }

    /// Testable core of [`Self::clear`].
    fn clear_with(store: &dyn SecretStore, data_dir: &Path) {
        let _ = std::fs::remove_file(data_dir.join("tokens.json"));
        for key in std::iter::once(secure_store::USER_SESSION_V2).chain(LEGACY_TOKEN_KEYS) {
            if let Err(e) = store.delete(key) {
                log::warn!("token store: failed to delete {} during clear: {}", key, e);
            }
        }
    }
}

/// Legacy on-disk format (pre-secure-storage): the full `TokenSet`, tokens
/// included, was serialized directly to `tokens.json`. Used only for migration.
#[derive(Debug, Deserialize)]
struct LegacyTokenSet {
    access_token: String,
    id_token: String,
    refresh_token: String,
    expires_at: DateTime<Utc>,
    api_endpoint: String,
    person_id: Option<i64>,
    account_uuid: Option<String>,
}

impl From<LegacyTokenSet> for TokenSet {
    fn from(l: LegacyTokenSet) -> Self {
        Self {
            access_token: l.access_token,
            id_token: l.id_token,
            refresh_token: l.refresh_token,
            expires_at: l.expires_at,
            api_endpoint: l.api_endpoint,
            person_id: l.person_id,
            account_uuid: l.account_uuid,
        }
    }
}

/// Migrate a pre-secure-storage `tokens.json` (full `TokenSet` inline) into the
/// split layout: move the secrets into the keyring, leave only metadata behind.
///
/// Detection is explicit (presence of a token field) because serde ignores
/// unknown fields, so a legacy file would otherwise also parse as metadata.
pub fn migrate_legacy_tokens(data_dir: &Path) -> Option<TokenSet> {
    migrate_legacy_tokens_with(&OsSecretStore, data_dir)
}

/// Testable core of [`migrate_legacy_tokens`]. `TokenSetPersistence::save`
/// now lands the secrets in the single v2 keyring entry.
fn migrate_legacy_tokens_with(store: &dyn SecretStore, data_dir: &Path) -> Option<TokenSet> {
    let path = data_dir.join("tokens.json");
    let raw = std::fs::read_to_string(&path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let has_legacy_token = value
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false)
        || value
            .get("refresh_token")
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false);
    if !has_legacy_token {
        return None;
    }
    let legacy: LegacyTokenSet = serde_json::from_value(value).ok()?;
    let ts: TokenSet = legacy.into();
    TokenSetPersistence::save_with(store, data_dir, &ts);
    Some(ts)
}

/// A lightweight, cheaply-cloneable snapshot of what's needed to make an
/// authenticated request. Obtained via `MagisterClient::request_context()`,
/// which is the ONLY part that needs `&mut self` (and therefore the client
/// lock) — once you have a `RequestContext`, the actual HTTP request can
/// happen without holding the lock at all.
///
/// Why this exists: every command currently does `client.lock().await` then
/// keeps that lock for its ENTIRE request, including the network
/// round-trip. Since `SharedClient` is one mutex shared by the whole app,
/// this means any two commands invoked concurrently (e.g. the dashboard's
/// five parallel fetches) serialize on the network I/O itself, not just on
/// the cheap "is my token still valid" check — defeating the point of
/// firing them in parallel from the frontend.
///
/// `reqwest::Client` is cheap to clone (it's an `Arc` internally around the
/// connection pool — this is documented, intended usage, not a workaround),
/// so cloning it plus the current token/endpoint costs nothing meaningful
/// and lets the request happen fully unlocked.
///
/// This exact pattern (clone http+token, drop the lock, then fan out
/// requests) already exists and works in `get_bulk_grade_extra_info` (see
/// commands/grades.rs) — this just formalizes it as a reusable primitive
/// instead of a one-off.
///
/// Deliberately scoped to GET only, and deliberately NOT used for the
/// OAuth login flow or any write (POST/PUT/PATCH/DELETE), which all still
/// use the original, fully-serialized `&mut self` methods unchanged.
/// Command handlers should prefer `get_with_shared()` /
/// `get_bytes_with_shared()`, which snapshot a context and add one
/// forced-refresh-and-retry on a stale-token 401.
#[derive(Clone)]
pub struct RequestContext {
    http: reqwest::Client,
    access_token: String,
    api_endpoint: String,
}

impl RequestContext {
    fn build_url(&self, path: &str) -> String {
        if path.starts_with("http") {
            path.to_string()
        } else {
            format!(
                "{}/{}",
                self.api_endpoint.trim_end_matches('/'),
                path.trim_start_matches('/')
            )
        }
    }
}

/// Highest exponent used by the 429 exponential floor: 2^5 = 32 s.
const RATE_LIMIT_MAX_BACKOFF_EXPONENT: u32 = 5;

/// Shared 429 backoff. The delay is the *maximum* of the best available hint
/// and an exponential floor, so a missing/stale hint can never turn a retry
/// into an instant re-send:
///
/// - Hint: the `Retry-After` response header (seconds) wins over
///   `secondsLeft` in the Magister JSON body
///   (`{"message":"Rate limit reached. Reset in 4 seconds.","secondsLeft":4}`).
///   Zero hints are ignored — Magister counts `secondsLeft` down while we are
///   still handling the previous response and then sends `0`, which used to
///   produce `retrying in 0ns` and a burned retry (E3a).
/// - Floor: 1, 2, 4, 8, 16, 32 s for attempts 1..=6 (then 32 s).
/// - A positive hint may only make the wait longer, never shorter than the
///   floor.
/// - ±25 % jitter avoids lockstep retries by concurrent callers; the final
///   delay is clamped to at least 1 s.
/// - The pre-jitter base is capped at `max_wait_secs` (10 s foreground, 30 s
///   background), so jitter can add at most 25 % on top of that cap.
pub fn rate_limit_delay(
    attempt: u32,
    retry_after_secs: Option<u64>,
    body_seconds_left: Option<u64>,
    max_wait_secs: u64,
) -> std::time::Duration {
    let cap_secs = max_wait_secs.max(1);
    let hint_secs = retry_after_secs
        .filter(|secs| *secs > 0)
        .or_else(|| body_seconds_left.filter(|secs| *secs > 0));
    let exponent = attempt
        .saturating_sub(1)
        .min(RATE_LIMIT_MAX_BACKOFF_EXPONENT);
    let floor_secs = (1u64 << exponent).min(cap_secs);
    let base_secs = hint_secs
        .map(|hint| hint.max(floor_secs))
        .unwrap_or(floor_secs)
        .min(cap_secs);
    let jittered_ms = (apply_jitter_secs(base_secs) * 1000.0).round() as u64;
    std::time::Duration::from_millis(jittered_ms.max(1000))
}

fn apply_jitter_secs(base_secs: u64) -> f64 {
    use rand::RngExt;
    let mut rng = rand::rng();
    let factor: f64 = rng.random_range(0.75..=1.25);
    (base_secs as f64) * factor
}

/// Parse `secondsLeft` from a 429 JSON body. Returns `None` when the body is
/// not JSON or carries no such field.
pub fn parse_seconds_left(body: &str) -> Option<u64> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()?
        .get("secondsLeft")
        .and_then(|v| v.as_u64())
}

/// Parse a `Retry-After` header value (delta-seconds). HTTP-date form is not
/// supported — returns `None` for it so the caller falls through to the body.
pub fn parse_retry_after(value: Option<&reqwest::header::HeaderValue>) -> Option<u64> {
    value?.to_str().ok()?.trim().parse::<u64>().ok()
}

/// Retry policy for Magister API 429 responses.
///
/// `max_attempts` counts retries *after* the first request (the same meaning
/// the old `MAX_RATE_LIMIT_RETRIES = 3` had). `max_wait_secs` is the cap on the
/// pre-jitter backoff base, see [`rate_limit_delay`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    /// Number of 429 retries after the initial request, per call site.
    pub max_attempts: u32,
    /// Cap for a single backoff wait, in seconds.
    pub max_wait_secs: u64,
}

impl RetryPolicy {
    /// UI requests: fail relatively fast so a visible page is not stuck for
    /// minutes; 3 retries, at most 10 s per wait (the pre-E3a behavior).
    pub const FOREGROUND: Self = Self {
        max_attempts: 3,
        max_wait_secs: 10,
    };

    /// Background/offline work (the Android `:sync` process, offline
    /// prefetch): it can afford to ride out a Magister rate-limit window;
    /// 5 retries, at most 30 s per wait.
    pub const BACKGROUND: Self = Self {
        max_attempts: 5,
        max_wait_secs: 30,
    };
}

/// Max concurrent in-flight Magister API calls per process. The dashboard and
/// offline sync already fan out a handful of requests; 3 keeps that burst
/// below the point where Magister starts answering 429, without serializing
/// the UI.
const MAGISTER_MAX_CONCURRENT_REQUESTS: usize = 3;

/// Process-local Magister request governor: a concurrency cap plus one shared
/// "cool down until" deadline. A 429 on any request therefore pauses *all*
/// Magister API sends in this process instead of every caller retrying on its
/// own, which is what turned one rate-limit window into a retry storm.
///
/// The UI process and the Android `:sync` process each have their own
/// instance; that is fine, they are separate Magister clients anyway.
struct MagisterLimiter {
    permits: Arc<tokio::sync::Semaphore>,
    cooldown_until: std::sync::Mutex<Option<std::time::Instant>>,
}

impl MagisterLimiter {
    fn new(max_concurrent: usize) -> Self {
        Self {
            permits: Arc::new(tokio::sync::Semaphore::new(max_concurrent)),
            cooldown_until: std::sync::Mutex::new(None),
        }
    }

    /// Remaining cooldown at `now`, or `None` when there is no active one.
    fn cooldown_remaining_at(&self, now: std::time::Instant) -> Option<std::time::Duration> {
        let until = *self
            .cooldown_until
            .lock()
            .expect("Magister limiter cooldown mutex poisoned");
        until
            .and_then(|deadline| deadline.checked_duration_since(now))
            // At the exact deadline `checked_duration_since` yields `Some(0)`;
            // treat that as expired so `wait_for_cooldown` cannot spin on a
            // zero-length sleep.
            .filter(|remaining| !remaining.is_zero())
    }

    /// Extend the cooldown to at least `now + delay`. Never shrinks it: the
    /// longest wait any caller was told to honour wins.
    fn note_429_at(&self, now: std::time::Instant, delay: std::time::Duration) {
        let deadline = now + delay;
        let mut until = self
            .cooldown_until
            .lock()
            .expect("Magister limiter cooldown mutex poisoned");
        *until = Some(match *until {
            Some(existing) => existing.max(deadline),
            None => deadline,
        });
    }

    fn note_429(&self, delay: std::time::Duration) {
        self.note_429_at(std::time::Instant::now(), delay);
    }

    /// Sleep out the shared cooldown. Does not hold a permit, so waiting
    /// callers never block requests that are allowed to run.
    async fn wait_for_cooldown(&self) {
        loop {
            let Some(remaining) = self.cooldown_remaining_at(std::time::Instant::now()) else {
                return;
            };
            tokio::time::sleep(remaining).await;
        }
    }

    /// Wait for the shared cooldown, then take one of the concurrency permits.
    ///
    /// The caller must hold the permit only around the actual HTTP send and
    /// drop it before sleeping on a retry. The cooldown is checked again after
    /// acquiring: a request that queued for a permit while another caller hit
    /// a 429 must not slip out during the new cooldown.
    async fn acquire(&self) -> tokio::sync::OwnedSemaphorePermit {
        loop {
            self.wait_for_cooldown().await;
            let permit = Arc::clone(&self.permits)
                .acquire_owned()
                .await
                .expect("Magister limiter semaphore is never closed");
            if self
                .cooldown_remaining_at(std::time::Instant::now())
                .is_none()
            {
                return permit;
            }
            drop(permit);
        }
    }
}

fn magister_limiter() -> &'static MagisterLimiter {
    static LIMITER: std::sync::OnceLock<MagisterLimiter> = std::sync::OnceLock::new();
    LIMITER.get_or_init(|| MagisterLimiter::new(MAGISTER_MAX_CONCURRENT_REQUESTS))
}

/// Wait until the process-wide Magister cooldown has passed, without taking a
/// concurrency permit. The lock-free GET entry points call this *before*
/// locking the client, so a cooldown never queues behind a write that holds
/// the client mutex.
async fn wait_for_magister_cooldown() {
    magister_limiter().wait_for_cooldown().await;
}

/// Wait for the cooldown and take a permit immediately before a Magister API
/// send. Drop the permit before parsing a body that may be slow, before any
/// retry sleep, and never hold it across OAuth/token refreshes.
async fn before_magister_request() -> tokio::sync::OwnedSemaphorePermit {
    magister_limiter().acquire().await
}

/// Record a 429 as a process-wide cooldown, so concurrent requests pause
/// instead of each retrying independently. Never shrinks an existing cooldown.
fn note_magister_429(delay: std::time::Duration) {
    magister_limiter().note_429(delay);
}

/// Make an authenticated GET request using a pre-fetched `RequestContext`,
/// without holding the client lock. This is the parallel-safe counterpart
/// to `MagisterClient::get()` — same URL-building, 429-retry, and
/// error-handling logic, just operating on cloned values instead of
/// `&mut self`.
///
/// Uses [`RetryPolicy::FOREGROUND`] (3 retries, 10 s cap). Background call
/// sites — the Android `:sync` steps in `jni.rs` — should call
/// [`get_with_context_with_policy`] with [`RetryPolicy::BACKGROUND`]
/// (5 retries, 30 s cap) instead; see the E3a follow-up note there.
///
/// 401 handling: a 401 whose body shows the access token itself expired
/// returns `ClientError::TokenExpiredRetryable` (use `get_with_shared()`,
/// which refreshes and retries once); any other 401 returns
/// `ClientError::Unauthorized`. Prefer `get_with_shared()` over calling
/// this directly — a raw `TokenExpiredRetryable` must never reach the
/// frontend.
pub async fn get_with_context(
    ctx: &RequestContext,
    path: &str,
) -> Result<serde_json::Value, ClientError> {
    get_with_context_with_policy(ctx, path, RetryPolicy::FOREGROUND).await
}

/// [`get_with_context`] with an explicit 429 retry policy.
///
/// Every attempt waits for the shared cooldown and takes a limiter permit
/// immediately before the send; the permit is released before the retry sleep
/// so one caller's backoff never occupies a concurrency slot another request
/// could use.
pub async fn get_with_context_with_policy(
    ctx: &RequestContext,
    path: &str,
    policy: RetryPolicy,
) -> Result<serde_json::Value, ClientError> {
    let url = ctx.build_url(path);

    let mut attempt = 0;
    loop {
        let permit = before_magister_request().await;
        let resp = ctx
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", ctx.access_token))
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;
        // Only the HTTP send holds a concurrency slot; body parsing, cooldown
        // waits and retry sleeps happen without it.
        drop(permit);

        if resp.status().as_u16() == 401 {
            let text = resp.text().await.unwrap_or_default();
            if MagisterClient::is_expired_token_body(&text) {
                return Err(ClientError::TokenExpiredRetryable(text));
            }
            return Err(ClientError::Unauthorized(text));
        }

        if resp.status().as_u16() == 429 {
            if attempt < policy.max_attempts {
                attempt += 1;
                let retry_after =
                    parse_retry_after(resp.headers().get(reqwest::header::RETRY_AFTER));
                let body = resp.text().await.unwrap_or_default();
                let backoff = rate_limit_delay(
                    attempt,
                    retry_after,
                    parse_seconds_left(&body),
                    policy.max_wait_secs,
                );
                // Pause every Magister request in this process, not just this
                // one: otherwise concurrent callers each burn their own retry.
                note_magister_429(backoff);
                log::warn!(
                    "API rate limited (GET {}), retrying in {:?} (attempt {}/{})",
                    url,
                    backoff,
                    attempt,
                    policy.max_attempts
                );
                tokio::time::sleep(backoff).await;
                continue;
            }
            return Err(ClientError::RateLimited);
        }

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (GET, unlocked): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }

        return resp
            .json()
            .await
            .map_err(|e| ClientError::ParseFailed(e.to_string()));
    }
}

/// Byte-returning counterpart to `get_with_context()` — same rationale,
/// same 429 retry/cooldown behavior (it used to fail this one on the first
/// 429). A 401 with an expired-token body returns
/// `ClientError::TokenExpiredRetryable` (see `get_bytes_with_shared()`).
/// Used for e.g. the profile picture fetch.
pub async fn get_bytes_with_context(
    ctx: &RequestContext,
    path: &str,
) -> Result<Option<Vec<u8>>, ClientError> {
    get_bytes_with_context_with_policy(ctx, path, RetryPolicy::FOREGROUND).await
}

/// [`get_bytes_with_context`] with an explicit 429 retry policy (background
/// sync sites may pass [`RetryPolicy::BACKGROUND`]).
pub async fn get_bytes_with_context_with_policy(
    ctx: &RequestContext,
    path: &str,
    policy: RetryPolicy,
) -> Result<Option<Vec<u8>>, ClientError> {
    let url = ctx.build_url(path);

    let mut attempt = 0;
    loop {
        let permit = before_magister_request().await;
        let resp = ctx
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", ctx.access_token))
            .send()
            .await
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;
        drop(permit);

        if resp.status().as_u16() == 401 {
            let text = resp.text().await.unwrap_or_default();
            if MagisterClient::is_expired_token_body(&text) {
                return Err(ClientError::TokenExpiredRetryable(text));
            }
            return Err(ClientError::Unauthorized(text));
        }

        if resp.status().as_u16() == 404 {
            return Ok(None);
        }

        if resp.status().as_u16() == 429 {
            if attempt < policy.max_attempts {
                attempt += 1;
                let retry_after =
                    parse_retry_after(resp.headers().get(reqwest::header::RETRY_AFTER));
                let body = resp.text().await.unwrap_or_default();
                let backoff = rate_limit_delay(
                    attempt,
                    retry_after,
                    parse_seconds_left(&body),
                    policy.max_wait_secs,
                );
                note_magister_429(backoff);
                log::warn!(
                    "API rate limited (BYTES GET {}), retrying in {:?} (attempt {}/{})",
                    url,
                    backoff,
                    attempt,
                    policy.max_attempts
                );
                tokio::time::sleep(backoff).await;
                continue;
            }
            return Err(ClientError::RateLimited);
        }

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (BYTES, unlocked): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }

        return Ok(Some(
            resp.bytes()
                .await
                .map_err(|e| ClientError::ParseFailed(e.to_string()))?
                .to_vec(),
        ));
    }
}

/// Mark the in-memory token expired and run a full refresh+persist cycle.
/// Used by the shared retry helpers after a `TokenExpiredRetryable`.
///
/// Only actually forces a refresh if `stale_access_token` — the token that
/// 401'd for *this specific caller* — is still the live one. Without this
/// guard, N concurrent callers that all 401 on the same expired access
/// token (e.g. Dashboard.svelte's resume-time fan-out) each queue up on
/// `client.lock()` and each unconditionally force *another* live
/// refresh_token grant after the previous one already fixed it — burning
/// the refresh token N times in a row for one real expiry. See
/// FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md for the full writeup and a runnable
/// proof (before/after call counts).
async fn force_refresh(client: &SharedClient, stale_access_token: &str) -> Result<(), ClientError> {
    let mut c = client.lock().await;
    let still_current = c
        .token_set
        .as_ref()
        .map(|ts| ts.access_token == stale_access_token)
        .unwrap_or(false);
    if !still_current {
        log::info!("force_refresh: token already refreshed by a concurrent caller, skipping duplicate refresh");
        return Ok(());
    }
    if let Some(ts) = c.token_set.as_mut() {
        ts.expires_at = Utc::now();
    }
    if let Err(e) = c.ensure_valid_token().await {
        log::warn!("force_refresh: ensure_valid_token failed: {}", e);
        return Err(e);
    }
    Ok(())
}

/// Lock-free GET with one forced-refresh-and-retry on an expired-token
/// 401 — the race `get_with_context()` alone cannot recover from (no lock
/// to write a refreshed token back). This is the fix for the recurring
/// `Unauthorized: SecurityToken Expired` errors: the server can expire or
/// revoke the access token before the local `expires_at` (clock skew,
/// short `expires_in`, Doze-delayed Android sync), in which case
/// `request_context()` hands out a stale token and the first attempt 401s.
///
/// Behavior: snapshot a context (short lock) → fetch unlocked → on
/// `TokenExpiredRetryable`, force a refresh (reuses the cross-process
/// refresh file-lock in `ensure_valid_token`, so UI and background sync
/// still can't burn each other's rotated refresh token) and retry once
/// with a fresh context. Any other error — including a second expired
/// 401, which is mapped to plain `Unauthorized` — propagates unchanged,
/// so the frontend never sees the internal retryable variant.
pub async fn get_with_shared(
    client: &SharedClient,
    path: &str,
) -> Result<serde_json::Value, ClientError> {
    // A 429 on another request starts a process-wide cooldown. Wait it out
    // before taking the client lock, otherwise this request queues behind a
    // write (or token refresh) for the whole cooldown just to read a token.
    wait_for_magister_cooldown().await;
    let ctx = {
        let mut c = client.lock().await;
        c.request_context().await?
    };
    match get_with_context(&ctx, path).await {
        Err(ClientError::TokenExpiredRetryable(body)) => {
            log::info!(
                "401 expired-token on shared GET {}, forcing refresh and retrying once",
                path
            );
            force_refresh(client, &ctx.access_token).await?;
            let ctx = {
                let mut c = client.lock().await;
                c.request_context().await?
            };
            get_with_context(&ctx, path).await.map_err(|e| match e {
                ClientError::TokenExpiredRetryable(b) => ClientError::Unauthorized(b),
                other => other,
            })
        }
        other => other,
    }
}

/// Byte-returning counterpart to `get_with_shared()` — same
/// forced-refresh-and-retry contract. Used for e.g. the profile picture.
pub async fn get_bytes_with_shared(
    client: &SharedClient,
    path: &str,
) -> Result<Option<Vec<u8>>, ClientError> {
    // See get_with_shared(): do not queue behind the client mutex while a
    // shared 429 cooldown is running.
    wait_for_magister_cooldown().await;
    let ctx = {
        let mut c = client.lock().await;
        c.request_context().await?
    };
    match get_bytes_with_context(&ctx, path).await {
        Err(ClientError::TokenExpiredRetryable(body)) => {
            log::info!(
                "401 expired-token on shared BYTES GET {}, forcing refresh and retrying once",
                path
            );
            force_refresh(client, &ctx.access_token).await?;
            let ctx = {
                let mut c = client.lock().await;
                c.request_context().await?
            };
            get_bytes_with_context(&ctx, path)
                .await
                .map_err(|e| match e {
                    ClientError::TokenExpiredRetryable(b) => ClientError::Unauthorized(b),
                    other => other,
                })
        }
        other => other,
    }
}

/// Refresh-grant call honoring the test-only endpoint override.
/// Production always passes `None` (real Magister URL); tests pass
/// `Some(mock_url)` to exercise rejection handling without network access.
/// This is the seam FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md asked for so the
/// refresh-storm/rejection fixes are covered by real regression tests.
async fn refresh_grant(
    refresh_token: &str,
    url_override: Option<&str>,
) -> Result<TokenResponse, crate::auth::AuthError> {
    match url_override {
        Some(url) => AuthFlow::refresh_token_with_url(refresh_token, url).await,
        None => AuthFlow::refresh_token(refresh_token).await,
    }
}

impl MagisterClient {
    pub fn new() -> Self {
        Self {
            http: crate::tls::client_builder()
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .unwrap_or_else(|_| crate::tls::new_client()),
            token_set: None,
            auth_flow: None,
            app_handle: None,
            data_dir: None,
            token_endpoint_override: None,
        }
    }

    pub fn set_app_handle(&mut self, handle: tauri::AppHandle) {
        self.app_handle = Some(handle);
    }

    /// For callers with no `AppHandle` (the background SyncWorker's isolated
    /// client) that still need `ensure_valid_token` to know where the on-disk
    /// token store lives — for the cross-process refresh lock and reload.
    #[allow(dead_code)]
    pub fn set_data_dir(&mut self, dir: PathBuf) {
        self.data_dir = Some(dir);
    }

    /// Build the full request URL from a path or absolute URL. Shared by all
    /// verb methods so URL construction lives in exactly one place.
    fn build_url(api_endpoint: &str, path: &str) -> String {
        if path.starts_with("http") {
            path.to_string()
        } else {
            format!(
                "{}/{}",
                api_endpoint.trim_end_matches('/'),
                path.trim_start_matches('/')
            )
        }
    }

    /// Send a request, retrying on 429 (rate limited) with the
    /// [`RetryPolicy::FOREGROUND`] policy before giving up. Any other status is
    /// returned as-is for the caller to handle. Shared by the verb methods that
    /// already performed this retry, so the backoff behavior lives in exactly
    /// one place.
    ///
    /// The limiter permit is taken immediately before the send and dropped
    /// right after it, never across the retry sleep. Writes still hold the
    /// client mutex (they are `&mut self`), so this must not wait on anything
    /// unnecessary while holding it; the cooldown wait inside
    /// `before_magister_request` is the price of not stacking another burst on
    /// a host that just said 429.
    async fn send_with_retry(
        &self,
        method: &str,
        url: &str,
        req_builder_fn: impl Fn() -> reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, ClientError> {
        let policy = RetryPolicy::FOREGROUND;
        let mut attempt = 0;
        loop {
            let permit = before_magister_request().await;
            let resp = req_builder_fn()
                .send()
                .await
                .map_err(|e| ClientError::RequestFailed(e.to_string()))?;
            drop(permit);

            if resp.status().as_u16() == 429 {
                if attempt < policy.max_attempts {
                    attempt += 1;
                    let retry_after =
                        parse_retry_after(resp.headers().get(reqwest::header::RETRY_AFTER));
                    let body = resp.text().await.unwrap_or_default();
                    let backoff = rate_limit_delay(
                        attempt,
                        retry_after,
                        parse_seconds_left(&body),
                        policy.max_wait_secs,
                    );
                    note_magister_429(backoff);
                    log::warn!(
                        "API rate limited ({} {}), retrying in {:?} (attempt {}/{})",
                        method,
                        url,
                        backoff,
                        attempt,
                        policy.max_attempts
                    );
                    tokio::time::sleep(backoff).await;
                    continue;
                }
                return Err(ClientError::RateLimited);
            }

            return Ok(resp);
        }
    }

    /// Load tokens from secure storage if available.
    #[allow(dead_code)]
    pub fn load_tokens(&mut self, app_handle: &tauri::AppHandle) {
        if let Ok(path) = app_handle.path_resolver_data_dir() {
            if let Some(token_set) = TokenSetPersistence::load(&path) {
                self.token_set = Some(token_set);
            } else if let Some(token_set) = migrate_legacy_tokens(&path) {
                self.token_set = Some(token_set);
            }
        }
    }

    /// Remove all persisted token data (metadata file + keyring entries).
    pub fn clear_persisted_tokens(&self, app_handle: &tauri::AppHandle) {
        if let Ok(path) = app_handle.path_resolver_data_dir() {
            TokenSetPersistence::clear(&path);
        }
    }

    /// Acquire an OS-level exclusive lock on a lock file inside `dir`,
    /// blocking until it's available. This is what actually serializes the
    /// token-refresh critical section (see `ensure_valid_token`) across
    /// every process touching this data dir — the foreground app and the
    /// background SyncWorker each keep their own independent
    /// `MagisterClient`, with no other coordination between them.
    ///
    /// The lock is released automatically when the returned `File` is
    /// dropped, including if the holding process crashes mid-refresh
    /// without a chance to clean up — so a wedged process can never
    /// permanently block someone else's login.
    ///
    /// The blocking wait runs on a dedicated blocking-thread-pool thread
    /// via `spawn_blocking`, not the async worker calling this, so it can't
    /// stall unrelated app work while it waits.
    ///
    /// Returns `None` (fail-open, not fail-closed) if the lock can't be
    /// acquired for any reason — a broken lock file should never be able to
    /// block login/refresh entirely, only lose the extra cross-process
    /// protection for that one call.
    async fn acquire_refresh_lock(dir: &Path) -> Option<std::fs::File> {
        let dir = dir.to_path_buf();
        let fut = tokio::task::spawn_blocking(move || {
            let _ = std::fs::create_dir_all(&dir);
            let file = std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .open(dir.join("token_refresh.lock"))
                .ok()?;
            // fs4's flock-based advisory lock (well-tested on Android/Linux).
            // fs4 1.x renamed `lock_exclusive` to `lock` and moved the trait
            // to the crate root. UFCS is required: std::fs::File has an
            // inherent `lock` method (recently stabilized) that would
            // otherwise shadow the trait method, silently keeping the old
            // behavior.
            fs4::FileExt::lock(&file).ok()?;
            Some(file)
        });
        // 5s was too tight: AuthFlow::refresh_token() has no internal
        // timeout and no retry/backoff of its own, so under the exact
        // conditions this lock exists to protect against — a slow or
        // rate-limited connection — a *legitimate* holder can easily still
        // be mid-refresh past 5s. When that happens the waiter gives up,
        // fails open, and races the holder directly on /connect/token with
        // the same (about-to-be-rotated) refresh token: the loser gets a
        // genuine invalid_grant and the user is logged out for real. Raised
        // to 30s so we wait out realistic slow-network refreshes instead of
        // racing them. See FRIDAY_AUTH_LOGOUT_DIAGNOSIS.md.
        match tokio::time::timeout(std::time::Duration::from_secs(30), fut).await {
            Ok(Ok(Some(file))) => Some(file),
            Ok(Ok(None)) => {
                log::warn!("acquire_refresh_lock: failed to open/lock token_refresh.lock (not a timeout), proceeding without lock (fail-open)");
                None
            }
            Ok(Err(e)) => {
                log::warn!("acquire_refresh_lock: spawn_blocking join error ({:?}), proceeding without lock (fail-open)", e);
                None
            }
            Err(_) => {
                log::warn!(
                    "acquire_refresh_lock timeout after 30s, proceeding without lock (fail-open)"
                );
                None
            }
        }
    }

    /// Ensure the access token is valid, refreshing if needed, and return the
    /// validated token so callers don't have to re-fetch it via a separate
    /// (fallible) `unwrap()`.
    pub async fn ensure_valid_token(&mut self) -> Result<TokenSet, ClientError> {
        let is_expired = match self.token_set.as_ref() {
            Some(ts) => ts.is_expired(),
            None => return Err(ClientError::NotAuthenticated),
        };

        if !is_expired {
            return Ok(self.token_set.clone().expect("checked Some above"));
        }

        let data_dir = self.data_dir.clone().or_else(|| {
            self.app_handle
                .as_ref()
                .and_then(|h| h.path_resolver_data_dir().ok())
        });

        // Cross-instance guard: the UI app and the background SyncWorker
        // each keep their own independent MagisterClient, both reading and
        // writing the same on-disk tokens with no coordination. Without
        // this, both can see the token as expired at the same moment and
        // both call refresh_token() with the same refresh token — if
        // Magister rotates refresh tokens (single-use, standard practice),
        // whichever call loses gets rejected, which looks to the user like
        // being logged out for no reason.
        let _lock = match data_dir.as_deref() {
            Some(dir) => Self::acquire_refresh_lock(dir).await,
            None => None,
        };

        // Someone else may have already refreshed (and saved) while we
        // waited for the lock — reload from disk before assuming we still
        // need to hit the network ourselves.
        //
        // Bug fix: this must only short-circuit when the disk copy is
        // actually a *different* token than the one we already hold, i.e.
        // someone else really did refresh it. Comparing purely on
        // `is_expired()` (local clock math) is not enough: when we get here
        // via `force_refresh()` after a server-side 401 "SecurityToken
        // Expired" (the server rejected the token *before* our locally
        // computed `expires_at`, e.g. clock skew or a Doze-delayed request
        // that was queued while the token was still locally "valid"), the
        // on-disk copy is identical to the one that just failed and its
        // locally-computed expiry still says "fine". Returning it here
        // means the caller retries with the exact same already-rejected
        // token, guaranteed to 401 again — which then gets surfaced to the
        // user as a terminal "Unauthorized: SecurityToken Expired" instead
        // of actually being refreshed.
        let previous_access_token = self.token_set.as_ref().map(|ts| ts.access_token.clone());
        if let Some(dir) = data_dir.as_deref() {
            if let Some(fresh) = TokenSetPersistence::load(dir) {
                let still_expired = fresh.is_expired();
                let already_refreshed_elsewhere =
                    previous_access_token.as_deref() != Some(fresh.access_token.as_str());
                self.token_set = Some(fresh.clone());
                log::info!(
                    "ensure_valid_token: reload-from-disk check — disk_still_expired={}, token_changed_on_disk={}",
                    still_expired, already_refreshed_elsewhere
                );
                if !still_expired && already_refreshed_elsewhere {
                    log::info!("ensure_valid_token: using token already refreshed elsewhere, skipping network refresh");
                    return Ok(fresh);
                }
            }
        }

        let (refresh_token, api_endpoint, person_id, account_uuid) = {
            let ts = self
                .token_set
                .as_ref()
                .ok_or(ClientError::NotAuthenticated)?;
            (
                ts.refresh_token.clone(),
                ts.api_endpoint.clone(),
                ts.person_id,
                ts.account_uuid.clone(),
            )
        };

        log::info!("ensure_valid_token: calling refresh_token grant over the network");
        let url_override = self.token_endpoint_override.clone();
        let resp = match refresh_grant(&refresh_token, url_override.as_deref()).await {
            Ok(resp) => resp,
            Err(crate::auth::AuthError::TokenRefreshRejected { status, body }) => {
                let mapped = ClientError::TokenRefreshRejected(format!("{status}: {body}"));
                log::warn!("ensure_valid_token: refresh_token grant failed: {}", mapped);

                // Fix A: we might just have LOST a race against a
                // concurrent refresh (another caller, another process)
                // that used the same refresh_token and won. If disk now
                // holds a different, non-expired token, that's what
                // happened — adopt it instead of treating this as a dead
                // session. See FRIDAY_AUTH_LOGOUT_DIAGNOSIS_V2.md.
                if let Some(dir) = data_dir.as_deref() {
                    if let Some(fresh) = TokenSetPersistence::load(dir) {
                        if !fresh.is_expired()
                            && previous_access_token.as_deref() != Some(fresh.access_token.as_str())
                        {
                            log::info!("ensure_valid_token: rejected, but disk now has a fresher token from a concurrent refresh — adopting it instead of failing");
                            self.token_set = Some(fresh.clone());
                            return Ok(fresh);
                        }
                    }
                }

                // Fix B: confirmed dead, not a lost race. Stop holding a
                // token that will never work again — otherwise every
                // *other* caller (each of Dashboard's concurrent fetches,
                // spread over real time; restore_session; background
                // sync) independently retries this same dead token
                // against the network, forever, until the app happens to
                // background/resume. Clearing it here makes the very next
                // caller fail fast with NotAuthenticated instead of
                // another doomed round-trip.
                self.token_set = None;
                // Only the foreground app (the one holding an AppHandle) may
                // wipe the persisted session. The background sync client has
                // no AppHandle: a single rejected refresh there must never
                // log the user out — the next time the app is opened
                // `restore_session` re-checks and clears the store itself if
                // the session really is dead. Wiping from the background
                // process is how a stale/raced read turned into a silent
                // logout.
                if self.app_handle.is_some() {
                    if let Some(dir) = data_dir.as_deref() {
                        TokenSetPersistence::clear(dir);
                    }
                }
                return Err(mapped);
            }
            Err(e) => {
                let mapped = match e {
                    crate::auth::AuthError::RequestFailed(msg) => ClientError::RequestFailed(msg),
                    crate::auth::AuthError::TokenRefreshFailed(msg) => {
                        ClientError::TokenRefreshFailed(msg)
                    }
                    crate::auth::AuthError::ParseFailed(msg) => ClientError::ParseFailed(msg),
                    other => ClientError::TokenRefreshFailed(other.to_string()),
                };
                log::warn!("ensure_valid_token: refresh_token grant failed: {}", mapped);
                return Err(mapped);
            }
        };

        let mut new_token = TokenSet::from_response(&resp, &api_endpoint);
        new_token.person_id = person_id;
        new_token.account_uuid = account_uuid;

        // Keep the old refresh token if new one is not provided
        if new_token.refresh_token.is_empty() {
            new_token.refresh_token = refresh_token;
        }

        self.token_set = Some(new_token);

        // Bug #11 fix: persist immediately, don't leave the refreshed token
        // in memory only. Without this, a killed/restarted process falls back
        // to the stale on-disk token, which is also the likely cause of bug #12
        // (token stops working after backgrounding).
        if let Some(dir) = data_dir.as_deref() {
            if let Some(ts) = &self.token_set {
                TokenSetPersistence::save(dir, ts);
            }
        }

        if let Some(ts) = &self.token_set {
            log::info!(
                "ensure_valid_token: refresh succeeded, new token valid until {}",
                ts.expires_at
            );
        }

        self.token_set.clone().ok_or(ClientError::NotAuthenticated)

        // `_lock` drops here (end of scope), releasing the OS lock.
    }

    /// Ensure the token is valid (refreshing + persisting if needed — same
    /// call as always, still fully serialized under the client lock since
    /// it may mutate `token_set`), then return a cheap snapshot that can be
    /// used to make the actual HTTP request AFTER the caller drops the
    /// lock. See `RequestContext` (defined above this impl block) for the
    /// full rationale.
    pub async fn request_context(&mut self) -> Result<RequestContext, ClientError> {
        let token = self.ensure_valid_token().await?;
        Ok(RequestContext {
            http: self.http.clone(),
            access_token: token.access_token,
            api_endpoint: token.api_endpoint,
        })
    }

    /// Whether a 401 response body indicates the access token itself
    /// expired (as opposed to some other authorization failure) — the one
    /// case worth a forced-refresh-and-retry. Shared so every verb method
    /// recognizes the same server error text instead of each hand-rolling
    /// (and risking drifting on) the same string match.
    pub(crate) fn is_expired_token_body(text: &str) -> bool {
        text.contains("SecurityToken Expired") || text.contains("invalid_token")
    }

    /// Make an authenticated GET request to the Magister API.
    pub async fn get(&mut self, path: &str) -> Result<serde_json::Value, ClientError> {
        let token = self.ensure_valid_token().await?;
        let url = Self::build_url(&token.api_endpoint, path);

        // Retry on 429 (rate limited) with the background-safe exponential
        // backoff is handled by send_with_retry. Every other branch below
        // returns immediately; only the 429 case loops, up to
        // `RetryPolicy::FOREGROUND.max_attempts` times, before giving up.
        let resp = self
            .send_with_retry("GET", &url, || {
                self.http
                    .get(&url)
                    .header("Authorization", format!("Bearer {}", token.access_token))
                    .header("Accept", "application/json")
            })
            .await?;

        // Handle token expired mid-request
        if resp.status().as_u16() == 401 {
            let text = resp.text().await.unwrap_or_default();
            if Self::is_expired_token_body(&text) {
                if let Some(ts) = self.token_set.as_mut() {
                    ts.expires_at = Utc::now(); // Force refresh
                }
                let token = self.ensure_valid_token().await?;
                let resp = self
                    .http
                    .get(&url)
                    .header("Authorization", format!("Bearer {}", token.access_token))
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json")
                    .send()
                    .await
                    .map_err(|e| ClientError::RequestFailed(e.to_string()))?;

                return resp
                    .json()
                    .await
                    .map_err(|e| ClientError::ParseFailed(e.to_string()));
            }
            return Err(ClientError::Unauthorized(text));
        }

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (GET): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }

        resp.json()
            .await
            .map_err(|e| ClientError::ParseFailed(e.to_string()))
    }

    /// Make an authenticated GET request that returns raw bytes (for images).
    pub async fn get_bytes(&mut self, path: &str) -> Result<Option<Vec<u8>>, ClientError> {
        let token = self.ensure_valid_token().await?;
        let url = Self::build_url(&token.api_endpoint, path);

        let resp = self
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", token.access_token))
            .send()
            .await
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;

        if resp.status().as_u16() == 404 {
            return Ok(None);
        }

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (BYTES): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }

        Ok(Some(
            resp.bytes()
                .await
                .map_err(|e| ClientError::ParseFailed(e.to_string()))?
                .to_vec(),
        ))
    }

    /// Make an authenticated GET request and return bytes, content type and
    /// the final URL after redirects (callers enforce the same-host policy
    /// on it — see attachment_reader::validate_final_url).
    pub async fn get_bytes_with_content_type(
        &mut self,
        path: &str,
    ) -> Result<(Vec<u8>, String, String), ClientError> {
        let token = self.ensure_valid_token().await?;
        let url = Self::build_url(&token.api_endpoint, path);

        let resp = self
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", token.access_token))
            .send()
            .await
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();

        if resp.status().as_u16() == 404 {
            return Err(ClientError::ApiError(404, "Not Found".to_string()));
        }

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (BYTES): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }

        let final_url = resp.url().to_string();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| ClientError::ParseFailed(e.to_string()))?
            .to_vec();

        Ok((bytes, content_type, final_url))
    }

    /// Make an authenticated POST request.
    pub async fn post(
        &mut self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value, ClientError> {
        let token = self.ensure_valid_token().await?;
        let url = Self::build_url(&token.api_endpoint, path);

        // Same 429 retry treatment as get(), handled by send_with_retry. Also
        // preserves the small inconsistency fix: post() distinguishes 429 from
        // other errors (returning ClientError::RateLimited) instead of falling
        // into the generic ApiError branch.
        let resp = self
            .send_with_retry("POST", &url, || {
                self.http
                    .post(&url)
                    .header("Authorization", format!("Bearer {}", token.access_token))
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json")
                    .json(body)
            })
            .await?;

        // Same "token expired mid-request" recovery as get(): force a
        // refresh and retry once instead of surfacing a raw 401 for a race
        // the app can recover from silently.
        let resp = if resp.status().as_u16() == 401 {
            let text = resp.text().await.unwrap_or_default();
            if !Self::is_expired_token_body(&text) {
                return Err(ClientError::Unauthorized(text));
            }
            if let Some(ts) = self.token_set.as_mut() {
                ts.expires_at = Utc::now();
            }
            let token = self.ensure_valid_token().await?;
            self.http
                .post(&url)
                .header("Authorization", format!("Bearer {}", token.access_token))
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .json(body)
                .send()
                .await
                .map_err(|e| ClientError::RequestFailed(e.to_string()))?
        } else {
            resp
        };

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (POST): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }

        let text = resp.text().await.unwrap_or_default();
        return if text.is_empty() {
            Ok(serde_json::Value::Null)
        } else {
            serde_json::from_str(&text).map_err(|e| ClientError::ParseFailed(e.to_string()))
        };
    }

    /// Make an authenticated multipart POST — Magister's `/bestanden`
    /// attachment upload expects a form with a single `file` part. The token
    /// lifecycle matches `post` (429 retry via `send_with_retry`, one forced
    /// refresh-and-retry on an expired-token 401); the form is rebuilt for every
    /// attempt because reqwest consumes it.
    pub async fn post_multipart(
        &mut self,
        path: &str,
        file_name: &str,
        mime_type: &str,
        file_bytes: Vec<u8>,
    ) -> Result<serde_json::Value, ClientError> {
        let token = self.ensure_valid_token().await?;
        let url = Self::build_url(&token.api_endpoint, path);

        let build_form = || {
            let part = reqwest::multipart::Part::bytes(file_bytes.clone())
                .file_name(file_name.to_string());
            let part = part.mime_str(mime_type).unwrap_or_else(|_| {
                reqwest::multipart::Part::bytes(file_bytes.clone()).file_name(file_name.to_string())
            });
            reqwest::multipart::Form::new().part("file", part)
        };

        let resp = self
            .send_with_retry("POST", &url, || {
                self.http
                    .post(&url)
                    .header("Authorization", format!("Bearer {}", token.access_token))
                    .header("Accept", "application/json")
                    .multipart(build_form())
            })
            .await?;

        let resp = if resp.status().as_u16() == 401 {
            let text = resp.text().await.unwrap_or_default();
            if !Self::is_expired_token_body(&text) {
                return Err(ClientError::Unauthorized(text));
            }
            if let Some(ts) = self.token_set.as_mut() {
                ts.expires_at = Utc::now();
            }
            let token = self.ensure_valid_token().await?;
            self.http
                .post(&url)
                .header("Authorization", format!("Bearer {}", token.access_token))
                .header("Accept", "application/json")
                .multipart(build_form())
                .send()
                .await
                .map_err(|e| ClientError::RequestFailed(e.to_string()))?
        } else {
            resp
        };

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (POST multipart): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }

        let text = resp.text().await.unwrap_or_default();
        if text.is_empty() {
            Ok(serde_json::Value::Null)
        } else {
            serde_json::from_str(&text).map_err(|e| ClientError::ParseFailed(e.to_string()))
        }
    }

    /// Make an authenticated PUT request.
    pub async fn put(&mut self, path: &str, body: &serde_json::Value) -> Result<(), ClientError> {
        let token = self.ensure_valid_token().await?;
        let url = Self::build_url(&token.api_endpoint, path);

        let resp = self
            .http
            .put(&url)
            .header("Authorization", format!("Bearer {}", token.access_token))
            .header("Content-Type", "application/json")
            .json(body)
            .send()
            .await
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;

        // Same "token expired mid-request" recovery as get(): force a
        // refresh and retry once instead of surfacing a raw 401 for a race
        // the app can recover from silently.
        let resp = if resp.status().as_u16() == 401 {
            let text = resp.text().await.unwrap_or_default();
            if !Self::is_expired_token_body(&text) {
                return Err(ClientError::Unauthorized(text));
            }
            if let Some(ts) = self.token_set.as_mut() {
                ts.expires_at = Utc::now();
            }
            let token = self.ensure_valid_token().await?;
            self.http
                .put(&url)
                .header("Authorization", format!("Bearer {}", token.access_token))
                .header("Content-Type", "application/json")
                .json(body)
                .send()
                .await
                .map_err(|e| ClientError::RequestFailed(e.to_string()))?
        } else {
            resp
        };

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (PUT): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }
        Ok(())
    }

    /// Make an authenticated DELETE request.
    pub async fn delete(&mut self, path: &str) -> Result<(), ClientError> {
        self.delete_with_body(path, &serde_json::Value::Null).await
    }

    /// Make an authenticated DELETE request with a body.
    pub async fn delete_with_body(
        &mut self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<(), ClientError> {
        let token = self.ensure_valid_token().await?;
        let url = Self::build_url(&token.api_endpoint, path);

        let mut rb = self
            .http
            .delete(&url)
            .header("Authorization", format!("Bearer {}", token.access_token));

        if !body.is_null() {
            rb = rb.header("Content-Type", "application/json").json(body);
        }

        let resp = rb
            .send()
            .await
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;

        // Same "token expired mid-request" recovery as get(): force a
        // refresh and retry once instead of surfacing a raw 401 for a race
        // the app can recover from silently.
        let resp = if resp.status().as_u16() == 401 {
            let text = resp.text().await.unwrap_or_default();
            if !Self::is_expired_token_body(&text) {
                return Err(ClientError::Unauthorized(text));
            }
            if let Some(ts) = self.token_set.as_mut() {
                ts.expires_at = Utc::now();
            }
            let token = self.ensure_valid_token().await?;
            let mut rb = self
                .http
                .delete(&url)
                .header("Authorization", format!("Bearer {}", token.access_token));
            if !body.is_null() {
                rb = rb.header("Content-Type", "application/json").json(body);
            }
            rb.send()
                .await
                .map_err(|e| ClientError::RequestFailed(e.to_string()))?
        } else {
            resp
        };

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (DELETE): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }
        Ok(())
    }

    /// Make an authenticated PATCH request.
    pub async fn patch(&mut self, path: &str, body: &serde_json::Value) -> Result<(), ClientError> {
        let token = self.ensure_valid_token().await?;
        let url = Self::build_url(&token.api_endpoint, path);

        let resp = self
            .http
            .patch(&url)
            .header("Authorization", format!("Bearer {}", token.access_token))
            .header("Content-Type", "application/json")
            .json(body)
            .send()
            .await
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;

        // Same "token expired mid-request" recovery as get(): force a
        // refresh and retry once instead of surfacing a raw 401 for a race
        // the app can recover from silently.
        let resp = if resp.status().as_u16() == 401 {
            let text = resp.text().await.unwrap_or_default();
            if !Self::is_expired_token_body(&text) {
                return Err(ClientError::Unauthorized(text));
            }
            if let Some(ts) = self.token_set.as_mut() {
                ts.expires_at = Utc::now();
            }
            let token = self.ensure_valid_token().await?;
            self.http
                .patch(&url)
                .header("Authorization", format!("Bearer {}", token.access_token))
                .header("Content-Type", "application/json")
                .json(body)
                .send()
                .await
                .map_err(|e| ClientError::RequestFailed(e.to_string()))?
        } else {
            resp
        };

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "API Error (PATCH): URL={}, Status={}, Body={}",
                url,
                status,
                text
            );
            return Err(ClientError::ApiError(status, text));
        }
        Ok(())
    }

    /// Make an authenticated GET request, do NOT follow redirects, and return the Location header.
    pub async fn get_redirect_location(&mut self, path: &str) -> Result<String, ClientError> {
        let token = self.ensure_valid_token().await?;
        let url = Self::build_url(&token.api_endpoint, path);

        let no_redirect_client = crate::tls::client_builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;

        let resp = no_redirect_client
            .get(&url)
            .header("Authorization", format!("Bearer {}", token.access_token))
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;

        let status = resp.status().as_u16();

        if resp.status().is_redirection() {
            if let Some(loc) = resp.headers().get(reqwest::header::LOCATION) {
                return Ok(loc.to_str().unwrap_or_default().to_string());
            }
        }

        let text = resp.text().await.unwrap_or_default();

        if status >= 200 && status < 300 {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(loc) = json.get("location").and_then(|l| l.as_str()) {
                    return Ok(loc.to_string());
                }
            }
        }

        Err(ClientError::ApiError(status, text))
    }

    /// Fetch the file behind a *resolved* download URL (the `location` returned
    /// by `get_redirect_location`).
    ///
    /// Unlike `get_bytes` this only sends the Magister bearer token when the URL
    /// is on the Magister host (see `bearer_allowed_for`); the usual target, a
    /// pre-signed storage URL, must be fetched without an Authorization header.
    pub async fn get_resolved_bytes(&mut self, url: &str) -> Result<Vec<u8>, ClientError> {
        let token = self.ensure_valid_token().await?;
        let mut req = self.http.get(url);
        if bearer_allowed_for(&token.api_endpoint, url) {
            req = req.header("Authorization", format!("Bearer {}", token.access_token));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| ClientError::RequestFailed(e.to_string()))?;

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            log::error!(
                "Download failed: URL={}, Status={}, Body={}",
                redact_query(url),
                status,
                text.chars().take(300).collect::<String>()
            );
            return Err(ClientError::ApiError(status, text));
        }
        Ok(resp
            .bytes()
            .await
            .map_err(|e| ClientError::ParseFailed(e.to_string()))?
            .to_vec())
    }
}

/// True when `url` points at the same host as the Magister API — the only place
/// our bearer token may be sent. The "real" location of a downloaded file is
/// normally a pre-signed Azure Blob Storage URL; sending a Magister token there
/// makes Azure answer `401 InvalidAuthenticationInfo … Signature key not found`
/// (it tries to validate our JWT as one of its own), and leaks the token to a
/// third party besides.
pub fn bearer_allowed_for(api_endpoint: &str, url: &str) -> bool {
    let (Ok(api), Ok(target)) = (url::Url::parse(api_endpoint), url::Url::parse(url)) else {
        return false;
    };
    match (api.host_str(), target.host_str()) {
        (Some(a), Some(t)) => a.eq_ignore_ascii_case(t) && target.scheme() == api.scheme(),
        _ => false,
    }
}

/// `url` without its query string, for logging: pre-signed URLs carry a
/// signature in the query that must not end up in the log.
fn redact_query(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(mut u) => {
            u.set_query(None);
            u.set_fragment(None);
            u.to_string()
        }
        Err(_) => "<ongeldige url>".to_string(),
    }
}

/// Thread-safe wrapper for the MagisterClient.
pub type SharedClient = Arc<Mutex<MagisterClient>>;

#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    #[error("Not authenticated — please log in first")]
    NotAuthenticated,
    #[error("Token refresh failed: {0}")]
    TokenRefreshFailed(String),
    #[error("Token refresh rejected: {0}")]
    TokenRefreshRejected(String),
    #[error("HTTP request failed: {0}")]
    RequestFailed(String),
    #[error("Failed to parse response: {0}")]
    ParseFailed(String),
    #[error("Unauthorized: {0}")]
    Unauthorized(String),
    /// A 401 whose body shows the access token itself expired
    /// (`SecurityToken Expired` / `invalid_token`) on the lock-free read
    /// path (`get_with_context` / `get_bytes_with_context`). The fetcher
    /// cannot refresh (no lock), so this bubbles to `get_with_shared` /
    /// `get_bytes_with_shared`, which force a refresh and retry once, then
    /// map a second failure to plain `Unauthorized`. This variant must
    /// never reach the frontend — its display string is intentionally
    /// identical to `Unauthorized` as a backstop.
    #[error("Unauthorized: {0}")]
    TokenExpiredRetryable(String),
    #[error("Rate limited — please wait")]
    RateLimited,
    #[error("API error ({0}): {1}")]
    ApiError(u16, String),
}

impl ClientError {
    /// True when the server explicitly rejected the grant (e.g. 400
    /// `invalid_grant` — refresh token is dead). Callers must wipe the
    /// stored session on this, but must NOT wipe on transient failures.
    pub fn is_rejected(&self) -> bool {
        matches!(
            self,
            ClientError::TokenRefreshRejected(_) | ClientError::NotAuthenticated
        )
    }

    /// True for a transient/retriable refresh failure (no network, timeout,
    /// 5xx, parse failure, 408/429). Tokens must be kept.
    #[allow(dead_code)]
    pub fn is_transient_refresh_failure(&self) -> bool {
        matches!(
            self,
            ClientError::TokenRefreshFailed(_)
                | ClientError::RequestFailed(_)
                | ClientError::ParseFailed(_)
        )
    }
}

impl serde::Serialize for ClientError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

/// Helper trait to get app data dir path.
#[allow(dead_code)]
trait AppHandlePathResolver {
    fn path_resolver_data_dir(&self) -> Result<std::path::PathBuf, String>;
}

impl AppHandlePathResolver for tauri::AppHandle {
    fn path_resolver_data_dir(&self) -> Result<std::path::PathBuf, String> {
        use tauri::Manager;
        self.path().app_data_dir().map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        migrate_legacy_tokens_with, MagisterLimiter, RetryPolicy, SecretStore, SessionSecrets,
        TokenMetadata, TokenSetPersistence, LEGACY_TOKEN_KEYS,
    };
    use crate::client::{ClientError, MagisterClient, TokenSet};
    use crate::secure_store;
    use chrono::{Duration, Utc};
    use std::path::Path;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn create_mock_token_set(endpoint: &str) -> TokenSet {
        TokenSet {
            access_token: "mock_access_token".to_string(),
            id_token: "mock_id_token".to_string(),
            refresh_token: "mock_refresh_token".to_string(),
            expires_at: Utc::now() + Duration::seconds(3600),
            api_endpoint: endpoint.to_string(),
            person_id: Some(123),
            account_uuid: None,
        }
    }

    /// In-memory [`SecretStore`] for persistence tests: no OS keyring, and
    /// injectable backend errors to cover the "transient failure -> Err"
    /// contract.
    #[derive(Default)]
    struct MemoryStore {
        entries: std::sync::Mutex<std::collections::HashMap<String, String>>,
        get_error: Option<String>,
        set_error: Option<String>,
    }

    impl MemoryStore {
        fn new() -> Self {
            Self::default()
        }

        fn failing_get(message: &str) -> Self {
            Self {
                get_error: Some(message.to_string()),
                ..Self::default()
            }
        }

        fn failing_set(message: &str) -> Self {
            Self {
                set_error: Some(message.to_string()),
                ..Self::default()
            }
        }

        fn state(&self, key: &str) -> Option<String> {
            self.entries.lock().unwrap().get(key).cloned()
        }

        fn is_empty(&self) -> bool {
            self.entries.lock().unwrap().is_empty()
        }
    }

    impl SecretStore for MemoryStore {
        fn get(&self, key: &str) -> Result<Option<String>, String> {
            if let Some(error) = &self.get_error {
                return Err(error.clone());
            }
            Ok(self.state(key))
        }

        fn set(&self, key: &str, value: &str) -> Result<(), String> {
            if let Some(error) = &self.set_error {
                return Err(error.clone());
            }
            self.entries
                .lock()
                .unwrap()
                .insert(key.to_string(), value.to_string());
            Ok(())
        }

        fn delete(&self, key: &str) -> Result<(), String> {
            self.entries.lock().unwrap().remove(key);
            Ok(())
        }
    }

    fn test_metadata(expires_at: chrono::DateTime<Utc>) -> TokenMetadata {
        TokenMetadata {
            expires_at,
            api_endpoint: "https://school.magister.net/api".to_string(),
            person_id: Some(123),
            account_uuid: None,
        }
    }

    fn write_metadata(dir: &Path, meta: &TokenMetadata) {
        std::fs::write(
            dir.join("tokens.json"),
            serde_json::to_string(meta).expect("serialize metadata"),
        )
        .expect("write metadata");
    }

    fn test_token_set() -> TokenSet {
        TokenSet {
            access_token: "v2-access".to_string(),
            id_token: "v2-id".to_string(),
            refresh_token: "v2-refresh".to_string(),
            expires_at: Utc::now() + Duration::seconds(3600),
            api_endpoint: "https://school.magister.net/api".to_string(),
            person_id: Some(123),
            account_uuid: Some("uuid-1".to_string()),
        }
    }

    fn assert_same_session(actual: &TokenSet, expected: &TokenSet) {
        assert_eq!(actual.access_token, expected.access_token);
        assert_eq!(actual.id_token, expected.id_token);
        assert_eq!(actual.refresh_token, expected.refresh_token);
        assert_eq!(actual.expires_at, expected.expires_at);
        assert_eq!(actual.api_endpoint, expected.api_endpoint);
        assert_eq!(actual.person_id, expected.person_id);
        assert_eq!(actual.account_uuid, expected.account_uuid);
    }

    #[tokio::test]
    async fn test_get_success() {
        let mock_server = MockServer::start().await;

        let expected_body = serde_json::json!({"data": "success"});

        Mock::given(method("GET"))
            .and(path("/api/test"))
            .and(header("Authorization", "Bearer mock_access_token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(&expected_body))
            .mount(&mock_server)
            .await;

        let mut client = MagisterClient::new();
        client.token_set = Some(create_mock_token_set(&mock_server.uri()));

        let result = client
            .get("/api/test")
            .await
            .expect("Expected successful get");
        assert_eq!(result, expected_body);
    }

    #[tokio::test]
    async fn test_get_unauthorized() {
        let mock_server = MockServer::start().await;

        Mock::given(method("GET"))
            .and(path("/api/test"))
            .respond_with(ResponseTemplate::new(401).set_body_string("Unauthorized"))
            .mount(&mock_server)
            .await;

        let mut client = MagisterClient::new();
        client.token_set = Some(create_mock_token_set(&mock_server.uri()));

        let result = client.get("/api/test").await;
        match result {
            Err(ClientError::Unauthorized(text)) => {
                assert_eq!(text, "Unauthorized");
            }
            _ => panic!("Expected Unauthorized, got {:?}", result),
        }
    }

    #[tokio::test]
    async fn test_get_not_found() {
        let mock_server = MockServer::start().await;

        Mock::given(method("GET"))
            .and(path("/api/test"))
            .respond_with(ResponseTemplate::new(404).set_body_string("Not Found"))
            .mount(&mock_server)
            .await;

        let mut client = MagisterClient::new();
        client.token_set = Some(create_mock_token_set(&mock_server.uri()));

        let result = client.get("/api/test").await;
        match result {
            Err(ClientError::ApiError(status, text)) => {
                assert_eq!(status, 404);
                assert_eq!(text, "Not Found");
            }
            _ => panic!("Expected ApiError(404, 'Not Found'), got {:?}", result),
        }
    }

    #[tokio::test]
    async fn test_get_rate_limited() {
        let mock_server = MockServer::start().await;

        Mock::given(method("GET"))
            .and(path("/api/test"))
            .respond_with(ResponseTemplate::new(429).set_body_string("Rate Limited"))
            .mount(&mock_server)
            .await;

        let mut client = MagisterClient::new();
        client.token_set = Some(create_mock_token_set(&mock_server.uri()));

        let result = client.get("/api/test").await;
        match result {
            Err(ClientError::RateLimited) => {}
            Err(ClientError::ApiError(status, text)) => {
                assert_eq!(status, 429);
                assert_eq!(text, "Rate Limited");
            }
            _ => panic!("Expected RateLimited or ApiError(429), got {:?}", result),
        }
    }

    #[tokio::test]
    async fn test_get_invalid_json() {
        let mock_server = MockServer::start().await;

        Mock::given(method("GET"))
            .and(path("/api/test"))
            .respond_with(ResponseTemplate::new(200).set_body_string("not valid json"))
            .mount(&mock_server)
            .await;

        let mut client = MagisterClient::new();
        client.token_set = Some(create_mock_token_set(&mock_server.uri()));

        let result = client.get("/api/test").await;
        match result {
            Err(ClientError::ParseFailed(_)) => {}
            _ => panic!("Expected ParseFailed, got {:?}", result),
        }
    }

    #[tokio::test]
    async fn test_get_not_authenticated() {
        let mut client = MagisterClient::new();

        let result = client.get("/api/test").await;
        match result {
            Err(ClientError::NotAuthenticated) => {}
            _ => panic!("Expected NotAuthenticated, got {:?}", result),
        }
    }

    fn test_request_context(endpoint: &str) -> crate::client::RequestContext {
        crate::client::RequestContext {
            http: crate::tls::new_client(),
            access_token: "stale_access_token".to_string(),
            api_endpoint: endpoint.to_string(),
        }
    }

    /// A 401 whose body shows the access token expired must surface as
    /// `TokenExpiredRetryable` (so `get_with_shared` refreshes + retries)
    /// instead of a terminal `Unauthorized`.
    #[tokio::test]
    async fn test_get_with_context_expired_token_is_retryable() {
        let mock_server = MockServer::start().await;

        Mock::given(method("GET"))
            .and(path("/api/test"))
            .respond_with(ResponseTemplate::new(401).set_body_string("SecurityToken Expired"))
            .mount(&mock_server)
            .await;

        let ctx = test_request_context(&mock_server.uri());
        match crate::client::get_with_context(&ctx, "/api/test").await {
            Err(ClientError::TokenExpiredRetryable(_)) => {}
            other => panic!("Expected TokenExpiredRetryable, got {:?}", other),
        }

        match crate::client::get_bytes_with_context(&ctx, "/api/test").await {
            Err(ClientError::TokenExpiredRetryable(_)) => {}
            other => panic!("Expected TokenExpiredRetryable (bytes), got {:?}", other),
        }
    }

    /// A 401 for any other reason stays a terminal `Unauthorized` — no
    /// refresh, no retry.
    #[tokio::test]
    async fn test_get_with_context_plain_401_is_unauthorized() {
        let mock_server = MockServer::start().await;

        Mock::given(method("GET"))
            .and(path("/api/test"))
            .respond_with(ResponseTemplate::new(401).set_body_string("Access denied"))
            .mount(&mock_server)
            .await;

        let ctx = test_request_context(&mock_server.uri());
        match crate::client::get_with_context(&ctx, "/api/test").await {
            Err(ClientError::Unauthorized(_)) => {}
            other => panic!("Expected Unauthorized, got {:?}", other),
        }

        match crate::client::get_bytes_with_context(&ctx, "/api/test").await {
            Err(ClientError::Unauthorized(_)) => {}
            other => panic!("Expected Unauthorized (bytes), got {:?}", other),
        }
    }

    /// E3a: the bytes path used to fail on the first 429 instead of retrying.
    /// This is the exact log case (`secondsLeft: 0`), so the retry must use
    /// the 1 s floor and still succeed when the host recovers.
    #[tokio::test]
    async fn test_get_bytes_with_context_retries_429() {
        let mock_server = MockServer::start().await;

        Mock::given(method("GET"))
            .and(path("/api/test"))
            .respond_with(ResponseTemplate::new(429).set_body_json(serde_json::json!({
                "message": "Rate limit reached. Reset in 0 seconds.",
                "secondsLeft": 0
            })))
            .up_to_n_times(1)
            .mount(&mock_server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/test"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"image".to_vec()))
            .mount(&mock_server)
            .await;

        let ctx = test_request_context(&mock_server.uri());
        // Short cap keeps the regression test quick; the policy shape is the
        // part under test here, not the 10 s default.
        let policy = RetryPolicy {
            max_attempts: 1,
            max_wait_secs: 1,
        };
        let bytes = crate::client::get_bytes_with_context_with_policy(&ctx, "/api/test", policy)
            .await
            .expect("retry must succeed")
            .expect("body present");
        assert_eq!(bytes, b"image");

        let hits = mock_server.received_requests().await.unwrap_or_default();
        assert_eq!(
            hits.len(),
            2,
            "expected one 429 and one successful retry, got {}",
            hits.len()
        );
    }

    fn test_temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("friday-test-{}-{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    /// No metadata file at all means "no session" — must NOT look like a
    /// store failure (and must not touch the keyring at all).
    #[test]
    fn test_load_detailed_missing_file_is_none() {
        let dir = test_temp_dir("missing");
        let result = crate::client::TokenSetPersistence::load_detailed(&dir);
        assert!(matches!(result, Ok(None)), "unexpected: {:?}", result);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A corrupt metadata file means "maybe a session, can't tell" — the
    /// caller must treat it as unavailable (retry), never as logged-out.
    #[test]
    fn test_load_detailed_corrupt_file_is_err() {
        let dir = test_temp_dir("corrupt");
        std::fs::write(dir.join("tokens.json"), "not json {{{").expect("write corrupt file");
        let result = crate::client::TokenSetPersistence::load_detailed(&dir);
        assert!(result.is_err(), "unexpected: {:?}", result);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One v2 entry round-trips all secrets plus the metadata, and `save`
    /// never writes the legacy per-secret entries anymore.
    #[test]
    fn test_v2_round_trip_and_no_legacy_writes() {
        let dir = test_temp_dir("v2-roundtrip");
        let store = MemoryStore::new();
        let expected = test_token_set();

        TokenSetPersistence::save_with(&store, &dir, &expected);
        assert!(store.state(secure_store::USER_SESSION_V2).is_some());
        for key in LEGACY_TOKEN_KEYS {
            assert!(
                store.state(key).is_none(),
                "save must not write legacy key {key}"
            );
        }

        let loaded = TokenSetPersistence::load_detailed_with(&store, &dir)
            .expect("load v2")
            .expect("session present");
        assert_same_session(&loaded, &expected);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Every combination of legacy access/id/refresh presence:
    /// - all three -> assemble + migrate to v2 + delete legacy;
    /// - access/id missing but refresh present -> self-heal with
    ///   `expires_at = now` (refreshes immediately);
    /// - refresh missing -> `Ok(None)`, regardless of access/id;
    /// - all missing -> `Ok(None)`.
    #[test]
    fn test_legacy_combinations() {
        for access in [false, true] {
            for id in [false, true] {
                for refresh in [false, true] {
                    let name = format!(
                        "legacy-{}{}{}",
                        u8::from(access),
                        u8::from(id),
                        u8::from(refresh)
                    );
                    let dir = test_temp_dir(&name);
                    let store = MemoryStore::new();
                    if access {
                        store
                            .set(secure_store::USER_ACCESS_TOKEN, "legacy-access")
                            .unwrap();
                    }
                    if id {
                        store.set(secure_store::USER_ID_TOKEN, "legacy-id").unwrap();
                    }
                    if refresh {
                        store
                            .set(secure_store::USER_REFRESH_TOKEN, "legacy-refresh")
                            .unwrap();
                    }
                    let meta = test_metadata(Utc::now() + Duration::hours(1));
                    write_metadata(&dir, &meta);

                    let before = Utc::now();
                    let result = TokenSetPersistence::load_detailed_with(&store, &dir);
                    let after = Utc::now();

                    if !refresh {
                        assert!(
                            matches!(result, Ok(None)),
                            "{name}: missing refresh must be Ok(None), got {:?}",
                            result
                        );
                        assert!(
                            store.state(secure_store::USER_SESSION_V2).is_none(),
                            "{name}: nothing to migrate without refresh"
                        );
                    } else if access && id {
                        let ts = result
                            .expect("load complete legacy set")
                            .expect("complete legacy set is a session");
                        assert_eq!(ts.access_token, "legacy-access");
                        assert_eq!(ts.id_token, "legacy-id");
                        assert_eq!(ts.refresh_token, "legacy-refresh");
                        assert_eq!(ts.expires_at, meta.expires_at);
                        assert!(
                            store.state(secure_store::USER_SESSION_V2).is_some(),
                            "{name}: complete legacy set must be migrated to v2"
                        );
                        for key in LEGACY_TOKEN_KEYS {
                            assert!(
                                store.state(key).is_none(),
                                "{name}: legacy key {key} must be deleted after the v2 write"
                            );
                        }
                    } else {
                        let ts = result
                            .expect("load partial legacy set")
                            .expect("refresh-only set must self-heal");
                        assert_eq!(ts.refresh_token, "legacy-refresh");
                        if access {
                            assert_eq!(ts.access_token, "legacy-access");
                        } else {
                            assert_eq!(ts.access_token, "");
                        }
                        if id {
                            assert_eq!(ts.id_token, "legacy-id");
                        } else {
                            assert_eq!(ts.id_token, "");
                        }
                        assert!(
                            ts.expires_at >= before - Duration::seconds(2)
                                && ts.expires_at <= after + Duration::seconds(2),
                            "{name}: self-heal must expire immediately so ensure_valid_token refreshes"
                        );
                        assert!(ts.is_expired(), "{name}: self-heal token must be expired");
                        assert!(
                            store.state(secure_store::USER_SESSION_V2).is_none(),
                            "{name}: self-heal waits for the refresh before writing v2"
                        );
                    }

                    let _ = std::fs::remove_dir_all(&dir);
                }
            }
        }
    }

    /// Complete legacy layout migrates to v2 and only then deletes the
    /// legacy keys (explicit counterpart to the all-true case above).
    #[test]
    fn test_complete_legacy_set_migrates_to_v2() {
        let dir = test_temp_dir("legacy-migration");
        let store = MemoryStore::new();
        let meta = test_metadata(Utc::now() + Duration::hours(1));
        write_metadata(&dir, &meta);
        store
            .set(secure_store::USER_ACCESS_TOKEN, "legacy-access")
            .unwrap();
        store.set(secure_store::USER_ID_TOKEN, "legacy-id").unwrap();
        store
            .set(secure_store::USER_REFRESH_TOKEN, "legacy-refresh")
            .unwrap();

        let ts = TokenSetPersistence::load_detailed_with(&store, &dir)
            .expect("load legacy set")
            .expect("session present");
        assert_eq!(ts.access_token, "legacy-access");
        assert_eq!(ts.id_token, "legacy-id");
        assert_eq!(ts.refresh_token, "legacy-refresh");

        let v2 = store
            .state(secure_store::USER_SESSION_V2)
            .expect("complete legacy set must be migrated to v2");
        let secrets: SessionSecrets = serde_json::from_str(&v2).expect("v2 JSON");
        assert_eq!(secrets.access_token, "legacy-access");
        assert_eq!(secrets.id_token, "legacy-id");
        assert_eq!(secrets.refresh_token, "legacy-refresh");
        for key in LEGACY_TOKEN_KEYS {
            assert!(
                store.state(key).is_none(),
                "legacy key {key} must be deleted after the v2 write"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A malformed v2 entry is a store error, never a silent fallback to
    /// legacy entries (that could resurrect an older access token).
    #[test]
    fn test_corrupt_v2_is_err_and_does_not_fall_back() {
        let dir = test_temp_dir("corrupt-v2");
        let store = MemoryStore::new();
        store
            .set(secure_store::USER_SESSION_V2, "not json {{{")
            .unwrap();
        for key in LEGACY_TOKEN_KEYS {
            store.set(key, "legacy-value").unwrap();
        }
        write_metadata(&dir, &test_metadata(Utc::now() + Duration::hours(1)));

        let result = TokenSetPersistence::load_detailed_with(&store, &dir);
        assert!(result.is_err(), "corrupt v2 must be Err, got {:?}", result);
        assert_eq!(
            store.state(secure_store::USER_SESSION_V2).as_deref(),
            Some("not json {{{"),
            "corrupt v2 must not be wiped"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A keyring backend error is transient: `Err` immediately, tokens kept,
    /// no attempt to fall back to legacy entries.
    #[test]
    fn test_v2_backend_error_is_err() {
        let dir = test_temp_dir("backend-error");
        let store = MemoryStore::failing_get("keyring backend offline");
        for key in LEGACY_TOKEN_KEYS {
            // Even a complete legacy set must not mask a failing store.
            store.set(key, "legacy-value").unwrap();
        }
        write_metadata(&dir, &test_metadata(Utc::now() + Duration::hours(1)));

        let result = TokenSetPersistence::load_detailed_with(&store, &dir);
        assert!(
            result.is_err(),
            "backend error must be Err, got {:?}",
            result
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A failed v2 write during `save` is logged but must not fall back to
    /// writing (or panic on) the legacy entries.
    #[test]
    fn test_save_write_failure_does_not_write_legacy() {
        let dir = test_temp_dir("save-failure");
        let store = MemoryStore::failing_set("keyring set failed");

        TokenSetPersistence::save_with(&store, &dir, &test_token_set());

        assert!(store.state(secure_store::USER_SESSION_V2).is_none());
        assert!(store.is_empty(), "save must not write legacy entries");
        assert!(dir.join("tokens.json").exists(), "metadata still written");
        let loaded =
            TokenSetPersistence::load_detailed_with(&store, &dir).expect("store still readable");
        assert!(
            loaded.is_none(),
            "metadata without a v2 entry is logged-out, got {:?}",
            loaded
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An old plaintext `tokens.json` (full TokenSet inline) still migrates,
    /// but now lands in the v2 entry and leaves metadata-only JSON behind.
    #[test]
    fn test_plaintext_legacy_tokens_json_migrates_to_v2() {
        let dir = test_temp_dir("plaintext-legacy");
        let store = MemoryStore::new();
        let expected = test_token_set();
        std::fs::write(
            dir.join("tokens.json"),
            serde_json::to_string(&expected).expect("serialize legacy token set"),
        )
        .expect("write legacy tokens.json");

        let migrated = migrate_legacy_tokens_with(&store, &dir).expect("legacy file detected");
        assert_same_session(&migrated, &expected);

        let v2 = store
            .state(secure_store::USER_SESSION_V2)
            .expect("legacy migration must write v2");
        let secrets: SessionSecrets = serde_json::from_str(&v2).expect("v2 JSON");
        assert_eq!(secrets.access_token, expected.access_token);
        assert_eq!(secrets.id_token, expected.id_token);
        assert_eq!(secrets.refresh_token, expected.refresh_token);
        for key in LEGACY_TOKEN_KEYS {
            assert!(store.state(key).is_none(), "migration must not write {key}");
        }

        let raw = std::fs::read_to_string(dir.join("tokens.json")).unwrap();
        assert!(!raw.contains("access_token"), "secrets left in tokens.json");
        assert!(
            !raw.contains("refresh_token"),
            "secrets left in tokens.json"
        );

        let loaded = TokenSetPersistence::load_detailed_with(&store, &dir)
            .expect("load migrated session")
            .expect("session present");
        assert_same_session(&loaded, &expected);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `clear` is still the complete logout: metadata, v2 and all three
    /// legacy entries.
    #[test]
    fn test_clear_removes_v2_and_legacy() {
        let dir = test_temp_dir("clear-all");
        let store = MemoryStore::new();
        TokenSetPersistence::save_with(&store, &dir, &test_token_set());
        for key in LEGACY_TOKEN_KEYS {
            store.set(key, "legacy-value").unwrap();
        }
        assert!(dir.join("tokens.json").exists());
        assert!(!store.is_empty());

        TokenSetPersistence::clear_with(&store, &dir);

        assert!(!dir.join("tokens.json").exists());
        assert!(
            store.is_empty(),
            "clear must delete v2 and every legacy key"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A live v2 entry wins over leftover legacy entries; the legacy layout
    /// is only a migration/backward-compat fallback.
    #[test]
    fn test_v2_takes_precedence_over_legacy() {
        let dir = test_temp_dir("v2-precedence");
        let store = MemoryStore::new();
        let expected = test_token_set();
        let secrets = SessionSecrets {
            access_token: expected.access_token.clone(),
            id_token: expected.id_token.clone(),
            refresh_token: expected.refresh_token.clone(),
        };
        store
            .set(
                secure_store::USER_SESSION_V2,
                &serde_json::to_string(&secrets).unwrap(),
            )
            .unwrap();
        store
            .set(secure_store::USER_ACCESS_TOKEN, "stale-legacy-access")
            .unwrap();
        store
            .set(secure_store::USER_ID_TOKEN, "stale-legacy-id")
            .unwrap();
        store
            .set(secure_store::USER_REFRESH_TOKEN, "stale-legacy-refresh")
            .unwrap();
        write_metadata(&dir, &TokenMetadata::from(&expected));

        let loaded = TokenSetPersistence::load_detailed_with(&store, &dir)
            .expect("load v2")
            .expect("session present");
        assert_same_session(&loaded, &expected);
        assert_eq!(
            store.state(secure_store::USER_ACCESS_TOKEN).as_deref(),
            Some("stale-legacy-access"),
            "reading v2 must not touch legacy entries"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_rate_limit_delay_prefers_header_then_body_then_floor() {
        // Header wins over body and the floor.
        let d = crate::client::rate_limit_delay(1, Some(4), Some(9), 10);
        assert!(
            d.as_millis() >= 3000 && d.as_millis() <= 5000,
            "got {:?}",
            d
        );
        // Body used when no header.
        let d = crate::client::rate_limit_delay(1, None, Some(4), 10);
        assert!(
            d.as_millis() >= 3000 && d.as_millis() <= 5000,
            "got {:?}",
            d
        );
        // No hints: exponential floor, 1 s on attempt 1.
        let d = crate::client::rate_limit_delay(1, None, None, 10);
        assert!(
            d.as_millis() >= 1000 && d.as_millis() <= 1250,
            "got {:?}",
            d
        );
        // 4 s on attempt 3.
        let d = crate::client::rate_limit_delay(3, None, None, 10);
        assert!(
            d.as_millis() >= 3000 && d.as_millis() <= 5000,
            "got {:?}",
            d
        );
    }

    /// E3a regression: Magister's `secondsLeft` counts down while the previous
    /// response is handled and can arrive as 0. That used to win over the
    /// fallback and log `retrying in 0ns`, burning the retry instantly.
    #[test]
    fn test_rate_limit_delay_ignores_zero_hints() {
        for _ in 0..50 {
            for delay in [
                crate::client::rate_limit_delay(1, None, Some(0), 10),
                crate::client::rate_limit_delay(1, Some(0), None, 10),
                crate::client::rate_limit_delay(1, Some(0), Some(0), 10),
            ] {
                assert!(
                    delay.as_millis() >= 1000 && delay.as_millis() <= 1250,
                    "zero hint must fall back to the 1 s floor, got {:?}",
                    delay
                );
            }
        }
        // A zero header must not shadow a usable body hint.
        let d = crate::client::rate_limit_delay(1, Some(0), Some(4), 10);
        assert!(
            d.as_millis() >= 3000 && d.as_millis() <= 5000,
            "got {:?}",
            d
        );
    }

    #[test]
    fn test_rate_limit_delay_grows_with_attempt() {
        for (attempt, floor_ms) in [
            (1u32, 1000u128),
            (2, 2000),
            (3, 4000),
            (4, 8000),
            (5, 16000),
        ] {
            // Jitter is ±25 %; only the 1 s case is clamped up at the low end.
            let low = (floor_ms * 75 / 100).max(1000);
            let high = floor_ms * 125 / 100;
            for _ in 0..20 {
                let d = crate::client::rate_limit_delay(attempt, None, None, 60);
                assert!(
                    d.as_millis() >= low && d.as_millis() <= high,
                    "attempt {} out of bounds: {:?}",
                    attempt,
                    d
                );
            }
        }
        // Attempt 6 and beyond stop growing at 32 s.
        for attempt in [6u32, 7, 20] {
            let d = crate::client::rate_limit_delay(attempt, None, None, 60);
            assert!(
                d.as_millis() >= 24_000 && d.as_millis() <= 40_000,
                "attempt {} cap out of bounds: {:?}",
                attempt,
                d
            );
        }
    }

    /// A short hint may not undercut the exponential floor (attempt 4 = 8 s).
    #[test]
    fn test_rate_limit_delay_hint_never_shortens_the_floor() {
        let d = crate::client::rate_limit_delay(4, Some(2), Some(1), 30);
        assert!(
            d.as_millis() >= 6000 && d.as_millis() <= 10_000,
            "got {:?}",
            d
        );
    }

    #[test]
    fn test_rate_limit_delay_caps_and_jitter_bounds() {
        // Cap: 60 s hint capped to the 10 s foreground max, ±25 % jitter.
        for _ in 0..50 {
            let d = crate::client::rate_limit_delay(1, Some(60), None, 10);
            assert!(
                d.as_millis() >= 7500 && d.as_millis() <= 12500,
                "cap+jitter out of bounds: {:?}",
                d
            );
        }
        // The exponential floor is capped too: attempt 10 would be 32 s.
        for _ in 0..50 {
            let d = crate::client::rate_limit_delay(10, None, None, 10);
            assert!(
                d.as_millis() >= 7500 && d.as_millis() <= 12500,
                "floor cap+jitter out of bounds: {:?}",
                d
            );
        }
        // Background cap allows longer waits.
        let d = crate::client::rate_limit_delay(1, Some(25), None, 30);
        assert!(
            d.as_millis() >= 18750 && d.as_millis() <= 31250,
            "got {:?}",
            d
        );
    }

    #[test]
    fn test_retry_policy_defaults() {
        assert_eq!(RetryPolicy::FOREGROUND.max_attempts, 3);
        assert_eq!(RetryPolicy::FOREGROUND.max_wait_secs, 10);
        assert_eq!(RetryPolicy::BACKGROUND.max_attempts, 5);
        assert_eq!(RetryPolicy::BACKGROUND.max_wait_secs, 30);
    }

    #[test]
    fn test_magister_limiter_cooldown_never_shrinks_and_expires() {
        use std::time::{Duration, Instant};

        let limiter = MagisterLimiter::new(3);
        let now = Instant::now();
        assert_eq!(limiter.cooldown_remaining_at(now), None);

        limiter.note_429_at(now, Duration::from_secs(2));
        assert_eq!(
            limiter.cooldown_remaining_at(now),
            Some(Duration::from_secs(2))
        );

        // A shorter later 429 must not shorten the active cooldown.
        limiter.note_429_at(now, Duration::from_millis(500));
        assert_eq!(
            limiter.cooldown_remaining_at(now),
            Some(Duration::from_secs(2))
        );

        // A longer one extends it, and takes the max regardless of order.
        limiter.note_429_at(now, Duration::from_secs(5));
        assert_eq!(
            limiter.cooldown_remaining_at(now),
            Some(Duration::from_secs(5))
        );
        limiter.note_429_at(now, Duration::from_secs(3));
        assert_eq!(
            limiter.cooldown_remaining_at(now),
            Some(Duration::from_secs(5))
        );

        // Expired deadline -> no cooldown.
        assert_eq!(
            limiter.cooldown_remaining_at(now + Duration::from_secs(5)),
            None
        );
    }

    #[tokio::test]
    async fn test_magister_limiter_caps_concurrent_requests() {
        use std::time::Duration;

        let limiter = MagisterLimiter::new(3);
        let p1 = limiter.acquire().await;
        let p2 = limiter.acquire().await;
        let p3 = limiter.acquire().await;
        assert!(
            tokio::time::timeout(Duration::from_millis(100), limiter.acquire())
                .await
                .is_err(),
            "a fourth concurrent request must wait for a permit"
        );
        drop(p2);
        let p4 = tokio::time::timeout(Duration::from_secs(1), limiter.acquire())
            .await
            .expect("dropping a permit must release the waiter");
        drop((p1, p3, p4));
    }

    #[tokio::test]
    async fn test_magister_limiter_waits_out_cooldown_before_sending() {
        use std::time::{Duration, Instant};

        let limiter = MagisterLimiter::new(3);
        limiter.note_429(Duration::from_millis(120));
        let started = Instant::now();
        let permit = limiter.acquire().await;
        assert!(
            started.elapsed() >= Duration::from_millis(100),
            "acquire returned before the cooldown passed: {:?}",
            started.elapsed()
        );
        drop(permit);
    }

    #[test]
    fn test_parse_seconds_left_and_retry_after() {
        assert_eq!(
            crate::client::parse_seconds_left(
                r#"{"message":"Rate limit reached. Reset in 4 seconds.","secondsLeft":4}"#
            ),
            Some(4)
        );
        assert_eq!(crate::client::parse_seconds_left("not json"), None);
        assert_eq!(crate::client::parse_seconds_left(r#"{"a":1}"#), None);
        let hv = reqwest::header::HeaderValue::from_str("7").unwrap();
        assert_eq!(crate::client::parse_retry_after(Some(&hv)), Some(7));
        assert_eq!(crate::client::parse_retry_after(None), None);
        let bad = reqwest::header::HeaderValue::from_str("Wed, 21 Oct 2015 07:28:00 GMT").unwrap();
        assert_eq!(crate::client::parse_retry_after(Some(&bad)), None);
    }

    /// V2 regression (FRIDAY_AUTH_LOGOUT_DIAGNOSIS_V2.md, Fix B): a confirmed
    /// `invalid_grant` rejection must clear the dead token, so the *next*
    /// caller fails fast locally (`NotAuthenticated`) instead of repeating
    /// the same doomed network refresh. Runs against wiremock via the
    /// token-endpoint override — no real network access. `data_dir` is unset
    /// here, so the disk halves of Fix A/B are out of play; this covers the
    /// in-memory fail-fast core (the shape of the 34-call cascade in the V2
    /// log, collapsed to 1 live call).
    #[tokio::test]
    async fn test_rejected_refresh_clears_token_and_fails_fast() {
        let mock_server = MockServer::start().await;

        Mock::given(method("POST"))
            .and(path("/connect/token"))
            .respond_with(
                ResponseTemplate::new(400)
                    .set_body_json(serde_json::json!({"error": "invalid_grant"})),
            )
            .mount(&mock_server)
            .await;

        let mut client = MagisterClient::new();
        client.token_endpoint_override = Some(format!("{}/connect/token", mock_server.uri()));
        let mut dead = create_mock_token_set(&mock_server.uri());
        dead.expires_at = Utc::now() - Duration::seconds(60);
        client.token_set = Some(dead);

        // Caller #1: makes the one real attempt, gets rejected, drops the token.
        match client.ensure_valid_token().await {
            Err(ClientError::TokenRefreshRejected(_)) => {}
            other => panic!("Expected TokenRefreshRejected, got {:?}", other),
        }
        assert!(
            client.token_set.is_none(),
            "rejected refresh must clear the dead token"
        );

        // Caller #2: fails fast with no further network round-trip.
        match client.ensure_valid_token().await {
            Err(ClientError::NotAuthenticated) => {}
            other => panic!("Expected NotAuthenticated, got {:?}", other),
        }

        let hits = mock_server.received_requests().await.unwrap_or_default();
        assert_eq!(
            hits.len(),
            1,
            "expected exactly 1 live refresh call, got {}",
            hits.len()
        );
    }
}

#[cfg(test)]
mod bearer_policy_tests {
    use super::*;

    #[test]
    fn the_token_only_goes_to_the_magister_host() {
        let api = "https://school.magister.net/api";
        assert!(bearer_allowed_for(
            api,
            "https://school.magister.net/api/personen/1/x"
        ));
        assert!(bearer_allowed_for(api, "https://SCHOOL.magister.net/other"));
        // Pre-signed Azure Blob URL: must not get the token.
        assert!(!bearer_allowed_for(
            api,
            "https://magisterfiles.blob.core.windows.net/c/f.pdf?sv=2023&sig=abc"
        ));
        // Look-alike hosts and downgrade attempts.
        assert!(!bearer_allowed_for(
            api,
            "https://school.magister.net.evil.example/x"
        ));
        assert!(!bearer_allowed_for(api, "http://school.magister.net/x"));
        assert!(!bearer_allowed_for(api, "not a url"));
        assert!(!bearer_allowed_for(
            "also not a url",
            "https://school.magister.net/x"
        ));
    }

    #[test]
    fn redact_query_drops_the_signature() {
        assert_eq!(
            redact_query("https://acct.blob.core.windows.net/c/f.pdf?sv=1&sig=SECRET#frag"),
            "https://acct.blob.core.windows.net/c/f.pdf"
        );
        assert_eq!(redact_query("???"), "<ongeldige url>");
    }
}
