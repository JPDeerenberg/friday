use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

/// Redact personal data from a log before it leaves the device:
///
/// - school hostnames (`https://mijnschool.magister.net`)
/// - person/account ids in Magister paths (`/personen/12345/…`)
/// - bearer tokens and signed query parameters
///
/// Pure so it can be unit-tested without a Tauri runtime. Log lines remain
/// useful for diagnosis: only the identifying parts are replaced.
pub fn redact_log_text(input: &str) -> String {
    static RULES: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    let rules = RULES.get_or_init(|| {
        vec![
            // https://school.magister.net -> https://[school].magister.net
            (
                Regex::new(r"(?i)\b(https?)://[a-z0-9._-]+\.magister\.net").unwrap(),
                "$1://[school].magister.net",
            ),
            // Bare host without a scheme (e.g. copied out of a header).
            (
                Regex::new(r"(?i)\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.magister\.net").unwrap(),
                "[school].magister.net",
            ),
            // /personen/12345/... -> /personen/[id]/...
            (
                Regex::new(r"(?i)\b(personen|leerlingen|accounts|profielen)/\d+").unwrap(),
                "$1/[id]",
            ),
            // Authorization: Bearer <token>
            (
                Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+").unwrap(),
                "Bearer [redacted]",
            ),
            // ?signature=...&token=... (also catches encoded/JSON-free variants)
            (
                Regex::new(
                    r#"(?i)([?&](?:signature|sig|token|access_token|refresh_token|id_token|code|key|apikey|api_key|password)=)[^&\s"'<>]+"#,
                )
                .unwrap(),
                "$1[redacted]",
            ),
            // "access_token":"..." inside JSON log lines.
            (
                Regex::new(
                    r#"(?i)("(?:access_token|refresh_token|id_token|token|signature|password)"\s*:\s*")[^"]*(")"#,
                )
                .unwrap(),
                "$1[redacted]$2",
            ),
        ]
    });

    let mut out = input.to_string();
    for (re, replacement) in rules {
        out = re.replace_all(&out, *replacement).into_owned();
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogExportResult {
    pub success: bool,
    pub file_name: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogClearResult {
    pub success: bool,
    pub cleared: usize,
    pub error: Option<String>,
}

/// Delete every file in the app's log directory (`friday.log` rotations,
/// `friday-sync.log`, …) so the next captured window starts clean — e.g.
/// after an app update, when old lines would otherwise muddy a fresh
/// diagnosis. Best-effort per file; reports how many were removed. A marker
/// line is logged afterwards so the fresh file shows when it was cleared.
#[tauri::command]
pub async fn clear_debug_logs(app: AppHandle) -> Result<LogClearResult, String> {
    let log_dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("Kan logmap niet vinden: {}", e))?;

    if !log_dir.exists() {
        return Ok(LogClearResult {
            success: true,
            cleared: 0,
            error: None,
        });
    }

    let mut cleared = 0usize;
    let entries =
        std::fs::read_dir(&log_dir).map_err(|e| format!("Kan logmap niet lezen: {}", e))?;
    for entry in entries.filter_map(|e| e.ok()).map(|e| e.path()) {
        if entry.is_file() && std::fs::remove_file(&entry).is_ok() {
            cleared += 1;
        }
    }

    log::info!(
        "Logbestanden gewist door gebruiker ({} bestanden), nieuwe sessie",
        cleared
    );

    Ok(LogClearResult {
        success: true,
        cleared,
        error: None,
    })
}

/// Zip up everything in the app's log directory (populated by the
/// `tauri_plugin_log` `LogDir` target configured in `lib.rs`) and hand it to
/// the user — via the OS share sheet on Android, or a folder picker on
/// desktop. This exists specifically so intermittent bugs (like the
/// token-refresh issue) that can't be caught live with `adb logcat` still
/// leave a log trail the user can grab after the fact, straight from
/// Settings, without needing a computer or USB debugging.
#[tauri::command]
pub async fn export_debug_log(
    app: AppHandle,
    download_dir: Option<String>,
) -> Result<LogExportResult, String> {
    // Only Android saves into the folder chosen in Settings.
    #[cfg(not(target_os = "android"))]
    let _ = &download_dir;
    let log_dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("Kan logmap niet vinden: {}", e))?;

    if !log_dir.exists() {
        return Ok(LogExportResult {
            success: false,
            file_name: String::new(),
            error: Some("Nog geen logbestanden aanwezig.".to_string()),
        });
    }

    let mut log_files: Vec<PathBuf> = std::fs::read_dir(&log_dir)
        .map_err(|e| format!("Kan logmap niet lezen: {}", e))?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|p| p.is_file())
        .collect();
    log_files.sort();

    if log_files.is_empty() {
        return Ok(LogExportResult {
            success: false,
            file_name: String::new(),
            error: Some("Nog geen logbestanden aanwezig.".to_string()),
        });
    }

    let today = chrono::Local::now().format("%Y-%m-%d_%H%M%S");
    let zip_name = format!("friday-log-{}.zip", today);

    // Destination directory: on mobile this has to be somewhere the
    // Android FileProvider config (file_paths.xml) actually exposes — the
    // app-wide cache dir, same as export_all_data() already relies on. On
    // desktop the user picks where it goes.
    let dest_dir: PathBuf = {
        #[cfg(desktop)]
        {
            use tauri_plugin_dialog::DialogExt;
            match app.dialog().file().blocking_pick_folder() {
                Some(dir) => match dir.as_path() {
                    Some(p) => p.to_path_buf(),
                    None => return Err("Kan mappad niet bepalen.".to_string()),
                },
                None => {
                    return Ok(LogExportResult {
                        success: false,
                        file_name: String::new(),
                        error: None, // user cancelled the picker, not an error
                    });
                }
            }
        }
        #[cfg(mobile)]
        {
            let path = std::env::temp_dir().join("friday-logs");
            std::fs::create_dir_all(&path)
                .map_err(|e| format!("Kan exportmap niet maken: {}", e))?;
            path
        }
    };

    let zip_path = dest_dir.join(&zip_name);
    let file = std::fs::File::create(&zip_path)
        .map_err(|e| format!("Kan zip-bestand niet aanmaken: {}", e))?;
    let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(file));
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    // Small header with app version / platform, useful context alongside
    // the raw log lines when diagnosing a report.
    {
        use std::io::Write;
        let info = format!(
            "friday version: {}\nplatform: {}\nexported_at: {}\n",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            chrono::Local::now().to_rfc3339(),
        );
        zip.start_file("info.txt", options)
            .map_err(|e| format!("zip: info.txt: {}", e))?;
        zip.write_all(info.as_bytes())
            .map_err(|e| format!("zip: info.txt: {}", e))?;
    }

    for path in &log_files {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let contents =
            std::fs::read(path).map_err(|e| format!("Kan {} niet lezen: {}", name, e))?;
        let text = String::from_utf8_lossy(&contents);
        let redacted = redact_log_text(&text);
        zip.start_file(name, options)
            .map_err(|e| format!("zip: {}: {}", name, e))?;
        use std::io::Write;
        zip.write_all(redacted.as_bytes())
            .map_err(|e| format!("zip: {}: {}", name, e))?;
    }

    zip.finish()
        .map_err(|e| format!("Kan zip niet finaliseren: {}", e))?;

    #[cfg(target_os = "android")]
    {
        let tree = crate::commands::files::android_tree_uri(download_dir.as_deref());
        crate::jni::share_downloaded_file(&zip_path, tree)
            .map_err(|e| format!("Kan logbestand niet opslaan of delen: {}", e))?;
    }

    // iOS: same story as the export — the zip in the temp dir is invisible
    // to the user unless the native share sheet hands it over.
    #[cfg(target_os = "ios")]
    {
        let window = app
            .get_webview_window("main")
            .ok_or_else(|| "Kan logbestand niet delen: geen hoofdvenster gevonden.".to_string())?;
        crate::share_file::share_file(&window, &zip_path)
            .map_err(|e| format!("Kan logbestand niet delen: {}", e))?;
    }

    Ok(LogExportResult {
        success: true,
        file_name: zip_name,
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use super::redact_log_text;

    #[test]
    fn redacts_school_hosts_person_ids_and_tokens() {
        let input = concat!(
            "2026-12-05T10:00:00 INFO GET https://mijnschool.magister.net/api/personen/123456/cijfers\n",
            "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def\n",
            "GET https://school2.magister.net/api/leerlingen/987/opdrachten?signature=abc123&x=1\n",
            "https://foo.magister.net/api/accounts/42/profielen/99?access_token=secret\n",
            "{\"access_token\":\"json-secret\",\"msg\":\"ok\"}\n",
            "connecting to school3.magister.net:443\n",
            "2026-12-05T10:00:01 INFO token refresh ok\n",
        );

        let out = redact_log_text(input);

        for leaked in [
            "mijnschool",
            "school2",
            "school3",
            "foo.magister.net",
            "/personen/123456",
            "/leerlingen/987",
            "/accounts/42",
            "/profielen/99",
            "eyJhbGciOiJIUzI1NiJ9",
            "abc123",
            "json-secret",
            "access_token=secret",
        ] {
            assert!(!out.contains(leaked), "not redacted: {leaked}\n{out}");
        }

        assert!(out.contains("https://[school].magister.net"));
        assert!(out.contains("personen/[id]"));
        assert!(out.contains("leerlingen/[id]"));
        assert!(out.contains("accounts/[id]"));
        assert!(out.contains("profielen/[id]"));
        assert!(out.contains("Bearer [redacted]"));
        assert!(out.contains("signature=[redacted]"));
        assert!(out.contains("access_token=[redacted]"));
        assert!(out.contains("\"access_token\":\"[redacted]\""));
        // Normal diagnostic text must survive.
        assert!(out.contains("token refresh ok"));
    }

    #[test]
    fn leaves_plain_log_lines_untouched() {
        let line = "2026-12-05T10:00:00 INFO opdrachten bijgewerkt (12)\n";
        assert_eq!(redact_log_text(line), line);
        assert_eq!(redact_log_text(""), "");
    }
}
