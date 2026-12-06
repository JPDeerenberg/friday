//! SSRF guard for the server-side AI proxy.
//!
//! The AI endpoints accept a user-supplied `base_url` together with the
//! user's API key. Without restrictions that is an open relay into the host's
//! network: an attacker can point the proxy at a hostname of their choosing
//! (valid certificate, resolves to loopback / RFC1918 / link-local / cloud
//! metadata) and read the response through the API, or use Friday's IP to
//! send traffic elsewhere. Three layers stop that here:
//!
//! 1. Exact-host allowlist of known AI providers. `AI_EXTRA_HOSTS` (comma
//!    separated hostnames) lets a self-hoster add their own provider. There is
//!    no wildcard/subdomain matching: `evil.api.openai.com` is not allowed.
//! 2. A custom [`reqwest::dns::Resolve`] resolver on a dedicated AI client.
//!    It resolves the allowlisted name, filters every non-public address and
//!    hands only the checked addresses to reqwest. reqwest connects to those
//!    exact addresses, so a second DNS answer (rebinding) can never reach a
//!    private IP.
//! 3. `redirect(Policy::none())` and env-proxy bypass on that client; a proxy
//!    would resolve the hostname itself and skip the resolver check.
//!
//! Only the server uses this. The native app keeps its permissive local
//! endpoints (Ollama on the user's own LAN/loopback).

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};

/// Hosts Friday's web build ships as defaults, plus the providers offered in
/// Settings. Exact matches only.
pub const BUILTIN_AI_HOSTS: &[&str] = &[
    "api.openai.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "api.deepseek.com",
    "api.mistral.ai",
    "api.groq.com",
    "openrouter.ai",
    "api.together.xyz",
    "api.fireworks.ai",
    "api.perplexity.ai",
    "api.x.ai",
    // OpenCode Zen proxy (used as an OpenAI-compatible base URL). Requires the
    // `x-opencode-session` header; the exact host stays allowlisted and the
    // resolver/private-IP guard still applies.
    "opencode.ai",
];

// AI requests can legitimately run long (streaming answers, a slow provider),
// but should never hang forever on connect or on a silent connection.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// Lowercase and drop trailing dots (`api.openai.com.` is the same DNS name).
pub fn normalize_host(host: &str) -> String {
    host.trim().trim_end_matches('.').to_ascii_lowercase()
}

/// Exact-hostname allowlist for outbound AI calls.
#[derive(Debug, Clone, Default)]
pub struct HostAllowlist {
    hosts: HashSet<String>,
}

impl HostAllowlist {
    /// The compiled-in provider list, without environment extras (tests).
    pub fn builtin() -> Self {
        Self::from_hosts(BUILTIN_AI_HOSTS.iter().copied())
    }

    pub fn from_hosts<I, S>(hosts: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut set = HashSet::new();
        for host in hosts {
            let host = normalize_host(host.as_ref());
            if is_valid_hostname(&host) {
                set.insert(host);
            }
        }
        Self { hosts: set }
    }

    /// Built-ins plus the comma-separated `AI_EXTRA_HOSTS` value. Invalid
    /// entries (scheme, port, IP literal, empty label) are ignored with a log
    /// line, never half-matched.
    pub fn with_extra_hosts(extra: &str) -> Self {
        let mut list = Self::builtin();
        for entry in extra.split(',') {
            let host = normalize_host(entry);
            if host.is_empty() {
                continue;
            }
            if !is_valid_hostname(&host) {
                eprintln!("AI_EXTRA_HOSTS: ongeldige host genegeerd");
                continue;
            }
            list.hosts.insert(host);
        }
        list
    }

    pub fn contains(&self, host: &str) -> bool {
        let host = normalize_host(host);
        !host.is_empty() && self.hosts.contains(&host)
    }
}

/// Process-wide allowlist: built-ins + `AI_EXTRA_HOSTS`, read once.
pub fn allowlist() -> &'static HostAllowlist {
    static ALLOWLIST: OnceLock<HostAllowlist> = OnceLock::new();
    ALLOWLIST.get_or_init(|| {
        let extra = std::env::var("AI_EXTRA_HOSTS").unwrap_or_default();
        HostAllowlist::with_extra_hosts(&extra)
    })
}

/// A plain hostname: dot-separated labels, no scheme/port/brackets, and not an
/// IPv4 literal (IP literals bypass reqwest's DNS resolver, so they must never
/// reach the allowlist).
fn is_valid_hostname(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host.parse::<Ipv4Addr>().is_err()
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        })
}

/// True only for addresses that are publicly routable. Everything special-use
/// (loopback, RFC1918, link-local/metadata, CGNAT, multicast, reserved,
/// documentation, IPv6 ULA/link-local, IPv4-mapped IPv6, ...) is rejected.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let (a, b, c) = (octets[0], octets[1], octets[2]);
    if ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
    {
        return false;
    }
    // "This network" 0.0.0.0/8.
    if a == 0 {
        return false;
    }
    // CGNAT 100.64.0.0/10.
    if a == 100 && (b & 0xc0) == 0x40 {
        return false;
    }
    // IETF protocol assignments 192.0.0.0/24 (incl. 192.0.0.0/29).
    if a == 192 && b == 0 && c == 0 {
        return false;
    }
    // Benchmarking 198.18.0.0/15.
    if a == 198 && (b & 0xfe) == 18 {
        return false;
    }
    // Deprecated 6to4 relay anycast 192.88.99.0/24.
    if a == 192 && b == 88 && c == 99 {
        return false;
    }
    // Reserved 240.0.0.0/4 (broadcast already covered, keep the whole block).
    if a >= 240 {
        return false;
    }
    true
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    // IPv4-mapped (`::ffff:a.b.c.d`) and deprecated IPv4-compatible
    // (`::a.b.c.d`) forms are refused outright; the guard only speaks native
    // IPv4/IPv6. (This also rejects `::` and `::1`.)
    if ip.to_ipv4().is_some() {
        return false;
    }
    if ip.is_unspecified() || ip.is_loopback() || ip.is_multicast() {
        return false;
    }
    let segments = ip.segments();
    // Unique-local fc00::/7.
    if (segments[0] & 0xfe00) == 0xfc00 {
        return false;
    }
    // Link-local fe80::/10.
    if (segments[0] & 0xffc0) == 0xfe80 {
        return false;
    }
    // Documentation 2001:db8::/32.
    if segments[0] == 0x2001 && segments[1] == 0x0db8 {
        return false;
    }
    // Teredo 2001::/32 tunnels an IPv4 endpoint.
    if segments[0] == 0x2001 && segments[1] == 0x0000 {
        return false;
    }
    // 6to4 2002::/16 embeds the IPv4 target in the next 32 bits.
    if segments[0] == 0x2002 {
        let embedded = Ipv4Addr::new(
            (segments[1] >> 8) as u8,
            (segments[1] & 0xff) as u8,
            (segments[2] >> 8) as u8,
            (segments[2] & 0xff) as u8,
        );
        return is_public_v4(embedded);
    }
    // Discard-only 100::/64.
    if segments[0] == 0x0100 && segments[1..4].iter().all(|s| *s == 0) {
        return false;
    }
    // NAT64 well-known prefix 64:ff9b::/96: classify the embedded IPv4 so a
    // translated private/metadata address cannot slip through.
    if segments[0] == 0x0064 && segments[1] == 0xff9b && segments[2..6].iter().all(|s| *s == 0) {
        let embedded = Ipv4Addr::new(
            (segments[6] >> 8) as u8,
            (segments[6] & 0xff) as u8,
            (segments[7] >> 8) as u8,
            (segments[7] & 0xff) as u8,
        );
        return is_public_v4(embedded);
    }
    true
}

/// Keep only publicly routable addresses, preserving resolver order.
fn public_addrs(addrs: impl Iterator<Item = SocketAddr>) -> Vec<SocketAddr> {
    addrs.filter(|addr| is_public_ip(addr.ip())).collect()
}

/// `reqwest::dns::Resolve` that enforces the allowlist and the IP classifier
/// before any connection is made.
#[derive(Debug, Clone)]
pub struct GuardedResolver {
    allowlist: Arc<HostAllowlist>,
}

impl GuardedResolver {
    pub fn new(allowlist: Arc<HostAllowlist>) -> Self {
        Self { allowlist }
    }

    pub fn from_env() -> Self {
        Self::new(Arc::new(allowlist().clone()))
    }
}

impl Resolve for GuardedResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        let allowlist = Arc::clone(&self.allowlist);
        Box::pin(async move {
            // Second allowlist check: the resolver is the last place before a
            // socket is opened, so never trust the URL gate alone.
            if !allowlist.contains(&host) {
                return Err(format!("AI-host niet toegestaan: {host}").into());
            }
            let resolved = tokio::net::lookup_host((host.as_str(), 0u16))
                .await
                .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> {
                    format!("DNS-resolve mislukt voor {host}: {e}").into()
                })?;
            let public = public_addrs(resolved);
            if public.is_empty() {
                return Err(format!("Geen openbaar IP-adres voor {host}.").into());
            }
            Ok(Box::new(public.into_iter()) as Addrs)
        })
    }
}

/// Shared configuration for every guarded AI client: bundled-root TLS
/// (magister-core), guarded DNS, no redirects, no env proxies.
fn guarded_builder() -> reqwest::ClientBuilder {
    magister_core::tls::client_builder()
        .dns_resolver(GuardedResolver::from_env())
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(CONNECT_TIMEOUT)
}

/// Client for non-streaming AI calls: bounded total time.
pub fn ai_client() -> reqwest::Client {
    guarded_builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .expect("ai client build")
}

/// Client for SSE streaming: a total timeout would cut long but healthy
/// answers, so bound connect + idle reads instead.
pub fn ai_stream_client() -> reqwest::Client {
    guarded_builder()
        .read_timeout(STREAM_IDLE_TIMEOUT)
        .build()
        .expect("ai stream client build")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifier_accepts_public_addresses() {
        for ip in [
            "8.8.8.8",
            "1.1.1.1",
            "93.184.216.34",
            "2606:4700:4700::1111",
            "2001:4860:4860::8888",
        ] {
            assert!(is_public_ip(ip.parse().unwrap()), "{ip} must be public");
        }
    }

    #[test]
    fn classifier_rejects_private_and_loopback() {
        for ip in [
            "10.0.0.1",
            "10.255.255.255",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.0.1",
            "192.168.255.255",
            "127.0.0.1",
            "127.255.255.254",
            "0.0.0.0",
            "::",
            "::1",
        ] {
            assert!(!is_public_ip(ip.parse().unwrap()), "{ip} must be blocked");
        }
    }

    #[test]
    fn classifier_rejects_link_local_and_metadata() {
        for ip in [
            "169.254.169.254",
            "169.254.0.1",
            "fe80::1",
            "fe80::abcd:1234",
            "febf::1",
        ] {
            assert!(!is_public_ip(ip.parse().unwrap()), "{ip} must be blocked");
        }
    }

    #[test]
    fn classifier_rejects_cgnat_multicast_and_reserved() {
        for ip in [
            "100.64.0.1",
            "100.127.255.255",
            "224.0.0.1",
            "239.255.255.255",
            "ff02::1",
            "240.0.0.1",
            "255.255.255.255",
            "192.0.2.1",
            "198.51.100.1",
            "203.0.113.1",
            "198.18.0.1",
            "192.0.0.1",
            "192.88.99.1",
            "2001:db8::1",
            "fc00::1",
            "fd12:3456:789a::1",
        ] {
            assert!(!is_public_ip(ip.parse().unwrap()), "{ip} must be blocked");
        }
        // Just outside CGNAT on both sides stays public.
        assert!(is_public_ip("100.63.255.255".parse().unwrap()));
        assert!(is_public_ip("100.128.0.0".parse().unwrap()));
    }

    #[test]
    fn classifier_rejects_ipv4_mapped_ipv6() {
        for ip in [
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:8.8.8.8",
            "::8.8.8.8",
        ] {
            assert!(!is_public_ip(ip.parse().unwrap()), "{ip} must be blocked");
        }
    }

    #[test]
    fn classifier_checks_embedded_nat64_ipv4() {
        assert!(!is_public_ip("64:ff9b::a00:1".parse().unwrap()));
        assert!(!is_public_ip("64:ff9b::7f00:1".parse().unwrap()));
        assert!(is_public_ip("64:ff9b::808:808".parse().unwrap()));
    }

    #[test]
    fn classifier_checks_embedded_6to4_ipv4() {
        assert!(!is_public_ip("2002:a00:1::".parse().unwrap()));
        assert!(!is_public_ip("2002:7f00:1::".parse().unwrap()));
        assert!(!is_public_ip("2002:c0a8:101::".parse().unwrap()));
        assert!(is_public_ip("2002:808:808::".parse().unwrap()));
    }

    #[test]
    fn allowlist_is_exact_and_normalizes_trailing_dot() {
        let allow = HostAllowlist::builtin();
        for host in [
            "api.openai.com",
            "API.OPENAI.COM",
            "api.openai.com.",
            " api.groq.com ",
            "openrouter.ai",
            "api.x.ai",
            "opencode.ai",
            "generativelanguage.googleapis.com",
        ] {
            assert!(allow.contains(host), "{host} must be allowed");
        }
        for host in [
            "127.0.0.1.nip.io",
            "localhost",
            "localhost.",
            "[::1]",
            "169.254.169.254",
            "evil-api.openai.com",
            "sub.api.openai.com",
            "openai.com",
            // Only the exact OpenCode host is allowlisted; a lookalike domain
            // and a subdomain are not.
            "api.opencode.ai",
            "opencode.ai.evil.example",
            "evilopencode.ai",
            "",
        ] {
            assert!(!allow.contains(host), "{host} must be rejected");
        }
    }

    #[test]
    fn extra_hosts_are_exact_hostnames_only() {
        let allow = HostAllowlist::with_extra_hosts(
            " ai.example.com. , ,other.example.org,https://bad.example",
        );
        assert!(allow.contains("ai.example.com"));
        assert!(allow.contains("other.example.org"));
        assert!(!allow.contains("example.com"));
        assert!(!allow.contains("sub.ai.example.com"));
        // Scheme/port/IP-literal entries are ignored, never treated as hosts.
        assert!(!allow.contains("https://bad.example"));
        assert!(!allow.contains("10.0.0.5"));
    }

    #[test]
    fn public_addrs_filters_before_returning() {
        let addrs = vec![
            "127.0.0.1:443".parse().unwrap(),
            "10.0.0.1:443".parse().unwrap(),
            "8.8.8.8:443".parse().unwrap(),
            "[::1]:443".parse().unwrap(),
            "[2606:4700:4700::1111]:443".parse().unwrap(),
        ];
        let kept = public_addrs(addrs.into_iter());
        assert_eq!(
            kept,
            vec![
                "8.8.8.8:443".parse::<SocketAddr>().unwrap(),
                "[2606:4700:4700::1111]:443".parse::<SocketAddr>().unwrap(),
            ]
        );
    }

    #[tokio::test]
    async fn resolver_rejects_host_outside_allowlist_without_lookup() {
        let resolver = GuardedResolver::new(Arc::new(HostAllowlist::builtin()));
        let name: Name = "127.0.0.1.nip.io".parse().expect("valid DNS name");
        assert!(resolver.resolve(name).await.is_err());
    }

    #[tokio::test]
    async fn resolver_filters_loopback_even_when_allowlisted() {
        // Defence in depth: an operator adding `localhost` to AI_EXTRA_HOSTS
        // must still not reach the server's own loopback services.
        let resolver = GuardedResolver::new(Arc::new(HostAllowlist::from_hosts(["localhost"])));
        let name: Name = "localhost".parse().expect("valid DNS name");
        assert!(resolver.resolve(name).await.is_err());
    }
}
