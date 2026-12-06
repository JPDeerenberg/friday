//! Model profiles: hard context budgets per provider/model class.
//!
//! Mirrors `src/lib/ai-profile.ts` and reads the same
//! `shared/ai-spec/profiles.json`. `ai-profile.test.ts` plus the unit tests
//! here keep both loaders in step.

use std::collections::HashMap;
use std::sync::OnceLock;

static PROFILES_JSON: &str = include_str!("../../../shared/ai-spec/profiles.json");

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProfile {
    pub name: String,
    pub input_target_tokens: usize,
    pub history_tokens: usize,
    pub tool_result_max_chars: usize,
    pub turn_max_chars: usize,
    pub max_tokens: usize,
    pub max_tools: usize,
    pub max_rounds: usize,
    /// Default per-minute token budget; None = unlimited/unknown.
    #[serde(default)]
    pub tpm: Option<u64>,
    pub temperature: f64,
    /// `None` keeps the provider default (full profile).
    #[serde(default)]
    pub parallel_tool_calls: Option<bool>,
    pub prompt: String,
    pub history_summary: String,
}

impl AiProfile {
    /// Deterministic summary means no extra LLM call on overflow.
    pub fn deterministic_summary(&self) -> bool {
        self.history_summary == "deterministic"
    }

    /// `core` sends only CORE + plan/tests prompt sections.
    pub fn core_prompt(&self) -> bool {
        self.prompt == "core"
    }

    /// `full` keeps the legacy tool list inside the prompt.
    pub fn full_prompt(&self) -> bool {
        self.prompt == "full"
    }
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoRules {
    providers: HashMap<String, String>,
    model_pattern: String,
    default: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfilesFile {
    profiles: HashMap<String, AiProfile>,
    auto: AutoRules,
    #[allow(dead_code)]
    version: u32,
    #[allow(dead_code)]
    default: String,
}

fn spec() -> &'static ProfilesFile {
    static SPEC: OnceLock<ProfilesFile> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(PROFILES_JSON).expect("shared/ai-spec/profiles.json must parse")
    })
}

pub fn profile(name: &str) -> AiProfile {
    spec().profiles.get(name).cloned().unwrap_or_else(|| {
        spec()
            .profiles
            .get(&spec().auto.default)
            .expect("auto default profile must exist")
            .clone()
    })
}

/// Resolve the active profile from provider + model + user override.
pub fn pick_profile(provider: &str, model: &str, user_setting: &str) -> AiProfile {
    match user_setting {
        "lite" | "standard" | "full" => return profile(user_setting),
        _ => {}
    }
    if let Some(name) = spec().auto.providers.get(&provider.to_lowercase()) {
        return profile(name);
    }
    if let Ok(re) = regex::Regex::new(&spec().auto.model_pattern) {
        if re.is_match(model) {
            return profile("lite");
        }
    }
    profile(&spec().auto.default)
}

/// One step leaner on context overflow; `lite` is the floor.
pub fn downgrade(current: &AiProfile) -> AiProfile {
    match current.name.as_str() {
        "full" => profile("standard"),
        "standard" => profile("lite"),
        _ => current.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_reproduces_current_numbers() {
        let p = profile("full");
        assert_eq!(p.history_tokens, 24000);
        assert_eq!(p.tool_result_max_chars, 6000);
        assert_eq!(p.turn_max_chars, 24000);
        assert_eq!(p.max_tokens, 8192);
    }

    #[derive(serde::Deserialize)]
    struct Case {
        provider: String,
        model: String,
        setting: String,
        expected: String,
    }

    #[derive(serde::Deserialize)]
    struct Cases {
        cases: Vec<Case>,
    }

    #[test]
    fn shared_profile_cases_resolve_identically() {
        let cases: Cases =
            serde_json::from_str(include_str!("../../../shared/ai-spec/profile-cases.json"))
                .expect("profile-cases.json must parse");
        for c in cases.cases {
            assert_eq!(
                pick_profile(&c.provider, &c.model, &c.setting).name,
                c.expected,
                "{}/{} ({})",
                c.provider,
                c.model,
                c.setting
            );
        }
    }

    #[test]
    fn auto_picks_lite_for_groq_and_small_models() {
        assert_eq!(pick_profile("groq", "llama-3.3-70b", "auto").name, "lite");
        assert_eq!(
            pick_profile("openai_compatible", "openai/gpt-oss-120b", "auto").name,
            "lite"
        );
        assert_eq!(pick_profile("openai", "gpt-4.1-mini", "auto").name, "lite");
        assert_eq!(
            pick_profile("deepseek", "deepseek-chat", "auto").name,
            "standard"
        );
    }

    #[test]
    fn user_override_wins() {
        assert_eq!(pick_profile("groq", "llama", "full").name, "full");
        assert_eq!(pick_profile("openai", "gpt-4.1", "lite").name, "lite");
    }

    #[test]
    fn downgrade_stops_at_lite() {
        assert_eq!(downgrade(&profile("full")).name, "standard");
        assert_eq!(downgrade(&profile("standard")).name, "lite");
        assert_eq!(downgrade(&profile("lite")).name, "lite");
    }
}
