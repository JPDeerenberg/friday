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
    // minute; the TS engine applies the user's 15-minute (or other) throttle.
    // Spawned FIRST and unconditionally: a tray failure (e.g. a desktop
    // environment without StatusNotifier support) must not kill the app
    // startup or starve the tick — the tray is best-effort below.
    let ticker = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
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
