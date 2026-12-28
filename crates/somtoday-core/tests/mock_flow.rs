#![cfg(feature = "mock")]

use std::sync::Arc;
use std::time::Duration;

use somtoday_core::auth::{
    build_web_sso_authorize_url, challenge_from_verifier, exchange_web_sso_code, generate_state,
    generate_verifier, refresh_access_token, TokenError,
};
use somtoday_core::client::{ApiClient, ClientError, GetAllOptions, GetOptions, StaticTokenSource};
use somtoday_core::constants::{user_agent, NATIVE_CLIENT_ID, WEB_CLIENT_ID};
use somtoday_core::mock::{LoginMode, MockApiFailure, MockConfig, MockServer, TokenFailure};
use somtoday_core::password::{inspect_login_page, password_login, PasswordLoginError};

fn http_client() -> reqwest::Client {
    magister_core::tls::new_client()
}

async fn login(server: &MockServer) -> somtoday_core::auth::TokenSet {
    let config = server.state().config();
    password_login(
        &http_client(),
        &server.endpoints(),
        &config.tenant_uuid,
        &config.valid_username,
        &config.valid_password,
    )
    .await
    .expect("mock login should succeed")
}

#[tokio::test]
async fn one_step_login_succeeds_and_sends_honest_headers() {
    let server = MockServer::start().await;
    let tokens = login(&server).await;
    let config = server.state().config();

    assert_eq!(
        tokens.school_name.as_deref(),
        Some(config.school_name.as_str())
    );
    assert_eq!(
        tokens.tenant_uuid.as_deref(),
        Some(config.tenant_uuid.as_str())
    );
    assert_eq!(tokens.client_id, NATIVE_CLIENT_ID);
    assert_eq!(tokens.student_id.as_deref(), Some("987654321"));
    assert_eq!(tokens.affiliation, vec!["student"]);
    assert!(tokens.is_student());
    assert_eq!(tokens.api_base_url, server.base_url());
    assert!(tokens.expires_at > chrono::Utc::now());

    let counters = server.state().counters();
    assert_eq!(counters.authorize_gets, 1);
    assert_eq!(counters.password_submissions, 1);
    assert_eq!(counters.token_requests, 1);
    assert_eq!(counters.token_successes, 1);
    assert_eq!(counters.token_accept.as_deref(), Some("application/json"));
    for ua in [
        counters.authorize_user_agent.as_deref(),
        counters.token_user_agent.as_deref(),
        counters.password_user_agent.as_deref(),
    ] {
        assert_eq!(ua, Some("Friday/2.28.0"));
    }
    server.shutdown().await;
}

#[tokio::test]
async fn two_step_login_sends_username_then_password_once() {
    let mut config = MockConfig::default();
    config.login_mode = LoginMode::TwoStep;
    let server = MockServer::start_with_config(config).await;
    let tokens = login(&server).await;
    assert!(tokens.is_student());

    let counters = server.state().counters();
    assert_eq!(counters.username_submissions, 1);
    assert_eq!(counters.password_submissions, 1);
    assert_eq!(counters.token_requests, 1);
    assert_eq!(
        counters.password_user_agent.as_deref(),
        Some("Friday/2.28.0")
    );
    server.shutdown().await;
}

#[tokio::test]
async fn sso_only_redirect_is_refused_without_password_submit() {
    let mut config = MockConfig::default();
    config.login_mode = LoginMode::SsoOnly;
    let server = MockServer::start_with_config(config).await;
    let cfg = server.state().config();
    let error = password_login(
        &http_client(),
        &server.endpoints(),
        &cfg.tenant_uuid,
        &cfg.valid_username,
        &cfg.valid_password,
    )
    .await
    .unwrap_err();
    assert_eq!(error, PasswordLoginError::SsoRequired);
    assert_eq!(server.state().counters().password_submissions, 0);
    assert_eq!(server.state().counters().token_requests, 0);
    server.shutdown().await;
}

#[tokio::test]
async fn sso_link_only_page_is_refused() {
    let mut config = MockConfig::default();
    config.login_mode = LoginMode::SsoPage;
    let server = MockServer::start_with_config(config).await;
    let cfg = server.state().config();
    let error = password_login(
        &http_client(),
        &server.endpoints(),
        &cfg.tenant_uuid,
        &cfg.valid_username,
        &cfg.valid_password,
    )
    .await
    .unwrap_err();
    assert_eq!(error, PasswordLoginError::SsoRequired);
    assert_eq!(server.state().counters().password_submissions, 0);
    server.shutdown().await;
}

#[tokio::test]
async fn wrong_password_submits_password_at_most_once_and_redacts_secrets() {
    let server = MockServer::start().await;
    let cfg = server.state().config();
    let marker_password = "MARKER-PASSWORD-XYZ";
    let error = password_login(
        &http_client(),
        &server.endpoints(),
        &cfg.tenant_uuid,
        &cfg.valid_username,
        marker_password,
    )
    .await
    .unwrap_err();
    assert_eq!(error, PasswordLoginError::WrongCredentials);
    let counters = server.state().counters();
    assert_eq!(counters.password_submissions, 1);
    assert_eq!(counters.token_requests, 0);
    let rendered = format!("{error} {error:?}");
    assert!(!rendered.contains(marker_password));
    server.shutdown().await;
}

#[tokio::test]
async fn code_exchange_retries_once_with_session_no_session() {
    let mut config = MockConfig::default();
    config.require_no_session_retry = true;
    let server = MockServer::start_with_config(config).await;
    let tokens = login(&server).await;
    assert!(tokens.is_student());
    let counters = server.state().counters();
    // First token POST fails without session=no_session, second (retry) succeeds.
    assert_eq!(counters.token_requests, 2);
    assert_eq!(counters.token_successes, 1);
    server.shutdown().await;
}

#[tokio::test]
async fn refresh_rotates_single_use_token_and_never_retries_4xx() {
    let server = MockServer::start().await;
    let tokens = login(&server).await;
    let old_refresh = tokens.refresh_token.clone();
    let old_access = tokens.access_token.clone();
    let before = server.state().counters().token_requests;

    let refreshed = refresh_access_token(
        &http_client(),
        &server.endpoints(),
        &old_refresh,
        &tokens.client_id,
    )
    .await
    .expect("first refresh should succeed");
    assert_ne!(refreshed.access_token, old_access);
    assert_ne!(refreshed.refresh_token, old_refresh);
    assert_eq!(
        refreshed.tenant_uuid.as_deref(),
        tokens.tenant_uuid.as_deref()
    );
    assert_eq!(server.state().counters().token_requests, before + 1);

    let before_old = server.state().counters().token_requests;
    let error = refresh_access_token(
        &http_client(),
        &server.endpoints(),
        &old_refresh,
        &tokens.client_id,
    )
    .await
    .unwrap_err();
    assert_eq!(
        error,
        TokenError::Rejected {
            status: 400,
            oauth_error: Some("invalid_grant".to_string())
        }
    );
    assert!(error.is_rejected());
    assert!(!error.is_transient());
    // Exactly one POST: no automatic retry of a rejected refresh token.
    assert_eq!(server.state().counters().token_requests, before_old + 1);
    let rendered = format!("{error} {error:?}");
    assert!(!rendered.contains(&old_refresh));

    // The rotated token from the first refresh still works.
    let second = refresh_access_token(
        &http_client(),
        &server.endpoints(),
        &refreshed.refresh_token,
        &tokens.client_id,
    )
    .await
    .expect("rotated refresh token should work");
    assert_ne!(second.refresh_token, refreshed.refresh_token);
    server.shutdown().await;
}

#[tokio::test]
async fn refresh_without_id_token_still_succeeds() {
    let mut config = MockConfig::default();
    config.refresh_includes_id_token = false;
    let server = MockServer::start_with_config(config).await;
    let tokens = login(&server).await;
    let refreshed = refresh_access_token(
        &http_client(),
        &server.endpoints(),
        &tokens.refresh_token,
        &tokens.client_id,
    )
    .await
    .unwrap();
    assert!(refreshed.id_token.is_none());
    assert!(refreshed.affiliation.is_empty());
    assert_ne!(refreshed.refresh_token, tokens.refresh_token);
    server.shutdown().await;
}

#[tokio::test]
async fn api_get_all_pages_with_range_and_content_range() {
    let server = MockServer::start().await;
    let token = server.state().mint_access_token();
    let source = Arc::new(StaticTokenSource::new(token, server.base_url()));
    let client = ApiClient::with_http(http_client(), source);

    let all = client
        .get_all("items", None, &GetAllOptions::default())
        .await
        .unwrap();
    assert_eq!(all.total, Some(250));
    assert_eq!(all.items.len(), 250);
    assert_eq!(all.items[0]["id"], 0);
    assert_eq!(all.items[249]["id"], 249);
    let counters = server.state().counters();
    assert_eq!(counters.api_requests, 3);
    assert_eq!(counters.api_user_agent.as_deref(), Some("Friday/2.28.0"));
    assert_eq!(
        counters.api_accept.as_deref(),
        Some("application/vnd.topicus.platinum+json; charset=utf-8")
    );

    let account = client
        .get("account/me", None, &GetOptions::json())
        .await
        .unwrap();
    assert_eq!(account.status, 200);
    assert_eq!(account.body["affiliation"], "student");

    let capped = client
        .get_all(
            "items",
            None,
            &GetAllOptions {
                max_items: Some(120),
                ..GetAllOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(capped.items.len(), 120);
    server.shutdown().await;
}

#[tokio::test]
async fn api_403_with_body_is_not_retried_and_is_unavailable() {
    let server = MockServer::start().await;
    let token = server.state().mint_access_token();
    let source = Arc::new(StaticTokenSource::new(token, server.base_url()));
    let client = ApiClient::with_http(http_client(), source);
    server
        .state()
        .set_api_failure(Some(MockApiFailure::ForbiddenWithBody));

    let error = client
        .get("account/me", None, &GetOptions::platinum())
        .await
        .unwrap_err();
    assert_eq!(error, ClientError::ApiNotAvailable { status: 403 });
    assert!(!error.is_rejected());
    assert!(!error.is_transient());
    assert_eq!(server.state().counters().api_requests, 1);
    assert_eq!(server.state().counters().token_requests, 0);
    server.shutdown().await;
}

#[tokio::test]
async fn api_bare_403_refreshes_once_and_retries_once() {
    let server = MockServer::start().await;
    let old_token = server.state().mint_access_token();
    let new_token = server.state().mint_access_token();
    server
        .state()
        .set_token_failure(&old_token, TokenFailure::BareForbidden);
    let source = Arc::new(StaticTokenSource::with_rotation(
        old_token,
        new_token,
        server.base_url(),
    ));
    let client = ApiClient::with_http(http_client(), source);

    let response = client
        .get("account/me", None, &GetOptions::platinum())
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(server.state().counters().api_requests, 2);
    server.shutdown().await;
}

#[tokio::test]
async fn api_401_refreshes_once_and_retries_once() {
    let server = MockServer::start().await;
    let old_token = server.state().mint_access_token();
    let new_token = server.state().mint_access_token();
    server.state().invalidate_access_token(&old_token);
    let source = Arc::new(StaticTokenSource::with_rotation(
        old_token,
        new_token,
        server.base_url(),
    ));
    let client = ApiClient::with_http(http_client(), source);

    let response = client
        .get("account/me", None, &GetOptions::platinum())
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(server.state().counters().api_requests, 2);
    server.shutdown().await;
}

#[tokio::test]
async fn api_401_double_returns_token_rejected() {
    let server = MockServer::start().await;
    let old_token = server.state().mint_access_token();
    // Rotation returns a token that is also rejected.
    let source = Arc::new(StaticTokenSource::with_rotation(
        old_token,
        "not-an-issued-token",
        server.base_url(),
    ));
    let client = ApiClient::with_http(http_client(), source);
    // Use a direct failure override for deterministic 401 twice.
    server
        .state()
        .set_api_failure(Some(MockApiFailure::Unauthorized));
    let error = client
        .get("account/me", None, &GetOptions::platinum())
        .await
        .unwrap_err();
    assert_eq!(error, ClientError::TokenRejected { status: 401 });
    assert_eq!(server.state().counters().api_requests, 2);
    server.shutdown().await;
}

#[tokio::test]
async fn api_429_honours_retry_after_and_stops_after_three_consecutive() {
    let server = MockServer::start().await;
    let token = server.state().mint_access_token();
    let source = Arc::new(StaticTokenSource::new(token, server.base_url()));
    let client = ApiClient::with_http(http_client(), source);
    server
        .state()
        .set_api_failure(Some(MockApiFailure::TooManyRequests {
            retry_after: Some("0".to_string()),
        }));

    let error = client
        .get("account/me", None, &GetOptions::platinum())
        .await
        .unwrap_err();
    assert_eq!(
        error,
        ClientError::RateLimited {
            status: 429,
            retry_after: Some(Duration::ZERO)
        }
    );
    assert!(error.is_transient());
    assert_eq!(server.state().counters().api_requests, 2);

    // Second request: the first 429 is the third consecutive 401/429 -> stop.
    let error = client
        .get("account/me", None, &GetOptions::platinum())
        .await
        .unwrap_err();
    assert_eq!(
        error,
        ClientError::TooManyConsecutiveRejections { status: 429 }
    );
    assert_eq!(server.state().counters().api_requests, 3);
    server.shutdown().await;
}

#[tokio::test]
async fn api_429_respects_max_retry_after_wait_without_sleeping() {
    let server = MockServer::start().await;
    let token = server.state().mint_access_token();
    let source = Arc::new(StaticTokenSource::new(token, server.base_url()));
    let client = ApiClient::with_http(http_client(), source)
        .with_max_retry_after_wait(Duration::from_secs(1));
    server
        .state()
        .queue_api_failure(MockApiFailure::TooManyRequests {
            retry_after: Some("120".to_string()),
        });
    let started = std::time::Instant::now();
    let error = client
        .get("account/me", None, &GetOptions::platinum())
        .await
        .unwrap_err();
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(
        error,
        ClientError::RateLimited {
            status: 429,
            retry_after: Some(Duration::from_secs(120))
        }
    );
    assert_eq!(server.state().counters().api_requests, 1);
    server.shutdown().await;
}

#[tokio::test]
async fn api_500_retries_transient_bounded_then_recovers() {
    let server = MockServer::start().await;
    let token = server.state().mint_access_token();
    let source = Arc::new(StaticTokenSource::new(token, server.base_url()));
    let client = ApiClient::with_http(http_client(), source);
    server
        .state()
        .set_api_failure(Some(MockApiFailure::ServerError));

    let error = client
        .get("account/me", None, &GetOptions::platinum())
        .await
        .unwrap_err();
    assert_eq!(error, ClientError::ServerError { status: 500 });
    assert!(error.is_transient());
    assert!(!error.is_rejected());
    // Initial attempt + two bounded transient retries; no refresh/token POST.
    assert_eq!(server.state().counters().api_requests, 3);

    // A single transient 5xx is retried and then succeeds with the same token.
    server.state().set_api_failure(None);
    server.state().reset_counters();
    server
        .state()
        .queue_api_failure(MockApiFailure::ServerError);
    let response = client
        .get("account/me", None, &GetOptions::platinum())
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(server.state().counters().api_requests, 2);
    server.shutdown().await;
}

#[tokio::test]
async fn inspect_login_page_is_get_only_and_never_echoes_query_values() {
    let mut config = MockConfig::default();
    config.login_mode = LoginMode::TwoStep;
    let server = MockServer::start_with_config(config).await;
    let cfg = server.state().config();
    let inspection = inspect_login_page(&server.endpoints(), Some(&cfg.tenant_uuid))
        .await
        .expect("GET-only inspect");
    assert!(inspection.has_username);
    assert!(!inspection.has_password);
    assert!(!inspection.field_names.is_empty());
    assert!(inspection
        .field_names
        .contains(&"usernameFieldPanel:usernameFieldPanel_body:usernameField".to_string()));
    assert!(inspection
        .trace
        .iter()
        .all(|line| !line.contains('?') && !line.contains("state=") && !line.contains("code=")));
    let counters = server.state().counters();
    assert_eq!(counters.authorize_gets, 1);
    assert_eq!(counters.login_posts, 0);
    assert_eq!(counters.password_submissions, 0);
    assert_eq!(counters.token_requests, 0);
    let rendered = format!("{inspection:?}");
    assert!(!rendered.contains(&cfg.valid_password));
    assert!(!rendered.contains("code="));
    assert!(!rendered.contains("state="));
    server.shutdown().await;
}

#[tokio::test]
async fn token_set_and_errors_never_leak_marker_secrets() {
    let mut config = MockConfig::default();
    config.valid_password = "MARKER-PASSWORD-ABC".to_string();
    config.valid_username = "marker-user".to_string();
    let server = MockServer::start_with_config(config).await;
    let tokens = login(&server).await;
    let debug = format!("{tokens:?}");
    assert!(!debug.contains(&tokens.access_token));
    assert!(!debug.contains(&tokens.refresh_token));
    assert!(!debug.contains("MARKER-PASSWORD-ABC"));

    let cfg = server.state().config();
    let error = password_login(
        &http_client(),
        &server.endpoints(),
        &cfg.tenant_uuid,
        &cfg.valid_username,
        "MARKER-PASSWORD-WRONG",
    )
    .await
    .unwrap_err();
    assert!(!format!("{error} {error:?}").contains("MARKER-PASSWORD-WRONG"));
    assert!(!format!("{error} {error:?}").contains("MARKER-PASSWORD-ABC"));
    assert!(!format!("{error} {error:?}").contains("code="));
    server.shutdown().await;
}

#[tokio::test]
async fn web_sso_authorize_fragment_and_code_exchange_with_pkce() {
    let server = MockServer::start().await;
    let config = server.state().config();
    let endpoints = server.endpoints();
    let verifier = generate_verifier();
    let state = generate_state();
    let authorize = build_web_sso_authorize_url(
        &endpoints.authorize_url,
        &challenge_from_verifier(&verifier),
        &state,
        Some(&config.tenant_uuid),
    );
    // Manual redirects only: never follow the external web callback host.
    let flow_client = magister_core::tls::client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let response = flow_client
        .get(&authorize)
        .header(reqwest::header::USER_AGENT, user_agent())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let cookie = response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(|raw| raw.split(';').next())
        .collect::<Vec<_>>()
        .join("; ");
    let html = response.text().await.unwrap();
    assert!(html.contains("signInForm"));
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer.append_pair("loginLink", "x");
    serializer.append_pair(
        somtoday_core::password::USERNAME_FIELD,
        &config.valid_username,
    );
    serializer.append_pair(
        somtoday_core::password::PASSWORD_FIELD,
        &config.valid_password,
    );
    let posted = flow_client
        .post(format!("{}/login/submit", server.base_url()))
        .header(reqwest::header::USER_AGENT, user_agent())
        .header(reqwest::header::COOKIE, cookie)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(serializer.finish())
        .send()
        .await
        .unwrap();
    assert_eq!(posted.status().as_u16(), 302);
    let location = posted
        .headers()
        .get(reqwest::header::LOCATION)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(
        location.starts_with("https://leerling.somtoday.nl/oauth/callback#code="),
        "unexpected web callback location: {location}"
    );
    let fragment = location.split_once('#').unwrap().1;
    let pairs: std::collections::HashMap<_, _> = url::form_urlencoded::parse(fragment.as_bytes())
        .into_owned()
        .collect();
    let code = pairs.get("code").expect("code in fragment").clone();
    assert_eq!(pairs.get("state").map(String::as_str), Some(state.as_str()));

    let tokens = exchange_web_sso_code(&http_client(), &endpoints, &code, &verifier)
        .await
        .expect("web code exchange succeeds");
    assert_eq!(tokens.client_id, WEB_CLIENT_ID);
    assert_eq!(
        tokens.tenant_uuid.as_deref(),
        Some(config.tenant_uuid.as_str())
    );
    assert!(tokens.is_student());

    // The web client's single-use refresh token rotates under its own client id.
    let refreshed = refresh_access_token(
        &http_client(),
        &endpoints,
        &tokens.refresh_token,
        WEB_CLIENT_ID,
    )
    .await
    .expect("web refresh succeeds");
    assert_eq!(refreshed.client_id, WEB_CLIENT_ID);

    // A spent code is rejected on a single exchange attempt (no retry).
    let requests_before = server.state().counters().token_requests;
    let error = exchange_web_sso_code(&http_client(), &endpoints, &code, &verifier)
        .await
        .unwrap_err();
    assert!(matches!(error, somtoday_core::auth::AuthError::Token(_)));
    assert_eq!(
        server.state().counters().token_requests,
        requests_before + 1
    );
    server.shutdown().await;
}
