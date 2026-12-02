//! Shared test/toetsweek detection (single source of truth:
//! `shared/ai-spec/test-signals.json`).
//!
//! TS twin: `src/lib/test-detection.ts` — same tokenisation (split on
//! non-alphanumeric, no regex crate), same matching (tokens
//! case-insensitive, uppercaseOnlyTokens only when written uppercase in
//! the original, negativePhrases on the lower-cased text), same output
//! shape `{ isTest, source, hint }`.

static TEST_SIGNALS_JSON: &str = include_str!("../../../shared/ai-spec/test-signals.json");

#[derive(Debug, Clone)]
pub struct TestSignals {
    pub info_types: Vec<i64>,
    pub tokens: Vec<String>,
    pub uppercase_only_tokens: Vec<String>,
    pub compound_suffixes: Vec<String>,
    pub compound_prefixes: Vec<String>,
    pub code_pattern: Option<String>,
    pub exclusions: Vec<String>,
    pub negative_phrases: Vec<String>,
    pub low_signal_phrases: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestDetection {
    pub is_test: bool,
    /// "high" | "medium" | "low" | None
    pub confidence: Option<String>,
    /// "infotype" | "opmerking" | "aantekening" | "inhoud" | "omschrijving" | "titel" | None
    pub source: Option<String>,
    /// Trimmed note text, if any.
    pub hint: Option<String>,
}

fn test_signals_static() -> &'static TestSignals {
    static SIGNALS: std::sync::OnceLock<TestSignals> = std::sync::OnceLock::new();
    SIGNALS.get_or_init(|| {
        let parsed: serde_json::Value = serde_json::from_str(TEST_SIGNALS_JSON)
            .expect("shared/ai-spec/test-signals.json must parse");
        let get_strs = |key: &str| -> Vec<String> {
            parsed
                .get(key)
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default()
        };
        TestSignals {
            info_types: parsed
                .get("infoTypes")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_i64()).collect())
                .unwrap_or_default(),
            tokens: get_strs("tokens"),
            uppercase_only_tokens: get_strs("uppercaseOnlyTokens"),
            compound_suffixes: get_strs("compoundSuffixes"),
            compound_prefixes: get_strs("compoundPrefixes"),
            code_pattern: parsed
                .get("codePattern")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            exclusions: get_strs("exclusions"),
            negative_phrases: get_strs("negativePhrases"),
            low_signal_phrases: get_strs("lowSignalPhrases"),
        }
    })
}

/// Parsed test signals from the shared spec.
pub fn test_signals() -> &'static TestSignals {
    test_signals_static()
}

fn trimmed_or_none(v: Option<&str>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Split on non-alphanumeric characters (unicode-aware, like TS `/[^\p{L}\p{N}]+/u`).
fn split_tokens(text: &str) -> Vec<&str> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SignalKind {
    Signal,
    Low,
}

/// Match exact tokens, compounds (luistertoets/toetsweek) and codes (SO3).
fn text_signal(text: &str, signals: &TestSignals) -> Option<SignalKind> {
    let lower = text.to_lowercase();
    if signals
        .negative_phrases
        .iter()
        .any(|p| lower.contains(&p.to_lowercase()))
    {
        return None;
    }
    let raw_tokens = split_tokens(text);
    let excluded: Vec<String> = signals
        .exclusions
        .iter()
        .map(|e| e.to_lowercase())
        .collect();
    let filtered: Vec<&str> = raw_tokens
        .iter()
        .copied()
        .filter(|t| !excluded.contains(&t.to_lowercase()))
        .collect();
    if filtered.is_empty() {
        return None;
    }
    let lower_tokens: Vec<String> = filtered.iter().map(|t| t.to_lowercase()).collect();
    if signals
        .low_signal_phrases
        .iter()
        .any(|p| lower.contains(&p.to_lowercase()))
    {
        return Some(SignalKind::Low);
    }
    if signals
        .tokens
        .iter()
        .any(|tok| lower_tokens.iter().any(|t| t == &tok.to_lowercase()))
    {
        return Some(SignalKind::Signal);
    }
    if signals
        .uppercase_only_tokens
        .iter()
        .any(|tok| filtered.iter().any(|t| *t == tok))
    {
        return Some(SignalKind::Signal);
    }
    if let Some(pattern) = &signals.code_pattern {
        if let Ok(re) = regex::Regex::new(pattern) {
            if filtered.iter().any(|t| re.is_match(t)) {
                return Some(SignalKind::Signal);
            }
        }
    }
    for token in &lower_tokens {
        if signals
            .compound_suffixes
            .iter()
            .any(|s| token.len() > s.len() && token.ends_with(&s.to_lowercase()))
            || signals
                .compound_prefixes
                .iter()
                .any(|p| token.len() > p.len() && token.starts_with(&p.to_lowercase()))
        {
            return Some(SignalKind::Signal);
        }
    }
    None
}

fn detection(
    confidence: Option<&str>,
    source: Option<&str>,
    hint: Option<String>,
) -> TestDetection {
    TestDetection {
        is_test: matches!(confidence, Some("high") | Some("medium")),
        confidence: confidence.map(|s| s.to_string()),
        source: source.map(|s| s.to_string()),
        hint,
    }
}

/// Detect whether a calendar event is a test. Personal events (`event_type == 1`)
/// are always skipped.
pub fn detect_test(
    event_type: i64,
    info_type: i64,
    opmerking: Option<&str>,
    aantekening: Option<&str>,
) -> TestDetection {
    detect_test_ext(
        event_type,
        info_type,
        opmerking,
        aantekening,
        None,
        None,
        None,
    )
}

/// Wider v2 detection: homework text and assignment title count as medium.
#[allow(clippy::too_many_arguments)]
pub fn detect_test_ext(
    event_type: i64,
    info_type: i64,
    opmerking: Option<&str>,
    aantekening: Option<&str>,
    inhoud: Option<&str>,
    omschrijving: Option<&str>,
    titel: Option<&str>,
) -> TestDetection {
    if event_type == 1 {
        return detection(None, None, None);
    }
    let signals = test_signals();
    let opm = trimmed_or_none(opmerking);
    let aant = trimmed_or_none(aantekening);
    if signals.info_types.contains(&info_type) {
        return detection(Some("high"), Some("infotype"), opm.or(aant));
    }
    if let Some(ref t) = opm {
        if text_signal(t, signals) == Some(SignalKind::Signal) {
            return detection(Some("high"), Some("opmerking"), opm);
        }
    }
    if let Some(ref t) = aant {
        if text_signal(t, signals) == Some(SignalKind::Signal) {
            return detection(Some("high"), Some("aantekening"), aant);
        }
    }
    let medium: [(&str, Option<String>); 3] = [
        ("inhoud", trimmed_or_none(inhoud)),
        ("omschrijving", trimmed_or_none(omschrijving)),
        ("titel", trimmed_or_none(titel)),
    ];
    for (source, text) in &medium {
        if let Some(t) = text {
            if text_signal(t, signals) == Some(SignalKind::Signal) {
                return detection(Some("medium"), Some(source), Some(t.clone()));
            }
        }
    }
    for (source, text) in medium
        .iter()
        .chain([("opmerking", opm.clone()), ("aantekening", aant.clone())].iter())
    {
        if let Some(t) = text {
            if text_signal(t, signals) == Some(SignalKind::Low) {
                return detection(Some("low"), Some(source), Some(t.clone()));
            }
        }
    }
    detection(None, None, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Case {
        event_type: i64,
        info_type: i64,
        opmerking: Option<&'static str>,
        aantekening: Option<&'static str>,
        is_test: bool,
        source: Option<&'static str>,
        hint: Option<&'static str>,
    }

    /// Same case table as `shared/ai-spec/test-signals.cases.json`
    /// (covered on the TS side by `src/lib/test-detection.test.ts`).
    fn cases() -> Vec<Case> {
        vec![
            Case {
                event_type: 13,
                info_type: 0,
                opmerking: Some("Toets: BV4 schk extra tijd"),
                aantekening: None,
                is_test: true,
                source: Some("opmerking"),
                hint: Some("Toets: BV4 schk extra tijd"),
            },
            Case {
                event_type: 13,
                info_type: 2,
                opmerking: None,
                aantekening: None,
                is_test: true,
                source: Some("infotype"),
                hint: None,
            },
            Case {
                event_type: 13,
                info_type: 0,
                opmerking: Some("geen toets deze week"),
                aantekening: None,
                is_test: false,
                source: None,
                hint: None,
            },
            Case {
                event_type: 13,
                info_type: 0,
                opmerking: None,
                aantekening: None,
                is_test: false,
                source: None,
                hint: None,
            },
            Case {
                event_type: 1,
                info_type: 0,
                opmerking: Some("Toets wiskunde leren"),
                aantekening: None,
                is_test: false,
                source: None,
                hint: None,
            },
            Case {
                event_type: 13,
                info_type: 0,
                opmerking: None,
                aantekening: Some("morgen proefwerk hoofdstuk 4"),
                is_test: true,
                source: Some("aantekening"),
                hint: Some("morgen proefwerk hoofdstuk 4"),
            },
            Case {
                event_type: 13,
                info_type: 0,
                opmerking: Some("SO hoofdstuk 3"),
                aantekening: None,
                is_test: true,
                source: Some("opmerking"),
                hint: Some("SO hoofdstuk 3"),
            },
            Case {
                event_type: 13,
                info_type: 0,
                opmerking: Some("neem je so mee"),
                aantekening: None,
                is_test: false,
                source: None,
                hint: None,
            },
        ]
    }

    #[test]
    fn shared_case_table_parity() {
        for c in cases() {
            let got = detect_test(c.event_type, c.info_type, c.opmerking, c.aantekening);
            assert_eq!(
                got.is_test,
                c.is_test,
                "is_test for {:?}",
                c.opmerking.or(c.aantekening)
            );
            assert_eq!(
                got.source.as_deref(),
                c.source,
                "source for {:?}",
                c.opmerking.or(c.aantekening)
            );
            assert_eq!(
                got.hint.as_deref(),
                c.hint,
                "hint for {:?}",
                c.opmerking.or(c.aantekening)
            );
        }
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct V2Input {
        #[serde(rename = "Type")]
        event_type: Option<i64>,
        info_type: Option<i64>,
        opmerking: Option<String>,
        aantekening: Option<String>,
        inhoud: Option<String>,
        omschrijving: Option<String>,
        titel: Option<String>,
    }

    #[derive(serde::Deserialize)]
    struct V2Expected {
        #[serde(rename = "isTest")]
        is_test: bool,
        confidence: Option<String>,
        source: Option<String>,
    }

    #[derive(serde::Deserialize)]
    struct V2Case {
        name: String,
        input: V2Input,
        expected: V2Expected,
    }

    #[test]
    fn shared_v2_case_table_parity() {
        let cases: Vec<V2Case> = serde_json::from_str(include_str!(
            "../../../shared/ai-spec/test-detection-cases.json"
        ))
        .expect("test-detection-cases.json must parse");
        assert!(cases.len() >= 40);
        for c in cases {
            let got = detect_test_ext(
                c.input.event_type.unwrap_or(0),
                c.input.info_type.unwrap_or(0),
                c.input.opmerking.as_deref(),
                c.input.aantekening.as_deref(),
                c.input.inhoud.as_deref(),
                c.input.omschrijving.as_deref(),
                c.input.titel.as_deref(),
            );
            assert_eq!(got.is_test, c.expected.is_test, "{}: isTest", c.name);
            assert_eq!(
                got.confidence, c.expected.confidence,
                "{}: confidence",
                c.name
            );
            assert_eq!(got.source, c.expected.source, "{}: source", c.name);
        }
    }

    #[test]
    fn signals_json_has_expected_shape() {
        let s = test_signals();
        assert_eq!(s.info_types, vec![2, 3, 4, 5]);
        assert!(s.tokens.contains(&"toets".to_string()));
        assert!(s.uppercase_only_tokens.contains(&"SO".to_string()));
        assert!(s.negative_phrases.contains(&"geen toets".to_string()));
    }
}
