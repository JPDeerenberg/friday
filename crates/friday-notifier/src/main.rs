use friday_notifier::delivery::deliver_event;
use friday_notifier::diff::{diff_from_input, NotifyEvent};
use friday_notifier::engine::run_live_tick;
use friday_notifier::prefs::Prefs;
use friday_notifier::state::{
    acquire_instance_lock, heartbeat_is_fresh, read_heartbeat, InstanceLockError,
};
use friday_notifier::{autostart, init_logging, state, time};
use serde_json::json;
use std::io::Read;
use std::path::PathBuf;

const USAGE: &str = "\
friday-notifier — Friday desktop notification service

Usage:
  friday-notifier                     run the background polling service
  friday-notifier --once              poll once, print JSON result, exit
  friday-notifier --dry-run [--input <fixture.json>]
                                      print notifications as JSON, no delivery
  friday-notifier --install           register per-user autostart (no admin)
  friday-notifier --uninstall         remove autostart and stop the service
  friday-notifier --status            print status/heartbeat as JSON
  friday-notifier --version           print version
  friday-notifier --help              show this help

Options:
  --data-dir <dir>   override app data dir (default: Tauri app_data_dir for
                     com.joris.friday; env FRIDAY_DATA_DIR also works)
  --app-version <v>  app version for AppImage copy refresh (from the app)
";

#[derive(Default)]
struct Args {
    once: bool,
    dry_run: bool,
    install: bool,
    uninstall: bool,
    status: bool,
    version: bool,
    help: bool,
    input: Option<String>,
    data_dir: Option<PathBuf>,
    app_version: Option<String>,
}

fn parse_args() -> Result<Args, String> {
    let mut args = Args::default();
    let mut iter = std::env::args().skip(1);
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--once" => args.once = true,
            "--dry-run" => args.dry_run = true,
            "--install" => args.install = true,
            "--uninstall" => args.uninstall = true,
            "--status" => args.status = true,
            "--version" | "-V" => args.version = true,
            "--help" | "-h" => args.help = true,
            "--input" => {
                args.input = Some(
                    iter.next()
                        .ok_or_else(|| "--input vereist een bestandspad".to_string())?,
                );
            }
            "--data-dir" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--data-dir vereist een pad".to_string())?;
                args.data_dir = Some(PathBuf::from(value));
            }
            "--app-version" => {
                args.app_version = Some(
                    iter.next()
                        .ok_or_else(|| "--app-version vereist een waarde".to_string())?,
                );
            }
            other => return Err(format!("onbekende optie: {other}")),
        }
    }
    Ok(args)
}

fn resolve_data_dir(flag: Option<&PathBuf>) -> Result<PathBuf, String> {
    match flag {
        Some(path) => Ok(path.clone()),
        None => state::default_data_dir(),
    }
}

fn read_input(path: &str) -> Result<serde_json::Value, String> {
    let raw = if path == "-" {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| format!("stdin lezen mislukt: {e}"))?;
        buf
    } else {
        std::fs::read_to_string(path).map_err(|e| format!("invoer lezen mislukt: {e}"))?
    };
    serde_json::from_str(&raw).map_err(|e| format!("invoer is geen geldige JSON: {e}"))
}

fn status_json(data_dir: &std::path::Path) -> serde_json::Value {
    let now = time::now_ms();
    let hb = read_heartbeat(data_dir);
    let installed = autostart::is_installed();
    let active = heartbeat_is_fresh(hb.as_ref(), now);
    json!({
        "installed": installed,
        "active": active,
        "lastCheck": hb.as_ref().and_then(|h| h.last_check),
        "lastSuccess": hb.as_ref().and_then(|h| h.last_success),
        "lastError": hb.as_ref().and_then(|h| h.last_error.clone()),
        "nextCheck": hb.as_ref().and_then(|h| h.next_check),
        "consecutiveFailures": hb.as_ref().map(|h| h.consecutive_failures).unwrap_or(0),
        "authRequired": hb.as_ref().map(|h| h.auth_required).unwrap_or(false),
        "skipped": hb.as_ref().and_then(|h| h.skipped.clone()),
        "failedSections": hb.as_ref().map(|h| h.failed_sections.clone()).unwrap_or_default(),
        "intervalMinutes": Prefs::load(data_dir).effective_interval_minutes(),
        "version": env!("CARGO_PKG_VERSION"),
        "pid": hb.as_ref().map(|h| h.pid),
        "dataDir": data_dir.to_string_lossy(),
        "installPath": autostart::install_path_display(),
    })
}

#[tokio::main]
async fn main() {
    init_logging();
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}\n{USAGE}");
            std::process::exit(2);
        }
    };
    if args.help {
        print!("{USAGE}");
        return;
    }
    if args.version {
        println!("friday-notifier {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let data_dir = match resolve_data_dir(args.data_dir.as_ref()) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };

    if args.install {
        let exe = match std::env::current_exe() {
            Ok(e) => e,
            Err(e) => {
                eprintln!("eigen pad bepalen mislukt: {e}");
                std::process::exit(1);
            }
        };
        let appimage = std::env::var("APPIMAGE").ok();
        let (exe, restart) = match autostart::resolve_install_exe(
            &exe,
            &data_dir,
            appimage.as_deref(),
            args.app_version.as_deref(),
        ) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("installeren mislukt: {e}");
                std::process::exit(1);
            }
        };
        let install_path = match autostart::install(&exe, &data_dir) {
            Ok(path) => path,
            Err(e) => {
                eprintln!("installeren mislukt: {e}");
                std::process::exit(1);
            }
        };
        let restarted = restart && autostart::restart_running_instance(&exe, &data_dir);
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "installed": true,
                "path": install_path,
                "executable": exe.to_string_lossy(),
                "updated": restart,
                "restarted": restarted,
            }))
            .unwrap_or_default()
        );
        return;
    }
    if args.uninstall {
        match autostart::uninstall(&data_dir) {
            Ok(()) => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({"installed": false})).unwrap_or_default()
                );
            }
            Err(e) => {
                eprintln!("verwijderen mislukt: {e}");
                std::process::exit(1);
            }
        }
        return;
    }
    if args.status {
        println!(
            "{}",
            serde_json::to_string_pretty(&status_json(&data_dir)).unwrap_or_default()
        );
        return;
    }
    if args.dry_run {
        if let Some(input) = args.input.as_deref() {
            match read_input(input).and_then(|value| diff_from_input(&value)) {
                Ok(result) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&result).unwrap_or_default()
                    );
                }
                Err(e) => {
                    eprintln!("dry-run mislukt: {e}");
                    std::process::exit(1);
                }
            }
            return;
        }
        let now = time::now_ms();
        let mut no_delivery = |_: &NotifyEvent| false;
        let outcome = run_live_tick(&data_dir, now, true, &mut no_delivery).await;
        println!(
            "{}",
            serde_json::to_string_pretty(&outcome).unwrap_or_default()
        );
        return;
    }
    if args.once {
        match acquire_instance_lock(&data_dir) {
            Ok(_lock) => {
                let now = time::now_ms();
                let mut deliver = |event: &NotifyEvent| deliver_event(event);
                let outcome = run_live_tick(&data_dir, now, false, &mut deliver).await;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&outcome).unwrap_or_default()
                );
            }
            Err(InstanceLockError::AlreadyRunning) => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "status": "skipped",
                        "reason": "already-running"
                    }))
                    .unwrap_or_default()
                );
            }
            Err(InstanceLockError::Io(e)) => {
                eprintln!("instantielock mislukt: {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    // Default: long-running service loop.
    let mut deliver = |event: &NotifyEvent| deliver_event(event);
    match friday_notifier::engine::run_service(&data_dir, &mut deliver).await {
        Ok(()) => {}
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
