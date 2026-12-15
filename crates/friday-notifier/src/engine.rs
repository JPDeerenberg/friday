//! One live poll tick + polling cadence/backoff.
//!
//! Mirrors notify-engine.ts / Android do_sync behaviour for auth, polite
//! sequential fetch, failed-section baseline preservation, deliver-then-save,
//! plus N-6 polling manners (15 min floor, ±10% jitter, exponential backoff up
//! to 2 h, night window skip, heartbeat every tick) and N-2 auth pause.

use chrono::Utc;
use friday_auth::client::ClientError;
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

use crate::auth::{prepare_client, sanitize_client_error, PrepareError};
use crate::diff::{diff_notify, empty_baseline, DiffOptions, NotifyEvent, NotifySections};
use crate::fetch::{
    fetch_section, is_stale_token_error, polite_inter_section_delay, SECTION_ORDER,
};
use crate::prefs::Prefs;
use crate::state::{
    acquire_state_lock, load_state, read_heartbeat, save_state, token_store_stamp, write_heartbeat,
    Heartbeat,
};
use crate::time::{add_days, amsterdam_hour, now_ms, today_amsterdam_ms};

pub const MAX_BACKOFF_MS: u64 = 2 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TickOutcome {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub events: Vec<NotifyEvent>,
    pub shown: usize,
    pub failed_sections: Vec<String>,
    pub baseline: bool,
    pub auth_required: bool,
    pub consecutive_failures: u32,
    pub next_delay_ms: u64,
}

fn jitter(base_ms: u64, factor: f64) -> u64 {
    let f = factor.clamp(0.0, 1.0);
    (base_ms as f64 * (0.9 + 0.2 * f)).round() as u64
}

/// Normal poll delay: effective interval (floor 15 min) ±10% jitter.
pub fn poll_delay_ms(interval_minutes: i64, factor: f64) -> u64 {
    let minutes = interval_minutes.clamp(15, 24 * 60) as u64;
    jitter(minutes * 60_000, factor)
}

/// Exponential error backoff: interval * 2^failures, capped at 2 hours
/// (including jitter). 429/503 responses land here after friday-auth's own
/// bounded retry wait and therefore cannot cause a tight retry loop.
pub fn backoff_delay_ms(interval_minutes: i64, failures: u32, factor: f64) -> u64 {
    let minutes = interval_minutes.clamp(15, 24 * 60) as u64;
    let exponent = failures.min(10);
    let base = minutes
        .saturating_mul(60_000)
        .saturating_mul(1u64 << exponent)
        .min(MAX_BACKOFF_MS);
    jitter(base, factor).min(MAX_BACKOFF_MS)
}

pub fn random_factor() -> f64 {
    rand::random::<f64>()
}

/// Short Dutch label when a section was throttled/unavailable (429/503), so
/// even a partially successful tick backs off instead of hammering Magister.
pub fn throttle_label_for(err: &ClientError) -> Option<&'static str> {
    match err {
        ClientError::RateLimited | ClientError::ApiError(429, _) => {
            Some("Te veel verzoeken naar Magister")
        }
        ClientError::ApiError(503, _) => Some("Magister is tijdelijk niet beschikbaar"),
        _ => None,
    }
}

pub fn throttle_error_label(errors: &[&ClientError]) -> Option<&'static str> {
    errors.iter().find_map(|err| throttle_label_for(err))
}

fn auth_required_event() -> NotifyEvent {
    NotifyEvent {
        event_type: "auth".into(),
        title: "Inloggen vereist".into(),
        body: "Log opnieuw in bij Friday om meldingen te ontvangen.".into(),
        page: "login".into(),
        id: None,
        relevance: None,
        changes: None,
    }
}

fn heartbeat_base(prev: &Heartbeat, prefs: &Prefs, now: i64) -> Heartbeat {
    Heartbeat {
        pid: std::process::id(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        last_check: Some(now),
        last_success: prev.last_success,
        last_error: prev.last_error.clone(),
        consecutive_failures: prev.consecutive_failures,
        next_check: None,
        interval_minutes: prefs.effective_interval_minutes(),
        auth_required: prev.auth_required,
        skipped: None,
        failed_sections: Vec::new(),
    }
}

fn write_hb(data_dir: &Path, dry_run: bool, hb: &Heartbeat) {
    if dry_run {
        return;
    }
    if let Err(e) = write_heartbeat(data_dir, hb) {
        log::warn!("{e}");
    }
}

fn skipped_outcome(
    data_dir: &Path,
    dry_run: bool,
    prev: &Heartbeat,
    prefs: &Prefs,
    now: i64,
    reason: &str,
) -> TickOutcome {
    let delay = poll_delay_ms(prefs.effective_interval_minutes(), random_factor());
    let mut hb = heartbeat_base(prev, prefs, now);
    hb.skipped = Some(reason.to_string());
    hb.next_check = Some(now + delay as i64);
    write_hb(data_dir, dry_run, &hb);
    TickOutcome {
        status: "skipped".into(),
        reason: Some(reason.to_string()),
        events: Vec::new(),
        shown: 0,
        failed_sections: Vec::new(),
        baseline: false,
        auth_required: hb.auth_required,
        consecutive_failures: hb.consecutive_failures,
        next_delay_ms: delay,
    }
}

fn error_outcome(
    data_dir: &Path,
    dry_run: bool,
    prev: &Heartbeat,
    prefs: &Prefs,
    now: i64,
    reason: &str,
    label: &str,
    failed_sections: Vec<String>,
    events: Vec<NotifyEvent>,
    shown: usize,
    baseline: bool,
) -> TickOutcome {
    let failures = prev.consecutive_failures.saturating_add(1);
    let delay = backoff_delay_ms(
        prefs.effective_interval_minutes(),
        failures,
        random_factor(),
    );
    let mut hb = heartbeat_base(prev, prefs, now);
    hb.consecutive_failures = failures;
    hb.last_error = Some(label.to_string());
    hb.next_check = Some(now + delay as i64);
    hb.skipped = None;
    hb.failed_sections = failed_sections.clone();
    write_hb(data_dir, dry_run, &hb);
    log::warn!("tick mislukt: {} (poging {})", label, failures);
    TickOutcome {
        status: "error".into(),
        reason: Some(reason.to_string()),
        events,
        shown,
        failed_sections,
        baseline,
        auth_required: false,
        consecutive_failures: failures,
        next_delay_ms: delay,
    }
}

fn waiting_auth_outcome(
    data_dir: &Path,
    dry_run: bool,
    prev: &Heartbeat,
    prefs: &Prefs,
    now: i64,
    notify_now: bool,
    deliver: &mut dyn FnMut(&NotifyEvent) -> bool,
) -> TickOutcome {
    let delay = poll_delay_ms(prefs.effective_interval_minutes(), random_factor());
    let mut events = Vec::new();
    let mut shown = 0usize;
    if notify_now {
        let event = auth_required_event();
        if !dry_run && deliver(&event) {
            shown = 1;
        }
        events.push(event);
    }
    let mut hb = heartbeat_base(prev, prefs, now);
    hb.last_error = Some("Inloggen vereist".into());
    hb.consecutive_failures = 0;
    hb.next_check = Some(now + delay as i64);
    hb.auth_required = true;
    hb.skipped = Some("auth-required".into());
    hb.failed_sections = Vec::new();
    write_hb(data_dir, dry_run, &hb);
    log::warn!("inloggen vereist; pollen gepauzeerd tot nieuwe login");
    TickOutcome {
        status: "skipped".into(),
        reason: Some("auth-required".into()),
        events,
        shown,
        failed_sections: Vec::new(),
        baseline: false,
        auth_required: true,
        consecutive_failures: 0,
        next_delay_ms: delay,
    }
}

/// Mark rejected auth in state (under the state lock) if this token-store
/// stamp wasn't already marked. Returns `Ok(true)` when the single
/// "Inloggen vereist" notification should be shown now.
fn mark_auth_rejected(
    data_dir: &Path,
    now: i64,
    stamp: &str,
    dry_run: bool,
) -> Result<bool, String> {
    if dry_run {
        return Ok(true);
    }
    let _lock = acquire_state_lock(data_dir, Duration::from_secs(10))?;
    let mut state = load_state(data_dir).unwrap_or_else(|| empty_baseline(now));
    if state.auth_rejected_store_stamp.as_deref() == Some(stamp) {
        return Ok(false);
    }
    state.auth_rejected_at = Some(now);
    state.auth_rejected_store_stamp = Some(stamp.to_string());
    save_state(data_dir, &state)?;
    Ok(true)
}

/// Run one live poll. Writes a heartbeat on every tick (unless `dry_run`),
/// never clears persisted tokens, and returns structured outcome.
pub async fn run_live_tick(
    data_dir: &Path,
    now: i64,
    dry_run: bool,
    deliver: &mut dyn FnMut(&NotifyEvent) -> bool,
) -> TickOutcome {
    let prefs = Prefs::load(data_dir);
    let prev = if dry_run {
        Heartbeat::default()
    } else {
        read_heartbeat(data_dir).unwrap_or_default()
    };
    let interval = prefs.effective_interval_minutes();

    if !prefs.notify_enabled {
        return skipped_outcome(data_dir, dry_run, &prev, &prefs, now, "disabled");
    }
    if prefs.night_sleep_active(amsterdam_hour(now)) {
        return skipped_outcome(data_dir, dry_run, &prev, &prefs, now, "night-sleep");
    }

    let stamp = token_store_stamp(data_dir);
    // Auth pause: a rejected refresh marker for the same token store means
    // stop network polling until the app writes a new login (tokens.json
    // changes) — never a retry loop against a dead refresh token.
    if let Some(state) = load_state(data_dir) {
        if state.auth_rejected_at.is_some()
            && state.auth_rejected_store_stamp.as_deref() == Some(stamp.as_str())
        {
            return waiting_auth_outcome(data_dir, dry_run, &prev, &prefs, now, false, deliver);
        }
    }

    let mut client = match prepare_client(data_dir).await {
        Ok(client) => client,
        Err(PrepareError::NoSession) => {
            let mut hb = heartbeat_base(&prev, &prefs, now);
            hb.last_error = None;
            hb.auth_required = false;
            let delay = poll_delay_ms(interval, random_factor());
            hb.next_check = Some(now + delay as i64);
            hb.skipped = Some("logged-out".into());
            write_hb(data_dir, dry_run, &hb);
            return TickOutcome {
                status: "skipped".into(),
                reason: Some("logged-out".into()),
                events: Vec::new(),
                shown: 0,
                failed_sections: Vec::new(),
                baseline: false,
                auth_required: false,
                consecutive_failures: 0,
                next_delay_ms: delay,
            };
        }
        Err(PrepareError::StoreUnavailable) => {
            return error_outcome(
                data_dir,
                dry_run,
                &prev,
                &prefs,
                now,
                "auth-store",
                "Sessieopslag tijdelijk niet beschikbaar",
                Vec::new(),
                Vec::new(),
                0,
                false,
            );
        }
        Err(PrepareError::Transient(label)) => {
            return error_outcome(
                data_dir,
                dry_run,
                &prev,
                &prefs,
                now,
                "auth",
                &label,
                Vec::new(),
                Vec::new(),
                0,
                false,
            );
        }
        Err(PrepareError::Rejected) => {
            return match mark_auth_rejected(data_dir, now, &stamp, dry_run) {
                Ok(notify) => {
                    waiting_auth_outcome(data_dir, dry_run, &prev, &prefs, now, notify, deliver)
                }
                Err(_) => error_outcome(
                    data_dir,
                    dry_run,
                    &prev,
                    &prefs,
                    now,
                    "state-lock",
                    "Status opslaan mislukt",
                    Vec::new(),
                    Vec::new(),
                    0,
                    false,
                ),
            };
        }
    };

    let person_id = match client.token_set.as_ref().and_then(|ts| ts.person_id) {
        Some(id) => id,
        None => {
            return error_outcome(
                data_dir,
                dry_run,
                &prev,
                &prefs,
                now,
                "no-person",
                "Geen leerling-id in sessie",
                Vec::new(),
                Vec::new(),
                0,
                false,
            );
        }
    };

    let ctx = match client.request_context().await {
        Ok(ctx) => ctx,
        Err(e) if e.is_rejected() => {
            return match mark_auth_rejected(data_dir, now, &stamp, dry_run) {
                Ok(notify) => {
                    waiting_auth_outcome(data_dir, dry_run, &prev, &prefs, now, notify, deliver)
                }
                Err(_) => error_outcome(
                    data_dir,
                    dry_run,
                    &prev,
                    &prefs,
                    now,
                    "state-lock",
                    "Status opslaan mislukt",
                    Vec::new(),
                    Vec::new(),
                    0,
                    false,
                ),
            };
        }
        Err(e) => {
            let label = sanitize_client_error(&e);
            return error_outcome(
                data_dir,
                dry_run,
                &prev,
                &prefs,
                now,
                "auth",
                &label,
                Vec::new(),
                Vec::new(),
                0,
                false,
            );
        }
    };

    let today = today_amsterdam_ms(now);
    let tomorrow = add_days(&today, 1);
    let mut results: Vec<(String, Result<Vec<Value>, ClientError>)> = Vec::with_capacity(4);
    let mut stopped_after_rate_limit = false;
    for (i, section) in SECTION_ORDER.iter().enumerate() {
        if i > 0 && !stopped_after_rate_limit {
            polite_inter_section_delay().await;
        }
        if stopped_after_rate_limit {
            break;
        }
        let result = fetch_section(section, &ctx, person_id, &today, &tomorrow).await;
        let rate_limited = matches!(result, Err(ClientError::RateLimited));
        if let Err(e) = &result {
            log::warn!("sectie {} mislukt: {}", section, sanitize_client_error(e));
        }
        results.push(((*section).to_string(), result));
        if rate_limited {
            stopped_after_rate_limit = true;
        }
    }

    let any_stale = results
        .iter()
        .any(|(_, r)| matches!(r, Err(e) if is_stale_token_error(e)));
    if any_stale {
        log::info!(
            "toegangstoken verlopen tijdens ophalen; één keer verversen en opnieuw proberen"
        );
        if let Some(ts) = client.token_set.as_mut() {
            ts.expires_at = Utc::now();
        }
        match client.ensure_valid_token().await {
            Ok(_) => match client.request_context().await {
                Ok(new_ctx) => {
                    for (section, r) in results.iter_mut() {
                        if matches!(r, Err(e) if is_stale_token_error(e)) {
                            *r = fetch_section(section, &new_ctx, person_id, &today, &tomorrow)
                                .await;
                        }
                    }
                }
                Err(e) if e.is_rejected() => {
                    return match mark_auth_rejected(data_dir, now, &stamp, dry_run) {
                        Ok(notify) => waiting_auth_outcome(
                            data_dir, dry_run, &prev, &prefs, now, notify, deliver,
                        ),
                        Err(_) => error_outcome(
                            data_dir,
                            dry_run,
                            &prev,
                            &prefs,
                            now,
                            "state-lock",
                            "Status opslaan mislukt",
                            Vec::new(),
                            Vec::new(),
                            0,
                            false,
                        ),
                    };
                }
                Err(e) => {
                    let label = sanitize_client_error(&e);
                    return error_outcome(
                        data_dir,
                        dry_run,
                        &prev,
                        &prefs,
                        now,
                        "auth",
                        &label,
                        Vec::new(),
                        Vec::new(),
                        0,
                        false,
                    );
                }
            },
            Err(e) if e.is_rejected() => {
                return match mark_auth_rejected(data_dir, now, &stamp, dry_run) {
                    Ok(notify) => {
                        waiting_auth_outcome(data_dir, dry_run, &prev, &prefs, now, notify, deliver)
                    }
                    Err(_) => error_outcome(
                        data_dir,
                        dry_run,
                        &prev,
                        &prefs,
                        now,
                        "state-lock",
                        "Status opslaan mislukt",
                        Vec::new(),
                        Vec::new(),
                        0,
                        false,
                    ),
                };
            }
            Err(e) => {
                let label = sanitize_client_error(&e);
                return error_outcome(
                    data_dir,
                    dry_run,
                    &prev,
                    &prefs,
                    now,
                    "auth",
                    &label,
                    Vec::new(),
                    Vec::new(),
                    0,
                    false,
                );
            }
        }
    }

    let mut sections = NotifySections::default();
    let mut failed_sections = Vec::new();
    for section in SECTION_ORDER {
        match results
            .iter()
            .find(|(name, _)| name == section)
            .map(|(_, r)| r)
        {
            Some(Ok(items)) => {
                let items = items.clone();
                match section {
                    "calendar" => sections.calendar = Some(items),
                    "grades" => sections.grades = Some(items),
                    "messages" => sections.messages = Some(items),
                    "assignments" => sections.assignments = Some(items),
                    _ => {}
                }
            }
            _ => failed_sections.push(section.to_string()),
        }
    }

    let error_refs: Vec<&ClientError> = results
        .iter()
        .filter_map(|(_, r)| r.as_ref().err())
        .collect();
    let throttle_label = throttle_error_label(&error_refs);

    if failed_sections.len() == SECTION_ORDER.len() {
        return error_outcome(
            data_dir,
            dry_run,
            &prev,
            &prefs,
            now,
            "fetch",
            throttle_label.unwrap_or("Ophalen van gegevens mislukt"),
            failed_sections,
            Vec::new(),
            0,
            false,
        );
    }

    let _state_lock = if dry_run {
        None
    } else {
        match acquire_state_lock(data_dir, Duration::from_secs(10)) {
            Ok(lock) => Some(lock),
            Err(_) => {
                return error_outcome(
                    data_dir,
                    dry_run,
                    &prev,
                    &prefs,
                    now,
                    "state-lock",
                    "Status opslaan mislukt",
                    failed_sections,
                    Vec::new(),
                    0,
                    false,
                );
            }
        }
    };

    let previous = load_state(data_dir);
    let baseline = previous.is_none();
    let options = DiffOptions {
        grade_reveal: prefs.grade_reveal,
        opened_grade_ids: prefs.opened_grade_ids.clone(),
    };
    let diff = diff_notify(previous.as_ref(), &sections, now, &options);
    let events: Vec<NotifyEvent> = diff
        .events
        .into_iter()
        .filter(|e| prefs.category_enabled(&e.event_type))
        .collect();

    let mut shown = 0usize;
    if !dry_run {
        for event in &events {
            let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| deliver(event)))
                .unwrap_or(false);
            if ok {
                shown += 1;
            } else {
                log::warn!(
                    "melding van type {} kon niet worden getoond",
                    event.event_type
                );
            }
        }
        if let Err(_) = save_state(data_dir, &diff.state) {
            return error_outcome(
                data_dir,
                dry_run,
                &prev,
                &prefs,
                now,
                "save",
                "Status opslaan mislukt",
                failed_sections,
                events,
                shown,
                baseline,
            );
        }
    }
    drop(_state_lock);

    let (delay, failures) = if throttle_label.is_some() {
        // 429/503 on any section -> exponential backoff even when other
        // sections succeeded (events from those are still delivered/saved).
        let failures = prev.consecutive_failures.saturating_add(1);
        (
            backoff_delay_ms(interval, failures, random_factor()),
            failures,
        )
    } else {
        (poll_delay_ms(interval, random_factor()), 0)
    };
    let mut hb = heartbeat_base(&prev, &prefs, now);
    hb.last_success = Some(now);
    hb.last_error = if let Some(label) = throttle_label {
        Some(label.to_string())
    } else if failed_sections.is_empty() {
        None
    } else {
        Some("Sommige onderdelen niet opgehaald".to_string())
    };
    hb.consecutive_failures = failures;
    hb.next_check = Some(now + delay as i64);
    hb.auth_required = false;
    hb.skipped = None;
    hb.failed_sections = failed_sections.clone();
    write_hb(data_dir, dry_run, &hb);

    log::info!(
        "tick ok: {} melding(en) getoond, {} mislukte sectie(s), baseline={}",
        shown,
        failed_sections.len(),
        baseline
    );
    TickOutcome {
        status: "ok".into(),
        reason: None,
        events,
        shown,
        failed_sections,
        baseline,
        auth_required: false,
        consecutive_failures: failures,
        next_delay_ms: delay,
    }
}

/// Service loop: holds the single-instance lock and ticks forever with the
/// cadence returned by the engine (never overlaps).
pub async fn run_service(
    data_dir: &Path,
    deliver: &mut (dyn FnMut(&NotifyEvent) -> bool + Send),
) -> Result<(), String> {
    let _instance = match crate::state::acquire_instance_lock(data_dir) {
        Ok(lock) => lock,
        Err(crate::state::InstanceLockError::AlreadyRunning) => {
            log::info!("andere notifier-instantie draait al");
            return Ok(());
        }
        Err(crate::state::InstanceLockError::Io(e)) => {
            return Err(format!("instantielock mislukt: {e}"));
        }
    };
    log::info!("friday-notifier service gestart");
    loop {
        let now = now_ms();
        let outcome = run_live_tick(data_dir, now, false, deliver).await;
        let delay = outcome.next_delay_ms.max(1000);
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poll_delay_floor_and_jitter() {
        assert_eq!(poll_delay_ms(15, 0.0), 810_000);
        assert_eq!(poll_delay_ms(15, 0.5), 900_000);
        assert_eq!(poll_delay_ms(15, 1.0), 990_000);
        // App UI may send 5, service floor stays 15.
        assert_eq!(poll_delay_ms(5, 0.5), 900_000);
        assert_eq!(poll_delay_ms(30, 0.5), 1_800_000);
    }

    #[test]
    fn backoff_grows_exponentially_and_caps_at_two_hours() {
        assert_eq!(backoff_delay_ms(15, 1, 0.5), 1_800_000);
        assert_eq!(backoff_delay_ms(15, 2, 0.5), 3_600_000);
        assert_eq!(backoff_delay_ms(15, 3, 0.5), 7_200_000);
        assert_eq!(backoff_delay_ms(15, 10, 0.5), MAX_BACKOFF_MS);
        // Jitter can never exceed the 2 h cap.
        assert_eq!(backoff_delay_ms(15, 10, 1.0), MAX_BACKOFF_MS);
    }

    #[test]
    fn throttle_labels_cover_429_and_503() {
        assert_eq!(
            throttle_label_for(&ClientError::RateLimited),
            Some("Te veel verzoeken naar Magister")
        );
        assert_eq!(
            throttle_label_for(&ClientError::ApiError(429, "x".into())),
            Some("Te veel verzoeken naar Magister")
        );
        assert_eq!(
            throttle_label_for(&ClientError::ApiError(503, "x".into())),
            Some("Magister is tijdelijk niet beschikbaar")
        );
        assert_eq!(
            throttle_label_for(&ClientError::RequestFailed("offline".into())),
            None
        );
    }

    #[test]
    fn auth_required_event_is_dutch_and_has_no_grade_detail() {
        let e = auth_required_event();
        assert_eq!(e.title, "Inloggen vereist");
        assert!(e.body.contains("Log opnieuw in"));
        assert!(e.changes.is_none());
    }

    #[tokio::test]
    async fn disabled_and_night_ticks_skip_without_network_and_write_heartbeat() {
        let dir = std::env::temp_dir().join(format!(
            "friday-notifier-engine-{}-skip",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Disabled master switch.
        std::fs::write(
            dir.join(crate::prefs::PREFS_FILE),
            r#"{"notifyEnabled":false}"#,
        )
        .unwrap();
        let now = 1_800_000_000_000i64;
        let mut deliver = |_: &NotifyEvent| -> bool { panic!("must not deliver") };
        let outcome = run_live_tick(&dir, now, false, &mut deliver).await;
        assert_eq!(outcome.status, "skipped");
        assert_eq!(outcome.reason.as_deref(), Some("disabled"));
        let hb = read_heartbeat(&dir).expect("heartbeat written");
        assert_eq!(hb.last_check, Some(now));
        assert_eq!(hb.skipped.as_deref(), Some("disabled"));

        // Night sleep skip: 23:30 Amsterdam in winter (22:30 UTC).
        let night_now = 1_796_346_000_000i64;
        std::fs::write(
            dir.join(crate::prefs::PREFS_FILE),
            r#"{"notifyNightSleep":true,"notifyNightSleepStart":22,"notifyNightSleepEnd":7}"#,
        )
        .unwrap();
        let outcome = run_live_tick(&dir, night_now, false, &mut deliver).await;
        assert_eq!(outcome.status, "skipped");
        assert_eq!(outcome.reason.as_deref(), Some("night-sleep"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn rejected_auth_marks_state_once_and_never_clears_tokens_metadata() {
        let dir = std::env::temp_dir().join(format!(
            "friday-notifier-engine-{}-auth",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Simulate a corrupt/unreadable token metadata without keyring: prepare
        // returns StoreUnavailable (transient), tokens.json must remain.
        std::fs::write(dir.join("tokens.json"), "corrupt{{{").unwrap();
        let now = 1_800_000_000_000i64;
        let mut deliver = |_: &NotifyEvent| -> bool { true };
        let outcome = run_live_tick(&dir, now, false, &mut deliver).await;
        assert_eq!(outcome.status, "error");
        assert_eq!(outcome.reason.as_deref(), Some("auth-store"));
        assert!(dir.join("tokens.json").exists());
        let hb = read_heartbeat(&dir).unwrap();
        assert!(hb.consecutive_failures >= 1);

        // Pure rejected-marker logic shows the notice only once per stamp.
        assert!(mark_auth_rejected(&dir, now, "stamp-a", false).unwrap());
        assert!(!mark_auth_rejected(&dir, now + 1, "stamp-a", false).unwrap());
        assert!(mark_auth_rejected(&dir, now + 2, "stamp-b", false).unwrap());
        let state = load_state(&dir).unwrap();
        assert_eq!(state.auth_rejected_store_stamp.as_deref(), Some("stamp-b"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
