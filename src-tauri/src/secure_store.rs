//! OS-level secure storage for secrets (Magister tokens, AI API key).
//!
//! Implementation moved to `friday_auth::secure_store` so the standalone
//! desktop notifier can share the same keyring layout without Tauri. This
//! module re-exports it to keep every existing `crate::secure_store::*` path
//! working unchanged.

pub use friday_auth::secure_store::*;
