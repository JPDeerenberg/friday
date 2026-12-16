//! Credential-free live inspection of one school's Somtoday login page.
//!
//! GET only (authorize page + manual redirects, never a form POST, no
//! password, no token exchange). Run manually at STOP A:
//!
//!   cd crates/somtoday-core && cargo test --test live_login_page -- --ignored --nocapture
//!
//! School uuid: `SOMTODAY_SCHOOL_UUID` env override, else the first entry of
//! the runtime organisaties.json list. The test prints only host/path trace,
//! field names/booleans and SSO link/provider presence — never HTML, cookies,
//! query values, codes, state or verifier.

use std::time::Duration;

use somtoday_core::constants::{default_endpoints, user_agent};
use somtoday_core::password::inspect_login_page;

const ORGANISATIES_URL: &str =
    "https://raw.githubusercontent.com/NONtoday/organisaties.json/main/organisaties.json";

async fn choose_school_uuid() -> Result<String, String> {
    if let Ok(value) = std::env::var("SOMTODAY_SCHOOL_UUID") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    let client = magister_core::tls::client_builder()
        .timeout(Duration::from_secs(15))
        .user_agent(user_agent())
        .build()
        .map_err(|_| "kon HTTP-client niet maken".to_string())?;
    let response = client
        .get(ORGANISATIES_URL)
        .send()
        .await
        .map_err(|_| "kon organisaties.json niet ophalen".to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "organisaties.json gaf HTTP {}",
            response.status().as_u16()
        ));
    }
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|_| "organisaties.json is geen geldige JSON".to_string())?;
    body.get(0)
        .and_then(|entry| entry.get("instellingen"))
        .and_then(|list| list.as_array())
        .and_then(|list| list.first())
        .and_then(|school| school.get("uuid"))
        .and_then(|uuid| uuid.as_str())
        .map(str::to_string)
        .ok_or_else(|| "geen school-uuid gevonden in organisaties.json".to_string())
}

#[tokio::test]
#[ignore = "live GET-only login page inspection; run manually at STOP A"]
async fn live_inspect_one_school_login_page() {
    let school_uuid = choose_school_uuid().await.expect("school uuid");
    let endpoints = default_endpoints();
    let inspection = inspect_login_page(&endpoints, Some(&school_uuid))
        .await
        .expect("GET-only login page fetch");

    println!("school_uuid_resolved: {}", !school_uuid.is_empty());
    println!("trace:");
    for line in &inspection.trace {
        println!("  {line}");
    }
    println!(
        "page_host_path: {}",
        inspection.page_host_path.as_deref().unwrap_or("<none>")
    );
    println!("has_username_field: {}", inspection.has_username);
    println!("has_password_field: {}", inspection.has_password);
    println!("field_names: {:?}", inspection.field_names);
    println!("sso_link_present: {}", !inspection.sso_providers.is_empty());
    println!("sso_provider_count: {}", inspection.sso_providers.len());
    println!("login_error_present: {}", inspection.error_present);
}
