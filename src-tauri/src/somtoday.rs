//! Somtoday desktop login and session lifecycle (off by default: cargo feature
//! `somtoday`).
//!
//! Desktop-only integration for Stage 2 (plan v5 §7):
//! - embedded incognito login window (`somtoday-login`) with `on_navigation`
//!   callback interception for `somtoday://...` (no scheme registration, no
//!   script injection, no devtools);
//! - paste fallback: authorize URL returned to the frontend, completed with a
//!   forgiving pasted callback parser from `somtoday-core`;
//! - secrets live ONLY in the OS keyring via
//!   `friday_auth::secure_store::{set_secret,get_secret,delete_secret}` under
//!   `somtoday_*` names (never `magister_*`);
//! - one refresh attempt per expiry, cross-process 30 s `somtoday_refresh.lock`
//!   and in-process staleness guard, single-use refresh tokens persisted before
//!   returning the new access token;
//! - the commands exist in default builds too, where they return a secret-free
//!   "not enabled in this build" error.
//!
//! Never log tokens, authorization codes, cookies, PKCE verifiers, passwords or
//! query strings. Never return token values to the frontend.

use serde::Serialize;

/// Secret-free error returned when `src-tauri` is built without `somtoday`.
pub const DISABLED_MESSAGE: &str = "Somtoday is niet ingeschakeld in deze build.";
/// Secret-free error on mobile targets (Stage 2 is desktop login only).
pub const DESKTOP_ONLY_MESSAGE: &str = "Somtoday-inloggen is alleen beschikbaar in de desktop-app.";
/// Secret-free error when the probe test-mode feature is not compiled in.
pub const PROBE_DISABLED_MESSAGE: &str = "Somtoday-testmodus is niet ingeschakeld in deze build.";

/// Non-secret session summary sent to the frontend (events and status helper).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SomtodaySummary {
    pub school_name: Option<String>,
    pub student_id: Option<String>,
    pub tenant_uuid: Option<String>,
    pub authenticated: bool,
}

impl SomtodaySummary {
    pub fn logged_out() -> Self {
        Self {
            school_name: None,
            student_id: None,
            tenant_uuid: None,
            authenticated: false,
        }
    }
}

/// Tri-state restore result, serialized as `restored | logged_out | unavailable`
/// (same snake_case shape as `commands::auth::RestoreSessionStatus`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SomtodayRestoreStatus {
    Restored,
    LoggedOut,
    Unavailable,
}

/// Managed Tauri state for the Somtoday desktop session.
pub struct SomtodayState {
    #[cfg(all(
        feature = "somtoday",
        not(any(target_os = "android", target_os = "ios"))
    ))]
    inner: std::sync::Arc<desktop::Inner>,
}

impl SomtodayState {
    pub fn new() -> Self {
        #[cfg(all(
            feature = "somtoday",
            not(any(target_os = "android", target_os = "ios"))
        ))]
        {
            Self {
                inner: std::sync::Arc::new(desktop::Inner::new()),
            }
        }
        #[cfg(not(all(
            feature = "somtoday",
            not(any(target_os = "android", target_os = "ios"))
        )))]
        {
            Self {}
        }
    }
}

impl Default for SomtodayState {
    fn default() -> Self {
        Self::new()
    }
}

/// Open the embedded incognito Somtoday login window.
///
/// Emits `somtoday-auth-success` (secret-free [`SomtodaySummary`]) or
/// `somtoday-auth-error` (secret-free Dutch string) and closes the window.
#[tauri::command]
pub async fn start_somtoday_login(
    app: tauri::AppHandle,
    state: tauri::State<'_, SomtodayState>,
) -> Result<(), String> {
    #[cfg(feature = "somtoday")]
    {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            return desktop::start_somtoday_login(app, state.inner.clone()).await;
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = (&app, &state);
            return Err(DESKTOP_ONLY_MESSAGE.to_string());
        }
    }
    #[cfg(not(feature = "somtoday"))]
    {
        let _ = (&app, &state);
        Err(DISABLED_MESSAGE.to_string())
    }
}

/// Create a new PKCE flow for the paste fallback and return the native
/// authorize URL (no `tenant_uuid`, so Somtoday shows its school picker).
#[tauri::command]
pub async fn start_somtoday_paste_login(
    state: tauri::State<'_, SomtodayState>,
) -> Result<String, String> {
    #[cfg(feature = "somtoday")]
    {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            return desktop::start_somtoday_paste_login(state.inner.clone()).await;
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = &state;
            return Err(DESKTOP_ONLY_MESSAGE.to_string());
        }
    }
    #[cfg(not(feature = "somtoday"))]
    {
        let _ = &state;
        Err(DISABLED_MESSAGE.to_string())
    }
}

/// Complete the paste fallback with a pasted `somtoday://...` callback URL,
/// DevTools `location:` line or bare code. Consumes the pending flow once; one
/// exchange attempt per paste and never retries on state mismatch.
#[tauri::command]
pub async fn complete_somtoday_paste_login(
    app: tauri::AppHandle,
    pasted: String,
    state: tauri::State<'_, SomtodayState>,
) -> Result<SomtodaySummary, String> {
    #[cfg(feature = "somtoday")]
    {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            return desktop::complete_somtoday_paste_login(app, state.inner.clone(), pasted).await;
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = (&app, &pasted, &state);
            return Err(DESKTOP_ONLY_MESSAGE.to_string());
        }
    }
    #[cfg(not(feature = "somtoday"))]
    {
        let _ = (&app, &pasted, &state);
        Err(DISABLED_MESSAGE.to_string())
    }
}

/// Restore the stored Somtoday session (refresh if near expiry). Tri-state:
/// `restored`, `logged_out` (no session or refresh rejected) or `unavailable`
/// (transient/store failure — tokens are kept).
#[tauri::command]
pub async fn restore_somtoday_session(
    app: tauri::AppHandle,
    state: tauri::State<'_, SomtodayState>,
) -> Result<SomtodayRestoreStatus, String> {
    #[cfg(feature = "somtoday")]
    {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            return desktop::restore_somtoday_session(app, state.inner.clone()).await;
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = (&app, &state);
            return Err(DESKTOP_ONLY_MESSAGE.to_string());
        }
    }
    #[cfg(not(feature = "somtoday"))]
    {
        let _ = (&app, &state);
        Err(DISABLED_MESSAGE.to_string())
    }
}

/// Same tri-state status as [`restore_somtoday_session`] (validates/refreshes
/// the stored session once if needed). Exists as a status-oriented command
/// name for the Stage 2 login UI.
#[tauri::command]
pub async fn get_somtoday_session_status(
    app: tauri::AppHandle,
    state: tauri::State<'_, SomtodayState>,
) -> Result<SomtodayRestoreStatus, String> {
    #[cfg(feature = "somtoday")]
    {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            return desktop::restore_somtoday_session(app, state.inner.clone()).await;
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = (&app, &state);
            return Err(DESKTOP_ONLY_MESSAGE.to_string());
        }
    }
    #[cfg(not(feature = "somtoday"))]
    {
        let _ = (&app, &state);
        Err(DISABLED_MESSAGE.to_string())
    }
}

/// Return only non-secret session metadata (`schoolName`, `studentId`,
/// `tenantUuid`, `authenticated`). Never returns token values.
#[tauri::command]
pub async fn somtoday_session_summary(
    state: tauri::State<'_, SomtodayState>,
) -> Result<SomtodaySummary, String> {
    #[cfg(feature = "somtoday")]
    {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            return desktop::somtoday_session_summary(state.inner.clone()).await;
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = &state;
            return Err(DESKTOP_ONLY_MESSAGE.to_string());
        }
    }
    #[cfg(not(feature = "somtoday"))]
    {
        let _ = &state;
        Err(DISABLED_MESSAGE.to_string())
    }
}

/// Clear the stored Somtoday session secret and in-memory state. A full
/// IndexedDB/localStorage wipe is Stage 6 wiring.
#[tauri::command]
pub async fn logout_somtoday(state: tauri::State<'_, SomtodayState>) -> Result<(), String> {
    #[cfg(feature = "somtoday")]
    {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            return desktop::logout_somtoday(state.inner.clone()).await;
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = &state;
            return Err(DESKTOP_ONLY_MESSAGE.to_string());
        }
    }
    #[cfg(not(feature = "somtoday"))]
    {
        let _ = &state;
        Err(DISABLED_MESSAGE.to_string())
    }
}

/// Read-only Somtoday data operation against the stored desktop session.
///
/// `op` is one of the plan §6 read-only ops (`account`, `schoolyears`,
/// `calendar`, `grades`, `recent_grades`, `message_folders`, `messages`,
/// `message`, `absences`); `args` defaults to `{}`. Returns JSON already in
/// Friday's `src/lib/types.ts` shapes. Errors are secret-free Dutch strings.
#[tauri::command]
pub async fn somtoday_call(
    app: tauri::AppHandle,
    state: tauri::State<'_, SomtodayState>,
    op: String,
    args: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    #[cfg(feature = "somtoday")]
    {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            return desktop::somtoday_call(app, state.inner.clone(), op, args).await;
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = (&app, &state, &op, &args);
            return Err(DESKTOP_ONLY_MESSAGE.to_string());
        }
    }
    #[cfg(not(feature = "somtoday"))]
    {
        let _ = (&app, &state, &op, &args);
        Err(DISABLED_MESSAGE.to_string())
    }
}

/// True only when the desktop build includes the Stage 4 test mode
/// (`somtoday-probe`, off by default and absent from release builds).
#[tauri::command]
pub fn somtoday_probe_available() -> bool {
    cfg!(all(
        feature = "somtoday-probe",
        not(any(target_os = "android", target_os = "ios"))
    ))
}

/// Run the Somtoday test probe on the stored session and return the redacted
/// [`somtoday_core::probe::ProbeReport`] JSON. Login/session failures still
/// return `Ok(report)` (a saveable failure report); only serialization errors
/// become `Err`.
#[tauri::command]
pub async fn somtoday_probe_run(
    app: tauri::AppHandle,
    state: tauri::State<'_, SomtodayState>,
) -> Result<serde_json::Value, String> {
    #[cfg(all(
        feature = "somtoday-probe",
        not(any(target_os = "android", target_os = "ios"))
    ))]
    {
        return desktop::probe_run(app, state.inner.clone()).await;
    }
    #[cfg(not(feature = "somtoday-probe"))]
    {
        let _ = (&app, &state);
        Err(PROBE_DISABLED_MESSAGE.to_string())
    }
    #[cfg(all(
        feature = "somtoday-probe",
        any(target_os = "android", target_os = "ios")
    ))]
    {
        let _ = (&app, &state);
        Err(DESKTOP_ONLY_MESSAGE.to_string())
    }
}

/// Build a saveable failure report from the last desktop login trace. The
/// optional raw `error` parameter is deliberately ignored for the report
/// content (never included, logged or persisted); the safe error class comes
/// from the core trace/manual mapping.
#[tauri::command]
pub async fn somtoday_probe_failure_report(
    state: tauri::State<'_, SomtodayState>,
    error: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(all(
        feature = "somtoday-probe",
        not(any(target_os = "android", target_os = "ios"))
    ))]
    {
        let _ = error;
        return desktop::probe_failure_report(state.inner.clone()).await;
    }
    #[cfg(not(feature = "somtoday-probe"))]
    {
        let _ = (&state, &error);
        Err(PROBE_DISABLED_MESSAGE.to_string())
    }
    #[cfg(all(
        feature = "somtoday-probe",
        any(target_os = "android", target_os = "ios")
    ))]
    {
        let _ = (&state, &error);
        Err(DESKTOP_ONLY_MESSAGE.to_string())
    }
}

/// Test the stored refresh token once under the existing 30 s refresh lock and
/// staleness guard, persisting rotated tokens before returning. Returns only
/// secret-free status (`ok`, `refreshTokenPresent`, `rotated`, `detail?`,
/// `loginTrace?`), never tokens. A rejected grant clears the stored session;
/// a transient failure keeps it.
#[tauri::command]
pub async fn somtoday_probe_refresh(
    app: tauri::AppHandle,
    state: tauri::State<'_, SomtodayState>,
) -> Result<serde_json::Value, String> {
    #[cfg(all(
        feature = "somtoday-probe",
        not(any(target_os = "android", target_os = "ios"))
    ))]
    {
        return desktop::probe_refresh(app, state.inner.clone()).await;
    }
    #[cfg(not(feature = "somtoday-probe"))]
    {
        let _ = (&app, &state);
        Err(PROBE_DISABLED_MESSAGE.to_string())
    }
    #[cfg(all(
        feature = "somtoday-probe",
        any(target_os = "android", target_os = "ios")
    ))]
    {
        let _ = (&app, &state);
        Err(DESKTOP_ONLY_MESSAGE.to_string())
    }
}

/// Save the redacted test report JSON through the OS save dialog (desktop).
/// Returns the chosen path; a cancelled dialog returns a safe Dutch error.
#[tauri::command]
pub async fn somtoday_probe_save(
    app: tauri::AppHandle,
    report_json: String,
) -> Result<String, String> {
    #[cfg(all(
        feature = "somtoday-probe",
        not(any(target_os = "android", target_os = "ios"))
    ))]
    {
        return desktop::probe_save(app, report_json).await;
    }
    #[cfg(not(feature = "somtoday-probe"))]
    {
        let _ = (&app, &report_json);
        Err(PROBE_DISABLED_MESSAGE.to_string())
    }
    #[cfg(all(
        feature = "somtoday-probe",
        any(target_os = "android", target_os = "ios")
    ))]
    {
        let _ = (&app, &report_json);
        Err(DESKTOP_ONLY_MESSAGE.to_string())
    }
}

#[cfg(all(
    feature = "somtoday",
    not(any(target_os = "android", target_os = "ios"))
))]
mod desktop {
    use std::future::Future;
    use std::path::{Path, PathBuf};
    use std::pin::Pin;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use chrono::{DateTime, Utc};
    use friday_auth::secure_store;
    use serde::{Deserialize, Serialize};
    use somtoday_core::auth::{self, AuthFlow, TokenError, TokenSet};
    use somtoday_core::client::{
        ApiClient, ClientError, GetOptions, StaticTokenSource, TokenSource,
    };
    use somtoday_core::constants::{default_endpoints, Endpoints};
    use somtoday_core::probe::{run_probe_with_login, LoginTrace, ProbeOptions, ProbeReport};
    use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

    use super::{SomtodayRestoreStatus, SomtodaySummary};

    /// New keyring entry name reserved for Somtoday (never `magister_*`).
    pub(super) const SESSION_KEY: &str = "somtoday_session_v2";
    const REFRESH_LOCK_FILE: &str = "somtoday_refresh.lock";
    const EXPIRY_MARGIN_SECS: i64 = 60;
    const STORE_READ_ERR: &str = "Somtoday-sessie kon niet worden gelezen.";
    const STORE_WRITE_ERR: &str = "Somtoday-sessie kon niet worden opgeslagen.";
    const STORE_CLEAR_ERR: &str = "Somtoday-sessie kon niet worden gewist.";
    const LOGIN_WINDOW_LABEL: &str = "somtoday-login";

    /// In-process state shared with the navigation callback task.
    pub(super) struct Inner {
        pending: Mutex<Option<AuthFlow>>,
        session: tokio::sync::Mutex<Option<TokenSet>>,
        /// True when a rotated token set could not be written to the keyring
        /// yet; it must be persisted before it is used again.
        persist_pending: AtomicBool,
        /// Last safe login/refresh trace (names/statuses only, never secrets)
        /// used by the Stage 4 test-mode failure report and probe report.
        last_login_trace: Mutex<Option<LoginTrace>>,
        http: reqwest::Client,
    }

    impl Inner {
        pub(super) fn new() -> Self {
            Self {
                pending: Mutex::new(None),
                session: tokio::sync::Mutex::new(None),
                persist_pending: AtomicBool::new(false),
                last_login_trace: Mutex::new(None),
                http: crate::tls::new_client(),
            }
        }
    }

    fn set_last_trace(shared: &Inner, trace: LoginTrace) {
        if let Ok(mut guard) = shared.last_login_trace.lock() {
            *guard = Some(trace);
        }
    }

    fn merge_last_trace(shared: &Inner, trace: LoginTrace) {
        if let Ok(mut guard) = shared.last_login_trace.lock() {
            let base = guard.take().unwrap_or_default();
            *guard = Some(base.merged(trace));
        }
    }

    fn last_trace_or_default(shared: &Inner) -> LoginTrace {
        shared
            .last_login_trace
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
            .unwrap_or_default()
    }

    fn safe_error_class(value: &str) -> String {
        let cleaned: String = value
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
            .take(64)
            .collect();
        if cleaned.is_empty() {
            "login_failed".to_string()
        } else {
            cleaned
        }
    }

    fn callback_failure_trace(error: &auth::AuthError) -> LoginTrace {
        let mut trace = LoginTrace::default();
        if let auth::AuthError::OAuthError(code) = error {
            trace.record_oauth_error_code(code);
        }
        trace.finish_error(auth::auth_error_class(error));
        trace
    }

    /// Keyring JSON payload: token set + non-secret metadata together in one
    /// atomic keyring write. Deliberately no `Debug`.
    #[derive(Clone, Serialize, Deserialize)]
    struct StoredTokenSet {
        access_token: String,
        refresh_token: String,
        expires_at: DateTime<Utc>,
        api_base_url: String,
        client_id: String,
        #[serde(default)]
        id_token: Option<String>,
        #[serde(default)]
        tenant_uuid: Option<String>,
        #[serde(default)]
        school_name: Option<String>,
        #[serde(default)]
        given_name: Option<String>,
        #[serde(default)]
        affiliation: Vec<String>,
        #[serde(default)]
        student_id: Option<String>,
    }

    impl From<&TokenSet> for StoredTokenSet {
        fn from(ts: &TokenSet) -> Self {
            Self {
                access_token: ts.access_token.clone(),
                refresh_token: ts.refresh_token.clone(),
                expires_at: ts.expires_at,
                api_base_url: ts.api_base_url.clone(),
                client_id: ts.client_id.clone(),
                id_token: ts.id_token.clone(),
                tenant_uuid: ts.tenant_uuid.clone(),
                school_name: ts.school_name.clone(),
                given_name: ts.given_name.clone(),
                affiliation: ts.affiliation.clone(),
                student_id: ts.student_id.clone(),
            }
        }
    }

    impl From<StoredTokenSet> for TokenSet {
        fn from(stored: StoredTokenSet) -> Self {
            Self {
                access_token: stored.access_token,
                refresh_token: stored.refresh_token,
                expires_at: stored.expires_at,
                api_base_url: stored.api_base_url,
                client_id: stored.client_id,
                id_token: stored.id_token,
                tenant_uuid: stored.tenant_uuid,
                school_name: stored.school_name,
                given_name: stored.given_name,
                affiliation: stored.affiliation,
                student_id: stored.student_id,
            }
        }
    }

    fn save_stored(ts: &TokenSet) -> Result<(), String> {
        let stored = StoredTokenSet::from(ts);
        let raw = serde_json::to_string(&stored).map_err(|_| STORE_WRITE_ERR.to_string())?;
        secure_store::set_secret(SESSION_KEY, &raw).map_err(|_| {
            log::warn!("somtoday: keyring write failed");
            STORE_WRITE_ERR.to_string()
        })
    }

    fn load_stored() -> Result<Option<TokenSet>, String> {
        match secure_store::get_secret(SESSION_KEY) {
            Ok(None) => Ok(None),
            Ok(Some(raw)) => serde_json::from_str::<StoredTokenSet>(&raw)
                .map(|stored| Some(TokenSet::from(stored)))
                .map_err(|_| STORE_READ_ERR.to_string()),
            Err(_) => {
                log::warn!("somtoday: keyring read failed");
                Err(STORE_READ_ERR.to_string())
            }
        }
    }

    fn clear_stored() -> Result<(), String> {
        secure_store::delete_secret(SESSION_KEY).map_err(|_| {
            log::warn!("somtoday: keyring delete failed");
            STORE_CLEAR_ERR.to_string()
        })
    }

    async fn load_stored_blocking() -> Result<Option<TokenSet>, String> {
        tokio::task::spawn_blocking(load_stored)
            .await
            .map_err(|_| STORE_READ_ERR.to_string())?
    }

    async fn save_stored_blocking(ts: TokenSet) -> Result<(), String> {
        tokio::task::spawn_blocking(move || save_stored(&ts))
            .await
            .map_err(|_| STORE_WRITE_ERR.to_string())?
    }

    async fn clear_stored_blocking() -> Result<(), String> {
        tokio::task::spawn_blocking(clear_stored)
            .await
            .map_err(|_| STORE_CLEAR_ERR.to_string())?
    }

    fn is_near_expiry(ts: &TokenSet) -> bool {
        ts.expires_at <= Utc::now() + chrono::Duration::seconds(EXPIRY_MARGIN_SECS)
    }

    fn trimmed(value: &Option<String>) -> Option<String> {
        value
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(ToString::to_string)
    }

    fn summary_from_tokens(ts: &TokenSet) -> SomtodaySummary {
        SomtodaySummary {
            school_name: trimmed(&ts.school_name),
            student_id: trimmed(&ts.student_id),
            tenant_uuid: trimmed(&ts.tenant_uuid),
            authenticated: true,
        }
    }

    fn value_to_id(value: &serde_json::Value) -> Option<String> {
        match value {
            serde_json::Value::Number(number) => number
                .as_i64()
                .map(|v| v.to_string())
                .or_else(|| number.as_u64().map(|v| v.to_string())),
            serde_json::Value::String(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            }
            _ => None,
        }
    }

    /// Extract the first numeric `leerlingId` from
    /// `GET /account/me?additional=restricties`
    /// (`additionalObjects.restricties.items[]`).
    fn extract_student_id_from_account_me(body: &serde_json::Value) -> Option<String> {
        let items = body
            .pointer("/additionalObjects/restricties/items")
            .and_then(serde_json::Value::as_array)?;
        items
            .iter()
            .find_map(|item| item.get("leerlingId").and_then(value_to_id))
    }

    async fn resolve_student_id(shared: &Inner, tokens: &TokenSet) -> Result<String, String> {
        if let Some(id) = trimmed(&tokens.student_id) {
            return Ok(id);
        }
        let source = Arc::new(StaticTokenSource::new(
            tokens.access_token.clone(),
            tokens.api_base_url.clone(),
        ));
        let client = ApiClient::with_http(shared.http.clone(), source);
        let response = client
            .get(
                "account/me",
                Some(&[("additional", "restricties")]),
                &GetOptions::platinum(),
            )
            .await
            .map_err(|error| match error {
                ClientError::RefreshRejected { .. } | ClientError::TokenRejected { .. } => {
                    "Somtoday weigerde het toegangstoken. Log opnieuw in.".to_string()
                }
                ClientError::ApiNotAvailable { .. } => {
                    "Somtoday-accountgegevens zijn niet beschikbaar voor dit account.".to_string()
                }
                _ => "Somtoday-accountgegevens konden niet worden opgehaald.".to_string(),
            })?;
        extract_student_id_from_account_me(&response.body)
            .ok_or_else(|| "Geen leerling-id gevonden bij dit Somtoday-account.".to_string())
    }

    fn merge_refreshed_metadata(fresh: &mut TokenSet, previous: &TokenSet) {
        if fresh.id_token.is_none() {
            fresh.id_token = previous.id_token.clone();
            if fresh.school_name.is_none() {
                fresh.school_name = previous.school_name.clone();
            }
            if fresh.given_name.is_none() {
                fresh.given_name = previous.given_name.clone();
            }
        }
        if fresh.affiliation.is_empty() {
            fresh.affiliation = previous.affiliation.clone();
        }
        // A refresh must never turn a persisted student login into another
        // affiliation just because the response omitted/replaced claims.
        if !fresh.is_student() && previous.is_student() {
            fresh.affiliation = previous.affiliation.clone();
        }
        if fresh.tenant_uuid.is_none() {
            fresh.tenant_uuid = previous.tenant_uuid.clone();
        }
        if fresh.student_id.is_none() {
            fresh.student_id = previous.student_id.clone();
        }
    }

    /// Verify/parse the callback, exchange the code ONCE, require `student`,
    /// resolve the student id, persist the session before returning metadata.
    /// Keeps the safe login trace for the Stage 4 test-mode report.
    async fn finish_login_from_code(
        shared: &Inner,
        code: &str,
        code_verifier: &str,
    ) -> Result<SomtodaySummary, String> {
        let endpoints = default_endpoints();
        let (exchange_result, mut trace) =
            auth::exchange_code_traced(&shared.http, &endpoints, code, code_verifier, None).await;
        let mut tokens = match exchange_result {
            Ok(tokens) => tokens,
            Err(error) => {
                set_last_trace(shared, trace);
                return Err(error.to_string());
            }
        };
        // Exchange already requires student; keep the invariant double-check
        // without losing the trace on failure.
        if let Err(error) = tokens.require_student() {
            trace.finish_error(auth::auth_error_class(&error));
            set_last_trace(shared, trace);
            return Err(error.to_string());
        }
        let student_id = match resolve_student_id(shared, &tokens).await {
            Ok(id) => id,
            Err(message) => {
                trace.finish_error("student_id_unavailable");
                set_last_trace(shared, trace);
                return Err(message);
            }
        };
        tokens.student_id = Some(student_id);
        let summary = summary_from_tokens(&tokens);
        // Persist before putting the session into memory / handing metadata back.
        if let Err(message) = save_stored_blocking(tokens.clone()).await {
            trace.finish_error("session_store_failed");
            set_last_trace(shared, trace);
            return Err(message);
        }
        #[cfg(feature = "somtoday-probe")]
        {
            // Best-effort GET-only inspection of the school sign-in page to
            // record field names / SSO presence in the report. Never blocks
            // login on failure and never posts a form.
            if let Some(tenant) = tokens
                .tenant_uuid
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                if let Ok(Ok(inspection)) = tokio::time::timeout(
                    Duration::from_secs(5),
                    somtoday_core::password::inspect_login_page(&endpoints, Some(tenant)),
                )
                .await
                {
                    trace.record_login_page(somtoday_core::probe::LoginPageTrace {
                        field_names: inspection.field_names,
                        has_username: inspection.has_username,
                        has_password: inspection.has_password,
                        sso_links_present: !inspection.sso_providers.is_empty(),
                        sso_provider_count: inspection.sso_providers.len(),
                    });
                }
            }
        }
        set_last_trace(shared, trace);
        *shared.session.lock().await = Some(tokens);
        Ok(summary)
    }

    async fn handle_window_callback(
        shared: &Arc<Inner>,
        redirect_url: String,
        flow: AuthFlow,
    ) -> Result<SomtodaySummary, String> {
        let callback = match auth::parse_callback_url(&redirect_url) {
            Ok(callback) => callback,
            Err(error) => {
                set_last_trace(shared, callback_failure_trace(&error));
                return Err(error.to_string());
            }
        };
        if let Err(error) = flow.verify_state(callback.state.as_deref()) {
            let mut trace = LoginTrace::default();
            trace.set_state(somtoday_core::probe::StateCheck::Mismatch);
            trace.finish_error(auth::auth_error_class(&error));
            set_last_trace(shared, trace);
            return Err(error.to_string());
        }
        finish_login_from_code(shared, &callback.code, &flow.code_verifier).await
    }

    pub(super) async fn start_somtoday_login(
        app: AppHandle,
        shared: Arc<Inner>,
    ) -> Result<(), String> {
        let flow = AuthFlow::new();
        let endpoints = default_endpoints();
        // No tenant_uuid: Somtoday's own login page shows the school picker.
        let authorize_url = flow.authorize_url_with(&endpoints, None);

        if let Some(window) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
            let _ = window.destroy();
        }

        {
            let mut pending = shared
                .pending
                .lock()
                .map_err(|_| "Somtoday-login kon niet worden gestart.".to_string())?;
            *pending = Some(flow);
        }

        let parsed = url::Url::parse(&authorize_url)
            .map_err(|_| "Ongeldige Somtoday-inloglink.".to_string())?;
        let shared_for_nav = shared.clone();
        let app_for_nav = app.clone();

        WebviewWindowBuilder::new(&app, LOGIN_WINDOW_LABEL, WebviewUrl::External(parsed))
            .title("Somtoday")
            .inner_size(500.0, 700.0)
            .resizable(false)
            .incognito(true)
            .devtools(false)
            .center()
            .on_navigation(move |nav_url: &url::Url| {
                let nav = nav_url.as_str();
                if !nav.starts_with("somtoday://") {
                    return true;
                }
                // Take the pending flow synchronously so duplicate navigation
                // callbacks cannot exchange the same code twice.
                let flow = shared_for_nav
                    .pending
                    .lock()
                    .ok()
                    .and_then(|mut pending| pending.take());
                let Some(flow) = flow else {
                    return false;
                };
                let shared_task = shared_for_nav.clone();
                let app_task = app_for_nav.clone();
                let redirect_url = nav.to_string();

                tauri::async_runtime::spawn(async move {
                    match handle_window_callback(&shared_task, redirect_url, flow).await {
                        Ok(summary) => {
                            app_task.emit("somtoday-auth-success", summary).ok();
                        }
                        Err(error) => {
                            app_task.emit("somtoday-auth-error", error).ok();
                        }
                    }
                    if let Some(window) = app_task.get_webview_window(LOGIN_WINDOW_LABEL) {
                        let _ = window.destroy();
                    }
                });
                false
            })
            .build()
            .map_err(|_| "Somtoday-inlogvenster kon niet worden geopend.".to_string())?;
        Ok(())
    }

    pub(super) async fn start_somtoday_paste_login(shared: Arc<Inner>) -> Result<String, String> {
        let flow = AuthFlow::new();
        let endpoints = default_endpoints();
        let authorize_url = flow.authorize_url_with(&endpoints, None);
        {
            let mut pending = shared
                .pending
                .lock()
                .map_err(|_| "Somtoday-login kon niet worden gestart.".to_string())?;
            *pending = Some(flow);
        }
        Ok(authorize_url)
    }

    pub(super) async fn complete_somtoday_paste_login(
        app: AppHandle,
        shared: Arc<Inner>,
        pasted: String,
    ) -> Result<SomtodaySummary, String> {
        let flow = {
            let mut pending = shared
                .pending
                .lock()
                .map_err(|_| "Somtoday-login kon niet worden voltooid.".to_string())?;
            pending.take()
        };
        let Some(flow) = flow else {
            let message = "Er is geen Somtoday-login gestart. Start opnieuw.".to_string();
            let mut trace = LoginTrace::default();
            trace.finish_error("login_not_started");
            set_last_trace(&shared, trace);
            app.emit("somtoday-auth-error", message.clone()).ok();
            return Err(message);
        };
        let callback = match auth::parse_paste_callback(&pasted, Some(&flow.state)) {
            Ok(callback) => callback,
            Err(error) => {
                set_last_trace(&shared, callback_failure_trace(&error));
                let message = error.to_string();
                app.emit("somtoday-auth-error", message.clone()).ok();
                return Err(message);
            }
        };
        match finish_login_from_code(&shared, &callback.code, &flow.code_verifier).await {
            Ok(summary) => {
                app.emit("somtoday-auth-success", summary.clone()).ok();
                Ok(summary)
            }
            Err(message) => {
                app.emit("somtoday-auth-error", message.clone()).ok();
                Err(message)
            }
        }
    }

    /// Cross-process exclusive lock for the Somtoday refresh critical section.
    /// Same 30 s timeout/fail-open pattern as `friday-auth`'s Magister lock but
    /// on a separate `somtoday_refresh.lock` file.
    async fn acquire_refresh_lock(dir: &Path) -> Option<std::fs::File> {
        let dir = dir.to_path_buf();
        let fut = tokio::task::spawn_blocking(move || {
            let _ = std::fs::create_dir_all(&dir);
            let file = std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .open(dir.join(REFRESH_LOCK_FILE))
                .ok()?;
            // fs4 1.x `lock` (UFCS because std::fs::File has an inherent lock).
            fs4::FileExt::lock(&file).ok()?;
            Some(file)
        });
        match tokio::time::timeout(Duration::from_secs(30), fut).await {
            Ok(Ok(Some(file))) => Some(file),
            Ok(Ok(None)) => {
                log::warn!(
                    "somtoday acquire_refresh_lock: failed to open/lock {REFRESH_LOCK_FILE} (fail-open)"
                );
                None
            }
            Ok(Err(_)) => {
                log::warn!("somtoday acquire_refresh_lock: join error (fail-open)");
                None
            }
            Err(_) => {
                log::warn!("somtoday acquire_refresh_lock timeout after 30s (fail-open)");
                None
            }
        }
    }

    #[derive(Debug)]
    enum SessionFailure {
        LoggedOut,
        Unavailable(String),
    }

    /// Refresh the access token when near expiry (or when `force_after` names
    /// a token the server just rejected). The caller holds the session mutex;
    /// the refresh-token POST is a single attempt (single-use tokens).
    async fn ensure_valid_session_impl(
        shared: &Inner,
        data_dir: Option<&Path>,
        force_after: Option<&str>,
    ) -> Result<TokenSet, SessionFailure> {
        let mut guard = shared.session.lock().await;
        let current = guard.clone().ok_or(SessionFailure::LoggedOut)?;
        if shared.persist_pending.load(Ordering::SeqCst) {
            if let Err(error) = save_stored_blocking(current.clone()).await {
                return Err(SessionFailure::Unavailable(error));
            }
            shared.persist_pending.store(false, Ordering::SeqCst);
        }
        let needs_refresh = match force_after {
            Some(used) => current.access_token == used,
            None => is_near_expiry(&current),
        };
        if !needs_refresh {
            return Ok(current);
        }

        let previous = current;
        let _lock = match data_dir {
            Some(dir) => acquire_refresh_lock(dir).await,
            None => None,
        };

        // Staleness guard: another caller/process may have rotated (and saved)
        // the session while we waited for the lock. Adopt a fresh stored set
        // instead of spending our stale refresh token.
        let base = match load_stored_blocking().await {
            Ok(Some(disk)) => {
                let changed = disk.access_token != previous.access_token
                    || disk.refresh_token != previous.refresh_token;
                if changed {
                    if !is_near_expiry(&disk) {
                        *guard = Some(disk.clone());
                        return Ok(disk);
                    }
                    disk
                } else {
                    previous.clone()
                }
            }
            Ok(None) => {
                *guard = None;
                return Err(SessionFailure::LoggedOut);
            }
            Err(error) => return Err(SessionFailure::Unavailable(error)),
        };
        *guard = Some(base.clone());

        let endpoints: Endpoints = default_endpoints();
        log::info!("somtoday: refreshing access token");
        match auth::refresh_access_token(
            &shared.http,
            &endpoints,
            &base.refresh_token,
            &base.client_id,
        )
        .await
        {
            Ok(mut fresh) => {
                merge_refreshed_metadata(&mut fresh, &base);
                // Persist the rotated refresh/access tokens BEFORE returning the
                // new access token. If saving fails, keep the fresh set in
                // memory (the old refresh token is now spent) and report
                // unavailable so tokens are not silently wiped.
                if let Err(error) = save_stored_blocking(fresh.clone()).await {
                    *guard = Some(fresh);
                    shared.persist_pending.store(true, Ordering::SeqCst);
                    return Err(SessionFailure::Unavailable(error));
                }
                shared.persist_pending.store(false, Ordering::SeqCst);
                *guard = Some(fresh.clone());
                Ok(fresh)
            }
            Err(TokenError::Rejected { .. }) => {
                // If a concurrent refresh won a race (lock fail-open), adopt
                // its fresh on-disk session instead of logging out.
                if let Ok(Some(disk)) = load_stored_blocking().await {
                    let changed = disk.access_token != previous.access_token
                        || disk.refresh_token != previous.refresh_token;
                    if changed && !is_near_expiry(&disk) {
                        *guard = Some(disk.clone());
                        return Ok(disk);
                    }
                }
                *guard = None;
                shared.persist_pending.store(false, Ordering::SeqCst);
                let _ = clear_stored_blocking().await;
                Err(SessionFailure::LoggedOut)
            }
            Err(TokenError::Transient { .. }) => {
                // Transient/network/5xx: keep tokens and memory intact.
                Err(SessionFailure::Unavailable(
                    "Somtoday is even niet bereikbaar.".to_string(),
                ))
            }
        }
    }

    /// Normal session validation before use (refresh only when near expiry).
    async fn ensure_valid_session(
        shared: &Inner,
        data_dir: Option<&Path>,
    ) -> Result<TokenSet, SessionFailure> {
        ensure_valid_session_impl(shared, data_dir, None).await
    }

    /// TokenSource backed by the desktop keyring session: every probe GET uses
    /// the current access token, and a 401/bare-403 refresh goes through the
    /// same 30 s refresh lock + staleness guard, persisting rotated tokens
    /// before the retry uses them.
    struct DesktopTokenSource {
        shared: Arc<Inner>,
        data_dir: Option<PathBuf>,
    }

    impl DesktopTokenSource {
        async fn current(&self) -> Result<TokenSet, ClientError> {
            ensure_valid_session_impl(&self.shared, self.data_dir.as_deref(), None)
                .await
                .map_err(session_failure_to_client_error)
        }
    }

    fn session_failure_to_client_error(failure: SessionFailure) -> ClientError {
        match failure {
            SessionFailure::LoggedOut => ClientError::RefreshRejected {
                status: None,
                oauth_error: None,
            },
            SessionFailure::Unavailable(_) => ClientError::ServerError { status: 503 },
        }
    }

    impl TokenSource for DesktopTokenSource {
        fn access_token<'a>(
            &'a self,
        ) -> Pin<Box<dyn Future<Output = Result<String, ClientError>> + Send + 'a>> {
            Box::pin(async move { Ok(self.current().await?.access_token) })
        }

        fn api_base_url<'a>(
            &'a self,
        ) -> Pin<Box<dyn Future<Output = Result<String, ClientError>> + Send + 'a>> {
            Box::pin(async move {
                if let Some(tokens) = self.shared.session.lock().await.clone() {
                    return Ok(tokens.api_base_url);
                }
                match load_stored_blocking().await {
                    Ok(Some(tokens)) => Ok(tokens.api_base_url),
                    Ok(None) => Err(ClientError::RefreshRejected {
                        status: None,
                        oauth_error: None,
                    }),
                    Err(_) => Err(ClientError::ServerError { status: 503 }),
                }
            })
        }

        fn refresh_after_rejection<'a>(
            &'a self,
            used_token: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<String, ClientError>> + Send + 'a>> {
            let shared = self.shared.clone();
            let data_dir = self.data_dir.clone();
            let used = used_token.to_string();
            Box::pin(async move {
                match ensure_valid_session_impl(&shared, data_dir.as_deref(), Some(&used)).await {
                    Ok(tokens) => Ok(tokens.access_token),
                    Err(failure) => Err(session_failure_to_client_error(failure)),
                }
            })
        }
    }

    fn failure_report_value(
        trace: LoginTrace,
        error_class: &str,
    ) -> Result<serde_json::Value, String> {
        let report = ProbeReport::login_failure(trace, safe_error_class(error_class));
        serde_json::to_value(&report)
            .map_err(|_| "Testrapport kon niet worden geserialiseerd.".to_string())
    }

    pub(super) async fn probe_failure_report(
        shared: Arc<Inner>,
    ) -> Result<serde_json::Value, String> {
        let trace = last_trace_or_default(&shared);
        let error_class = trace
            .error_class
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "login_failed".to_string());
        failure_report_value(trace, &error_class)
    }

    pub(super) async fn probe_run(
        app: AppHandle,
        shared: Arc<Inner>,
    ) -> Result<serde_json::Value, String> {
        let data_dir = app.path().app_data_dir().ok();
        {
            let mut guard = shared.session.lock().await;
            if guard.is_none() {
                match load_stored_blocking().await {
                    Ok(Some(tokens)) => *guard = Some(tokens),
                    Ok(None) => {
                        drop(guard);
                        return failure_report_value(
                            last_trace_or_default(&shared),
                            "not_logged_in",
                        );
                    }
                    Err(_) => {
                        drop(guard);
                        return failure_report_value(
                            last_trace_or_default(&shared),
                            "store_unavailable",
                        );
                    }
                }
            }
        }
        let tokens = match ensure_valid_session(&shared, data_dir.as_deref()).await {
            Ok(tokens) => tokens,
            Err(SessionFailure::LoggedOut) => {
                return failure_report_value(last_trace_or_default(&shared), "session_rejected");
            }
            Err(SessionFailure::Unavailable(_)) => {
                return failure_report_value(last_trace_or_default(&shared), "session_unavailable");
            }
        };
        let student_id = match trimmed(&tokens.student_id) {
            Some(id) => id,
            None => match resolve_student_id(&shared, &tokens).await {
                Ok(id) => id,
                Err(_) => {
                    return failure_report_value(
                        last_trace_or_default(&shared),
                        "student_id_unavailable",
                    );
                }
            },
        };
        let source = Arc::new(DesktopTokenSource {
            shared: shared.clone(),
            data_dir,
        });
        let client = ApiClient::with_http(shared.http.clone(), source);
        let trace = last_trace_or_default(&shared);
        let report =
            run_probe_with_login(&client, &student_id, ProbeOptions::default(), trace).await;
        serde_json::to_value(&report)
            .map_err(|_| "Testrapport kon niet worden geserialiseerd.".to_string())
    }

    fn refresh_response(
        ok: bool,
        refresh_token_present: bool,
        rotated: bool,
        detail: Option<&str>,
        trace: Option<&LoginTrace>,
    ) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        map.insert("ok".to_string(), serde_json::Value::Bool(ok));
        map.insert(
            "refreshTokenPresent".to_string(),
            serde_json::Value::Bool(refresh_token_present),
        );
        map.insert("rotated".to_string(), serde_json::Value::Bool(rotated));
        if let Some(detail) = detail {
            map.insert(
                "detail".to_string(),
                serde_json::Value::String(detail.to_string()),
            );
        }
        if let Some(trace) = trace {
            if let Ok(value) = serde_json::to_value(trace) {
                map.insert("loginTrace".to_string(), value);
            }
        }
        serde_json::Value::Object(map)
    }

    pub(super) async fn probe_refresh(
        app: AppHandle,
        shared: Arc<Inner>,
    ) -> Result<serde_json::Value, String> {
        let data_dir = app.path().app_data_dir().ok();
        let mut guard = shared.session.lock().await;
        let current = match guard.clone() {
            Some(tokens) => tokens,
            None => match load_stored_blocking().await {
                Ok(Some(tokens)) => {
                    *guard = Some(tokens.clone());
                    tokens
                }
                Ok(None) => {
                    return Ok(refresh_response(
                        false,
                        false,
                        false,
                        Some("Niet ingelogd met Somtoday."),
                        None,
                    ));
                }
                Err(message) => {
                    return Ok(refresh_response(false, false, false, Some(&message), None));
                }
            },
        };
        if shared.persist_pending.load(Ordering::SeqCst) {
            if let Err(error) = save_stored_blocking(current).await {
                return Ok(refresh_response(false, true, false, Some(&error), None));
            }
            shared.persist_pending.store(false, Ordering::SeqCst);
        }
        let _lock = match data_dir.as_deref() {
            Some(dir) => acquire_refresh_lock(dir).await,
            None => None,
        };
        // Staleness guard: adopt the latest stored set (another process may
        // have rotated it while we waited) so a spent token is never resent.
        let base = match load_stored_blocking().await {
            Ok(Some(disk)) => disk,
            Ok(None) => {
                *guard = None;
                return Ok(refresh_response(
                    false,
                    false,
                    false,
                    Some("Niet ingelogd met Somtoday."),
                    None,
                ));
            }
            Err(message) => {
                return Ok(refresh_response(false, true, false, Some(&message), None));
            }
        };
        *guard = Some(base.clone());
        let present = !base.refresh_token.trim().is_empty();
        if !present {
            return Ok(refresh_response(
                false,
                false,
                false,
                Some("Geen refresh-token aanwezig."),
                None,
            ));
        }
        let endpoints = default_endpoints();
        let (result, trace) = auth::refresh_access_token_traced(
            &shared.http,
            &endpoints,
            &base.refresh_token,
            &base.client_id,
        )
        .await;
        match result {
            Ok(mut fresh) => {
                merge_refreshed_metadata(&mut fresh, &base);
                let rotated = fresh.refresh_token != base.refresh_token;
                if let Err(error) = save_stored_blocking(fresh.clone()).await {
                    *guard = Some(fresh);
                    shared.persist_pending.store(true, Ordering::SeqCst);
                    return Ok(refresh_response(
                        false,
                        present,
                        rotated,
                        Some(&error),
                        Some(&trace),
                    ));
                }
                shared.persist_pending.store(false, Ordering::SeqCst);
                *guard = Some(fresh);
                merge_last_trace(&shared, trace.clone());
                Ok(refresh_response(true, present, rotated, None, Some(&trace)))
            }
            Err(TokenError::Rejected { .. }) => {
                // Lock fail-open race: another refresh may have won. Adopt its
                // fresh disk session instead of logging out.
                if let Ok(Some(disk)) = load_stored_blocking().await {
                    let changed = disk.access_token != base.access_token
                        || disk.refresh_token != base.refresh_token;
                    if changed && !is_near_expiry(&disk) {
                        let rotated = disk.refresh_token != base.refresh_token;
                        *guard = Some(disk);
                        return Ok(refresh_response(true, present, rotated, None, Some(&trace)));
                    }
                }
                *guard = None;
                shared.persist_pending.store(false, Ordering::SeqCst);
                let _ = clear_stored_blocking().await;
                Ok(refresh_response(
                    false,
                    present,
                    false,
                    Some("Sessie verlopen, log opnieuw in."),
                    Some(&trace),
                ))
            }
            Err(TokenError::Transient { .. }) => Ok(refresh_response(
                false,
                present,
                false,
                Some("Somtoday is even niet bereikbaar."),
                Some(&trace),
            )),
        }
    }

    pub(super) async fn probe_save(app: AppHandle, report_json: String) -> Result<String, String> {
        if report_json.len() > 10 * 1024 * 1024 {
            return Err("Testrapport is te groot.".to_string());
        }
        let value: serde_json::Value =
            serde_json::from_str(&report_json).map_err(|_| "Ongeldig testrapport.".to_string())?;
        if !value.is_object() {
            return Err("Ongeldig testrapport.".to_string());
        }
        let pretty = serde_json::to_string_pretty(&value)
            .map_err(|_| "Testrapport kon niet worden opgeslagen.".to_string())?;
        let filename = format!(
            "somtoday-testrapport-{}.json",
            chrono::Local::now().format("%Y-%m-%d")
        );
        use tauri_plugin_dialog::DialogExt;
        let selected = app
            .dialog()
            .file()
            .set_file_name(filename)
            .add_filter("JSON-bestand", &["json"])
            .blocking_save_file();
        let Some(file_path) = selected else {
            return Err("Opslaan geannuleerd.".to_string());
        };
        let path = file_path
            .as_path()
            .ok_or_else(|| "Kan bestandspad niet bepalen.".to_string())?
            .to_path_buf();
        std::fs::write(&path, pretty.as_bytes())
            .map_err(|_| "Testrapport kon niet worden opgeslagen.".to_string())?;
        Ok(path.display().to_string())
    }

    pub(super) async fn restore_somtoday_session(
        app: AppHandle,
        shared: Arc<Inner>,
    ) -> Result<SomtodayRestoreStatus, String> {
        let loaded = match load_stored_blocking().await {
            Ok(Some(tokens)) => tokens,
            Ok(None) => return Ok(SomtodayRestoreStatus::LoggedOut),
            // Store read error: not "logged out"; keep everything and let the
            // UI report offline/retry.
            Err(_) => return Ok(SomtodayRestoreStatus::Unavailable),
        };
        *shared.session.lock().await = Some(loaded);
        let data_dir = app.path().app_data_dir().ok();
        match ensure_valid_session(&shared, data_dir.as_deref()).await {
            Ok(_) => Ok(SomtodayRestoreStatus::Restored),
            Err(SessionFailure::LoggedOut) => Ok(SomtodayRestoreStatus::LoggedOut),
            Err(SessionFailure::Unavailable(_)) => Ok(SomtodayRestoreStatus::Unavailable),
        }
    }

    pub(super) async fn somtoday_session_summary(
        shared: Arc<Inner>,
    ) -> Result<SomtodaySummary, String> {
        if let Some(tokens) = shared.session.lock().await.clone() {
            return Ok(summary_from_tokens(&tokens));
        }
        let loaded = load_stored_blocking().await?;
        match loaded {
            Some(tokens) => {
                let summary = summary_from_tokens(&tokens);
                *shared.session.lock().await = Some(tokens);
                Ok(summary)
            }
            None => Ok(SomtodaySummary::logged_out()),
        }
    }

    pub(super) async fn logout_somtoday(shared: Arc<Inner>) -> Result<(), String> {
        *shared.session.lock().await = None;
        shared.persist_pending.store(false, Ordering::SeqCst);
        if let Ok(mut pending) = shared.pending.lock() {
            *pending = None;
        }
        if let Ok(mut trace) = shared.last_login_trace.lock() {
            *trace = None;
        }
        clear_stored_blocking().await
    }

    /// Dispatch one read-only Somtoday op against the stored session.
    ///
    /// Uses the existing keyring session + [`DesktopTokenSource`] refresh
    /// lock/staleness guard so a mid-op 401/bare-403 rotates once, persists
    /// the single-use refresh token before use, and never wipes on transient
    /// failures. Errors are the ops' secret-free Dutch messages only.
    pub(super) async fn somtoday_call(
        app: AppHandle,
        shared: Arc<Inner>,
        op: String,
        args: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        let data_dir = app.path().app_data_dir().ok();
        {
            let mut guard = shared.session.lock().await;
            if guard.is_none() {
                match load_stored_blocking().await {
                    Ok(Some(tokens)) => *guard = Some(tokens),
                    Ok(None) => return Err("Niet ingelogd met Somtoday.".to_string()),
                    Err(message) => return Err(message),
                }
            }
        }
        let tokens = match ensure_valid_session(&shared, data_dir.as_deref()).await {
            Ok(tokens) => tokens,
            Err(SessionFailure::LoggedOut) => {
                return Err("Sessie verlopen, log opnieuw in.".to_string())
            }
            Err(SessionFailure::Unavailable(message)) => return Err(message),
        };
        let student_id = match trimmed(&tokens.student_id) {
            Some(id) => id,
            None => resolve_student_id(&shared, &tokens).await?,
        };
        let args = match args {
            Some(serde_json::Value::Null) | None => serde_json::json!({}),
            Some(value) => value,
        };
        let source = Arc::new(DesktopTokenSource {
            shared: shared.clone(),
            data_dir,
        });
        let client = ApiClient::with_http(shared.http.clone(), source);
        somtoday_core::ops::dispatch(&client, &student_id, &op, &args)
            .await
            .map_err(|error| error.message().to_string())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn sample_tokens() -> TokenSet {
            TokenSet {
                access_token: "secret-access-marker".to_string(),
                refresh_token: "secret-refresh-marker".to_string(),
                expires_at: Utc::now() + chrono::Duration::hours(1),
                api_base_url: "https://api.somtoday.nl".to_string(),
                client_id: "somtoday-leerling-native".to_string(),
                id_token: Some("secret-id-marker".to_string()),
                tenant_uuid: Some("tenant-1".to_string()),
                school_name: Some("Fixture College".to_string()),
                given_name: Some("Fixture".to_string()),
                affiliation: vec!["student".to_string()],
                student_id: Some("987654321".to_string()),
            }
        }

        #[test]
        fn session_key_is_new_somtoday_namespace() {
            assert_eq!(SESSION_KEY, "somtoday_session_v2");
            assert!(!SESSION_KEY.starts_with("magister_"));
            assert_eq!(REFRESH_LOCK_FILE, "somtoday_refresh.lock");
        }

        #[test]
        fn stored_token_set_roundtrip_keeps_metadata() {
            let tokens = sample_tokens();
            let stored = StoredTokenSet::from(&tokens);
            let raw = serde_json::to_string(&stored).unwrap();
            let parsed: StoredTokenSet = serde_json::from_str(&raw).unwrap();
            let back = TokenSet::from(parsed);
            assert_eq!(back.access_token, tokens.access_token);
            assert_eq!(back.refresh_token, tokens.refresh_token);
            assert_eq!(back.expires_at, tokens.expires_at);
            assert_eq!(back.api_base_url, tokens.api_base_url);
            assert_eq!(back.client_id, tokens.client_id);
            assert_eq!(back.id_token, tokens.id_token);
            assert_eq!(back.tenant_uuid, tokens.tenant_uuid);
            assert_eq!(back.school_name, tokens.school_name);
            assert_eq!(back.given_name, tokens.given_name);
            assert_eq!(back.affiliation, tokens.affiliation);
            assert_eq!(back.student_id, tokens.student_id);
        }

        #[test]
        fn summary_and_errors_never_leak_token_markers() {
            let tokens = sample_tokens();
            let summary = summary_from_tokens(&tokens);
            let json = serde_json::to_string(&summary).unwrap();
            assert!(json.contains("Fixture College"));
            assert!(json.contains("987654321"));
            assert!(json.contains("tenant-1"));
            assert!(json.contains("\"authenticated\":true"));
            for marker in [
                "secret-access-marker",
                "secret-refresh-marker",
                "secret-id-marker",
            ] {
                assert!(!json.contains(marker));
            }
        }

        #[test]
        fn extracts_student_id_from_restricties_items() {
            let body = serde_json::json!({
                "additionalObjects": {
                    "restricties": {
                        "items": [
                            { "leerlingId": 123456, "huiswerkBekijkenAan": true },
                            { "leerlingId": 654321 }
                        ]
                    }
                }
            });
            assert_eq!(
                extract_student_id_from_account_me(&body).as_deref(),
                Some("123456")
            );
            assert_eq!(
                extract_student_id_from_account_me(&serde_json::json!({
                    "additionalObjects": { "restricties": { "items": [] } }
                })),
                None
            );
            assert_eq!(
                extract_student_id_from_account_me(&serde_json::json!({})),
                None
            );
        }

        #[test]
        fn expiry_margin_is_60_seconds() {
            let mut tokens = sample_tokens();
            tokens.expires_at = Utc::now() - chrono::Duration::seconds(1);
            assert!(is_near_expiry(&tokens));
            tokens.expires_at = Utc::now() + chrono::Duration::seconds(30);
            assert!(is_near_expiry(&tokens));
            tokens.expires_at = Utc::now() + chrono::Duration::minutes(5);
            assert!(!is_near_expiry(&tokens));
        }

        #[test]
        fn refresh_metadata_merge_preserves_student_and_org() {
            let previous = sample_tokens();
            let mut fresh = TokenSet {
                access_token: "new-access".to_string(),
                refresh_token: "new-refresh".to_string(),
                expires_at: Utc::now() + chrono::Duration::hours(1),
                api_base_url: "https://api.somtoday.nl".to_string(),
                client_id: "somtoday-leerling-native".to_string(),
                id_token: None,
                tenant_uuid: None,
                school_name: None,
                given_name: None,
                affiliation: Vec::new(),
                student_id: None,
            };
            merge_refreshed_metadata(&mut fresh, &previous);
            assert_eq!(fresh.student_id.as_deref(), Some("987654321"));
            assert_eq!(fresh.school_name.as_deref(), Some("Fixture College"));
            assert_eq!(fresh.tenant_uuid.as_deref(), Some("tenant-1"));
            assert!(fresh.is_student());
            assert_eq!(fresh.id_token, previous.id_token);
        }

        #[tokio::test]
        async fn refresh_lock_uses_separate_somtoday_file() {
            let dir = std::env::temp_dir()
                .join(format!("friday-somtoday-lock-test-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            let guard = acquire_refresh_lock(&dir).await;
            assert!(guard.is_some());
            assert!(dir.join("somtoday_refresh.lock").exists());
            assert!(!dir.join("token_refresh.lock").exists());
            drop(guard);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn probe_error_class_sanitizes_to_identifier_and_never_leaks_text() {
            assert_eq!(safe_error_class("wrong_credentials"), "wrong_credentials");
            assert_eq!(safe_error_class(""), "login_failed");
            assert_eq!(safe_error_class("a b\nsecret"), "absecret");
        }

        #[test]
        fn probe_refresh_response_is_secret_free_shape() {
            let mut trace = LoginTrace::default();
            trace.record_event(
                "token_request",
                "inloggen.somtoday.nl/oauth2/token",
                Some(200),
                Some("ok"),
            );
            trace.finish_success();
            let value = refresh_response(true, true, true, None, Some(&trace));
            assert_eq!(value["ok"], true);
            assert_eq!(value["refreshTokenPresent"], true);
            assert_eq!(value["rotated"], true);
            assert!(value["detail"].is_null());
            assert!(value["loginTrace"].is_object());
            let serialized = value.to_string();
            for marker in [
                "secret-access-marker",
                "secret-refresh-marker",
                "secret-id-marker",
            ] {
                assert!(!serialized.contains(marker));
            }
        }

        #[test]
        fn probe_failure_report_marks_error_class_without_secrets() {
            let mut trace = LoginTrace::default();
            trace.record_event(
                "post",
                "inloggen.somtoday.nl/login/submit",
                Some(200),
                Some("form_submit"),
            );
            trace.finish_error("wrong_credentials");
            let value = failure_report_value(trace, "wrong_credentials").unwrap();
            assert_eq!(value["metadata"]["overall_available"], false);
            assert_eq!(value["metadata"]["error_class"], "wrong_credentials");
            assert_eq!(value["login"]["success"], false);
            assert_eq!(value["login"]["error_class"], "wrong_credentials");
            assert_eq!(value["requests"], serde_json::json!([]));
            let serialized = value.to_string();
            for marker in [
                "secret-access-marker",
                "secret-refresh-marker",
                "secret-id-marker",
            ] {
                assert!(!serialized.contains(marker));
            }
        }

        #[test]
        fn last_login_trace_roundtrip_and_callback_failure_class() {
            let shared = Inner::new();
            assert!(!last_trace_or_default(&shared).success);
            let mut trace = LoginTrace::default();
            trace.finish_success();
            set_last_trace(&shared, trace);
            assert!(last_trace_or_default(&shared).success);
            let failure = callback_failure_trace(&somtoday_core::auth::AuthError::StateMismatch);
            assert!(!failure.success);
            assert_eq!(failure.error_class.as_deref(), Some("state_mismatch"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_status_serializes_as_magister_compatible_snake_case() {
        assert_eq!(
            serde_json::to_value(SomtodayRestoreStatus::Restored).unwrap(),
            serde_json::json!("restored")
        );
        assert_eq!(
            serde_json::to_value(SomtodayRestoreStatus::LoggedOut).unwrap(),
            serde_json::json!("logged_out")
        );
        assert_eq!(
            serde_json::to_value(SomtodayRestoreStatus::Unavailable).unwrap(),
            serde_json::json!("unavailable")
        );
    }

    #[test]
    fn summary_serializes_camel_case_non_secret_fields() {
        let summary = SomtodaySummary {
            school_name: Some("Fixture College".to_string()),
            student_id: Some("123".to_string()),
            tenant_uuid: Some("tenant".to_string()),
            authenticated: true,
        };
        let value = serde_json::to_value(&summary).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "schoolName": "Fixture College",
                "studentId": "123",
                "tenantUuid": "tenant",
                "authenticated": true
            })
        );
        assert_eq!(
            serde_json::to_value(SomtodaySummary::logged_out()).unwrap(),
            serde_json::json!({
                "schoolName": null,
                "studentId": null,
                "tenantUuid": null,
                "authenticated": false
            })
        );
    }

    #[test]
    fn disabled_message_is_secret_free_dutch() {
        assert_eq!(
            DISABLED_MESSAGE,
            "Somtoday is niet ingeschakeld in deze build."
        );
    }
}
