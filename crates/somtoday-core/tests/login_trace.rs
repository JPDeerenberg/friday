#![cfg(feature = "mock")]

use somtoday_core::auth::{
    exchange_code_traced, refresh_access_token_traced, AuthError, TokenError,
};
use somtoday_core::constants::NATIVE_CLIENT_ID;
use somtoday_core::mock::{MockConfig, MockServer};
use somtoday_core::password::{
    password_login_traced, PasswordLoginError, PASSWORD_FIELD, USERNAME_FIELD,
};
use somtoday_core::probe::{LoginTrace, StateCheck};

fn http_client() -> reqwest::Client {
    magister_core::tls::new_client()
}

fn assert_safe_trace_serialization(trace: &LoginTrace, markers: &[&str]) {
    let json = serde_json::to_string(trace).expect("trace serializes");
    let debug = format!("{trace:?}");
    for marker in markers {
        assert!(!json.contains(marker), "trace JSON leaked {marker}: {json}");
        assert!(!debug.contains(marker), "trace Debug leaked {marker}");
    }
    assert!(
        !json.contains('?'),
        "query string leaked into trace: {json}"
    );
    assert!(!json.contains("code="), "code query leaked into trace");
    assert!(!json.contains("state="), "state query leaked into trace");
    assert!(!json.contains("Bearer"), "auth header leaked into trace");
    assert!(
        !json.contains("Onjuiste"),
        "login error description leaked into trace"
    );
}

#[tokio::test]
async fn password_login_traced_success_is_safe_and_complete() {
    let mut config = MockConfig::default();
    config.valid_username = "marker-username-abc".to_string();
    config.valid_password = "MARKER-PASSWORD-XYZ".to_string();
    let server = MockServer::start_with_config(config).await;
    let cfg = server.state().config();
    let (result, trace) = password_login_traced(
        &http_client(),
        &server.endpoints(),
        &cfg.tenant_uuid,
        &cfg.valid_username,
        &cfg.valid_password,
    )
    .await;
    let tokens = result.expect("login succeeds");
    assert!(trace.success);
    assert_eq!(trace.error_class, None);
    assert_eq!(trace.state, Some(StateCheck::Verified));
    assert!(trace.oauth_error_codes.is_empty());
    assert!(trace.events.iter().any(|event| event.kind == "get"));
    assert!(trace.events.iter().any(|event| event.kind == "post"));
    assert!(trace.events.iter().any(|event| event.kind == "callback"));
    assert!(trace
        .events
        .iter()
        .any(|event| event.kind == "token_request" && event.status == Some(200)));
    let page = trace.login_pages.first().expect("login page trace");
    assert!(page.has_username);
    assert!(page.has_password);
    assert!(!page.sso_links_present);
    assert_eq!(page.sso_provider_count, 0);
    assert!(page.field_names.contains(&USERNAME_FIELD.to_string()));
    assert!(page.field_names.contains(&PASSWORD_FIELD.to_string()));

    let token = trace.token.as_ref().expect("token exchange trace");
    assert_eq!(token.status, Some(200));
    assert_eq!(token.expires_in, Some(3600));
    assert!(token.refresh_token_present);
    assert!(!token.refresh_rotated);
    for claim in ["sub", "given_name", "orgname", "affiliation", "leerlingen"] {
        assert!(
            token.claim_names.contains(&claim.to_string()),
            "missing claim name {claim}: {:?}",
            token.claim_names
        );
    }
    // Values (not claim names) must never appear.
    assert!(!serde_json::to_string(&trace)
        .unwrap()
        .contains("Fixture College"));
    assert!(!serde_json::to_string(&trace).unwrap().contains("Fixture"));
    assert!(trace.refresh.is_none());

    assert_safe_trace_serialization(
        &trace,
        &[
            &cfg.valid_password,
            &cfg.valid_username,
            &cfg.tenant_uuid,
            &tokens.access_token,
            &tokens.refresh_token,
            "mock-code",
            "mock-access",
            "mock-refresh",
        ],
    );
    server.shutdown().await;
}

#[tokio::test]
async fn password_login_traced_wrong_password_is_safe() {
    let mut config = MockConfig::default();
    config.valid_username = "marker-username-abc".to_string();
    config.valid_password = "MARKER-CORRECT-PASSWORD".to_string();
    let server = MockServer::start_with_config(config).await;
    let cfg = server.state().config();
    let wrong = "MARKER-WRONG-PASSWORD-QQQ";
    let (result, trace) = password_login_traced(
        &http_client(),
        &server.endpoints(),
        &cfg.tenant_uuid,
        &cfg.valid_username,
        wrong,
    )
    .await;
    let error = result.unwrap_err();
    assert_eq!(error, PasswordLoginError::WrongCredentials);
    assert!(!format!("{error} {error:?}").contains(wrong));
    assert!(!trace.success);
    assert_eq!(trace.error_class.as_deref(), Some("wrong_credentials"));
    assert!(!trace.login_pages.is_empty());
    assert!(trace.token.is_none());
    assert!(trace
        .events
        .iter()
        .any(|event| event.kind == "post" && event.status == Some(200)));
    assert_safe_trace_serialization(
        &trace,
        &[
            wrong,
            &cfg.valid_password,
            &cfg.valid_username,
            &cfg.tenant_uuid,
            "mock-code",
            "mock-access",
            "mock-refresh",
        ],
    );
    server.shutdown().await;
}

#[tokio::test]
async fn exchange_code_traced_failure_records_only_error_code_and_status() {
    let server = MockServer::start().await;
    let code_marker = "MARKER-CODE-XYZ";
    let verifier_marker = "MARKER-VERIFIER-ABC";
    let tenant_marker = "tenant-marker-123";
    let (result, trace) = exchange_code_traced(
        &http_client(),
        &server.endpoints(),
        code_marker,
        verifier_marker,
        Some(tenant_marker),
    )
    .await;
    let error = result.unwrap_err();
    assert_eq!(
        error,
        AuthError::Token(TokenError::Rejected {
            status: 400,
            oauth_error: Some("invalid_grant".to_string())
        })
    );
    let rendered = format!("{error} {error:?}");
    assert!(!rendered.contains(code_marker));
    assert!(!rendered.contains(verifier_marker));
    assert!(!rendered.contains(tenant_marker));
    assert!(!trace.success);
    assert_eq!(
        trace.error_class.as_deref(),
        Some("token_rejected_http_400")
    );
    assert_eq!(trace.oauth_error_codes, vec!["invalid_grant".to_string()]);
    let token = trace.token.as_ref().expect("token trace");
    assert_eq!(token.status, Some(400));
    assert_eq!(token.oauth_error_code.as_deref(), Some("invalid_grant"));
    assert!(token.claim_names.is_empty());
    assert_eq!(token.expires_in, None);
    assert!(!token.refresh_token_present);
    assert!(!token.refresh_rotated);
    assert_eq!(
        trace
            .events
            .iter()
            .filter(|event| event.kind == "token_request")
            .count(),
        2
    );
    assert_safe_trace_serialization(
        &trace,
        &[
            code_marker,
            verifier_marker,
            tenant_marker,
            "mock-code",
            "mock-access",
            "mock-refresh",
        ],
    );
    server.shutdown().await;
}

#[tokio::test]
async fn refresh_access_token_traced_reports_rotation_without_tokens() {
    let server = MockServer::start().await;
    let cfg = server.state().config();
    let (tokens, login_trace) = password_login_traced(
        &http_client(),
        &server.endpoints(),
        &cfg.tenant_uuid,
        &cfg.valid_username,
        &cfg.valid_password,
    )
    .await;
    let tokens = tokens.expect("login succeeds");
    assert!(login_trace.success);

    let (result, trace) = refresh_access_token_traced(
        &http_client(),
        &server.endpoints(),
        &tokens.refresh_token,
        &tokens.client_id,
    )
    .await;
    let refreshed = result.expect("refresh succeeds");
    assert!(trace.success);
    assert_eq!(trace.error_class, None);
    assert!(trace.token.is_none());
    let refresh = trace.refresh.as_ref().expect("refresh trace");
    assert_eq!(refresh.status, Some(200));
    assert_eq!(refresh.expires_in, Some(3600));
    assert!(refresh.refresh_token_present);
    assert!(refresh.refresh_rotated);
    assert!(refresh.claim_names.contains(&"orgname".to_string()));
    assert_eq!(
        trace
            .events
            .iter()
            .filter(|event| event.kind == "token_request")
            .count(),
        1
    );
    assert_safe_trace_serialization(
        &trace,
        &[
            &tokens.access_token,
            &tokens.refresh_token,
            &refreshed.access_token,
            &refreshed.refresh_token,
            "mock-access",
            "mock-refresh",
            &cfg.valid_password,
            &cfg.valid_username,
        ],
    );
    server.shutdown().await;
}

#[tokio::test]
async fn refresh_traced_without_id_token_has_empty_claim_names() {
    let mut config = MockConfig::default();
    config.refresh_includes_id_token = false;
    let server = MockServer::start_with_config(config).await;
    let cfg = server.state().config();
    let (tokens, _) = password_login_traced(
        &http_client(),
        &server.endpoints(),
        &cfg.tenant_uuid,
        &cfg.valid_username,
        &cfg.valid_password,
    )
    .await;
    let tokens = tokens.expect("login");
    let (result, trace) = refresh_access_token_traced(
        &http_client(),
        &server.endpoints(),
        &tokens.refresh_token,
        NATIVE_CLIENT_ID,
    )
    .await;
    assert!(result.is_ok());
    let refresh = trace.refresh.as_ref().unwrap();
    assert!(refresh.claim_names.is_empty());
    assert!(refresh.refresh_rotated);
    server.shutdown().await;
}

#[test]
fn login_trace_merge_and_default_construction() {
    let mut first = LoginTrace::default();
    first.record_url_event(
        "get",
        "https://inloggen.somtoday.nl/oauth2/authorize?secret=QUERY_SECRET",
        Some(200),
        None,
    );
    first.record_oauth_error_code("access_denied");
    first.finish_success();

    let mut second = LoginTrace::default();
    second.record_event(
        "token_request",
        "inloggen.somtoday.nl/oauth2/token",
        Some(200),
        None,
    );
    second.finish_success();

    let merged = first.merged(second);
    assert!(merged.success);
    assert_eq!(merged.events.len(), 2);
    assert_eq!(
        merged.events[0].host_path,
        "inloggen.somtoday.nl/oauth2/authorize"
    );
    assert_eq!(merged.oauth_error_codes, vec!["access_denied".to_string()]);
    assert!(!serde_json::to_string(&merged)
        .unwrap()
        .contains("QUERY_SECRET"));

    let mut failed = LoginTrace::default();
    failed.finish_error("network");
    let merged_failure = merged.merged(failed);
    assert!(!merged_failure.success);
    assert_eq!(merged_failure.error_class.as_deref(), Some("network"));
}
