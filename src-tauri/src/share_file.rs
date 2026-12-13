//! Present the OS-native share sheet for a file that was written into the
//! app sandbox (iOS has no user-reachable Downloads folder; a file written to
//! the cache/temp dir is invisible unless it is handed to the user).
//!
//! Only iOS is implemented here. Android callers keep using the existing
//! JNI `share_downloaded_file` path and desktop callers keep writing to the
//! folder the user picked, so on every non-iOS platform this returns an
//! honest error instead of pretending the file was shared.

use std::path::Path;
use tauri::WebviewWindow;

/// Present the native share/save sheet for `path` so the user can move the
/// file out of the sandbox (Save to Files, AirDrop, mail, …).
///
/// `Ok` means the share sheet was presented; the user may still cancel
/// inside it — the same semantics as the Android share path. Any failure to
/// even present the sheet is an `Err` (Dutch, user-facing); this never
/// reports success for a file that stayed hidden in the sandbox.
pub fn share_file(window: &WebviewWindow, path: &Path) -> Result<(), String> {
    platform_share_file(window, path)
}

#[cfg(target_os = "ios")]
fn platform_share_file(window: &WebviewWindow, path: &Path) -> Result<(), String> {
    use std::sync::mpsc;

    if !path.is_file() {
        return Err(format!(
            "Kan bestand niet delen, het bestaat niet (meer): {}",
            path.display()
        ));
    }
    let path = path.to_path_buf();

    // UIKit work must happen on the main thread. Tauri commands run on the
    // async runtime, so normally we dispatch and wait for the result over a
    // channel (`run_on_main_thread` itself is fire-and-forget). If a future
    // caller already is on the main thread, present inline instead of
    // deadlocking against ourselves.
    if objc2::MainThreadMarker::new().is_some() {
        return present_share_sheet(&path);
    }
    let (tx, rx) = mpsc::channel();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(present_share_sheet(&path));
        })
        .map_err(|e| format!("Kan deelvenster niet openen: {}", e))?;
    rx.recv().map_err(|_| {
        "Kan deelvenster niet openen: er kwam geen reactie van de hoofdthread.".to_string()
    })?
}

#[cfg(target_os = "ios")]
fn present_share_sheet(path: &Path) -> Result<(), String> {
    use objc2::MainThreadMarker;
    use objc2::MainThreadOnly;
    use objc2_foundation::{NSArray, NSString, NSURL};
    use objc2_ui_kit::{UIActivityViewController, UIApplication};

    let Some(mtm) = MainThreadMarker::new() else {
        return Err("Kan deelvenster niet openen: niet op de hoofdthread.".to_string());
    };
    let Some(path_str) = path.to_str() else {
        return Err(format!(
            "Kan bestand niet delen, het pad is geen tekst: {}",
            path.display()
        ));
    };

    // Presenter: the root view controller of the key window, following the
    // presented-controller chain so we never present from a controller that
    // is already presenting something else.
    let app = UIApplication::sharedApplication(mtm);
    #[allow(deprecated)]
    let window = app.keyWindow().or_else(|| app.windows().firstObject());
    let Some(window) = window else {
        return Err("Kan deelvenster niet openen: er is geen venster.".to_string());
    };
    let Some(mut presenter) = window.rootViewController() else {
        return Err("Kan deelvenster niet openen: geen hoofdscherm gevonden.".to_string());
    };
    while let Some(presented) = presenter.presentedViewController() {
        presenter = presented;
    }

    let path_ns = NSString::from_str(path_str);
    let url = NSURL::fileURLWithPath(&path_ns);
    let items = NSArray::<NSURL>::arrayWithObject(&url);
    // SAFETY: `initWithActivityItems` takes `&NSArray` (elements typed as
    // AnyObject); our array holds an NSURL, which is a valid activity item.
    // `cast_unchecked` only relabels the phantom element type — the objects
    // themselves are unchanged.
    let activity_items = unsafe { items.cast_unchecked::<objc2::runtime::AnyObject>() };
    // SAFETY: allocated on the main thread (`mtm`) and the activity items are
    // the NSURL above; no custom application activities.
    let activity = unsafe {
        UIActivityViewController::initWithActivityItems_applicationActivities(
            UIActivityViewController::alloc(mtm),
            activity_items,
            None,
        )
    };

    // On iPad the share sheet is a popover, and presenting one without a
    // sourceView/sourceRect anchor crashes. Anchor it at a 1×1 rect in the
    // center of the presenter view (ignored on iPhone, where it is not a
    // popover).
    if let Some(popover) = activity.popoverPresentationController() {
        if let Some(view) = presenter.view() {
            popover.setSourceView(Some(&view));
            let mut rect = view.bounds();
            rect.origin.x += (rect.size.width - 1.0) / 2.0;
            rect.origin.y += (rect.size.height - 1.0) / 2.0;
            rect.size.width = 1.0;
            rect.size.height = 1.0;
            popover.setSourceRect(rect);
        }
    }

    presenter.presentViewController_animated_completion(&activity, true, None);
    Ok(())
}

#[cfg(not(target_os = "ios"))]
fn platform_share_file(window: &WebviewWindow, path: &Path) -> Result<(), String> {
    let _ = (window, path);
    Err("Bestanden delen wordt op dit platform niet ondersteund.".to_string())
}
