//! Live Magister school picker search.
//!
//! Magister's own login page searches tenants with the public, unauthenticated
//! endpoint `GET https://accounts.magister.net/challenges/tenant/search?key=`.
//! The browser page implements that as a live dropdown; this module exposes a
//! narrow server-side proxy so the Friday web build can use the same picker
//! without exposing an open relay or bundling a stale school list.
//!
//! Only `{ id, name }` entries are returned. Queries, raw upstream bodies and
//! school data are never logged; school data lives in memory for at most a few
//! minutes and is never written to disk.

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;

use crate::{client_ip, error_json, new_ref, rate_limited, AppState};

pub const SEARCH_URL: &str = "https://accounts.magister.net/challenges/tenant/search";
const SEARCH_TIMEOUT: Duration = Duration::from_secs(10);
const SEARCH_BODY_CAP: usize = 256 * 1024;
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const CACHE_MAX_ENTRIES: usize = 256;
const MAX_RESULTS: usize = 100;
pub const MIN_QUERY_CHARS: usize = 3;
pub const MAX_QUERY_CHARS: usize = 80;

const SHORT_QUERY_MESSAGE: &str = "Typ minstens 3 letters van je schoolnaam.";
const LONG_QUERY_MESSAGE: &str = "Zoekopdracht is te lang.";
const THROTTLED_MESSAGE: &str = "Magister is druk, probeer het over een minuut opnieuw.";
const FAILED_MESSAGE: &str = "Scholenlijst kon niet worden opgehaald. Probeer het later opnieuw.";

/// One school entry returned to the browser (`{ id, name }`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct School {
    pub id: String,
    pub name: String,
}

/// Parse Magister's `[{ displayName, id }]` search response. Malformed and
/// duplicate entries are skipped. A non-array document, or a non-empty array
/// with no usable entries, is an error so a changed upstream shape never
/// becomes an empty school picker.
pub fn parse_schools_json(value: &serde_json::Value) -> Result<Vec<School>, &'static str> {
    let items = value.as_array().ok_or("root")?;
    let mut schools = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let name = obj
            .get("displayName")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (Some(id), Some(name)) = (id, name) else {
            continue;
        };
        if !seen.insert((id.to_string(), name.to_string())) {
            continue;
        }
        schools.push(School {
            id: id.to_string(),
            name: name.to_string(),
        });
        if schools.len() >= MAX_RESULTS {
            break;
        }
    }
    if !items.is_empty() && schools.is_empty() {
        return Err("geen geldige scholen");
    }
    Ok(schools)
}

/// Trim and validate a search query. Returns a static reason key on failure so
/// callers can map it to a Dutch message without echoing the query.
pub fn normalize_query(raw: &str) -> Result<String, &'static str> {
    let query = raw.trim();
    let len = query.chars().count();
    if len < MIN_QUERY_CHARS {
        return Err("short");
    }
    if len > MAX_QUERY_CHARS {
        return Err("long");
    }
    Ok(query.to_string())
}

struct CacheEntry {
    fetched_at: Instant,
    schools: Vec<School>,
}

/// Short in-memory query cache (never persisted).
pub struct SchoolsCache {
    inner: tokio::sync::Mutex<HashMap<String, CacheEntry>>,
    ttl: Duration,
}

impl SchoolsCache {
    pub fn new() -> Self {
        Self::with_ttl(CACHE_TTL)
    }

    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            inner: tokio::sync::Mutex::new(HashMap::new()),
            ttl,
        }
    }

    async fn get(&self, key: &str) -> Option<Vec<School>> {
        let guard = self.inner.lock().await;
        let entry = guard.get(key)?;
        if Instant::now().saturating_duration_since(entry.fetched_at) < self.ttl {
            Some(entry.schools.clone())
        } else {
            None
        }
    }

    async fn get_stale(&self, key: &str) -> Option<Vec<School>> {
        let guard = self.inner.lock().await;
        guard.get(key).map(|entry| entry.schools.clone())
    }

    async fn put(&self, key: String, schools: Vec<School>) {
        let mut guard = self.inner.lock().await;
        if guard.len() >= CACHE_MAX_ENTRIES {
            let ttl = self.ttl;
            guard.retain(|_, entry| entry.fetched_at.elapsed() < ttl);
        }
        guard.insert(
            key,
            CacheEntry {
                fetched_at: Instant::now(),
                schools,
            },
        );
    }
}

impl Default for SchoolsCache {
    fn default() -> Self {
        Self::new()
    }
}

async fn read_text_capped(mut response: reqwest::Response, max: usize) -> Result<String, ()> {
    if let Some(length) = response.content_length() {
        if length > max as u64 {
            return Err(());
        }
    }
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
        if bytes.len().saturating_add(chunk.len()) > max {
            return Err(());
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).map_err(|_| ())
}

enum SearchError {
    Throttled,
    Failed,
}

async fn fetch_schools(state: &AppState, query: &str) -> Result<Vec<School>, SearchError> {
    let mut url = url::Url::parse(SEARCH_URL).map_err(|_| SearchError::Failed)?;
    url.query_pairs_mut().append_pair("key", query);
    let response = state
        .no_redirect
        .get(url)
        .timeout(SEARCH_TIMEOUT)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| SearchError::Failed)?;
    if response.status().as_u16() == 429 {
        return Err(SearchError::Throttled);
    }
    if response.status() == reqwest::StatusCode::NO_CONTENT {
        return Ok(Vec::new());
    }
    if !response.status().is_success() {
        return Err(SearchError::Failed);
    }
    let text = read_text_capped(response, SEARCH_BODY_CAP)
        .await
        .map_err(|_| SearchError::Failed)?;
    let value: serde_json::Value = serde_json::from_str(&text).map_err(|_| SearchError::Failed)?;
    parse_schools_json(&value).map_err(|_| SearchError::Failed)
}

#[derive(Debug, Deserialize)]
pub struct SchoolQuery {
    q: Option<String>,
}

#[axum::debug_handler]
pub async fn schools(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(params): Query<SchoolQuery>,
) -> Response {
    let ip = client_ip(&headers, addr);
    let blocked = {
        let mut limits = state.limits.lock().await;
        if let Err(retry) = limits
            .school_search_ip
            .check_with_retry(&format!("school-search-ip:{ip}"))
        {
            Some((retry, "school-search-ip"))
        } else if let Err(retry) = limits
            .school_search_global
            .check_with_retry("school-search-global")
        {
            Some((retry, "school-search-global"))
        } else {
            None
        }
    };
    if let Some((retry, reason)) = blocked {
        return rate_limited(
            retry,
            "Te veel zoekopdrachten, probeer het later opnieuw.",
            reason,
        );
    }

    let query = match normalize_query(params.q.as_deref().unwrap_or("")) {
        Ok(query) => query,
        Err(reason) => {
            let cref = new_ref();
            let message = if reason == "long" {
                LONG_QUERY_MESSAGE
            } else {
                SHORT_QUERY_MESSAGE
            };
            return error_json(StatusCode::BAD_REQUEST, message, &cref);
        }
    };
    let cache_key = query.to_lowercase();
    let cached = state.magister_schools.get(&cache_key).await;
    let list = if let Some(list) = cached {
        list
    } else {
        match fetch_schools(&state, &query).await {
            Ok(list) => {
                state
                    .magister_schools
                    .put(cache_key.clone(), list.clone())
                    .await;
                list
            }
            Err(error) => {
                if let Some(stale) = state.magister_schools.get_stale(&cache_key).await {
                    stale
                } else {
                    let cref = new_ref();
                    match error {
                        SearchError::Throttled => {
                            eprintln!("[{cref}] magister school search throttled (HTTP 429)");
                            return error_json(
                                StatusCode::TOO_MANY_REQUESTS,
                                THROTTLED_MESSAGE,
                                &cref,
                            );
                        }
                        SearchError::Failed => {
                            eprintln!(
                                "[{cref}] magister school search failed (HTTP 502, upstream)"
                            );
                            return error_json(StatusCode::BAD_GATEWAY, FAILED_MESSAGE, &cref);
                        }
                    }
                }
            }
        }
    };
    (StatusCode::OK, Json(serde_json::json!({ "schools": list }))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_school_entries_and_skips_bad_or_duplicate_entries() {
        let value = serde_json::json!([
            { "displayName": " School A ", "id": " id-1 " },
            { "displayName": "School A", "id": "id-1" },
            { "displayName": "School A (vestiging)", "id": "id-1" },
            { "displayName": "", "id": "id-2" },
            { "displayName": "No id" },
            "not-an-object"
        ]);
        assert_eq!(
            parse_schools_json(&value).unwrap(),
            vec![
                School {
                    id: "id-1".into(),
                    name: "School A".into(),
                },
                School {
                    id: "id-1".into(),
                    name: "School A (vestiging)".into(),
                },
            ]
        );
    }

    #[test]
    fn rejects_changed_upstream_shapes_but_allows_no_results() {
        assert!(parse_schools_json(&serde_json::json!({})).is_err());
        assert!(parse_schools_json(&serde_json::json!([{ "other": [] }])).is_err());
        assert_eq!(
            parse_schools_json(&serde_json::json!([])).unwrap(),
            Vec::<School>::new()
        );
    }

    #[test]
    fn validates_query_length_without_echoing_it() {
        assert_eq!(normalize_query("  ab  "), Err("short"));
        assert_eq!(normalize_query("  abc  ").unwrap(), "abc");
        assert_eq!(
            normalize_query(&"x".repeat(MAX_QUERY_CHARS)).unwrap().len(),
            MAX_QUERY_CHARS
        );
        assert_eq!(
            normalize_query(&"x".repeat(MAX_QUERY_CHARS + 1)),
            Err("long")
        );
    }
}
