use crate::ai::compact::{
    self, CompactCall, ExpandResult, SCHOOLYEAR_PLACEHOLDER, TODAY_PLACEHOLDER,
};
use crate::ai::format::format_result;
use crate::ai::profile::AiProfile;
use crate::ai::providers::{self, AiConfig, AiMessage, AiProviderType, StreamEvent};
use crate::ai::tools::{
    self, execute_pending_action, execute_tool_with_opened_grades, PendingAction,
    PendingActionStore,
};
use crate::client::SharedClient;
use crate::models::ai_schedule::{
    AiScheduleItem, AiScheduleItemType, AiScheduleSource, AiScheduleStatus, DurationSource,
};
use crate::secure_store;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};

/// Shared state for AI configuration, stored in memory + synced to disk.
///
/// The API key is the only secret and lives in the OS keyring
/// ([`crate::secure_store`]); everything else (base_url, model, provider,
/// enabled flags) is persisted to `ai_config.json` in plaintext.
pub struct AiState {
    pub config: Arc<Mutex<AiConfig>>,
    /// Side-effecting AI actions awaiting explicit user confirmation.
    pub pending_actions: PendingActionStore,
    config_path: PathBuf,
}

impl AiState {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let config_path = app_data_dir.join("ai_config.json");
        let mut config: AiConfig = if config_path.exists() {
            std::fs::read_to_string(&config_path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default()
        } else {
            AiConfig::default()
        };

        // Users who never changed the old default should get the better
        // tool-calling model without having to edit their settings.
        let migrated_default =
            config.model == "gpt-4o-mini" && matches!(config.provider, AiProviderType::OpenAI);
        if migrated_default {
            config.model = "gpt-4.1-mini".to_string();
        }

        let state = Self {
            config: Arc::new(Mutex::new(config)),
            pending_actions: Mutex::new(HashMap::new()),
            config_path,
        };
        if migrated_default {
            state.save();
        }
        state
    }

    /// Load the API key after Tauri's Android UI context has had time to initialize.
    pub async fn load_api_key_async(config: Arc<Mutex<AiConfig>>) {
        // The Android keyring performs JNI calls and must not run on the async
        // executor thread. In particular, it reads ndk-context during startup.
        let result =
            tokio::task::spawn_blocking(|| secure_store::get_secret(secure_store::USER_AI_API_KEY))
                .await;

        let Ok(Ok(Some(api_key))) = result else {
            return;
        };

        if let Ok(mut current) = config.lock() {
            // Do not overwrite a key supplied by a command while loading.
            if current.api_key.is_empty() {
                current.api_key = api_key;
            }
        }
    }

    fn save(&self) {
        if let Ok(config) = self.config.lock() {
            // Persist the key to the keyring, and the rest to ai_config.json
            // (with the key cleared so it never lands in plaintext).
            if !config.api_key.is_empty() {
                let _ = secure_store::set_secret(secure_store::USER_AI_API_KEY, &config.api_key);
            }
            let mut disk = config.clone();
            disk.api_key.clear();
            if let Ok(json) = serde_json::to_string(&disk) {
                let _ = std::fs::write(&self.config_path, json);
            }
        }
    }
}

/// Get the current AI configuration (without exposing the API key).
#[tauri::command]
pub fn get_ai_config(state: State<'_, AiState>) -> Result<AiConfig, String> {
    let config = state.config.lock().map_err(|e| e.to_string())?;
    let mut out = config.clone();
    out.has_api_key = !out.api_key.is_empty();
    out.api_key.clear();
    Ok(out)
}

/// Set the AI configuration (API key, base URL, model, enabled, provider).
///
/// An empty `api_key` keeps the currently stored key (used by the frontend to
/// round-trip the config without ever receiving the raw secret back).
#[tauri::command]
pub fn set_ai_config(
    state: State<'_, AiState>,
    api_key: String,
    base_url: String,
    model: String,
    enabled: bool,
    provider: String,
    use_data_access: bool,
    ai_notes_ai_can_edit: bool,
    ai_notes_use_in_chats: bool,
    ai_mode: Option<String>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    if !api_key.is_empty() {
        config.api_key = api_key;
    }
    config.base_url = base_url;
    config.model = model;
    config.enabled = enabled;
    config.use_data_access = use_data_access;

    // Parse provider string
    config.provider = match provider.as_str() {
        "anthropic" => AiProviderType::Anthropic,
        "gemini" => AiProviderType::Gemini,
        "deepseek" => AiProviderType::DeepSeek,
        "mistral" => AiProviderType::Mistral,
        "openai_compatible" => AiProviderType::OpenAICompatible,
        _ => AiProviderType::OpenAI,
    };
    config.ai_notes_ai_can_edit = ai_notes_ai_can_edit;
    config.ai_notes_use_in_chats = ai_notes_use_in_chats;
    config.ai_mode = match ai_mode.as_deref() {
        Some("lite") => "lite".to_string(),
        Some("standard") => "standard".to_string(),
        Some("full") => "full".to_string(),
        _ => "auto".to_string(),
    };

    drop(config);
    state.save();
    Ok(())
}

/// Validate the configured API key by testing the connection.
#[tauri::command]
pub async fn validate_ai_key(state: State<'_, AiState>) -> Result<bool, String> {
    let config = state.config.lock().map_err(|e| e.to_string())?.clone();
    if !config.enabled || config.api_key.is_empty() {
        return Ok(false);
    }
    crate::ai_client::validate_api_key(&config).await
}

/// Send a chat message to the AI and get a response.
/// Messages is a JSON-encoded array of `AiMessage` objects.
/// This version does NOT have access to Magister tools.
#[tauri::command]
pub async fn ai_chat(
    state: State<'_, AiState>,
    notes_state: State<'_, crate::commands::ai_notes::AiNotesState>,
    app: AppHandle,
    messages_json: String,
    page_context: Option<String>,
) -> Result<String, String> {
    let config = state.config.lock().map_err(|e| e.to_string())?.clone();
    let raw_profile =
        crate::ai::profile::pick_profile(config.provider.as_key(), &config.model, &config.ai_mode);
    let (_layout, profile) = crate::ai_client::resolve_layout(&config, &raw_profile);

    let messages: Vec<AiMessage> = serde_json::from_str(&messages_json)
        .map_err(|e| format!("Ongeldig berichtformaat: {}", e))?;

    // No tools (non-data-access version): static prompt + dynamic block as
    // separate system messages, in the same order as the web no-tools path.
    let notes = notes_prompt_for(
        &notes_state,
        config.ai_notes_use_in_chats,
        config.ai_notes_ai_can_edit,
    )
    .await;
    let turn_utc = chrono::Utc::now();
    let now_block = crate::ai::time::format_now_block_at(turn_utc);
    let static_prompt = crate::ai_client::static_no_tools_system_prompt();
    let dynamic_block =
        crate::ai_client::dynamic_system_block(page_context.as_deref(), notes.as_ref(), &now_block);
    let sys_tokens = estimate_tokens_chars(&format!("{}\n{}", static_prompt, dynamic_block));
    let hist_tokens = messages
        .iter()
        .map(|m| estimate_tokens_chars(&m.content))
        .sum::<u64>();
    let messages = build_no_tools_turn_messages(messages, &static_prompt, &dynamic_block);

    let diag_start = std::time::Instant::now();
    let provider = providers::get_provider(&config.provider);
    let mut text_buf = String::new();
    let mut last_flush = std::time::Instant::now();
    let never_stop = || false;
    let mut on_text = |ev: StreamEvent| {
        let StreamEvent::TextDelta(delta) = ev else {
            return;
        };
        text_buf.push_str(&delta);
        if text_buf.len() >= 1000 || last_flush.elapsed() >= std::time::Duration::from_millis(150) {
            let d = std::mem::take(&mut text_buf);
            emit_activity(Some(&app), "text", None, Some(&d));
            last_flush = std::time::Instant::now();
        }
    };
    emit_activity(Some(&app), "answer", None, None);
    let out = provider
        .chat_stream(&config, &messages, &[], &never_stop, &mut on_text)
        .await
        .map(|r| r.content);
    if !text_buf.is_empty() {
        let d = std::mem::take(&mut text_buf);
        emit_activity(Some(&app), "text", None, Some(&d));
    }
    emit_activity(Some(&app), "idle", None, None);
    let status = if out.is_ok() { "ok" } else { "error" };
    record_ai_diag(AiDiagEntry {
        ts: now_millis(),
        platform: "desktop".to_string(),
        provider: provider_id(&config.provider).to_string(),
        model: config.model.clone(),
        op: "chat".to_string(),
        status: status.to_string(),
        duration_ms: diag_start.elapsed().as_millis() as u64,
        error_class: out.as_ref().err().map(|e| diag_error_class(e).to_string()),
        tool_names: Vec::new(),
        message_shape: match out.as_ref() {
            Err(_) => diag_message_shape(&messages),
            Ok(_) => Vec::new(),
        },
        provider_type: out.as_ref().err().and_then(|e| diag_provider_type(e)),
        profile: Some(profile.name.clone()),
        est_tokens_system: Some(sys_tokens),
        est_tokens_tools: Some(0),
        est_tokens_history: Some(hist_tokens),
        n_tools: Some(0),
        packs: Vec::new(),
    });
    out
}

/// Result of a tools-enabled AI chat: the assistant's reply text plus any
/// side-effecting actions that were staged for user confirmation during the run.
#[derive(Debug, Clone, Serialize)]
pub struct AiChatWithToolsResult {
    pub content: String,
    /// Each entry is a "pending_user_confirmation" payload (action_id,
    /// action_type, recipient/subject/body or message_ids, ...) that the
    /// frontend renders as a confirm/cancel card.
    pub pending_actions: Vec<Value>,
    /// True when the user stopped generation mid-turn (partial content kept).
    pub stopped: bool,
    /// True when an AI plan mutation succeeded this turn (undo chip).
    pub plan_changed: bool,
    /// Compact per-turn tool trace for persistence (item 4).
    pub trace: Vec<TurnTrace>,
}

/// Max tool rounds per turn (plan item 5).
// Round caps now come from the active model profile (shared/ai-spec/profiles.json).
/// Per-tool timeout in seconds (plan item 1).
const TOOL_TIMEOUT_SECS: u64 = 15;
/// Planner + grade overview fetch calendar + assignments and easily exceed
/// the flat timeout under 429 backoff — mirrors TS `toolTimeoutMs`.
const LONG_TOOL_TIMEOUT_SECS: u64 = 45;
const LONG_TIMEOUT_TOOLS: &[&str] = &["run_update_ai_schedule", "get_full_grade_overview"];
/// File reads get longer (plan item 1).
const FILE_READ_TIMEOUT_SECS: u64 = 30;
const FILE_READ_TOOLS: &[&str] = &["read_attachment_text", "download_file"];
/// Final tools-disabled nudge (plan item 5).
const FINAL_NUDGE: &str = "Geef nu je beste antwoord met wat je hebt; zeg wat ontbreekt.";
/// Empty-content last resort (only when even the final call is blank).
const EMPTY_FALLBACK: &str = "Ik kon geen antwoord formuleren. Probeer het opnieuw.";
/// Provider attempts per chat call: 1 try + 2 retries (plan item 6).
const MAX_CHAT_ATTEMPTS: u32 = 4;
/// Max AI plan item writes per turn (plan item 5 bulk cap), counted on attempts.
const MAX_PLAN_WRITES_PER_TURN: usize = 10;
/// Plan-mutating tools covered by the bulk cap (run_update excluded: single
/// planned op with already-bounded output).
const PLAN_WRITE_TOOLS: &[&str] = &[
    "create_ai_schedule_item",
    "update_ai_schedule_item",
    "complete_ai_schedule_item",
    "dismiss_ai_schedule_item",
    "delete_ai_schedule_item",
    "move_ai_schedule_item",
    "set_homework_duration",
];

/// Compact per-turn tool trace for persistence (Phase 5 item 4).
/// Timeout for one tool execution, in seconds. Mirrors TS `toolTimeoutMs`.
fn tool_timeout_secs(name: &str) -> u64 {
    if LONG_TIMEOUT_TOOLS.contains(&name) {
        LONG_TOOL_TIMEOUT_SECS
    } else if FILE_READ_TOOLS.contains(&name) {
        FILE_READ_TIMEOUT_SECS
    } else {
        TOOL_TIMEOUT_SECS
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolCallTrace {
    pub name: String,
    pub args: Value,
    pub ok: bool,
    /// Model-facing preview text (formatted result or JSON error).
    pub text: String,
    /// Structured payload (or error object) kept alongside the preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TurnTrace {
    /// Assistant text of the turn (may be empty when thinking).
    pub text: String,
    pub calls: Vec<ToolCallTrace>,
}

/// Diagnostics ring buffer (plan item 6b/12): last 50 AI requests with
/// metadata only — never content, never keys.
#[derive(Debug, Clone, Serialize)]
pub struct AiDiagEntry {
    /// Epoch millis.
    pub ts: u64,
    pub platform: String,
    pub provider: String,
    pub model: String,
    /// "chat" | "tools".
    pub op: String,
    /// "ok" | "error" | "aborted" | "stopped".
    pub status: String,
    pub duration_ms: u64,
    /// Error class only (never messages that could hold keys).
    pub error_class: Option<String>,
    /// Tool names called this turn — never arguments or results.
    pub tool_names: Vec<String>,
    /// Message *shapes* at failure time (roles + content/tool-call counts,
    /// e.g. `assistant(c0,t1)`) — never content, never keys.
    #[serde(default)]
    pub message_shape: Vec<String>,
    /// Provider machine-readable error type (e.g. Mistral's
    /// `invalid_request_assistant_message`), when the error carried one.
    #[serde(default)]
    pub provider_type: Option<String>,
    /// Active model profile (lite/standard/full).
    #[serde(default)]
    pub profile: Option<String>,
    /// Estimated request size — metadata only, never content.
    #[serde(default)]
    pub est_tokens_system: Option<u64>,
    #[serde(default)]
    pub est_tokens_tools: Option<u64>,
    #[serde(default)]
    pub est_tokens_history: Option<u64>,
    #[serde(default)]
    pub n_tools: Option<u64>,
    #[serde(default)]
    pub packs: Vec<String>,
}

fn estimate_tokens_chars(s: &str) -> u64 {
    ((s.chars().count() as f64) / 3.5).ceil() as u64
}

/// Ring capacity (matches TS DIAG_LIMIT).
pub const DIAG_LIMIT: usize = 50;

static AI_DIAGNOSTICS: Mutex<VecDeque<AiDiagEntry>> = Mutex::new(VecDeque::new());

/// Record one AI request. Never panics, never blocks the chat.
pub fn record_ai_diag(entry: AiDiagEntry) {
    if let Ok(mut buf) = AI_DIAGNOSTICS.lock() {
        buf.push_back(entry);
        while buf.len() > DIAG_LIMIT {
            buf.pop_front();
        }
    }
}

/// Best-effort error class for a provider error string.
fn diag_error_class(msg: &str) -> &'static str {
    let m = msg.to_lowercase();
    if m.contains("401")
        || m.contains("403")
        || m.contains("invalid_api_key")
        || m.contains("unauthorized")
    {
        "invalid_key"
    } else if m.contains("404") || m.contains("model_not_found") || m.contains("model not found") {
        "model_not_found"
    } else if m.contains("429") || m.contains("te veel verzoeken") || m.contains("rate limit") {
        "rate_limited"
    } else if is_context_overflow(msg) {
        "context_too_long"
    } else if m.contains("invalid_request_assistant_message")
        || m.contains("either content or tool_calls")
    {
        "invalid_assistant_message"
    } else if m.contains("abort") {
        "aborted"
    } else {
        "unknown"
    }
}

/// Shape of the current history for 4xx diagnostics: roles plus, for
/// assistant messages, content/tool-call counts. Never content, never keys.
fn diag_message_shape(messages: &[providers::AiMessage]) -> Vec<String> {
    messages
        .iter()
        .map(|m| {
            if m.role == "assistant" {
                format!(
                    "assistant(c{},t{})",
                    if m.content.trim().is_empty() { 0 } else { 1 },
                    m.tool_calls.as_ref().map(|t| t.len()).unwrap_or(0)
                )
            } else {
                m.role.clone()
            }
        })
        .collect()
}

/// Provider machine-readable error type, if the error string carries one as
/// ` (type=X[, code=Y])` (appended by `extract_error_message`).
fn diag_provider_type(msg: &str) -> Option<String> {
    let rest = msg.find("(type=")? + "(type=".len();
    let tail = &msg[rest..];
    let end = tail.find(|c| c == ',' || c == ')')?;
    let t = tail[..end].trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Wire provider id for diagnostics (matches the TS provider strings).
fn provider_id(provider: &AiProviderType) -> &'static str {
    match provider {
        AiProviderType::OpenAI => "openai",
        AiProviderType::Anthropic => "anthropic",
        AiProviderType::Gemini => "gemini",
        AiProviderType::DeepSeek => "deepseek",
        AiProviderType::Mistral => "mistral",
        AiProviderType::OpenAICompatible => "openai_compatible",
    }
}

/// List buffered AI diagnostics, newest first.
#[tauri::command]
pub fn get_ai_diagnostics() -> Vec<AiDiagEntry> {
    match AI_DIAGNOSTICS.lock() {
        Ok(buf) => buf.iter().rev().cloned().collect(),
        Err(_) => Vec::new(),
    }
}

/// Clear buffered AI diagnostics.
#[tauri::command]
pub fn clear_ai_diagnostics() -> Result<(), String> {
    match AI_DIAGNOSTICS.lock() {
        Ok(mut buf) => {
            buf.clear();
            Ok(())
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Cancellation generation for `cancel_ai_chat` (plan item 7). The loop
/// captures the generation at start and stops at the next checkpoint when it
/// changes. In-flight provider calls are not aborted (streaming in Phase 6b
/// will fix that); everything between checkpoints stops promptly.
static AI_CHAT_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Ask a running tool loop to stop at the next checkpoint. Best-effort and idempotent.
#[tauri::command]
pub async fn cancel_ai_chat() -> Result<(), String> {
    AI_CHAT_GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Ok(())
}

/// True when `code` (e.g. "429") appears as a standalone number, not as part
/// of a longer digit run (so "1503" never matches "503").
fn contains_status(hay: &str, code: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = hay[start..].find(code) {
        let i = start + pos;
        let before_ok = i == 0 || !hay.as_bytes()[i - 1].is_ascii_digit();
        let after_ok = hay
            .as_bytes()
            .get(i + code.len())
            .map(|b| !b.is_ascii_digit())
            .unwrap_or(true);
        if before_ok && after_ok {
            return true;
        }
        start = i + 1;
    }
    false
}

/// Retryable provider failures (plan item 6): transient network errors and
/// 408/429/502/503/504. Never 400/401/403/404, unknown models, or bad keys.
/// Mirrors TS `classifyAiError` retryability.
fn provider_error_retryable(msg: &str) -> bool {
    let m = msg.to_lowercase();
    for code in ["401", "403", "404"] {
        if contains_status(&m, code) {
            return false;
        }
    }
    for phrase in [
        "invalid_api_key",
        "incorrect api key",
        "unauthorized",
        "model_not_found",
        "model not found",
    ] {
        if m.contains(phrase) {
            return false;
        }
    }
    for code in ["408", "429", "502", "503", "504"] {
        if contains_status(&m, code) {
            return true;
        }
    }
    for phrase in [
        "timed out",
        "timeout",
        "connection",
        "network",
        "dns",
        "reset by peer",
        "broken pipe",
        "econn",
        "enotfound",
        "temporarily unavailable",
        "service unavailable",
        "bad gateway",
        "gateway timeout",
    ] {
        if m.contains(phrase) {
            return true;
        }
    }
    false
}

/// Provider errors that mean "history too long" (trim + retry once, never
/// blind-retry).
fn is_context_overflow(msg: &str) -> bool {
    let m = msg.to_lowercase();
    for phrase in [
        "maximum context",
        "context length",
        "context_length",
        "context window",
        "token limit",
        "max tokens",
        "too many tokens",
        "too long",
    ] {
        if m.contains(phrase) {
            return true;
        }
    }
    false
}

/// Call the provider with up to 2 retries and exponential backoff + jitter.
/// Never retries fatal errors (see `provider_error_retryable`).
/// Backoff before retry attempt n (0-based): 500ms, 1s… plus jitter.
fn retry_delay_ms(attempt: u32) -> u64 {
    let base = 500u64.saturating_mul(1 << attempt).min(8000);
    let jitter = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| (d.subsec_nanos() % 250) as u64)
        .unwrap_or(0);
    base + jitter
}

async fn chat_with_retry(
    provider: &dyn providers::AiProvider,
    config: &AiConfig,
    messages: &[providers::AiMessage],
    tools: &[tools::ToolDef],
) -> Result<providers::AiChatResult, String> {
    let mut attempt: u32 = 0;
    loop {
        match provider.chat(config, messages, tools).await {
            Ok(r) => return Ok(r),
            Err(e) => {
                let rate = crate::ai::rate_limit::parse(&e);
                if let Some(ref info) = rate {
                    let too_long =
                        info.wait_ms.unwrap_or(0) > crate::ai::rate_limit::MAX_RATE_LIMIT_WAIT_MS;
                    if too_long || info.kind == "tpd" || info.kind == "rpd" {
                        return Err(crate::ai::rate_limit::RATE_LIMIT_DAILY_MESSAGE.to_string());
                    }
                }
                if !provider_error_retryable(&e) || attempt >= MAX_CHAT_ATTEMPTS - 1 {
                    return Err(e);
                }
                let delay = rate
                    .and_then(|r| r.wait_ms)
                    .map(|w| w + 500)
                    .unwrap_or_else(|| retry_delay_ms(attempt));
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                attempt += 1;
            }
        }
    }
}

/// Emit an `ai-activity` event for the chat UI (best-effort). Tests run the
/// loop without an AppHandle, so the emitter is optional.
fn emit_activity(app: Option<&AppHandle>, kind: &str, tool: Option<&str>, delta: Option<&str>) {
    let Some(app) = app else {
        return;
    };
    let mut payload = serde_json::json!({ "kind": kind });
    if let Some(t) = tool {
        payload["tool"] = serde_json::Value::String(t.to_string());
    }
    if let Some(d) = delta {
        payload["delta"] = serde_json::Value::String(d.to_string());
    }
    let _ = app.emit("ai-activity", payload);
}

/// Streaming chat with the same retry policy as [`chat_with_retry`].
/// `on_attempt` fires before every attempt (the UI resets streamed text on
/// retries); text deltas flow through `on_text` throttled by the caller.
#[allow(clippy::too_many_arguments)]
async fn chat_stream_with_retry(
    provider: &dyn providers::AiProvider,
    config: &AiConfig,
    messages: &[providers::AiMessage],
    tools: &[tools::ToolDef],
    should_stop: &(dyn Fn() -> bool + Send + Sync),
    on_attempt: &mut (dyn FnMut(u32) + Send),
    on_text: &mut (dyn FnMut(String) + Send),
) -> Result<providers::AiChatResult, String> {
    use crate::ai::providers::StreamEvent;
    let mut attempt: u32 = 0;
    loop {
        on_attempt(attempt);
        let mut events = |ev: StreamEvent| {
            if let StreamEvent::TextDelta(d) = ev {
                on_text(d);
            }
        };
        match provider
            .chat_stream(config, messages, tools, should_stop, &mut events)
            .await
        {
            Ok(r) => return Ok(r),
            Err(e) => {
                let rate = crate::ai::rate_limit::parse(&e);
                if let Some(ref info) = rate {
                    let too_long =
                        info.wait_ms.unwrap_or(0) > crate::ai::rate_limit::MAX_RATE_LIMIT_WAIT_MS;
                    if too_long || info.kind == "tpd" || info.kind == "rpd" {
                        return Err(crate::ai::rate_limit::RATE_LIMIT_DAILY_MESSAGE.to_string());
                    }
                }
                if !provider_error_retryable(&e) || attempt >= MAX_CHAT_ATTEMPTS - 1 {
                    return Err(e);
                }
                let delay = rate
                    .and_then(|r| r.wait_ms)
                    .map(|w| w + 500)
                    .unwrap_or_else(|| retry_delay_ms(attempt));
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                attempt += 1;
            }
        }
    }
}

/// Split frontend payload into older history, summary/facts system messages
/// and the newest user message. Order of the input does not matter: the loop
/// always rebuilds the required order.
fn split_incoming_messages(
    messages: Vec<providers::AiMessage>,
) -> (
    Vec<providers::AiMessage>,
    Vec<providers::AiMessage>,
    Option<providers::AiMessage>,
) {
    let newest_user_idx = messages.iter().rposition(|m| m.role == "user");
    let mut history = Vec::new();
    let mut systems = Vec::new();
    let mut newest_user = None;
    for (i, message) in messages.into_iter().enumerate() {
        if Some(i) == newest_user_idx {
            newest_user = Some(message);
        } else if message.role == "system" {
            systems.push(message);
        } else {
            history.push(message);
        }
    }
    (history, systems, newest_user)
}

/// Keep the newest history messages that fit the profile budget; older turns
/// are returned to the caller for a deterministic summary.
fn fit_history(
    history: Vec<providers::AiMessage>,
    budget_tokens: usize,
) -> (Vec<providers::AiMessage>, Vec<providers::AiMessage>) {
    let budget_chars = budget_tokens.saturating_mul(7) / 2; // ~3.5 chars/token
    let mut used = 0usize;
    let mut keep_from = history.len();
    for i in (0..history.len()).rev() {
        let size = history[i].content.chars().count() + 40;
        if i < history.len() - 1 && used + size > budget_chars {
            break;
        }
        used += size;
        keep_from = i;
    }
    let dropped = history[..keep_from].to_vec();
    let kept = history[keep_from..].to_vec();
    (kept, dropped)
}

/// Required message order: static system prompt, older history, summary +
/// recent facts + dynamic block (system messages), newest user message.
fn build_turn_messages(
    incoming: Vec<providers::AiMessage>,
    static_prompt: &str,
    dynamic_block: &str,
    profile: &AiProfile,
) -> Vec<providers::AiMessage> {
    let (history, incoming_systems, newest_user) = split_incoming_messages(incoming);
    let (kept, dropped) = fit_history(history, profile.history_tokens);
    let mut out = Vec::new();
    out.push(providers::AiMessage::simple("system", static_prompt));
    out.extend(kept);
    if profile.deterministic_summary() {
        if let Some(summary) = deterministic_history_summary(&dropped) {
            out.push(providers::AiMessage::simple(
                "system",
                format!("Samenvatting van eerdere berichten: {summary}"),
            ));
        }
    }
    out.extend(incoming_systems);
    out.push(providers::AiMessage::simple("system", dynamic_block));
    if let Some(user) = newest_user {
        out.push(user);
    }
    out
}

/// No-tools message order mirrors the web path: static system prompt, older
/// history, summary/recent facts, dynamic block, newest user message.
fn build_no_tools_turn_messages(
    incoming: Vec<providers::AiMessage>,
    static_prompt: &str,
    dynamic_block: &str,
) -> Vec<providers::AiMessage> {
    let (history, incoming_systems, newest_user) = split_incoming_messages(incoming);
    let mut out = Vec::new();
    out.push(providers::AiMessage::simple("system", static_prompt));
    out.extend(history);
    out.extend(incoming_systems);
    out.push(providers::AiMessage::simple("system", dynamic_block));
    if let Some(user) = newest_user {
        out.push(user);
    }
    out
}

/// Lite profiles summarize dropped history without an LLM call.
fn deterministic_history_summary(dropped: &[providers::AiMessage]) -> Option<String> {
    let asks: Vec<String> = dropped
        .iter()
        .filter(|m| m.role == "user")
        .rev()
        .take(3)
        .map(|m| {
            let flat = m.content.split_whitespace().collect::<Vec<_>>().join(" ");
            flat.chars().take(120).collect::<String>()
        })
        .filter(|s: &String| !s.is_empty())
        .collect();
    if asks.is_empty() {
        return None;
    }
    Some(
        format!("Gebruiker vroeg: {}", asks.join(" | "))
            .chars()
            .take(2000)
            .collect(),
    )
}

fn trim_history(messages: &mut Vec<providers::AiMessage>) {
    if messages.is_empty() {
        return;
    }
    const KEEP: usize = 4;
    let non_system: Vec<usize> = messages
        .iter()
        .enumerate()
        .filter(|(_, m)| m.role != "system")
        .map(|(i, _)| i)
        .collect();
    if non_system.len() <= KEEP {
        return;
    }
    let keep_from = non_system[non_system.len() - KEEP];
    let mut kept = Vec::with_capacity(messages.len());
    for (i, message) in messages.iter().enumerate() {
        if message.role == "system" || i >= keep_from {
            kept.push(message.clone());
        }
    }
    *messages = kept;
}

fn canonical_json(v: &Value) -> String {
    match v {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_default(),
        Value::Array(a) => {
            let parts: Vec<String> = a.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_default(),
                        canonical_json(&o[*k])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

/// Stable dedupe key: same name + same args (any key order) = same call.
/// Mirrors TS `dedupeKey`.
fn dedupe_key(name: &str, args: &Value) -> String {
    format!("{}\n{}", name, canonical_json(args))
}

fn repair_tool_call_args(calls: &mut [providers::ToolCall]) {
    let specs = crate::ai::spec::tool_specs();
    let names: Vec<&str> = specs.iter().map(|t| t.name.as_str()).collect();
    for call in calls {
        if let Some(fixed) = crate::ai::args::resolve_tool_name(&call.name, &names) {
            call.name = fixed;
        }
        if let Some(spec) = specs.iter().find(|s| s.name == call.name) {
            call.arguments = crate::ai::args::repair_args(&call.arguments, &spec.parameters);
        }
    }
}

/// Load the AI-Geheugen prompt block when enabled; never fails the chat.
async fn notes_prompt_for(
    notes_state: &crate::commands::ai_notes::AiNotesState,
    use_in_chats: bool,
    can_edit: bool,
) -> Option<crate::commands::ai_notes::NotesPrompt> {
    if !use_in_chats {
        return None;
    }
    let notes = notes_state.notes.read().await;
    Some(crate::commands::ai_notes::NotesPrompt {
        content: notes.content.clone(),
        revision: notes.revision,
        updated_by: notes.updated_by.clone(),
        writable: can_edit,
    })
}

/// Tools the user's settings allow, before layout selection.
fn settings_allowed_tools(config: &AiConfig) -> Vec<tools::ToolDef> {
    let mut allowed = tools::get_all_tool_defs();
    if !config.ai_notes_use_in_chats {
        allowed.retain(|t| !tools::NOTES_TOOLS.contains(&t.name.as_str()));
    } else if !config.ai_notes_ai_can_edit {
        allowed.retain(|t| !tools::NOTES_WRITE_TOOLS.contains(&t.name.as_str()));
    }
    allowed
}

/// Offered definitions for the layout: full = every allowed tool, compact =
/// the six compact tools (whose `run` description lists the allowed rest).
fn offered_tools_for_layout(layout: &str, allowed: &[tools::ToolDef]) -> Vec<tools::ToolDef> {
    if layout == "compact" {
        let specs: Vec<crate::ai::spec::ToolSpec> = allowed
            .iter()
            .map(|t| crate::ai::spec::ToolSpec {
                name: t.name.clone(),
                pack: t.pack.clone(),
                description: t.description.clone(),
                parameters: t.parameters.clone(),
            })
            .collect();
        compact::compact_tool_defs(&specs)
            .into_iter()
            .map(|def| tools::ToolDef {
                name: def.name,
                pack: "compact".to_string(),
                description: def.description,
                parameters: def.parameters,
            })
            .collect()
    } else {
        let mut out = allowed.to_vec();
        // Full layout also offers the compact bulk-add tool (same semantics).
        if allowed.iter().any(|t| t.name == "create_ai_schedule_item") {
            let specs: Vec<crate::ai::spec::ToolSpec> = allowed
                .iter()
                .map(|t| crate::ai::spec::ToolSpec {
                    name: t.name.clone(),
                    pack: t.pack.clone(),
                    description: t.description.clone(),
                    parameters: t.parameters.clone(),
                })
                .collect();
            if let Some(def) = compact::compact_tool_defs(&specs)
                .into_iter()
                .find(|d| d.name == "plan_toevoegen")
            {
                out.push(tools::ToolDef {
                    name: def.name,
                    pack: "compact".to_string(),
                    description: def.description,
                    parameters: def.parameters,
                });
            }
        }
        out
    }
}

#[derive(Debug, Clone)]
struct ExpandedOutcome {
    name: String,
    ok: bool,
    data: Value,
    duplicate: bool,
}

fn agenda_label(name: &str) -> &str {
    match name {
        "get_calendar_events" => "rooster",
        "get_ai_schedule" => "plan",
        "get_assignments" => "huiswerk",
        other => other,
    }
}

/// One model-facing structured result per original tool call. `agenda` merges
/// its parts and keeps the others with a note when a part fails or is disabled.
fn aggregate_outcomes(
    original_name: &str,
    outcomes: &[ExpandedOutcome],
    allowed_names: &[String],
) -> Value {
    if outcomes.len() == 1 && original_name != "agenda" {
        return outcomes[0].data.clone();
    }
    if original_name == "agenda" {
        let mut merged = serde_json::Map::new();
        let mut notes: Vec<String> = Vec::new();
        let mut any_ok = false;
        for outcome in outcomes {
            let label = agenda_label(&outcome.name);
            if outcome.ok {
                any_ok = true;
                if let Some(hint) = outcome.data.get("hint").and_then(|v| v.as_str()) {
                    if !hint.trim().is_empty() {
                        notes.push(format!("{}: {}", label, hint));
                    }
                }
                let merged_value = outcome
                    .data
                    .get("items")
                    .cloned()
                    .unwrap_or_else(|| outcome.data.clone());
                merged.insert(label.to_string(), merged_value);
            } else {
                let message = outcome
                    .data
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("mislukt");
                notes.push(format!("{} niet opgehaald: {}", label, message));
            }
        }
        for target in ["get_calendar_events", "get_ai_schedule", "get_assignments"] {
            if !allowed_names.iter().any(|n| n == target) {
                notes.push(format!(
                    "{} is uitgeschakeld in de instellingen.",
                    agenda_label(target)
                ));
            }
        }
        if !notes.is_empty() {
            merged.insert("opmerking".to_string(), Value::String(notes.join("; ")));
        }
        if !any_ok {
            let error = if notes.is_empty() {
                "Geen agenda-onderdeel gelukt.".to_string()
            } else {
                format!("Geen agenda-onderdeel gelukt: {}", notes.join("; "))
            };
            return serde_json::json!({ "error": error });
        }
        return Value::Object(merged);
    }
    // Multiple expanded calls (e.g. plan_toevoegen): collect results.
    let mut successes: Vec<Value> = Vec::new();
    let mut failures: Vec<Value> = Vec::new();
    for (index, outcome) in outcomes.iter().enumerate() {
        if outcome.ok {
            successes.push(outcome.data.clone());
        } else {
            let mut failure = outcome.data.clone();
            if !failure.is_object() {
                failure = serde_json::json!({ "error": outcome.data.to_string() });
            }
            if let Some(obj) = failure.as_object_mut() {
                obj.insert("index".to_string(), Value::Number((index + 1).into()));
            }
            failures.push(failure);
        }
    }
    if successes.is_empty() {
        return serde_json::json!({
            "error": "Geen van de uitgevoerde acties is gelukt.",
            "fouten": failures,
        });
    }
    let mut merged = serde_json::Map::new();
    merged.insert("aangemaakt".to_string(), Value::Array(successes));
    if !failures.is_empty() {
        merged.insert("fouten".to_string(), Value::Array(failures));
    }
    Value::Object(merged)
}

fn pick_current_schoolyear_id(data: &Value) -> Option<i64> {
    let items = data
        .get("items")
        .or_else(|| data.get("Items"))
        .and_then(|v| v.as_array())?;
    let pick = items
        .iter()
        .find(|y| y.get("is_current").and_then(|v| v.as_bool()) == Some(true))
        .or_else(|| items.first())?;
    let id = pick.get("id").or_else(|| pick.get("Id"))?;
    id.as_i64()
        .or_else(|| id.as_str().and_then(|s| s.parse().ok()))
}

fn filter_grade_overview(data: &Value, vak: &str) -> Value {
    let query = vak.trim().to_lowercase();
    if query.is_empty() {
        return data.clone();
    }
    let Some(vakken) = data.get("vakken").and_then(|v| v.as_array()) else {
        return data.clone();
    };
    let filtered: Vec<Value> = vakken
        .iter()
        .filter(|v| {
            v.get("vak")
                .and_then(|x| x.as_str())
                .map(|s| {
                    let s = s.trim().to_lowercase();
                    !s.is_empty() && (s.contains(&query) || query.contains(&s))
                })
                .unwrap_or(false)
        })
        .cloned()
        .collect();
    let mut out = data.clone();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("count".to_string(), Value::Number(filtered.len().into()));
        if filtered.is_empty() {
            obj.insert(
                "hint".to_string(),
                Value::String(format!("Geen cijfers gevonden voor vak '{}'.", vak)),
            );
        }
        obj.insert("vakken".to_string(), Value::Array(filtered));
    }
    out
}

/// Resolve the `cijfers` placeholders (`{{schoolyear_id}}`, `{{today}}`) in
/// the executor, before the real tool runs.
async fn resolve_grade_overview_placeholders(
    client: &mut crate::client::MagisterClient,
    args: &mut Value,
    person_id: i64,
    pending_actions: &PendingActionStore,
    opened_grades: &std::collections::HashSet<i64>,
    today: &str,
) -> Result<(), String> {
    let mut needs_schoolyear = false;
    let mut needs_today = false;
    if let Some(obj) = args.as_object() {
        for value in obj.values() {
            if value.as_str() == Some(SCHOOLYEAR_PLACEHOLDER) {
                needs_schoolyear = true;
            } else if value.as_str() == Some(TODAY_PLACEHOLDER) {
                needs_today = true;
            }
        }
    }
    if !needs_schoolyear && !needs_today {
        return Ok(());
    }
    let mut schoolyear_id: Option<i64> = None;
    if needs_schoolyear {
        let result = execute_tool_with_opened_grades(
            client,
            "get_schoolyears",
            &serde_json::json!({}),
            person_id,
            pending_actions,
            opened_grades,
        )
        .await;
        if !result.success {
            return Err(result
                .error
                .unwrap_or_else(|| "Kon schooljaren niet ophalen.".to_string()));
        }
        schoolyear_id = Some(
            pick_current_schoolyear_id(&result.data)
                .ok_or_else(|| "Kon het huidige schooljaar niet bepalen.".to_string())?,
        );
    }
    if let Some(obj) = args.as_object_mut() {
        for value in obj.values_mut() {
            if value.as_str() == Some(TODAY_PLACEHOLDER) {
                *value = Value::String(today.to_string());
            } else if value.as_str() == Some(SCHOOLYEAR_PLACEHOLDER) {
                if let Some(id) = schoolyear_id {
                    *value = Value::Number(id.into());
                }
            }
        }
    }
    Ok(())
}

async fn execute_prefetch_call(
    call: &crate::ai::prefetch::PrefetchCall,
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    client: &SharedClient,
    person_id: i64,
    plan_settings: &crate::ai::schedule::ScheduleSettings,
    pending_actions: &PendingActionStore,
    opened_grades: &std::collections::HashSet<i64>,
    today: &str,
) -> (tools::ToolResult, Value) {
    let tool_name = call.tool.as_str();
    let secs = tool_timeout_secs(tool_name);
    let timeout_args = call.args.clone();
    let exec = async {
        let base_args = call.args.clone();
        if matches!(
            tool_name,
            "get_ai_schedule" | "find_upcoming_tests" | "get_unfinished_homework"
        ) {
            let result = handle_schedule_tool(
                tool_name,
                &base_args,
                schedule_state,
                client,
                person_id,
                plan_settings,
                None,
            )
            .await;
            (result, base_args)
        } else {
            let mut c = client.lock().await;
            let mut tool_args = base_args.clone();
            let mut traced_args = base_args;
            if tool_name == "get_full_grade_overview" {
                if let Err(error) = resolve_grade_overview_placeholders(
                    &mut c,
                    &mut tool_args,
                    person_id,
                    pending_actions,
                    opened_grades,
                    today,
                )
                .await
                {
                    let result = tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: serde_json::json!({ "error": error }),
                        error: Some(error),
                    };
                    return (result, traced_args);
                }
                traced_args = tool_args.clone();
            }
            let result = execute_tool_with_opened_grades(
                &mut c,
                tool_name,
                &tool_args,
                person_id,
                pending_actions,
                opened_grades,
            )
            .await;
            (result, traced_args)
        }
    };
    match tokio::time::timeout(std::time::Duration::from_secs(secs), exec).await {
        Err(_) => (
            tools::ToolResult {
                tool: tool_name.to_string(),
                success: false,
                data: serde_json::json!({
                    "error": format!("Time-out bij tool {} (>{}s)", tool_name, secs),
                    "retryable": true,
                }),
                error: Some(format!("Time-out bij tool {} (>{}s)", tool_name, secs)),
            },
            timeout_args,
        ),
        Ok(pair) => pair,
    }
}

/// WP9: run compact-layout prefetches for the newest user message. Read tools
/// only, settings respected, errors ignored; never changes offered tools.
#[allow(clippy::too_many_arguments)]
async fn run_prefetch(
    layout: &str,
    newest_user: &str,
    today: &str,
    allowed_names: &[String],
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    client: &SharedClient,
    person_id: i64,
    plan_settings: &crate::ai::schedule::ScheduleSettings,
    pending_actions: &PendingActionStore,
    opened_grades: &std::collections::HashSet<i64>,
) -> (String, Vec<ToolCallTrace>) {
    if layout != "compact" || newest_user.is_empty() {
        return (String::new(), Vec::new());
    }
    let fetches = crate::ai::prefetch::plan_prefetch(newest_user, layout, today, allowed_names);
    if fetches.is_empty() {
        return (String::new(), Vec::new());
    }
    let max_chars = crate::ai::prefetch::max_chars();
    let mut entries: Vec<(String, String)> = Vec::new();
    let mut trace_calls: Vec<ToolCallTrace> = Vec::new();
    for fetch in fetches {
        let mut parts: Vec<String> = Vec::new();
        for call in &fetch.calls {
            let (result, resolved_args) = execute_prefetch_call(
                call,
                schedule_state,
                client,
                person_id,
                plan_settings,
                pending_actions,
                opened_grades,
                today,
            )
            .await;
            let (ok, data) = if result.success {
                (true, result.data)
            } else {
                let message = result
                    .error
                    .clone()
                    .or_else(|| {
                        result
                            .data
                            .get("error")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                    })
                    .unwrap_or_else(|| "Onbekende fout".to_string());
                let error_data = if result.data.get("error").is_some() {
                    result.data.clone()
                } else {
                    serde_json::json!({ "error": message })
                };
                (false, error_data)
            };
            let text = format_result(&data, max_chars);
            trace_calls.push(ToolCallTrace {
                name: call.tool.clone(),
                args: resolved_args,
                ok,
                text: text.clone(),
                data: Some(data),
            });
            if ok {
                parts.push(if fetch.calls.len() > 1 {
                    format!("## {}\n{}", call.tool, text)
                } else {
                    text
                });
            }
        }
        if !parts.is_empty() {
            let label = if fetch.calls.len() == 1 {
                fetch.calls[0].tool.clone()
            } else {
                fetch.id.clone()
            };
            entries.push((label, parts.join("\n\n")));
        }
    }
    (
        crate::ai::prefetch::format_prefetch_block(&entries),
        trace_calls,
    )
}

fn is_tool_use_failed(message: &str) -> bool {
    message.to_lowercase().contains("tool_use_failed")
}

/// System hint for the single retry after Groq's `tool_use_failed`.
fn tool_use_failed_retry_message(error: &str, closing: bool, layout: &str) -> String {
    if closing {
        return "Geef nu antwoord alleen in tekst, zonder tools.".to_string();
    }
    let lower = error.to_lowercase();
    let unknown = lower.contains("not in request.tools")
        || lower.contains("not in tools")
        || lower.contains("unknown tool")
        || lower.contains("onbekende tool")
        || lower.contains("tool not found")
        || lower.contains("no such tool")
        || lower.contains("does not exist")
        || lower.contains("invalid tool")
        || lower.contains("unrecognized tool")
        || lower.contains("is not available");
    if unknown {
        if layout == "compact" {
            "De vorige tool-aanroep mislukte: onbekende tool. Kies een aangeboden tool of gebruik run."
                .to_string()
        } else {
            "De vorige tool-aanroep mislukte: onbekende tool. Kies alleen een toolnaam uit de beschikbare lijst."
                .to_string()
        }
    } else {
        let run_hint = if layout == "compact" {
            ", of gebruik run"
        } else {
            ""
        };
        format!(
            "De vorige tool-aanroep had ongeldige argumenten: {}. Controleer de argumenten en probeer opnieuw{}.",
            providers::truncate(error, 500),
            run_hint
        )
    }
}

/// Send a chat message with full Magister data access via tool calling.
/// This version has access to execute tools that fetch real school data.
#[tauri::command]
pub async fn ai_chat_with_tools(
    state: State<'_, AiState>,
    client: State<'_, SharedClient>,
    schedule_state: State<'_, crate::commands::ai_schedule::AiScheduleState>,
    notes_state: State<'_, crate::commands::ai_notes::AiNotesState>,
    app: AppHandle,
    messages_json: String,
    page_context: Option<String>,
    person_id: i64,
    plan_settings: Option<Value>,
    opened_grade_ids: Option<Vec<i64>>,
) -> Result<AiChatWithToolsResult, String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?.clone();
    // Frontend AI-Planning settings (same store as Settings); the AI replan
    // and free-slot tools respect them instead of silently using defaults.
    let plan_settings = plan_settings
        .as_ref()
        .map(parse_plan_settings)
        .unwrap_or_default();
    // Fail-closed hidden-grade egress for every grade-returning AI tool.
    let opened_grade_set: std::collections::HashSet<i64> =
        opened_grade_ids.unwrap_or_default().into_iter().collect();

    let messages: Vec<providers::AiMessage> = serde_json::from_str(&messages_json)
        .map_err(|e| format!("Ongeldig berichtformaat: {}", e))?;
    let notes = notes_prompt_for(
        &notes_state,
        config.ai_notes_use_in_chats,
        config.ai_notes_ai_can_edit,
    )
    .await;
    let provider = providers::get_provider(&config.provider);
    run_tool_loop(
        provider.as_ref(),
        &mut config,
        messages,
        page_context.as_deref(),
        person_id,
        &plan_settings,
        &opened_grade_set,
        &notes_state,
        &schedule_state,
        &client,
        &state.pending_actions,
        notes.as_ref(),
        Some(&app),
    )
    .await
}

/// Desktop tool loop (shared by the chat command and the Settings tool test
/// through the same command). Mirrors the web loop policy.
#[allow(clippy::too_many_arguments)]
async fn run_tool_loop(
    provider: &dyn providers::AiProvider,
    config: &mut AiConfig,
    incoming_messages: Vec<providers::AiMessage>,
    page_context: Option<&str>,
    person_id: i64,
    plan_settings: &crate::ai::schedule::ScheduleSettings,
    opened_grade_set: &std::collections::HashSet<i64>,
    notes_state: &crate::commands::ai_notes::AiNotesState,
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    client: &SharedClient,
    pending_actions: &PendingActionStore,
    notes: Option<&crate::commands::ai_notes::NotesPrompt>,
    app: Option<&AppHandle>,
) -> Result<AiChatWithToolsResult, String> {
    let raw_profile =
        crate::ai::profile::pick_profile(config.provider.as_key(), &config.model, &config.ai_mode);
    let (mut layout, mut profile) = crate::ai_client::resolve_layout(config, &raw_profile);
    let allowed_tools = settings_allowed_tools(config);
    let allowed_names: Vec<String> = allowed_tools.iter().map(|t| t.name.clone()).collect();
    let mut offered_tools = offered_tools_for_layout(layout, &allowed_tools);
    let notes_can_edit = config.ai_notes_ai_can_edit;

    // NOW is computed once per turn and reused for every round and retry.
    let turn_utc = chrono::Utc::now();
    let turn_now = crate::ai::time::now_amsterdam_at(turn_utc);
    let now_block = crate::ai::time::format_now_block_at(turn_utc);
    let newest_user = incoming_messages
        .iter()
        .rev()
        .find(|m| m.role == "user")
        .map(|m| m.content.clone())
        .unwrap_or_default();
    let static_prompt = crate::ai_client::static_system_prompt(layout);
    let mut dynamic_block = crate::ai_client::dynamic_system_block(page_context, notes, &now_block);
    let mut prefetch_trace_calls: Vec<ToolCallTrace> = Vec::new();
    if layout == "compact" {
        let (block, calls) = run_prefetch(
            layout,
            &newest_user,
            &turn_now.date,
            &allowed_names,
            schedule_state,
            client,
            person_id,
            plan_settings,
            pending_actions,
            opened_grade_set,
        )
        .await;
        if !block.is_empty() {
            dynamic_block.push_str("\n\n");
            dynamic_block.push_str(&block);
        }
        prefetch_trace_calls = calls;
    }
    let mut current_messages =
        build_turn_messages(incoming_messages, &static_prompt, &dynamic_block, &profile);

    let mut diag_est_system = estimate_tokens_chars(&static_prompt);
    let mut diag_est_tools =
        estimate_tokens_chars(&serde_json::to_string(&offered_tools).unwrap_or_default());
    let mut diag_n_tools = offered_tools.len() as u64;
    let diag_packs: Vec<String> = Vec::new();
    let diag_est_history = current_messages
        .iter()
        .skip(1)
        .map(|m| estimate_tokens_chars(&m.content))
        .sum::<u64>();

    let start_gen = AI_CHAT_GENERATION.load(std::sync::atomic::Ordering::SeqCst);
    let cancelled = || AI_CHAT_GENERATION.load(std::sync::atomic::Ordering::SeqCst) != start_gen;
    let should_stop = || cancelled();

    let mut final_content = String::new();
    let mut staged_pending_actions: Vec<Value> = Vec::new();
    let mut budget = crate::ai::budget::TurnBudget::with_limits(
        profile.turn_max_chars,
        profile.tool_result_max_chars,
    );
    // key -> (ok, structured payload, resolved args for the trace)
    let mut dedupe: HashMap<String, (bool, Value, Value)> = HashMap::new();
    let mut trace: Vec<TurnTrace> = Vec::new();
    let diag_start = std::time::Instant::now();
    let mut diag_tools: Vec<String> = prefetch_trace_calls
        .iter()
        .map(|c| c.name.clone())
        .collect();
    let mut plan_writes: usize = 0;
    let mut plan_changed = false;
    let mut tool_calls_seen = false;
    let mut budget_tripped = false;
    let mut trim_retried = false;
    let mut rounds_used: usize = 0;
    let mut round: usize = 0;
    let mut stopped = false;
    let mut tool_use_retry_done = false;

    while round < profile.max_rounds {
        if cancelled() {
            stopped = true;
            break;
        }
        let mut text_buf = String::new();
        let mut last_flush = std::time::Instant::now();
        let mut on_text = |delta: String| {
            text_buf.push_str(&delta);
            if text_buf.len() >= 1000
                || last_flush.elapsed() >= std::time::Duration::from_millis(150)
            {
                let d = std::mem::take(&mut text_buf);
                emit_activity(app, "text", None, Some(&d));
                last_flush = std::time::Instant::now();
            }
        };
        let mut on_attempt = |_attempt: u32| {
            emit_activity(app, "answer", None, None);
        };
        let mut result = match chat_stream_with_retry(
            provider,
            config,
            &current_messages,
            &offered_tools,
            &should_stop,
            &mut on_attempt,
            &mut on_text,
        )
        .await
        {
            Ok(r) => r,
            Err(e) if is_tool_use_failed(&e) && !tool_use_retry_done => {
                tool_use_retry_done = true;
                current_messages.push(providers::AiMessage::simple(
                    "system",
                    tool_use_failed_retry_message(&e, false, layout),
                ));
                continue;
            }
            Err(e) if is_context_overflow(&e) && !trim_retried => {
                trim_retried = true;
                trim_history(&mut current_messages);
                // One step leaner for the retry (same conversation). Lite now
                // also switches the layout to compact.
                let next_raw = crate::ai::profile::downgrade(&profile);
                config.ai_mode = next_raw.name.clone();
                let (new_layout, new_profile) = crate::ai_client::resolve_layout(config, &next_raw);
                if new_layout != layout || new_profile.name != profile.name {
                    layout = new_layout;
                    profile = new_profile;
                    offered_tools = offered_tools_for_layout(layout, &allowed_tools);
                    let new_static = crate::ai_client::static_system_prompt(layout);
                    if let Some(first) = current_messages.first_mut() {
                        if first.role == "system" {
                            first.content = new_static.clone();
                        }
                    }
                    diag_est_system = estimate_tokens_chars(&new_static);
                    diag_est_tools = estimate_tokens_chars(
                        &serde_json::to_string(&offered_tools).unwrap_or_default(),
                    );
                    diag_n_tools = offered_tools.len() as u64;
                    budget = crate::ai::budget::TurnBudget::with_limits(
                        profile.turn_max_chars,
                        profile.tool_result_max_chars,
                    );
                }
                continue;
            }
            Err(e) => {
                record_ai_diag(AiDiagEntry {
                    ts: now_millis(),
                    platform: "desktop".to_string(),
                    provider: provider_id(&config.provider).to_string(),
                    model: config.model.clone(),
                    op: "tools".to_string(),
                    status: if e.to_lowercase().contains("abort") {
                        "aborted".to_string()
                    } else {
                        "error".to_string()
                    },
                    duration_ms: diag_start.elapsed().as_millis() as u64,
                    error_class: Some(diag_error_class(&e).to_string()),
                    tool_names: diag_tools.clone(),
                    message_shape: diag_message_shape(&current_messages),
                    provider_type: diag_provider_type(&e),
                    profile: Some(profile.name.clone()),
                    est_tokens_system: Some(diag_est_system),
                    est_tokens_tools: Some(diag_est_tools),
                    est_tokens_history: Some(diag_est_history),
                    n_tools: Some(diag_n_tools),
                    packs: diag_packs.clone(),
                });
                return Err(e);
            }
        };
        if !text_buf.is_empty() {
            let d = std::mem::take(&mut text_buf);
            emit_activity(app, "text", None, Some(&d));
        }

        if !result.content.is_empty() {
            final_content = result.content.clone();
        }
        if result.tool_calls.is_empty() {
            break;
        }
        tool_calls_seen = true;
        rounds_used = round + 1;
        repair_tool_call_args(&mut result.tool_calls);

        // Keep the model's original call names and ids in history.
        current_messages.push(providers::AiMessage {
            role: "assistant".to_string(),
            content: result.content.clone(),
            tool_call_id: None,
            name: None,
            tool_calls: Some(result.tool_calls.clone()),
        });

        let mut pending_trace: Vec<ToolCallTrace> = Vec::new();
        'calls: for tool_call in &result.tool_calls {
            if cancelled() {
                stopped = true;
                break 'calls;
            }
            let plan_batch_len = tool_call
                .arguments
                .get("items")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(0);
            let is_plan_batch = tool_call.name == "plan_toevoegen"
                && plan_batch_len > 3
                && allowed_names.iter().any(|n| n == "create_ai_schedule_item");
            if is_plan_batch {
                let key = dedupe_key("plan_toevoegen", &tool_call.arguments);
                if let Some((was_ok, cached_data, cached_args)) = dedupe.get(&key).cloned() {
                    let formatted = format_result(&cached_data, profile.tool_result_max_chars);
                    pending_trace.push(ToolCallTrace {
                        name: tool_call.name.clone(),
                        args: cached_args,
                        ok: was_ok,
                        text: formatted.clone(),
                        data: Some(cached_data.clone()),
                    });
                    current_messages.push(providers::AiMessage {
                        role: "tool".to_string(),
                        content: formatted,
                        tool_call_id: Some(tool_call.id.clone()),
                        name: Some(tool_call.name.clone()),
                        tool_calls: None,
                    });
                    continue;
                }
                if plan_writes >= MAX_PLAN_WRITES_PER_TURN {
                    let error_data = serde_json::json!({
                        "error": format!(
                            "Limiet planwijzigingen bereikt (max {} per beurt). Vat samen wat je hebt gedaan en vraag de gebruiker welke wijzigingen eerst moeten.",
                            MAX_PLAN_WRITES_PER_TURN
                        ),
                        "retryable": false,
                    });
                    let formatted = format_result(&error_data, profile.tool_result_max_chars);
                    pending_trace.push(ToolCallTrace {
                        name: tool_call.name.clone(),
                        args: tool_call.arguments.clone(),
                        ok: false,
                        text: formatted.clone(),
                        data: Some(error_data.clone()),
                    });
                    dedupe.insert(key, (false, error_data, tool_call.arguments.clone()));
                    current_messages.push(providers::AiMessage {
                        role: "tool".to_string(),
                        content: formatted,
                        tool_call_id: Some(tool_call.id.clone()),
                        name: Some(tool_call.name.clone()),
                        tool_calls: None,
                    });
                    continue;
                }
                plan_writes += 1;
                if !diag_tools.contains(&tool_call.name) {
                    diag_tools.push(tool_call.name.clone());
                }
                emit_activity(app, "tool", Some(&tool_call.name), None);
                let tool_result = stage_plan_add_batch(
                    &tool_call.arguments,
                    schedule_state,
                    client,
                    person_id,
                    pending_actions,
                )
                .await;
                let (ok, data) = if tool_result.success {
                    let data = tool_result.data;
                    if data.get("status").and_then(Value::as_str)
                        == Some("pending_user_confirmation")
                    {
                        staged_pending_actions.push(data.clone());
                    }
                    let (payload, hit) = budget.account(&data);
                    if hit {
                        budget_tripped = true;
                    }
                    (true, payload)
                } else {
                    (false, tool_result.data)
                };
                let formatted = format_result(&data, profile.tool_result_max_chars);
                pending_trace.push(ToolCallTrace {
                    name: tool_call.name.clone(),
                    args: tool_call.arguments.clone(),
                    ok,
                    text: formatted.clone(),
                    data: Some(data.clone()),
                });
                dedupe.insert(key, (ok, data, tool_call.arguments.clone()));
                current_messages.push(providers::AiMessage {
                    role: "tool".to_string(),
                    content: formatted,
                    tool_call_id: Some(tool_call.id.clone()),
                    name: Some(tool_call.name.clone()),
                    tool_calls: None,
                });
                continue;
            }
            let expanded =
                compact::expand_call(&tool_call.name, &tool_call.arguments, &allowed_names);
            let expanded_calls: Vec<CompactCall> = match expanded {
                ExpandResult::Calls(calls) => calls,
                ExpandResult::Error(message) => {
                    let error_data = serde_json::json!({ "error": message });
                    let formatted = format_result(&error_data, profile.tool_result_max_chars);
                    if !diag_tools.contains(&tool_call.name) {
                        diag_tools.push(tool_call.name.clone());
                    }
                    pending_trace.push(ToolCallTrace {
                        name: tool_call.name.clone(),
                        args: tool_call.arguments.clone(),
                        ok: false,
                        text: formatted.clone(),
                        data: Some(error_data),
                    });
                    current_messages.push(providers::AiMessage {
                        role: "tool".to_string(),
                        content: formatted,
                        tool_call_id: Some(tool_call.id.clone()),
                        name: Some(tool_call.name.clone()),
                        tool_calls: None,
                    });
                    continue;
                }
            };

            let mut outcomes: Vec<ExpandedOutcome> = Vec::new();
            for call in expanded_calls {
                // Expand happens before write caps, scoping, diagnostics, trace
                // and execution; repair real-tool args afterwards.
                let mut repaired = providers::ToolCall {
                    id: tool_call.id.clone(),
                    name: call.name,
                    arguments: Value::Object(call.args),
                    status: providers::ToolCallStatus::Pending,
                    thought_signature: None,
                };
                repair_tool_call_args(std::slice::from_mut(&mut repaired));
                let call_name = repaired.name;
                let call_args = repaired.arguments;
                if !diag_tools.contains(&call_name) {
                    diag_tools.push(call_name.clone());
                }
                let key = dedupe_key(&call_name, &call_args);
                if let Some((was_ok, cached_data, cached_args)) = dedupe.get(&key).cloned() {
                    let formatted = format_result(&cached_data, profile.tool_result_max_chars);
                    pending_trace.push(ToolCallTrace {
                        name: call_name.clone(),
                        args: cached_args,
                        ok: was_ok,
                        text: formatted,
                        data: Some(cached_data.clone()),
                    });
                    outcomes.push(ExpandedOutcome {
                        name: call_name,
                        ok: was_ok,
                        data: cached_data,
                        duplicate: true,
                    });
                    continue;
                }
                if PLAN_WRITE_TOOLS.contains(&call_name.as_str()) {
                    if plan_writes >= MAX_PLAN_WRITES_PER_TURN {
                        let error_data = serde_json::json!({
                            "error": format!(
                                "Limiet planwijzigingen bereikt (max {} per beurt). Vat samen wat je hebt gedaan en vraag de gebruiker welke wijzigingen eerst moeten.",
                                MAX_PLAN_WRITES_PER_TURN
                            ),
                            "retryable": false,
                        });
                        let formatted = format_result(&error_data, profile.tool_result_max_chars);
                        pending_trace.push(ToolCallTrace {
                            name: call_name.clone(),
                            args: call_args.clone(),
                            ok: false,
                            text: formatted,
                            data: Some(error_data.clone()),
                        });
                        dedupe.insert(key, (false, error_data.clone(), call_args.clone()));
                        outcomes.push(ExpandedOutcome {
                            name: call_name,
                            ok: false,
                            data: error_data,
                            duplicate: false,
                        });
                        continue;
                    }
                    plan_writes += 1;
                }
                let secs = tool_timeout_secs(&call_name);
                emit_activity(app, "tool", Some(&call_name), None);
                let grade_vak_filter = if call_name == "get_full_grade_overview" {
                    call_args
                        .get("vak")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                } else {
                    None
                };
                let is_schedule_tool = matches!(
                    call_name.as_str(),
                    "get_ai_schedule"
                        | "create_ai_schedule_item"
                        | "update_ai_schedule_item"
                        | "complete_ai_schedule_item"
                        | "dismiss_ai_schedule_item"
                        | "delete_ai_schedule_item"
                        | "move_ai_schedule_item"
                        | "get_plan_settings"
                        | "get_free_slots"
                        | "undo_last_ai_plan_change"
                        | "set_homework_duration"
                        | "run_update_ai_schedule"
                        | "get_day_overview"
                        | "get_week_overview"
                        | "find_upcoming_tests"
                        | "get_unfinished_homework"
                );
                let exec = async {
                    if is_notes_tool(&call_name) {
                        let result = handle_notes_tool(
                            &call_name,
                            &call_args,
                            notes_state,
                            notes_can_edit,
                            app,
                        )
                        .await;
                        (result, call_args.clone())
                    } else if is_schedule_tool {
                        let result = handle_schedule_tool(
                            &call_name,
                            &call_args,
                            schedule_state,
                            client,
                            person_id,
                            plan_settings,
                            app,
                        )
                        .await;
                        (result, call_args.clone())
                    } else {
                        let mut tool_args = call_args.clone();
                        let mut traced_args = call_args.clone();
                        if call_name == "search_everything" {
                            // Desktop notes live in the managed notes state; inject
                            // them so search_everything covers the AI-Geheugen too.
                            let snapshot =
                                crate::commands::ai_notes::ai_read_notes(notes_state).await;
                            if let Some(obj) = tool_args.as_object_mut() {
                                if let Some(content) =
                                    snapshot.get("content").and_then(|v| v.as_str())
                                {
                                    obj.insert(
                                        "_notes_content".to_string(),
                                        Value::String(content.to_string()),
                                    );
                                }
                                if let Some(updated) =
                                    snapshot.get("updated_at").and_then(|v| v.as_str())
                                {
                                    obj.insert(
                                        "_notes_updated_at".to_string(),
                                        Value::String(updated.to_string()),
                                    );
                                }
                            }
                        }
                        let mut c = client.lock().await;
                        if call_name == "get_full_grade_overview" {
                            if let Err(error) = resolve_grade_overview_placeholders(
                                &mut c,
                                &mut tool_args,
                                person_id,
                                pending_actions,
                                opened_grade_set,
                                &turn_now.date,
                            )
                            .await
                            {
                                let result = tools::ToolResult {
                                    tool: call_name.clone(),
                                    success: false,
                                    data: serde_json::json!({ "error": error }),
                                    error: Some(error),
                                };
                                return (result, traced_args);
                            }
                            traced_args = tool_args.clone();
                        }
                        let mut tr = execute_tool_with_opened_grades(
                            &mut c,
                            &call_name,
                            &tool_args,
                            person_id,
                            pending_actions,
                            opened_grade_set,
                        )
                        .await;
                        if tr.success {
                            if let Some(vak) = grade_vak_filter.as_deref() {
                                if call_name == "get_full_grade_overview" {
                                    tr.data = filter_grade_overview(&tr.data, vak);
                                }
                            }
                        }
                        (tr, traced_args)
                    }
                };
                let (tool_result, resolved_args) = match tokio::time::timeout(
                    std::time::Duration::from_secs(secs),
                    exec,
                )
                .await
                {
                    Err(_) => (
                        tools::ToolResult {
                            tool: call_name.clone(),
                            success: false,
                            data: serde_json::json!({
                                "error": format!("Time-out bij tool {} (>{}s)", call_name, secs),
                                "retryable": true,
                            }),
                            error: Some(format!("Time-out bij tool {} (>{}s)", call_name, secs)),
                        },
                        call_args.clone(),
                    ),
                    Ok(pair) => pair,
                };
                let (outcome_ok, outcome_data) = if !tool_result.success {
                    log::error!(
                        "AI tool '{}' failed. Arguments: {} Error: {}",
                        call_name,
                        call_args,
                        tool_result.error.as_deref().unwrap_or("Onbekende fout")
                    );
                    let message = tool_result
                        .error
                        .clone()
                        .or_else(|| {
                            tool_result
                                .data
                                .get("error")
                                .and_then(|v| v.as_str())
                                .map(str::to_string)
                        })
                        .unwrap_or_else(|| "Onbekende fout".to_string());
                    let error_data = match tool_result.data.get("error") {
                        Some(_) => tool_result.data.clone(),
                        None if tool_result.data.is_object()
                            && tool_result
                                .data
                                .as_object()
                                .map(|o| !o.is_empty())
                                .unwrap_or(false) =>
                        {
                            let mut data = tool_result.data.clone();
                            if let Some(obj) = data.as_object_mut() {
                                obj.insert("error".to_string(), Value::String(message));
                            }
                            data
                        }
                        None => serde_json::json!({
                            "error": format!("Fout bij ophalen van data: {}", message)
                        }),
                    };
                    let formatted = format_result(&error_data, profile.tool_result_max_chars);
                    pending_trace.push(ToolCallTrace {
                        name: call_name.clone(),
                        args: resolved_args.clone(),
                        ok: false,
                        text: formatted,
                        data: Some(error_data.clone()),
                    });
                    dedupe.insert(key, (false, error_data.clone(), resolved_args.clone()));
                    (false, error_data)
                } else {
                    if tool_result.data.get("status").and_then(|v| v.as_str())
                        == Some("pending_user_confirmation")
                    {
                        staged_pending_actions.push(tool_result.data.clone());
                    }
                    if PLAN_WRITE_TOOLS.contains(&call_name.as_str()) {
                        plan_changed = true;
                    }
                    let (payload, hit) = budget.account(&tool_result.data);
                    if hit {
                        budget_tripped = true;
                    }
                    let formatted = format_result(&payload, profile.tool_result_max_chars);
                    pending_trace.push(ToolCallTrace {
                        name: call_name.clone(),
                        args: resolved_args.clone(),
                        ok: true,
                        text: formatted,
                        data: Some(payload.clone()),
                    });
                    dedupe.insert(key, (true, payload.clone(), resolved_args.clone()));
                    (true, payload)
                };
                outcomes.push(ExpandedOutcome {
                    name: call_name,
                    ok: outcome_ok,
                    data: outcome_data,
                    duplicate: false,
                });
            }

            let duplicate_any = outcomes.iter().any(|o| o.duplicate);
            let model_value = aggregate_outcomes(&tool_call.name, &outcomes, &allowed_names);
            let mut content = format_result(&model_value, profile.tool_result_max_chars);
            if duplicate_any {
                content.push_str(
                    "\n[Notitie: identieke tool-aanroep als eerder deze beurt — cached resultaat hergebruikt.]",
                );
            }
            current_messages.push(providers::AiMessage {
                role: "tool".to_string(),
                content,
                tool_call_id: Some(tool_call.id.clone()),
                name: Some(tool_call.name.clone()),
                tool_calls: None,
            });
        }
        if !pending_trace.is_empty() {
            trace.push(TurnTrace {
                text: result.content.clone(),
                calls: std::mem::take(&mut pending_trace),
            });
        }
        if stopped {
            break;
        }
        round += 1;
    }

    if !prefetch_trace_calls.is_empty() {
        trace.push(TurnTrace {
            text: String::new(),
            calls: prefetch_trace_calls,
        });
    }

    if stopped {
        record_ai_diag(AiDiagEntry {
            ts: now_millis(),
            platform: "desktop".to_string(),
            provider: provider_id(&config.provider).to_string(),
            model: config.model.clone(),
            op: "tools".to_string(),
            status: "stopped".to_string(),
            duration_ms: diag_start.elapsed().as_millis() as u64,
            error_class: None,
            tool_names: diag_tools.clone(),
            message_shape: Vec::new(),
            provider_type: None,
            profile: Some(profile.name.clone()),
            est_tokens_system: Some(diag_est_system),
            est_tokens_tools: Some(diag_est_tools),
            est_tokens_history: Some(diag_est_history),
            n_tools: Some(diag_n_tools),
            packs: diag_packs.clone(),
        });
        emit_activity(app, "idle", None, None);
        return Ok(AiChatWithToolsResult {
            content: final_content,
            pending_actions: staged_pending_actions,
            stopped: true,
            plan_changed,
            trace,
        });
    }

    // Rounds exhausted with tools pending, or a budget trip after which the
    // model went quiet without answering: one final tools-disabled call with
    // a Dutch nudge instead of a canned fallback.
    let hit_limit = tool_calls_seen && rounds_used >= profile.max_rounds;
    let tripped_quiet = budget_tripped && final_content.is_empty();
    if tool_calls_seen && (hit_limit || tripped_quiet) && !cancelled() {
        let mut closing = current_messages.clone();
        closing.push(providers::AiMessage::simple("system", FINAL_NUDGE));
        emit_activity(app, "answer", None, None);
        let mut close_buf = String::new();
        let mut close_flush = std::time::Instant::now();
        let mut closing_retried = false;
        loop {
            let mut on_attempt = |_attempt: u32| {
                emit_activity(app, "answer", None, None);
            };
            let mut on_text = |delta: String| {
                close_buf.push_str(&delta);
                if close_buf.len() >= 1000
                    || close_flush.elapsed() >= std::time::Duration::from_millis(150)
                {
                    let d = std::mem::take(&mut close_buf);
                    emit_activity(app, "text", None, Some(&d));
                    close_flush = std::time::Instant::now();
                }
            };
            match chat_stream_with_retry(
                provider,
                config,
                &closing,
                &[],
                &should_stop,
                &mut on_attempt,
                &mut on_text,
            )
            .await
            {
                Ok(r) if !r.content.is_empty() => {
                    final_content = r.content;
                    break;
                }
                Ok(_) => break,
                Err(e) if is_tool_use_failed(&e) && !closing_retried => {
                    closing_retried = true;
                    closing.push(providers::AiMessage::simple(
                        "system",
                        tool_use_failed_retry_message(&e, true, layout),
                    ));
                    continue;
                }
                Err(e) if final_content.is_empty() => {
                    record_ai_diag(AiDiagEntry {
                        ts: now_millis(),
                        platform: "desktop".to_string(),
                        provider: provider_id(&config.provider).to_string(),
                        model: config.model.clone(),
                        op: "tools".to_string(),
                        status: "error".to_string(),
                        duration_ms: diag_start.elapsed().as_millis() as u64,
                        error_class: Some(diag_error_class(&e).to_string()),
                        tool_names: diag_tools.clone(),
                        message_shape: diag_message_shape(&closing),
                        provider_type: diag_provider_type(&e),
                        profile: Some(profile.name.clone()),
                        est_tokens_system: Some(diag_est_system),
                        est_tokens_tools: Some(diag_est_tools),
                        est_tokens_history: Some(diag_est_history),
                        n_tools: Some(diag_n_tools),
                        packs: diag_packs.clone(),
                    });
                    return Err(e);
                }
                Err(_) => break,
            }
        }
        if !close_buf.is_empty() {
            let d = std::mem::take(&mut close_buf);
            emit_activity(app, "text", None, Some(&d));
        }
    }

    if final_content.is_empty() {
        final_content = EMPTY_FALLBACK.to_string();
    }

    record_ai_diag(AiDiagEntry {
        ts: now_millis(),
        platform: "desktop".to_string(),
        provider: provider_id(&config.provider).to_string(),
        model: config.model.clone(),
        op: "tools".to_string(),
        status: "ok".to_string(),
        duration_ms: diag_start.elapsed().as_millis() as u64,
        error_class: None,
        tool_names: diag_tools,
        message_shape: Vec::new(),
        provider_type: None,
        profile: Some(profile.name.clone()),
        est_tokens_system: Some(diag_est_system),
        est_tokens_tools: Some(diag_est_tools),
        est_tokens_history: Some(diag_est_history),
        n_tools: Some(diag_n_tools),
        packs: diag_packs,
    });
    emit_activity(app, "idle", None, None);

    Ok(AiChatWithToolsResult {
        content: final_content,
        pending_actions: staged_pending_actions,
        stopped: false,
        plan_changed,
        trace,
    })
}

fn is_notes_tool(name: &str) -> bool {
    matches!(
        name,
        "read_notes" | "append_note" | "edit_note" | "replace_notes"
    )
}

/// Parse frontend AI-Planning settings (camelCase from the shared Settings
/// store; snake_case also accepted). Unknown/missing fields fall back to
/// defaults per field.
fn parse_plan_settings(v: &Value) -> crate::ai::schedule::ScheduleSettings {
    use crate::ai::schedule::{BlockedTime, ScheduleSettings};
    let str_field = |snake: &str, camel: &str| {
        v.get(snake)
            .or_else(|| v.get(camel))
            .and_then(|x| x.as_str())
            .map(|s| s.to_string())
    };
    let blocked_times = v
        .get("blocked_times")
        .or_else(|| v.get("blockedTimes"))
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|b| {
                    Some(BlockedTime {
                        day: b.get("day")?.as_str()?.to_string(),
                        start: b.get("start")?.as_str()?.to_string(),
                        end: b.get("end")?.as_str()?.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    ScheduleSettings {
        bedtime: str_field("bedtime", "bedtime").unwrap_or_else(|| "23:00".to_string()),
        wake_time: str_field("wake_time", "wakeTime").unwrap_or_else(|| "07:00".to_string()),
        blocked_times,
        after_school_buffer_min: v
            .get("after_school_buffer_min")
            .or_else(|| v.get("afterSchoolBufferMin"))
            .and_then(|x| x.as_u64())
            .unwrap_or(60) as u32,
        plan_in_school_gaps: v
            .get("plan_in_school_gaps")
            .or_else(|| v.get("planInSchoolGaps"))
            .and_then(|x| x.as_bool())
            .unwrap_or(false),
        max_study_minutes_per_day: v
            .get("max_study_minutes_per_day")
            .or_else(|| v.get("maxStudyMinutesPerDay"))
            .and_then(|x| x.as_u64())
            .unwrap_or(150) as u32,
        max_study_minutes_free_day: v
            .get("max_study_minutes_free_day")
            .or_else(|| v.get("maxStudyMinutesFreeDay"))
            .and_then(|x| x.as_u64())
            .unwrap_or(240) as u32,
    }
}

/// Overlap with a real lesson (cancelled lessons don't count).
fn lesson_overlap(
    lessons: &[crate::models::calendar::CalendarEvent],
    start: &str,
    end: &str,
) -> Option<String> {
    let s = crate::ai::schedule::iso_to_naive(start)?;
    let e = crate::ai::schedule::iso_to_naive(end)?;
    for ev in lessons {
        if ev.status == 4 || ev.status == 5 {
            continue;
        }
        if let (Some(ls), Some(le)) = (
            crate::ai::schedule::iso_to_naive(&ev.start),
            crate::ai::schedule::iso_to_naive(&ev.einde),
        ) {
            if ls < e && s < le {
                return Some(
                    ev.omschrijving
                        .clone()
                        .filter(|o| !o.trim().is_empty())
                        .unwrap_or_else(|| format!("les {}", ev.id)),
                );
            }
        }
    }
    None
}

fn slot_json(slot: &crate::ai::schedule::FreeSlot) -> Value {
    let minutes = (slot.end - slot.start).num_minutes().max(0);
    serde_json::json!({
        "start": crate::ai::schedule::naive_to_iso(slot.start),
        "end": crate::ai::schedule::naive_to_iso(slot.end),
        "minutes": minutes,
        "date": slot.start.format("%Y-%m-%d").to_string(),
    })
}

/// Nearest free slots for a day, for guardrail rejections and get_free_slots.
/// Lessons fetch is best-effort: on failure only AI items are subtracted and
/// the caller is told via `lessons_checked: false`.
async fn day_lessons(
    client: &SharedClient,
    person_id: i64,
    day: chrono::NaiveDate,
) -> (Vec<crate::models::calendar::CalendarEvent>, bool) {
    let day_str = day.format("%Y-%m-%d").to_string();
    match crate::commands::ai_schedule::fetch_magister_events_inner(
        client.clone(),
        person_id,
        &day_str,
        &day_str,
    )
    .await
    {
        Ok(lessons) => (lessons, true),
        Err(_) => (Vec::new(), false),
    }
}

async fn suggest_free_slots(
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    lessons: &[crate::models::calendar::CalendarEvent],
    plan_settings: &crate::ai::schedule::ScheduleSettings,
    day: chrono::NaiveDate,
    min_minutes: i64,
    count: usize,
) -> Vec<Value> {
    let items = schedule_state.items.read().await;
    let locked = crate::commands::ai_schedule::locked_items_in_window(&items, day, day);
    drop(items);
    let slots = crate::ai::schedule::compute_free_slots(day, day, lessons, &locked, plan_settings);
    slots
        .iter()
        .filter(|s| (s.end - s.start).num_minutes() >= min_minutes)
        .take(count)
        .map(slot_json)
        .collect()
}

/// Batch overlap validation (existing AI items, items within the batch, and
/// lessons). Mirrors TS `validatePlanBatch`.
async fn validate_plan_batch_overlaps(
    normalized: &[Value],
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    client: &SharedClient,
    person_id: i64,
) -> Result<(), Value> {
    let existing = schedule_state.items.read().await.clone();
    let mut days: Vec<chrono::NaiveDate> = Vec::new();
    let mut parsed: Vec<(String, String, bool)> = Vec::new();
    for item in normalized {
        let start = item.get("start").and_then(Value::as_str).unwrap_or("");
        let end = item.get("end").and_then(Value::as_str).unwrap_or("");
        let item_type = item
            .get("item_type")
            .and_then(Value::as_str)
            .unwrap_or("study_block");
        let exempt = item_type == "free_time" || item_type == "sleep";
        parsed.push((start.to_string(), end.to_string(), exempt));
        if let Some(s) = crate::ai::schedule::iso_to_naive(start) {
            let day = s.date();
            if !days.contains(&day) {
                days.push(day);
            }
        }
    }
    let mut lessons_by_day: Vec<(
        chrono::NaiveDate,
        Vec<crate::models::calendar::CalendarEvent>,
    )> = Vec::new();
    for day in days {
        let (lessons, _checked) = day_lessons(client, person_id, day).await;
        lessons_by_day.push((day, lessons));
    }
    let mut invalid: Vec<Value> = Vec::new();
    for (i, item) in normalized.iter().enumerate() {
        let _ = item;
        let (start, end, exempt) = parsed[i].clone();
        if !exempt {
            if let Some(conflict) =
                crate::commands::ai_schedule::find_overlap(&existing, &start, &end, None)
            {
                invalid.push(serde_json::json!({
                    "index": i + 1,
                    "error": format!("Overlap met ai_item '{}'.", conflict),
                }));
                continue;
            }
            let mut batch_conflict = 0usize;
            for j in 0..i {
                let (prev_start, prev_end, prev_exempt) = parsed[j].clone();
                if prev_exempt {
                    continue;
                }
                if crate::ai::schedule::intervals_overlap_str(&start, &end, &prev_start, &prev_end)
                {
                    batch_conflict = j + 1;
                    break;
                }
            }
            if batch_conflict > 0 {
                invalid.push(serde_json::json!({
                    "index": i + 1,
                    "error": format!("Overlap met item {} in deze batch.", batch_conflict),
                }));
                continue;
            }
        }
        if let Some(s) = crate::ai::schedule::iso_to_naive(&start) {
            let day = s.date();
            if let Some((_, lessons)) = lessons_by_day.iter().find(|(d, _)| *d == day) {
                if let Some(conflict) = lesson_overlap(lessons, &start, &end) {
                    invalid.push(serde_json::json!({
                        "index": i + 1,
                        "error": format!("Overlap met les '{}'.", conflict),
                    }));
                }
            }
        }
    }
    if invalid.is_empty() {
        return Ok(());
    }
    let details: Vec<String> = invalid
        .iter()
        .map(|entry| {
            format!(
                "item {}: {}",
                entry.get("index").and_then(Value::as_u64).unwrap_or(0),
                entry.get("error").and_then(Value::as_str).unwrap_or("")
            )
        })
        .collect();
    Err(serde_json::json!({
        "error": format!("plan_toevoegen: ongeldige items: {}.", details.join("; ")),
        "invalid_items": invalid,
    }))
}

fn error_message_of(data: &Value) -> String {
    data.get("error")
        .and_then(Value::as_str)
        .unwrap_or("Onbekende fout")
        .to_string()
}

/// Stage one `plan_add_batch` pending action for >3 `plan_toevoegen` items.
/// Writes nothing until confirmation; validation is all-or-nothing.
async fn stage_plan_add_batch(
    args: &Value,
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    client: &SharedClient,
    person_id: i64,
    pending_actions: &PendingActionStore,
) -> tools::ToolResult {
    let tool_name = "plan_toevoegen".to_string();
    let normalized = match tools::normalize_plan_batch_items(args) {
        Ok(items) => items,
        Err(data) => {
            return tools::ToolResult {
                tool: tool_name,
                success: false,
                data: data.clone(),
                error: Some(error_message_of(&data)),
            };
        }
    };
    if let Err(data) =
        validate_plan_batch_overlaps(&normalized, schedule_state, client, person_id).await
    {
        return tools::ToolResult {
            tool: tool_name,
            success: false,
            data: data.clone(),
            error: Some(error_message_of(&data)),
        };
    }
    let action_id = tools::generate_action_id();
    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let action = PendingAction {
        action_type: "plan_add_batch".to_string(),
        args: serde_json::json!({ "items": normalized }),
        created_at,
    };
    if pending_actions
        .lock()
        .map_err(|e| e.to_string())
        .map(|mut store| {
            store.insert(action_id.clone(), action);
        })
        .is_err()
    {
        return tools::ToolResult {
            tool: tool_name,
            success: false,
            data: serde_json::json!({ "error": "Kon actie niet klaarzetten." }),
            error: Some("Kon actie niet klaarzetten.".to_string()),
        };
    }
    let payload = serde_json::json!({
        "status": "pending_user_confirmation",
        "action_id": action_id,
        "action_type": "plan_add_batch",
        "count": normalized.len(),
        "items": normalized,
        "message": format!(
            "Er zijn {} planblokken klaargezet en ze wachten op bevestiging door de gebruiker. Er is nog NIETS toegevoegd aan Friday's Plan. Vertel de gebruiker dat er bevestiging nodig is.",
            normalized.len()
        ),
    });
    let payload = crate::ai::time::attach_meta(payload);
    tools::ToolResult {
        tool: tool_name,
        success: true,
        data: payload,
        error: None,
    }
}

fn plan_item_type_from_str(s: &str) -> AiScheduleItemType {
    match s {
        "assignment_work" => AiScheduleItemType::AssignmentWork,
        "study_block" => AiScheduleItemType::StudyBlock,
        "homework_review" => AiScheduleItemType::HomeworkReview,
        "custom" => AiScheduleItemType::Custom,
        "break" => AiScheduleItemType::Break,
        "free_time" => AiScheduleItemType::FreeTime,
        "sleep" => AiScheduleItemType::Sleep,
        _ => AiScheduleItemType::Custom,
    }
}

/// Confirm a staged plan batch: all-or-nothing write with one grouped undo.
async fn confirm_plan_add_batch(
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    client: &SharedClient,
    action: &PendingAction,
    _action_id: &str,
    person_id: i64,
) -> Result<Value, String> {
    let normalized =
        tools::normalize_plan_batch_items(&action.args).map_err(|data| error_message_of(&data))?;
    validate_plan_batch_overlaps(&normalized, schedule_state, client, person_id)
        .await
        .map_err(|data| error_message_of(&data))?;
    let now = chrono::Local::now()
        .naive_local()
        .format("%Y-%m-%dT%H:%M:%S")
        .to_string();
    let mut created: Vec<AiScheduleItem> = Vec::new();
    for item in &normalized {
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let start = item
            .get("start")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let end = item
            .get("end")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let item_type = plan_item_type_from_str(
            item.get("item_type")
                .and_then(Value::as_str)
                .unwrap_or("study_block"),
        );
        let id = format!("ai-{}-{}", chrono::Utc::now().timestamp_millis(), {
            use rand::RngExt;
            let r: u32 = rand::rng().random();
            r
        });
        created.push(AiScheduleItem {
            id,
            title,
            description: None,
            location: None,
            item_type,
            start,
            end,
            status: AiScheduleStatus::Planned,
            urgency: 3,
            related_assignment_id: None,
            related_calendar_event_id: None,
            related_subject: None,
            estimated_minutes: None,
            duration_source: None,
            source: AiScheduleSource::AiChat,
            created_at: now.clone(),
            updated_at: now.clone(),
            completed_at: None,
        });
    }
    {
        let mut items = schedule_state.items.write().await;
        items.extend(created.iter().cloned());
        let snapshot = items.clone();
        schedule_state.save(&snapshot);
    }
    let item_ids: Vec<String> = created.iter().map(|item| item.id.clone()).collect();
    if !item_ids.is_empty() {
        if let Ok(mut log) = schedule_state.undo.lock() {
            // One grouped undo entry for the whole batch (counts once toward
            // UNDO_LIMIT; item ids are newline-separated in item_id).
            log.push(crate::commands::ai_schedule::UndoEntry {
                op: "plan_add_batch".to_string(),
                item_id: item_ids.join("\n"),
                before: None,
                after: None,
            });
            while log.len() > crate::commands::ai_schedule::UNDO_LIMIT {
                log.remove(0);
            }
        }
    }
    let item_values: Vec<Value> = created
        .iter()
        .map(|it| serde_json::to_value(it).unwrap_or(Value::Null))
        .collect();
    Ok(serde_json::json!({
        "status": "toegevoegd",
        "count": created.len(),
        "items": item_values,
    }))
}

/// Record an AI plan mutation for undo (max 20, oldest dropped).
async fn push_undo(
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    op: &str,
    item_id: String,
    before: Option<crate::models::ai_schedule::AiScheduleItem>,
    after: Option<crate::models::ai_schedule::AiScheduleItem>,
) {
    if let Ok(mut log) = schedule_state.undo.lock() {
        log.push(crate::commands::ai_schedule::UndoEntry {
            op: op.to_string(),
            item_id,
            before,
            after,
        });
        while log.len() > crate::commands::ai_schedule::UNDO_LIMIT {
            log.remove(0);
        }
    }
}

fn emit_schedule_changed(app: Option<&AppHandle>) {
    let Some(app) = app else {
        return;
    };
    let _ = app.emit("ai-schedule-changed", serde_json::json!({ "source": "ai" }));
}

/// AI-Geheugen tools (plan item 4.4). Writes record `updated_by: "ai"` and
/// emit `ai-notes-changed` so open Settings views refresh live.
async fn handle_notes_tool(
    tool_name: &str,
    args: &Value,
    notes_state: &crate::commands::ai_notes::AiNotesState,
    writable: bool,
    app: Option<&AppHandle>,
) -> tools::ToolResult {
    use crate::commands::ai_notes as notes;
    if tool_name != "read_notes" && !writable {
        return tools::ToolResult {
            tool: tool_name.to_string(),
            success: false,
            data: Value::Null,
            error: Some(
                "Notities bewerken staat uit (Instellingen > AI). Alleen lezen is mogelijk."
                    .to_string(),
            ),
        };
    }
    let outcome: Result<Value, String> = match tool_name {
        "read_notes" => Ok(notes::ai_read_notes(notes_state).await),
        "append_note" => {
            let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
            if text.trim().is_empty() {
                Err("Geen tekst opgegeven om te onthouden.".to_string())
            } else {
                let section = args
                    .get("section")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                notes::ai_append_note(notes_state, section, text.to_string()).await
            }
        }
        "edit_note" => {
            let old = args.get("old_text").and_then(|v| v.as_str()).unwrap_or("");
            let new = args.get("new_text").and_then(|v| v.as_str()).unwrap_or("");
            notes::ai_edit_note(notes_state, old.to_string(), new.to_string()).await
        }
        "replace_notes" => {
            let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
            // Missing revision can never match: forces a read_notes first.
            let rev = args
                .get("expected_revision")
                .and_then(|v| v.as_u64())
                .unwrap_or(u64::MAX);
            notes::ai_replace_notes(notes_state, content.to_string(), rev).await
        }
        _ => Err(format!("Onbekende tool: {}", tool_name)),
    };
    match outcome {
        Ok(data) => {
            if let Some(rev) = data.get("revision").and_then(|v| v.as_u64()) {
                if let Some(app) = app {
                    let _ = app.emit("ai-notes-changed", serde_json::json!({ "revision": rev }));
                }
            }
            tools::ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data,
                error: None,
            }
        }
        Err(e) => tools::ToolResult {
            tool: tool_name.to_string(),
            success: false,
            data: Value::Null,
            error: Some(e),
        },
    }
}

async fn handle_schedule_tool(
    tool_name: &str,
    args: &Value,
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    client: &SharedClient,
    person_id: i64,
    plan_settings: &crate::ai::schedule::ScheduleSettings,
    app: Option<&AppHandle>,
) -> tools::ToolResult {
    match tool_name {
        "get_day_overview"
        | "get_week_overview"
        | "find_upcoming_tests"
        | "get_unfinished_homework" => {
            let items = schedule_state.items.read().await.clone();
            let mut c = client.lock().await;
            if c.token_set.is_none() {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Niet geauthentiseerd bij Magister.".to_string()),
                };
            }
            let mut result = tools::execute_overview_tool(
                &mut c,
                tool_name,
                args,
                person_id,
                &items,
                plan_settings,
                None,
            )
            .await;
            if result.success {
                result.data = crate::ai::time::attach_meta(result.data);
            }
            return result;
        }
        "get_ai_schedule" => {
            // Omitted sides fall back to the 3-week default window (Phase 2);
            // spans over 62 days are clamped, like get_calendar_events.
            let start_arg = args.get("start").and_then(|v| v.as_str()).unwrap_or("");
            let end_arg = args.get("end").and_then(|v| v.as_str()).unwrap_or("");
            let start_arg = start_arg.get(0..10).unwrap_or(start_arg);
            let end_arg = end_arg.get(0..10).unwrap_or(end_arg);
            let offset = tools::int_arg(args, "offset", 0).max(0) as usize;
            let limit = tools::int_arg(args, "limit", tools::CALENDAR_DEFAULT_LIMIT as i64);
            let limit = (limit.max(1).min(tools::CALENDAR_MAX_LIMIT as i64)) as usize;
            let range = match tools::resolve_calendar_range(
                start_arg,
                end_arg,
                &crate::ai::time::today_amsterdam(),
            ) {
                Ok(r) => r,
                Err(e) => {
                    return tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(e),
                    }
                }
            };
            let s = crate::ai::schedule::iso_to_naive(&format!("{}T00:00:00", range.start));
            let e = crate::ai::schedule::iso_to_naive(&format!("{}T23:59:59", range.effective_end));
            if s.is_none() || e.is_none() {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Ongeldige start/eind datum (verwacht ISO 8601).".to_string()),
                };
            }
            let s = s.unwrap();
            let e = e.unwrap();
            let items = schedule_state.items.read().await;
            let mut filtered: Vec<Value> = items
                .iter()
                .filter(|item| {
                    if let (Some(is), Some(ie)) = (
                        crate::ai::schedule::iso_to_naive(&item.start),
                        crate::ai::schedule::iso_to_naive(&item.end),
                    ) {
                        ie >= s && is <= e
                    } else {
                        false
                    }
                })
                .map(|item| serde_json::to_value(item).unwrap_or(Value::Null))
                .collect();
            filtered.sort_by(|a, b| {
                let sa = a.get("start").and_then(|v| v.as_str()).unwrap_or("");
                let sb = b.get("start").and_then(|v| v.as_str()).unwrap_or("");
                sa.cmp(sb)
            });
            let total = filtered.len();
            let (page, truncated, next_offset) = tools::paginate_slice(&filtered, offset, limit);
            tools::ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "items": page,
                    "count": page.len(),
                    "meta": {
                        "requested": { "start": range.start, "end": range.end },
                        "effective": { "start": range.start, "end": range.effective_end },
                        "clamped": range.clamped,
                        "returned": page.len(),
                        "total": total,
                        "truncated": truncated,
                        "next_offset": next_offset,
                        "window_default": { "start": range.window_start, "end": range.window_end },
                    }
                }),
                error: None,
            }
        }
        "create_ai_schedule_item" => {
            // Build item from args
            let title = args
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if title.is_empty() {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Titel is verplicht.".to_string()),
                };
            }
            let item_type_str = args
                .get("item_type")
                .and_then(|v| v.as_str())
                .unwrap_or("custom");
            let item_type = match item_type_str {
                "assignment_work" => AiScheduleItemType::AssignmentWork,
                "study_block" => AiScheduleItemType::StudyBlock,
                "homework_review" => AiScheduleItemType::HomeworkReview,
                "custom" => AiScheduleItemType::Custom,
                "break" => AiScheduleItemType::Break,
                "free_time" => AiScheduleItemType::FreeTime,
                "sleep" => AiScheduleItemType::Sleep,
                _ => AiScheduleItemType::Custom,
            };
            let start = args
                .get("start")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let end = args
                .get("end")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let urgency = args.get("urgency").and_then(|v| v.as_i64()).unwrap_or(3) as u8;
            if !(1..=5).contains(&urgency) {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Urgency moet 1-5 zijn.".to_string()),
                };
            }
            let now = chrono::Local::now()
                .naive_local()
                .format("%Y-%m-%dT%H:%M:%S")
                .to_string();
            let mut item = AiScheduleItem {
                id: format!("ai-{}-{}", chrono::Utc::now().timestamp_millis(), {
                    use rand::RngExt;
                    let r: u32 = rand::rng().random();
                    r
                }),
                title,
                description: args
                    .get("description")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                location: None,
                item_type,
                start: start.clone(),
                end: end.clone(),
                status: AiScheduleStatus::Planned,
                urgency,
                related_assignment_id: args.get("related_assignment_id").and_then(|v| v.as_i64()),
                related_calendar_event_id: args
                    .get("related_calendar_event_id")
                    .and_then(|v| v.as_i64()),
                related_subject: args
                    .get("related_subject")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                estimated_minutes: args
                    .get("estimated_minutes")
                    .and_then(|v| v.as_i64())
                    .map(|v| v as u32),
                duration_source: args
                    .get("estimated_minutes")
                    .and_then(|v| v.as_i64())
                    .map(|_| DurationSource::AiEstimated),
                source: AiScheduleSource::AiChat,
                created_at: now.clone(),
                updated_at: now.clone(),
                completed_at: None,
            };
            // Validate
            if crate::ai::schedule::iso_to_naive(&item.start).is_none()
                || crate::ai::schedule::iso_to_naive(&item.end).is_none()
            {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Ongeldige start/eind datum.".to_string()),
                };
            }
            let s = crate::ai::schedule::iso_to_naive(&item.start).unwrap();
            let e = crate::ai::schedule::iso_to_naive(&item.end).unwrap();
            if e <= s {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Eind moet na start liggen.".to_string()),
                };
            }
            // Overlap guardrail with free-slot suggestions (background
            // free_time/sleep items are exempt from the AI-item check).
            let day = s.date();
            let check_ai_overlap = item.item_type != AiScheduleItemType::FreeTime
                && item.item_type != AiScheduleItemType::Sleep;
            let ai_conflict = if check_ai_overlap {
                let items = schedule_state.items.read().await;
                crate::commands::ai_schedule::find_overlap(&items, &item.start, &item.end, None)
            } else {
                None
            };
            let (lessons, lessons_checked) = day_lessons(client, person_id, day).await;
            let lesson_conflict = lesson_overlap(&lessons, &item.start, &item.end);
            if ai_conflict.is_some() || lesson_conflict.is_some() {
                let suggestions =
                    suggest_free_slots(schedule_state, &lessons, plan_settings, day, 0, 3).await;
                let (kind, what) = match (&ai_conflict, &lesson_conflict) {
                    (Some(id), _) => ("ai_item", id.clone()),
                    (_, Some(les)) => ("les", les.clone()),
                    _ => ("onbekend", String::new()),
                };
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: serde_json::json!({
                        "reason": format!("Overlap met {} '{}'.", kind, what),
                        "conflict_with": { "type": kind, "id": what },
                        "suggestions": suggestions,
                        "lessons_checked": lessons_checked,
                    }),
                    error: Some(format!(
                        "Overlap met {} '{}'. Kies een van de voorgestelde vrije plekken.",
                        kind, what
                    )),
                };
            }
            let mut items = schedule_state.items.write().await;
            items.push(item.clone());
            schedule_state.save(&items);
            push_undo(
                schedule_state,
                "create_ai_schedule_item",
                item.id.clone(),
                None,
                Some(item.clone()),
            )
            .await;
            emit_schedule_changed(app);
            tools::ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::to_value(&item).unwrap_or(Value::Null),
                error: None,
            }
        }
        "update_ai_schedule_item" => {
            let id = args
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if id.is_empty() {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("ID is verplicht.".to_string()),
                };
            }
            let mut items = schedule_state.items.write().await;
            let idx = items.iter().position(|i| i.id == id);
            let before = match idx {
                Some(i) => items[i].clone(),
                None => {
                    return tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(format!("Item '{}' niet gevonden.", id)),
                    }
                }
            };
            drop(items);
            // Apply patch
            let mut item = before.clone();
            if let Some(v) = args.get("title").and_then(|v| v.as_str()) {
                item.title = v.to_string();
            }
            if let Some(v) = args.get("description").and_then(|v| v.as_str()) {
                item.description = Some(v.to_string());
            }
            if let Some(v) = args.get("item_type").and_then(|v| v.as_str()) {
                item.item_type = match v {
                    "assignment_work" => AiScheduleItemType::AssignmentWork,
                    "study_block" => AiScheduleItemType::StudyBlock,
                    "homework_review" => AiScheduleItemType::HomeworkReview,
                    "custom" => AiScheduleItemType::Custom,
                    "break" => AiScheduleItemType::Break,
                    "free_time" => AiScheduleItemType::FreeTime,
                    "sleep" => AiScheduleItemType::Sleep,
                    _ => item.item_type,
                };
            }
            if let Some(v) = args.get("start").and_then(|v| v.as_str()) {
                item.start = v.to_string();
            }
            if let Some(v) = args.get("end").and_then(|v| v.as_str()) {
                item.end = v.to_string();
            }
            if let Some(v) = args.get("urgency").and_then(|v| v.as_i64()) {
                if !(1..=5).contains(&(v as u8)) {
                    return tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some("Urgency moet 1-5 zijn.".to_string()),
                    };
                }
                item.urgency = v as u8;
            }
            if let Some(v) = args.get("estimated_minutes").and_then(|v| v.as_i64()) {
                item.estimated_minutes = Some(v as u32);
                item.duration_source = Some(DurationSource::AiEstimated);
            }
            if let Some(v) = args.get("status").and_then(|v| v.as_str()) {
                item.status = match v {
                    "planned" => AiScheduleStatus::Planned,
                    "in_progress" => AiScheduleStatus::InProgress,
                    "completed" => AiScheduleStatus::Completed,
                    "dismissed" => AiScheduleStatus::Dismissed,
                    _ => item.status,
                };
                if item.status == AiScheduleStatus::Completed && item.completed_at.is_none() {
                    item.completed_at = Some(
                        chrono::Local::now()
                            .naive_local()
                            .format("%Y-%m-%dT%H:%M:%S")
                            .to_string(),
                    );
                }
                if item.status != AiScheduleStatus::Completed {
                    item.completed_at = None;
                }
            }
            item.updated_at = chrono::Local::now()
                .naive_local()
                .format("%Y-%m-%dT%H:%M:%S")
                .to_string();
            // Validate
            let (s, e) = match (
                crate::ai::schedule::iso_to_naive(&item.start),
                crate::ai::schedule::iso_to_naive(&item.end),
            ) {
                (Some(s), Some(e)) => (s, e),
                _ => {
                    return tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some("Ongeldige start/eind datum.".to_string()),
                    };
                }
            };
            if e <= s {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Eind moet na start liggen.".to_string()),
                };
            }
            // Overlap guardrail when the item stays plannable and its time
            // or type changed, with free-slot suggestions.
            let time_changed = item.start != before.start
                || item.end != before.end
                || item.item_type != before.item_type;
            let plannable = item.item_type != AiScheduleItemType::FreeTime
                && item.item_type != AiScheduleItemType::Sleep
                && item.status != AiScheduleStatus::Completed
                && item.status != AiScheduleStatus::Dismissed;
            if time_changed && plannable {
                let day = s.date();
                let ai_conflict = {
                    let items = schedule_state.items.read().await;
                    crate::commands::ai_schedule::find_overlap(
                        &items,
                        &item.start,
                        &item.end,
                        Some(&id),
                    )
                };
                let (lessons, lessons_checked) = day_lessons(client, person_id, day).await;
                let lesson_conflict = lesson_overlap(&lessons, &item.start, &item.end);
                if ai_conflict.is_some() || lesson_conflict.is_some() {
                    let suggestions =
                        suggest_free_slots(schedule_state, &lessons, plan_settings, day, 0, 3)
                            .await;
                    let (kind, what) = match (&ai_conflict, &lesson_conflict) {
                        (Some(cid), _) => ("ai_item", cid.clone()),
                        (_, Some(les)) => ("les", les.clone()),
                        _ => ("onbekend", String::new()),
                    };
                    return tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: serde_json::json!({
                            "reason": format!("Overlap met {} '{}'.", kind, what),
                            "conflict_with": { "type": kind, "id": what },
                            "suggestions": suggestions,
                            "lessons_checked": lessons_checked,
                        }),
                        error: Some(format!(
                            "Overlap met {} '{}'. Kies een van de voorgestelde vrije plekken.",
                            kind, what
                        )),
                    };
                }
            }
            // Apply under the write lock (re-check existence: lost races fail).
            {
                let mut items = schedule_state.items.write().await;
                match items.iter().position(|i| i.id == id) {
                    Some(idx) => items[idx] = item.clone(),
                    None => {
                        return tools::ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(format!("Item '{}' niet gevonden.", id)),
                        };
                    }
                }
                let snapshot = items.clone();
                schedule_state.save(&snapshot);
            }
            push_undo(
                schedule_state,
                "update_ai_schedule_item",
                id.clone(),
                Some(before),
                Some(item.clone()),
            )
            .await;
            emit_schedule_changed(app);
            tools::ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::to_value(&item).unwrap_or(Value::Null),
                error: None,
            }
        }
        "complete_ai_schedule_item" => {
            let id = args
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut items = schedule_state.items.write().await;
            let item = items.iter_mut().find(|i| i.id == id);
            match item {
                Some(it) => {
                    let before = it.clone();
                    it.status = AiScheduleStatus::Completed;
                    let now = chrono::Local::now()
                        .naive_local()
                        .format("%Y-%m-%dT%H:%M:%S")
                        .to_string();
                    it.completed_at = Some(now.clone());
                    it.updated_at = now;
                    let after = it.clone();
                    let snapshot = items.clone();
                    schedule_state.save(&snapshot);
                    drop(items);
                    push_undo(
                        schedule_state,
                        "complete_ai_schedule_item",
                        id.clone(),
                        Some(before),
                        Some(after),
                    )
                    .await;
                    emit_schedule_changed(app);
                    tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({ "id": id, "status": "completed" }),
                        error: None,
                    }
                }
                None => tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(format!("Item '{}' niet gevonden.", id)),
                },
            }
        }
        "dismiss_ai_schedule_item" => {
            let id = args
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut items = schedule_state.items.write().await;
            let item = items.iter_mut().find(|i| i.id == id);
            match item {
                Some(it) => {
                    let before = it.clone();
                    it.status = AiScheduleStatus::Dismissed;
                    it.updated_at = chrono::Local::now()
                        .naive_local()
                        .format("%Y-%m-%dT%H:%M:%S")
                        .to_string();
                    let after = it.clone();
                    let snapshot = items.clone();
                    schedule_state.save(&snapshot);
                    drop(items);
                    push_undo(
                        schedule_state,
                        "dismiss_ai_schedule_item",
                        id.clone(),
                        Some(before),
                        Some(after),
                    )
                    .await;
                    emit_schedule_changed(app);
                    tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({ "id": id, "status": "dismissed" }),
                        error: None,
                    }
                }
                None => tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(format!("Item '{}' niet gevonden.", id)),
                },
            }
        }
        "set_homework_duration" => {
            let assignment_id = args.get("assignment_id").and_then(|v| v.as_i64());
            let estimated_minutes = args
                .get("estimated_minutes")
                .and_then(|v| v.as_i64())
                .map(|v| v as u32);
            let urgency = args
                .get("urgency")
                .and_then(|v| v.as_i64())
                .map(|v| v as u8);
            if assignment_id.is_none() || estimated_minutes.is_none() {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("assignment_id en estimated_minutes zijn verplicht.".to_string()),
                };
            }
            let assignment_id = assignment_id.unwrap();
            let estimated_minutes = estimated_minutes.unwrap();
            if estimated_minutes == 0 || estimated_minutes > 600 {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Ongeldige duur (1-600).".to_string()),
                };
            }
            if let Some(u) = urgency {
                if !(1..=5).contains(&u) {
                    return tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some("Urgency moet 1-5 zijn.".to_string()),
                    };
                }
            }
            let mut items = schedule_state.items.write().await;
            let now = chrono::Local::now()
                .naive_local()
                .format("%Y-%m-%dT%H:%M:%S")
                .to_string();
            if let Some(item) = items
                .iter_mut()
                .find(|i| i.related_assignment_id == Some(assignment_id))
            {
                let before = item.clone();
                item.estimated_minutes = Some(estimated_minutes);
                item.duration_source = Some(DurationSource::UserEntered);
                if let Some(u) = urgency {
                    item.urgency = u;
                }
                item.updated_at = now.clone();
                let cloned = item.clone();
                let snapshot = items.clone();
                schedule_state.save(&snapshot);
                drop(items);
                push_undo(
                    schedule_state,
                    "set_homework_duration",
                    cloned.id.clone(),
                    Some(before),
                    Some(cloned.clone()),
                )
                .await;
                emit_schedule_changed(app);
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: true,
                    data: serde_json::to_value(&cloned).unwrap_or(Value::Null),
                    error: None,
                };
            }
            // No existing item: create one
            let new_item = AiScheduleItem {
                id: format!("work-{}-manual", assignment_id),
                title: format!("Huiswerk {}", assignment_id),
                description: Some("Duur ingesteld via AI".to_string()),
                location: None,
                item_type: AiScheduleItemType::AssignmentWork,
                start: now.clone(),
                end: {
                    let start_dt = crate::ai::schedule::iso_to_naive(&now)
                        .unwrap_or(chrono::Local::now().naive_local());
                    let end_dt = start_dt + chrono::Duration::minutes(estimated_minutes as i64);
                    crate::ai::schedule::naive_to_iso(end_dt)
                },
                status: AiScheduleStatus::Planned,
                urgency: urgency.unwrap_or(3),
                related_assignment_id: Some(assignment_id),
                related_calendar_event_id: None,
                related_subject: args
                    .get("subject")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                estimated_minutes: Some(estimated_minutes),
                duration_source: Some(DurationSource::UserEntered),
                source: AiScheduleSource::User,
                created_at: now.clone(),
                updated_at: now,
                completed_at: None,
            };
            items.push(new_item.clone());
            let snapshot = items.clone();
            schedule_state.save(&snapshot);
            drop(items);
            push_undo(
                schedule_state,
                "set_homework_duration",
                new_item.id.clone(),
                None,
                Some(new_item.clone()),
            )
            .await;
            emit_schedule_changed(app);
            tools::ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::to_value(&new_item).unwrap_or(Value::Null),
                error: None,
            }
        }
        "run_update_ai_schedule" => {
            // Trigger the same planning as the manual button
            if person_id == 0 {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Geen person_id beschikbaar voor planning.".to_string()),
                };
            }
            // Need to clone client Arc for inner
            let client_clone = client.clone();
            // Respect the frontend AI-Planning settings (threaded through the
            // chat call) instead of silently using defaults.
            let settings = plan_settings.clone();
            match crate::commands::ai_schedule::perform_update_inner(
                schedule_state,
                client_clone,
                person_id,
                settings,
            )
            .await
            {
                Ok(updated) => {
                    let vals: Vec<Value> = updated
                        .iter()
                        .map(|i| serde_json::to_value(i).unwrap_or(Value::Null))
                        .collect();
                    // Bound the prompt payload: the full replan can be long.
                    let total = vals.len();
                    let (page, truncated, _) =
                        tools::paginate_slice(&vals, 0, tools::CALENDAR_DEFAULT_LIMIT);
                    emit_schedule_changed(app);
                    // Summarise what actually changed so the model reports
                    // accurately instead of claiming a generic success.
                    let mut n_study = 0usize;
                    let mut n_work = 0usize;
                    let mut n_review = 0usize;
                    let mut tests_covered: Vec<String> = Vec::new();
                    for it in &updated {
                        use crate::models::ai_schedule::AiScheduleItemType as T;
                        match it.item_type {
                            T::StudyBlock => {
                                n_study += 1;
                                if it.id.starts_with("study-test-") {
                                    let vak = it
                                        .related_subject
                                        .clone()
                                        .unwrap_or_else(|| "onbekend vak".to_string());
                                    let when = it.start.get(0..10).unwrap_or("?").to_string();
                                    let entry = format!("{} ({})", vak, when);
                                    if !tests_covered.contains(&entry) {
                                        tests_covered.push(entry);
                                    }
                                }
                            }
                            T::AssignmentWork => n_work += 1,
                            T::HomeworkReview => n_review += 1,
                            _ => {}
                        }
                    }
                    tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({
                            "items": page,
                            "count": page.len(),
                            "total": total,
                            "truncated": truncated,
                            "message": "Planning bijgewerkt voor deze week + volgende week.",
                            "summary": {
                                "study_blocks": n_study,
                                "work_blocks": n_work,
                                "review_blocks": n_review,
                                "tests_covered": tests_covered,
                            }
                        }),
                        error: None,
                    }
                }
                Err(e) => tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(e),
                },
            }
        }
        "delete_ai_schedule_item" => {
            let id = args
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if id.is_empty() {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("ID is verplicht.".to_string()),
                };
            }
            let mut items = schedule_state.items.write().await;
            let idx = items.iter().position(|i| i.id == id);
            match idx {
                Some(i) => {
                    let before = items.remove(i);
                    let snapshot = items.clone();
                    schedule_state.save(&snapshot);
                    drop(items);
                    push_undo(
                        schedule_state,
                        "delete_ai_schedule_item",
                        id.clone(),
                        Some(before),
                        None,
                    )
                    .await;
                    emit_schedule_changed(app);
                    tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({ "id": id, "status": "deleted" }),
                        error: None,
                    }
                }
                None => tools::ToolResult {
                    // Idempotent: een al verdwenen item (bv. dubbel opgeruimd
                    // huiswerk) is succes, niet "niet gevonden".
                    tool: tool_name.to_string(),
                    success: true,
                    data: serde_json::json!({
                        "id": id,
                        "status": "deleted",
                        "already_gone": true
                    }),
                    error: None,
                },
            }
        }
        "move_ai_schedule_item" => {
            let id = args
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let new_start = args
                .get("new_start")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if id.is_empty() || new_start.is_empty() {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("ID en new_start zijn verplicht.".to_string()),
                };
            }
            let before = {
                let items = schedule_state.items.read().await;
                match items.iter().find(|i| i.id == id) {
                    Some(it) => it.clone(),
                    None => {
                        return tools::ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(format!("Item '{}' niet gevonden.", id)),
                        };
                    }
                }
            };
            // Keep the duration, move the start.
            let (old_s, old_e) = match (
                crate::ai::schedule::iso_to_naive(&before.start),
                crate::ai::schedule::iso_to_naive(&before.end),
            ) {
                (Some(s), Some(e)) => (s, e),
                _ => {
                    return tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some("Item heeft een ongeldige start/eind datum.".to_string()),
                    };
                }
            };
            let duration = old_e - old_s;
            if duration.num_seconds() <= 0 {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Item heeft geen positieve duur.".to_string()),
                };
            }
            let new_s = match crate::ai::schedule::iso_to_naive(&new_start) {
                Some(s) => s,
                None => {
                    return tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some("Ongeldige new_start (verwacht ISO 8601).".to_string()),
                    };
                }
            };
            let new_e = new_s + duration;
            let new_start_str = crate::ai::schedule::naive_to_iso(new_s);
            let new_end_str = crate::ai::schedule::naive_to_iso(new_e);
            // Overlap guardrail with free-slot suggestions.
            let day = new_s.date();
            let ai_conflict = {
                let items = schedule_state.items.read().await;
                crate::commands::ai_schedule::find_overlap(
                    &items,
                    &new_start_str,
                    &new_end_str,
                    Some(&id),
                )
            };
            let (lessons, lessons_checked) = day_lessons(client, person_id, day).await;
            let lesson_conflict = lesson_overlap(&lessons, &new_start_str, &new_end_str);
            if ai_conflict.is_some() || lesson_conflict.is_some() {
                let suggestions =
                    suggest_free_slots(schedule_state, &lessons, plan_settings, day, 0, 3).await;
                let (kind, what) = match (&ai_conflict, &lesson_conflict) {
                    (Some(cid), _) => ("ai_item", cid.clone()),
                    (_, Some(les)) => ("les", les.clone()),
                    _ => ("onbekend", String::new()),
                };
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: serde_json::json!({
                        "reason": format!("Overlap met {} '{}'.", kind, what),
                        "conflict_with": { "type": kind, "id": what },
                        "suggestions": suggestions,
                        "lessons_checked": lessons_checked,
                    }),
                    error: Some(format!(
                        "Overlap met {} '{}'. Kies een van de voorgestelde vrije plekken.",
                        kind, what
                    )),
                };
            }
            let mut item = before.clone();
            item.start = new_start_str;
            item.end = new_end_str;
            item.updated_at = chrono::Local::now()
                .naive_local()
                .format("%Y-%m-%dT%H:%M:%S")
                .to_string();
            {
                let mut items = schedule_state.items.write().await;
                match items.iter().position(|i| i.id == id) {
                    Some(idx) => items[idx] = item.clone(),
                    None => {
                        return tools::ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(format!("Item '{}' niet gevonden.", id)),
                        };
                    }
                }
                let snapshot = items.clone();
                schedule_state.save(&snapshot);
            }
            push_undo(
                schedule_state,
                "move_ai_schedule_item",
                id.clone(),
                Some(before),
                Some(item.clone()),
            )
            .await;
            emit_schedule_changed(app);
            tools::ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::to_value(&item).unwrap_or(Value::Null),
                error: None,
            }
        }
        "get_plan_settings" => tools::ToolResult {
            tool: tool_name.to_string(),
            success: true,
            data: serde_json::json!({
                "bedtime": plan_settings.bedtime,
                "wake_time": plan_settings.wake_time,
                "blocked_times": plan_settings.blocked_times.iter().map(|b| serde_json::json!({
                    "day": b.day, "start": b.start, "end": b.end
                })).collect::<Vec<_>>(),
                "after_school_buffer_min": plan_settings.after_school_buffer_min,
                "plan_in_school_gaps": plan_settings.plan_in_school_gaps,
            }),
            error: None,
        },
        "get_free_slots" => {
            let date_arg = args.get("date").and_then(|v| v.as_str()).unwrap_or("");
            let end_arg = args.get("end").and_then(|v| v.as_str()).unwrap_or("");
            let min_minutes = args
                .get("min_minutes")
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
                .max(0);
            let start_day = match chrono::NaiveDate::parse_from_str(
                date_arg.get(0..10).unwrap_or(date_arg),
                "%Y-%m-%d",
            ) {
                Ok(d) => d,
                Err(_) => {
                    return tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: false,
                        data: Value::Null,
                        error: Some(format!(
                            "Ongeldige datum '{}' (verwacht yyyy-MM-dd).",
                            date_arg
                        )),
                    };
                }
            };
            let end_day = if end_arg.is_empty() {
                start_day
            } else {
                match chrono::NaiveDate::parse_from_str(
                    end_arg.get(0..10).unwrap_or(end_arg),
                    "%Y-%m-%d",
                ) {
                    Ok(d) => d,
                    Err(_) => {
                        return tools::ToolResult {
                            tool: tool_name.to_string(),
                            success: false,
                            data: Value::Null,
                            error: Some(format!(
                                "Ongeldige einddatum '{}' (verwacht yyyy-MM-dd).",
                                end_arg
                            )),
                        };
                    }
                }
            };
            if end_day < start_day {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Einddatum ligt voor startdatum. Wissel ze om.".to_string()),
                };
            }
            if (end_day - start_day).num_days() > tools::CALENDAR_MAX_SPAN_DAYS {
                return tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some(format!(
                        "Bereik te groot (max {} dagen). Vernauw het bereik.",
                        tools::CALENDAR_MAX_SPAN_DAYS
                    )),
                };
            }
            let start_str = start_day.format("%Y-%m-%d").to_string();
            let end_str = end_day.format("%Y-%m-%d").to_string();
            let lessons = crate::commands::ai_schedule::fetch_magister_events_inner(
                client.clone(),
                person_id,
                &start_str,
                &end_str,
            )
            .await;
            let lessons_checked = lessons.is_ok();
            let lessons = lessons.unwrap_or_default();
            let items = schedule_state.items.read().await;
            let locked =
                crate::commands::ai_schedule::locked_items_in_window(&items, start_day, end_day);
            drop(items);
            let slots = crate::ai::schedule::compute_free_slots(
                start_day,
                end_day,
                &lessons,
                &locked,
                plan_settings,
            );
            let all: Vec<Value> = slots
                .iter()
                .filter(|s| (s.end - s.start).num_minutes() >= min_minutes)
                .map(slot_json)
                .collect();
            let total = all.len();
            let shown: Vec<Value> = all.into_iter().take(60).collect();
            let truncated = total > shown.len();
            tools::ToolResult {
                tool: tool_name.to_string(),
                success: true,
                data: serde_json::json!({
                    "slots": shown,
                    "count": shown.len(),
                    "total": total,
                    "truncated": truncated,
                    "lessons_checked": lessons_checked,
                }),
                error: None,
            }
        }
        "undo_last_ai_plan_change" => {
            let entry = match schedule_state.undo.lock() {
                Ok(mut log) => log.pop(),
                Err(_) => None,
            };
            match entry {
                None => tools::ToolResult {
                    tool: tool_name.to_string(),
                    success: false,
                    data: Value::Null,
                    error: Some("Niets om ongedaan te maken.".to_string()),
                },
                Some(e) if e.op == "plan_add_batch" => {
                    let item_ids: Vec<String> = e
                        .item_id
                        .split('\n')
                        .filter(|id| !id.is_empty())
                        .map(str::to_string)
                        .collect();
                    {
                        let mut items = schedule_state.items.write().await;
                        items.retain(|i| !item_ids.contains(&i.id));
                        let snapshot = items.clone();
                        schedule_state.save(&snapshot);
                    }
                    emit_schedule_changed(app);
                    let count = item_ids.len();
                    let first_id = item_ids.first().cloned().unwrap_or_default();
                    tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({
                            "undone": {
                                "op": "plan_add_batch",
                                "item_id": first_id,
                                "item_ids": item_ids,
                                "count": count,
                            },
                            "item": Value::Null,
                        }),
                        error: None,
                    }
                }
                Some(e) => {
                    let mut items = schedule_state.items.write().await;
                    if e.before.is_none() && e.after.is_some() {
                        // Was created: remove again.
                        items.retain(|i| i.id != e.item_id);
                    } else if let Some(before) = &e.before {
                        // Was deleted or modified: restore (re-insert if gone).
                        match items.iter().position(|i| i.id == e.item_id) {
                            Some(idx) => items[idx] = before.clone(),
                            None => items.push(before.clone()),
                        }
                    }
                    let snapshot = items.clone();
                    schedule_state.save(&snapshot);
                    drop(items);
                    emit_schedule_changed(app);
                    tools::ToolResult {
                        tool: tool_name.to_string(),
                        success: true,
                        data: serde_json::json!({
                            "undone": { "op": e.op, "item_id": e.item_id },
                            "item": e.before.map(|b| serde_json::to_value(&b).unwrap_or(Value::Null)),
                        }),
                        error: None,
                    }
                }
            }
        }
        _ => tools::ToolResult {
            tool: tool_name.to_string(),
            success: false,
            data: Value::Null,
            error: Some(format!("Onbekende schedule tool: {}", tool_name)),
        },
    }
}

/// Confirm and execute a previously-staged AI action (e.g. sending a message).
///
/// This is the only path that performs real write operations on the user's
/// behalf. The pending action is consumed: it can only be confirmed once and
/// expires after [`crate::ai::tools::PENDING_ACTION_TTL_SECS`] seconds.
#[tauri::command]
pub async fn confirm_pending_action(
    state: State<'_, AiState>,
    client: State<'_, SharedClient>,
    schedule_state: State<'_, crate::commands::ai_schedule::AiScheduleState>,
    app: AppHandle,
    action_id: String,
) -> Result<String, String> {
    let result = confirm_pending_action_impl(
        &state.pending_actions,
        client.inner(),
        &schedule_state,
        &action_id,
    )
    .await?;
    if result.get("status").and_then(Value::as_str) == Some("toegevoegd") {
        emit_schedule_changed(Some(&app));
    }
    Ok(serde_json::to_string(&result).unwrap_or_else(|_| "Actie uitgevoerd.".to_string()))
}

/// Shared implementation for the Tauri command and unit tests: consumes the
/// pending action exactly once (second confirm fails), then runs it.
async fn confirm_pending_action_impl(
    pending_actions: &PendingActionStore,
    client: &SharedClient,
    schedule_state: &crate::commands::ai_schedule::AiScheduleState,
    action_id: &str,
) -> Result<Value, String> {
    let action: PendingAction = {
        let mut store = pending_actions.lock().map_err(|e| e.to_string())?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        // Prune expired actions so a stale confirm button can never fire.
        store.retain(|_, a| now.saturating_sub(a.created_at) < tools::PENDING_ACTION_TTL_SECS);
        store.remove(action_id).ok_or_else(|| {
            "De actie is niet meer beschikbaar (verlopen of al bevestigd).".to_string()
        })?
    };

    if action.action_type == "plan_add_batch" {
        let person_id = {
            let c = client.lock().await;
            c.token_set.as_ref().and_then(|t| t.person_id).unwrap_or(0)
        };
        return confirm_plan_add_batch(schedule_state, client, &action, action_id, person_id).await;
    }

    let mut c = client.lock().await;
    execute_pending_action(&mut c, &action).await
}

/// Get a quick AI insight for a specific page.
/// This is a convenience wrapper that builds the messages and calls ai_chat.
#[tauri::command]
pub async fn ai_page_insight(
    state: State<'_, AiState>,
    page: String,
    data_json: String,
    query: String,
) -> Result<String, String> {
    let page_context = match page.as_str() {
        "dashboard" => format!(
            "Pagina: Dashboard (overzicht)\nData: {}\nVraag: {}",
            data_json, query
        ),
        "grades" => format!("Pagina: Cijfers\nData: {}\nVraag: {}", data_json, query),
        _ => format!("Pagina: {}\nData: {}\nVraag: {}", page, data_json, query),
    };

    let config = state.config.lock().map_err(|e| e.to_string())?.clone();
    let turn_utc = chrono::Utc::now();
    let now_block = crate::ai::time::format_now_block_at(turn_utc);
    let static_prompt = crate::ai_client::static_no_tools_system_prompt();
    let dynamic_block =
        crate::ai_client::dynamic_system_block(Some(&page_context), None, &now_block);
    let ai_messages = build_no_tools_turn_messages(
        vec![providers::AiMessage::simple("user", query)],
        &static_prompt,
        &dynamic_block,
    );

    crate::ai_client::send_chat(&config, &ai_messages).await
}

/// List available models from the configured provider.
#[tauri::command]
pub async fn list_ai_models(state: State<'_, AiState>) -> Result<Vec<String>, String> {
    let config = state.config.lock().map_err(|e| e.to_string())?.clone();
    crate::ai_client::list_models(&config).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contains_status_needs_standalone_numbers() {
        assert!(contains_status("HTTP 503 Service Unavailable", "503"));
        assert!(contains_status("status: 429", "429"));
        assert!(!contains_status("lesson 1503 done", "503"));
        assert!(!contains_status("id 14290", "429"));
        assert!(!contains_status("all good", "503"));
    }

    #[test]
    fn retry_policy_matches_ts_taxonomy() {
        // Retryable: transient network + 408/429/502/503/504.
        for msg in [
            "HTTP 429 Too Many Requests",
            "request failed with HTTP 503",
            "HTTP 502 Bad Gateway",
            "HTTP 504",
            "HTTP 408 Request Timeout",
            "error sending request: connection closed",
            "operation timed out",
            "dns error: no such host",
        ] {
            assert!(provider_error_retryable(msg), "should retry: {}", msg);
        }
        // Fatal: auth, model, bad request.
        for msg in [
            "HTTP 401 Unauthorized",
            "HTTP 403 Forbidden",
            "HTTP 404 model not found: gpt-9",
            "HTTP 400 Bad request",
            "invalid_api_key: check your key",
            "model_not_found",
        ] {
            assert!(!provider_error_retryable(msg), "must not retry: {}", msg);
        }
    }

    #[test]
    fn overflow_detection() {
        assert!(is_context_overflow(
            "This model's maximum context length is 128000 tokens"
        ));
        assert!(is_context_overflow("context_length_exceeded"));
        assert!(!is_context_overflow("HTTP 503 Service Unavailable"));
        assert!(!is_context_overflow("all good"));
    }

    #[test]
    fn dedupe_key_ignores_key_order() {
        let a = serde_json::json!({"start": "2026-09-21", "end": "2026-09-27"});
        let b = serde_json::json!({"end": "2026-09-27", "start": "2026-09-21"});
        assert_eq!(
            dedupe_key("get_calendar_events", &a),
            dedupe_key("get_calendar_events", &b)
        );
        assert_ne!(
            dedupe_key("get_calendar_events", &a),
            dedupe_key(
                "get_calendar_events",
                &serde_json::json!({"start": "2026-09-22"})
            )
        );
        assert_ne!(dedupe_key("a", &a), dedupe_key("b", &a));
    }

    #[test]
    fn trim_history_keeps_system_plus_tail() {
        let mut msgs: Vec<providers::AiMessage> = vec![providers::AiMessage::simple("system", "s")];
        for i in 0..10 {
            msgs.push(providers::AiMessage::simple("user", format!("old {}", i)));
        }
        trim_history(&mut msgs);
        assert_eq!(msgs.len(), 5);
        assert_eq!(msgs[0].content, "s");
        assert_eq!(msgs[4].content, "old 9");
    }

    struct ScriptProvider {
        calls: Mutex<usize>,
        fail_first: usize,
        fail_with: String,
    }

    #[async_trait::async_trait]
    impl providers::AiProvider for ScriptProvider {
        async fn chat(
            &self,
            _config: &AiConfig,
            _messages: &[providers::AiMessage],
            _tools: &[tools::ToolDef],
        ) -> Result<providers::AiChatResult, String> {
            let mut c = self.calls.lock().unwrap();
            *c += 1;
            if *c <= self.fail_first {
                return Err(self.fail_with.clone());
            }
            Ok(providers::AiChatResult {
                content: "ok".to_string(),
                tool_calls: vec![],
            })
        }

        async fn validate_key(&self, _config: &AiConfig) -> Result<bool, String> {
            Ok(true)
        }
    }

    #[tokio::test]
    async fn retry_429_then_success() {
        let provider = ScriptProvider {
            calls: Mutex::new(0),
            fail_first: 1,
            fail_with: "HTTP 429 Too Many Requests".to_string(),
        };
        let config = AiConfig::default();
        let out = chat_with_retry(&provider, &config, &[], &[]).await;
        assert!(out.is_ok());
        assert_eq!(*provider.calls.lock().unwrap(), 2);
    }

    #[tokio::test]
    async fn no_retry_on_401() {
        let provider = ScriptProvider {
            calls: Mutex::new(0),
            fail_first: 99,
            fail_with: "HTTP 401 Unauthorized".to_string(),
        };
        let config = AiConfig::default();
        let out = chat_with_retry(&provider, &config, &[], &[]).await;
        assert!(out.is_err());
        assert_eq!(*provider.calls.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn gives_up_after_four_attempts() {
        let provider = ScriptProvider {
            calls: Mutex::new(0),
            fail_first: 99,
            fail_with: "HTTP 503 Service Unavailable".to_string(),
        };
        let config = AiConfig::default();
        let out = chat_with_retry(&provider, &config, &[], &[]).await;
        assert!(out.is_err());
        assert_eq!(*provider.calls.lock().unwrap(), 4);
    }

    #[test]
    fn schedule_defs_cover_all_plan_tools() {
        let defs = tools::get_all_tool_defs();
        let names: Vec<&str> = defs.iter().map(|t| t.name.as_str()).collect();
        for needed in [
            "get_ai_schedule",
            "create_ai_schedule_item",
            "update_ai_schedule_item",
            "complete_ai_schedule_item",
            "dismiss_ai_schedule_item",
            "delete_ai_schedule_item",
            "move_ai_schedule_item",
            "get_plan_settings",
            "get_free_slots",
            "undo_last_ai_plan_change",
            "set_homework_duration",
            "run_update_ai_schedule",
        ] {
            assert!(names.contains(&needed), "missing tool def: {}", needed);
        }
    }

    #[test]
    fn parse_plan_settings_accepts_both_cases() {
        let camel = serde_json::json!({
            "bedtime": "22:30",
            "wakeTime": "06:30",
            "blockedTimes": [{ "day": "monday", "start": "18:00", "end": "19:00" }],
            "afterSchoolBufferMin": 45,
            "planInSchoolGaps": true,
        });
        let s = parse_plan_settings(&camel);
        assert_eq!(s.bedtime, "22:30");
        assert_eq!(s.wake_time, "06:30");
        assert_eq!(s.blocked_times.len(), 1);
        assert_eq!(s.after_school_buffer_min, 45);
        assert!(s.plan_in_school_gaps);
        let snake = serde_json::json!({ "wake_time": "08:00" });
        let s2 = parse_plan_settings(&snake);
        assert_eq!(s2.wake_time, "08:00");
        assert_eq!(s2.bedtime, "23:00");
        let empty = parse_plan_settings(&serde_json::json!({}));
        let def = crate::ai::schedule::ScheduleSettings::default();
        assert_eq!(empty.bedtime, def.bedtime);
        assert_eq!(empty.wake_time, def.wake_time);
        assert_eq!(empty.after_school_buffer_min, def.after_school_buffer_min);
        assert_eq!(empty.plan_in_school_gaps, def.plan_in_school_gaps);
    }

    #[test]
    fn lesson_overlap_skips_cancelled() {
        let mk = |status: i32, start: &str, einde: &str| {
            serde_json::from_value::<crate::models::calendar::CalendarEvent>(serde_json::json!({
                "Id": 1,
                "Start": start,
                "Einde": einde,
                "Status": status,
                "Omschrijving": "Wiskunde",
                "Type": 0,
                "InfoType": 0,
                "Afgerond": false,
                "DuurtHeleDag": false,
                "HeeftBijlagen": false,
            }))
            .expect("fixture parses")
        };
        let lessons = vec![mk(1, "2026-09-21T08:30:00", "2026-09-21T09:20:00")];
        assert_eq!(
            lesson_overlap(&lessons, "2026-09-21T08:45:00", "2026-09-21T09:30:00"),
            Some("Wiskunde".to_string())
        );
        assert_eq!(
            lesson_overlap(&lessons, "2026-09-21T10:00:00", "2026-09-21T11:00:00"),
            None
        );
        let cancelled = vec![mk(4, "2026-09-21T08:30:00", "2026-09-21T09:20:00")];
        assert_eq!(
            lesson_overlap(&cancelled, "2026-09-21T08:45:00", "2026-09-21T09:30:00"),
            None
        );
    }

    #[test]
    fn diag_error_classes_match_taxonomy() {
        assert_eq!(diag_error_class("HTTP 401 Unauthorized"), "invalid_key");
        assert_eq!(
            diag_error_class("HTTP 404 model not found"),
            "model_not_found"
        );
        assert_eq!(diag_error_class("HTTP 429 slow down"), "rate_limited");
        assert_eq!(
            diag_error_class("maximum context length exceeded"),
            "context_too_long"
        );
        assert_eq!(
            diag_error_class(
                "AI-fout (400): Assistant message must have either content or tool_calls, but not none. (type=invalid_request_assistant_message, code=3240)"
            ),
            "invalid_assistant_message"
        );
        assert_eq!(diag_error_class("something bizarre"), "unknown");
    }

    #[test]
    fn diag_shape_and_provider_type_helpers() {
        use crate::ai::providers::AiMessage;
        let msgs = vec![
            AiMessage::simple("system", "prompt"),
            AiMessage::simple("user", "vraag"),
            AiMessage {
                role: "assistant".to_string(),
                content: "".to_string(),
                tool_call_id: None,
                name: None,
                tool_calls: Some(vec![crate::ai::providers::ToolCall {
                    id: "c1".to_string(),
                    name: "t".to_string(),
                    arguments: serde_json::json!({}),
                    status: crate::ai::providers::ToolCallStatus::Pending,
                    thought_signature: None,
                }]),
            },
            AiMessage {
                role: "tool".to_string(),
                content: "{}".to_string(),
                tool_call_id: Some("c1".to_string()),
                name: Some("t".to_string()),
                tool_calls: None,
            },
            AiMessage::simple("assistant", "antwoord"),
        ];
        assert_eq!(
            diag_message_shape(&msgs),
            vec![
                "system",
                "user",
                "assistant(c0,t1)",
                "tool",
                "assistant(c1,t0)"
            ]
        );
        assert_eq!(
            diag_provider_type(
                "AI-fout (400): x (type=invalid_request_assistant_message, code=3240)"
            ),
            Some("invalid_request_assistant_message".to_string())
        );
        assert_eq!(diag_provider_type("AI-fout (500): Weg"), None);
    }

    #[test]
    fn tool_timeout_planner_and_grades_overview_get_45s() {
        assert_eq!(tool_timeout_secs("run_update_ai_schedule"), 45);
        assert_eq!(tool_timeout_secs("get_full_grade_overview"), 45);
        assert_eq!(tool_timeout_secs("read_attachment_text"), 30);
        assert_eq!(tool_timeout_secs("get_grades"), 15);
    }

    #[test]
    fn diag_buffer_caps_at_fifty() {
        let _guard = diag_guard();
        {
            let mut buf = AI_DIAGNOSTICS.lock().unwrap();
            buf.clear();
        }
        for i in 0..60 {
            record_ai_diag(AiDiagEntry {
                ts: i,
                platform: "desktop".to_string(),
                provider: "openai".to_string(),
                model: "m".to_string(),
                op: "chat".to_string(),
                status: "ok".to_string(),
                duration_ms: 1,
                error_class: None,
                tool_names: vec![],
                message_shape: Vec::new(),
                provider_type: None,
                profile: None,
                est_tokens_system: None,
                est_tokens_tools: None,
                est_tokens_history: None,
                n_tools: None,
                packs: Vec::new(),
            });
        }
        let listed = get_ai_diagnostics();
        assert_eq!(listed.len(), DIAG_LIMIT);
        assert_eq!(listed[0].ts, 59);
        assert!(clear_ai_diagnostics().is_ok());
        assert!(get_ai_diagnostics().is_empty());
    }

    static DIAG_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn diag_guard() -> std::sync::MutexGuard<'static, ()> {
        DIAG_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn temp_dir(name: &str) -> PathBuf {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "friday-ai-loop-{}-{}-{}",
            name,
            std::process::id(),
            N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    struct TestEnv {
        notes_state: crate::commands::ai_notes::AiNotesState,
        schedule_state: crate::commands::ai_schedule::AiScheduleState,
        client: SharedClient,
        pending_actions: PendingActionStore,
    }

    fn test_env(name: &str) -> TestEnv {
        let dir = temp_dir(name);
        TestEnv {
            notes_state: crate::commands::ai_notes::AiNotesState::new(dir.clone()),
            schedule_state: crate::commands::ai_schedule::AiScheduleState::new(dir),
            client: Arc::new(tokio::sync::Mutex::new(crate::client::MagisterClient::new())),
            pending_actions: Mutex::new(HashMap::new()),
        }
    }

    #[derive(Clone)]
    struct RecordedRequest {
        messages: Vec<AiMessage>,
        tools: Vec<tools::ToolDef>,
    }

    struct FakeProvider {
        responses: Mutex<VecDeque<Result<providers::AiChatResult, String>>>,
        requests: Mutex<Vec<RecordedRequest>>,
    }

    impl FakeProvider {
        fn new(responses: Vec<Result<providers::AiChatResult, String>>) -> Self {
            Self {
                responses: Mutex::new(responses.into()),
                requests: Mutex::new(Vec::new()),
            }
        }

        fn requests(&self) -> Vec<RecordedRequest> {
            self.requests.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl providers::AiProvider for FakeProvider {
        async fn chat(
            &self,
            _config: &AiConfig,
            messages: &[AiMessage],
            tool_defs: &[tools::ToolDef],
        ) -> Result<providers::AiChatResult, String> {
            self.requests.lock().unwrap().push(RecordedRequest {
                messages: messages.to_vec(),
                tools: tool_defs.to_vec(),
            });
            let mut queue = self.responses.lock().unwrap();
            if queue.is_empty() {
                return Ok(providers::AiChatResult {
                    content: "klaar".to_string(),
                    tool_calls: vec![],
                });
            }
            queue.pop_front().unwrap()
        }

        async fn validate_key(&self, _config: &AiConfig) -> Result<bool, String> {
            Ok(true)
        }
    }

    fn text_result(content: &str) -> Result<providers::AiChatResult, String> {
        Ok(providers::AiChatResult {
            content: content.to_string(),
            tool_calls: vec![],
        })
    }

    fn tool_call_result(
        id: &str,
        name: &str,
        arguments: Value,
    ) -> Result<providers::AiChatResult, String> {
        Ok(providers::AiChatResult {
            content: String::new(),
            tool_calls: vec![providers::ToolCall {
                id: id.to_string(),
                name: name.to_string(),
                arguments,
                status: providers::ToolCallStatus::Pending,
                thought_signature: None,
            }],
        })
    }

    fn full_config() -> AiConfig {
        AiConfig {
            api_key: "k".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            model: "gpt-4.1".to_string(),
            enabled: true,
            provider: AiProviderType::OpenAI,
            use_data_access: true,
            has_api_key: true,
            ai_notes_ai_can_edit: true,
            ai_notes_use_in_chats: true,
            ai_mode: "full".to_string(),
            chat_session_id: None,
        }
    }

    fn groq_config() -> AiConfig {
        AiConfig {
            provider: AiProviderType::OpenAICompatible,
            base_url: "https://api.groq.com/openai/v1".to_string(),
            model: "openai/gpt-oss-120b".to_string(),
            ..full_config()
        }
    }

    async fn run_loop(
        env: &TestEnv,
        provider: &FakeProvider,
        config: &mut AiConfig,
        messages: Vec<AiMessage>,
        page_context: Option<&str>,
    ) -> Result<AiChatWithToolsResult, String> {
        let plan_settings = crate::ai::schedule::ScheduleSettings::default();
        let opened = std::collections::HashSet::new();
        run_tool_loop(
            provider,
            config,
            messages,
            page_context,
            1,
            &plan_settings,
            &opened,
            &env.notes_state,
            &env.schedule_state,
            &env.client,
            &env.pending_actions,
            None,
            None,
        )
        .await
    }

    #[test]
    fn message_order_is_static_history_system_block_newest_user() {
        let incoming = vec![
            AiMessage::simple("system", "Samenvatting: eerder"),
            AiMessage::simple("system", "Feiten uit recente toolresultaten"),
            AiMessage::simple("user", "oud"),
            AiMessage::simple("assistant", "antwoord"),
            AiMessage::simple("user", "nieuw"),
        ];
        let profile = crate::ai::profile::profile("full");
        let out = build_turn_messages(incoming, "STATIC", "DYNAMIC", &profile);
        let roles: Vec<&str> = out.iter().map(|m| m.role.as_str()).collect();
        assert_eq!(
            roles,
            vec![
                "system",
                "user",
                "assistant",
                "system",
                "system",
                "system",
                "user"
            ]
        );
        assert_eq!(out[0].content, "STATIC");
        assert_eq!(out[1].content, "oud");
        assert_eq!(out[2].content, "antwoord");
        assert_eq!(out[3].content, "Samenvatting: eerder");
        assert_eq!(out[4].content, "Feiten uit recente toolresultaten");
        assert_eq!(out[5].content, "DYNAMIC");
        assert_eq!(out[6].content, "nieuw");
    }

    #[test]
    fn no_tools_message_order_matches_web() {
        let incoming = vec![
            AiMessage::simple("system", "Samenvatting: eerder"),
            AiMessage::simple("system", "Feiten uit recente toolresultaten"),
            AiMessage::simple("user", "oud"),
            AiMessage::simple("assistant", "antwoord"),
            AiMessage::simple("user", "nieuw"),
        ];
        let out = build_no_tools_turn_messages(incoming, "STATIC", "DYNAMIC");
        let roles: Vec<&str> = out.iter().map(|m| m.role.as_str()).collect();
        assert_eq!(
            roles,
            vec![
                "system",
                "user",
                "assistant",
                "system",
                "system",
                "system",
                "user"
            ]
        );
        assert_eq!(out[0].content, "STATIC");
        assert_eq!(out[1].content, "oud");
        assert_eq!(out[2].content, "antwoord");
        assert_eq!(out[3].content, "Samenvatting: eerder");
        assert_eq!(out[4].content, "Feiten uit recente toolresultaten");
        assert_eq!(out[5].content, "DYNAMIC");
        assert_eq!(out[6].content, "nieuw");

        let page_insight = build_no_tools_turn_messages(
            vec![AiMessage::simple("user", "Vraag")],
            "STATIC",
            "DYNAMIC",
        );
        let roles: Vec<&str> = page_insight.iter().map(|m| m.role.as_str()).collect();
        assert_eq!(roles, vec!["system", "system", "user"]);
        assert_eq!(page_insight[0].content, "STATIC");
        assert_eq!(page_insight[1].content, "DYNAMIC");
        assert_eq!(page_insight[2].content, "Vraag");
    }

    #[tokio::test]
    async fn run_send_message_only_stages_pending_action() {
        let _guard = diag_guard();
        let env = test_env("run-send");
        let mut config = groq_config();
        let provider = FakeProvider::new(vec![
            tool_call_result(
                "c1",
                "run",
                serde_json::json!({
                    "tool": "send_message",
                    "args": {
                        "subject": "Huiswerk",
                        "body": "Vraag over het huiswerk",
                        "recipients": [{ "id": 123, "type": "docent" }]
                    }
                }),
            ),
            text_result("Het bericht staat klaar om te versturen."),
        ]);
        let out = run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple(
                "user",
                "Stuur een bericht naar mijn docent.",
            )],
            None,
        )
        .await
        .unwrap();
        assert_eq!(out.pending_actions.len(), 1);
        assert_eq!(
            out.pending_actions[0]["status"],
            "pending_user_confirmation"
        );
        assert_eq!(out.pending_actions[0]["action_type"], "send_message");
        assert_eq!(env.pending_actions.lock().unwrap().len(), 1);

        let requests = provider.requests();
        assert_eq!(requests.len(), 2);
        let names: Vec<&str> = requests[0].tools.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "agenda",
                "zoek",
                "cijfers",
                "plan_toevoegen",
                "plan_wijzig",
                "run"
            ]
        );
        let second = &requests[1].messages;
        let assistant = second
            .iter()
            .find(|m| m.role == "assistant" && m.tool_calls.is_some())
            .expect("assistant tool call");
        let call = &assistant.tool_calls.as_ref().unwrap()[0];
        assert_eq!(call.name, "run");
        assert_eq!(call.id, "c1");
        let tool_messages: Vec<&AiMessage> = second.iter().filter(|m| m.role == "tool").collect();
        assert_eq!(tool_messages.len(), 1);
        assert_eq!(tool_messages[0].tool_call_id.as_deref(), Some("c1"));
        assert_eq!(tool_messages[0].name.as_deref(), Some("run"));
        assert!(
            !tool_messages[0].content.trim_start().starts_with('{'),
            "model content should be formatted: {}",
            tool_messages[0].content
        );
        assert!(tool_messages[0]
            .content
            .contains("pending_user_confirmation"));
        assert_eq!(out.trace.len(), 1);
        assert_eq!(out.trace[0].calls[0].name, "send_message");
        assert!(!out.trace[0].calls[0].text.trim_start().starts_with('{'));
        let trace_data = out.trace[0].calls[0].data.as_ref().unwrap();
        assert_eq!(trace_data["action_type"], "send_message");
    }

    #[tokio::test]
    async fn disabled_tool_is_refused_through_run() {
        let _guard = diag_guard();
        let env = test_env("run-disabled");
        let mut config = groq_config();
        config.ai_notes_use_in_chats = false;
        let provider = FakeProvider::new(vec![
            tool_call_result(
                "c1",
                "run",
                serde_json::json!({ "tool": "read_notes", "args": {} }),
            ),
            text_result("Notities zijn uitgeschakeld."),
        ]);
        let out = run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple("user", "Lees mijn notities.")],
            None,
        )
        .await
        .unwrap();
        assert!(out.pending_actions.is_empty());
        let requests = provider.requests();
        assert_eq!(requests.len(), 2);
        let run_def = requests[0].tools.iter().find(|t| t.name == "run").unwrap();
        assert!(!run_def.description.contains("read_notes("));
        let tool_message = requests[1]
            .messages
            .iter()
            .find(|m| m.role == "tool")
            .unwrap();
        let parsed: Value = serde_json::from_str(&tool_message.content).expect("errors stay JSON");
        assert!(parsed["error"]
            .as_str()
            .unwrap()
            .contains("niet ingeschakeld"));
        assert_eq!(out.trace[0].calls[0].ok, false);
    }

    #[tokio::test]
    async fn consecutive_turns_have_identical_static_prompt_and_tools() {
        let _guard = diag_guard();
        let env = test_env("identical");
        for mut config in [full_config(), groq_config()] {
            let first = FakeProvider::new(vec![text_result("een")]);
            run_loop(
                &env,
                &first,
                &mut config,
                vec![AiMessage::simple("user", "Hallo")],
                None,
            )
            .await
            .unwrap();
            let second = FakeProvider::new(vec![text_result("twee")]);
            run_loop(
                &env,
                &second,
                &mut config,
                vec![AiMessage::simple("user", "Nog eens")],
                None,
            )
            .await
            .unwrap();
            let r1 = first.requests();
            let r2 = second.requests();
            assert_eq!(r1[0].messages[0].content, r2[0].messages[0].content);
            assert_eq!(
                serde_json::to_string(&r1[0].tools).unwrap(),
                serde_json::to_string(&r2[0].tools).unwrap()
            );
            assert!(!r1[0].messages[0].content.contains("NU:"));
            let messages = &r1[0].messages;
            assert_eq!(messages.last().unwrap().role, "user");
            assert_eq!(messages[messages.len() - 2].role, "system");
            assert!(messages[messages.len() - 2].content.contains("NU:"));
        }
    }

    #[tokio::test]
    async fn every_question_gets_the_full_tool_set_of_its_layout() {
        let _guard = diag_guard();
        let env = test_env("toolsets");
        let allowed_count = settings_allowed_tools(&full_config()).len() + 1;
        for question in ["Wanneer is mijn volgende toets?", "ja, doe maar"] {
            let mut config = full_config();
            let provider = FakeProvider::new(vec![text_result("ok")]);
            run_loop(
                &env,
                &provider,
                &mut config,
                vec![AiMessage::simple("user", question)],
                None,
            )
            .await
            .unwrap();
            let requests = provider.requests();
            assert_eq!(requests[0].tools.len(), allowed_count);
            let names: Vec<&str> = requests[0].tools.iter().map(|t| t.name.as_str()).collect();
            for needed in [
                "get_calendar_events",
                "get_grades",
                "find_upcoming_tests",
                "send_message",
            ] {
                assert!(
                    names.contains(&needed),
                    "{} missing for {}",
                    needed,
                    question
                );
            }

            let mut compact_config = groq_config();
            let provider = FakeProvider::new(vec![text_result("ok")]);
            run_loop(
                &env,
                &provider,
                &mut compact_config,
                vec![AiMessage::simple("user", question)],
                None,
            )
            .await
            .unwrap();
            let requests = provider.requests();
            let names: Vec<&str> = requests[0].tools.iter().map(|t| t.name.as_str()).collect();
            assert_eq!(
                names,
                vec![
                    "agenda",
                    "zoek",
                    "cijfers",
                    "plan_toevoegen",
                    "plan_wijzig",
                    "run"
                ]
            );
        }
    }

    #[tokio::test]
    async fn settings_test_with_tools_uses_same_layout_as_chat() {
        let _guard = diag_guard();
        let env = test_env("settings-test");
        let settings_prompt =
            "Roep de tool get_today_summary aan en antwoord daarna met precies: OK.";
        let settings_context = Some("Test vanuit Instellingen: controleer of tool calling werkt.");
        for mut config in [groq_config(), full_config()] {
            let chat_provider = FakeProvider::new(vec![text_result("ok")]);
            run_loop(
                &env,
                &chat_provider,
                &mut config,
                vec![AiMessage::simple("user", "Hoe gaat het?")],
                None,
            )
            .await
            .unwrap();
            let settings_provider = FakeProvider::new(vec![text_result("OK")]);
            run_loop(
                &env,
                &settings_provider,
                &mut config,
                vec![AiMessage::simple("user", settings_prompt)],
                settings_context,
            )
            .await
            .unwrap();
            let chat = &chat_provider.requests()[0];
            let settings = &settings_provider.requests()[0];
            assert_eq!(chat.messages[0].content, settings.messages[0].content);
            assert_eq!(
                serde_json::to_string(&chat.tools).unwrap(),
                serde_json::to_string(&settings.tools).unwrap()
            );
            let names: Vec<&str> = settings.tools.iter().map(|t| t.name.as_str()).collect();
            if config.base_url.contains("groq") {
                assert_eq!(
                    names,
                    vec![
                        "agenda",
                        "zoek",
                        "cijfers",
                        "plan_toevoegen",
                        "plan_wijzig",
                        "run"
                    ]
                );
            } else {
                assert_eq!(names.len(), 55);
                assert!(names.contains(&"plan_toevoegen"));
            }
            let dynamic = settings
                .messages
                .iter()
                .rev()
                .find(|m| m.role == "system" && m.content.contains("Test vanuit Instellingen"))
                .unwrap();
            assert!(dynamic.content.contains("NU:"));
        }
    }

    #[tokio::test]
    async fn tool_use_failed_retries_once_with_hint() {
        let _guard = diag_guard();
        let env = test_env("tool-use-failed");
        let mut config = groq_config();
        let provider = FakeProvider::new(vec![
            Err(
                "AI-fout (400): Tool call validation failed: attempted to call tool 'foo' which was not in request.tools (type=invalid_request_error, code=tool_use_failed)"
                    .to_string(),
            ),
            text_result("Antwoord"),
        ]);
        let out = run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple("user", "Vraag")],
            None,
        )
        .await
        .unwrap();
        assert_eq!(out.content, "Antwoord");
        let requests = provider.requests();
        assert_eq!(requests.len(), 2);
        let hint = requests[1]
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "system")
            .unwrap();
        assert!(
            hint.content.to_lowercase().contains("gebruik run"),
            "{}",
            hint.content
        );

        let mut config = groq_config();
        let bad_args = FakeProvider::new(vec![
            Err(
                "AI-fout (400): invalid arguments: start must be a date (code=tool_use_failed)"
                    .to_string(),
            ),
            text_result("ok"),
        ]);
        run_loop(
            &env,
            &bad_args,
            &mut config,
            vec![AiMessage::simple("user", "Vraag")],
            None,
        )
        .await
        .unwrap();
        let bad_requests = bad_args.requests();
        let hint = bad_requests[1]
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "system")
            .unwrap();
        assert!(
            hint.content.contains("start must be a date"),
            "{}",
            hint.content
        );

        let mut config = groq_config();
        let always_fails = FakeProvider::new(vec![
            Err("AI-fout (400): invalid arguments (code=tool_use_failed)".to_string()),
            Err("AI-fout (400): invalid arguments (code=tool_use_failed)".to_string()),
        ]);
        let out = run_loop(
            &env,
            &always_fails,
            &mut config,
            vec![AiMessage::simple("user", "Vraag")],
            None,
        )
        .await;
        assert!(out.is_err());
        assert_eq!(always_fails.requests().len(), 2);
    }

    #[test]
    fn tool_use_failed_messages_name_the_problem() {
        let unknown = tool_use_failed_retry_message(
            "Tool 'x' was not in request.tools (tool_use_failed)",
            false,
            "compact",
        );
        assert!(unknown.to_lowercase().contains("gebruik run"));
        let args = tool_use_failed_retry_message(
            "invalid arguments for get_grades (tool_use_failed)",
            false,
            "full",
        );
        assert!(args.contains("invalid arguments for get_grades"));
        assert!(!args.to_lowercase().contains("run"), "{}", args);
        let compact_args = tool_use_failed_retry_message(
            "invalid arguments for get_grades (tool_use_failed)",
            false,
            "compact",
        );
        assert!(compact_args.to_lowercase().contains("gebruik run"));
        let closing = tool_use_failed_retry_message("whatever tool_use_failed", true, "compact");
        assert!(closing.to_lowercase().contains("antwoord alleen in tekst"));
    }

    #[test]
    fn cijfers_helpers_pick_current_year_and_filter_subject() {
        let schoolyears = serde_json::json!({ "items": [
            { "id": 1, "is_current": false },
            { "id": 2, "is_current": true }
        ]});
        assert_eq!(pick_current_schoolyear_id(&schoolyears), Some(2));
        assert_eq!(
            pick_current_schoolyear_id(&serde_json::json!({ "items": [{ "id": "7" }] })),
            Some(7)
        );
        let overview = serde_json::json!({
            "vakken": [
                { "vak": "Wiskunde", "gemiddelde": 7.5 },
                { "vak": "Nederlands", "gemiddelde": 6.5 }
            ],
            "count": 2
        });
        let filtered = filter_grade_overview(&overview, "wis");
        assert_eq!(filtered["count"], 1);
        assert_eq!(filtered["vakken"][0]["vak"], "Wiskunde");
        let none = filter_grade_overview(&overview, "biologie");
        assert_eq!(none["count"], 0);
        assert!(none["vakken"].as_array().unwrap().is_empty());
    }

    #[test]
    fn cijfers_expansion_passes_vak_and_placeholders() {
        let allowed: Vec<String> = tools::get_all_tool_defs()
            .iter()
            .map(|t| t.name.clone())
            .collect();
        match compact::expand_call(
            "cijfers",
            &serde_json::json!({ "vak": "wiskunde" }),
            &allowed,
        ) {
            ExpandResult::Calls(calls) => {
                assert_eq!(calls[0].name, "get_full_grade_overview");
                assert_eq!(calls[0].args["schoolyear_id"], SCHOOLYEAR_PLACEHOLDER);
                assert_eq!(calls[0].args["einde"], TODAY_PLACEHOLDER);
                assert_eq!(calls[0].args["vak"], "wiskunde");
            }
            other => panic!("unexpected {:?}", other),
        }
    }

    #[test]
    fn agenda_merge_returns_others_with_note() {
        let outcomes = vec![
            ExpandedOutcome {
                name: "get_calendar_events".to_string(),
                ok: true,
                data: serde_json::json!({ "items": [{ "id": 1 }], "count": 1 }),
                duplicate: false,
            },
            ExpandedOutcome {
                name: "get_ai_schedule".to_string(),
                ok: false,
                data: serde_json::json!({ "error": "timeout" }),
                duplicate: false,
            },
        ];
        let allowed = vec![
            "get_calendar_events".to_string(),
            "get_ai_schedule".to_string(),
        ];
        let merged = aggregate_outcomes("agenda", &outcomes, &allowed);
        assert!(merged.get("rooster").is_some());
        let note = merged["opmerking"].as_str().unwrap();
        assert!(note.contains("plan niet opgehaald: timeout"));
        assert!(note.contains("huiswerk is uitgeschakeld"));
    }

    #[tokio::test]
    async fn cijfers_trace_args_are_resolved_for_the_trace() {
        let _guard = diag_guard();
        use crate::client::TokenSet;
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/leerlingen/1/aanmeldingen"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [
                    { "Id": 1, "Naam": "2025-2026", "Van": "2025-08-01", "Tot": "2026-07-31", "IsActief": false },
                    { "Id": 2, "Naam": "2026-2027", "Van": "2026-08-01", "Tot": "2027-07-31", "IsActief": true }
                ]
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/personen/1/aanmeldingen/2/cijfers/cijferoverzichtvooraanmelding",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "CijferVakken": [
                    { "Vak": { "Omschrijving": "Wiskunde", "Afkorting": "WI" }, "Gemiddelde": 7.5, "Cijfers": [] },
                    { "Vak": { "Omschrijving": "Frans", "Afkorting": "FA" }, "Gemiddelde": 6.5, "Cijfers": [] }
                ]
            })))
            .mount(&server)
            .await;

        let mut env = test_env("cijfers-trace");
        let mut client = crate::client::MagisterClient::new();
        client.token_set = Some(TokenSet {
            access_token: "mock_access_token".to_string(),
            id_token: "mock_id_token".to_string(),
            refresh_token: "mock_refresh_token".to_string(),
            expires_at: chrono::Utc::now() + chrono::Duration::seconds(3600),
            api_endpoint: server.uri(),
            person_id: Some(1),
            account_uuid: None,
        });
        env.client = Arc::new(tokio::sync::Mutex::new(client));

        let mut config = groq_config();
        let provider = FakeProvider::new(vec![
            tool_call_result("c1", "cijfers", serde_json::json!({ "vak": "wis" })),
            text_result("Je hebt een 7,5 voor wiskunde."),
        ]);
        let out = run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple(
                "user",
                "Wat is mijn cijfer voor wiskunde?",
            )],
            None,
        )
        .await
        .unwrap();
        let calls: Vec<&ToolCallTrace> = out
            .trace
            .iter()
            .flat_map(|turn| turn.calls.iter())
            .collect();
        let call = calls
            .iter()
            .find(|c| {
                c.name == "get_full_grade_overview"
                    && c.args.get("vak").and_then(|v| v.as_str()) == Some("wis")
            })
            .expect("model grade call in trace");
        assert_eq!(call.name, "get_full_grade_overview");
        assert_eq!(call.args["schoolyear_id"], 2);
        assert_eq!(call.args["einde"], crate::ai::time::today_amsterdam());
        for traced in &calls {
            let args_json = serde_json::to_string(&traced.args).unwrap();
            assert!(
                !args_json.contains("{{"),
                "unresolved placeholders: {args_json}"
            );
        }
        assert!(
            calls
                .iter()
                .any(|c| c.name == "get_full_grade_overview" && c.args.get("vak").is_none()),
            "prefetch call recorded in trace"
        );
        let data = call.data.as_ref().expect("structured trace data");
        assert_eq!(data["count"], 1);
        assert_eq!(data["vakken"][0]["vak"], "Wiskunde");
    }

    #[tokio::test]
    async fn compact_prefetch_answers_next_test_in_one_model_call() {
        let _guard = diag_guard();
        use crate::client::TokenSet;
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let test_day = crate::ai::time::add_days(&crate::ai::time::today_amsterdam(), 2);
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/personen/1/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [{
                    "Id": 501,
                    "Start": format!("{}T09:00:00", test_day),
                    "Einde": format!("{}T10:00:00", test_day),
                    "Omschrijving": "Wiskunde proefwerk",
                    "Type": 0,
                    "InfoType": 2,
                    "Opmerking": "Proefwerk hoofdstuk 4",
                    "Aantekening": "",
                    "Inhoud": "",
                    "Status": 1,
                    "Afgerond": false,
                    "DuurtHeleDag": false,
                    "HeeftBijlagen": false,
                    "Vakken": [{ "Naam": "Wiskunde" }]
                }]
            })))
            .mount(&server)
            .await;

        let mut env = test_env("prefetch-test");
        let mut client = crate::client::MagisterClient::new();
        client.token_set = Some(TokenSet {
            access_token: "mock_access_token".to_string(),
            id_token: "mock_id_token".to_string(),
            refresh_token: "mock_refresh_token".to_string(),
            expires_at: chrono::Utc::now() + chrono::Duration::seconds(3600),
            api_endpoint: server.uri(),
            person_id: Some(1),
            account_uuid: None,
        });
        env.client = Arc::new(tokio::sync::Mutex::new(client));

        let mut config = groq_config();
        let provider = FakeProvider::new(vec![text_result(
            "Je volgende toets is het wiskunde proefwerk.",
        )]);
        let out = run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple("user", "Wanneer is mijn volgende toets?")],
            None,
        )
        .await
        .unwrap();
        assert_eq!(out.content, "Je volgende toets is het wiskunde proefwerk.");
        let requests = provider.requests();
        assert_eq!(requests.len(), 1, "answered in one model call");
        let names: Vec<&str> = requests[0].tools.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "agenda",
                "zoek",
                "cijfers",
                "plan_toevoegen",
                "plan_wijzig",
                "run"
            ]
        );
        let dynamic = requests[0]
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "system")
            .expect("dynamic system block");
        assert!(dynamic.content.contains("Vooraf opgehaald"));
        assert!(dynamic.content.contains("Wiskunde proefwerk"));
        assert_eq!(out.trace[0].calls[0].name, "find_upcoming_tests");
        assert!(out.trace[0].calls[0].ok);
        assert_eq!(out.trace[0].calls[0].args["weeks"], 4);
    }

    fn batch_items_json(count: usize) -> Value {
        let day = crate::ai::time::add_days(&crate::ai::time::today_amsterdam(), 1);
        Value::Array(
            (0..count)
                .map(|i| {
                    let hour = 8 + i;
                    serde_json::json!({
                        "title": format!("Blok {}", i + 1),
                        "start": format!("{}T{:02}:00:00", day, hour),
                        "end": format!("{}T{:02}:30:00", day, hour),
                    })
                })
                .collect(),
        )
    }

    #[tokio::test]
    async fn plan_toevoegen_batch_stages_once_confirms_once_and_undoes_whole_batch() {
        let _guard = diag_guard();
        let env = test_env("plan-batch");
        let mut config = groq_config();
        let provider = FakeProvider::new(vec![
            tool_call_result(
                "p1",
                "plan_toevoegen",
                serde_json::json!({ "items": batch_items_json(4) }),
            ),
            text_result("De blokken staan klaar voor bevestiging."),
        ]);
        let out = run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple("user", "Plan 4 studieblokken.")],
            None,
        )
        .await
        .unwrap();
        assert_eq!(out.pending_actions.len(), 1);
        assert_eq!(out.pending_actions[0]["action_type"], "plan_add_batch");
        assert_eq!(out.pending_actions[0]["count"], 4);
        assert_eq!(out.pending_actions[0]["items"].as_array().unwrap().len(), 4);
        assert!(
            env.schedule_state.items.read().await.is_empty(),
            "staging writes nothing"
        );
        assert_eq!(env.pending_actions.lock().unwrap().len(), 1);

        let requests = provider.requests();
        let second = &requests[1].messages;
        let assistant = second
            .iter()
            .find(|m| m.role == "assistant" && m.tool_calls.is_some())
            .expect("assistant tool call");
        let call = &assistant.tool_calls.as_ref().unwrap()[0];
        assert_eq!(call.name, "plan_toevoegen");
        assert_eq!(call.id, "p1");
        let tool_messages: Vec<&AiMessage> = second.iter().filter(|m| m.role == "tool").collect();
        assert_eq!(tool_messages.len(), 1);
        assert_eq!(tool_messages[0].tool_call_id.as_deref(), Some("p1"));
        assert_eq!(tool_messages[0].name.as_deref(), Some("plan_toevoegen"));
        assert!(tool_messages[0].content.contains("NIETS toegevoegd"));
        assert!(tool_messages[0].content.contains("bevestiging"));

        let action_id = out.pending_actions[0]["action_id"]
            .as_str()
            .unwrap()
            .to_string();
        let confirmed = confirm_pending_action_impl(
            &env.pending_actions,
            &env.client,
            &env.schedule_state,
            &action_id,
        )
        .await
        .expect("confirm batch");
        assert_eq!(confirmed["status"], "toegevoegd");
        assert_eq!(confirmed["count"], 4);
        assert_eq!(env.schedule_state.items.read().await.len(), 4);

        let second_confirm = confirm_pending_action_impl(
            &env.pending_actions,
            &env.client,
            &env.schedule_state,
            &action_id,
        )
        .await;
        assert!(second_confirm.is_err());
        assert!(second_confirm
            .unwrap_err()
            .contains("niet meer beschikbaar"));
        assert_eq!(env.schedule_state.items.read().await.len(), 4);

        let plan_settings = crate::ai::schedule::ScheduleSettings::default();
        let undo = handle_schedule_tool(
            "undo_last_ai_plan_change",
            &serde_json::json!({}),
            &env.schedule_state,
            &env.client,
            1,
            &plan_settings,
            None,
        )
        .await;
        assert!(undo.success, "undo failed: {:?}", undo.error);
        assert_eq!(undo.data["undone"]["op"], "plan_add_batch");
        assert_eq!(undo.data["undone"]["count"], 4);
        assert!(env.schedule_state.items.read().await.is_empty());
    }

    #[tokio::test]
    async fn plan_toevoegen_batch_cancel_writes_nothing_and_small_batches_write_directly() {
        let _guard = diag_guard();
        let env = test_env("plan-batch-cancel");
        let mut config = groq_config();
        let provider = FakeProvider::new(vec![
            tool_call_result(
                "p1",
                "plan_toevoegen",
                serde_json::json!({ "items": batch_items_json(4) }),
            ),
            text_result("Wacht op bevestiging."),
        ]);
        let out = run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple("user", "Plan 4 blokken.")],
            None,
        )
        .await
        .unwrap();
        let action_id = out.pending_actions[0]["action_id"]
            .as_str()
            .unwrap()
            .to_string();
        // Cancel = drop the card/pending action; nothing was written.
        env.pending_actions.lock().unwrap().clear();
        let confirmed = confirm_pending_action_impl(
            &env.pending_actions,
            &env.client,
            &env.schedule_state,
            &action_id,
        )
        .await;
        assert!(confirmed.is_err());
        assert!(env.schedule_state.items.read().await.is_empty());

        let provider3 = FakeProvider::new(vec![
            tool_call_result(
                "p2",
                "plan_toevoegen",
                serde_json::json!({ "items": batch_items_json(3) }),
            ),
            text_result("Toegevoegd."),
        ]);
        let out3 = run_loop(
            &env,
            &provider3,
            &mut config,
            vec![AiMessage::simple("user", "Plan 3 blokken.")],
            None,
        )
        .await
        .unwrap();
        assert!(out3.pending_actions.is_empty());
        assert_eq!(env.schedule_state.items.read().await.len(), 3);
    }

    #[tokio::test]
    async fn plan_toevoegen_batch_rejects_invalid_and_too_many_items() {
        let _guard = diag_guard();
        let env = test_env("plan-batch-invalid");
        let mut config = groq_config();
        let day = crate::ai::time::add_days(&crate::ai::time::today_amsterdam(), 2);
        let bad = serde_json::json!([
            { "title": "Blok 1", "start": format!("{}T08:00:00", day), "end": format!("{}T08:30:00", day) },
            { "title": "Blok 2", "start": format!("{}T09:00:00", day), "end": format!("{}T08:30:00", day) },
            { "title": "Blok 3", "start": format!("{}T10:00:00", day), "end": format!("{}T10:30:00", day) },
            { "title": "Blok 4", "start": format!("{}T11:00:00", day), "end": format!("{}T11:30:00", day) }
        ]);
        let provider = FakeProvider::new(vec![
            tool_call_result("p1", "plan_toevoegen", serde_json::json!({ "items": bad })),
            text_result("Ongeldig."),
        ]);
        let out = run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple("user", "Plan 4 blokken.")],
            None,
        )
        .await
        .unwrap();
        assert!(out.pending_actions.is_empty());
        assert!(env.schedule_state.items.read().await.is_empty());
        let requests = provider.requests();
        let tool_msg = requests[1]
            .messages
            .iter()
            .find(|m| m.role == "tool")
            .unwrap();
        assert!(tool_msg.content.contains("ongeldige items"));
        assert!(tool_msg
            .content
            .contains("item 2: Eind moet na start liggen"));

        let provider2 = FakeProvider::new(vec![
            tool_call_result(
                "p2",
                "plan_toevoegen",
                serde_json::json!({ "items": batch_items_json(26) }),
            ),
            text_result("Teveel."),
        ]);
        let out2 = run_loop(
            &env,
            &provider2,
            &mut config,
            vec![AiMessage::simple("user", "Plan 26 blokken.")],
            None,
        )
        .await
        .unwrap();
        assert!(out2.pending_actions.is_empty());
        assert!(env.schedule_state.items.read().await.is_empty());
        let requests2 = provider2.requests();
        let tool_msg2 = requests2[1]
            .messages
            .iter()
            .find(|m| m.role == "tool")
            .unwrap();
        assert!(tool_msg2.content.contains("maximaal 25 items"));
    }

    #[tokio::test]
    async fn full_layout_offers_plan_toevoegen_definition() {
        let _guard = diag_guard();
        let env = test_env("full-plan-toevoegen");
        let mut config = full_config();
        let provider = FakeProvider::new(vec![text_result("ok")]);
        run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple("user", "Hallo")],
            None,
        )
        .await
        .unwrap();
        let full_requests = provider.requests();
        let names: Vec<&str> = full_requests[0]
            .tools
            .iter()
            .map(|t| t.name.as_str())
            .collect();
        assert!(names.contains(&"plan_toevoegen"));
        assert!(names.contains(&"create_ai_schedule_item"));
    }

    #[tokio::test]
    async fn plan_toevoegen_batch_lesson_overlap_is_rejected_before_staging() {
        let _guard = diag_guard();
        use crate::client::TokenSet;
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let day = crate::ai::time::add_days(&crate::ai::time::today_amsterdam(), 1);
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/personen/1/afspraken"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Items": [{
                    "Id": 55,
                    "Start": format!("{}T08:00:00", day),
                    "Einde": format!("{}T08:30:00", day),
                    "Type": 13,
                    "Status": 2,
                    "Vakken": [{"Naam": "Wiskunde"}],
                    "Docenten": [],
                    "Lokalen": [],
                    "Inhoud": null,
                    "Afgerond": false,
                    "DuurtHeleDag": false,
                    "InfoType": 0,
                    "HeeftBijlagen": false
                }]
            })))
            .mount(&server)
            .await;
        let mut env = test_env("plan-batch-lesson");
        let mut client = crate::client::MagisterClient::new();
        client.token_set = Some(TokenSet {
            access_token: "mock_access_token".to_string(),
            id_token: "mock_id_token".to_string(),
            refresh_token: "mock_refresh_token".to_string(),
            expires_at: chrono::Utc::now() + chrono::Duration::seconds(3600),
            api_endpoint: server.uri(),
            person_id: Some(1),
            account_uuid: None,
        });
        env.client = Arc::new(tokio::sync::Mutex::new(client));
        let mut config = groq_config();
        let provider = FakeProvider::new(vec![
            tool_call_result(
                "p1",
                "plan_toevoegen",
                serde_json::json!({ "items": batch_items_json(4) }),
            ),
            text_result("Overlap."),
        ]);
        let out = run_loop(
            &env,
            &provider,
            &mut config,
            vec![AiMessage::simple("user", "Plan 4 blokken.")],
            None,
        )
        .await
        .unwrap();
        assert!(out.pending_actions.is_empty());
        assert!(env.schedule_state.items.read().await.is_empty());
        let requests = provider.requests();
        let tool_msg = requests[1]
            .messages
            .iter()
            .find(|m| m.role == "tool")
            .unwrap();
        assert!(tool_msg.content.contains("Overlap met les 'les 55'"));
    }

    #[tokio::test]
    async fn plan_toevoegen_batch_25_items_undoes_once_with_prior_history() {
        let _guard = diag_guard();
        let env = test_env("plan-batch-25-undo");
        let plan_settings = crate::ai::schedule::ScheduleSettings::default();
        let today = crate::ai::time::today_amsterdam();
        for i in 0..20usize {
            let day = crate::ai::time::add_days(&today, 10 + i as i64);
            let res = handle_schedule_tool(
                "create_ai_schedule_item",
                &serde_json::json!({
                    "title": format!("Normaal {}", i),
                    "item_type": "study_block",
                    "start": format!("{}T10:00:00", day),
                    "end": format!("{}T10:30:00", day),
                }),
                &env.schedule_state,
                &env.client,
                1,
                &plan_settings,
                None,
            )
            .await;
            assert!(res.success, "create failed: {:?}", res.error);
        }
        assert_eq!(env.schedule_state.undo.lock().unwrap().len(), 20);
        let items: Vec<Value> = (0..25usize)
            .map(|i| {
                let day = crate::ai::time::add_days(&today, 1 + (i / 8) as i64);
                let hour = 8 + (i % 8);
                serde_json::json!({
                    "title": format!("Batch {}", i),
                    "start": format!("{}T{:02}:00:00", day, hour),
                    "end": format!("{}T{:02}:30:00", day, hour),
                })
            })
            .collect();
        let args = serde_json::json!({ "items": items });
        let staged = stage_plan_add_batch(
            &args,
            &env.schedule_state,
            &env.client,
            1,
            &env.pending_actions,
        )
        .await;
        assert!(staged.success, "stage failed: {:?}", staged.error);
        let action_id = staged.data["action_id"].as_str().unwrap().to_string();
        let confirmed = confirm_pending_action_impl(
            &env.pending_actions,
            &env.client,
            &env.schedule_state,
            &action_id,
        )
        .await
        .expect("confirm batch");
        assert_eq!(confirmed["count"], 25);
        assert_eq!(env.schedule_state.items.read().await.len(), 45);
        assert_eq!(env.schedule_state.undo.lock().unwrap().len(), 20);

        let undo1 = handle_schedule_tool(
            "undo_last_ai_plan_change",
            &serde_json::json!({}),
            &env.schedule_state,
            &env.client,
            1,
            &plan_settings,
            None,
        )
        .await;
        assert!(undo1.success, "undo1 failed: {:?}", undo1.error);
        assert_eq!(undo1.data["undone"]["op"], "plan_add_batch");
        assert_eq!(undo1.data["undone"]["count"], 25);
        let remaining = env.schedule_state.items.read().await.clone();
        assert_eq!(remaining.len(), 20);
        assert!(remaining.iter().all(|it| it.title.starts_with("Normaal ")));

        let undo2 = handle_schedule_tool(
            "undo_last_ai_plan_change",
            &serde_json::json!({}),
            &env.schedule_state,
            &env.client,
            1,
            &plan_settings,
            None,
        )
        .await;
        assert!(undo2.success, "undo2 failed: {:?}", undo2.error);
        assert_eq!(undo2.data["undone"]["op"], "create_ai_schedule_item");
        assert_eq!(env.schedule_state.items.read().await.len(), 19);
    }

    #[tokio::test]
    async fn plan_toevoegen_batch_confirm_failure_writes_nothing() {
        let _guard = diag_guard();
        let env = test_env("plan-batch-rollback");
        let plan_settings = crate::ai::schedule::ScheduleSettings::default();
        let day = crate::ai::time::add_days(&crate::ai::time::today_amsterdam(), 3);
        let existing = handle_schedule_tool(
            "create_ai_schedule_item",
            &serde_json::json!({
                "title": "Bestaand",
                "item_type": "study_block",
                "start": format!("{}T09:15:00", day),
                "end": format!("{}T09:45:00", day),
            }),
            &env.schedule_state,
            &env.client,
            1,
            &plan_settings,
            None,
        )
        .await;
        assert!(
            existing.success,
            "existing create failed: {:?}",
            existing.error
        );
        assert_eq!(env.schedule_state.undo.lock().unwrap().len(), 1);
        let items: Vec<Value> = (0..4usize)
            .map(|i| {
                let hour = 8 + i;
                serde_json::json!({
                    "title": format!("Batch {}", i),
                    "start": format!("{}T{:02}:00:00", day, hour),
                    "end": format!("{}T{:02}:30:00", day, hour),
                })
            })
            .collect();
        let action = PendingAction {
            action_type: "plan_add_batch".to_string(),
            args: serde_json::json!({ "items": items }),
            created_at: 0,
        };
        let err =
            confirm_plan_add_batch(&env.schedule_state, &env.client, &action, "act-rollback", 1)
                .await
                .expect_err("conflict must fail");
        assert!(err.contains("Overlap"), "got: {err}");
        let stored = env.schedule_state.items.read().await.clone();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].title, "Bestaand");
        assert_eq!(env.schedule_state.undo.lock().unwrap().len(), 1);
    }
}
