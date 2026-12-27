//! Token/session persistence: secrets in the OS keyring via [`crate::secure_store`],
//! non-secret metadata in `tokens.json`. Tauri-free; shared by the desktop app,
//! Android background sync and the standalone notifier.

use chrono::{DateTime, Utc};
use magister_core::tokens::TokenSet;
use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::secure_store;

/// Non-secret token metadata persisted to `tokens.json`. The actual token
/// values (access/id/refresh) live in the OS keyring, see [`TokenSetPersistence`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenMetadata {
    pub expires_at: DateTime<Utc>,
    pub api_endpoint: String,
    pub person_id: Option<i64>,
    pub account_uuid: Option<String>,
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
#[doc(hidden)]
#[derive(Serialize, Deserialize)]
pub struct SessionSecrets {
    #[doc(hidden)]
    pub access_token: String,
    #[doc(hidden)]
    pub id_token: String,
    #[doc(hidden)]
    pub refresh_token: String,
}

/// Legacy per-secret keyring entries. Read for migration; `save` no longer
/// writes them. Order is stable so diagnostic logs list the same names.
pub const LEGACY_TOKEN_KEYS: [&str; 3] = [
    secure_store::USER_ACCESS_TOKEN,
    secure_store::USER_ID_TOKEN,
    secure_store::USER_REFRESH_TOKEN,
];

/// Minimal seam over the OS credential store so the persistence logic can be
/// unit-tested without a real Keychain/Keystore. Implementations must never
/// log values.
pub trait SecretStore {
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
pub fn tokens_json_mtime_unix(data_dir: &Path) -> Option<u64> {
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

pub fn read_token_metadata(data_dir: &Path) -> Option<TokenMetadata> {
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
pub fn token_store_diagnostic(data_dir: &Path) -> String {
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
    #[doc(hidden)]
    pub fn save_with(store: &dyn SecretStore, data_dir: &Path, ts: &TokenSet) {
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
    #[doc(hidden)]
    pub fn load_detailed_with(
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
    ///
    /// Logout / foreground-only: backgrounds and the notifier must never call
    /// this on a transient error, and only a foreground host that owns the
    /// session may clear on a confirmed rejected refresh.
    pub fn clear(data_dir: &Path) {
        Self::clear_with(&OsSecretStore, data_dir);
    }

    /// Testable core of [`Self::clear`].
    #[doc(hidden)]
    pub fn clear_with(store: &dyn SecretStore, data_dir: &Path) {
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
#[doc(hidden)]
pub fn migrate_legacy_tokens_with(store: &dyn SecretStore, data_dir: &Path) -> Option<TokenSet> {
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

#[cfg(test)]
mod tests {
    use super::{
        migrate_legacy_tokens_with, SecretStore, SessionSecrets, TokenMetadata,
        TokenSetPersistence, LEGACY_TOKEN_KEYS,
    };
    use crate::secure_store;
    use crate::TokenSet;
    use chrono::{Duration, Utc};
    use std::path::Path;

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
        let result = TokenSetPersistence::load_detailed(&dir);
        assert!(matches!(result, Ok(None)), "unexpected: {:?}", result);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A corrupt metadata file means "maybe a session, can't tell" — the
    /// caller must treat it as unavailable (retry), never as logged-out.
    #[test]
    fn test_load_detailed_corrupt_file_is_err() {
        let dir = test_temp_dir("corrupt");
        std::fs::write(dir.join("tokens.json"), "not json {{{").expect("write corrupt file");
        let result = TokenSetPersistence::load_detailed(&dir);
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
}
