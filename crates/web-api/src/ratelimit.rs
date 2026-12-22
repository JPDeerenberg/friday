//! Fixed-window per-key rate limiters. No dependencies, no background task:
//! stale entries are pruned opportunistically when the map grows.
//!
//! Two kinds:
//! - [`RateLimiter`] counts every call and blocks after `max_hits` per window
//!   (request budgets: per-IP, global, per IP+username login bursts).
//! - [`FailureLimiter`] counts *failures* only and blocks after
//!   `max_failures` per window (per-account login protection). A successful
//!   login clears the key, so normal use never consumes the budget.

use std::collections::HashMap;
use std::time::{Duration, Instant};

struct Window {
    start: Instant,
    count: u32,
}

/// Allows `max_hits` per `window` per key.
pub struct RateLimiter {
    max_hits: u32,
    window: Duration,
    hits: HashMap<String, Window>,
    /// Prune when the map exceeds this many keys (bounds memory on a tiny VPS).
    prune_at: usize,
}

impl RateLimiter {
    pub fn new(max_hits: u32, window: Duration) -> Self {
        Self {
            max_hits,
            window,
            hits: HashMap::new(),
            prune_at: 10_000,
        }
    }

    /// Check and count one call. Returns the time until the window resets
    /// when the call is limited (used for `Retry-After`).
    pub fn check_with_retry(&mut self, key: &str) -> Result<(), Duration> {
        let now = Instant::now();
        self.prune(now);
        match self.hits.get_mut(key) {
            Some(w) if now.duration_since(w.start) < self.window => {
                if w.count >= self.max_hits {
                    return Err(self.window.saturating_sub(now.duration_since(w.start)));
                }
                w.count += 1;
                Ok(())
            }
            _ => {
                self.hits.insert(
                    key.to_string(),
                    Window {
                        start: now,
                        count: 1,
                    },
                );
                Ok(())
            }
        }
    }

    fn prune(&mut self, now: Instant) {
        if self.hits.len() >= self.prune_at {
            self.hits
                .retain(|_, w| now.duration_since(w.start) < self.window);
        }
    }
}

/// Counts failures per key and blocks after `max_failures` within `window`.
/// Only failures are recorded, so regular requests never consume the budget.
pub struct FailureLimiter {
    max_failures: u32,
    window: Duration,
    failures: HashMap<String, Window>,
    prune_at: usize,
}

impl FailureLimiter {
    pub fn new(max_failures: u32, window: Duration) -> Self {
        Self {
            max_failures,
            window,
            failures: HashMap::new(),
            prune_at: 10_000,
        }
    }

    /// How long the key stays blocked, if it has used up its failures.
    /// Does not count a failure.
    pub fn blocked_for(&mut self, key: &str) -> Option<Duration> {
        let now = Instant::now();
        self.prune(now);
        match self.failures.get(key) {
            Some(w)
                if now.duration_since(w.start) < self.window && w.count >= self.max_failures =>
            {
                Some(self.window.saturating_sub(now.duration_since(w.start)))
            }
            _ => None,
        }
    }

    /// Record one failed attempt.
    pub fn record_failure(&mut self, key: &str) {
        let now = Instant::now();
        self.prune(now);
        match self.failures.get_mut(key) {
            Some(w) if now.duration_since(w.start) < self.window => {
                // Cap at the threshold: the exact number past it does not
                // matter and an unbounded counter could overflow.
                w.count = (w.count + 1).min(self.max_failures);
            }
            _ => {
                self.failures.insert(
                    key.to_string(),
                    Window {
                        start: now,
                        count: 1,
                    },
                );
            }
        }
    }

    /// Successful login: stop counting failures for this key.
    pub fn clear(&mut self, key: &str) {
        self.failures.remove(key);
    }

    fn prune(&mut self, now: Instant) {
        if self.failures.len() >= self.prune_at {
            self.failures
                .retain(|_, w| now.duration_since(w.start) < self.window);
        }
    }
}

// Windows are deliberately conservative: the server's IP is what Magister
// sees, so an abusive burst can get the whole service blocked upstream.
const LOGIN_PAIR_MAX: u32 = 5; // attempts/min per IP + account
const LOGIN_IP_MAX: u32 = 20; // attempts/min per IP (credential stuffing)
const LOGIN_FAILURE_MAX: u32 = 10; // failed logins/hour per account
const API_IP_MAX: u32 = 120; // all /api/* requests/min per IP
const API_GLOBAL_MAX: u32 = 600; // all /api/* requests/min server-wide
const SCHOOL_SEARCH_IP_MAX: u32 = 30; // Magister school picker searches/min per IP
const SCHOOL_SEARCH_GLOBAL_MAX: u32 = 120; // Magister school picker searches/min server-wide

/// All server-side limiters under one mutex, so there is a single lock order
/// and one place to see the configured budgets.
pub struct Limiters {
    pub login_pair: RateLimiter,
    pub login_ip: RateLimiter,
    pub login_failures: FailureLimiter,
    pub api_ip: RateLimiter,
    pub api_global: RateLimiter,
    pub school_search_ip: RateLimiter,
    pub school_search_global: RateLimiter,
}

impl Limiters {
    pub fn new() -> Self {
        Self {
            login_pair: RateLimiter::new(LOGIN_PAIR_MAX, Duration::from_secs(60)),
            login_ip: RateLimiter::new(LOGIN_IP_MAX, Duration::from_secs(60)),
            login_failures: FailureLimiter::new(LOGIN_FAILURE_MAX, Duration::from_secs(60 * 60)),
            api_ip: RateLimiter::new(API_IP_MAX, Duration::from_secs(60)),
            api_global: RateLimiter::new(API_GLOBAL_MAX, Duration::from_secs(60)),
            school_search_ip: RateLimiter::new(SCHOOL_SEARCH_IP_MAX, Duration::from_secs(60)),
            school_search_global: RateLimiter::new(
                SCHOOL_SEARCH_GLOBAL_MAX,
                Duration::from_secs(60),
            ),
        }
    }
}

impl Default for Limiters {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_up_to_max_then_blocks() {
        let mut rl = RateLimiter::new(3, Duration::from_secs(60));
        assert!(rl.check_with_retry("k").is_ok());
        assert!(rl.check_with_retry("k").is_ok());
        assert!(rl.check_with_retry("k").is_ok());
        assert!(rl.check_with_retry("k").is_err());
        // Other keys unaffected.
        assert!(rl.check_with_retry("other").is_ok());
    }

    #[test]
    fn window_expiry_resets() {
        let mut rl = RateLimiter::new(1, Duration::from_millis(30));
        assert!(rl.check_with_retry("k").is_ok());
        assert!(rl.check_with_retry("k").is_err());
        std::thread::sleep(Duration::from_millis(40));
        assert!(rl.check_with_retry("k").is_ok());
    }

    #[test]
    fn blocked_call_reports_retry_after_inside_window() {
        let mut rl = RateLimiter::new(1, Duration::from_secs(60));
        assert!(rl.check_with_retry("k").is_ok());
        let retry = rl
            .check_with_retry("k")
            .expect_err("second call must be limited");
        assert!(retry > Duration::ZERO, "Retry-After must be positive");
        assert!(
            retry <= Duration::from_secs(60),
            "Retry-After must stay within the window"
        );
    }

    #[test]
    fn per_ip_and_global_budgets_are_independent() {
        // Global budget: N keys share one counter.
        let mut global = RateLimiter::new(2, Duration::from_secs(60));
        assert!(global.check_with_retry("global").is_ok());
        assert!(global.check_with_retry("global").is_ok());
        assert!(global.check_with_retry("global").is_err());

        // Per-IP keys each have their own budget; one client cannot exhaust
        // another client's allowance.
        let mut per_ip = RateLimiter::new(1, Duration::from_secs(60));
        assert!(per_ip.check_with_retry("ip:1.1.1.1").is_ok());
        assert!(per_ip.check_with_retry("ip:1.1.1.1").is_err());
        assert!(per_ip.check_with_retry("ip:2.2.2.2").is_ok());
    }

    #[test]
    fn failure_limiter_counts_only_failures() {
        let mut fl = FailureLimiter::new(2, Duration::from_secs(60));
        // Looking at a key never consumes budget.
        for _ in 0..10 {
            assert!(fl.blocked_for("u").is_none());
        }
        fl.record_failure("u");
        assert!(fl.blocked_for("u").is_none());
        fl.record_failure("u");
        assert!(fl.blocked_for("u").is_some());
        // Other accounts are unaffected.
        assert!(fl.blocked_for("other").is_none());
    }

    #[test]
    fn successful_login_clears_failure_budget() {
        let mut fl = FailureLimiter::new(1, Duration::from_secs(60));
        fl.record_failure("u");
        assert!(fl.blocked_for("u").is_some());
        fl.clear("u");
        assert!(fl.blocked_for("u").is_none());
    }

    #[test]
    fn failure_block_expires() {
        let mut fl = FailureLimiter::new(1, Duration::from_millis(30));
        fl.record_failure("u");
        assert!(fl.blocked_for("u").is_some());
        std::thread::sleep(Duration::from_millis(40));
        assert!(fl.blocked_for("u").is_none());
    }
}
