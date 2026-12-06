//! Bundled-root TLS configuration for every `reqwest::Client` built on top of
//! this crate.
//!
//! ## Why this file exists
//!
//! `reqwest`'s `rustls` feature (as of reqwest 0.13) verifies server certificates
//! via `rustls-platform-verifier`, which delegates to each OS's native trust
//! store. On Android that requires an explicit, one-time JNI init call —
//! `rustls_platform_verifier::android::init_with_env(&mut env, context)` —
//! made with a real JVM `Env`/`Context`, before ANY TLS handshake. The desktop
//! app never makes that call (it would also need a small Kotlin/Gradle component
//! bundled into `src-tauri/gen/android`, per the crate's README). So on
//! Android, the very first HTTPS request panics:
//!
//!   thread 'tokio-rt-worker' panicked at rustls-platform-verifier-0.7.0/src/android.rs:90:10:
//!   Expect rustls-platform-verifier to be initialized
//!
//! That panic happens on a background tokio task. With the desktop project's
//! release profile (`panic = "unwind"`, the default), only that one task dies;
//! the rest of the app keeps running. Whatever triggered the request never
//! resolves on the frontend — e.g. the "stuck on the spinner after returning
//! from the browser" bug: not a crash, just a promise that never settles.
//!
//! reqwest 0.12's `rustls-tls` feature never had this problem because it verified
//! against a bundled, static snapshot of Mozilla's root store (`webpki-roots`)
//! instead of the OS trust store — no platform/JNI integration needed. reqwest
//! 0.13 removed that as a selectable feature entirely (there is no more
//! "rustls-tls-webpki-roots"-equivalent flag; `rustls` and
//! `rustls-no-provider` both unconditionally pull in
//! `rustls-platform-verifier`). So we reconstruct the same bundled-root
//! behavior by hand here, and hand it to `reqwest` via its
//! `tls_backend_preconfigured()` escape hatch instead of letting `reqwest`
//! build its own (platform-verifier-based) config.
//!
//! **Every `reqwest::Client` built on top of this crate should be built via
//! [`client_builder`] / [`new_client`] below, never `reqwest::Client::new()`
//! or `reqwest::Client::builder()` directly** — otherwise it'll go back to
//! the default (platform-verifier) backend and reintroduce this bug on
//! Android.
//!
//! ## Trade-off, and a note for later
//!
//! Bundled roots are static (they update only when rebuilt with a newer
//! `webpki-roots`), and skip OS-level revocation checks (OCSP/CRLs) and any
//! custom/enterprise CAs the device trusts. Switching to the OS-native trust
//! store (better security posture, per `rustls-platform-verifier`'s own README)
//! is a reasonable follow-up, but needs the Kotlin/Gradle component wired into
//! `src-tauri/gen/android` plus the JNI init call threaded through
//! `MainActivity.kt` — a bigger, Android-build-toolchain-dependent change.

/// Build the bundled-root client config once per process. Rebuilding the
/// ~140 webpki roots for every AI tool round / HTTP client was pure overhead.
fn build_tls_config() -> rustls::ClientConfig {
    let root_store = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    // Install the `ring` provider explicitly: the manifests use
    // `rustls-no-provider` so aws-lc-rs is not compiled into the app.
    rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("rustls: default protocol versions")
    .with_root_certificates(root_store)
    .with_no_client_auth()
}

/// A clone of the process-wide TLS config (cheap: rustls uses `Arc` internally).
fn tls_config() -> rustls::ClientConfig {
    static CONFIG: std::sync::OnceLock<rustls::ClientConfig> = std::sync::OnceLock::new();
    CONFIG.get_or_init(build_tls_config).clone()
}

/// A `reqwest::ClientBuilder` pre-configured with the bundled root store.
/// Chain any further options (timeouts, redirect policy, ...) onto this,
/// exactly as you would starting from `reqwest::Client::builder()`.
pub fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder().tls_backend_preconfigured(tls_config())
}

/// Drop-in replacement for `reqwest::Client::new()`.
pub fn new_client() -> reqwest::Client {
    client_builder()
        .build()
        .expect("failed to build reqwest client with bundled TLS roots")
}
