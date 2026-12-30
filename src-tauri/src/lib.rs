#![allow(clippy::all, clippy::pedantic, clippy::nursery)]
#![allow(warnings)]
mod ai;
mod ai_client;
mod auth;
mod client;
mod commands;
mod desktop_notify;
pub mod mcp;
mod mcp_server;
mod models;
mod secure_store;
mod share_file;
mod somtoday;
mod tls;

#[cfg(target_os = "android")]
pub mod jni;

use client::{MagisterClient, SharedClient};
use commands::ai::AiState;
use std::sync::Arc;
use tokio::sync::Mutex;

use tauri::Manager;

/// A friend link that arrived before the webview was ready (cold start via an
/// App Link / QR). Tauri does not replay events to listeners that register
/// late, so the URL is queued here and drained by `take_friend_link` once the
/// frontend listens.
#[derive(Default)]
pub struct PendingFriendLink(std::sync::Mutex<Option<String>>);

#[tauri::command]
fn take_friend_link(state: tauri::State<'_, PendingFriendLink>) -> Option<String> {
    state.0.lock().ok().and_then(|mut pending| pending.take())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let client: SharedClient = Arc::new(Mutex::new(MagisterClient::new()));
    let client_for_setup = client.clone();

    let mut builder = tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::new()
                // `Builder::new()` already comes with a Stdout and a LogDir target;
                // adding ours on top wrote every line twice (and to the log file twice).
                .clear_targets()
                .target(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Stdout,
                ))
                // Persist logs to disk (app_log_dir) so intermittent bugs —
                // like the token-refresh issue, which can happen hours apart
                // and is impractical to catch live with `adb logcat` — leave
                // a trail that can be exported after the fact via the
                // `export_debug_log` command, instead of only being visible
                // while a debugger/logcat is actively attached.
                .target(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("friday".to_string()),
                    },
                ))
                .max_file_size(5_000_000) // 5MB per file before rotating
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
                .level(if cfg!(debug_assertions) {
                    log::LevelFilter::Debug
                } else {
                    log::LevelFilter::Info
                })
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init());

    // Desktop + iOS: OS notifications (iOS schedules local reminders for known
    // deadlines/tests). Android keeps its native Kotlin notifier.
    #[cfg(not(target_os = "android"))]
    {
        builder = builder.plugin(tauri_plugin_notification::init());
    }

    // Desktop-only: optional start-at-login (`--hidden` keeps the window in
    // the tray).
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ));
    }

    // Dev-only automation bridge (agent tooling). Enabled with
    // `tauri dev -- --features devtools`; never linked into releases.
    #[cfg(feature = "devtools")]
    {
        builder = builder.plugin(tauri_plugin_mcp_bridge::init());
    }

    builder
        .setup(move |app| {
            // Initialize AI state with app data directory
            let app_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::path::PathBuf::from("."));
            let ai_state = AiState::new(app_data_dir.clone());
            let ai_config = ai_state.config.clone();
            app.manage(ai_state);
            let ai_schedule_state =
                commands::ai_schedule::AiScheduleState::new(app_data_dir.clone());
            app.manage(ai_schedule_state);
            let ai_notes_state = commands::ai_notes::AiNotesState::new(app_data_dir);
            app.manage(ai_notes_state);

            // Tray, close-to-tray and the 60 s `notify-tick` driver. No-op on
            // mobile; the commands still exist so the frontend can ask.
            desktop_notify::setup(app)?;

            // Off the setup-hook critical path so it doesn't delay window creation.
            // Android's keyring store reads ndk-context, which Tao initializes
            // asynchronously — `secure_store::get_secret` (via `ensure_store`)
            // already waits for that deterministically, so no fixed delay is needed.
            tauri::async_runtime::spawn(async move {
                AiState::load_api_key_async(ai_config).await;
            });

            // Give the client a handle so ensure_valid_token() can persist mid-session
            // token refreshes to disk (see client.rs / bug #11). Using spawn (not
            // block_on) — block_on nested inside Tauri's own setup runtime has caused
            // "cannot start a runtime from within a runtime" panics in similar cases;
            // this just needs to finish before the first real command runs, which it
            // will trivially.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                client_for_setup.lock().await.set_app_handle(handle);
            });
            #[cfg(mobile)]
            {
                use tauri::Emitter;
                use tauri_plugin_deep_link::DeepLinkExt;
                let app_handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        let raw = url.as_str();
                        // Phase 4 plan/todo links (friday://plan/add?...,
                        // friday://todo/add?...): pass the raw URL through;
                        // the frontend parses/sanitizes it (plan-automation.ts
                        // `parsePlanDeepLink`) and stores a pending item.
                        let is_plan_link = url.scheme() == "friday"
                            && matches!(
                                url.host_str(),
                                Some("plan") | Some("todo")
                            )
                            && matches!(url.path(), "/add" | "/add/");
                        if is_plan_link {
                            app_handle.emit("external-plan-add", raw).ok();
                        } else if url.scheme() == "m6loapp" {
                            app_handle.emit("auth-callback", raw).ok();
                        } else if raw.contains("friend=") {
                            // Friend link (https://fridayapp.nl/#friend=…): queue it for
                            // the cold-start case and notify a running webview.
                            if let Some(state) = app_handle.try_state::<PendingFriendLink>() {
                                if let Ok(mut pending) = state.0.lock() {
                                    *pending = Some(raw.to_string());
                                }
                            }
                            app_handle.emit("friend-link", raw).ok();
                        }
                    }
                });
            }
            Ok(())
        })
        .manage(PendingFriendLink::default())
        .manage(somtoday::SomtodayState::new())
        .manage(desktop_notify::DesktopNotifyState::new(
            std::env::args().any(|arg| arg == "--hidden"),
        ))
        .manage(client)
        .invoke_handler(tauri::generate_handler![
            // Deep links (friend links opened from another app / QR)
            take_friend_link,
            // Auth
            commands::auth::start_login_flow,
            commands::auth::handle_auth_callback,
            commands::auth::is_authenticated,
            commands::auth::get_account,
            commands::auth::get_person_id,
            commands::auth::get_profile_picture,
            commands::auth::logout,
            commands::auth::restore_session,
            // Somtoday desktop login/session commands (feature `somtoday`,
            // off by default; commands return a clear error when disabled)
            somtoday::start_somtoday_login,
            somtoday::start_somtoday_paste_login,
            somtoday::complete_somtoday_paste_login,
            somtoday::restore_somtoday_session,
            somtoday::get_somtoday_session_status,
            somtoday::somtoday_session_summary,
            somtoday::logout_somtoday,
            somtoday::somtoday_call,
            // Somtoday test mode (feature `somtoday-probe`, off by default;
            // stubs return clear Dutch errors/false when disabled)
            somtoday::somtoday_probe_available,
            somtoday::somtoday_probe_run,
            somtoday::somtoday_probe_failure_report,
            somtoday::somtoday_probe_refresh,
            somtoday::somtoday_probe_save,
            commands::auth::get_profile_info,
            commands::auth::get_profile_addresses,
            commands::auth::get_profile_authorization,
            commands::auth::get_profile_answers,
            commands::auth::get_career_info,
            // Calendar
            commands::calendar::get_calendar_events,
            commands::calendar::get_absences,
            commands::calendar::get_calendar_event,
            commands::calendar::create_calendar_event,
            commands::calendar::update_calendar_event,
            commands::calendar::delete_calendar_event,
            commands::calendar::download_file,
            // Grades
            commands::grades::get_schoolyears,
            commands::grades::get_grades,
            commands::grades::get_grade_extra_info,
            commands::grades::get_bulk_grade_extra_info,
            commands::grades::get_recent_grades,
            // Messages
            commands::messages::get_message_folders,
            commands::messages::get_messages,
            commands::messages::get_message_detail,
            commands::messages::get_message_attachments,
            commands::messages::upload_message_attachment_bytes,
            commands::messages::send_message,
            commands::messages::mark_messages_as_read,
            commands::messages::move_messages_to_folder,
            commands::messages::delete_messages,
            commands::messages::search_contacts,
            // Assignments
            commands::assignments::get_assignments,
            commands::assignments::get_assignment_detail,
            commands::assignments::get_assignment_version,
            commands::assignments::hand_in_assignment,
            commands::assignments::upload_assignment_attachment,
            commands::assignments::upload_assignment_attachment_bytes,
            // Leermiddelen
            commands::leermiddelen::get_leermiddelen,
            commands::leermiddelen::get_leermiddel_launch_url,
            // Activities
            commands::activities::get_activities,
            commands::activities::get_activity_elements,
            commands::activities::subscribe_activity_element,
            commands::activities::unsubscribe_activity_element,
            // Bronnen
            commands::bronnen::get_bronnen,
            commands::bronnen::get_external_bron_sources,
            // Studiewijzers
            commands::studiewijzers::get_studiewijzers,
            commands::studiewijzers::get_studiewijzer_detail,
            commands::studiewijzers::get_studiewijzer_onderdeel_detail,
            commands::notifications::trigger_test_notification,
            commands::notifications::show_notification,
            commands::notifications::trigger_sync,
            commands::notifications::sync_notification_preferences,
            commands::notifications::open_notification_policy_settings,
            commands::notifications::trigger_dnd_test,
            commands::notifications::clear_sync_state,
            commands::notifications::get_sync_state_debug,
            commands::notifications::get_debug_info,
            commands::notifications::get_sync_interval,
            commands::notifications::set_sync_interval,
            commands::notifications::get_night_sleep_config,
            commands::notifications::set_night_sleep_config,
            commands::notifications::get_disable_all_notifications,
            commands::notifications::set_disable_all_notifications,
            commands::notifications::get_dnd_access_status,
            commands::notifications::get_sync_health,
            commands::notifications::open_exact_alarm_settings,
            commands::notifications::open_battery_optimization_settings,
            commands::notifications::set_grade_reveal,
            commands::notifications::set_dnd_config,
            commands::notifications::get_dnd_status,
            commands::notifications::request_notification_permission,
            commands::notifications::schedule_background_check_in_two_minutes,
            // Desktop background notification service (N-4/N-8)
            commands::notifications::write_desktop_notify_prefs,
            commands::notifications::get_desktop_notifier_status,
            commands::notifications::install_desktop_notifier,
            commands::notifications::uninstall_desktop_notifier,
            // Desktop lifecycle (tray/close-to-tray/started-hidden)
            desktop_notify::set_close_to_tray,
            desktop_notify::get_started_hidden,
            // AI commands
            commands::ai::get_ai_config,
            commands::ai::set_ai_config,
            commands::ai::validate_ai_key,
            commands::ai::ai_chat,
            commands::ai::ai_chat_with_tools,
            commands::ai::cancel_ai_chat,
            commands::ai::get_ai_diagnostics,
            commands::ai::clear_ai_diagnostics,
            commands::ai::ai_page_insight,
            commands::ai::list_ai_models,
            commands::ai::confirm_pending_action,
            // AI notes (AI Geheugen)
            commands::ai_notes::get_ai_notes,
            commands::ai_notes::get_ai_notes_history,
            commands::ai_notes::set_ai_notes,
            commands::ai_notes::restore_ai_notes_revision,
            commands::ai_notes::clear_ai_notes,
            // AI Schedule
            commands::ai_schedule::get_ai_schedule,
            commands::ai_schedule::create_ai_schedule_item,
            commands::ai_schedule::update_ai_schedule_item,
            commands::ai_schedule::delete_ai_schedule_item,
            commands::ai_schedule::replace_ai_schedule_items,
            commands::ai_schedule::complete_ai_schedule_item,
            commands::ai_schedule::dismiss_ai_schedule_item,
            commands::ai_schedule::get_merged_schedule,
            commands::ai_schedule::update_ai_schedule,
            commands::ai_schedule::set_homework_duration,
            // Beurs (Spellen): live EOD quotes via Stooq
            commands::quotes::get_stock_quotes,
            // Export
            commands::export::export_all_data,
            // Diagnostics
            commands::diagnostics::export_debug_log,
            commands::diagnostics::clear_debug_logs,
            // Widget snapshot (Android widget reads filesDir/snapshot.json)
            commands::widget_snapshot::write_widget_snapshot,
            // Built-in MCP server (loopback HTTP; inert until enabled in-app)
            mcp_server::set_mcp_server,
            mcp_server::get_mcp_server_status,
            mcp_server::update_mcp_config,
        ])
        .plugin(tauri_plugin_dialog::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
