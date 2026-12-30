//! Desktop-only notification lifecycle: tray icon, close-to-tray, start-hidden
//! and the 60-second `notify-tick` that drives the shared TS engine.
//!
//! Android and iOS compile this module for the shared state/commands only; the
//! tray, plugins and tokio interval are desktop-only. Kotlin remains the only
//! Android notifier.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::State;

/// Shared with the `set_close_to_tray` / `get_started_hidden` commands.
pub struct DesktopNotifyState {
    close_to_tray: AtomicBool,
    started_hidden: AtomicBool,
}

impl DesktopNotifyState {
    pub fn new(started_hidden: bool) -> Self {
        Self {
            close_to_tray: AtomicBool::new(false),
            started_hidden: AtomicBool::new(started_hidden),
        }
    }
}

#[tauri::command]
pub fn set_close_to_tray(
    state: State<'_, DesktopNotifyState>,
    enabled: bool,
) -> Result<(), String> {
    state.close_to_tray.store(enabled, Ordering::Relaxed);
    Ok(())
}

/// True when this process was launched by the autostart entry with `--hidden`.
#[tauri::command]
pub fn get_started_hidden(state: State<'_, DesktopNotifyState>) -> bool {
    state.started_hidden.load(Ordering::Relaxed)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn setup(app: &mut tauri::App) -> tauri::Result<()> {
    use tauri::{Emitter, Manager};

    // JS timers can be throttled in a hidden webview. Rust emits a tick every
    // minute as the FALLBACK driver; when the standalone friday-notifier
    // service has a fresh heartbeat (<3 min) it owns polling/seen-state and
    // the TS engine must stand down (single-writer rule), so we skip emitting.
    // Spawned FIRST and unconditionally: a tray failure (e.g. a desktop
    // environment without StatusNotifier support) must not kill the app
    // startup or starve the tick — the tray is best-effort below.
    let ticker = app.handle().clone();
    let notifier_data_dir = app.handle().path().app_data_dir().ok();

    // After an AppImage upgrade, refresh the copied sidecar and autostart
    // entry in the background, but only when the user already installed the
    // service. Never opt in a service the user did not ask for.
    if should_refresh_installed_notifier(
        std::env::var("APPIMAGE")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false),
        desktop_notifier_installed(),
    ) {
        if let Some(dir) = notifier_data_dir.clone() {
            std::thread::spawn(move || {
                let _ = crate::commands::notifications::refresh_installed_notifier_sidecar(&dir);
            });
        }
    }

    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            if let Some(dir) = notifier_data_dir.as_deref() {
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                if notifier_heartbeat_fresh(dir, now_ms) {
                    continue;
                }
            }
            let _ = ticker.emit("notify-tick", "timer");
        }
    });

    if let Err(e) = setup_tray(app) {
        log::warn!("[Notify] tray setup failed, continuing without tray: {e}");
    }

    // Close-to-tray is off by default; the frontend sets it from userSettings.
    let handle = app.handle().clone();
    if let Some(window) = app.get_webview_window("main") {
        window.on_window_event(move |event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = handle.state::<DesktopNotifyState>();
                if state.close_to_tray.load(Ordering::Relaxed) {
                    api.prevent_close();
                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = window.hide();
                    }
                }
            }
        });
    }

    Ok(())
}

/// Read `notifier_heartbeat.json` as a generic JSON object (missing/corrupt ->
/// None, never panics). Shared by status command and fallback ticker.
pub(crate) fn read_heartbeat_object(data_dir: &std::path::Path) -> Option<serde_json::Value> {
    let raw = std::fs::read_to_string(data_dir.join("notifier_heartbeat.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value.is_object().then_some(value)
}

/// Fresh heartbeat (<3 min old, small future-skew tolerance) means the
/// standalone service is active and owns notifications.
pub(crate) fn notifier_heartbeat_fresh(data_dir: &std::path::Path, now_ms: i64) -> bool {
    let Some(value) = read_heartbeat_object(data_dir) else {
        return false;
    };
    let Some(last_check) = value.get("lastCheck").and_then(|v| v.as_i64()) else {
        return false;
    };
    let age = now_ms.saturating_sub(last_check);
    (-60_000..180_000).contains(&age)
}

/// Only refresh an already-installed service from an AppImage startup.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(crate) fn should_refresh_installed_notifier(appimage_present: bool, installed: bool) -> bool {
    appimage_present && installed
}

/// Linux autostart-entry check with an explicit config base (test seam).
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub(crate) fn desktop_notifier_installed_at(config_base: &std::path::Path) -> bool {
    config_base
        .join("autostart/friday-notifier.desktop")
        .exists()
}

/// Detect the per-user autostart entry without admin rights (mirrors
/// `crates/friday-notifier/src/autostart.rs`).
pub(crate) fn desktop_notifier_installed() -> bool {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "FridayNotifier",
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(target_os = "macos")]
    {
        dirs::home_dir()
            .map(|h| {
                h.join("Library/LaunchAgents/com.joris.friday.notifier.plist")
                    .exists()
            })
            .unwrap_or(false)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let base = match std::env::var("XDG_CONFIG_HOME") {
            Ok(v) if !v.trim().is_empty() => std::path::PathBuf::from(v),
            _ => match dirs::config_dir() {
                Some(p) => p,
                None => return false,
            },
        };
        desktop_notifier_installed_at(&base)
    }
}

/// Tray icon + menu. Best-effort: callers log and continue on failure (some
/// Linux desktop environments have no usable StatusNotifier host).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn setup_tray(app: &mut tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri::Emitter;

    let open = MenuItem::with_id(app, "open", "Openen", true, None::<&str>)?;
    let sync = MenuItem::with_id(app, "sync", "Nu synchroniseren", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Afsluiten", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &sync, &quit])?;

    let mut tray = TrayIconBuilder::with_id("friday-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Friday")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main_window(app),
            "sync" => {
                show_main_window(app);
                // Bypass the engine's interval throttle: this is an explicit
                // user action from the tray.
                let _ = app.emit("notify-tick", "manual");
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn setup(_app: &mut tauri::App) -> tauri::Result<()> {
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn show_main_window(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn refresh_only_when_appimage_and_installed() {
        assert!(should_refresh_installed_notifier(true, true));
        assert!(!should_refresh_installed_notifier(true, false));
        assert!(!should_refresh_installed_notifier(false, true));
        assert!(!should_refresh_installed_notifier(false, false));
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    #[test]
    fn installed_seam_detects_desktop_entry() {
        let dir = std::env::temp_dir().join(format!(
            "friday-desktop-notifier-installed-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!desktop_notifier_installed_at(&dir));
        let autostart = dir.join("autostart");
        std::fs::create_dir_all(&autostart).unwrap();
        std::fs::write(
            autostart.join("friday-notifier.desktop"),
            "[Desktop Entry]\n",
        )
        .unwrap();
        assert!(desktop_notifier_installed_at(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
