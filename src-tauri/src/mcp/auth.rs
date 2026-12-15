//! MCP bearer-token checks, scopes and the audit ring buffer.
//!
//! This is Friday's own local MCP token, unrelated to the Magister tokens in
//! `client.rs`/`magister-core` (AGENTS.md §5) — those invariants are not
//! touched here. Fail-closed throughout: no configured token means nothing
//! is authorized, reads require an explicit scope, and writes additionally
//! require the explicit `allow_write` flag.

use serde::Serialize;
use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

/// Data scopes an MCP token can be granted. Dutch names match the app UI;
/// `parse` also accepts the English tool-pack names as aliases.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Agenda,
    Huiswerk,
    Cijfers,
    Berichten,
    Plan,
    Todos,
    Notities,
    Xp,
    Info,
}

impl Scope {
    pub const ALL: &'static [Scope] = &[
        Scope::Agenda,
        Scope::Huiswerk,
        Scope::Cijfers,
        Scope::Berichten,
        Scope::Plan,
        Scope::Todos,
        Scope::Notities,
        Scope::Xp,
        Scope::Info,
    ];

    pub const fn as_str(&self) -> &'static str {
        match self {
            Scope::Agenda => "agenda",
            Scope::Huiswerk => "huiswerk",
            Scope::Cijfers => "cijfers",
            Scope::Berichten => "berichten",
            Scope::Plan => "plan",
            Scope::Todos => "todos",
            Scope::Notities => "notities",
            Scope::Xp => "xp",
            Scope::Info => "info",
        }
    }

    /// Parse a scope name (case-insensitive). English tool-pack names are
    /// accepted as aliases: calendar, homework, grades, messages, notes, info.
    pub fn parse(value: &str) -> Option<Scope> {
        match value.trim().to_ascii_lowercase().as_str() {
            "agenda" | "calendar" => Some(Scope::Agenda),
            "huiswerk" | "homework" => Some(Scope::Huiswerk),
            "cijfers" | "grades" => Some(Scope::Cijfers),
            "berichten" | "messages" => Some(Scope::Berichten),
            "plan" => Some(Scope::Plan),
            "todos" => Some(Scope::Todos),
            "notities" | "notes" => Some(Scope::Notities),
            "xp" => Some(Scope::Xp),
            "info" => Some(Scope::Info),
            _ => None,
        }
    }
}

impl std::fmt::Display for Scope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Constant-time equality for token bytes. Length difference is folded into
/// the accumulator; the loop always runs to the longer input's length and
/// never branches on a mismatch.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff: usize = a.len() ^ b.len();
    let max = a.len().max(b.len());
    for i in 0..max {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= usize::from(x ^ y);
    }
    diff == 0
}

/// Extract the token from an `Authorization: Bearer <token>` header value.
pub fn extract_bearer(header: &str) -> Option<&str> {
    let header = header.trim();
    let (scheme, rest) = header.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    if token.is_empty() || token.contains(char::is_whitespace) {
        return None;
    }
    Some(token)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DenyReason {
    MissingScope(Scope),
    WriteNotAllowed,
}

/// Token + granted scopes + write flag. `Default` is deny-all (empty token,
/// no scopes, writes off).
#[derive(Debug, Clone, Default)]
pub struct McpConfig {
    token: String,
    scopes: Vec<Scope>,
    allow_write: bool,
}

impl McpConfig {
    pub fn deny_all() -> Self {
        Self::default()
    }

    /// Read-only config: the default posture. Writes are denied even for
    /// tools whose scope is granted.
    pub fn read_only(token: impl Into<String>, scopes: &[Scope]) -> Self {
        Self {
            token: token.into(),
            scopes: scopes.to_vec(),
            allow_write: false,
        }
    }

    /// Config that also allows write tools in the granted scopes.
    pub fn with_write(token: impl Into<String>, scopes: &[Scope]) -> Self {
        Self {
            token: token.into(),
            scopes: scopes.to_vec(),
            allow_write: true,
        }
    }

    pub fn has_token_configured(&self) -> bool {
        !self.token.is_empty()
    }

    pub fn scopes(&self) -> &[Scope] {
        &self.scopes
    }

    pub fn allow_write(&self) -> bool {
        self.allow_write
    }

    pub fn has_scope(&self, scope: Scope) -> bool {
        self.scopes.contains(&scope)
    }

    /// Authorize a presented raw token (stdio bootstrap; see `super` docs).
    /// An unconfigured or empty expected token never authorizes.
    pub fn authorize_token(&self, presented: Option<&str>) -> bool {
        let Some(presented) = presented else {
            return false;
        };
        if presented.is_empty() || !self.has_token_configured() {
            return false;
        }
        constant_time_eq(presented.as_bytes(), self.token.as_bytes())
    }

    /// Authorize an `Authorization` header (the future HTTP transport).
    pub fn authorize_bearer_header(&self, header: Option<&str>) -> bool {
        let Some(token) = header.and_then(extract_bearer) else {
            return false;
        };
        self.authorize_token(Some(token))
    }

    /// Every required scope must be granted; writes need `allow_write`.
    pub fn allows(&self, required: &[Scope], write: bool) -> Result<(), DenyReason> {
        for scope in required {
            if !self.has_scope(*scope) {
                return Err(DenyReason::MissingScope(*scope));
            }
        }
        if write && !self.allow_write {
            return Err(DenyReason::WriteNotAllowed);
        }
        Ok(())
    }
}

/// One authorization decision. Deliberately has no content, argument, or
/// token fields — auditing must never become a second copy of user data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AuditEntry {
    pub tool: String,
    pub scope: Option<String>,
    pub allowed: bool,
    pub at_unix_secs: u64,
}

pub const AUDIT_CAPACITY: usize = 128;

/// Fixed-size ring buffer of [`AuditEntry`]; oldest entries are evicted.
#[derive(Debug, Clone)]
pub struct AuditLog {
    capacity: usize,
    entries: VecDeque<AuditEntry>,
}

impl Default for AuditLog {
    fn default() -> Self {
        Self::new()
    }
}

impl AuditLog {
    pub fn new() -> Self {
        Self::with_capacity(AUDIT_CAPACITY)
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            entries: VecDeque::new(),
        }
    }

    pub fn record(&mut self, tool: impl Into<String>, scope: Option<Scope>, allowed: bool) {
        self.record_at(tool, scope, allowed, now_unix_secs());
    }

    pub fn record_at(
        &mut self,
        tool: impl Into<String>,
        scope: Option<Scope>,
        allowed: bool,
        at_unix_secs: u64,
    ) {
        self.entries.push_back(AuditEntry {
            tool: tool.into(),
            scope: scope.map(|s| s.as_str().to_string()),
            allowed,
            at_unix_secs,
        });
        while self.entries.len() > self.capacity {
            self.entries.pop_front();
        }
    }

    pub fn snapshot(&self) -> Vec<AuditEntry> {
        self.entries.iter().cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_cases() {
        assert!(constant_time_eq(b"secret-token", b"secret-token"));
        assert!(constant_time_eq(b"", b""));
        assert!(!constant_time_eq(b"secret-token", b"secret-tokem"));
        assert!(!constant_time_eq(b"secret-token", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secret-token"));
        assert!(!constant_time_eq(b"", b"x"));
    }

    #[test]
    fn bearer_ok_and_fail() {
        let cfg = McpConfig::read_only("s3cret", &[Scope::Agenda]);
        assert!(cfg.authorize_bearer_header(Some("Bearer s3cret")));
        assert!(cfg.authorize_bearer_header(Some("bearer s3cret")));
        assert!(!cfg.authorize_bearer_header(Some("Bearer wrong")));
        assert!(!cfg.authorize_bearer_header(Some("Bearer s3cre")));
        assert!(!cfg.authorize_bearer_header(Some("s3cret")));
        assert!(!cfg.authorize_bearer_header(Some("Basic s3cret")));
        assert!(!cfg.authorize_bearer_header(Some("Bearer")));
        assert!(!cfg.authorize_bearer_header(Some("")));
        assert!(!cfg.authorize_bearer_header(None));
        assert!(cfg.authorize_token(Some("s3cret")));
        assert!(!cfg.authorize_token(Some("s3cret ")));
        assert!(!cfg.authorize_token(None));
    }

    #[test]
    fn empty_configured_token_never_authorizes() {
        let cfg = McpConfig::read_only("", Scope::ALL);
        assert!(!cfg.authorize_token(Some("")));
        assert!(!cfg.authorize_token(Some("anything")));
        assert!(!McpConfig::deny_all().authorize_token(Some("anything")));
    }

    #[test]
    fn scope_parse_and_aliases() {
        assert_eq!(Scope::parse("agenda"), Some(Scope::Agenda));
        assert_eq!(Scope::parse(" Cijfers "), Some(Scope::Cijfers));
        assert_eq!(Scope::parse("calendar"), Some(Scope::Agenda));
        assert_eq!(Scope::parse("grades"), Some(Scope::Cijfers));
        assert_eq!(Scope::parse("notes"), Some(Scope::Notities));
        assert_eq!(Scope::parse("xp"), Some(Scope::Xp));
        assert_eq!(Scope::parse("info"), Some(Scope::Info));
        assert_eq!(Scope::parse("profiel"), None);
        assert_eq!(Scope::ALL.len(), 9);
    }

    #[test]
    fn scope_deny_and_write_denied_by_default() {
        let read = McpConfig::read_only("t", &[Scope::Agenda]);
        assert!(read.allows(&[Scope::Agenda], false).is_ok());
        assert_eq!(
            read.allows(&[Scope::Cijfers], false),
            Err(DenyReason::MissingScope(Scope::Cijfers))
        );
        assert_eq!(
            read.allows(&[Scope::Agenda], true),
            Err(DenyReason::WriteNotAllowed)
        );

        let write = McpConfig::with_write("t", &[Scope::Agenda]);
        assert!(write.allows(&[Scope::Agenda], true).is_ok());
        // Write flag does not widen scopes.
        assert!(write.allows(&[Scope::Plan], true).is_err());
    }

    #[test]
    fn audit_ring_buffer_evicts_oldest_and_holds_no_content() {
        let mut log = AuditLog::with_capacity(2);
        log.record_at("get_grades", Some(Scope::Cijfers), true, 10);
        log.record_at("send_message", Some(Scope::Berichten), false, 11);
        log.record_at("get_today_summary", None, false, 12);
        let snap = log.snapshot();
        assert_eq!(snap.len(), 2);
        assert_eq!(snap[0].tool, "send_message");
        assert_eq!(snap[0].scope.as_deref(), Some("berichten"));
        assert!(!snap[0].allowed);
        assert_eq!(snap[0].at_unix_secs, 11);
        assert_eq!(snap[1].tool, "get_today_summary");
        assert_eq!(snap[1].scope, None);

        let json = serde_json::to_string(&snap).unwrap();
        for forbidden in ["token", "params", "body", "content", "cijfer"] {
            assert!(
                !json.contains(forbidden),
                "audit leaked {forbidden}: {json}"
            );
        }
    }
}
