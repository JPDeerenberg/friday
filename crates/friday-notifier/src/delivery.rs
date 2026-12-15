//! Platform delivery via notify-rust (pure-Rust zbus backend on Linux, no
//! libdbus) and best-effort click activation through the app deep link.
//!
//! Windows unpackaged-exe toast limitation: WinRT toasts show reliably with a
//! registered AppUserModelID backed by a Start-menu shortcut carrying the same
//! AUMID; the installer step should create that shortcut. Without it Windows
//! may show a generic toast and click activation may only launch the protocol
//! handler via `m6loapp://…` (best effort, documented in docs/NOTIFIER.md).

use crate::diff::NotifyEvent;
use notify_rust::Notification;
use std::process::{Command, Stdio};

/// Percent-encode a query value conservatively (only unreserved chars stay).
fn encode_component(input: &str) -> String {
    let mut out = String::new();
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Deep link opened on click. Keeps the existing app scheme
/// (`m6loapp://…`, see tauri.conf.json deep-link config / Login).
pub fn notification_deep_link(event: &NotifyEvent) -> String {
    let mut url = format!(
        "m6loapp://notification?page={}&type={}",
        encode_component(&event.page),
        encode_component(&event.event_type)
    );
    if let Some(id) = &event.id {
        url.push_str("&id=");
        url.push_str(&encode_component(id));
    }
    url
}

/// Launch/focus the app through the OS protocol handler; best-effort per OS.
pub fn open_deep_link(event: &NotifyEvent) {
    let url = notification_deep_link(event);
    let mut command = {
        #[cfg(target_os = "windows")]
        {
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", "start", "", &url]);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            cmd
        }
        #[cfg(target_os = "macos")]
        {
            let mut cmd = Command::new("open");
            cmd.arg(&url);
            cmd
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let mut cmd = Command::new("xdg-open");
            cmd.arg(&url);
            cmd
        }
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Err(_e) = command.spawn() {
        log::debug!("kon deep link niet openen (geen protocolhandler?)");
    }
}

/// Show one notification. Returns false on delivery failure (caller still
/// persists the baseline after attempting, matching the TS engine contract).
pub fn deliver_event(event: &NotifyEvent) -> bool {
    let mut notification = Notification::new();
    notification
        .appname("Friday")
        .summary(&event.title)
        .body(&event.body)
        .action("default", "Openen");
    match notification.show() {
        Ok(handle) => {
            let event_clone = event.clone();
            // Wait for click in the background (service process stays alive).
            // Best-effort: dismissed/closed notifications just end the thread.
            std::thread::spawn(move || {
                let _ = handle.wait_for_action(|action| {
                    if action == "default" {
                        open_deep_link(&event_clone);
                    }
                });
            });
            true
        }
        Err(_e) => {
            // Never log title/body: a revealed grade value may be in the body.
            log::warn!(
                "melding van type {} kon niet worden getoond",
                event.event_type
            );
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_event() -> NotifyEvent {
        NotifyEvent {
            event_type: "grade".into(),
            title: "Nieuw cijfer".into(),
            body: "Open Friday".into(),
            page: "grades".into(),
            id: Some("42".into()),
            relevance: Some(15),
            changes: None,
        }
    }

    #[test]
    fn deep_link_uses_existing_scheme_and_sanitizes_values() {
        let event = test_event();
        assert_eq!(
            notification_deep_link(&event),
            "m6loapp://notification?page=grades&type=grade&id=42"
        );
        let weird = NotifyEvent {
            event_type: "calendar".into(),
            page: "calendar".into(),
            id: Some("a b&c".into()),
            title: "x".into(),
            body: "y".into(),
            relevance: None,
            changes: None,
        };
        let link = notification_deep_link(&weird);
        assert!(!link.contains(' '));
        assert!(link.contains("a%20b%26c"));
    }
}
