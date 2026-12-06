pub mod anthropic;
pub mod gemini;
pub mod openai;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::OnceLock;
use std::time::Duration;

use super::tools::{ToolDef, ToolResult};

/// Shared HTTP client for every AI provider call.
///
/// Before this, every provider method built a fresh `reqwest::Client`, so
/// every tool round paid DNS + TCP + TLS again (one AI answer can take up to
/// 8 tool rounds). `reqwest::Client` is an `Arc` around a connection pool;
/// cloning it is cheap. No total timeout: streaming answers may legitimately
/// run long. Connect and idle-read timeouts still fail a dead connection.
pub fn ai_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::tls::client_builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(120))
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(60))
            .build()
            .expect("AI HTTP client build")
    })
}

/// Truncate a string to at most `max_chars` characters, appending an ellipsis.
pub(crate) fn truncate(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let cut: String = s.chars().take(max_chars).collect();
        format!("{}… (afgekapt)", cut)
    }
}

/// Approximate tokens for a string: ~3.5 characters per token. Mirrors
/// `estimateTokens` in `src/lib/ai-budget.ts`; the wire-boundary trimmer in
/// `openai.rs` and the diagnostics in `commands/ai.rs` share this.
pub(crate) fn estimate_tokens_chars(s: &str) -> u64 {
    ((s.chars().count() as f64) / 3.5).ceil() as u64
}

/// Provider error bodies are normally `{"error": {...}}`. Google occasionally
/// wraps the same object in a root array (`[{"error": {...}}]`); unwrap both so
/// a quota error is not shown as "Onverwacht foutformaat".
fn error_object(parsed: &Value) -> Option<&Value> {
    match parsed {
        Value::Array(items) => items.iter().find_map(|item| item.get("error")),
        Value::Object(_) => parsed.get("error"),
        _ => None,
    }
}

/// Machine-readable provider error type + code. Google uses `status`
/// (`RESOURCE_EXHAUSTED`) instead of `type`; Mistral/OpenAI use `type`.
/// Returned to `extract_error_message` and kept as the `(type=…, code=…)`
/// suffix the TS/Rust error taxonomy reads.
pub(crate) fn extract_error_type(raw_body: &str) -> Option<(String, String)> {
    let parsed = serde_json::from_str::<Value>(raw_body).ok()?;
    let err = error_object(&parsed)?;
    let t = err
        .get("type")
        .and_then(|v| v.as_str())
        .or_else(|| err.get("status").and_then(|v| v.as_str()))
        .unwrap_or("");
    if t.is_empty() {
        return None;
    }
    let code = err
        .get("code")
        .map(|v| {
            if let Some(s) = v.as_str() {
                s.to_string()
            } else {
                v.to_string()
            }
        })
        .unwrap_or_default();
    Some((t.to_string(), code))
}

/// Extract a provider error message from an error response body. Tries the
/// common `{"error": {"message": "..."}}` shape first (also when the body is a
/// root array); falls back to the raw body (truncated) so an unexpected error
/// shape still surfaces something actionable instead of a generic "Onbekende
/// fout". Appends the machine readable `type`/`status` + `code` (e.g.
/// Mistral's `invalid_request_assistant_message`/3240 or Google's
/// `RESOURCE_EXHAUSTED`/429) when present, so the client can classify it.
pub(crate) fn extract_error_message(raw_body: &str, max_chars: usize) -> String {
    let parsed = serde_json::from_str::<Value>(raw_body).ok();
    let base = parsed
        .as_ref()
        .and_then(error_object)
        .and_then(|e| e.get("message"))
        .and_then(|m| m.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("Onverwacht foutformaat: {}", truncate(raw_body, max_chars)));
    let suffix = extract_error_type(raw_body)
        .map(|(t, c)| {
            if c.is_empty() {
                format!(" (type={t})")
            } else {
                format!(" (type={t}, code={c})")
            }
        })
        .unwrap_or_default();
    format!("{base}{suffix}")
}

/// Supported AI provider types.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum AiProviderType {
    #[serde(rename = "openai")]
    OpenAI,
    #[serde(rename = "anthropic")]
    Anthropic,
    #[serde(rename = "gemini")]
    Gemini,
    #[serde(rename = "deepseek")]
    DeepSeek,
    #[serde(rename = "mistral")]
    Mistral,
    #[serde(rename = "openai_compatible")]
    OpenAICompatible,
}

impl AiProviderType {
    /// Stable key used by the shared profile/router specs.
    pub fn as_key(&self) -> &'static str {
        match self {
            AiProviderType::OpenAI => "openai",
            AiProviderType::Anthropic => "anthropic",
            AiProviderType::Gemini => "gemini",
            AiProviderType::DeepSeek => "deepseek",
            AiProviderType::Mistral => "mistral",
            AiProviderType::OpenAICompatible => "openai_compatible",
        }
    }
}

impl std::fmt::Display for AiProviderType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AiProviderType::OpenAI => write!(f, "OpenAI"),
            AiProviderType::Anthropic => write!(f, "Anthropic"),
            AiProviderType::Gemini => write!(f, "Gemini"),
            AiProviderType::DeepSeek => write!(f, "DeepSeek"),
            AiProviderType::Mistral => write!(f, "Mistral"),
            AiProviderType::OpenAICompatible => write!(f, "OpenAI-compatibel"),
        }
    }
}

/// Extended AI configuration with provider support.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiConfig {
    pub api_key: String,
    pub base_url: String,
    pub model: String,
    pub enabled: bool,
    pub provider: AiProviderType,
    pub use_data_access: bool,
    /// Set by `get_ai_config` to let the frontend know a key is stored without
    /// round-tripping the raw secret. `api_key` itself is returned empty.
    #[serde(default)]
    pub has_api_key: bool,
    /// Whether the AI may edit AI-Geheugen notes (default on, with a switch).
    #[serde(default = "default_true")]
    pub ai_notes_ai_can_edit: bool,
    /// Whether notes are injected into new chats (default on, with a switch).
    #[serde(default = "default_true")]
    pub ai_notes_use_in_chats: bool,
    /// User override for the model profile; "auto" follows provider/model.
    #[serde(default = "default_ai_mode")]
    pub ai_mode: String,
    /// Per-conversation id passed by the frontend. Only OpenCode's provider
    /// needs it (`x-opencode-session`); never persisted to `ai_config.json` or
    /// the chat history (`#[serde(skip)]` keeps it out of both directions).
    #[serde(skip)]
    pub chat_session_id: Option<String>,
}

fn default_true() -> bool {
    true
}

fn default_ai_mode() -> String {
    "auto".to_string()
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            api_key: String::new(),
            base_url: "https://api.openai.com/v1".to_string(),
            model: "gpt-4.1-mini".to_string(),
            enabled: false,
            provider: AiProviderType::OpenAI,
            use_data_access: true,
            has_api_key: false,
            ai_notes_ai_can_edit: true,
            ai_notes_use_in_chats: true,
            ai_mode: "auto".to_string(),
            chat_session_id: None,
        }
    }
}

/// Standard chat message.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiMessage {
    pub role: String, // "system", "user", "assistant", "tool"
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Tool calls attached to an assistant message (for multi-turn tool calling).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
}

impl AiMessage {
    /// Create a simple message without tool metadata.
    pub fn simple(role: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            tool_call_id: None,
            name: None,
            tool_calls: None,
        }
    }
}

/// A tool call request from the AI.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
    pub status: ToolCallStatus,
    /// Gemini 3 "thought signature" returned next to a `functionCall` part.
    /// Echoed verbatim in the follow-up request; absent for other providers.
    #[serde(
        default,
        rename = "thoughtSignature",
        skip_serializing_if = "Option::is_none"
    )]
    pub thought_signature: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ToolCallStatus {
    Pending,
    Completed(ToolResult),
    Failed(String),
}

/// The result of an AI chat call.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiChatResult {
    pub content: String,
    pub tool_calls: Vec<ToolCall>,
}

/// A streamed chat event for incremental UI render.
#[derive(Debug, Clone)]
pub enum StreamEvent {
    TextDelta(String),
}

/// Trait that all AI providers must implement.
#[async_trait::async_trait]
pub trait AiProvider: Send + Sync {
    /// Send a chat request and get a response (with optional tool calling).
    async fn chat(
        &self,
        config: &AiConfig,
        messages: &[AiMessage],
        tools: &[ToolDef],
    ) -> Result<AiChatResult, String>;

    /// Streaming chat: emits text deltas as they arrive, then returns the
    /// assembled result (same shape as [`chat`](Self::chat)). `should_stop`
    /// is polled per chunk so Stop stays responsive; on stop the partial
    /// content returns with no tool calls (the loop ends the turn instead
    /// of executing half-received calls). The default implementation runs
    /// the non-streaming call and emits the whole content once (Anthropic,
    /// Gemini).
    async fn chat_stream(
        &self,
        config: &AiConfig,
        messages: &[AiMessage],
        tools: &[ToolDef],
        should_stop: &(dyn Fn() -> bool + Send + Sync),
        on_event: &mut (dyn FnMut(StreamEvent) + Send),
    ) -> Result<AiChatResult, String> {
        if should_stop() {
            return Err("Aborted".to_string());
        }
        let out = self.chat(config, messages, tools).await?;
        if !out.content.is_empty() {
            on_event(StreamEvent::TextDelta(out.content.clone()));
        }
        Ok(out)
    }

    /// Validate the API key.
    async fn validate_key(&self, config: &AiConfig) -> Result<bool, String>;

    /// Get the list of models available.
    async fn list_models(&self, config: &AiConfig) -> Result<Vec<String>, String> {
        let _ = config;
        Ok(vec![]) // Default: empty, override if provider supports listing
    }
}

/// Get the appropriate provider implementation.
pub fn get_provider(provider_type: &AiProviderType) -> Box<dyn AiProvider> {
    match provider_type {
        AiProviderType::OpenAI
        | AiProviderType::OpenAICompatible
        | AiProviderType::DeepSeek
        | AiProviderType::Mistral => Box::new(openai::OpenAiProvider),
        AiProviderType::Anthropic => Box::new(anthropic::AnthropicProvider),
        AiProviderType::Gemini => Box::new(gemini::GeminiProvider),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ai_http_client_is_one_shared_instance() {
        assert!(std::ptr::eq(ai_http_client(), ai_http_client()));
    }

    #[test]
    fn error_message_reads_openai_object_shape() {
        let raw = r#"{"error":{"message":"Model not found","type":"model_not_found","code":404}}"#;
        assert_eq!(
            extract_error_message(raw, 500),
            "Model not found (type=model_not_found, code=404)"
        );
    }

    #[test]
    fn error_message_unwraps_google_array_shape() {
        let raw = r#"[{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}]"#;
        assert_eq!(
            extract_error_message(raw, 500),
            "You exceeded your current quota (type=RESOURCE_EXHAUSTED, code=429)"
        );
        assert_eq!(
            extract_error_type(raw),
            Some(("RESOURCE_EXHAUSTED".to_string(), "429".to_string()))
        );
    }

    #[test]
    fn error_message_keeps_unexpected_shapes_visible() {
        assert_eq!(
            extract_error_message("not json at all", 500),
            "Onverwacht foutformaat: not json at all"
        );
        assert_eq!(extract_error_type("[]"), None);
    }
}
