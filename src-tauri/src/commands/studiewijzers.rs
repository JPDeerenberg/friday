use crate::client::SharedClient;
use crate::models::studiewijzers::{Studiewijzer, StudiewijzerDetail, StudiewijzerOnderdeelDetail};
use serde_json::Value;
use tauri::State;

/// Append the parseable items of one list response. Returns true when the
/// response had an Items array at all (i.e. the endpoint answered normally,
/// even if every item in it failed to parse). One malformed item must not
/// take the whole list down with it.
fn extend_items(label: &str, response: &Value, out: &mut Vec<Studiewijzer>) -> bool {
    let items = response
        .get("Items")
        .or_else(|| response.get("items"))
        .and_then(Value::as_array);
    let Some(items) = items else {
        log::warn!("{} response has no Items array: {}", label, response);
        return false;
    };
    for item in items {
        match serde_json::from_value::<Studiewijzer>(item.clone()) {
            Ok(sw) => out.push(sw),
            Err(e) => log::warn!(
                "Failed to parse {} item {}: {}",
                label,
                item.get("Id").unwrap_or(&Value::Null),
                e
            ),
        }
    }
    true
}

#[tauri::command]
pub async fn get_studiewijzers(
    client: State<'_, SharedClient>,
    person_id: i64,
) -> Result<Vec<Studiewijzer>, String> {
    let now = chrono::Local::now().format("%Y-%m-%d").to_string();
    let sw_url = format!("leerlingen/{}/studiewijzers?peildatum={}", person_id, now);
    let proj_url = format!("leerlingen/{}/projecten?peildatum={}", person_id, now);

    log::debug!("Fetching studiewijzers from: {}", sw_url);
    log::debug!("Fetching projecten from: {}", proj_url);

    let mut all_items = Vec::new();

    // Fetch both concurrently — independent, order doesn't matter. Each
    // fetch snapshots its own context and retries once on stale-token 401.
    let (sw_result, proj_result) = tokio::join!(
        crate::client::get_with_shared(&client, &sw_url),
        crate::client::get_with_shared(&client, &proj_url)
    );

    // Each side is best-effort on its own (a school without projecten must
    // not hide its studiewijzers), but if neither side produced a usable
    // response, surface an error instead of a fake-empty list.
    let mut errors: Vec<String> = Vec::new();
    let mut any_ok = false;
    match sw_result {
        Ok(sw_response) => {
            any_ok |= extend_items("studiewijzers", &sw_response, &mut all_items);
            if !any_ok {
                errors.push("studiewijzers: onverwacht antwoord".to_string());
            }
        }
        Err(e) => {
            log::warn!("Failed to fetch studiewijzers: {}", e);
            errors.push(format!("studiewijzers: {}", e));
        }
    }

    match proj_result {
        Ok(proj_response) => {
            if extend_items("projecten", &proj_response, &mut all_items) {
                any_ok = true;
            } else if !any_ok {
                errors.push("projecten: onverwacht antwoord".to_string());
            }
        }
        Err(e) => {
            log::warn!("Failed to fetch projects: {}", e);
            errors.push(format!("projecten: {}", e));
        }
    }

    if !any_ok {
        return Err(format!(
            "Kon studiewijzers niet laden ({})",
            errors.join("; ")
        ));
    }

    Ok(all_items)
}

#[tauri::command]
pub async fn get_studiewijzer_detail(
    client: State<'_, SharedClient>,
    person_id: i64,
    id: i64,
    is_project: bool,
) -> Result<StudiewijzerDetail, String> {
    let base = if is_project {
        "projecten"
    } else {
        "studiewijzers"
    };
    let url = format!("leerlingen/{}/{}/{}", person_id, base, id);
    let response = crate::client::get_with_shared(&client, &url)
        .await
        .map_err(|e| e.to_string())?;
    let detail: StudiewijzerDetail = serde_json::from_value(response)
        .map_err(|e| format!("Failed to parse studiewijzer detail: {}", e))?;
    Ok(detail)
}

#[tauri::command]
pub async fn get_studiewijzer_onderdeel_detail(
    client: State<'_, SharedClient>,
    person_id: i64,
    sw_id: i64,
    onderdeel_id: i64,
    is_project: bool,
) -> Result<StudiewijzerOnderdeelDetail, String> {
    let base = if is_project {
        "projecten"
    } else {
        "studiewijzers"
    };
    let url = format!(
        "leerlingen/{}/{}/{}/onderdelen/{}?gebruikMappenStructuur=true",
        person_id, base, sw_id, onderdeel_id
    );
    let response = crate::client::get_with_shared(&client, &url)
        .await
        .map_err(|e| e.to_string())?;
    let detail: StudiewijzerOnderdeelDetail = serde_json::from_value(response)
        .map_err(|e| format!("Failed to parse onderdeel detail: {}", e))?;
    Ok(detail)
}
