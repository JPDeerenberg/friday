//! Somtoday OAuth/OIDC constants and endpoint resolution.
//!
//! Evidence for these values lives in `SOMTODAY_EVIDENCE.md` (Stage 1) and
//! `somtoday-refs/somtoday-mcp/src/constants.ts:3-30`,
//! `src/auth/authorize.ts:17-31` and `src/auth/tokens.ts:195-216`.

use url::Url;

/// Native learner OAuth client id.
pub const NATIVE_CLIENT_ID: &str = "somtoday-leerling-native";

/// Custom-scheme redirect used by the native client.
pub const REDIRECT_URI: &str = "somtoday://nl.topicus.somtoday.leerling/oauth/callback";

/// Web learner OAuth client id (public client, PKCE).
pub const WEB_CLIENT_ID: &str = "somtoday-leerling-web";

/// HTTPS redirect registered for the web learner client. Somtoday owns this
/// domain; Friday cannot use it as a callback endpoint, so the browser SSO
/// flow uses response_mode=fragment and a user paste step.
pub const WEB_REDIRECT_URI: &str = "https://leerling.somtoday.nl/oauth/callback";

/// Production authorize endpoint.
pub const AUTHORIZE_URL: &str = "https://inloggen.somtoday.nl/oauth2/authorize";
/// Production token endpoint.
pub const TOKEN_URL: &str = "https://inloggen.somtoday.nl/oauth2/token";
/// Default production API base.
pub const DEFAULT_API_BASE: &str = "https://api.somtoday.nl";
/// REST prefix appended to the API base.
pub const API_PREFIX: &str = "/rest/v1";

/// Accept header for the platinum JSON API representation.
pub const ACCEPT: &str = "application/vnd.topicus.platinum+json; charset=utf-8";
/// Accept header for plain JSON endpoints (and the token endpoint).
pub const ACCEPT_JSON: &str = "application/json";

/// OAuth scope.
pub const SCOPE: &str = "openid";
/// Requested id_token claims, byte-for-byte equivalent to the official app's
/// JSON (see `somtoday-mcp/src/constants.ts:22-29`).
pub const CLAIMS: &str = r#"{"id_token":{"given_name":null,"leerlingen":null,"orgname":null,"affiliation":{"values":["student","parent/guardian"]}}}"#;
/// Query/form value that prevents a session cookie at the IdP.
pub const SESSION_NO: &str = "no_session";

/// Honest User-Agent sent on every HTTP request (`Friday/<version>`).
///
/// Never spoofs a browser; plan v5 §3 rule 3.
pub fn user_agent() -> String {
    format!("Friday/{}", env!("CARGO_PKG_VERSION"))
}

/// True only for `https://somtoday.nl` and `https://*.somtoday.nl`.
pub fn is_somtoday_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "somtoday.nl" || host.ends_with(".somtoday.nl")
}

/// Validate a token-response API base URL for production use.
///
/// Only `https` hosts equal to `somtoday.nl` or ending in `.somtoday.nl` are
/// accepted; anything else falls back to [`DEFAULT_API_BASE`]. This keeps
/// bearer tokens from being sent to an arbitrary host (plan v5 §4).
pub fn validate_api_base(candidate: &str) -> String {
    let trimmed = candidate.trim();
    let Ok(url) = Url::parse(trimmed) else {
        return DEFAULT_API_BASE.to_string();
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return DEFAULT_API_BASE.to_string();
    }
    if url.query().is_some() || url.fragment().is_some() {
        return DEFAULT_API_BASE.to_string();
    }
    let Some(host) = url.host_str() else {
        return DEFAULT_API_BASE.to_string();
    };
    if is_somtoday_host(host) {
        trimmed.trim_end_matches('/').to_string()
    } else {
        DEFAULT_API_BASE.to_string()
    }
}

fn is_loopback_http(base: &str) -> bool {
    let Ok(url) = Url::parse(base) else {
        return false;
    };
    if url.scheme() != "http" {
        return false;
    }
    matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"))
}

/// Resolve the authorize, token and API endpoints.
///
/// Production values are the defaults; [`Endpoints::from_base`] and
/// [`Endpoints::mock`] point every endpoint at a local mock server for tests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoints {
    pub authorize_url: String,
    pub token_url: String,
    pub api_base: String,
    /// Allow `http://127.0.0.1:<port>` / `localhost` API bases returned by the
    /// local mock. Never true for production defaults.
    pub allow_insecure_loopback: bool,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self::production()
    }
}

impl Endpoints {
    /// Production Somtoday endpoints.
    pub fn production() -> Self {
        Self {
            authorize_url: AUTHORIZE_URL.to_string(),
            token_url: TOKEN_URL.to_string(),
            api_base: DEFAULT_API_BASE.to_string(),
            allow_insecure_loopback: false,
        }
    }

    /// Point all endpoints at `base` (e.g. `http://127.0.0.1:1234`). Loopback
    /// http bases allow the mock's API base; other http hosts are not trusted.
    pub fn from_base(base: &str) -> Self {
        let trimmed = base.trim().trim_end_matches('/');
        Self {
            authorize_url: format!("{trimmed}/oauth2/authorize"),
            token_url: format!("{trimmed}/oauth2/token"),
            api_base: trimmed.to_string(),
            allow_insecure_loopback: is_loopback_http(trimmed),
        }
    }

    /// Explicit mock endpoints. Allows the local mock API base returned by the
    /// mock token endpoint.
    pub fn mock(base: &str) -> Self {
        let mut endpoints = Self::from_base(base);
        endpoints.allow_insecure_loopback = true;
        endpoints
    }

    /// Resolve `somtoday_api_url` from a token response against these
    /// endpoints. Production only accepts `https://*.somtoday.nl`; mock
    /// endpoints additionally accept their local `http://127.0.0.1` base.
    pub fn resolve_api_base(&self, candidate: Option<&str>) -> String {
        let Some(candidate) = candidate.map(str::trim).filter(|s| !s.is_empty()) else {
            return self.api_base.clone();
        };
        if self.allow_insecure_loopback && is_loopback_http(candidate) {
            return candidate.trim_end_matches('/').to_string();
        }
        let validated = validate_api_base(candidate);
        if validated == DEFAULT_API_BASE
            && self.allow_insecure_loopback
            && self.api_base != DEFAULT_API_BASE
        {
            self.api_base.clone()
        } else {
            validated
        }
    }
}

/// Default endpoints. With the `mock` feature enabled, `SOMTODAY_MOCK_URL`
/// (if set and non-empty) points everything at a local mock; otherwise
/// production endpoints are returned.
pub fn default_endpoints() -> Endpoints {
    #[cfg(feature = "mock")]
    {
        if let Ok(value) = std::env::var("SOMTODAY_MOCK_URL") {
            let value = value.trim();
            if !value.is_empty() {
                return Endpoints::mock(value);
            }
        }
    }
    Endpoints::production()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_constants_match_evidence() {
        assert_eq!(NATIVE_CLIENT_ID, "somtoday-leerling-native");
        assert_eq!(
            REDIRECT_URI,
            "somtoday://nl.topicus.somtoday.leerling/oauth/callback"
        );
        assert_eq!(WEB_CLIENT_ID, "somtoday-leerling-web");
        assert_eq!(
            WEB_REDIRECT_URI,
            "https://leerling.somtoday.nl/oauth/callback"
        );
        assert_eq!(
            AUTHORIZE_URL,
            "https://inloggen.somtoday.nl/oauth2/authorize"
        );
        assert_eq!(TOKEN_URL, "https://inloggen.somtoday.nl/oauth2/token");
        assert_eq!(DEFAULT_API_BASE, "https://api.somtoday.nl");
        assert_eq!(API_PREFIX, "/rest/v1");
        assert_eq!(
            ACCEPT,
            "application/vnd.topicus.platinum+json; charset=utf-8"
        );
        assert_eq!(SCOPE, "openid");
        assert_eq!(SESSION_NO, "no_session");
        assert_eq!(
            user_agent(),
            format!("Friday/{}", env!("CARGO_PKG_VERSION"))
        );
        assert!(user_agent().starts_with("Friday/2.28.0"));
    }

    #[test]
    fn claims_json_is_exact() {
        let parsed: serde_json::Value = serde_json::from_str(CLAIMS).unwrap();
        let expected = serde_json::json!({
            "id_token": {
                "given_name": null,
                "leerlingen": null,
                "orgname": null,
                "affiliation": { "values": ["student", "parent/guardian"] }
            }
        });
        assert_eq!(parsed, expected);
        assert_eq!(
            CLAIMS,
            r#"{"id_token":{"given_name":null,"leerlingen":null,"orgname":null,"affiliation":{"values":["student","parent/guardian"]}}}"#
        );
    }

    #[test]
    fn api_base_validation_only_allows_https_somtoday_hosts() {
        assert_eq!(
            validate_api_base("https://api.somtoday.nl/"),
            "https://api.somtoday.nl"
        );
        assert_eq!(
            validate_api_base("https://school.somtoday.nl/base"),
            "https://school.somtoday.nl/base"
        );
        assert_eq!(
            validate_api_base("https://somtoday.nl"),
            "https://somtoday.nl"
        );
        for bad in [
            "http://api.somtoday.nl",
            "https://evil.example",
            "https://evil-somtoday.nl",
            "https://somtoday.nl.evil.example",
            "https://user:pass@somtoday.nl",
            "https://api.somtoday.nl/?x=1",
            "not a url",
        ] {
            assert_eq!(validate_api_base(bad), DEFAULT_API_BASE, "candidate {bad}");
        }
    }

    #[test]
    fn mock_endpoints_allow_loopback_api_base() {
        let endpoints = Endpoints::mock("http://127.0.0.1:4321");
        assert_eq!(
            endpoints.authorize_url,
            "http://127.0.0.1:4321/oauth2/authorize"
        );
        assert_eq!(endpoints.token_url, "http://127.0.0.1:4321/oauth2/token");
        assert_eq!(
            endpoints.resolve_api_base(Some("http://127.0.0.1:4321")),
            "http://127.0.0.1:4321"
        );
        // Non-loopback http is still rejected.
        assert_eq!(
            endpoints.resolve_api_base(Some("http://evil.example")),
            "http://127.0.0.1:4321"
        );
        // Production endpoints reject loopback http.
        assert_eq!(
            Endpoints::production().resolve_api_base(Some("http://127.0.0.1:4321")),
            DEFAULT_API_BASE
        );
        assert_eq!(
            Endpoints::production().resolve_api_base(None),
            DEFAULT_API_BASE
        );
    }

    #[test]
    fn default_endpoints_is_production_without_mock_env() {
        let endpoints = default_endpoints();
        assert_eq!(endpoints, Endpoints::production());
    }
}
