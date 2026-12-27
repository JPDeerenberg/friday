//! Tauri-free auth/session/HTTP client core for Friday.
//!
//! Extracted from `src-tauri/src/client.rs` and `src-tauri/src/secure_store.rs`
//! so the desktop app, Android background sync (`jni.rs`) and the standalone
//! desktop notifier share literally one implementation of:
//! - OS keyring secret storage ([`secure_store`])
//! - split token persistence/migration ([`session`])
//! - token lifecycle, 30 s cross-process refresh lock, refresh staleness guard
//!   and lock-free GET/429 helpers ([`client`])
//!
//! Deliberately has no `tauri` dependency. Hosts that own a foreground UI
//! install a data-dir resolver via `MagisterClient::set_foreground_data_dir_resolver`;
//! background processes (Android `:sync`, notifier) use `set_data_dir` only and
//! never clear persisted tokens on a rejected refresh.

pub mod client;
pub mod secure_store;
pub mod session;

// Re-export the shared token shape for convenience; same type as
// `magister_core::tokens::TokenSet`.
pub use magister_core::tokens::TokenSet;
