//! Widget snapshot file bridge: the TS writer (`writeWidgetSnapshot` in
//! `src/lib/widget-snapshot-writer.ts`) sends the serialized snapshot here,
//! and the Android home-screen widget reads it back.
//!
//! Path mapping (verified against the codebase, not assumed):
//! - Kotlin `WidgetUpdater.refresh()` reads exactly
//!   `File(context.filesDir, "snapshot.json")` — no fallback path.
//! - `context.filesDir` is `app_data_dir()/files/` on Android:
//!   `commands/notifications.rs` (`get_sync_state_debug`, "SyncStateManager
//!   writes to context.filesDir = app_data_dir/files/sync_state.json") reads
//!   `sync_state.json` from `data_dir.join("files")` first, and
//!   `SyncWorker.kt` treats `filesDir.parentFile` as the Tauri
//!   `app_data_dir` (where `tokens.json` lives).
//! So on Android we write `app_data_dir()/files/snapshot.json` — the very
//! file `WidgetUpdater.kt` opens. Everywhere else there is no Kotlin
//! reader, so the snapshot lands at `app_data_dir()/snapshot.json`; on iOS
//! and macOS it is additionally written into the shared App Group container
//! (`group.com.joris.friday`) for the WidgetKit extensions, best-effort.
//!
//! The write is atomic (unique temp file in the same directory + rename,
//! mirroring `SyncStateManager.writeJsonAtomically` in Kotlin) so the
//! widget, syncing in the background process, never sees a torn file.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Manager};

/// Hard ceiling for one snapshot payload. The TS builder already caps the
/// serialized blob under 49 KB (`MAX_WIDGET_SNAPSHOT_BYTES` in
/// `widget-snapshot.ts`); 60 KB leaves headroom and rejects anything absurd.
pub const MAX_WIDGET_SNAPSHOT_PAYLOAD_BYTES: usize = 60 * 1024;

const SNAPSHOT_FILENAME: &str = "snapshot.json";

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Reject anything that is not a JSON object carrying a `version` field,
/// and anything over the size cap. Pure so the host build covers it.
fn validate_widget_snapshot_payload(payload: &str) -> Result<(), String> {
    if payload.len() > MAX_WIDGET_SNAPSHOT_PAYLOAD_BYTES {
        return Err(format!(
            "widget snapshot payload too large: {} bytes (max {})",
            payload.len(),
            MAX_WIDGET_SNAPSHOT_PAYLOAD_BYTES
        ));
    }
    let value: serde_json::Value = serde_json::from_str(payload)
        .map_err(|e| format!("widget snapshot payload is not valid JSON: {e}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "widget snapshot payload must be a JSON object".to_string())?;
    match object.get("version") {
        Some(version) if !version.is_null() => Ok(()),
        _ => Err("widget snapshot payload is missing the \"version\" field".to_string()),
    }
}

/// Android: `app_data_dir()/files/snapshot.json` (== Kotlin `filesDir`).
/// Other platforms: `app_data_dir()/snapshot.json`.
fn widget_snapshot_path(app_data_dir: &Path, is_android: bool) -> PathBuf {
    if is_android {
        app_data_dir.join("files").join(SNAPSHOT_FILENAME)
    } else {
        app_data_dir.join(SNAPSHOT_FILENAME)
    }
}

/// Write `payload` to `path` via a PID/counter-unique temp file in the same
/// directory + rename, so a concurrent reader never sees a partial file.
fn write_widget_snapshot_file(path: &Path, payload: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "widget snapshot path has no parent directory".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| {
        format!(
            "cannot create widget snapshot directory {}: {e}",
            parent.display()
        )
    })?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(SNAPSHOT_FILENAME);
    let counter = TMP_COUNTER.fetch_add(1, Ordering::SeqCst);
    let tmp_path = parent.join(format!("{file_name}.{}.{counter}.tmp", std::process::id()));

    let write_result = (|| -> Result<(), String> {
        let mut file = std::fs::File::create(&tmp_path)
            .map_err(|e| format!("cannot create {}: {e}", tmp_path.display()))?;
        file.write_all(payload.as_bytes())
            .map_err(|e| format!("cannot write {}: {e}", tmp_path.display()))?;
        file.sync_all()
            .map_err(|e| format!("cannot sync {}: {e}", tmp_path.display()))?;
        drop(file);
        std::fs::rename(&tmp_path, path).map_err(|e| {
            format!(
                "cannot rename {} to {}: {e}",
                tmp_path.display(),
                path.display()
            )
        })?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_result
}

/// Shared App Group identifier for the iOS and macOS widget extensions
/// (`group.com.joris.friday` — see `gen/apple/project.yml`,
/// `gen/macos-widget/project.yml`, and the entitlements files). The
/// extensions read `snapshot.json` from this group's container; the app
/// writes it there in addition to its own `app_data_dir` copy.
#[cfg(any(target_os = "ios", target_os = "macos"))]
const WIDGET_APP_GROUP: &str = "group.com.joris.friday";

/// Resolve the App Group container directory via Foundation FFI
/// (`NSFileManager.containerURL(forSecurityApplicationGroupIdentifier:)`).
/// Returns `None` when the group is unavailable (entitlement missing under
/// free-team signing, API failure) — callers treat that as best-effort.
/// No objc2 dependency: raw runtime calls, null-checked at every step.
#[cfg(any(target_os = "ios", target_os = "macos"))]
fn group_container_dir() -> Option<PathBuf> {
    use std::ffi::{c_char, c_void, CStr, CString};
    // No #[link(name = "CoreFoundation")]: CoreFoundation is a framework,
    // not a -l library (ld fails with "library 'CoreFoundation' not found"
    // on macOS). The symbols resolve through the CoreFoundation framework
    // that std + Foundation already link on Apple platforms.
    extern "C" {
        fn CFStringCreateWithCString(
            alloc: *mut c_void,
            c_str: *const c_char,
            encoding: u32,
        ) -> *mut c_void;
        fn CFRelease(cf: *mut c_void);
    }
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend(receiver: *mut c_void, sel: *mut c_void, ...) -> *mut c_void;
    }
    // Darwin variadic ABI pitfall: on ARM64 macOS/iOS, variadic arguments
    // are passed on the stack, but `objc_msgSend` is a fixed-arity stub
    // using the register ABI. Calling it through a variadic signature
    // therefore delivers garbage receiver/SEL/argument pointers and
    // crashes (SIGSEGV/PAC) inside the callee. Transmute the function
    // pointer to per-arity fixed signatures instead (the objc2 approach)
    // so the compiler emits plain register-ABI calls. Never call the
    // variadic declaration directly on Apple ARM64.
    type Send0 = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;
    type Send1 = unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> *mut c_void;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    unsafe {
        let send0: Send0 = std::mem::transmute(objc_msgSend as usize);
        let send1: Send1 = std::mem::transmute(objc_msgSend as usize);
        // Bind every CString up front so no `?` below can leak `cf_string`.
        let group = CString::new(WIDGET_APP_GROUP).ok()?;
        let class_name = CString::new("NSFileManager").ok()?;
        let default_manager_name = CString::new("defaultManager").ok()?;
        let container_name =
            CString::new("containerURLForSecurityApplicationGroupIdentifier:").ok()?;
        let path_name = CString::new("path").ok()?;
        let utf8_name = CString::new("UTF8String").ok()?;
        let cf_string = CFStringCreateWithCString(
            std::ptr::null_mut(),
            group.as_ptr(),
            K_CF_STRING_ENCODING_UTF8,
        );
        if cf_string.is_null() {
            return None;
        }
        let fm_class = objc_getClass(class_name.as_ptr());
        if fm_class.is_null() {
            CFRelease(cf_string);
            return None;
        }
        let default_manager_sel = sel_registerName(default_manager_name.as_ptr());
        if default_manager_sel.is_null() {
            CFRelease(cf_string);
            return None;
        }
        let file_manager = send0(fm_class, default_manager_sel);
        if file_manager.is_null() {
            CFRelease(cf_string);
            return None;
        }
        let container_sel = sel_registerName(container_name.as_ptr());
        if container_sel.is_null() {
            CFRelease(cf_string);
            return None;
        }
        let container = send1(file_manager, container_sel, cf_string);
        CFRelease(cf_string);
        if container.is_null() {
            return None;
        }
        let path_sel = sel_registerName(path_name.as_ptr());
        if path_sel.is_null() {
            return None;
        }
        let path_obj = send0(container, path_sel);
        if path_obj.is_null() {
            return None;
        }
        let utf8_sel = sel_registerName(utf8_name.as_ptr());
        if utf8_sel.is_null() {
            return None;
        }
        let utf8 = send0(path_obj, utf8_sel) as *const c_char;
        if utf8.is_null() {
            return None;
        }
        Some(PathBuf::from(
            CStr::from_ptr(utf8).to_string_lossy().into_owned(),
        ))
    }
}

/// Persist the serialized widget snapshot so the Android widget
/// (`WidgetUpdater.kt`) can read it from `filesDir/snapshot.json`.
/// `app` is injected by Tauri and never sent from JS.
#[tauri::command]
pub fn write_widget_snapshot(app: AppHandle, payload: String) -> Result<(), String> {
    validate_widget_snapshot_payload(&payload)?;
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let path = widget_snapshot_path(&data_dir, cfg!(target_os = "android"));
    write_widget_snapshot_file(&path, &payload)?;
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    {
        // Best-effort second write into the shared App Group container for
        // the WidgetKit extension (iOS home screen, macOS Notification
        // Center). Missing group (free-team signing without the
        // entitlement, or an ad-hoc-signed macOS build whose group is not
        // provisioned) leaves the widget on its placeholder; the app copy
        // above already succeeded. Timeline refresh is the extension's own
        // ~15-minute policy — no WidgetKit reload call from here.
        if let Some(dir) = group_container_dir() {
            let _ = write_widget_snapshot_file(&dir.join(SNAPSHOT_FILENAME), &payload);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        validate_widget_snapshot_payload, widget_snapshot_path, write_widget_snapshot_file,
        MAX_WIDGET_SNAPSHOT_PAYLOAD_BYTES,
    };
    use std::path::PathBuf;

    #[test]
    fn accepts_a_versioned_object() {
        assert!(validate_widget_snapshot_payload(r#"{"version":1,"level":3}"#).is_ok());
        assert!(validate_widget_snapshot_payload(r#"{"version":2}"#).is_ok());
    }

    #[test]
    fn rejects_non_objects_and_missing_version() {
        for bad in [
            "",
            "not json",
            "[1,2]",
            "\"snapshot\"",
            "42",
            "null",
            "{}",
            r#"{"level":3}"#,
            r#"{"version":null}"#,
        ] {
            assert!(
                validate_widget_snapshot_payload(bad).is_err(),
                "must reject: {bad:?}"
            );
        }
    }

    #[test]
    fn rejects_payloads_over_the_size_cap() {
        // Valid JSON object with a version, but one byte over the cap.
        let prefix = r#"{"version":1,"pad":""#;
        let suffix = "\"}";
        let pad_len = MAX_WIDGET_SNAPSHOT_PAYLOAD_BYTES + 1 - prefix.len() - suffix.len();
        let oversized = format!("{prefix}{}{suffix}", "x".repeat(pad_len));
        assert_eq!(oversized.len(), MAX_WIDGET_SNAPSHOT_PAYLOAD_BYTES + 1);
        assert!(validate_widget_snapshot_payload(&oversized).is_err());

        // Exactly at the cap is allowed.
        let at_cap = format!("{prefix}{}{suffix}", "x".repeat(pad_len - 1));
        assert_eq!(at_cap.len(), MAX_WIDGET_SNAPSHOT_PAYLOAD_BYTES);
        assert!(validate_widget_snapshot_payload(&at_cap).is_ok());
    }

    #[test]
    fn android_path_is_files_dir_other_platforms_use_app_data_root() {
        let data_dir = PathBuf::from("/data/app");
        assert_eq!(
            widget_snapshot_path(&data_dir, true),
            PathBuf::from("/data/app/files/snapshot.json")
        );
        assert_eq!(
            widget_snapshot_path(&data_dir, false),
            PathBuf::from("/data/app/snapshot.json")
        );
    }

    #[test]
    fn atomic_write_round_trips_and_leaves_no_temp_file() {
        let dir = std::env::temp_dir().join(format!(
            "friday-widget-snapshot-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        // Nested target: the writer must create the `files/` directory itself.
        let path = dir.join("files").join("snapshot.json");

        write_widget_snapshot_file(&path, r#"{"version":1,"level":2}"#).expect("first write");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read back"),
            r#"{"version":1,"level":2}"#
        );

        // Overwrite replaces cleanly.
        write_widget_snapshot_file(&path, r#"{"version":1,"level":5}"#).expect("overwrite");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read back after overwrite"),
            r#"{"version":1,"level":5}"#
        );

        let leftovers: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .expect("list dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "temp files left behind: {leftovers:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
