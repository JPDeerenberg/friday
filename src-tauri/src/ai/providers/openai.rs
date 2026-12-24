use async_trait::async_trait;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::super::tools::ToolDef;
use super::*;

/// OpenAI-compatible provider (also works with Groq, DeepSeek, OpenRouter, Ollama).
pub struct OpenAiProvider;

/// Groq's gpt-oss models are capped at 8,000 tokens per minute. Keep the
/// input target below that after reserving room for the output.
const GROQ_INPUT_TOKEN_CAP: u64 = 8000;
/// Groq rejects large output requests on small models; 2048 is the safe cap.
const GROQ_MAX_OUTPUT_TOKENS: usize = 2048;

fn host_of(base_url: &str) -> Option<String> {
    url::Url::parse(base_url).ok().and_then(|u| {
        u.host_str()
            .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
    })
}

fn is_groq(base_url: &str) -> bool {
    host_of(base_url).as_deref() == Some("api.groq.com")
}

fn is_opencode(base_url: &str) -> bool {
    host_of(base_url)
        .map(|h| h == "opencode.ai" || h.ends_with(".opencode.ai"))
        .unwrap_or(false)
}

/// Stable `ses_<32hex>` id from the base URL + first user content. OpenCode's
/// proxy requires `x-opencode-session`; using a deterministic value means a
/// retry of the same turn reuses the session instead of failing again.
fn hash_session_seed(seed: &str) -> String {
    use std::fmt::Write;
    let digest = Sha256::digest(seed.as_bytes());
    let mut hex = String::with_capacity(32);
    for byte in digest.iter().take(16) {
        let _ = write!(hex, "{:02x}", byte);
    }
    format!("ses_{hex}")
}

/// Explicit per-chat id when the frontend supplied one; otherwise the
/// deterministic fallback. Returns `None` for every other provider.
fn opencode_session_id(config: &AiConfig, messages: &[AiMessage]) -> Option<String> {
    if !is_opencode(&config.base_url) {
        return None;
    }
    if let Some(id) = config
        .chat_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(id.to_string());
    }
    let first_user = messages
        .iter()
        .find(|m| m.role == "user")
        .map(|m| m.content.as_str())
        .unwrap_or("");
    let seed = format!("{}\n{}", config.base_url.trim_end_matches('/'), first_user);
    Some(hash_session_seed(&seed))
}

/// Header pair for OpenCode requests (chat, stream and model listing).
fn opencode_session_header(
    config: &AiConfig,
    messages: &[AiMessage],
) -> Option<(&'static str, String)> {
    opencode_session_id(config, messages).map(|id| ("x-opencode-session", id))
}

/// Estimated tokens of the parts Groq counts against its per-minute cap:
/// system prompt + history (messages) and tool definitions.
fn wire_input_tokens(body: &Value) -> u64 {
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

/// Mirror of the `ai-loop.ts` orphan-tool guard after a wire-boundary trim:
/// an assistant message may only keep the tool ids it declares, and every
/// tool result must have a preceding call. Blank assistant messages without
/// calls are dropped too (strict providers reject them).
fn sanitize_wire_messages(messages: &mut Vec<Value>) {
    let mut known: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(messages.len());
    for msg in messages.drain(..) {
        match msg.get("role").and_then(Value::as_str).unwrap_or("") {
            "assistant" => {
                let mut declared = 0usize;
                if let Some(calls) = msg.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        if let Some(id) = call.get("id").and_then(Value::as_str) {
                            if !id.is_empty() {
                                known.insert(id.to_string());
                                declared += 1;
                            }
                        }
                    }
                }
                let has_content = msg
                    .get("content")
                    .and_then(Value::as_str)
                    .map(|c| !c.trim().is_empty())
                    .unwrap_or(false);
                if has_content || declared > 0 {
                    out.push(msg);
                }
            }
            "tool" => {
                let id = msg
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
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

fn wire_role(msg: &Value) -> &str {
    msg.get("role").and_then(Value::as_str).unwrap_or("")
}

/// Drop the oldest complete history turn (user message through everything
/// before the next user message), keeping every system message and the
/// current question. Returns whether anything was removed.
fn drop_oldest_history_turn(messages: &mut Vec<Value>) -> bool {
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
    let drained: Vec<Value> = messages.drain(start..end).collect();
    let systems: Vec<Value> = drained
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
fn shorten_oldest_tool_result(messages: &mut [Value]) -> bool {
    for msg in messages.iter_mut() {
        if wire_role(msg) != "tool" {
            continue;
        }
        let Some(content) = msg.get("content").and_then(Value::as_str) else {
            continue;
        };
        let chars = content.chars().count();
        if chars <= TOOL_RESULT_MIN_CHARS {
            continue;
        }
        let cut: String = content.chars().take(chars / 2).collect();
        msg["content"] = Value::String(format!("{cut}… (ingekort)"));
        return true;
    }
    false
}

/// Fit a Groq request at the wire boundary. With tools present, tool
/// definitions and the system prompt are never touched: drop the oldest whole
/// history turns, then shorten the oldest tool results, then fail with a clear
/// Dutch error. Without tools the old behaviour stays (history, then tools,
/// then system prompt). The cap is `~8000 - max_tokens` input tokens.
fn fit_wire_budget(body: &mut Value, budget_tokens: u64) -> Result<(), String> {
    if wire_input_tokens(body) <= budget_tokens {
        return Ok(());
    }
    let has_tools = body
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());
    if has_tools {
        loop {
            if wire_input_tokens(body) <= budget_tokens {
                return Ok(());
            }
            let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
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
            let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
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
        let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
            break;
        };
        let non_system = messages
            .iter()
            .filter(|m| m.get("role").and_then(Value::as_str) != Some("system"))
            .count();
        // Never drop the current question: shrink tools/system instead.
        if non_system <= 1 {
            break;
        }
        let Some(index) = messages
            .iter()
            .position(|m| m.get("role").and_then(Value::as_str) != Some("system"))
        else {
            break;
        };
        messages.remove(index);
        sanitize_wire_messages(messages);
    }
    // 2. Drop the least-important (last) tool definitions.
    loop {
        if wire_input_tokens(body) <= budget_tokens {
            break;
        }
        let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else {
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
        let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
            break;
        };
        let Some(system) = messages
            .iter_mut()
            .filter(|m| m.get("role").and_then(Value::as_str) == Some("system"))
            .max_by_key(|m| {
                m.get("content")
                    .and_then(Value::as_str)
                    .map(|c| c.chars().count())
                    .unwrap_or(0)
            })
        else {
            break;
        };
        let content = system
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let chars = content.chars().count();
        if chars <= 1 {
            break;
        }
        let keep = chars * 4 / 5;
        let cut: String = content.chars().take(keep).collect();
        system["content"] = Value::String(format!("{cut}… (ingekort)"));
    }
    Ok(())
}

/// Provider error string for a failed OpenAI-family response. Keeps Groq's
/// `tool_use_failed` marker even when the error body has no machine `type`.
fn provider_error_message(status: u16, raw_body: &str) -> String {
    let base = extract_error_message(raw_body, 500);
    let marker = if raw_body.contains("tool_use_failed") && !base.contains("tool_use_failed") {
        " (tool_use_failed)"
    } else {
        ""
    };
    format!("AI-fout ({status}): {base}{marker}")
}

/// Build the `/chat/completions` URL + JSON body (shared by chat/stream).
fn build_request_body(
    config: &AiConfig,
    messages: &[AiMessage],
    tools: &[ToolDef],
    stream: bool,
) -> Result<(String, Value), String> {
    let url = format!("{}/chat/completions", config.base_url.trim_end_matches('/'));
    // Sanitiser (mirrors `crates/web-api/src/ai.rs::openai_messages`): drop
    // assistant messages with empty content and no surviving tool calls
    // (Mistral 400 `invalid_request_assistant_message`), omit `tool_calls`
    // when empty, drop nameless calls, make ids unique (`call_<n>`) while
    // keeping the matching `tool_call_id` consistent, and drop tool messages
    // with no preceding assistant call of that id.
    let mut chat_messages: Vec<Value> = Vec::new();
    let mut preceding_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut empty_renames: std::collections::VecDeque<String> = std::collections::VecDeque::new();
    let mut counter: u32 = 0;
    for m in messages {
        if m.role == "assistant" {
            let mut cleaned: Vec<Value> = Vec::new();
            if let Some(tcs) = &m.tool_calls {
                for tc in tcs {
                    if tc.name.is_empty() {
                        continue;
                    }
                    let id = if tc.id.is_empty() || preceding_ids.contains(&tc.id) {
                        let fresh = loop {
                            counter += 1;
                            let candidate = format!("call_{counter}");
                            if !preceding_ids.contains(&candidate) {
                                break candidate;
                            }
                        };
                        if tc.id.is_empty() {
                            empty_renames.push_back(fresh.clone());
                        }
                        fresh
                    } else {
                        tc.id.clone()
                    };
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
            if m.content.trim().is_empty() && cleaned.is_empty() {
                continue;
            }
            let mut msg = serde_json::json!({
                "role": m.role,
                "content": m.content,
            });
            if !cleaned.is_empty() {
                msg["tool_calls"] = serde_json::Value::Array(cleaned);
            }
            chat_messages.push(msg);
        } else if m.role == "tool" {
            let mut tid = m.tool_call_id.clone().unwrap_or_default();
            if tid.is_empty() {
                match empty_renames.pop_front() {
                    Some(relinked) => tid = relinked,
                    None => continue,
                }
            }
            if !preceding_ids.contains(&tid) {
                continue;
            }
            let mut msg = serde_json::json!({
                "role": m.role,
                "content": m.content,
            });
            msg["tool_call_id"] = serde_json::Value::String(tid);
            if let Some(name) = &m.name {
                msg["name"] = serde_json::Value::String(name.clone());
            }
            chat_messages.push(msg);
        } else {
            chat_messages.push(serde_json::json!({
                "role": m.role,
                "content": m.content,
            }));
        }
    }

    let profile =
        crate::ai::profile::pick_profile(config.provider.as_key(), &config.model, &config.ai_mode);
    let groq = is_groq(&config.base_url);
    // gpt-oss on Groq lives in an 8,000 TPM budget; cap the output and trim
    // the request before the first wire call instead of waiting for a 413.
    let max_tokens = if groq {
        profile.max_tokens.min(GROQ_MAX_OUTPUT_TOKENS)
    } else {
        profile.max_tokens
    };
    let mut request_body = serde_json::json!({
        "model": config.model,
        "messages": chat_messages,
        "max_tokens": max_tokens,
        "temperature": profile.temperature,
    });

    // Add tools if available
    if !tools.is_empty() {
        let tool_defs: Vec<Value> = tools.iter().map(|t| t.to_openai_tool()).collect();
        request_body["tools"] = serde_json::Value::Array(tool_defs);
        request_body["tool_choice"] = serde_json::Value::String("auto".to_string());
        if let Some(parallel) = profile.parallel_tool_calls {
            request_body["parallel_tool_calls"] = serde_json::Value::Bool(parallel);
        }
    }
    if groq && config.model.to_ascii_lowercase().contains("gpt-oss") {
        request_body["reasoning_effort"] = Value::String("low".to_string());
    }
    if stream {
        request_body["stream"] = serde_json::Value::Bool(true);
    }
    if groq {
        let budget = GROQ_INPUT_TOKEN_CAP.saturating_sub(max_tokens as u64);
        fit_wire_budget(&mut request_body, budget)?;
    }
    Ok((url, request_body))
}

/// One tool call being assembled from stream deltas, keyed by `index`.
/// Mirrors the web-api proxy assembler (`crates/web-api/src/ai.rs`).
#[derive(Default)]
struct PendingToolCall {
    id: String,
    name: String,
    arguments: String,
}

/// Feed one provider SSE `data:` payload into the assembly. Returns the text
/// delta to forward (if any). Mirrors the proxy twin exactly.
fn apply_stream_delta(
    payload: &str,
    content: &mut String,
    calls: &mut std::collections::BTreeMap<u32, PendingToolCall>,
) -> Option<String> {
    if payload.trim() == "[DONE]" {
        return None;
    }
    let v: Value = serde_json::from_str(payload).ok()?;
    let delta = v.get("choices")?.as_array()?.first()?.get("delta")?;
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
            let incoming_id = tc.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            // Mirrors the web-api proxy: a delta for an already-named index
            // carrying a *different* non-empty id starts a new call instead
            // of concatenating two argument streams into invalid JSON.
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

#[async_trait]
impl AiProvider for OpenAiProvider {
    async fn validate_key(&self, config: &AiConfig) -> Result<bool, String> {
        let url = format!("{}/models", config.base_url.trim_end_matches('/'));
        let client = super::ai_http_client();
        let resp = client
            .get(&url)
            .header("Authorization", format!("Bearer {}", config.api_key))
            .send()
            .await
            .map_err(|e| format!("Verbinding mislukt: {}", e))?;
        Ok(resp.status().is_success())
    }

    async fn list_models(&self, config: &AiConfig) -> Result<Vec<String>, String> {
        let url = format!("{}/models", config.base_url.trim_end_matches('/'));
        let client = super::ai_http_client();
        let mut request = client
            .get(&url)
            .header("Authorization", format!("Bearer {}", config.api_key));
        if let Some((name, value)) = opencode_session_header(config, &[]) {
            request = request.header(name, value);
        }
        let resp = request
            .send()
            .await
            .map_err(|e| format!("Verbinding mislukt: {}", e))?;

        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("Kon antwoord niet lezen: {}", e))?;

        let models = body
            .get("data")
            .and_then(|d| d.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        m.get("id")
                            .and_then(|id| id.as_str().map(|s| s.to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default();

        Ok(models)
    }

    async fn chat(
        &self,
        config: &AiConfig,
        messages: &[AiMessage],
        tools: &[ToolDef],
    ) -> Result<AiChatResult, String> {
        let (url, request_body) = build_request_body(config, messages, tools, false)?;
        let client = super::ai_http_client();

        let mut request = client
            .post(&url)
            .header("Authorization", format!("Bearer {}", config.api_key))
            .header("Content-Type", "application/json");
        if let Some((name, value)) = opencode_session_header(config, messages) {
            request = request.header(name, value);
        }
        let response = request
            .json(&request_body)
            .send()
            .await
            .map_err(|e| format!("AI-verbinding mislukt: {}", e))?;

        let status = response.status();
        let raw_body = response
            .text()
            .await
            .map_err(|e| format!("Kon antwoord niet lezen: {}", e))?;

        if !status.is_success() {
            let error_msg = provider_error_message(status.as_u16(), &raw_body);
            log::error!("OpenAI API error ({}): {}", status.as_u16(), error_msg);
            return Err(error_msg);
        }

        let body: Value = serde_json::from_str(&raw_body)
            .map_err(|e| format!("Kon antwoord niet lezen: {}", e))?;

        // Parse response
        let choice = body
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|arr| arr.first())
            .ok_or_else(|| "Geen antwoord van AI".to_string())?;

        let content = choice
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(|c| c.as_str())
            .unwrap_or("")
            .to_string();

        // Parse tool calls
        let mut tool_calls = Vec::new();
        if let Some(tcs) = choice
            .get("message")
            .and_then(|m| m.get("tool_calls"))
            .and_then(|t| t.as_array())
        {
            for tc in tcs {
                let id = tc
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("call_unknown")
                    .to_string();
                let name = tc
                    .get("function")
                    .and_then(|f| f.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let args_str = tc
                    .get("function")
                    .and_then(|f| f.get("arguments"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("{}");
                let arguments: Value = serde_json::from_str(args_str)
                    .unwrap_or_else(|_| serde_json::Value::String(args_str.to_string()));

                tool_calls.push(ToolCall {
                    id,
                    name,
                    arguments,
                    status: ToolCallStatus::Pending,
                    thought_signature: None,
                });
            }
        }

        Ok(AiChatResult {
            content,
            tool_calls,
        })
    }

    async fn chat_stream(
        &self,
        config: &AiConfig,
        messages: &[AiMessage],
        tools: &[ToolDef],
        should_stop: &(dyn Fn() -> bool + Send + Sync),
        on_event: &mut (dyn FnMut(StreamEvent) + Send),
    ) -> Result<AiChatResult, String> {
        use futures::StreamExt;
        let (url, request_body) = build_request_body(config, messages, tools, true)?;
        let client = super::ai_http_client();

        let mut request = client
            .post(&url)
            .header("Authorization", format!("Bearer {}", config.api_key))
            .header("Content-Type", "application/json")
            .header("Accept", "text/event-stream");
        if let Some((name, value)) = opencode_session_header(config, messages) {
            request = request.header(name, value);
        }
        let mut response = request
            .json(&request_body)
            .send()
            .await
            .map_err(|e| format!("AI-verbinding mislukt: {}", e))?;

        let status = response.status();
        if !status.is_success() {
            let raw_body = response.text().await.unwrap_or_default();
            let error_msg = provider_error_message(status.as_u16(), &raw_body);
            log::error!("OpenAI API error ({}): {}", status.as_u16(), error_msg);
            return Err(error_msg);
        }

        let mut buf = String::new();
        let mut content = String::new();
        let mut calls: std::collections::BTreeMap<u32, PendingToolCall> =
            std::collections::BTreeMap::new();
        let mut stream = response.bytes_stream();
        let mut stopped = false;
        while let Some(chunk) = stream.next().await {
            if should_stop() {
                stopped = true;
                break;
            }
            let bytes = chunk.map_err(|e| format!("AI-verbinding verbroken: {}", e))?;
            buf.push_str(&String::from_utf8_lossy(&bytes).replace("\r\n", "\n"));
            while let Some(pos) = buf.find("\n\n") {
                let frame: String = buf.drain(..pos + 2).collect();
                let mut data_parts: Vec<&str> = Vec::new();
                for line in frame.lines() {
                    if let Some(payload) = line.strip_prefix("data:") {
                        data_parts.push(payload.trim_start());
                    }
                }
                if data_parts.is_empty() {
                    continue;
                }
                let payload = data_parts.join("\n");
                if let Some(delta) = apply_stream_delta(&payload, &mut content, &mut calls) {
                    on_event(StreamEvent::TextDelta(delta));
                }
            }
        }

        // A stopped turn returns partial text with no tool calls: the loop
        // ends the turn instead of executing half-received calls.
        if stopped {
            return Ok(AiChatResult {
                content,
                tool_calls: Vec::new(),
            });
        }
        let mut tool_calls = Vec::new();
        let mut used_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut id_counter: u32 = 0;
        for (_, c) in calls {
            // Mirrors the web-api `assemble_tool_calls`: nameless fragments
            // are dropped, ids stay unique, and unparseable arguments stay a
            // string so the loop reports bad arguments.
            if c.name.is_empty() {
                continue;
            }
            let id = if c.id.is_empty() || used_ids.contains(&c.id) {
                id_counter += 1;
                while used_ids.contains(&format!("call_{id_counter}")) {
                    id_counter += 1;
                }
                format!("call_{id_counter}")
            } else {
                c.id
            };
            used_ids.insert(id.clone());
            let arguments = if c.arguments.trim().is_empty() {
                serde_json::Value::Object(serde_json::Map::new())
            } else {
                serde_json::from_str(&c.arguments)
                    .unwrap_or_else(|_| serde_json::Value::String(c.arguments.clone()))
            };
            tool_calls.push(ToolCall {
                id,
                name: c.name,
                arguments,
                status: ToolCallStatus::Pending,
                thought_signature: None,
            });
        }

        Ok(AiChatResult {
            content,
            tool_calls,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_config() -> AiConfig {
        AiConfig {
            api_key: "k".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            model: "gpt-4.1-mini".to_string(),
            enabled: true,
            provider: AiProviderType::OpenAI,
            use_data_access: true,
            has_api_key: true,
            ai_notes_ai_can_edit: true,
            ai_notes_use_in_chats: true,
            ai_mode: "auto".to_string(),
            chat_session_id: None,
        }
    }

    #[test]
    fn request_body_marks_streaming() {
        let (_, plain) = build_request_body(&test_config(), &[], &[], false).unwrap();
        assert!(plain.get("stream").is_none());
        let (url, streamed) = build_request_body(&test_config(), &[], &[], true).unwrap();
        assert!(url.ends_with("/chat/completions"));
        assert_eq!(streamed["stream"], true);
        assert_eq!(streamed["model"], "gpt-4.1-mini");
    }

    #[test]
    fn groq_caps_output_and_trims_to_tpm_budget() {
        let mut cfg = test_config();
        cfg.base_url = "https://api.groq.com/openai/v1".to_string();
        cfg.provider = AiProviderType::OpenAICompatible;
        cfg.model = "openai/gpt-oss-20b".to_string();
        let mut msgs = vec![AiMessage::simple("system", "s")];
        for i in 0..20 {
            msgs.push(AiMessage::simple(
                "user",
                format!("{i} {}", "x".repeat(4000)),
            ));
        }
        msgs.push(AiMessage::simple("user", "laatste vraag"));
        let tools = vec![ToolDef {
            name: "get_grades".to_string(),
            pack: "grades".to_string(),
            description: "d".to_string(),
            parameters: serde_json::json!({"type": "object", "properties": {}}),
        }];
        let (_, body) = build_request_body(&cfg, &msgs, &tools, false).unwrap();
        let max_tokens = body["max_tokens"].as_u64().unwrap();
        assert_eq!(max_tokens, 1536, "lite profile max_tokens is the lower cap");
        assert!(
            wire_input_tokens(&body) <= GROQ_INPUT_TOKEN_CAP - max_tokens,
            "input trimmed to the gpt-oss TPM budget"
        );
        // The newest user message survives trimming.
        let wire = body["messages"].as_array().unwrap();
        assert_eq!(wire.last().unwrap()["content"], "laatste vraag");
    }

    #[test]
    fn groq_compact_request_with_max_tool_result_fits_under_8000_tokens() {
        let lite = crate::ai::profile::profile("lite");
        let mut cfg = test_config();
        cfg.base_url = "https://api.groq.com/openai/v1".to_string();
        cfg.provider = AiProviderType::OpenAICompatible;
        cfg.model = "openai/gpt-oss-20b".to_string();
        let dynamic = crate::ai::spec::render_dynamic_block(&crate::ai::spec::DynamicPromptInput {
            now: "NU: maandag 1 december 2026, 10:00 (Europe/Amsterdam)",
            notes: None,
            context: None,
        });
        let msgs = vec![
            AiMessage::simple("system", crate::ai::spec::render_static_prompt("compact")),
            AiMessage::simple("system", dynamic),
            AiMessage::simple("user", "Leg uit wat ik morgen moet inleveren."),
            AiMessage {
                role: "assistant".to_string(),
                content: String::new(),
                tool_call_id: None,
                name: None,
                tool_calls: Some(vec![ToolCall {
                    id: "c1".to_string(),
                    name: "get_full_grade_overview".to_string(),
                    arguments: serde_json::json!({}),
                    status: ToolCallStatus::Pending,
                    thought_signature: None,
                }]),
            },
            AiMessage {
                role: "tool".to_string(),
                content: "x".repeat(lite.tool_result_max_chars),
                tool_call_id: Some("c1".to_string()),
                name: Some("get_full_grade_overview".to_string()),
                tool_calls: None,
            },
        ];
        let tools: Vec<ToolDef> =
            crate::ai::compact::compact_tool_defs(crate::ai::spec::tool_specs())
                .into_iter()
                .map(|d| ToolDef {
                    name: d.name,
                    pack: "compact".to_string(),
                    description: d.description,
                    parameters: d.parameters,
                })
                .collect();
        let (_, body) = build_request_body(&cfg, &msgs, &tools, false).unwrap();
        let max_tokens = body["max_tokens"].as_u64().unwrap();
        assert_eq!(max_tokens as usize, lite.max_tokens);
        let input_tokens = wire_input_tokens(&body);
        assert!(
            input_tokens + max_tokens < 8_000,
            "compact first tool-result request is {input_tokens} + {max_tokens} tokens"
        );
        let wire = body["messages"].as_array().unwrap();
        let tool = wire
            .iter()
            .find(|m| m["role"] == "tool")
            .expect("tool result survives the budget fit");
        assert_eq!(
            tool["content"].as_str().unwrap().chars().count(),
            lite.tool_result_max_chars
        );
    }

    #[test]
    fn non_groq_keeps_profile_max_tokens() {
        let mut cfg = test_config();
        cfg.ai_mode = "full".to_string();
        let huge: Vec<AiMessage> = (0..20)
            .map(|i| AiMessage::simple("user", format!("{i} {}", "x".repeat(4000))))
            .collect();
        let (_, body) = build_request_body(&cfg, &huge, &[], false).unwrap();
        assert_eq!(body["max_tokens"], 8192);
        assert_eq!(body["messages"].as_array().unwrap().len(), huge.len());
    }

    #[test]
    fn groq_trim_keeps_tool_results_with_their_call() {
        let mut cfg = test_config();
        cfg.base_url = "https://api.groq.com/openai/v1".to_string();
        cfg.provider = AiProviderType::OpenAICompatible;
        cfg.model = "gpt-oss-20b".to_string();
        let mut msgs = vec![AiMessage::simple("system", "s")];
        msgs.push(AiMessage {
            role: "assistant".to_string(),
            content: String::new(),
            tool_call_id: None,
            name: None,
            tool_calls: Some(vec![ToolCall {
                id: "c1".to_string(),
                name: "get_grades".to_string(),
                arguments: serde_json::json!({}),
                status: ToolCallStatus::Pending,
                thought_signature: None,
            }]),
        });
        msgs.push(AiMessage {
            role: "tool".to_string(),
            content: "{}".to_string(),
            tool_call_id: Some("c1".to_string()),
            name: Some("get_grades".to_string()),
            tool_calls: None,
        });
        for i in 0..20 {
            msgs.push(AiMessage::simple(
                "user",
                format!("{i} {}", "x".repeat(4000)),
            ));
        }
        let (_, body) = build_request_body(&cfg, &msgs, &[], false).unwrap();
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
    }

    #[test]
    fn opencode_session_header_is_stable_and_scoped() {
        let mut cfg = test_config();
        cfg.base_url = "https://opencode.ai/zen/v1".to_string();
        let msgs = vec![AiMessage::simple("user", "hoi")];
        let (name, id) = opencode_session_header(&cfg, &msgs).expect("opencode header");
        assert_eq!(name, "x-opencode-session");
        assert!(id.starts_with("ses_"));
        assert_eq!(id.len(), 36);
        assert!(id[4..].chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(
            id,
            opencode_session_header(&cfg, &msgs).unwrap().1,
            "retry reuses the same session"
        );
        let other = vec![AiMessage::simple("user", "andere vraag")];
        assert_ne!(id, opencode_session_header(&cfg, &other).unwrap().1);
        cfg.chat_session_id = Some("ses_chat_123".to_string());
        assert_eq!(
            opencode_session_header(&cfg, &msgs).unwrap().1,
            "ses_chat_123"
        );
        cfg.base_url = "https://api.openai.com/v1".to_string();
        assert!(opencode_session_header(&cfg, &msgs).is_none());
        assert!(is_opencode("https://api.opencode.ai/v1"));
    }

    #[test]
    fn request_body_sanitises_empty_assistant_and_orphan_tools() {
        use super::super::ToolCallStatus;
        let cfg = test_config();
        let msgs = vec![
            AiMessage::simple("user", "hi"),
            AiMessage {
                role: "assistant".to_string(),
                content: "  ".to_string(),
                tool_call_id: None,
                name: None,
                tool_calls: None,
            },
            AiMessage {
                role: "assistant".to_string(),
                content: "".to_string(),
                tool_call_id: None,
                name: None,
                tool_calls: Some(vec![
                    ToolCall {
                        id: "c1".to_string(),
                        name: "get_grades".to_string(),
                        arguments: serde_json::json!({}),
                        status: ToolCallStatus::Pending,
                        thought_signature: None,
                    },
                    ToolCall {
                        id: "c1".to_string(),
                        name: "get_messages".to_string(),
                        arguments: serde_json::json!({}),
                        status: ToolCallStatus::Pending,
                        thought_signature: None,
                    },
                    ToolCall {
                        id: "".to_string(),
                        name: "".to_string(),
                        arguments: serde_json::json!({}),
                        status: ToolCallStatus::Pending,
                        thought_signature: None,
                    },
                ]),
            },
            AiMessage {
                role: "tool".to_string(),
                content: "{}".to_string(),
                tool_call_id: Some("c1".to_string()),
                name: Some("get_grades".to_string()),
                tool_calls: None,
            },
            AiMessage {
                role: "tool".to_string(),
                content: "{}".to_string(),
                tool_call_id: Some("orphan".to_string()),
                name: Some("nope".to_string()),
                tool_calls: None,
            },
        ];
        let (_, body) = build_request_body(&cfg, &msgs, &[], false).unwrap();
        let wire = body["messages"].as_array().unwrap();
        // user + assistant-with-calls + its tool result; the whitespace-only
        // assistant and the orphan tool message are gone.
        assert_eq!(wire.len(), 3);
        assert_eq!(wire[0]["role"], "user");
        let tcs = wire[1]["tool_calls"].as_array().unwrap();
        // Nameless call dropped, duplicate id made unique.
        assert_eq!(tcs.len(), 2);
        assert_eq!(tcs[0]["id"], "c1");
        assert_ne!(tcs[1]["id"], "c1");
        assert!(tcs[1]["id"].as_str().unwrap().starts_with("call_"));
        assert_eq!(wire[2]["tool_call_id"], "c1");
    }

    #[test]
    fn request_body_omits_empty_tool_calls_array() {
        let cfg = test_config();
        let msgs = vec![AiMessage {
            role: "assistant".to_string(),
            content: "denk".to_string(),
            tool_call_id: None,
            name: None,
            tool_calls: Some(vec![]),
        }];
        let (_, body) = build_request_body(&cfg, &msgs, &[], false).unwrap();
        let wire = body["messages"].as_array().unwrap();
        assert_eq!(wire.len(), 1);
        assert!(wire[0].get("tool_calls").is_none());
    }

    #[test]
    fn delta_with_new_id_starts_new_entry() {
        let mut content = String::new();
        let mut calls = std::collections::BTreeMap::new();
        let d1 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"get_grades","arguments":"{\"to"}}]}}]}"#;
        let d2 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_b","function":{"name":"get_messages","arguments":"{\"fo"}}]}}]}"#;
        let d3 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"p\":5}"}}]}}]}"#;
        let d4 = r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"o\":\"x\"}"}}]}}]}"#;
        assert_eq!(apply_stream_delta(d1, &mut content, &mut calls), None);
        assert_eq!(apply_stream_delta(d2, &mut content, &mut calls), None);
        assert_eq!(apply_stream_delta(d3, &mut content, &mut calls), None);
        assert_eq!(apply_stream_delta(d4, &mut content, &mut calls), None);
        assert_eq!(calls.len(), 2);
        assert_eq!(calls.get(&0).unwrap().arguments, "{\"top\":5}");
        assert_eq!(calls.get(&1).unwrap().arguments, "{\"foo\":\"x\"}");
        assert_eq!(calls.get(&1).unwrap().id, "call_b");
    }

    #[test]
    fn delta_assembly_concatenates_text_and_tool_args() {
        let mut content = String::new();
        let mut calls = std::collections::BTreeMap::new();
        let d1 = r#"{"choices":[{"delta":{"content":"Hallo","tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_grades","arguments":"{\"to"}}]}}]}"#;
        let d2 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"p\":5}"}}]}}]}"#;
        assert_eq!(
            apply_stream_delta(d1, &mut content, &mut calls),
            Some("Hallo".to_string())
        );
        assert_eq!(apply_stream_delta(d2, &mut content, &mut calls), None);
        assert_eq!(content, "Hallo");
        assert_eq!(apply_stream_delta("[DONE]", &mut content, &mut calls), None);
        assert_eq!(
            apply_stream_delta("not json", &mut content, &mut calls),
            None
        );
        let entry = calls.get(&0).unwrap();
        assert_eq!(entry.id, "call_1");
        assert_eq!(entry.name, "get_grades");
        assert_eq!(entry.arguments, "{\"top\":5}");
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
    fn build_request_body_returns_too_large_error() {
        let mut cfg = test_config();
        cfg.base_url = "https://api.groq.com/openai/v1".to_string();
        cfg.provider = AiProviderType::OpenAICompatible;
        cfg.model = "openai/gpt-oss-20b".to_string();
        let msgs = vec![
            AiMessage::simple("system", "S".repeat(40_000)),
            AiMessage::simple("user", "vraag"),
        ];
        let tools = vec![ToolDef {
            name: "get_grades".to_string(),
            pack: "grades".to_string(),
            description: "D".repeat(40_000),
            parameters: serde_json::json!({"type": "object", "properties": {}}),
        }];
        let err = build_request_body(&cfg, &msgs, &tools, false).unwrap_err();
        assert!(err.to_lowercase().contains("verzoek te groot"), "{err}");
    }

    #[test]
    fn groq_gpt_oss_sends_low_reasoning_effort() {
        let mut cfg = test_config();
        cfg.base_url = "https://api.groq.com/openai/v1".to_string();
        cfg.provider = AiProviderType::OpenAICompatible;
        cfg.model = "openai/gpt-oss-120b".to_string();
        let msgs = vec![AiMessage::simple("user", "hoi")];
        let (_, body) = build_request_body(&cfg, &msgs, &[], false).unwrap();
        assert_eq!(body["reasoning_effort"], "low");

        cfg.model = "llama-3.3-70b-versatile".to_string();
        let (_, body) = build_request_body(&cfg, &msgs, &[], false).unwrap();
        assert!(body.get("reasoning_effort").is_none());

        cfg.base_url = "https://api.openai.com/v1".to_string();
        cfg.model = "openai/gpt-oss-20b".to_string();
        let (_, body) = build_request_body(&cfg, &msgs, &[], false).unwrap();
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn provider_error_keeps_groq_tool_use_failed_marker() {
        let raw = r#"{"error":{"message":"Tool call validation failed","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"..."}}"#;
        let msg = provider_error_message(400, raw);
        assert!(msg.contains("tool_use_failed"), "{msg}");
        // Groq can omit the type; the marker must still survive.
        let raw = r#"{"error":{"message":"Tool call validation failed","code":"tool_use_failed"}}"#;
        let msg = provider_error_message(400, raw);
        assert!(msg.contains("tool_use_failed"), "{msg}");
        let msg = provider_error_message(
            400,
            r#"{"error":{"message":"Bad request","type":"invalid_request_error"}}"#,
        );
        assert!(!msg.contains("tool_use_failed"), "{msg}");
    }
}
