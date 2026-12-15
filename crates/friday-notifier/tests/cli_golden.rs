use serde_json::Value;
use std::path::PathBuf;
use std::process::Command;

fn bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_friday-notifier"))
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../shared/notify-spec")
}

#[test]
fn cli_dry_run_golden_fixtures() {
    let mut files: Vec<_> = std::fs::read_dir(fixture_dir())
        .expect("shared/notify-spec")
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("json"))
        .collect();
    files.sort();
    assert!(!files.is_empty());
    for path in files {
        let raw = std::fs::read_to_string(&path).unwrap();
        let fixture: Value = serde_json::from_str(&raw).unwrap();
        let output = Command::new(bin())
            .args(["--dry-run", "--input"])
            .arg(&path)
            .env("FRIDAY_NOTIFIER_LOG", "off")
            .output()
            .expect("run notifier");
        assert!(
            output.status.success(),
            "dry-run failed for {:?}: {}",
            path,
            String::from_utf8_lossy(&output.stderr)
        );
        let actual: Value = serde_json::from_slice(&output.stdout).expect("json output");
        let expected = fixture.get("expected").expect("expected");
        assert_eq!(
            &actual,
            expected,
            "cli dry-run mismatch: {}",
            path.file_name().unwrap().to_string_lossy()
        );
    }
}

#[test]
fn cli_version_and_bad_input() {
    let out = Command::new(bin())
        .arg("--version")
        .env("FRIDAY_NOTIFIER_LOG", "off")
        .output()
        .unwrap();
    assert!(out.status.success());
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("friday-notifier"));
    assert!(text.contains(env!("CARGO_PKG_VERSION")));

    let out = Command::new(bin())
        .args(["--dry-run", "--input", "/nonexistent/fixture.json"])
        .env("FRIDAY_NOTIFIER_LOG", "off")
        .output()
        .unwrap();
    assert!(!out.status.success());
}

#[cfg(target_os = "linux")]
#[test]
fn cli_install_status_uninstall_without_admin() {
    let base = std::env::temp_dir().join(format!(
        "friday-notifier-cli-{}-{}",
        std::process::id(),
        rand::random::<u64>()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let xdg = base.join("xdg");
    let data = base.join("data");
    std::fs::create_dir_all(&xdg).unwrap();
    std::fs::create_dir_all(&data).unwrap();

    let run = |args: &[&str]| -> Value {
        let out = Command::new(bin())
            .args(args)
            .arg("--data-dir")
            .arg(&data)
            .env("XDG_CONFIG_HOME", &xdg)
            .env("HOME", &base)
            .env("FRIDAY_NOTIFIER_LOG", "off")
            .output()
            .expect("run notifier");
        assert!(
            out.status.success(),
            "args {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).expect("json output")
    };

    let installed = run(&["--install"]);
    assert_eq!(installed["installed"], true);
    let entry = xdg.join("autostart").join("friday-notifier.desktop");
    assert!(entry.exists(), "XDG autostart desktop file missing");
    let content = std::fs::read_to_string(&entry).unwrap();
    assert!(content.contains("--data-dir"));
    assert!(content.contains("friday-notifier"));

    // Status: installed but no heartbeat -> not active.
    let status = run(&["--status"]);
    assert_eq!(status["installed"], true);
    assert_eq!(status["active"], false);

    // Fresh heartbeat makes status active; last error is reported.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    std::fs::write(
        data.join("notifier_heartbeat.json"),
        serde_json::json!({
            "pid": 0,
            "version": "0.1.0",
            "lastCheck": now,
            "lastSuccess": now - 1000,
            "lastError": "Inloggen vereist",
            "consecutiveFailures": 0,
            "nextCheck": now + 900000,
            "intervalMinutes": 15,
            "authRequired": true,
            "skipped": "auth-required",
            "failedSections": []
        })
        .to_string(),
    )
    .unwrap();
    let status = run(&["--status"]);
    assert_eq!(status["installed"], true);
    assert_eq!(status["active"], true);
    assert_eq!(status["lastError"], "Inloggen vereist");
    assert_eq!(status["authRequired"], true);
    assert_eq!(status["lastCheck"], now);

    let removed = run(&["--uninstall"]);
    assert_eq!(removed["installed"], false);
    assert!(!entry.exists());
    let status = run(&["--status"]);
    assert_eq!(status["installed"], false);

    let _ = std::fs::remove_dir_all(&base);
}
