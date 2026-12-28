//! BYO-key AI proxy: forwards chat/validate calls to the user's own provider
//! account. The API key lives in the browser (IndexedDB) and travels here
//! per-request, in memory only — never logged, never stored, never cached.
//!
//! Wire formats mirror `src-tauri/src/ai/providers/` exactly (OpenAI-family,
//! Anthropic, Gemini) so the browser-side tool loop speaks the same protocol
//! as the desktop loop.

use serde::{Deserialize, Serialize};
use std::pin::Pin;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiMessageIn {
    pub role: String,
    pub content: String,
    // The web loop speaks the same snake_case as the desktop AiMessage;
    // accept both spellings at this boundary.
    #[serde(default, alias = "tool_call_id")]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, alias = "tool_calls")]
    pub tool_calls: Option<Vec<ToolCallIn>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallIn {
    pub id: String,
    pub name: String,
    #[serde(alias = "args")]
    pub arguments: serde_json::Value,
    /// Gemini 3 "thought signature" returned next to a `functionCall` part.
    /// Echoed verbatim on the assistant replay (Gemini rejects a follow-up
    /// without it); absent for every other provider.
    #[serde(default)]
    pub thought_signature: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDefIn {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRequest {
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    pub model: String,
    pub api_key: String,
    pub messages: Vec<AiMessageIn>,
    #[serde(default)]
    pub tools: Vec<ToolDefIn>,
    /// Ask for server-sent events (`text` deltas + final `done`) instead of
    /// one JSON body. OpenAI-family streams natively; other providers fall
    /// back to a single-shot response wrapped in the same events.
    #[serde(default)]
    pub stream: bool,
    /// Requested output cap; clamped to 256..=8192 (profile-controlled).
    #[serde(default)]
    pub max_tokens: Option<u32>,
    /// Sampling temperature; clamped to 0..=1.5. Default 0.3.
    #[serde(default)]
    pub temperature: Option<f64>,
    /// `false` forces sequential tool calls; omitted keeps provider default.
    #[serde(default)]
    pub parallel_tool_calls: Option<bool>,
    /// Per-chat id the browser sends as `chatId`. Only OpenCode's proxy needs
    /// it (`x-opencode-session`); never logged, never stored.
    #[serde(default, alias = "chatId")]
    pub session_id: Option<String>,
    /// Profile context target (`inputTargetTokens`, 0 = unset). The Groq wire
    /// trim uses it exactly like the native `openai.rs` path.
    #[serde(default)]
    pub input_target_tokens: Option<u32>,
}

impl ChatRequest {
    fn max_tokens(&self) -> u32 {
        self.max_tokens.unwrap_or(8192).clamp(256, 8192)
    }

    fn temperature(&self) -> f64 {
        self.temperature.unwrap_or(0.3).clamp(0.0, 1.5)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallOut {
    pub id: String,
    pub name: String,
    pub arguments: serde_json::Value,
    /// Gemini's `thoughtSignature`, forwarded verbatim so the browser loop can
    /// echo it in the next assistant turn. Omitted for other providers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thought_signature: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatResponse {
    pub content: String,
    pub tool_calls: Vec<ToolCallOut>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateRequest {
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    pub api_key: String,
    /// Same per-chat id as [`ChatRequest::session_id`]; model listing on
    /// OpenCode needs the session header too.
    #[serde(default, alias = "chatId")]
    pub session_id: Option<String>,
}

fn default_base_url(provider: &str) -> &'static str {
    match provider {
        "anthropic" => "https://api.anthropic.com",
        "gemini" => "https://generativelanguage.googleapis.com",
        "deepseek" => "https://api.deepseek.com/v1",
        "mistral" => "https://api.mistral.ai/v1",
        "openai_compatible" => "https://api.groq.com/openai/v1",
        _ => "https://api.openai.com/v1",
    }
}

/// Validate a user-supplied AI endpoint. On the server only `https` and an
/// exact hostname from [`crate::net_guard`]'s allowlist are accepted: the
/// server's localhost is never the user's Ollama, and an unrestricted proxy
/// would be an SSRF relay. The native app stays permissive; this gate is
/// server-only.
pub fn check_base_url(provider: &str, base_url: &str) -> Result<String, String> {
    // Anthropic/Gemini endpoints are hardcoded upstream (like desktop) —
    // a custom base is accepted syntactically but never used.
    if matches!(provider, "anthropic" | "gemini") {
        return Ok(default_base_url(provider).to_string());
    }
    let base = if base_url.trim().is_empty() {
        default_base_url(provider).to_string()
    } else {
        base_url.trim().trim_end_matches('/').to_string()
    };
    let parsed = url::Url::parse(&base).map_err(|_| "Ongeldige provider-URL.".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Alleen https-provider-URL's zijn toegestaan.".to_string());
    }
    let host = parsed.host_str().unwrap_or_default();
    // IP literals bypass reqwest's DNS resolver entirely, so they could skip
    // the private-IP check. Require a hostname; the allowlist decides which.
    if host.is_empty() || host.parse::<std::net::IpAddr>().is_ok() {
        return Err("Gebruik een provider-URL met een hostnaam (geen IP-adres).".to_string());
    }
    if !crate::net_guard::allowlist().contains(host) {
        return Err("Deze AI-provider is niet toegestaan op deze server. Gebruik een bekende \
                    provider of laat de beheerder AI_EXTRA_HOSTS instellen."
            .to_string());
    }
    Ok(base)
}

fn is_openai_family(provider: &str) -> bool {
    matches!(provider, "openai" | "openai_compatible" | "deepseek" | "mistral")
}

/// Lowercased host of a base URL, without a trailing dot.
fn host_of(base_url: &str) -> Option<String> {
    url::Url::parse(base_url).ok().and_then(|u| {
        u.host_str()
            .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
    })
}

fn is_groq(base_url: &str) -> bool {
    host_of(base_url).as_deref() == Some("api.groq.com")
}

/// OpenCode's Zen proxy (`opencode.ai` or a subdomain of it).
fn is_opencode(base_url: &str) -> bool {
    host_of(base_url)
        .map(|h| h == "opencode.ai" || h.ends_with(".opencode.ai"))
        .unwrap_or(false)
}

/// Header-safe value: printable ASCII only (no CR/LF/control bytes, so a
/// hostile `chatId` can never inject a header), at most 128 chars. Empty or
/// whitespace-only values mean "no session supplied".
fn sanitize_header_value(raw: &str) -> Option<String> {
    let value: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .take(128)
        .collect();
    let value = value.trim().to_string();
    (!value.is_empty()).then_some(value)
}

/// Stable `ses_<32hex>` id from a seed. The native app uses SHA-256; the
/// server-side proxy has no hash dependency, so it uses two FNV-1a passes
/// (same shape and determinism: a retry of the same turn reuses the session).
fn hash_session_seed(seed: &str) -> String {
    fn fnv1a(seed: &str, offset: u64) -> u64 {
        let mut hash = offset;
        for byte in seed.as_bytes() {
            hash ^= *byte as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash
    }
    format!(
        "ses_{:016x}{:016x}",
        fnv1a(seed, 0xcbf2_9ce4_8422_2325),
        fnv1a(seed, 0x8422_2325_cbf2_9ce4)
    )
}

/// `x-opencode-session` for an OpenCode call. The browser's `chatId` wins;
/// otherwise a deterministic fallback (base URL + first user question) keeps
/// listing/older clients working, exactly like the native provider.
fn opencode_session_header(
    session_id: Option<&str>,
    base_url: &str,
    messages: &[AiMessageIn],
) -> Option<(&'static str, String)> {
    if !is_opencode(base_url) {
        return None;
    }
    if let Some(id) = session_id.and_then(sanitize_header_value) {
        return Some(("x-opencode-session", id));
    }
    let first_user = messages
        .iter()
        .find(|m| m.role == "user")
        .map(|m| m.content.as_str())
        .unwrap_or("");
    let seed = format!("{}\n{}", base_url.trim_end_matches('/'), first_user);
    Some(("x-opencode-session", hash_session_seed(&seed)))
}

// ─── Provider error taxonomy ────────────────────────────────────────────────
// Mirrors `classifyAiError` in `src/lib/ai-errors.ts` and
// `commands/ai.rs::classify_error_kind`; the shared `error-cases.json`
// fixtures run against all three. The browser only ever sees a Dutch message
// plus the machine `(type=…, code=…)` suffix — never the raw provider body.

/// Longest automatic wait; longer/day limits stop with a clear message.
pub const MAX_RATE_LIMIT_WAIT_MS: u64 = 90_000;
pub const RATE_LIMIT_DAILY_MESSAGE: &str =
    "Je dagelijkse limiet bij deze provider is bereikt. Probeer het later opnieuw of kies een ander model in de AI-instellingen.";
pub const RATE_LIMIT_WINDOW_MESSAGE: &str =
    "De tokenlimiet voor dit moment is bereikt. Wacht ongeveer een minuut en probeer het opnieuw, of kies een zuiniger model in de AI-instellingen.";
pub const TOKEN_LIMIT_MESSAGE: &str =
    "Dit verzoek is te groot voor dit model. Ik kort het gesprek in; start anders een nieuwe chat of kies een zuiniger model in Instellingen > AI.";
pub const MISSING_SESSION_MESSAGE: &str =
    "De provider mist een sessie-ID. Start een nieuwe chat of kies een andere provider in Instellingen > AI.";
pub const PROVIDER_REJECTED_MESSAGE: &str =
    "De provider wees het verzoek af. Controleer je model en instellingen, of kies een ander model in Instellingen > AI.";

/// Provider error bodies are normally `{"error": {...}}`. Google occasionally
/// wraps the same object in a root array (`[{"error": {...}}]`), and some
/// providers (Mistral) put `message`/`type` at the root; unwrap all three.
fn error_object(parsed: &serde_json::Value) -> Option<&serde_json::Value> {
    match parsed {
        serde_json::Value::Array(items) => items.iter().find_map(error_object),
        serde_json::Value::Object(_) => {
            if let Some(err) = parsed.get("error") {
                return Some(err);
            }
            parsed
                .get("message")
                .and_then(|m| m.as_str())
                .map(|_| parsed)
        }
        _ => None,
    }
}

/// Machine-readable `(type, code)`. Google uses `status`
/// (`RESOURCE_EXHAUSTED`) instead of `type`; Mistral/OpenAI use `type`. This
/// suffix is what the client taxonomy reads, so no raw text is forwarded.
fn extract_error_type(raw: &str) -> Option<(String, String)> {
    let parsed = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    let err = error_object(&parsed)?;
    let t = err
        .get("type")
        .and_then(|v| v.as_str())
        .or_else(|| err.get("status").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    if t.is_empty() {
        return None;
    }
    let code = err
        .get("code")
        .map(|v| match v.as_str() {
            Some(s) => s.to_string(),
            None => v.to_string(),
        })
        .unwrap_or_default();
    Some((t, code))
}

/// Rate-limit metadata from a provider 429 body. Mirrors `parseRateLimit` in
/// `src/lib/ai-errors.ts` without a regex dependency: the server only needs
/// the kind + wait to choose between "wait and retry" and a stop message.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct RateLimitInfo {
    /// "tpm" | "tpd" | "rpm" | "rpd" | "unknown"
    pub kind: &'static str,
    pub limit: Option<u64>,
    pub used: Option<u64>,
    pub requested: Option<u64>,
    pub wait_ms: Option<u64>,
}

/// First number following `key` (`limit`, `used`, `requested`), allowing a
/// colon and whitespace in between. Prose hits ("rate limit reached") that
/// are not followed by digits are skipped.
fn number_after(text_lower: &str, key: &str) -> Option<u64> {
    let bytes = text_lower.as_bytes();
    let mut from = 0;
    while let Some(pos) = text_lower[from..].find(key) {
        let mut i = from + pos + key.len();
        while i < bytes.len() && (bytes[i] == b':' || bytes[i].is_ascii_whitespace()) {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i > start {
            return text_lower[start..i].parse().ok();
        }
        from += pos + key.len();
    }
    None
}

/// `try again in 34.98s / 1m3.5s / 850ms / 6h12m` → milliseconds. Mirrors
/// `parseWaitMs` in `src/lib/ai-errors.ts`.
fn parse_wait_ms(text: &str) -> Option<u64> {
    let lower = text.to_lowercase();
    let marker = "try again in";
    let start = lower.find(marker)? + marker.len();
    let rest = &lower[start..];
    let bytes = rest.as_bytes();
    let mut i = 0;
    let mut total = 0f64;
    let mut found = false;
    while bytes.get(i).is_some_and(|b| b.is_ascii_whitespace()) {
        i += 1;
    }
    loop {
        let num_start = i;
        while bytes.get(i).is_some_and(|b| b.is_ascii_digit()) {
            i += 1;
        }
        if bytes.get(i) == Some(&b'.') {
            i += 1;
            while bytes.get(i).is_some_and(|b| b.is_ascii_digit()) {
                i += 1;
            }
        }
        if i == num_start {
            break;
        }
        let Ok(n) = rest[num_start..i].parse::<f64>() else {
            break;
        };
        let unit_start = i;
        while bytes.get(i).is_some_and(|b| b.is_ascii_alphabetic()) {
            i += 1;
        }
        let multiplier = match &rest[unit_start..i] {
            "ms" => 1.0,
            "s" => 1_000.0,
            "m" => 60_000.0,
            "h" => 3_600_000.0,
            _ => break,
        };
        found = true;
        total += n * multiplier;
        while bytes.get(i).is_some_and(|b| b.is_ascii_whitespace()) {
            i += 1;
        }
        if !bytes.get(i).is_some_and(|b| b.is_ascii_digit()) {
            break;
        }
    }
    found.then_some(total.round() as u64)
}

pub fn parse_rate_limit(text: &str) -> Option<RateLimitInfo> {
    let lower = text.to_lowercase();
    if !(lower.contains("rate limit")
        || lower.contains("tokens per minute")
        || lower.contains("tokens per day")
        || lower.contains("requests per minute")
        || lower.contains("requests per day")
        || lower.contains("resource_exhausted")
        || lower.contains("429"))
    {
        return None;
    }
    let kind = if lower.contains("tokens per minute") || lower.contains("(tpm)") {
        "tpm"
    } else if lower.contains("tokens per day") || lower.contains("(tpd)") {
        "tpd"
    } else if lower.contains("requests per minute") || lower.contains("(rpm)") {
        "rpm"
    } else if lower.contains("requests per day") || lower.contains("(rpd)") {
        "rpd"
    } else {
        "unknown"
    };
    Some(RateLimitInfo {
        kind,
        limit: number_after(&lower, "limit"),
        used: number_after(&lower, "used"),
        requested: number_after(&lower, "requested"),
        wait_ms: parse_wait_ms(text),
    })
}

/// Stop message for a limit that must not be retried: TPD/RPD are daily
/// limits, and TPM/RPM waits above the automatic ceiling block too long.
/// `None` means "wait and retry normally". Mirrors `rateLimitMessage` in TS.
pub fn rate_limit_message(info: &RateLimitInfo) -> Option<&'static str> {
    let too_long = info.wait_ms.unwrap_or(0) > MAX_RATE_LIMIT_WAIT_MS;
    match info.kind {
        "tpd" | "rpd" => Some(RATE_LIMIT_DAILY_MESSAGE),
        "tpm" | "rpm" if too_long => Some(RATE_LIMIT_WINDOW_MESSAGE),
        "unknown" if too_long => Some(RATE_LIMIT_DAILY_MESSAGE),
        _ => None,
    }
}

/// Standalone number (`429`, never the `429` inside `14290`).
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

/// Phrases that mean "request too big for the model". Groq's gpt-oss models
/// answer 413 / "Request too large"; other providers use context/token wording
/// on a 400. Such a failure gets exactly one history trim in the browser loop —
/// never a blind retry.
fn has_context_overflow_text(m: &str) -> bool {
    [
        "maximum context",
        "context length",
        "context_length",
        "context window",
        "token limit",
        "max tokens",
        "too many tokens",
        "too long",
        "request too large",
        "payload too large",
        "request entity too large",
    ]
    .iter()
    .any(|phrase| m.contains(phrase))
}

/// The status the browser sees: a context/token overflow becomes a 413 so
/// `classifyAiError` maps it to `token_limit` (one trim) regardless of the
/// upstream code. Only 400/422 are remapped — a 429 stays a rate limit even
/// if its prose mentions tokens.
fn client_status(status: u16, raw: &str) -> u16 {
    let too_big = status == 413
        || (matches!(status, 400 | 422) && has_context_overflow_text(&raw.to_lowercase()));
    if too_big {
        413
    } else {
        status
    }
}

/// Pure provider-error classifier. Mirrors `classify_error_kind` in
/// `commands/ai.rs` (and TS `classifyAiError`); the shared
/// `shared/ai-spec/error-cases.json` fixtures run against it.
pub fn classify_error_kind(msg: &str) -> &'static str {
    let m = msg.to_lowercase();
    if m.contains("abort") {
        "aborted"
    } else if m.contains("niet geconfigureerd") {
        "not_configured"
    } else if m.contains("missingsessionid")
        || m.contains("missing x-opencode-session")
        || m.contains("missing session")
    {
        "missing_session"
    } else if contains_status(&m, "401")
        || contains_status(&m, "403")
        || m.contains("invalid_api_key")
        || m.contains("unauthorized")
    {
        "invalid_key"
    } else if contains_status(&m, "404")
        || m.contains("model_not_found")
        || m.contains("model not found")
    {
        "model_not_found"
    } else if contains_status(&m, "429")
        || m.contains("te veel verzoeken")
        || m.contains("rate limit")
        || m.contains("too many requests")
        || m.contains("resource_exhausted")
        || m.contains("dagelijkse limiet")
        || m.contains("tokenlimiet")
    {
        "rate_limited"
    } else if contains_status(&m, "413")
        || m.contains("request too large")
        || m.contains("payload too large")
        || m.contains("request entity too large")
    {
        "token_limit"
    } else if has_context_overflow_text(&m) {
        "context_too_long"
    } else if m.contains("invalid_request_assistant_message")
        || m.contains("either content or tool_calls")
    {
        "invalid_assistant_message"
    } else if contains_status(&m, "400")
        || m.contains("invalid_request")
        || m.contains("thought_signature")
        || m.contains("function calling is not enabled")
    {
        "provider_rejected"
    } else if contains_status(&m, "408")
        || contains_status(&m, "502")
        || contains_status(&m, "503")
        || contains_status(&m, "504")
    {
        "server_busy"
    } else if m.contains("connection")
        || m.contains("network")
        || m.contains("dns")
        || m.contains("timed out")
        || m.contains("timeout")
        || m.contains("geen verbinding")
        || m.contains("failed to fetch")
        || m.contains("econn")
        || m.contains("enotfound")
    {
        "offline"
    } else {
        "unknown"
    }
}

fn provider_label(provider: &str) -> &'static str {
    match provider {
        "anthropic" => "Anthropic",
        "gemini" => "Gemini",
        _ => "AI",
    }
}

/// User-safe Dutch message for an upstream AI failure + the status the browser
/// should see. The raw provider body stays on the server (it can echo user
/// content); only the machine `(type=…, code=…)` suffix travels along, because
/// the client taxonomy reads that.
fn provider_error(provider: &str, status: u16, raw: &str) -> (u16, String) {
    let label = provider_label(provider);
    let status = client_status(status, raw);
    let suffix = match extract_error_type(raw) {
        Some((t, c)) if !c.is_empty() => format!(" (type={t}, code={c})"),
        Some((t, _)) => format!(" (type={t})"),
        None => String::new(),
    };
    let kind = classify_error_kind(&format!("HTTP {status} {raw}"));
    let message = match kind {
        "invalid_key" => format!("{label}: ongeldige API-sleutel (HTTP {status})."),
        "missing_session" => {
            // The lowercase marker is what `classifyAiError` matches; the
            // Dutch sentence is what the user sees.
            format!("{MISSING_SESSION_MESSAGE} (missing session id)")
        }
        "model_not_found" => "Model niet gevonden bij deze provider.".to_string(),
        "rate_limited" => match parse_rate_limit(raw).as_ref().and_then(rate_limit_message) {
            Some(stop) => stop.to_string(),
            None => format!("{label}: te veel verzoeken, wacht even (HTTP {status})."),
        },
        "token_limit" | "context_too_long" => TOKEN_LIMIT_MESSAGE.to_string(),
        "invalid_assistant_message" => {
            "De provider wees het verzoek af (leeg assistant-bericht) — ik ruim het \
             gesprek op en probeer het opnieuw."
                .to_string()
        }
        "provider_rejected" => PROVIDER_REJECTED_MESSAGE.to_string(),
        "server_busy" => format!("{label}: de server is even druk (HTTP {status})."),
        _ => format!("{label}: verzoek mislukt (HTTP {status})."),
    };
    // Groq's tool_use_failed can arrive without a machine `type`, so the
    // generic suffix would drop it. Keep the marker the client retry reads.
    let marker = if raw.contains("tool_use_failed")
        && !suffix.contains("tool_use_failed")
        && !message.contains("tool_use_failed")
    {
        " (tool_use_failed)"
    } else {
        ""
    };
    (status, format!("{message}{suffix}{marker}"))
}

/// Shape of one message for 4xx diagnostics, e.g. `assistant(c0,t1)`.
/// Roles only — never content, never keys.
fn message_shape_in(role: &str, has_content: bool, tool_count: usize) -> String {
    if role == "assistant" {
        format!(
            "assistant(c{},t{})",
            if has_content { 1 } else { 0 },
            tool_count
        )
    } else {
        role.to_string()
    }
}

/// Shapes of a whole history for 4xx diagnostics (roles only).
pub fn history_shape(messages: &[AiMessageIn]) -> Vec<String> {
    messages
        .iter()
        .map(|m| {
            let tools = m
                .tool_calls
                .as_ref()
                .map(|tcs| tcs.iter().filter(|tc| !tc.name.is_empty()).count())
                .unwrap_or(0);
            message_shape_in(&m.role, !m.content.trim().is_empty(), tools)
        })
        .collect()
}

// ─── OpenAI-family (openai, deepseek, mistral, openai_compatible) ───────────

/// Next unused `call_<n>` id (never collides with `used`).
fn fresh_call_id(used: &std::collections::HashSet<String>, counter: &mut u32) -> String {
    loop {
        *counter += 1;
        let candidate = format!("call_{counter}");
        if !used.contains(&candidate) {
            return candidate;
        }
    }
}

fn openai_messages(messages: &[AiMessageIn]) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    // Final ids emitted on assistant messages so far (in order). A tool
    // message is kept only when its id was emitted by a *preceding*
    // assistant message — orphan tool results are rejected by strict
    // providers (Mistral 400).
    let mut preceding_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    // New ids minted for empty original ids, in order, so a tool message
    // that echoes the empty id stays linked to its call.
    let mut empty_renames: std::collections::VecDeque<String> = std::collections::VecDeque::new();
    let mut counter: u32 = 0;
    for m in messages {
        if m.role == "assistant" {
            let mut cleaned: Vec<serde_json::Value> = Vec::new();
            if let Some(tcs) = &m.tool_calls {
                for tc in tcs {
                    // Drop calls with an empty name (the model sent junk).
                    if tc.name.is_empty() {
                        continue;
                    }
                    let id = if tc.id.is_empty() || preceding_ids.contains(&tc.id) {
                        let fresh = fresh_call_id(&preceding_ids, &mut counter);
                        if tc.id.is_empty() {
                            empty_renames.push_back(fresh.clone());
                        }
                        fresh
                    } else {
                        tc.id.clone()
                    };
                    // Reserve even the kept originals so later duplicates
                    // (and fresh ids) can never collide with them.
                    preceding_ids.insert(id.clone());
                    cleaned.push(serde_json::json!({
                        "id": id,
                        "type": "function",
                        "function": {
                            "name": tc.name,
                            "arguments": serde_json::to_string(&tc.arguments).unwrap_or_default(),
                        }
                    }));
                }
            }
            // Drop assistant messages with empty/whitespace content and no
            // (surviving) tool calls: Mistral rejects them with
            // `invalid_request_assistant_message` (HTTP 400). An empty
            // content *with* tool calls stays (existing replay contract).
            if m.content.trim().is_empty() && cleaned.is_empty() {
                continue;
            }
            let mut msg = serde_json::json!({ "role": m.role, "content": m.content });
            // Omit `tool_calls` when empty — never send an empty array.
            if !cleaned.is_empty() {
                msg["tool_calls"] = serde_json::Value::Array(cleaned);
            }
            out.push(msg);
        } else if m.role == "tool" {
            let mut tid = m.tool_call_id.clone().unwrap_or_default();
            if tid.is_empty() {
                // Re-link to the matching renamed empty id, if any.
                match empty_renames.pop_front() {
                    Some(relinked) => tid = relinked,
                    None => continue,
                }
            }
            if !preceding_ids.contains(&tid) {
                continue;
            }
            let mut msg = serde_json::json!({ "role": m.role, "content": m.content });
            msg["tool_call_id"] = serde_json::Value::String(tid);
            if let Some(name) = &m.name {
                msg["name"] = serde_json::Value::String(name.clone());
            }
            out.push(msg);
        } else {
            out.push(serde_json::json!({ "role": m.role, "content": m.content }));
        }
    }
    out
}

/// Groq's gpt-oss models live in an 8,000 token per minute budget. The output
/// cap keeps room for the prompt; the wire trim fits prompt + tools into what
/// is left. Mirrors `src-tauri/src/ai/providers/openai.rs` exactly.
pub const GROQ_INPUT_TOKEN_CAP: u64 = 8_000;
pub const GROQ_MAX_OUTPUT_TOKENS: u32 = 2_048;

/// Approximate tokens for a string: ~3.5 characters per token. Mirrors
/// `estimate_tokens_chars` in the native providers and `estimateTokens` in TS.
fn estimate_tokens_chars(s: &str) -> u64 {
    ((s.chars().count() as f64) / 3.5).ceil() as u64
}

/// Tokens Groq counts against its per-minute cap: messages (prompt + history)
/// and tool definitions.
fn wire_input_tokens(body: &serde_json::Value) -> u64 {
    let messages = body
        .get("messages")
        .map(|v| serde_json::to_string(v).unwrap_or_default())
        .unwrap_or_default();
    let tools = body
        .get("tools")
        .map(|v| serde_json::to_string(v).unwrap_or_default())
        .unwrap_or_default();
    estimate_tokens_chars(&messages) + estimate_tokens_chars(&tools)
}

/// Groq input budget: the browser's profile target (`inputTargetTokens`,
/// default/capped at 8,000 — gpt-oss rejects larger input outright) minus the
/// output cap. Never negative.
fn groq_input_budget(input_target_tokens: Option<u32>, max_tokens: u32) -> u64 {
    let target = input_target_tokens
        .filter(|t| *t > 0)
        .unwrap_or(GROQ_INPUT_TOKEN_CAP as u32)
        .min(GROQ_INPUT_TOKEN_CAP as u32) as u64;
    target.saturating_sub(max_tokens as u64)
}

/// Mirror of the `ai-loop.ts` orphan-tool guard after a wire-boundary trim:
/// an assistant message may only keep the tool ids it declares, and every
/// tool result must have a preceding call. Blank assistant messages without
/// calls are dropped too (strict providers reject them).
fn sanitize_wire_messages(messages: &mut Vec<serde_json::Value>) {
    let mut known: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(messages.len());
    for msg in messages.drain(..) {
        match msg.get("role").and_then(|v| v.as_str()).unwrap_or("") {
            "assistant" => {
                let mut declared = 0usize;
                if let Some(calls) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                    for call in calls {
                        if let Some(id) = call.get("id").and_then(|v| v.as_str()) {
                            if !id.is_empty() {
                                known.insert(id.to_string());
                                declared += 1;
                            }
                        }
                    }
                }
                let has_content = msg
                    .get("content")
                    .and_then(|v| v.as_str())
                    .map(|c| !c.trim().is_empty())
                    .unwrap_or(false);
                if has_content || declared > 0 {
                    out.push(msg);
                }
            }
            "tool" => {
                let id = msg.get("tool_call_id").and_then(|v| v.as_str()).unwrap_or("");
                if !id.is_empty() && known.contains(id) {
                    out.push(msg);
                }
            }
            _ => out.push(msg),
        }
    }
    *messages = out;
}

const WIRE_TOO_LARGE_MESSAGE: &str = "Verzoek te groot voor dit model, ook na inkorten van de geschiedenis. Start een nieuwe chat of kies een zuiniger model in Instellingen > AI.";
const TOOL_RESULT_MIN_CHARS: usize = 32;

fn wire_role(msg: &serde_json::Value) -> &str {
    msg.get("role").and_then(|v| v.as_str()).unwrap_or("")
}

/// Drop the oldest complete history turn (user message through everything
/// before the next user message), keeping every system message and the
/// current question. Returns whether anything was removed.
fn drop_oldest_history_turn(messages: &mut Vec<serde_json::Value>) -> bool {
    let Some(keep_from) = messages
        .iter()
        .rposition(|m| wire_role(m) == "user")
    else {
        return false;
    };
    let Some(start) = messages
        .iter()
        .position(|m| wire_role(m) != "system")
    else {
        return false;
    };
    if start >= keep_from {
        return false;
    }
    let end = messages
        .iter()
        .enumerate()
        .skip(start + 1)
        .find(|(i, m)| *i < keep_from && wire_role(m) == "user")
        .map(|(i, _)| i)
        .unwrap_or(keep_from);
    let drained: Vec<serde_json::Value> = messages.drain(start..end).collect();
    let systems: Vec<serde_json::Value> = drained
        .into_iter()
        .filter(|m| wire_role(m) == "system")
        .collect();
    for (offset, msg) in systems.into_iter().enumerate() {
        messages.insert(start + offset, msg);
    }
    sanitize_wire_messages(messages);
    true
}

/// Halve the oldest tool result still above the floor. Returns whether
/// anything changed.
fn shorten_oldest_tool_result(messages: &mut [serde_json::Value]) -> bool {
    for msg in messages.iter_mut() {
        if wire_role(msg) != "tool" {
            continue;
        }
        let Some(content) = msg.get("content").and_then(|v| v.as_str()) else {
            continue;
        };
        let chars = content.chars().count();
        if chars <= TOOL_RESULT_MIN_CHARS {
            continue;
        }
        let cut: String = content.chars().take(chars / 2).collect();
        msg["content"] = serde_json::Value::String(format!("{cut}… (ingekort)"));
        return true;
    }
    false
}

/// Fit a Groq request at the wire boundary. With tools present, tool
/// definitions and the system prompt are never touched: drop the oldest whole
/// history turns, then shorten the oldest tool results, then fail with a clear
/// Dutch error. Without tools the old behaviour stays (history, then tools,
/// then system prompt). The cap is `input_target_tokens - max_tokens`.
fn fit_wire_budget(body: &mut serde_json::Value, budget_tokens: u64) -> Result<(), String> {
    if wire_input_tokens(body) <= budget_tokens {
        return Ok(());
    }
    let has_tools = body
        .get("tools")
        .and_then(|v| v.as_array())
        .is_some_and(|tools| !tools.is_empty());
    if has_tools {
        loop {
            if wire_input_tokens(body) <= budget_tokens {
                return Ok(());
            }
            let Some(messages) = body.get_mut("messages").and_then(|v| v.as_array_mut()) else {
                break;
            };
            if !drop_oldest_history_turn(messages) {
                break;
            }
        }
        loop {
            if wire_input_tokens(body) <= budget_tokens {
                return Ok(());
            }
            let Some(messages) = body.get_mut("messages").and_then(|v| v.as_array_mut()) else {
                break;
            };
            if !shorten_oldest_tool_result(messages) {
                break;
            }
        }
        return if wire_input_tokens(body) <= budget_tokens {
            Ok(())
        } else {
            Err(WIRE_TOO_LARGE_MESSAGE.to_string())
        };
    }
    // 1. Drop the oldest non-system history message until it fits.
    loop {
        if wire_input_tokens(body) <= budget_tokens {
            break;
        }
        let Some(messages) = body.get_mut("messages").and_then(|v| v.as_array_mut()) else {
            break;
        };
        let non_system = messages
            .iter()
            .filter(|m| m.get("role").and_then(|v| v.as_str()) != Some("system"))
            .count();
        if non_system <= 1 {
            break;
        }
        // Never drop the current question: shrink tools/system instead.
        let Some(keep_from) = messages
            .iter()
            .rposition(|m| m.get("role").and_then(|v| v.as_str()) == Some("user"))
        else {
            break;
        };
        let Some(index) = messages
            .iter()
            .position(|m| m.get("role").and_then(|v| v.as_str()) != Some("system"))
        else {
            break;
        };
        if index >= keep_from {
            break;
        }
        messages.remove(index);
        sanitize_wire_messages(messages);
    }
    // 2. Drop the least-important (last) tool definitions.
    loop {
        if wire_input_tokens(body) <= budget_tokens {
            break;
        }
        let Some(tools) = body.get_mut("tools").and_then(|v| v.as_array_mut()) else {
            break;
        };
        if tools.pop().is_none() {
            if let Some(obj) = body.as_object_mut() {
                obj.remove("tools");
                obj.remove("tool_choice");
                obj.remove("parallel_tool_calls");
            }
            break;
        }
    }
    // 3. Last resort: shorten the system prompt itself.
    while wire_input_tokens(body) > budget_tokens {
        let Some(messages) = body.get_mut("messages").and_then(|v| v.as_array_mut()) else {
            break;
        };
        let Some(system) = messages
            .iter_mut()
            .filter(|m| m.get("role").and_then(|v| v.as_str()) == Some("system"))
            .max_by_key(|m| {
                m.get("content")
                    .and_then(|v| v.as_str())
                    .map(|c| c.chars().count())
                    .unwrap_or(0)
            })
        else {
            break;
        };
        let content = system
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let chars = content.chars().count();
        if chars <= 1 {
            break;
        }
        let keep = chars * 4 / 5;
        let cut: String = content.chars().take(keep).collect();
        system["content"] = serde_json::Value::String(format!("{cut}… (ingekort)"));
    }
    Ok(())
}

/// `/chat/completions` body shared by chat and streaming. Groq gets the output
/// cap + one preflight trim: a 413 after this is surfaced as a token limit
/// (the browser trims its history once) instead of being retried here.
fn openai_body(
    req: &ChatRequest,
    base: &str,
    stream: bool,
) -> Result<serde_json::Value, String> {
    let groq = is_groq(base);
    let max_tokens = if groq {
        req.max_tokens().min(GROQ_MAX_OUTPUT_TOKENS)
    } else {
        req.max_tokens()
    };
    let mut body = serde_json::json!({
        "model": req.model,
        "messages": openai_messages(&req.messages),
        "max_tokens": max_tokens,
        "temperature": req.temperature(),
    });
    if !req.tools.is_empty() {
        let tools: Vec<serde_json::Value> = req
            .tools
            .iter()
            .map(|t| {
                serde_json::json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.parameters
                    }
                })
            })
            .collect();
        body["tools"] = serde_json::Value::Array(tools);
        body["tool_choice"] = serde_json::Value::String("auto".to_string());
        if let Some(parallel) = req.parallel_tool_calls {
            body["parallel_tool_calls"] = serde_json::Value::Bool(parallel);
        }
    }
    if groq && req.model.to_ascii_lowercase().contains("gpt-oss") {
        body["reasoning_effort"] = serde_json::Value::String("low".to_string());
    }
    if stream {
        body["stream"] = serde_json::Value::Bool(true);
    }
    if groq {
        fit_wire_budget(
            &mut body,
            groq_input_budget(req.input_target_tokens, max_tokens),
        )?;
    }
    Ok(body)
}

fn parse_openai_response(body: &serde_json::Value) -> Result<(String, Vec<ToolCallOut>), String> {
    let choice = body
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .ok_or_else(|| "Geen antwoord van AI".to_string())?;
    let content = choice
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string();
    let mut tool_calls = Vec::new();
    if let Some(tcs) = choice.get("message").and_then(|m| m.get("tool_calls")).and_then(|t| t.as_array()) {
        for tc in tcs {
            let args_str = tc
                .get("function")
                .and_then(|f| f.get("arguments"))
                .and_then(|v| v.as_str())
                .unwrap_or("{}");
            tool_calls.push(ToolCallOut {
                id: tc.get("id").and_then(|v| v.as_str()).unwrap_or("call_unknown").to_string(),
                name: tc.get("function").and_then(|f| f.get("name")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                // Unparseable arguments stay a string so the loop reports
                // bad arguments instead of executing a null call.
                arguments: serde_json::from_str(args_str)
                    .unwrap_or_else(|_| serde_json::Value::String(args_str.to_string())),
                thought_signature: None,
            });
        }
    }
    Ok((content, tool_calls))
}

// ─── Anthropic ─────────────────────────────────────────────────────────────

fn anthropic_messages(messages: &[AiMessageIn]) -> (String, Vec<serde_json::Value>) {
    let system = messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.clone())
        .collect::<Vec<_>>()
        .join("\n\n");
    let rest = messages
        .iter()
        .filter(|m| m.role != "system")
        .map(|m| {
            if m.role == "tool" {
                serde_json::json!({
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": m.tool_call_id.as_deref().unwrap_or("toolu_unknown"),
                        "content": m.content
                    }]
                })
            } else if m.role == "assistant" && m.tool_calls.is_some() {
                let mut blocks: Vec<serde_json::Value> = if m.content.is_empty() {
                    vec![]
                } else {
                    vec![serde_json::json!({"type": "text", "text": m.content})]
                };
                if let Some(tcs) = &m.tool_calls {
                    for tc in tcs {
                        blocks.push(serde_json::json!({
                            "type": "tool_use",
                            "id": tc.id,
                            "name": tc.name,
                            "input": tc.arguments
                        }));
                    }
                }
                serde_json::json!({ "role": "assistant", "content": blocks })
            } else {
                serde_json::json!({ "role": m.role, "content": m.content })
            }
        })
        .collect();
    (system, rest)
}

fn parse_anthropic_response(body: &serde_json::Value) -> Result<(String, Vec<ToolCallOut>), String> {
    let mut tool_calls = Vec::new();
    let mut texts = Vec::new();
    if let Some(blocks) = body.get("content").and_then(|c| c.as_array()) {
        for block in blocks {
            match block.get("type").and_then(|t| t.as_str()) {
                Some("text") => {
                    if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                        texts.push(t.to_string());
                    }
                }
                Some("tool_use") => tool_calls.push(ToolCallOut {
                    id: block.get("id").and_then(|v| v.as_str()).unwrap_or("toolu_unknown").to_string(),
                    name: block.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    arguments: block.get("input").cloned().unwrap_or(serde_json::Value::Null),
                    thought_signature: None,
                }),
                _ => {}
            }
        }
    }
    Ok((texts.join(""), tool_calls))
}

// ─── Gemini ────────────────────────────────────────────────────────────────

const GEMINI_API_BASE: &str = "https://generativelanguage.googleapis.com";

/// Gemini 3 tool calls ("thought signatures") are only supported on v1beta;
/// v1 rejects function calling ("Function calling is not enabled for api
/// version v1"). Always use v1beta for generateContent, with or without tools.
/// Mirrors `generate_url` in `src-tauri/src/ai/providers/gemini.rs`.
pub fn gemini_generate_url(model: &str) -> String {
    let model = model.strip_prefix("models/").unwrap_or(model);
    format!("{GEMINI_API_BASE}/v1beta/models/{model}:generateContent")
}

pub fn gemini_models_url() -> String {
    format!("{GEMINI_API_BASE}/v1beta/models")
}

/// `list_models` response: keep only models that can generate content and
/// strip the `models/` prefix (what the Settings field expects), then sort.
pub fn parse_gemini_models(body: &serde_json::Value) -> Vec<String> {
    let mut models: Vec<String> = body
        .get("models")
        .and_then(|m| m.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|model| {
                    let methods = model
                        .get("supportedGenerationMethods")
                        .and_then(|v| v.as_array())?;
                    if !methods.iter().any(|m| m.as_str() == Some("generateContent")) {
                        return None;
                    }
                    let name = model.get("name").and_then(|v| v.as_str())?;
                    let id = name.strip_prefix("models/").unwrap_or(name);
                    (!id.is_empty()).then(|| id.to_string())
                })
                .collect()
        })
        .unwrap_or_default();
    models.sort();
    models
}

fn gemini_contents(messages: &[AiMessageIn]) -> (Vec<String>, Vec<serde_json::Value>) {
    let system: Vec<String> = messages.iter().filter(|m| m.role == "system").map(|m| m.content.clone()).collect();
    let contents = messages
        .iter()
        .filter(|m| m.role != "system")
        .map(|m| {
            let role = match m.role.as_str() {
                "assistant" => "model",
                "tool" => "function",
                _ => "user",
            };
            if m.role == "tool" {
                serde_json::json!({
                    "role": "user",
                    "parts": [{
                        "functionResponse": {
                            "name": m.name.as_deref().unwrap_or("unknown"),
                            "response": {
                                "name": m.name.as_deref().unwrap_or("unknown"),
                                "content": m.content
                            }
                        }
                    }]
                })
            } else if m.role == "assistant" && m.tool_calls.is_some() {
                let mut parts: Vec<serde_json::Value> = if m.content.is_empty() {
                    vec![]
                } else {
                    vec![serde_json::json!({"text": m.content})]
                };
                if let Some(tcs) = &m.tool_calls {
                    for tc in tcs {
                        let mut part = serde_json::json!({
                            "functionCall": { "name": tc.name, "args": tc.arguments }
                        });
                        // Gemini 3 requires the signature back verbatim on the
                        // follow-up ("Function call is missing a
                        // thought_signature").
                        if let Some(signature) =
                            tc.thought_signature.as_deref().filter(|s| !s.is_empty())
                        {
                            part["thoughtSignature"] = serde_json::Value::String(signature.to_string());
                        }
                        parts.push(part);
                    }
                }
                serde_json::json!({ "role": role, "parts": parts })
            } else {
                serde_json::json!({ "role": role, "parts": [{"text": m.content}] })
            }
        })
        .collect();
    (system, contents)
}

fn parse_gemini_response(body: &serde_json::Value) -> Result<(String, Vec<ToolCallOut>), String> {
    let parts = body
        .get("candidates")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .and_then(|c| c.get("content"))
        .and_then(|c| c.get("parts"))
        .and_then(|p| p.as_array())
        .cloned()
        .unwrap_or_default();
    let mut tool_calls = Vec::new();
    let mut texts = Vec::new();
    let mut counter = 0u32;
    for part in &parts {
        if let Some(t) = part.get("text").and_then(|t| t.as_str()) {
            texts.push(t.to_string());
        }
        if let Some(fc) = part.get("functionCall") {
            counter += 1;
            tool_calls.push(ToolCallOut {
                // Gemini gives no call id — synthesize a stable one so the
                // browser loop can correlate calls with results.
                id: format!("gemini-call-{counter}"),
                name: fc.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                arguments: fc.get("args").cloned().unwrap_or(serde_json::Value::Null),
                // Forward the signature untouched; the browser loop echoes it
                // in the assistant replay.
                thought_signature: part
                    .get("thoughtSignature")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string()),
            });
        }
    }
    Ok((texts.join(""), tool_calls))
}

// ─── Entry points (called from main.rs handlers) ───────────────────────────

/// Upper bound for non-streaming upstream bodies. A chat answer is capped at
/// 8192 tokens (~32 KB) and a model list stays well below this; the cap only
/// stops an endpoint from making the server buffer arbitrary amounts.
const MAX_AI_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

/// Read a response body with a hard size cap. `content_length` is only a
/// hint (it can lie), so the chunk loop enforces the cap as well.
async fn read_body_capped(mut resp: reqwest::Response, max: usize) -> Result<String, &'static str> {
    if resp.content_length().is_some_and(|len| len > max as u64) {
        return Err("AI-antwoord is te groot.");
    }
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| "AI-verbinding mislukt.")? {
        if buf.len() + chunk.len() > max {
            return Err("AI-antwoord is te groot.");
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

pub async fn chat(http: &reqwest::Client, mut req: ChatRequest) -> Result<ChatResponse, (u16, String)> {
    // Defensive trim: pasted keys/URLs/models with stray whitespace fail with
    // a bare provider 401 that looks exactly like a wrong key.
    req.api_key = req.api_key.trim().to_string();
    req.model = req.model.trim().to_string();
    req.base_url = req.base_url.trim().to_string();
    if req.api_key.is_empty() {
        return Err((400, "Geen API-sleutel ingesteld.".to_string()));
    }
    if req.model.is_empty() {
        return Err((400, "Geen model gekozen.".to_string()));
    }
    let base = check_base_url(&req.provider, &req.base_url).map_err(|m| (400, m))?;
    let session = opencode_session_header(req.session_id.as_deref(), &base, &req.messages);

    enum Target {
        OpenAI { url: String },
        Anthropic,
        Gemini { url: String },
    }
    let target = match req.provider.as_str() {
        "anthropic" => Target::Anthropic,
        "gemini" => Target::Gemini {
            // v1beta always: Gemini 3 tool calls need it (see `gemini_generate_url`).
            url: gemini_generate_url(&req.model),
        },
        _ => Target::OpenAI {
            url: format!("{}/chat/completions", base.trim_end_matches('/')),
        },
    };

    // Build the provider-specific request. The key travels only in the
    // Authorization/header below — request bodies are never logged.
    let http_req = match &target {
        Target::OpenAI { url } => {
            let body = openai_body(&req, &base, false).map_err(|m| (413, m))?;
            let mut request = http
                .post(url)
                .header("Authorization", format!("Bearer {}", req.api_key))
                .header("Content-Type", "application/json");
            if let Some((name, value)) = &session {
                request = request.header(*name, value);
            }
            request.json(&body)
        }
        Target::Anthropic => {
            let (system, rest) = anthropic_messages(&req.messages);
            let max_tokens = req.max_tokens();
            let temperature = req.temperature();
            let mut body = serde_json::json!({
                "model": req.model,
                "max_tokens": max_tokens,
                "temperature": temperature,
                "messages": rest,
            });
            if !system.is_empty() {
                body["system"] = serde_json::Value::String(system);
            }
            if !req.tools.is_empty() {
                body["tools"] = serde_json::Value::Array(
                    req.tools
                        .iter()
                        .map(|t| {
                            serde_json::json!({
                                "name": t.name,
                                "description": t.description,
                                "input_schema": t.parameters
                            })
                        })
                        .collect(),
                );
            }
            http
                .post("https://api.anthropic.com/v1/messages")
                .header("x-api-key", &req.api_key)
                .header("anthropic-version", "2023-06-01")
                .header("Content-Type", "application/json")
                .json(&body)
        }
        Target::Gemini { url } => {
            let (system, contents) = gemini_contents(&req.messages);
            let max_tokens = req.max_tokens();
            let temperature = req.temperature();
            let mut body = serde_json::json!({
                "contents": contents,
                "generationConfig": {
                    "maxOutputTokens": max_tokens,
                    "temperature": temperature,
                },
            });
            if !system.is_empty() {
                body["systemInstruction"] = serde_json::json!({ "parts": [{"text": system.join("\n\n")}] });
            }
            if !req.tools.is_empty() {
                body["tools"] = serde_json::json!([{
                    "functionDeclarations": req.tools.iter().map(|t| {
                        serde_json::json!({
                            "name": t.name, "description": t.description, "parameters": t.parameters
                        })
                    }).collect::<Vec<_>>()
                }]);
            }
            http.post(url)
                .header("x-goog-api-key", &req.api_key)
                .header("Content-Type", "application/json")
                .json(&body)
        }
    };

    let resp = http_req.send().await.map_err(|_| (502, "AI-verbinding mislukt.".to_string()))?;
    let status = resp.status().as_u16();
    let raw = read_body_capped(resp, MAX_AI_RESPONSE_BYTES)
        .await
        .map_err(|m| (502, m.to_string()))?;
    if status < 200 || status >= 300 {
        // Message *shapes* only (roles + content/tool-call counts) — never
        // content, never keys. Diagnoses 400s like Mistral's
        // `invalid_request_assistant_message` from the server logs.
        eprintln!(
            "ai proxy: {} -> HTTP {} shape={:?}",
            req.provider,
            status,
            history_shape(&req.messages)
        );
        return Err(provider_error(&req.provider, status, &raw));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&raw).map_err(|_| (502, "Kon AI-antwoord niet lezen.".to_string()))?;
    let (content, tool_calls) = match req.provider.as_str() {
        "anthropic" => parse_anthropic_response(&parsed),
        "gemini" => parse_gemini_response(&parsed),
        _ => parse_openai_response(&parsed),
    }
    .map_err(|m| (502, m))?;
    Ok(ChatResponse { content, tool_calls })
}

pub async fn validate(http: &reqwest::Client, mut req: ValidateRequest) -> Result<bool, (u16, String)> {
    req.api_key = req.api_key.trim().to_string();
    req.model = req.model.trim().to_string();
    req.base_url = req.base_url.trim().to_string();
    if req.api_key.is_empty() {
        return Err((400, "Geen API-sleutel ingesteld.".to_string()));
    }
    let base = check_base_url(&req.provider, &req.base_url).map_err(|m| (400, m))?;
    let resp = match req.provider.as_str() {
        "anthropic" => {
            let body = serde_json::json!({
                "model": if req.model.is_empty() { "claude-sonnet-4-5".to_string() } else { req.model.clone() },
                "max_tokens": 1,
                "messages": [{"role": "user", "content": "Hi"}],
            });
            http.post("https://api.anthropic.com/v1/messages")
                .header("x-api-key", &req.api_key)
                .header("anthropic-version", "2023-06-01")
                .header("Content-Type", "application/json")
                .json(&body)
                .send()
                .await
        }
        "gemini" => {
            http.get(gemini_models_url())
                .header("x-goog-api-key", &req.api_key)
                .send()
                .await
        }
        _ => {
            http.get(format!("{}/models", base.trim_end_matches('/')))
                .header("Authorization", format!("Bearer {}", req.api_key))
                .send()
                .await
        }
    }
    .map_err(|_| (502, "AI-verbinding mislukt.".to_string()))?;
    let status = resp.status().as_u16();
    if status == 401 || status == 403 {
        return Err((401, "Ongeldige API-sleutel.".to_string()));
    }
    if !(200..300).contains(&status) {
        let raw = read_body_capped(resp, MAX_AI_RESPONSE_BYTES)
            .await
            .map_err(|m| (status, m.to_string()))?;
        return Err(provider_error(&req.provider, status, &raw));
    }
    Ok(true)
}

pub async fn list_models(http: &reqwest::Client, mut req: ValidateRequest) -> Result<Vec<String>, (u16, String)> {
    req.api_key = req.api_key.trim().to_string();
    req.base_url = req.base_url.trim().to_string();
    if req.api_key.is_empty() {
        return Err((400, "Geen API-sleutel ingesteld.".to_string()));
    }
    let base = check_base_url(&req.provider, &req.base_url).map_err(|m| (400, m))?;
    let request = if req.provider == "gemini" {
        http.get(gemini_models_url()).header("x-goog-api-key", &req.api_key)
    } else if is_openai_family(&req.provider) {
        let mut request = http
            .get(format!("{}/models", base.trim_end_matches('/')))
            .header("Authorization", format!("Bearer {}", req.api_key));
        if let Some((name, value)) = opencode_session_header(req.session_id.as_deref(), &base, &[]) {
            request = request.header(name, value);
        }
        request
    } else {
        // Mirrors desktop default: only OpenAI-family and Gemini list models.
        return Ok(vec![]);
    };
    let resp = request
        .send()
        .await
        .map_err(|_| (502, "AI-verbinding mislukt.".to_string()))?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        let raw = read_body_capped(resp, MAX_AI_RESPONSE_BYTES)
            .await
            .map_err(|m| (status, m.to_string()))?;
        return Err(provider_error(&req.provider, status, &raw));
    }
    let raw = read_body_capped(resp, MAX_AI_RESPONSE_BYTES)
        .await
        .map_err(|m| (502, m.to_string()))?;
    let body: serde_json::Value =
        serde_json::from_str(&raw).map_err(|_| (502, "Kon antwoord niet lezen.".to_string()))?;
    if req.provider == "gemini" {
        return Ok(parse_gemini_models(&body));
    }
    let mut models: Vec<String> = body
        .get("data")
        .and_then(|d| d.as_array())
        .map(|arr| arr.iter().filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(|s| s.to_string())).collect())
        .unwrap_or_default();
    models.sort();
    Ok(models)
}

// ─── Streaming (SSE pass-through for the OpenAI family) ────────────────────
// Unified browser protocol: `text` events carry deltas, a final `done` event
// carries the assembled `{content, toolCalls}`. Anything else falls back to
// the single-shot path wrapped in the same events, so the frontend only ever
// speaks one protocol.

/// Split complete SSE frames (`\n\n`-separated) off the front of `buf`.
/// Returns the `data:` payloads; the remainder stays buffered for the next
/// chunk (provider chunks can split mid-line).
pub fn split_sse_frames(buf: &mut String) -> Vec<String> {
    let mut out = Vec::new();
    while let Some(pos) = buf.find("\n\n") {
        let frame: String = buf.drain(..pos + 2).collect();
        let mut data: Vec<&str> = Vec::new();
        for line in frame.lines() {
            if let Some(payload) = line.strip_prefix("data:") {
                data.push(payload.trim_start());
            }
            // `event:`/`id:`/`:comment` lines carry no payload for us.
        }
        if !data.is_empty() {
            out.push(data.join("\n"));
        }
    }
    out
}

/// One tool call being assembled from stream deltas, keyed by `index`.
#[derive(Default)]
struct PendingToolCall {
    id: String,
    name: String,
    arguments: String,
}

/// Feed one provider SSE `data:` payload into the assembly. Returns the text
/// delta to forward (if any). `[DONE]` and unparseable frames yield nothing.
pub fn apply_openai_delta(
    payload: &str,
    content: &mut String,
    calls: &mut std::collections::BTreeMap<u32, PendingToolCall>,
) -> Option<String> {
    if payload.trim() == "[DONE]" {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(payload).ok()?;
    let delta = v
        .get("choices")?
        .as_array()?
        .first()?
        .get("delta")?;
    let mut text = String::new();
    if let Some(t) = delta.get("content").and_then(|c| c.as_str()) {
        if !t.is_empty() {
            content.push_str(t);
            text.push_str(t);
        }
    }
    if let Some(tcs) = delta.get("tool_calls").and_then(|t| t.as_array()) {
        for (pos, tc) in tcs.iter().enumerate() {
            let idx = tc
                .get("index")
                .and_then(|i| i.as_u64())
                .unwrap_or(pos as u64) as u32;
            let incoming_id = tc
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            // A delta for an already-named index that carries a *different*
            // non-empty id starts a new call instead of appending: some
            // providers reuse `index` across parallel calls, and appending
            // would concatenate two argument streams into invalid JSON.
            let key = match calls.get(&idx) {
                Some(existing)
                    if !existing.id.is_empty()
                        && !incoming_id.is_empty()
                        && existing.id != incoming_id =>
                {
                    let mut free = calls.keys().max().map(|m| m + 1).unwrap_or(0);
                    while calls.contains_key(&free) {
                        free += 1;
                    }
                    free
                }
                _ => idx,
            };
            let entry = calls.entry(key).or_default();
            if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                if !id.is_empty() && entry.id.is_empty() {
                    entry.id = id.to_string();
                }
            }
            if let Some(name) = tc
                .get("function")
                .and_then(|f| f.get("name"))
                .and_then(|v| v.as_str())
            {
                if !name.is_empty() && entry.name.is_empty() {
                    entry.name = name.to_string();
                }
            }
            if let Some(args) = tc
                .get("function")
                .and_then(|f| f.get("arguments"))
                .and_then(|v| v.as_str())
            {
                entry.arguments.push_str(args);
            }
        }
    }
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn assemble_tool_calls(calls: std::collections::BTreeMap<u32, PendingToolCall>) -> Vec<ToolCallOut> {
    let mut used: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut counter: u32 = 0;
    let mut out = Vec::new();
    for (_, c) in calls {
        // Nameless fragments carry no callable tool — drop them.
        if c.name.is_empty() {
            continue;
        }
        let id = if c.id.is_empty() || used.contains(&c.id) {
            fresh_call_id(&used, &mut counter)
        } else {
            c.id
        };
        used.insert(id.clone());
        // Empty argument streams mean `{}`; unparseable streams stay a
        // string so the loop reports bad arguments instead of a null call.
        let arguments = if c.arguments.trim().is_empty() {
            serde_json::Value::Object(serde_json::Map::new())
        } else {
            serde_json::from_str(&c.arguments)
                .unwrap_or_else(|_| serde_json::Value::String(c.arguments.clone()))
        };
        out.push(ToolCallOut {
            id,
            name: c.name,
            arguments,
            thought_signature: None,
        });
    }
    out
}

fn sse_data(event: &str, json: &str) -> axum::response::sse::Event {
    axum::response::sse::Event::default()
        .event(event)
        .data(json)
}

/// Stream one chat turn to the browser. OpenAI-family providers stream
/// natively; Anthropic/Gemini fall back to a single-shot call wrapped in
/// the same events. Upstream HTTP errors surface as JSON errors before any
/// event, exactly like the non-streaming path.
pub async fn chat_stream(
    http: &reqwest::Client,
    mut req: ChatRequest,
) -> Result<
    axum::response::sse::Sse<
        axum::response::sse::KeepAliveStream<
            Pin<
                Box<
                    dyn futures_core::Stream<
                            Item = Result<
                                axum::response::sse::Event,
                                std::convert::Infallible,
                            >,
                        > + Send,
                >,
            >,
        >,
    >,
    (u16, String),
> {
    req.api_key = req.api_key.trim().to_string();
    req.model = req.model.trim().to_string();
    req.base_url = req.base_url.trim().to_string();
    if req.api_key.is_empty() {
        return Err((400, "Geen API-sleutel ingesteld.".to_string()));
    }
    if req.model.is_empty() {
        return Err((400, "Geen model gekozen.".to_string()));
    }

    if !is_openai_family(&req.provider) {
        // No native SSE path here: run single-shot, wrap in events.
        return match chat(http, req).await {
            Ok(out) => {
                let text = serde_json::to_string(&serde_json::json!({ "delta": out.content }))
                    .unwrap_or_default();
                let done = serde_json::to_string(&serde_json::json!({
                    "content": out.content, "toolCalls": out.tool_calls
                }))
                .unwrap_or_default();
                let stream = async_stream::stream! {
                    yield Ok(sse_data("text", &text));
                    yield Ok(sse_data("done", &done));
                };
                Ok(axum::response::sse::Sse::new(
                    Box::pin(stream)
                        as Pin<
                            Box<
                                dyn futures_core::Stream<
                                        Item = Result<
                                            axum::response::sse::Event,
                                            std::convert::Infallible,
                                        >,
                                    > + Send,
                            >,
                        >,
                )
                .keep_alive(axum::response::sse::KeepAlive::default()))
            }
            Err(e) => Err(e),
        };
    }

    let base = check_base_url(&req.provider, &req.base_url).map_err(|m| (400, m))?;
    let session = opencode_session_header(req.session_id.as_deref(), &base, &req.messages);
    let body = openai_body(&req, &base, true).map_err(|m| (413, m))?;
    let url = format!("{}/chat/completions", base.trim_end_matches('/'));
    let mut request = http
        .post(&url)
        .header("Authorization", format!("Bearer {}", req.api_key))
        .header("Content-Type", "application/json")
        .header("Accept", "text/event-stream");
    if let Some((name, value)) = &session {
        request = request.header(*name, value);
    }
    let mut resp = request
        .json(&body)
        .send()
        .await
        .map_err(|_| (502, "AI-verbinding mislukt.".to_string()))?;
    let status = resp.status().as_u16();
    if status < 200 || status >= 300 {
        let raw = read_body_capped(resp, MAX_AI_RESPONSE_BYTES)
            .await
            .map_err(|m| (status, m.to_string()))?;
        eprintln!(
            "ai proxy: {} -> HTTP {} shape={:?}",
            req.provider,
            status,
            history_shape(&req.messages)
        );
        return Err(provider_error(&req.provider, status, &raw));
    }

    let stream = async_stream::stream! {
        let mut buf = String::new();
        let mut content = String::new();
        let mut calls: std::collections::BTreeMap<u32, PendingToolCall> = std::collections::BTreeMap::new();
        loop {
            match resp.chunk().await {
                Err(_) => {
                    let msg = serde_json::to_string(
                        &serde_json::json!({ "message": "AI-verbinding verbroken." }),
                    )
                    .unwrap_or_default();
                    yield Ok(sse_data("error", &msg));
                    break;
                }
                Ok(None) => break,
                Ok(Some(bytes)) => {
                    buf.push_str(&String::from_utf8_lossy(&bytes).replace("\r\n", "\n"));
                }
            }
            for payload in split_sse_frames(&mut buf) {
                if let Some(delta) = apply_openai_delta(&payload, &mut content, &mut calls) {
                    let msg = serde_json::to_string(&serde_json::json!({ "delta": delta }))
                        .unwrap_or_default();
                    yield Ok(sse_data("text", &msg));
                }
            }
        }
        let tool_calls = assemble_tool_calls(calls);
        let done = serde_json::to_string(&serde_json::json!({
            "content": content,
            "toolCalls": tool_calls,
        }))
        .unwrap_or_default();
        yield Ok(sse_data("done", &done));
    };
    Ok(
        axum::response::sse::Sse::new(
            Box::pin(stream)
                as Pin<
                    Box<
                        dyn futures_core::Stream<
                                Item = Result<axum::response::sse::Event, std::convert::Infallible>,
                            > + Send,
                    >,
                >,
        )
        .keep_alive(axum::response::sse::KeepAlive::default()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_accepts_snake_case_tool_keys() {
        // The web loop replays assistant tool calls the same way the
        // desktop AiMessage serializes (snake_case); the camelCase proxy
        // contract must accept both spellings or strict providers
        // (Mistral) reject the turn.
        let body: ChatRequest = serde_json::from_value(serde_json::json!({
            "provider": "mistral",
            "model": "mistral-small-latest",
            "apiKey": "x",
            "messages": [
                {"role": "user", "content": "hoe laat is het?"},
                {"role": "assistant", "content": "",
                 "tool_calls": [{"id": "c1", "name": "get_current_time", "args": {}}]},
                {"role": "tool", "content": "{...}", "tool_call_id": "c1",
                 "name": "get_current_time"}
            ],
            "stream": true
        }))
        .expect("history must deserialize");
        let assistant = &body.messages[1];
        let tcs = assistant.tool_calls.as_ref().expect("tool_calls kept");
        assert_eq!(tcs.len(), 1);
        assert_eq!(tcs[0].id, "c1");
        let tool = &body.messages[2];
        assert_eq!(tool.tool_call_id.as_deref(), Some("c1"));
        // And the replayed calls reach the provider payload intact.
        let out = openai_messages(&body.messages);
        assert!(out[1].get("tool_calls").is_some());
        assert_eq!(out[2].get("tool_call_id").unwrap(), "c1");
    }

    #[test]
    fn sse_frames_split_on_blank_lines_and_keep_remainder() {
        let mut buf = "data: {\"a\":1}\n\ndata: {\"b\":2".to_string();
        let frames = split_sse_frames(&mut buf);
        assert_eq!(frames, vec!["{\"a\":1}"]);
        assert_eq!(buf, "data: {\"b\":2");
        buf.push_str("}\n\n");
        let frames = split_sse_frames(&mut buf);
        assert_eq!(frames, vec!["{\"b\":2}"]);
        assert!(buf.is_empty());
    }

    #[test]
    fn sse_frames_ignore_comments_and_join_data_lines() {
        let mut buf = ": ping\n\ndata: line1\ndata: line2\n\n".to_string();
        let frames = split_sse_frames(&mut buf);
        assert_eq!(frames, vec!["line1\nline2"]);
    }

    #[test]
    fn delta_assembly_concatenates_text_and_tool_args() {
        let mut content = String::new();
        let mut calls = std::collections::BTreeMap::new();
        let d1 = r#"{"choices":[{"delta":{"content":"Hallo","tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_grades","arguments":"{\"to"}}]}}]}"#;
        let d2 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"p\":5}"}}]}}]}"#;
        assert_eq!(
            apply_openai_delta(d1, &mut content, &mut calls),
            Some("Hallo".to_string())
        );
        assert_eq!(apply_openai_delta(d2, &mut content, &mut calls), None);
        assert_eq!(content, "Hallo");
        assert_eq!(apply_openai_delta("[DONE]", &mut content, &mut calls), None);
        assert_eq!(apply_openai_delta("not json", &mut content, &mut calls), None);
        let assembled = assemble_tool_calls(calls);
        assert_eq!(assembled.len(), 1);
        assert_eq!(assembled[0].id, "call_1");
        assert_eq!(assembled[0].name, "get_grades");
        assert_eq!(assembled[0].arguments, serde_json::json!({"top": 5}));
    }

    #[test]
    fn openai_tool_message_roundtrip() {
        let msgs = vec![
            AiMessageIn {
                role: "user".into(),
                content: "hi".into(),
                tool_call_id: None,
                name: None,
                tool_calls: None,
            },
            AiMessageIn {
                role: "assistant".into(),
                content: "".into(),
                tool_call_id: None,
                name: None,
                tool_calls: Some(vec![ToolCallIn {
                    id: "call_1".into(),
                    name: "get_grades".into(),
                    arguments: serde_json::json!({"top": 5}),
                    thought_signature: None,
                }]),
            },
            AiMessageIn {
                role: "tool".into(),
                content: "{\"items\":[]}".into(),
                tool_call_id: Some("call_1".into()),
                name: Some("get_grades".into()),
                tool_calls: None,
            },
        ];
        let wire = openai_messages(&msgs);
        assert_eq!(wire[2]["tool_call_id"], "call_1");
        assert_eq!(wire[1]["tool_calls"][0]["function"]["name"], "get_grades");
        // Arguments serialize as a JSON *string* on the OpenAI wire.
        assert_eq!(wire[1]["tool_calls"][0]["function"]["arguments"], "{\"top\":5}");
    }

    #[test]
    fn sanitiser_drops_empty_assistant_without_calls() {
        let msgs = vec![
            AiMessageIn {
                role: "user".into(),
                content: "hi".into(),
                tool_call_id: None,
                name: None,
                tool_calls: None,
            },
            AiMessageIn {
                role: "assistant".into(),
                content: "   ".into(),
                tool_call_id: None,
                name: None,
                tool_calls: None,
            },
            AiMessageIn {
                role: "assistant".into(),
                content: "".into(),
                tool_call_id: None,
                name: None,
                tool_calls: Some(vec![]),
            },
        ];
        let wire = openai_messages(&msgs);
        assert_eq!(wire.len(), 1);
        assert_eq!(wire[0]["role"], "user");
    }

    #[test]
    fn sanitiser_keeps_empty_content_with_tool_calls_but_omits_empty_array() {
        // The existing replay contract: content "" + calls must keep working.
        let msgs = vec![AiMessageIn {
            role: "assistant".into(),
            content: "".into(),
            tool_call_id: None,
            name: None,
            tool_calls: Some(vec![ToolCallIn {
                id: "c1".into(),
                name: "get_grades".into(),
                arguments: serde_json::json!({}),
                thought_signature: None,
            }]),
        }];
        let wire = openai_messages(&msgs);
        assert_eq!(wire.len(), 1);
        assert!(wire[0].get("tool_calls").is_some());

        // ...while an assistant whose only calls have empty names loses them
        // (and the empty content with them), and no empty array is sent.
        let msgs = vec![AiMessageIn {
            role: "assistant".into(),
            content: "denk".into(),
            tool_call_id: None,
            name: None,
            tool_calls: Some(vec![ToolCallIn {
                id: "c2".into(),
                name: "".into(),
                arguments: serde_json::json!({}),
                thought_signature: None,
            }]),
        }];
        let wire = openai_messages(&msgs);
        assert_eq!(wire.len(), 1);
        assert!(wire[0].get("tool_calls").is_none());
        assert_eq!(wire[0]["content"], "denk");
    }

    #[test]
    fn sanitiser_uniques_ids_and_relinks_tool_messages() {
        let msgs = vec![
            AiMessageIn {
                role: "assistant".into(),
                content: "".into(),
                tool_call_id: None,
                name: None,
                tool_calls: Some(vec![
                    ToolCallIn {
                        id: "c1".into(),
                        name: "get_grades".into(),
                        arguments: serde_json::json!({}),
                        thought_signature: None,
                    },
                    ToolCallIn {
                        id: "c1".into(),
                        name: "get_calendar_events".into(),
                        arguments: serde_json::json!({}),
                        thought_signature: None,
                    },
                    ToolCallIn {
                        id: "".into(),
                        name: "get_messages".into(),
                        arguments: serde_json::json!({}),
                        thought_signature: None,
                    },
                ]),
            },
            AiMessageIn {
                role: "tool".into(),
                content: "{}".into(),
                tool_call_id: Some("c1".into()),
                name: Some("get_grades".into()),
                tool_calls: None,
            },
            AiMessageIn {
                role: "tool".into(),
                content: "{}".into(),
                tool_call_id: Some("".into()),
                name: Some("get_messages".into()),
                tool_calls: None,
            },
            AiMessageIn {
                role: "tool".into(),
                content: "{}".into(),
                tool_call_id: Some("orphan".into()),
                name: Some("nope".into()),
                tool_calls: None,
            },
        ];
        let wire = openai_messages(&msgs);
        // Assistant + first tool + relinked empty-id tool; orphan dropped.
        assert_eq!(wire.len(), 3);
        let ids: Vec<&str> = wire[0]["tool_calls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tc| tc["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids[0], "c1");
        assert_ne!(ids[1], "c1");
        assert_ne!(ids[1], ids[2]);
        assert!(ids[1].starts_with("call_"));
        assert!(ids[2].starts_with("call_"));
        // The matching tool_call_ids stayed consistent with the calls.
        assert_eq!(wire[1]["tool_call_id"], ids[0]);
        assert_eq!(wire[2]["tool_call_id"], ids[2]);
    }

    #[test]
    fn history_shape_lists_roles_only() {
        let msgs = vec![
            AiMessageIn {
                role: "system".into(),
                content: "secret prompt".into(),
                tool_call_id: None,
                name: None,
                tool_calls: None,
            },
            AiMessageIn {
                role: "user".into(),
                content: "secret vraag".into(),
                tool_call_id: None,
                name: None,
                tool_calls: None,
            },
            AiMessageIn {
                role: "assistant".into(),
                content: "".into(),
                tool_call_id: None,
                name: None,
                tool_calls: Some(vec![ToolCallIn {
                    id: "c1".into(),
                    name: "t".into(),
                    arguments: serde_json::json!({}),
                    thought_signature: None,
                }]),
            },
            AiMessageIn {
                role: "tool".into(),
                content: "secret result".into(),
                tool_call_id: Some("c1".into()),
                name: Some("t".into()),
                tool_calls: None,
            },
            AiMessageIn {
                role: "assistant".into(),
                content: "antwoord".into(),
                tool_call_id: None,
                name: None,
                tool_calls: None,
            },
        ];
        let shape = history_shape(&msgs);
        assert_eq!(
            shape,
            vec!["system", "user", "assistant(c0,t1)", "tool", "assistant(c1,t0)"]
        );
        let flat = shape.join(",");
        assert!(!flat.contains("secret"));
    }

    #[test]
    fn provider_error_keeps_type_and_code_without_raw_text() {
        let raw = r#"{"object":"error","message":"Assistant message must have either content or tool_calls, but not none.","type":"invalid_request_assistant_message","code":"3240"}"#;
        let (status, msg) = provider_error("mistral", 400, raw);
        assert_eq!(status, 400);
        // The client taxonomy reads the machine suffix, never the provider
        // body (which can echo user content).
        assert!(msg.contains("invalid_request_assistant_message"));
        assert!(msg.contains("3240"));
        assert!(!msg.contains("Assistant message must have either content"));
        assert_eq!(
            classify_error_kind(&format!("HTTP {status} {msg}")),
            "invalid_assistant_message"
        );
    }

    #[test]
    fn provider_error_splits_daily_and_window_limits() {
        // TPD → daily stop message (no auto-retry), with Google's status.
        let tpd = r#"{"error":{"code":429,"message":"Rate limit reached on tokens per day (TPD): Limit 100000, Used 99000. Please try again in 6h12m.","status":"RESOURCE_EXHAUSTED"}}"#;
        let (status, msg) = provider_error("gemini", 429, tpd);
        assert_eq!(status, 429);
        assert_eq!(
            msg,
            format!("{RATE_LIMIT_DAILY_MESSAGE} (type=RESOURCE_EXHAUSTED, code=429)")
        );

        // A short TPM wait stays retryable: no stop message.
        let tpm = r#"{"error":{"message":"Rate limit reached on tokens per minute (TPM): Limit 8000, Used 7900. Please try again in 850ms."}}"#;
        let (_, msg) = provider_error("openai_compatible", 429, tpm);
        assert!(msg.contains("te veel verzoeken"));
        assert!(!msg.contains(RATE_LIMIT_DAILY_MESSAGE));
        assert!(!msg.contains(RATE_LIMIT_WINDOW_MESSAGE));

        // A long TPM wait blocks the chat instead of sleeping for minutes.
        let long = r#"{"error":{"message":"Rate limit reached on tokens per minute (TPM): Limit 8000, Used 9000. Please try again in 2m."}}"#;
        let (_, msg) = provider_error("openai_compatible", 429, long);
        assert!(msg.starts_with(RATE_LIMIT_WINDOW_MESSAGE));
    }

    #[test]
    fn provider_error_classifies_token_limit_missing_session_and_rejection() {
        // Groq gpt-oss 413 → token limit (one trim in the loop, no retry).
        let (status, msg) = provider_error(
            "openai_compatible",
            413,
            r#"{"error":{"message":"Request too large for model openai/gpt-oss-120b","type":"request_too_large"}}"#,
        );
        assert_eq!(status, 413);
        assert!(msg.starts_with(TOKEN_LIMIT_MESSAGE));
        assert!(msg.contains("type=request_too_large"));
        assert_eq!(
            classify_error_kind(&format!("HTTP {status} {msg}")),
            "token_limit"
        );

        // A 400 that only means "too big" is surfaced as 413 so the browser
        // trims once instead of treating it as a provider rejection.
        let (status, msg) = provider_error(
            "openai",
            400,
            r#"{"error":{"message":"This model's maximum context length is 128000 tokens"}}"#,
        );
        assert_eq!(status, 413);
        assert!(msg.starts_with(TOKEN_LIMIT_MESSAGE));

        // OpenCode missing session: Dutch message + the marker TS matches.
        let (status, msg) = provider_error(
            "openai_compatible",
            400,
            r#"{"error":{"message":"MissingSessionID: Request is missing x-opencode-session"}}"#,
        );
        assert_eq!(status, 400);
        assert!(msg.starts_with(MISSING_SESSION_MESSAGE));
        assert!(msg.contains("(missing session id)"));
        assert_eq!(
            classify_error_kind(&format!("HTTP {status} {msg}")),
            "missing_session"
        );

        // Generic 400 → provider rejection; thought_signature and v1 function
        // calling land here too (both are 400s).
        let (status, msg) = provider_error(
            "gemini",
            400,
            r#"{"error":{"code":400,"message":"Function call is missing a thought_signature","status":"INVALID_ARGUMENT"}}"#,
        );
        assert_eq!(status, 400);
        assert!(msg.starts_with(PROVIDER_REJECTED_MESSAGE));
        assert!(msg.contains("type=INVALID_ARGUMENT"));
        assert_eq!(
            classify_error_kind(&format!("HTTP {status} {msg}")),
            "provider_rejected"
        );
    }

    #[test]
    fn root_array_google_error_yields_status_suffix() {
        // Google sometimes wraps the error object in a root array.
        let raw = r#"[{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}]"#;
        assert_eq!(
            extract_error_type(raw),
            Some(("RESOURCE_EXHAUSTED".to_string(), "429".to_string()))
        );
        let (status, msg) = provider_error("gemini", 429, raw);
        assert_eq!(status, 429);
        assert!(msg.contains("type=RESOURCE_EXHAUSTED"));
        assert!(!msg.contains("You exceeded your current quota"));
        assert_eq!(
            classify_error_kind(&format!("HTTP {status} {msg}")),
            "rate_limited"
        );
    }

    #[derive(serde::Deserialize)]
    struct ErrorCase {
        name: String,
        text: String,
        kind: String,
    }

    #[derive(serde::Deserialize)]
    struct ErrorCases {
        cases: Vec<ErrorCase>,
    }

    #[test]
    fn shared_error_cases_classify_identically() {
        // Same fixture the TS classifier and the native Rust loop run.
        let cases: ErrorCases =
            serde_json::from_str(include_str!("../../../shared/ai-spec/error-cases.json"))
                .expect("error-cases.json must parse");
        for case in cases.cases {
            assert_eq!(
                classify_error_kind(&case.text),
                case.kind,
                "{}: {}",
                case.name,
                case.text
            );
        }
    }

    #[derive(serde::Deserialize)]
    struct RateCaseExpected {
        kind: String,
        limit: Option<u64>,
        used: Option<u64>,
        requested: Option<u64>,
        #[serde(rename = "waitMs")]
        wait_ms: Option<u64>,
    }

    #[derive(serde::Deserialize)]
    struct RateCase {
        name: String,
        text: String,
        expected: RateCaseExpected,
    }

    #[derive(serde::Deserialize)]
    struct RateCases {
        cases: Vec<RateCase>,
    }

    #[test]
    fn shared_rate_limit_cases_parse_identically() {
        let cases: RateCases = serde_json::from_str(include_str!(
            "../../../shared/ai-spec/rate-limit-cases.json"
        ))
        .expect("rate-limit-cases.json must parse");
        for case in cases.cases {
            let got =
                parse_rate_limit(&case.text).unwrap_or_else(|| panic!("{}: no parse", case.name));
            assert_eq!(got.kind, case.expected.kind, "{}: kind", case.name);
            assert_eq!(got.limit, case.expected.limit, "{}: limit", case.name);
            assert_eq!(got.used, case.expected.used, "{}: used", case.name);
            assert_eq!(
                got.requested, case.expected.requested,
                "{}: requested",
                case.name
            );
            assert_eq!(got.wait_ms, case.expected.wait_ms, "{}: waitMs", case.name);
        }
    }

    #[test]
    fn delta_with_new_id_starts_new_entry() {
        // Hypothesis (b) mechanism: parallel calls sharing one index with
        // distinct ids must not have their arguments concatenated.
        let mut content = String::new();
        let mut calls = std::collections::BTreeMap::new();
        let d1 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"get_grades","arguments":"{\"to"}}]}}]}"#;
        let d2 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_b","function":{"name":"get_messages","arguments":"{\"fo"}}]}}]}"#;
        let d3 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"p\":5}"}}]}}]}"#;
        let d4 = r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"o\":\"x\"}"}}]}}]}"#;
        assert_eq!(apply_openai_delta(d1, &mut content, &mut calls), None);
        assert_eq!(apply_openai_delta(d2, &mut content, &mut calls), None);
        assert_eq!(apply_openai_delta(d3, &mut content, &mut calls), None);
        assert_eq!(apply_openai_delta(d4, &mut content, &mut calls), None);
        let assembled = assemble_tool_calls(calls);
        assert_eq!(assembled.len(), 2);
        assert_eq!(assembled[0].id, "call_a");
        assert_eq!(assembled[0].name, "get_grades");
        assert_eq!(assembled[0].arguments, serde_json::json!({"top": 5}));
        assert_eq!(assembled[1].id, "call_b");
        assert_eq!(assembled[1].name, "get_messages");
        assert_eq!(assembled[1].arguments, serde_json::json!({"foo": "x"}));
    }

    #[test]
    fn assemble_uniques_ids_and_reports_bad_args() {
        let mut calls = std::collections::BTreeMap::new();
        calls.insert(
            0,
            PendingToolCall {
                id: "".to_string(),
                name: "get_grades".to_string(),
                arguments: "".to_string(),
            },
        );
        calls.insert(
            1,
            PendingToolCall {
                id: "".to_string(),
                name: "get_messages".to_string(),
                arguments: "{oops".to_string(),
            },
        );
        calls.insert(
            2,
            PendingToolCall {
                id: "x".to_string(),
                name: "".to_string(),
                arguments: "{}".to_string(),
            },
        );
        let assembled = assemble_tool_calls(calls);
        // Nameless entry dropped; empty args become {}; junk stays a string.
        assert_eq!(assembled.len(), 2);
        assert_ne!(assembled[0].id, assembled[1].id);
        assert!(assembled[0].id.starts_with("call_"));
        assert_eq!(assembled[0].arguments, serde_json::json!({}));
        assert_eq!(assembled[1].arguments, serde_json::Value::String("{oops".to_string()));
    }

    #[test]
    fn parse_openai_choice_with_tools() {
        let body = serde_json::json!({
            "choices": [{
                "message": {
                    "content": "",
                    "tool_calls": [{
                        "id": "call_9",
                        "type": "function",
                        "function": {"name": "get_calendar_events", "arguments": "{\"start\":\"2026-09-14\"}"}
                    }]
                }
            }]
        });
        let (content, tcs) = parse_openai_response(&body).unwrap();
        assert_eq!(content, "");
        assert_eq!(tcs.len(), 1);
        assert_eq!(tcs[0].name, "get_calendar_events");
        assert_eq!(tcs[0].arguments["start"], "2026-09-14");
    }

    #[test]
    fn anthropic_blocks_roundtrip() {
        let msgs = vec![AiMessageIn {
            role: "assistant".into(),
            content: "even kijken".into(),
            tool_call_id: None,
            name: None,
            tool_calls: Some(vec![ToolCallIn {
                id: "toolu_1".into(),
                name: "get_grades".into(),
                arguments: serde_json::json!({}),
                thought_signature: None,
            }]),
        }];
        let (system, rest) = anthropic_messages(&msgs);
        assert_eq!(system, "");
        assert_eq!(rest[0]["content"][0]["type"], "text");
        assert_eq!(rest[0]["content"][1]["type"], "tool_use");
        let resp = serde_json::json!({
            "content": [
                {"type": "text", "text": "hier zijn ze"},
                {"type": "tool_use", "id": "toolu_2", "name": "get_absences", "input": {"start": "x"}}
            ]
        });
        let (text, tcs) = parse_anthropic_response(&resp).unwrap();
        assert_eq!(text, "hier zijn ze");
        assert_eq!(tcs[0].id, "toolu_2");
        assert_eq!(tcs[0].arguments["start"], "x");
    }

    #[test]
    fn gemini_parts_roundtrip() {
        let msgs = vec![AiMessageIn {
            role: "tool".into(),
            content: "{\"ok\":true}".into(),
            tool_call_id: Some("gemini-call-1".into()),
            name: Some("get_grades".into()),
            tool_calls: None,
        }];
        let (system, contents) = gemini_contents(&msgs);
        assert!(system.is_empty());
        assert_eq!(contents[0]["parts"][0]["functionResponse"]["name"], "get_grades");
        let resp = serde_json::json!({
            "candidates": [{
                "content": {
                    "parts": [
                        {"text": "antwoord"},
                        {"functionCall": {"name": "get_calendar_events", "args": {"start": "y"}}}
                    ]
                }
            }]
        });
        let (text, tcs) = parse_gemini_response(&resp).unwrap();
        assert_eq!(text, "antwoord");
        assert_eq!(tcs[0].name, "get_calendar_events");
        assert!(tcs[0].id.starts_with("gemini-call-"));
    }

    #[test]
    fn gemini_urls_use_v1beta_and_strip_model_prefix() {
        assert_eq!(
            gemini_generate_url("gemini-2.5-flash"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(
            gemini_generate_url("models/gemini-3-pro"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:generateContent"
        );
        assert!(gemini_generate_url("x").contains("/v1beta/"));
        assert!(!gemini_generate_url("x").contains("/v1/"));
        assert_eq!(
            gemini_models_url(),
            "https://generativelanguage.googleapis.com/v1beta/models"
        );
    }

    #[test]
    fn gemini_model_list_filters_generate_content_sorts_and_strips_prefix() {
        let body = serde_json::json!({
            "models": [
                {"name": "models/gemini-3-pro", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/text-embedding-004", "supportedGenerationMethods": ["embedContent"]},
                {"name": "models/gemini-2.5-flash", "supportedGenerationMethods": ["generateContent", "countTokens"]},
                {"name": "models/no-methods"}
            ]
        });
        assert_eq!(
            parse_gemini_models(&body),
            vec!["gemini-2.5-flash".to_string(), "gemini-3-pro".to_string()]
        );
        assert!(parse_gemini_models(&serde_json::json!({})).is_empty());
    }

    #[test]
    fn gemini_thought_signature_roundtrip() {
        // The assistant replay echoes the signature verbatim.
        let msgs = vec![AiMessageIn {
            role: "assistant".into(),
            content: "".into(),
            tool_call_id: None,
            name: None,
            tool_calls: Some(vec![ToolCallIn {
                id: "gemini-call-1".into(),
                name: "get_grades".into(),
                arguments: serde_json::json!({"year": 2026}),
                thought_signature: Some("sig-abc".into()),
            }]),
        }];
        let (_, contents) = gemini_contents(&msgs);
        assert_eq!(
            contents[0]["parts"][0]["functionCall"]["name"],
            "get_grades"
        );
        assert_eq!(contents[0]["parts"][0]["thoughtSignature"], "sig-abc");

        // The response parser keeps it and forwards `thoughtSignature` to the
        // browser loop (which keys on the camelCase name).
        let body = serde_json::json!({
            "candidates": [{"content": {"parts": [{
                "functionCall": {"name": "get_grades", "args": {"year": 2026}},
                "thoughtSignature": "sig-xyz"
            }]}}]
        });
        let (content, calls) = parse_gemini_response(&body).unwrap();
        assert_eq!(content, "");
        assert_eq!(calls[0].thought_signature.as_deref(), Some("sig-xyz"));
        let json = serde_json::to_value(&calls[0]).unwrap();
        assert_eq!(json["thoughtSignature"], "sig-xyz");

        // Other providers (and the stream assembler) omit the field entirely.
        let json = serde_json::to_value(ToolCallOut {
            id: "c".into(),
            name: "n".into(),
            arguments: serde_json::json!({}),
            thought_signature: None,
        })
        .unwrap();
        assert!(json.get("thoughtSignature").is_none());
    }

    #[test]
    fn history_accepts_camel_thought_signature() {
        let body: ChatRequest = serde_json::from_value(serde_json::json!({
            "provider": "gemini",
            "model": "gemini-3-pro",
            "apiKey": "x",
            "messages": [
                {"role": "assistant", "content": "", "tool_calls": [{
                    "id": "gemini-call-1",
                    "name": "get_grades",
                    "args": {},
                    "thoughtSignature": "sig-1"
                }]}
            ]
        }))
        .expect("history must deserialize");
        let tcs = body.messages[0].tool_calls.as_ref().unwrap();
        assert_eq!(tcs[0].thought_signature.as_deref(), Some("sig-1"));
    }

    #[test]
    fn opencode_session_header_is_scoped_and_stable() {
        let msgs = vec![AiMessageIn {
            role: "user".into(),
            content: "hoi".into(),
            tool_call_id: None,
            name: None,
            tool_calls: None,
        }];
        let (name, id) =
            opencode_session_header(Some("ses_chat_123"), "https://opencode.ai/zen/v1", &msgs)
                .expect("opencode header");
        assert_eq!(name, "x-opencode-session");
        assert_eq!(id, "ses_chat_123");

        // Subdomains are OpenCode too; lookalikes are not.
        assert!(
            opencode_session_header(None, "https://api.opencode.ai/v1", &msgs).is_some()
        );
        assert!(
            opencode_session_header(Some("ses_x"), "https://api.openai.com/v1", &msgs).is_none()
        );
        assert!(
            opencode_session_header(Some("ses_x"), "https://notopencode.ai/v1", &msgs).is_none()
        );
        assert!(opencode_session_header(
            Some("ses_x"),
            "https://opencode.ai.evil.example/v1",
            &msgs
        )
        .is_none());

        // No chat id → deterministic fallback (same turn reuses the session).
        let (_, fallback) =
            opencode_session_header(None, "https://opencode.ai/zen/v1", &msgs).unwrap();
        assert!(fallback.starts_with("ses_"));
        assert_eq!(fallback.len(), 36);
        assert!(fallback[4..].chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(
            fallback,
            opencode_session_header(Some("  "), "https://opencode.ai/zen/v1", &msgs)
                .unwrap()
                .1,
            "empty chatId falls back to the same deterministic id"
        );
        let other = vec![AiMessageIn {
            role: "user".into(),
            content: "andere vraag".into(),
            tool_call_id: None,
            name: None,
            tool_calls: None,
        }];
        assert_ne!(
            fallback,
            opencode_session_header(None, "https://opencode.ai/zen/v1", &other)
                .unwrap()
                .1
        );
    }

    #[test]
    fn session_header_value_is_sanitized_bounded_and_never_empty() {
        assert_eq!(
            sanitize_header_value("  ses_abc123  ").as_deref(),
            Some("ses_abc123")
        );
        assert_eq!(sanitize_header_value(""), None);
        assert_eq!(sanitize_header_value(" \t "), None);
        // CR/LF/control bytes can never inject a header.
        assert_eq!(
            sanitize_header_value("ses_ok\r\nX-Evil: 1").as_deref(),
            Some("ses_okX-Evil: 1")
        );
        assert_eq!(
            sanitize_header_value("ses_o\u{0}k").as_deref(),
            Some("ses_ok")
        );
        // Max 128 chars.
        let long = "a".repeat(500);
        assert_eq!(sanitize_header_value(&long).unwrap().len(), 128);
    }

    #[test]
    fn chat_request_accepts_frontend_chat_id_and_input_target() {
        let req: ChatRequest = serde_json::from_value(serde_json::json!({
            "provider": "openai_compatible",
            "baseUrl": "https://opencode.ai/zen/v1",
            "model": "m",
            "apiKey": "k",
            "messages": [],
            "tools": [],
            "chatId": "chat-1",
            "inputTargetTokens": 2500
        }))
        .expect("web request must deserialize");
        assert_eq!(req.session_id.as_deref(), Some("chat-1"));
        assert_eq!(req.input_target_tokens, Some(2500));
        // Old clients without the new fields still deserialize.
        let req: ChatRequest = serde_json::from_value(serde_json::json!({
            "provider": "openai", "model": "m", "apiKey": "k", "messages": []
        }))
        .unwrap();
        assert!(req.session_id.is_none());
        assert!(req.input_target_tokens.is_none());
    }

    fn groq_request(model: &str, input_target: Option<u32>) -> ChatRequest {
        let mut messages = vec![serde_json::json!({"role": "system", "content": "s"})];
        for i in 0..20 {
            messages.push(serde_json::json!({
                "role": "user",
                "content": format!("{i} {}", "x".repeat(4000))
            }));
        }
        messages.push(serde_json::json!({"role": "user", "content": "laatste vraag"}));
        serde_json::from_value(serde_json::json!({
            "provider": "openai_compatible",
            "baseUrl": "https://api.groq.com/openai/v1",
            "model": model,
            "apiKey": "k",
            "messages": messages,
            "tools": [{
                "name": "get_grades",
                "description": "d",
                "parameters": {"type": "object", "properties": {}}
            }],
            "maxTokens": 8192,
            "inputTargetTokens": input_target
        }))
        .unwrap()
    }

    #[test]
    fn groq_caps_output_and_trims_to_the_input_budget() {
        let req = groq_request("openai/gpt-oss-120b", None);
        let body = openai_body(&req, "https://api.groq.com/openai/v1", false).unwrap();
        let max_tokens = body["max_tokens"].as_u64().unwrap();
        assert_eq!(max_tokens, 2048, "Groq output is capped at 2048");
        assert!(
            wire_input_tokens(&body) <= GROQ_INPUT_TOKEN_CAP - max_tokens,
            "input trimmed to the gpt-oss TPM budget"
        );
        // The newest user message (the actual question) survives trimming.
        let wire = body["messages"].as_array().unwrap();
        assert_eq!(wire.last().unwrap()["content"], "laatste vraag");
        // The wire trim runs for streaming too.
        let streamed = openai_body(&req, "https://api.groq.com/openai/v1", true).unwrap();
        assert_eq!(streamed["stream"], true);
        assert!(wire_input_tokens(&streamed) <= GROQ_INPUT_TOKEN_CAP - max_tokens);
    }

    #[test]
    fn groq_compact_request_with_max_tool_result_fits_under_8000_tokens() {
        let profiles: serde_json::Value =
            serde_json::from_str(include_str!("../../../shared/ai-spec/profiles.json"))
                .expect("profiles.json must parse");
        let lite = &profiles["profiles"]["lite"];
        let max_tokens = lite["maxTokens"].as_u64().expect("lite maxTokens") as u32;
        let tool_result_chars = lite["toolResultMaxChars"]
            .as_u64()
            .expect("lite toolResultMaxChars") as usize;
        let input_target = lite["inputTargetTokens"]
            .as_u64()
            .expect("lite inputTargetTokens") as u32;

        let prompt_md = include_str!("../../../shared/ai-spec/prompt.nl.md");
        let mut sections: std::collections::HashMap<&str, String> =
            std::collections::HashMap::new();
        let mut current: Option<&str> = None;
        for raw in prompt_md.lines() {
            let line = raw.trim();
            if let Some(name) = line
                .strip_prefix("<!-- SECTION:")
                .and_then(|s| s.strip_suffix(" -->"))
            {
                current = Some(name);
                sections.entry(name).or_default();
            } else if let Some(key) = current {
                let section = sections.entry(key).or_default();
                if !section.is_empty() {
                    section.push('\n');
                }
                section.push_str(raw);
            }
        }
        let compact_prompt = ["HEAD", "COMPACT", "TAIL_SHARED"]
            .iter()
            .filter_map(|k| sections.get(k))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");

        let compact: serde_json::Value =
            serde_json::from_str(include_str!("../../../shared/ai-spec/compact.json"))
                .expect("compact.json must parse");

        let req: ChatRequest = serde_json::from_value(serde_json::json!({
            "provider": "openai_compatible",
            "baseUrl": "https://api.groq.com/openai/v1",
            "model": "openai/gpt-oss-20b",
            "apiKey": "k",
            "messages": [
                {"role": "system", "content": compact_prompt},
                {"role": "user", "content": "Leg uit wat ik morgen moet inleveren."},
                {
                    "role": "assistant",
                    "content": "",
                    "toolCalls": [{
                        "id": "c1",
                        "name": "get_full_grade_overview",
                        "arguments": {}
                    }]
                },
                {
                    "role": "tool",
                    "content": "x".repeat(tool_result_chars),
                    "toolCallId": "c1",
                    "name": "get_full_grade_overview"
                }
            ],
            "tools": compact["tools"].clone(),
            "maxTokens": max_tokens,
            "inputTargetTokens": input_target
        }))
        .expect("compact groq request must deserialize");

        let body = openai_body(&req, "https://api.groq.com/openai/v1", false).unwrap();
        let wire_max = body["max_tokens"].as_u64().unwrap();
        assert_eq!(wire_max, max_tokens as u64);
        let input_tokens = wire_input_tokens(&body);
        assert!(
            input_tokens + wire_max < GROQ_INPUT_TOKEN_CAP,
            "compact tool-result request is {input_tokens} + {wire_max} tokens"
        );
        let wire = body["messages"].as_array().unwrap();
        let tool = wire
            .iter()
            .find(|m| m["role"] == "tool")
            .expect("tool result survives the budget fit");
        assert_eq!(
            tool["content"].as_str().unwrap().chars().count(),
            tool_result_chars
        );
    }

    #[test]
    fn groq_input_budget_uses_the_profile_target_with_an_8000_ceiling() {
        assert_eq!(groq_input_budget(None, 2048), 5_952);
        assert_eq!(groq_input_budget(Some(0), 2048), 5_952);
        assert_eq!(groq_input_budget(Some(2_500), 768), 1_732);
        // A hostile/unknown target can never disable the guard.
        assert_eq!(groq_input_budget(Some(1_000_000), 1024), 6_976);
    }

    #[test]
    fn non_groq_keeps_requested_output_and_full_history() {
        let req: ChatRequest = serde_json::from_value(serde_json::json!({
            "provider": "openai",
            "model": "gpt-4.1-mini",
            "apiKey": "k",
            "messages": (0..20)
                .map(|i| serde_json::json!({"role": "user", "content": format!("{i} {}", "x".repeat(4000))}))
                .collect::<Vec<_>>(),
            "maxTokens": 8192,
            "inputTargetTokens": 0
        }))
        .unwrap();
        let body = openai_body(&req, "https://api.openai.com/v1", false).unwrap();
        assert_eq!(body["max_tokens"], 8192);
        assert_eq!(body["messages"].as_array().unwrap().len(), 20);
        assert!(body.get("stream").is_none());
    }

    #[test]
    fn groq_trim_keeps_tool_results_with_their_call() {
        let messages = vec![
            serde_json::json!({"role": "system", "content": "s"}),
            serde_json::json!({
                "role": "assistant", "content": "",
                "tool_calls": [{"id": "c1", "name": "get_grades", "args": {}}]
            }),
            serde_json::json!({
                "role": "tool", "content": "{}", "tool_call_id": "c1",
                "name": "get_grades"
            }),
        ];
        let mut huge = messages;
        for i in 0..20 {
            huge.push(serde_json::json!({
                "role": "user",
                "content": format!("{i} {}", "x".repeat(4000))
            }));
        }
        let req: ChatRequest = serde_json::from_value(serde_json::json!({
            "provider": "openai_compatible",
            "baseUrl": "https://api.groq.com/openai/v1",
            "model": "openai/gpt-oss-20b",
            "apiKey": "k",
            "messages": huge,
            "maxTokens": 2048
        }))
        .unwrap();
        let body = openai_body(&req, "https://api.groq.com/openai/v1", false).unwrap();
        let wire = body["messages"].as_array().unwrap();
        let mut known = std::collections::HashSet::new();
        for msg in wire {
            match msg["role"].as_str() {
                Some("assistant") => {
                    if let Some(calls) = msg["tool_calls"].as_array() {
                        for call in calls {
                            if let Some(id) = call["id"].as_str() {
                                known.insert(id.to_string());
                            }
                        }
                    }
                }
                Some("tool") => {
                    let id = msg["tool_call_id"].as_str().unwrap_or("");
                    assert!(known.contains(id), "orphan tool result survived trim");
                }
                _ => {}
            }
        }
        // The trim dropped the oldest history (including that tool pair), so
        // the guard is what keeps the wire valid either way.
        assert!(wire.len() < 23);
    }

    #[test]
    fn groq_trim_never_drops_the_current_question() {
        let mut messages = vec![serde_json::json!({"role": "system", "content": "s"})];
        for i in 0..5 {
            messages.push(serde_json::json!({
                "role": "user",
                "content": format!("{i} {}", "x".repeat(4000))
            }));
        }
        messages.push(serde_json::json!({"role": "user", "content": "huidige vraag"}));
        messages.push(serde_json::json!({
            "role": "assistant", "content": "",
            "tool_calls": [{"id": "c1", "name": "get_grades", "args": {}}]
        }));
        messages.push(serde_json::json!({
            "role": "tool", "content": "x".repeat(20_000), "tool_call_id": "c1",
            "name": "get_grades"
        }));
        let req: ChatRequest = serde_json::from_value(serde_json::json!({
            "provider": "openai_compatible",
            "baseUrl": "https://api.groq.com/openai/v1",
            "model": "openai/gpt-oss-20b",
            "apiKey": "k",
            "messages": messages,
            "maxTokens": 2048,
            "inputTargetTokens": 2500
        }))
        .unwrap();
        let body = openai_body(&req, "https://api.groq.com/openai/v1", false).unwrap();
        let wire = body["messages"].as_array().unwrap();
        assert!(
            wire.iter().any(|m| m["content"] == "huidige vraag"),
            "the current question must survive the trim"
        );
        // Only the question + its tool round are left.
        assert!(wire.len() <= 4, "old history must be gone: {wire:?}");
    }

    #[test]
    fn groq_trim_with_tools_keeps_tools_and_system_byte_identical() {
        let mut messages = vec![
            serde_json::json!({"role": "system", "content": "SYSTEM PROMPT"}),
            serde_json::json!({"role": "system", "content": "extra systeem"}),
        ];
        for i in 0..6 {
            messages.push(serde_json::json!({
                "role": "user",
                "content": format!("oude vraag {i} {}", "x".repeat(4000))
            }));
            messages.push(serde_json::json!({
                "role": "assistant",
                "content": "oud antwoord"
            }));
        }
        messages.push(serde_json::json!({"role": "user", "content": "huidige vraag"}));
        messages.push(serde_json::json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [{
                "id": "c1",
                "type": "function",
                "function": {"name": "get_grades", "arguments": "{}"}
            }]
        }));
        messages.push(serde_json::json!({
            "role": "tool",
            "content": "R".repeat(12_000),
            "tool_call_id": "c1",
            "name": "get_grades"
        }));
        let mut body = serde_json::json!({
            "model": "openai/gpt-oss-20b",
            "messages": messages,
            "tools": [
                {"type": "function", "function": {
                    "name": "get_grades",
                    "description": "d",
                    "parameters": {"type": "object", "properties": {}}
                }},
                {"type": "function", "function": {
                    "name": "get_calendar_events",
                    "description": "d2",
                    "parameters": {"type": "object", "properties": {}}
                }}
            ],
            "tool_choice": "auto",
            "max_tokens": 2048
        });
        let tools_before = serde_json::to_string(&body["tools"]).unwrap();
        let system_before: Vec<String> = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["role"] == "system")
            .map(|m| serde_json::to_string(m).unwrap())
            .collect();
        assert!(wire_input_tokens(&body) > 1500);

        fit_wire_budget(&mut body, 1500).expect("fits after trimming");

        assert_eq!(
            serde_json::to_string(&body["tools"]).unwrap(),
            tools_before
        );
        let system_after: Vec<String> = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["role"] == "system")
            .map(|m| serde_json::to_string(m).unwrap())
            .collect();
        assert_eq!(system_after, system_before);
        assert_eq!(body["tool_choice"], "auto");
        let wire = body["messages"].as_array().unwrap();
        assert!(wire.iter().any(|m| m["content"] == "huidige vraag"));
        let tool = wire
            .iter()
            .find(|m| m["role"] == "tool")
            .expect("tool result stays");
        let content = tool["content"].as_str().unwrap();
        assert!(content.ends_with("… (ingekort)"), "{content}");
        assert!(content.chars().count() < 12_000);
        assert!(wire_input_tokens(&body) <= 1500);
    }

    #[test]
    fn groq_trim_with_tools_errors_when_tools_and_system_cannot_fit() {
        let mut body = serde_json::json!({
            "model": "openai/gpt-oss-20b",
            "messages": [
                {"role": "system", "content": "S".repeat(4000)},
                {"role": "user", "content": "vraag"}
            ],
            "tools": [{
                "type": "function",
                "function": {
                    "name": "get_grades",
                    "description": "D".repeat(4000),
                    "parameters": {"type": "object", "properties": {}}
                }
            }]
        });
        let tools_before = serde_json::to_string(&body["tools"]).unwrap();
        let system_before = serde_json::to_string(
            body["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["role"] == "system")
                .unwrap(),
        )
        .unwrap();
        let err = fit_wire_budget(&mut body, 100).unwrap_err();
        assert!(err.to_lowercase().contains("verzoek te groot"), "{err}");
        assert_eq!(
            serde_json::to_string(&body["tools"]).unwrap(),
            tools_before
        );
        let system_after = serde_json::to_string(
            body["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["role"] == "system")
                .unwrap(),
        )
        .unwrap();
        assert_eq!(system_after, system_before);
    }

    #[test]
    fn groq_gpt_oss_sends_low_reasoning_effort() {
        let groq_base = "https://api.groq.com/openai/v1";
        let req = groq_request("openai/gpt-oss-120b", Some(2_500));
        let body = openai_body(&req, groq_base, false).unwrap();
        assert_eq!(body["reasoning_effort"], "low");

        let req = groq_request("llama-3.3-70b-versatile", Some(2_500));
        let body = openai_body(&req, groq_base, false).unwrap();
        assert!(body.get("reasoning_effort").is_none());

        let req = groq_request("openai/gpt-oss-20b", Some(2_500));
        let body = openai_body(&req, "https://api.openai.com/v1", false).unwrap();
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn provider_error_keeps_groq_tool_use_failed_marker() {
        let raw = r#"{"error":{"message":"Tool call validation failed","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"..."}}"#;
        let (status, msg) = provider_error("openai_compatible", 400, raw);
        assert_eq!(status, 400);
        assert!(msg.contains("tool_use_failed"), "{msg}");
        // Groq can omit the type; the marker must still survive.
        let raw = r#"{"error":{"message":"Tool call validation failed","code":"tool_use_failed"}}"#;
        let (_, msg) = provider_error("openai_compatible", 400, raw);
        assert!(msg.contains("tool_use_failed"), "{msg}");
        let (_, msg) = provider_error(
            "openai",
            400,
            r#"{"error":{"message":"Bad request","type":"invalid_request_error"}}"#,
        );
        assert!(!msg.contains("tool_use_failed"), "{msg}");
    }

    #[test]
    fn base_url_gate_accepts_known_providers() {
        assert_eq!(check_base_url("openai", ""), Ok("https://api.openai.com/v1".to_string()));
        assert!(check_base_url("openai", "https://api.groq.com/openai/v1/").is_ok());
        assert!(check_base_url("openai", "https://openrouter.ai/api/v1").is_ok());
        assert!(check_base_url("openai_compatible", "https://API.OPENAI.COM./v1").is_ok());
        // OpenCode Zen: the exact host is allowlisted (the session header is
        // attached separately); a subdomain is not, by exact-host design.
        assert!(check_base_url("openai_compatible", "https://opencode.ai/zen/v1").is_ok());
        assert!(check_base_url("openai_compatible", "https://api.opencode.ai/v1").is_err());
        assert!(check_base_url("deepseek", "").is_ok());
        assert!(check_base_url("mistral", "").is_ok());
        // Anthropic/Gemini ignore custom base (hardcoded upstream, like desktop).
        assert_eq!(check_base_url("anthropic", "https://evil.example.com"), Ok("https://api.anthropic.com".to_string()));
        assert_eq!(check_base_url("gemini", ""), Ok("https://generativelanguage.googleapis.com".to_string()));
    }

    #[test]
    fn base_url_gate_rejects_http_localhost_and_private_targets() {
        // The server's localhost is never the user's Ollama.
        assert!(check_base_url("openai", "http://localhost:3000/v1").is_err());
        assert!(check_base_url("openai", "http://localhost:11434/v1").is_err());
        assert!(check_base_url("openai", "https://127.0.0.1.nip.io/v1").is_err());
        assert!(check_base_url("openai", "https://[::1]/v1").is_err());
        assert!(check_base_url("openai", "https://169.254.169.254/latest").is_err());
        assert!(check_base_url("openai", "https://10.0.0.1/v1").is_err());
        assert!(check_base_url("openai", "https://localhost./v1").is_err());
        assert!(check_base_url("openai", "https://evil.example.com/v1").is_err());
        assert!(check_base_url("openai", "https://sub.api.openai.com/v1").is_err());
        assert!(check_base_url("openai", "http://api.example.com/v1").is_err());
        assert!(check_base_url("openai", "not a url").is_err());
    }

    #[tokio::test]
    async fn response_body_is_capped() {
        use axum::routing::get;
        use axum::{body::Body, response::Response};

        let app = axum::Router::new()
            .route("/small", get(|| async { "ok" }))
            .route(
                "/big",
                get(|| async {
                    let chunks = async_stream::stream! {
                        for _ in 0..4 {
                            yield Ok::<_, std::io::Error>(vec![b'x'; 1024]);
                        }
                    };
                    Response::new(Body::from_stream(chunks))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let http = magister_core::tls::client_builder()
            .build()
            .expect("test client");
        let small = http.get(format!("http://{addr}/small")).send().await.unwrap();
        assert_eq!(
            read_body_capped(small, MAX_AI_RESPONSE_BYTES).await,
            Ok("ok".to_string())
        );

        let big = http.get(format!("http://{addr}/big")).send().await.unwrap();
        assert_eq!(read_body_capped(big, 2048).await, Err("AI-antwoord is te groot."));
    }
}
