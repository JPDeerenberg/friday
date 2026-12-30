//! Per-user autostart without admin rights (N-7):
//! - Linux: XDG autostart `~/.config/autostart/friday-notifier.desktop`
//! - Windows: HKCU `Software\Microsoft\Windows\CurrentVersion\Run`
//! - macOS: `~/Library/LaunchAgents/com.joris.friday.notifier.plist`

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::state::read_heartbeat;

const DESKTOP_FILE: &str = "friday-notifier.desktop";
const APPIMAGE_EXE_NAME: &str = "friday-notifier";
const APPIMAGE_VERSION_FILE: &str = "friday-notifier.version";
#[cfg(any(target_os = "macos", test))]
const PLIST_LABEL: &str = "com.joris.friday.notifier";
#[cfg(target_os = "windows")]
const WINDOWS_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const WINDOWS_VALUE: &str = "FridayNotifier";

fn linux_desktop_path() -> Result<PathBuf, String> {
    let base = match std::env::var("XDG_CONFIG_HOME") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
        _ => dirs::config_dir().ok_or_else(|| "Geen configuratiemap gevonden".to_string())?,
    };
    Ok(base.join("autostart").join(DESKTOP_FILE))
}

#[cfg(target_os = "macos")]
fn macos_plist_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "Geen thuismap gevonden".to_string())?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{PLIST_LABEL}.plist")))
}

fn escape_desktop_arg(arg: &str) -> String {
    let mut out = String::from("\"");
    for ch in arg.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '$' => out.push_str("\\$"),
            '`' => out.push_str("\\`"),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

#[cfg(any(target_os = "macos", test))]
fn escape_xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn linux_desktop_entry(exe: &Path, data_dir: &Path) -> String {
    let exec = format!(
        "{} --data-dir {}",
        escape_desktop_arg(&exe.to_string_lossy()),
        escape_desktop_arg(&data_dir.to_string_lossy())
    );
    format!(
        "[Desktop Entry]\nType=Application\nName=Friday meldingen\nComment=Friday achtergrondmeldingen\nExec={exec}\nTerminal=false\nNoDisplay=true\nX-GNOME-Autostart-enabled=true\n"
    )
}

#[cfg(any(target_os = "macos", test))]
fn macos_plist(exe: &Path, data_dir: &Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>--data-dir</string>
    <string>{data_dir}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
"#,
        label = PLIST_LABEL,
        exe = escape_xml(&exe.to_string_lossy()),
        data_dir = escape_xml(&data_dir.to_string_lossy()),
    )
}

/// Write the Linux desktop entry at an explicit path (test seam).
pub fn write_linux_desktop_entry(path: &Path, exe: &Path, data_dir: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("autostart-map: {e}"))?;
    }
    std::fs::write(path, linux_desktop_entry(exe, data_dir))
        .map_err(|e| format!("autostart schrijven mislukt: {e}"))
}

/// Copy the running sidecar into the app data dir when the sidecar lives
/// inside a temporary AppImage mount, and return `(registered exe, restart)`.
/// `restart` is true only when an existing copy was replaced. Refreshes on
/// file content change (works even without a version) or app version change.
pub fn resolve_install_exe(
    exe: &Path,
    data_dir: &Path,
    appimage: Option<&str>,
    version: Option<&str>,
) -> Result<(PathBuf, bool), String> {
    let is_appimage = appimage.map(|v| !v.trim().is_empty()).unwrap_or(false);
    if !is_appimage {
        return Ok((exe.to_path_buf(), false));
    }
    std::fs::create_dir_all(data_dir).map_err(|e| format!("datamap maken mislukt: {e}"))?;
    let dest = data_dir.join(APPIMAGE_EXE_NAME);
    let marker = data_dir.join(APPIMAGE_VERSION_FILE);
    let recorded = std::fs::read_to_string(&marker).unwrap_or_default();
    let effective_version = version
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or(env!("CARGO_PKG_VERSION"));
    let version_changed = version
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|v| recorded.trim() != v)
        .unwrap_or(false);
    let existed = dest.exists();
    let source_bytes = std::fs::read(exe).map_err(|e| format!("notifier lezen mislukt: {e}"))?;
    let content_changed = match std::fs::read(&dest) {
        Ok(bytes) => bytes != source_bytes,
        Err(_) => true,
    };
    if existed && !content_changed && !version_changed {
        if recorded.trim() != effective_version {
            let _ = std::fs::write(&marker, effective_version);
        }
        return Ok((dest, false));
    }
    let name = format!(
        ".{}.tmp.{}.{}",
        APPIMAGE_EXE_NAME,
        std::process::id(),
        rand::random::<u64>()
    );
    let tmp = data_dir.join(name);
    std::fs::write(&tmp, &source_bytes).map_err(|e| format!("notifier kopiëren mislukt: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("rechten instellen mislukt: {e}"))?;
    }
    if let Err(e) = std::fs::rename(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("notifier plaatsen mislukt: {e}"));
    }
    let _ = std::fs::write(&marker, effective_version);
    Ok((dest, existed))
}

pub fn install(exe: &Path, data_dir: &Path) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        let args = format!(
            "\"{}\" --data-dir \"{}\"",
            exe.to_string_lossy(),
            data_dir.to_string_lossy()
        );
        let status = Command::new("reg")
            .args([
                "add",
                WINDOWS_RUN_KEY,
                "/v",
                WINDOWS_VALUE,
                "/t",
                "REG_SZ",
                "/d",
                &args,
                "/f",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| format!("reg add mislukt: {e}"))?;
        if !status.success() {
            return Err("reg add mislukt".to_string());
        }
        Ok(format!("HKCU Run\\{WINDOWS_VALUE}"))
    }
    #[cfg(target_os = "macos")]
    {
        let path = macos_plist_path()?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("autostart-map: {e}"))?;
        }
        std::fs::write(&path, macos_plist(exe, data_dir))
            .map_err(|e| format!("LaunchAgent schrijven mislukt: {e}"))?;
        // LaunchAgent loads at next login (RunAtLoad); no admin rights needed.
        Ok(path.to_string_lossy().to_string())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let path = linux_desktop_path()?;
        write_linux_desktop_entry(&path, exe, data_dir)?;
        Ok(path.to_string_lossy().to_string())
    }
}

pub fn uninstall(data_dir: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let status = Command::new("reg")
            .args(["delete", WINDOWS_RUN_KEY, "/v", WINDOWS_VALUE, "/f"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| format!("reg delete mislukt: {e}"))?;
        let _ = status; // absent entry is fine
    }
    #[cfg(target_os = "macos")]
    {
        let path = macos_plist_path()?;
        let _ = std::fs::remove_file(&path);
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let path = linux_desktop_path()?;
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("autostart verwijderen mislukt: {e}")),
        }
    }
    // Best-effort cleanup of the stable AppImage copy and its version marker.
    let _ = std::fs::remove_file(data_dir.join(APPIMAGE_EXE_NAME));
    let _ = std::fs::remove_file(data_dir.join(APPIMAGE_VERSION_FILE));
    stop_running_instance(data_dir);
    Ok(())
}

/// Best-effort stop of the running daemon recorded in the heartbeat (only if
/// recent and not ourselves), so "Verwijder achtergrondservice" really stops.
fn stop_running_instance(data_dir: &Path) -> bool {
    let Some(hb) = read_heartbeat(data_dir) else {
        return false;
    };
    let Some(last_check) = hb.last_check else {
        return false;
    };
    let now = crate::time::now_ms();
    if now.saturating_sub(last_check) > 2 * 60 * 60 * 1000 {
        return false;
    }
    if hb.pid == 0 || hb.pid == std::process::id() {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &hb.pid.to_string(), "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &hb.pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    true
}

/// Stop the old service after replacing the AppImage copy and start the copy
/// detached. Waits briefly for the instance lock so the new service is not
/// rejected as "already running". Returns true when a new service was spawned.
pub fn restart_running_instance(exe: &Path, data_dir: &Path) -> bool {
    if !stop_running_instance(data_dir) {
        return false;
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while std::time::Instant::now() < deadline {
        match crate::state::acquire_instance_lock(data_dir) {
            Ok(_lock) => break,
            Err(crate::state::InstanceLockError::AlreadyRunning) => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => break,
        }
    }
    Command::new(exe)
        .arg("--data-dir")
        .arg(data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .is_ok()
}

pub fn is_installed() -> bool {
    #[cfg(target_os = "windows")]
    {
        Command::new("reg")
            .args(["query", WINDOWS_RUN_KEY, "/v", WINDOWS_VALUE])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(target_os = "macos")]
    {
        macos_plist_path().map(|p| p.exists()).unwrap_or(false)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        linux_desktop_path().map(|p| p.exists()).unwrap_or(false)
    }
}

pub fn install_path_display() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        Some(format!("HKCU Run\\{WINDOWS_VALUE}"))
    }
    #[cfg(target_os = "macos")]
    {
        macos_plist_path()
            .ok()
            .map(|p| p.to_string_lossy().to_string())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        linux_desktop_path()
            .ok()
            .map(|p| p.to_string_lossy().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_entry_quotes_paths_with_spaces() {
        let entry = linux_desktop_entry(
            Path::new("/home/joris/My Apps/friday-notifier"),
            Path::new("/home/joris/.local/share/com.joris.friday"),
        );
        assert!(entry.contains(
            "Exec=\"/home/joris/My Apps/friday-notifier\" --data-dir \"/home/joris/.local/share/com.joris.friday\""
        ));
        assert!(entry.contains("X-GNOME-Autostart-enabled=true"));
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    #[test]
    fn linux_entry_can_be_written_and_removed_at_test_seam() {
        let dir =
            std::env::temp_dir().join(format!("friday-notifier-autostart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("friday-notifier.desktop");
        write_linux_desktop_entry(
            &path,
            Path::new("/usr/bin/friday-notifier"),
            Path::new("/tmp/friday-data"),
        )
        .unwrap();
        assert!(path.exists());
        assert!(is_installed_at_path(&path));
        std::fs::remove_file(&path).unwrap();
        assert!(!is_installed_at_path(&path));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    #[test]
    fn appimage_copy_refreshes_only_on_version_change() {
        let dir =
            std::env::temp_dir().join(format!("friday-notifier-appimage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("mounted-friday-notifier");
        let data_dir = dir.join("data");
        std::fs::write(&source, b"v1").unwrap();

        let (copied, restart) = resolve_install_exe(
            &source,
            &data_dir,
            Some("/tmp/.mount_Friday/friday.AppImage"),
            Some("2.29.0"),
        )
        .unwrap();
        assert_eq!(copied, data_dir.join(APPIMAGE_EXE_NAME));
        assert!(!restart);
        assert_eq!(std::fs::read(&copied).unwrap(), b"v1");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&copied).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }

        // Same version and same binary: keep the copy, no restart.
        let (same, restart) = resolve_install_exe(
            &source,
            &data_dir,
            Some("/tmp/.mount_Friday/friday.AppImage"),
            Some("2.29.0"),
        )
        .unwrap();
        assert_eq!(same, copied);
        assert!(!restart);

        // New version: replace the copy atomically and restart.
        std::fs::write(&source, b"v2").unwrap();
        let (updated, restart) = resolve_install_exe(
            &source,
            &data_dir,
            Some("/tmp/.mount_Friday/friday.AppImage"),
            Some("2.30.0"),
        )
        .unwrap();
        assert_eq!(updated, copied);
        assert!(restart);
        assert_eq!(std::fs::read(&copied).unwrap(), b"v2");

        // Binary changed without a version arg (manual CLI install): still refreshes.
        std::fs::write(&source, b"v3").unwrap();
        let (updated, restart) = resolve_install_exe(
            &source,
            &data_dir,
            Some("/tmp/.mount_Friday/friday.AppImage"),
            None,
        )
        .unwrap();
        assert_eq!(updated, copied);
        assert!(restart);
        assert_eq!(std::fs::read(&copied).unwrap(), b"v3");

        // Not an AppImage: register the original exe untouched.
        let (plain, restart) =
            resolve_install_exe(&source, &data_dir, None, Some("2.30.0")).unwrap();
        assert_eq!(plain, source);
        assert!(!restart);

        // Test seam writes the desktop entry pointing at the copied binary.
        let desktop = dir.join("autostart").join(DESKTOP_FILE);
        write_linux_desktop_entry(&desktop, &copied, &data_dir).unwrap();
        let entry = std::fs::read_to_string(&desktop).unwrap();
        assert!(entry.contains(&copied.to_string_lossy().to_string()));

        // Uninstall at an isolated XDG_CONFIG_HOME removes the copy + marker.
        let old_xdg = std::env::var("XDG_CONFIG_HOME").ok();
        std::env::set_var("XDG_CONFIG_HOME", dir.join("xdg"));
        install(&copied, &data_dir).unwrap();
        assert!(copied.exists());
        assert!(data_dir.join(APPIMAGE_VERSION_FILE).exists());
        uninstall(&data_dir).unwrap();
        assert!(!copied.exists());
        assert!(!data_dir.join(APPIMAGE_VERSION_FILE).exists());
        match old_xdg {
            Some(v) => std::env::set_var("XDG_CONFIG_HOME", v),
            None => std::env::remove_var("XDG_CONFIG_HOME"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    fn is_installed_at_path(path: &Path) -> bool {
        path.exists()
    }

    #[test]
    fn macos_plist_escapes_xml() {
        let plist = macos_plist(Path::new("/tmp/a&b"), Path::new("/tmp/c<d>"));
        assert!(plist.contains("a&amp;b"));
        assert!(plist.contains("c&lt;d&gt;"));
        assert!(plist.contains("--data-dir"));
    }
}
