//! Standalone desktop notification service for Friday.
//!
//! Deliberately Tauri-free and independent from `src-tauri` (own package and
//! release profile). Shares auth/session/client with the app and Android sync
//! through `friday-auth`, and the pure notification diff with the webview TS
//! engine through `shared/notify-spec/*.json` golden fixtures.

pub mod auth;
pub mod autostart;
pub mod delivery;
pub mod diff;
pub mod engine;
pub mod fetch;
pub mod prefs;
pub mod state;
pub mod time;

use std::sync::OnceLock;

struct NotifierLogger {
    level: log::LevelFilter,
}

impl log::Log for NotifierLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        // Only our own crate's messages: dependency logs (friday-auth error
        // lines include API URLs) must never leak secrets/school URLs.
        metadata.level() <= self.level && metadata.target().starts_with("friday_notifier")
    }

    fn log(&self, record: &log::Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        eprintln!("[friday-notifier] {} {}", record.level(), record.args());
    }

    fn flush(&self) {}
}

static LOGGER: OnceLock<NotifierLogger> = OnceLock::new();

/// Info-level stderr logger; set `FRIDAY_NOTIFIER_LOG=debug` for verbose logs.
/// Never logs event titles/bodies, token values, person ids or school URLs.
pub fn init_logging() {
    let level = match std::env::var("FRIDAY_NOTIFIER_LOG")
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "debug" => log::LevelFilter::Debug,
        "warn" => log::LevelFilter::Warn,
        "error" => log::LevelFilter::Error,
        "off" => log::LevelFilter::Off,
        _ => log::LevelFilter::Info,
    };
    let logger = LOGGER.get_or_init(|| NotifierLogger { level });
    let _ = log::set_logger(logger);
    log::set_max_level(level);
}
