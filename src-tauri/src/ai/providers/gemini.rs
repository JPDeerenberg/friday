use async_trait::async_trait;
use serde_json::Value;

use super::super::tools::ToolDef;
use super::*;

/// Google Gemini provider.
pub struct GeminiProvider;

const API_BASE: &str = "https://generativelanguage.googleapis.com";

/// Gemini 3 tool calls ("thought signatures") are only supported on v1beta;
/// v1 rejects function calling ("Function calling is not enabled for api
/// version v1"). Always use v1beta for generateContent, with or without tools.
fn generate_url(model: &str) -> String {
    let model = model.strip_prefix("models/").unwrap_or(model);
    format!("{API_BASE}/v1beta/models/{model}:generateContent")
}

fn models_url() -> String {
    format!("{API_BASE}/v1beta/models")
}

/// `list_models` response: keep only models that can generate content and
/// strip the `models/` prefix (that is what the Settings field expects).
fn parse_models_response(body: &Value) -> Vec<String> {
    body.get("models")
        .and_then(|m| m.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|model| {
                    let methods = model
                        .get("supportedGenerationMethods")
                        .and_then(|v| v.as_array())?;
                    if !methods
                        .iter()
                        .any(|method| method.as_str() == Some("generateContent"))
                    {
                        return None;
                    }
                    let name = model.get("name").and_then(|v| v.as_str())?;
                    let id = name.strip_prefix("models/").unwrap_or(name);
                    if id.is_empty() {
                        None
                    } else {
                        Some(id.to_string())
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Gemini `contents[]` for the request: system messages are separate, tool
/// results are `functionResponse`, and assistant tool calls echo the
/// `thoughtSignature` verbatim (Gemini 3 requires it on the follow-up).
fn build_contents(messages: &[AiMessage]) -> Vec<Value> {
    messages
        .iter()
        .filter(|m| m.role != "system")
        .map(|m| {
            let gemini_role = match m.role.as_str() {
                "assistant" => "model",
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
                let mut parts: Vec<Value> = if m.content.is_empty() {
                    vec![]
                } else {
                    vec![serde_json::json!({"text": m.content})]
                };
                if let Some(tcs) = &m.tool_calls {
                    for tc in tcs {
                        let mut part = serde_json::json!({
                            "functionCall": {
                                "name": tc.name,
                                "args": tc.arguments
                            }
                        });
                        if let Some(signature) =
                            tc.thought_signature.as_deref().filter(|s| !s.is_empty())
                        {
                            part["thoughtSignature"] = Value::String(signature.to_string());
                        }
                        parts.push(part);
                    }
                }
                serde_json::json!({
                    "role": gemini_role,
                    "parts": parts
                })
            } else {
                serde_json::json!({
                    "role": gemini_role,
                    "parts": [{"text": m.content}]
                })
            }
        })
        .collect()
}

/// Parse text parts + function calls (and their thought signatures) from a
/// `generateContent` response.
fn parse_response(body: &Value) -> (String, Vec<ToolCall>) {
    let parts = body
        .get("candidates")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("content"))
        .and_then(|ct| ct.get("parts"))
        .and_then(|p| p.as_array());

    let content = parts
        .map(|arr| {
            arr.iter()
                .filter_map(|part| {
                    if part.get("functionCall").is_none() {
                        part.get("text").and_then(|t| t.as_str())
                    } else {
                        None
                    }
                })
                .collect::<Vec<&str>>()
                .join("\n")
        })
        .unwrap_or_default();

    let mut tool_calls = Vec::new();
    if let Some(parts) = parts {
        for (i, part) in parts.iter().enumerate() {
            if let Some(fc) = part.get("functionCall") {
                let name = fc
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let arguments = fc.get("args").cloned().unwrap_or(Value::Null);
                let thought_signature = part
                    .get("thoughtSignature")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());

                tool_calls.push(ToolCall {
                    id: format!("fc_{}", i),
                    name,
                    arguments,
                    status: ToolCallStatus::Pending,
                    thought_signature,
                });
            }
        }
    }

    (content, tool_calls)
}

fn build_request_body(config: &AiConfig, messages: &[AiMessage], tools: &[ToolDef]) -> Value {
    // System instructions are separate from contents[].
    let system_prompts: Vec<String> = messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.clone())
        .collect();

    let profile =
        crate::ai::profile::pick_profile(config.provider.as_key(), &config.model, &config.ai_mode);
    let mut request_body = serde_json::json!({
        "contents": build_contents(messages),
        "generationConfig": {
            "maxOutputTokens": profile.max_tokens,
            "temperature": profile.temperature,
        }
    });

    if !system_prompts.is_empty() {
        request_body["systemInstruction"] = serde_json::json!({
            "parts": [{"text": system_prompts.join("\n\n")}]
        });
    }

    // Gemini uses "functionDeclarations" for tool calling.
    if !tools.is_empty() {
        let tool_configs: Vec<Value> = tools
            .iter()
            .map(|t| {
                serde_json::json!({
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters,
                })
            })
            .collect();

        request_body["tools"] = serde_json::json!([{
            "functionDeclarations": tool_configs
        }]);
    }
    request_body
}

#[async_trait]
impl AiProvider for GeminiProvider {
    async fn validate_key(&self, config: &AiConfig) -> Result<bool, String> {
        // Keep the key out of the URL (proxy logs, Referer, error traces).
        let client = super::ai_http_client();
        let resp = client
            .get(models_url())
            .header("x-goog-api-key", &config.api_key)
            .send()
            .await
            .map_err(|e| format!("Verbinding mislukt: {}", e))?;
        Ok(resp.status().is_success())
    }

    async fn list_models(&self, config: &AiConfig) -> Result<Vec<String>, String> {
        let client = super::ai_http_client();
        let resp = client
            .get(models_url())
            .header("x-goog-api-key", &config.api_key)
            .send()
            .await
            .map_err(|e| format!("Verbinding mislukt: {}", e))?;
        let status = resp.status();
        let raw_body = resp
            .text()
            .await
            .map_err(|e| format!("Kon antwoord niet lezen: {}", e))?;
        if !status.is_success() {
            let error_msg = extract_error_message(&raw_body, 500);
            log::error!("Gemini API error ({}): {}", status.as_u16(), error_msg);
            return Err(format!("Gemini-fout ({}): {}", status.as_u16(), error_msg));
        }
        let body: Value = serde_json::from_str(&raw_body)
            .map_err(|e| format!("Kon antwoord niet lezen: {}", e))?;
        Ok(parse_models_response(&body))
    }

    async fn chat(
        &self,
        config: &AiConfig,
        messages: &[AiMessage],
        tools: &[ToolDef],
    ) -> Result<AiChatResult, String> {
        let url = generate_url(&config.model);
        let client = super::ai_http_client();
        let request_body = build_request_body(config, messages, tools);

        let response = client
            .post(&url)
            .header("x-goog-api-key", &config.api_key)
            .header("Content-Type", "application/json")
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
            let error_msg = extract_error_message(&raw_body, 500);
            log::error!("Gemini API error ({}): {}", status.as_u16(), error_msg);
            return Err(format!("Gemini-fout ({}): {}", status.as_u16(), error_msg));
        }

        let body: Value = serde_json::from_str(&raw_body)
            .map_err(|e| format!("Kon antwoord niet lezen: {}", e))?;
        let (content, tool_calls) = parse_response(&body);

        Ok(AiChatResult {
            content,
            tool_calls,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generate_url_uses_v1beta_and_strips_model_prefix() {
        assert_eq!(
            generate_url("gemini-2.5-flash"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(
            generate_url("models/gemini-3-pro"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:generateContent"
        );
        assert!(generate_url("x").contains("/v1beta/"));
        assert!(!generate_url("x").contains("/v1/"));
        assert_eq!(
            models_url(),
            "https://generativelanguage.googleapis.com/v1beta/models"
        );
    }

    #[test]
    fn list_models_filters_generate_content_and_strips_prefix() {
        let body = serde_json::json!({
            "models": [
                {"name": "models/gemini-2.5-flash", "supportedGenerationMethods": ["generateContent", "countTokens"]},
                {"name": "models/text-embedding-004", "supportedGenerationMethods": ["embedContent"]},
                {"name": "models/gemini-3-pro", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/no-methods"}
            ]
        });
        assert_eq!(
            parse_models_response(&body),
            vec!["gemini-2.5-flash".to_string(), "gemini-3-pro".to_string()]
        );
        assert!(parse_models_response(&serde_json::json!({})).is_empty());
    }

    #[test]
    fn assistant_tool_call_echoes_thought_signature() {
        let messages = vec![
            AiMessage::simple("user", "pak mijn cijfers"),
            AiMessage {
                role: "assistant".to_string(),
                content: String::new(),
                tool_call_id: None,
                name: None,
                tool_calls: Some(vec![ToolCall {
                    id: "fc_0".to_string(),
                    name: "get_grades".to_string(),
                    arguments: serde_json::json!({"year": 2026}),
                    status: ToolCallStatus::Pending,
                    thought_signature: Some("sig-abc".to_string()),
                }]),
            },
            AiMessage {
                role: "tool".to_string(),
                content: "{\"ok\":true}".to_string(),
                tool_call_id: Some("fc_0".to_string()),
                name: Some("get_grades".to_string()),
                tool_calls: None,
            },
        ];
        let contents = build_contents(&messages);
        let call_part = &contents[1]["parts"][0];
        assert_eq!(call_part["functionCall"]["name"], "get_grades");
        assert_eq!(call_part["thoughtSignature"], "sig-abc");
        // Tool result is a functionResponse on the user role.
        assert_eq!(contents[2]["role"], "user");
        assert_eq!(
            contents[2]["parts"][0]["functionResponse"]["name"],
            "get_grades"
        );
    }

    #[test]
    fn response_parses_function_call_signature() {
        let body = serde_json::json!({
            "candidates": [{
                "content": {
                    "parts": [
                        {"text": "Even kijken."},
                        {
                            "functionCall": {"name": "get_grades", "args": {"year": 2026}},
                            "thoughtSignature": "sig-xyz"
                        }
                    ]
                }
            }]
        });
        let (content, calls) = parse_response(&body);
        assert_eq!(content, "Even kijken.");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "get_grades");
        assert_eq!(calls[0].arguments["year"], 2026);
        assert_eq!(calls[0].thought_signature.as_deref(), Some("sig-xyz"));
    }
}
