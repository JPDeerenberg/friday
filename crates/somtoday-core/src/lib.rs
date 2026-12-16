//! Somtoday protocol core for Friday.
//!
//! Pure HTTP/protocol logic shared by the desktop app and the stateless web API:
//! OAuth2 authorization-code + PKCE ([`auth`]), the web password form-post login
//! loop ([`password`]) and a read-only, GET-only REST client ([`client`]).
//!
//! This crate deliberately has no persistence, no keyring and no Tauri
//! dependency. The optional `mock` feature (off by default, never in release
//! builds) adds an in-process local Somtoday mock with synthetic fixtures.

pub mod amsterdam_time;
pub mod auth;
pub mod client;
pub mod constants;
pub mod map;
pub mod ops;
pub mod password;
pub mod probe;
pub mod trace;

#[cfg(feature = "mock")]
pub mod mock;

pub use constants::user_agent;
pub use constants::Endpoints;
pub use trace::LoginTrace;
