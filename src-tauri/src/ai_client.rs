//! Unified AI client that delegates to the appropriate provider.
//! Supports OpenAI, Anthropic, Gemini, and OpenAI-compatible providers.

use crate::ai::providers::get_provider;

/// Re-export for backwards compatibility with existing code.
pub use crate::ai::providers::AiConfig;
pub use crate::ai::providers::AiMessage;

/// Send a chat message and return just the text response.
/// This is the version WITHOUT Magister data access — no tools are passed to the AI.
pub async fn send_chat(config: &AiConfig, messages: &[AiMessage]) -> Result<String, String> {
    validate_config(config)?;

    let provider = get_provider(&config.provider);

    // Do NOT pass tools — this function can't execute them (no MagisterClient).
    let result = provider.chat(config, messages, &[]).await?;

    // Return whatever text the AI replied with.
    if result.content.trim().is_empty() {
        Ok("Ik kan je vraag niet beantwoorden zonder toegang tot je schoolgegevens. Schakel 'Schoolgegevens toegang' in in de AI-instellingen voor gepersonaliseerde antwoorden.".to_string())
    } else {
        Ok(result.content)
    }
}

/// Validate the API key against the configured provider.
pub async fn validate_api_key(config: &AiConfig) -> Result<bool, String> {
    validate_config(config)?;
    let provider = get_provider(&config.provider);
    provider.validate_key(config).await
}

/// List available models for the configured provider.
pub async fn list_models(config: &AiConfig) -> Result<Vec<String>, String> {
    validate_config(config)?;
    let provider = get_provider(&config.provider);
    provider.list_models(config).await
}

/// Resolve the prompt/tool layout and the effective profile for a config.
/// Compact layout always uses the `lite` budget values, whatever the AI mode.
pub fn resolve_layout(
    config: &AiConfig,
    profile: &crate::ai::profile::AiProfile,
) -> (&'static str, crate::ai::profile::AiProfile) {
    let layout =
        crate::ai::profile::tool_layout(config.provider.as_key(), &config.base_url, &profile.name);
    (
        layout,
        crate::ai::profile::profile_for_layout(profile, layout),
    )
}

/// Static system prompt for a layout; contains no date, time or per-turn input.
pub fn static_system_prompt(layout: &str) -> String {
    crate::ai::spec::render_static_prompt(layout)
}

/// Static no-tools system prompt, matching the web `buildWebStaticPrompt(layout, false)`.
pub fn static_no_tools_system_prompt() -> String {
    let sections = crate::ai::spec::prompt_sections();
    [
        sections.head.as_str(),
        sections.no_tools.as_str(),
        sections.tail_shared.as_str(),
    ]
    .into_iter()
    .filter(|p| !p.trim().is_empty())
    .collect::<Vec<_>>()
    .join("\n\n")
}

/// Per-turn dynamic system block: NOW sentence, notes and page context.
pub fn dynamic_system_block(
    page_context: Option<&str>,
    notes: Option<&crate::commands::ai_notes::NotesPrompt>,
    now_block: &str,
) -> String {
    let notes_block = notes.map(|n| {
        crate::commands::ai_notes::format_notes_block(
            &n.content,
            n.revision,
            &n.updated_by,
            n.writable,
        )
    });
    crate::ai::spec::render_dynamic_block(&crate::ai::spec::DynamicPromptInput {
        now: now_block,
        notes: notes_block.as_deref(),
        context: page_context,
    })
}

fn validate_config(config: &AiConfig) -> Result<(), String> {
    if !config.enabled || config.api_key.is_empty() {
        return Err("AI is niet geconfigureerd. Ga naar Instellingen > AI om een API-sleutel in te stellen.".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::time::today_amsterdam;

    #[test]
    fn no_tools_static_prompt_is_dateless_and_dynamic_block_has_real_date() {
        let static_prompt = static_no_tools_system_prompt();
        let now = crate::ai::time::format_now_block();
        let today = today_amsterdam();
        assert!(static_prompt.contains("geen directe toegang"));
        assert!(static_prompt.contains("Veiligheid:"));
        assert!(!static_prompt.contains("NU:"));
        assert!(!static_prompt.contains(&today));
        assert!(!static_prompt.contains("Agenda: gebruik get_calendar_events"));
        let dynamic = dynamic_system_block(Some("Testpagina"), None, &now);
        assert!(dynamic.contains("NU:"), "moet het NU-blok bevatten");
        assert!(
            dynamic.contains(&today),
            "moet de echte Amsterdamse datum {} bevatten",
            today
        );
        assert!(dynamic.contains("Gebruik deze datum als 'vandaag'"));
        assert!(dynamic.contains("Testpagina"));
        assert!(
            !dynamic.contains("get_current_time"),
            "get_current_time hoort niet meer in de prompt (T3.1)"
        );
    }

    #[test]
    fn dynamic_block_carries_date_context_with_and_without_page() {
        let now = crate::ai::time::format_now_block();
        let with_page = dynamic_system_block(Some("Testpagina"), None, &now);
        let without_page = dynamic_system_block(None, None, &now);
        assert!(with_page.contains("NU:"));
        assert!(without_page.contains("NU:"));
        assert!(with_page.contains("Testpagina"));
        assert!(!without_page.contains("Huidige context van de app:"));
    }

    #[test]
    fn layout_helpers_match_tool_layout_and_split_static_dynamic() {
        let mut groq = AiConfig::default();
        groq.provider = crate::ai::providers::AiProviderType::OpenAICompatible;
        groq.base_url = "https://api.groq.com/openai/v1".to_string();
        groq.model = "gpt-oss-120b".to_string();
        groq.ai_mode = "full".to_string();
        let raw =
            crate::ai::profile::pick_profile(groq.provider.as_key(), &groq.model, &groq.ai_mode);
        let (layout, effective) = resolve_layout(&groq, &raw);
        assert_eq!(layout, "compact");
        assert_eq!(effective.name, "lite");
        let static_prompt = static_system_prompt(layout);
        assert!(static_prompt.contains("Tools: gebruik `agenda`"));
        assert!(!static_prompt.contains("NU:"));
        assert!(!static_prompt.contains("Agenda: gebruik get_calendar_events"));
        let dynamic = dynamic_system_block(
            Some("Pagina: Instellingen"),
            None,
            "NU: vrijdag 2 oktober 2026, 14:35",
        );
        assert!(dynamic.contains("NU: vrijdag 2 oktober 2026, 14:35"));
        assert!(dynamic.contains("Pagina: Instellingen"));

        let openai = AiConfig::default();
        let raw = crate::ai::profile::pick_profile(openai.provider.as_key(), &openai.model, "full");
        let (layout, effective) = resolve_layout(&openai, &raw);
        assert_eq!(layout, "full");
        assert_eq!(effective.name, "full");
        let static_prompt = static_system_prompt(layout);
        assert!(static_prompt.contains("Agenda: gebruik get_calendar_events"));
        assert!(!static_prompt.contains("NU:"));
    }
}
