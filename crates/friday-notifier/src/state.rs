//! On-disk state, atomic private writes, locks and heartbeat.
//!
//! Files live in the Tauri app data dir (`~/.local/share/com.joris.friday` on
//! Linux, `%APPDATA%/com.joris.friday` on Windows, Application Support on
//! macOS) or an override (`--data-dir` / `FRIDAY_DATA_DIR`):
//! - `notify_state.json` — seen baseline (0600, atomic tmp+rename)
//! - `notify_prefs.json` — app-written prefs (0600)
//! - `notifier_heartbeat.json` — status written every tick (0600)
//! - `notify_state.lock` — advisory lock around state read/diff/write
//! - `notifier.lock` — single-instance lock held by the running service

use fs4::{FileExt, TryLockError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::diff::NotifyBaseline;
use crate::prefs::PREFS_FILE;

pub const STATE_FILE: &str = "notify_state.json";
pub const HEARTBEAT_FILE: &str = "notifier_heartbeat.json";
pub const STATE_LOCK_FILE: &str = "notify_state.lock";
pub const INSTANCE_LOCK_FILE: &str = "notifier.lock";
pub const SERVICE_FRESH_MS: i64 = 3 * 60 * 1000;

pub fn default_data_dir() -> Result<PathBuf, String> {
    for key in ["FRIDAY_DATA_DIR", "FRIDAY_NOTIFIER_DATA_DIR"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed));
            }
        }
    }
    let base = dirs::data_dir().ok_or_else(|| "Geen gebruikersdatamap gevonden".to_string())?;
    Ok(base.join("com.joris.friday"))
}

/// Open (create if needed) a private 0600 file on Unix.
pub fn open_private_file(path: &Path) -> std::io::Result<(File, bool)> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let existed = path.exists();
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok((file, existed))
}

/// Atomic write via temp file in the same dir + rename; 0600 on Unix.
pub fn atomic_write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("state");
    let tmp = parent.join(format!(
        ".{}.tmp.{}.{}",
        name,
        std::process::id(),
        rand::random::<u64>()
    ));
    {
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

pub fn write_json_private<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    atomic_write_private(path, &bytes)
}

// ─── Locks ──────────────────────────────────────────────────────────────────

/// Held for the lifetime of the running service (`notifier.lock`).
pub struct InstanceLock {
    _file: File,
}

#[derive(Debug)]
pub enum InstanceLockError {
    AlreadyRunning,
    Io(String),
}

pub fn acquire_instance_lock(data_dir: &Path) -> Result<InstanceLock, InstanceLockError> {
    let path = data_dir.join(INSTANCE_LOCK_FILE);
    let (file, _) = open_private_file(&path).map_err(|e| InstanceLockError::Io(e.to_string()))?;
    match FileExt::try_lock(&file) {
        Ok(()) => Ok(InstanceLock { _file: file }),
        Err(TryLockError::WouldBlock) => Err(InstanceLockError::AlreadyRunning),
        Err(TryLockError::Error(e)) => Err(InstanceLockError::Io(e.to_string())),
    }
}

/// Advisory lock held around state read/diff/write (`notify_state.lock`).
pub struct StateLock {
    _file: File,
}

pub fn acquire_state_lock(data_dir: &Path, timeout: Duration) -> Result<StateLock, String> {
    let path = data_dir.join(STATE_LOCK_FILE);
    let (file, _) = open_private_file(&path).map_err(|e| format!("state lock open: {e}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        match FileExt::try_lock(&file) {
            Ok(()) => return Ok(StateLock { _file: file }),
            Err(TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    return Err("state lock timeout".to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(TryLockError::Error(e)) => return Err(format!("state lock: {e}")),
        }
    }
}

// ─── State ──────────────────────────────────────────────────────────────────

/// Missing or corrupt state returns `None` (treated as a silent first run so
/// a corrupt file can never trigger a flood or panic).
pub fn load_state(data_dir: &Path) -> Option<NotifyBaseline> {
    let path = data_dir.join(STATE_FILE);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => {
            log::warn!("notify_state.json kon niet worden gelezen");
            return None;
        }
    };
    let value: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => {
            log::warn!("notify_state.json is corrupt; stille baseline gebruikt");
            return None;
        }
    };
    if !value.is_object() {
        log::warn!("notify_state.json heeft onverwacht formaat; stille baseline gebruikt");
        return None;
    }
    match serde_json::from_value::<NotifyBaseline>(value) {
        Ok(state) => Some(state),
        Err(_) => {
            log::warn!("notify_state.json kon niet worden gelezen; stille baseline gebruikt");
            None
        }
    }
}

pub fn save_state(data_dir: &Path, state: &NotifyBaseline) -> Result<(), String> {
    write_json_private(&data_dir.join(STATE_FILE), state)
        .map_err(|e| format!("state opslaan mislukt: {e}"))
}

// ─── Heartbeat ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Heartbeat {
    pub pid: u32,
    pub version: String,
    pub last_check: Option<i64>,
    pub last_success: Option<i64>,
    pub last_error: Option<String>,
    pub consecutive_failures: u32,
    pub next_check: Option<i64>,
    pub interval_minutes: i64,
    pub auth_required: bool,
    pub skipped: Option<String>,
    pub failed_sections: Vec<String>,
}

impl Default for Heartbeat {
    fn default() -> Self {
        Self {
            pid: std::process::id(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            last_check: None,
            last_success: None,
            last_error: None,
            consecutive_failures: 0,
            next_check: None,
            interval_minutes: 15,
            auth_required: false,
            skipped: None,
            failed_sections: Vec::new(),
        }
    }
}

pub fn read_heartbeat(data_dir: &Path) -> Option<Heartbeat> {
    let raw = std::fs::read_to_string(data_dir.join(HEARTBEAT_FILE)).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    if !value.is_object() {
        return None;
    }
    serde_json::from_value::<Heartbeat>(value).ok()
}

pub fn write_heartbeat(data_dir: &Path, heartbeat: &Heartbeat) -> Result<(), String> {
    write_json_private(&data_dir.join(HEARTBEAT_FILE), heartbeat)
        .map_err(|e| format!("heartbeat opslaan mislukt: {e}"))
}

pub fn heartbeat_is_fresh(heartbeat: Option<&Heartbeat>, now_ms: i64) -> bool {
    let Some(last_check) = heartbeat.and_then(|h| h.last_check) else {
        return false;
    };
    let age = now_ms - last_check;
    age >= -60_000 && age < SERVICE_FRESH_MS
}

/// Non-secret token-store change stamp: tokens.json mtime nanos + length.
/// Used to stop network polling after a rejected refresh until the app logs in
/// again (tokens.json rewritten), without storing token values.
pub fn token_store_stamp(data_dir: &Path) -> String {
    let path = data_dir.join("tokens.json");
    match std::fs::metadata(&path) {
        Ok(meta) => {
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            format!("{modified}:{}", meta.len())
        }
        Err(_) => "missing".to_string(),
    }
}

/// App-facing path check (state file exists).
pub fn state_exists(data_dir: &Path) -> bool {
    data_dir.join(STATE_FILE).exists()
}

pub fn prefs_exists(data_dir: &Path) -> bool {
    data_dir.join(PREFS_FILE).exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "friday-notifier-state-{}-{}",
            std::process::id(),
            name
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_state_roundtrip_and_private_permissions() {
        let dir = temp_dir("state");
        let state = NotifyBaseline {
            last_sync: Some(42),
            ..Default::default()
        };
        save_state(&dir, &state).unwrap();
        assert_eq!(load_state(&dir), Some(state));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join(STATE_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        // No leftover temp files.
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_state_is_none_and_never_panics() {
        let dir = temp_dir("corrupt-state");
        std::fs::write(dir.join(STATE_FILE), "not json {{{").unwrap();
        assert!(load_state(&dir).is_none());
        std::fs::write(dir.join(STATE_FILE), "[]").unwrap();
        assert!(load_state(&dir).is_none());
        std::fs::write(dir.join(STATE_FILE), r#"{"grades":"kapot"}"#).unwrap();
        assert!(load_state(&dir).is_none());
        // A later save repairs it.
        save_state(&dir, &crate::diff::empty_baseline(7)).unwrap();
        assert!(load_state(&dir).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn single_instance_lock_and_state_lock() {
        let dir = temp_dir("locks");
        let first = acquire_instance_lock(&dir).expect("first instance lock");
        assert!(matches!(
            acquire_instance_lock(&dir),
            Err(InstanceLockError::AlreadyRunning)
        ));
        drop(first);
        let second = acquire_instance_lock(&dir).expect("lock released on drop");
        drop(second);

        let state_lock = acquire_state_lock(&dir, Duration::from_millis(100)).unwrap();
        assert!(acquire_state_lock(&dir, Duration::from_millis(80)).is_err());
        drop(state_lock);
        assert!(acquire_state_lock(&dir, Duration::from_millis(200)).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn heartbeat_roundtrip_freshness_and_private_permissions() {
        let dir = temp_dir("heartbeat");
        let hb = Heartbeat {
            last_check: Some(1_000_000),
            last_success: Some(999_000),
            last_error: Some("Inloggen vereist".into()),
            consecutive_failures: 2,
            next_check: Some(1_015_000),
            interval_minutes: 15,
            auth_required: true,
            ..Default::default()
        };
        write_heartbeat(&dir, &hb).unwrap();
        assert_eq!(read_heartbeat(&dir), Some(hb.clone()));
        assert!(heartbeat_is_fresh(Some(&hb), 1_000_000 + 60_000));
        assert!(!heartbeat_is_fresh(Some(&hb), 1_000_000 + SERVICE_FRESH_MS));
        assert!(!heartbeat_is_fresh(None, 1_000_000));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join(HEARTBEAT_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert!(read_heartbeat(&temp_dir("none")).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_heartbeat_does_not_panic() {
        let dir = temp_dir("corrupt-hb");
        std::fs::write(dir.join(HEARTBEAT_FILE), "{kapot").unwrap();
        assert!(read_heartbeat(&dir).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn token_store_stamp_is_non_secret_and_changes() {
        let dir = temp_dir("stamp");
        assert_eq!(token_store_stamp(&dir), "missing");
        std::fs::write(dir.join("tokens.json"), "{}").unwrap();
        let a = token_store_stamp(&dir);
        assert_ne!(a, "missing");
        assert!(!a.contains("token"));
        std::fs::write(dir.join("tokens.json"), r#"{"expires_at":"x"}"#).unwrap();
        assert_ne!(token_store_stamp(&dir), a);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
