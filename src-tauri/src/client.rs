//! Magister API client.
//!
//! The Tauri-free implementation now lives in `friday_auth::client` and
//! `friday_auth::session`; this module re-exports it so every existing
//! `crate::client::*` path keeps working unchanged. The Tauri-only host shims
//! (`set_app_handle`, `load_tokens`, `clear_persisted_tokens`) stay as inherent
//! methods on the re-exported core via a local `TauriHost` newtype and
//! `From<AppHandle>` impls (Rust's orphan rules forbid adding inherent methods
//! directly to the foreign `MagisterClientCore` type).

use friday_auth::client::{HostDataDir, MagisterClientCore};
use std::path::PathBuf;
use std::sync::Arc;

pub use friday_auth::client::{
    bearer_allowed_for, get_bytes_with_context, get_bytes_with_context_with_policy,
    get_bytes_with_shared, get_with_context, get_with_context_with_policy, get_with_shared,
    parse_retry_after, parse_seconds_left, rate_limit_delay, redact_query, ClientError,
    MagisterLimiter, RequestContext, RetryPolicy,
};
pub use friday_auth::session::{
    migrate_legacy_tokens, token_store_diagnostic, TokenSetPersistence,
};

// Token shape + expiry math live in magister-core (shared with web-api).
// Re-exported here so every existing `crate::client::TokenSet` path —
// including struct-literal construction in tests — keeps working unchanged.
pub use magister_core::tokens::TokenSet;

/// Local host handle wrapper implementing `friday_auth`'s Tauri-free host seam.
/// Keeps `set_app_handle(AppHandle)` / `load_tokens(&AppHandle)` /
/// `clear_persisted_tokens(&AppHandle)` call sites compiling unchanged.
pub struct TauriHost(tauri::AppHandle);

impl HostDataDir for TauriHost {
    fn data_dir(&self) -> Result<PathBuf, String> {
        use tauri::Manager;
        self.0.path().app_data_dir().map_err(|e| e.to_string())
    }
}

impl From<tauri::AppHandle> for TauriHost {
    fn from(handle: tauri::AppHandle) -> Self {
        Self(handle)
    }
}

impl From<&tauri::AppHandle> for TauriHost {
    fn from(handle: &tauri::AppHandle) -> Self {
        Self(handle.clone())
    }
}

/// The app's Magister client: foreground host enabled through `TauriHost`.
pub type MagisterClient = MagisterClientCore<TauriHost>;

/// Thread-safe wrapper for this app's `MagisterClient`.
pub type SharedClient = Arc<tokio::sync::Mutex<MagisterClient>>;

#[cfg(test)]
mod tests {
    use crate::client::{ClientError, MagisterClient, TokenSet, TokenSetPersistence};
    use crate::secure_store;
    use chrono::{Duration, Utc};
    use friday_auth::client::{MagisterLimiter, RetryPolicy};
    use friday_auth::session::{
        migrate_legacy_tokens_with, SecretStore, SessionSecrets, TokenMetadata, LEGACY_TOKEN_KEYS,
    };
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
        crate::client::RequestContext::from_parts(
            crate::tls::new_client(),
            "stale_access_token".to_string(),
            endpoint.to_string(),
        )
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
        client.set_token_endpoint_override(format!("{}/connect/token", mock_server.uri()));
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
