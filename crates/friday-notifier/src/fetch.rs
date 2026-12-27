//! Polite Magister section fetchers, ported from `src-tauri/src/jni.rs`
//! (`fetch_messages`, `fetch_recent_grades`, `fetch_assignments`,
//! `fetch_calendar`, `fetch_section`, retry/429 handling, hidden Friday Sync
//! calendar filter).

use friday_auth::client::{get_with_context_with_policy, ClientError, RequestContext, RetryPolicy};
use serde_json::Value;
use std::time::Duration;

pub const SECTION_ORDER: [&str; 4] = ["calendar", "grades", "messages", "assignments"];

/// 300-800 ms jittered pause between sections (same helper as Android sync).
pub async fn polite_inter_section_delay() {
    use rand::RngExt;
    let ms: u64 = rand::rng().random_range(300..=800);
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// Normalize an API response into a section array and strip hidden
/// `Friday Sync` calendar chunks (never real calendar events).
pub fn normalize_section_items(section: &str, data: Value) -> Result<Vec<Value>, ClientError> {
    let items = data
        .get("items")
        .or_else(|| data.get("Items"))
        .filter(|v| v.is_array())
        .cloned()
        .or_else(|| {
            if data.is_array() {
                Some(data.clone())
            } else {
                None
            }
        });
    match items {
        Some(Value::Array(mut arr)) => {
            if section == "calendar" {
                arr.retain(|item| {
                    item.get("Omschrijving").and_then(Value::as_str) != Some("Friday Sync")
                });
            }
            Ok(arr)
        }
        Some(other) => Ok(vec![other]),
        None => Err(ClientError::ParseFailed(
            "verwachtte een lijst met gegevens".to_string(),
        )),
    }
}

async fn get_items(ctx: &RequestContext, path: &str) -> Result<Value, ClientError> {
    get_with_context_with_policy(ctx, path, RetryPolicy::BACKGROUND).await
}

pub async fn fetch_section_once(
    section: &str,
    ctx: &RequestContext,
    person_id: i64,
    today: &str,
    tomorrow: &str,
) -> Result<Vec<Value>, ClientError> {
    let data = match section {
        "calendar" => {
            let url = format!(
                "personen/{}/afspraken?van={}&tot={}",
                person_id, today, tomorrow
            );
            get_items(ctx, &url).await?
        }
        "grades" => {
            let url = format!("personen/{}/cijfers/laatste?top=50&skip=0", person_id);
            get_items(ctx, &url).await?
        }
        "messages" => get_items(ctx, "berichten/mappen/1/berichten?top=50&skip=0").await?,
        "assignments" => {
            let end = crate::time::add_days(today, 14);
            let url = format!(
                "personen/{}/opdrachten?einddatum={}&startdatum={}&top=50",
                person_id, end, today
            );
            get_items(ctx, &url).await?
        }
        _ => {
            return Err(ClientError::ParseFailed("onbekende sectie".to_string()));
        }
    };
    normalize_section_items(section, data)
}

/// Background patience: one extra attempt after 2 s on a transient network
/// error; after a RateLimited section wait one background backoff and retry
/// once, then let the caller stop the cascade on a still-limited result.
pub async fn fetch_section(
    section: &str,
    ctx: &RequestContext,
    person_id: i64,
    today: &str,
    tomorrow: &str,
) -> Result<Vec<Value>, ClientError> {
    let mut result = fetch_section_once(section, ctx, person_id, today, tomorrow).await;
    if matches!(result, Err(ClientError::RequestFailed(_))) {
        log::info!("sectie '{section}': netwerkfout, extra poging na 2 s");
        tokio::time::sleep(Duration::from_millis(2000)).await;
        result = fetch_section_once(section, ctx, person_id, today, tomorrow).await;
    }
    if matches!(result, Err(ClientError::RateLimited)) {
        let wait = friday_auth::client::rate_limit_delay(4, None, None, 30);
        log::info!(
            "sectie '{section}': rate-limited, {} s wachten voor één extra poging",
            wait.as_secs()
        );
        tokio::time::sleep(wait).await;
        result = fetch_section_once(section, ctx, person_id, today, tomorrow).await;
    }
    result
}

/// True when the error means the access token expired mid-flight and a single
/// forced refresh + retry should happen (same as jni do_sync).
pub fn is_stale_token_error(err: &ClientError) -> bool {
    matches!(err, ClientError::TokenExpiredRetryable(_))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn calendar_filters_hidden_friday_sync_chunks_only() {
        let data = json!({
            "items": [
                {"Id": 1, "Omschrijving": "Wiskunde"},
                {"Id": 2, "Omschrijving": "Friday Sync"},
                {"Id": 3, "Omschrijving": null}
            ]
        });
        let items = normalize_section_items("calendar", data).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["Id"], 1);
        assert_eq!(items[1]["Id"], 3);
    }

    #[test]
    fn items_and_plain_arrays_normalize_and_non_arrays_fail() {
        let items = normalize_section_items("messages", json!({"Items": [{"id": 4}]})).unwrap();
        assert_eq!(items.len(), 1);
        let direct = normalize_section_items("grades", json!([{"CijferId": 9}])).unwrap();
        assert_eq!(direct.len(), 1);
        // Non-array response is a failed section, never silently empty (which
        // would look like everything was removed).
        assert!(matches!(
            normalize_section_items("messages", json!({"kapot": true})),
            Err(ClientError::ParseFailed(_))
        ));
    }

    #[test]
    fn stale_error_classification() {
        assert!(is_stale_token_error(&ClientError::TokenExpiredRetryable(
            "x".into()
        )));
        assert!(!is_stale_token_error(&ClientError::Unauthorized(
            "x".into()
        )));
    }
}
