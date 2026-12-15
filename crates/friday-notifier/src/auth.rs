//! Tauri-free auth bootstrap for the notifier.
//!
//! Uses the shared `friday-auth` persistence + Magister client core: OS keyring
//! secrets (never copied into our files or logs), legacy migration, the same
//! cross-process `token_refresh.lock` protocol / 30 s timeout / refresh
//! staleness guard. Never starts OAuth and never clears persisted tokens.

use friday_auth::client::{ClientError, MagisterClient};
use friday_auth::session::{migrate_legacy_tokens, TokenSetPersistence};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepareError {
    /// Genuinely no session (logged out): idle silently until the app logs in.
    NoSession,
    /// Keyring/store transient failure: retry with backoff, keep tokens.
    StoreUnavailable,
    /// Refresh grant rejected: show one "Inloggen vereist" notice and stop
    /// polling until a new login exists (tokens are NOT cleared by us).
    Rejected,
    /// Network/5xx/parse failure during refresh: transient backoff.
    Transient(String),
}

/// Compact, secret-free Dutch error label for logs/heartbeat.
pub fn sanitize_client_error(err: &ClientError) -> String {
    match err {
        ClientError::NotAuthenticated
        | ClientError::TokenRefreshRejected(_)
        | ClientError::Unauthorized(_)
        | ClientError::TokenExpiredRetryable(_) => "Inloggen vereist".to_string(),
        ClientError::TokenRefreshFailed(_) | ClientError::RequestFailed(_) => {
            "Geen verbinding met Magister".to_string()
        }
        ClientError::ParseFailed(_) => "Onverwacht antwoord van Magister".to_string(),
        ClientError::RateLimited => "Te veel verzoeken naar Magister".to_string(),
        ClientError::ApiError(429, _) => "Te veel verzoeken naar Magister".to_string(),
        ClientError::ApiError(503, _) => "Magister is tijdelijk niet beschikbaar".to_string(),
        ClientError::ApiError(status, _) => format!("Magister gaf een fout (HTTP {status})"),
    }
}

/// Load tokens (keyring + metadata, with legacy migration), create a
/// background-only client (`set_data_dir`, never foreground), and ensure the
/// access token is valid. Never logs token values, person id or school URL.
pub async fn prepare_client(data_dir: &Path) -> Result<MagisterClient, PrepareError> {
    let token_set = match TokenSetPersistence::load_detailed(data_dir) {
        Ok(Some(ts)) => ts,
        Ok(None) => match migrate_legacy_tokens(data_dir) {
            Some(ts) => ts,
            None => return Err(PrepareError::NoSession),
        },
        Err(_) => {
            log::warn!("tokenopslag tijdelijk niet leesbaar; tokens blijven behouden");
            return Err(PrepareError::StoreUnavailable);
        }
    };
    let mut client = MagisterClient::new();
    client.token_set = Some(token_set);
    client.set_data_dir(data_dir.to_path_buf());
    match client.ensure_valid_token().await {
        Ok(_) => Ok(client),
        Err(e) if e.is_rejected() => Err(PrepareError::Rejected),
        Err(e) => Err(PrepareError::Transient(sanitize_client_error(&e))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use friday_auth::TokenSet;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "friday-notifier-auth-{}-{}",
            std::process::id(),
            name
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitized_errors_never_include_raw_values_or_urls() {
        let secret = "https://school.example/api?token=SUPERSECRET-TOKEN";
        for err in [
            ClientError::RequestFailed(secret.into()),
            ClientError::ApiError(500, secret.into()),
            ClientError::TokenRefreshRejected(secret.into()),
            ClientError::TokenRefreshFailed(secret.into()),
            ClientError::ParseFailed(secret.into()),
        ] {
            let label = sanitize_client_error(&err);
            assert!(!label.contains("SUPERSECRET"));
            assert!(!label.contains("school.example"));
        }
        assert_eq!(
            sanitize_client_error(&ClientError::TokenRefreshRejected("dead".into())),
            "Inloggen vereist"
        );
        assert_eq!(
            sanitize_client_error(&ClientError::ApiError(503, "x".into())),
            "Magister is tijdelijk niet beschikbaar"
        );
    }

    #[tokio::test]
    async fn missing_tokens_is_no_session_without_touching_keyring() {
        let dir = temp_dir("missing");
        let result = prepare_client(&dir).await;
        assert_eq!(result.err(), Some(PrepareError::NoSession));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn corrupt_tokens_metadata_is_store_unavailable_not_panic() {
        let dir = temp_dir("corrupt");
        std::fs::write(dir.join("tokens.json"), "not json {{{").unwrap();
        let result = prepare_client(&dir).await;
        // load_detailed returns Err(corrupt) -> StoreUnavailable, tokens kept.
        assert_eq!(result.err(), Some(PrepareError::StoreUnavailable));
        assert!(dir.join("tokens.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refresh_lock_protocol_is_shared_with_app() {
        // Compile-time/API proof that the notifier uses the same shared
        // 30 s acquire_refresh_lock helper (friday-auth tests exercise the
        // lock contention/staleness behavior in depth).
        let dir = temp_dir("lock");
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let held = rt.block_on(MagisterClient::acquire_refresh_lock(&dir));
        assert!(held.is_some());
        drop(held);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn token_set_type_is_shared() {
        let _ts: Option<TokenSet> = None;
    }
}
