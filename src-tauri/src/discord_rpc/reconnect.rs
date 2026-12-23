//! When to connect to Discord again without being asked: at startup, after Discord restarts, and
//! after the connection drops. Only decides; `lib.rs` runs it and makes the attempts.

use std::time::{Duration, Instant};

const FIRST_WAIT: Duration = Duration::from_secs(5);
/// Each attempt renews the login over the internet, so a login Discord keeps refusing (you
/// switched accounts, say) is tried rarely.
const LONGEST_WAIT: Duration = Duration::from_secs(300);

/// Waits longer after each failed attempt; starts over once connected or when Discord closes.
#[derive(Debug, Default)]
pub struct Retry {
    failures: u32,
    not_before: Option<Instant>,
}

impl Retry {
    /// Whether to try now. `busy`: connected, or you are connecting from Settings.
    pub fn due(&mut self, busy: bool, discord_running: bool, now: Instant) -> bool {
        if busy || !discord_running {
            *self = Retry::default();
            return false;
        }
        self.not_before.map_or(true, |t| now >= t)
    }

    pub fn failed(&mut self, now: Instant) {
        let wait = FIRST_WAIT.saturating_mul(2u32.saturating_pow(self.failures)).min(LONGEST_WAIT);
        self.failures += 1;
        self.not_before = Some(now + wait);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_longer_each_time_and_starts_over_when_discord_restarts() {
        let start = Instant::now();
        let at = |s: u64| start + Duration::from_secs(s);
        let mut r = Retry::default();
        assert!(!r.due(false, false, at(0)), "Discord is closed");
        assert!(r.due(false, true, at(0)), "Discord opened");
        r.failed(at(0));
        assert!(!r.due(false, true, at(4)));
        assert!(r.due(false, true, at(5)));
        r.failed(at(5));
        assert!(!r.due(false, true, at(14)));
        assert!(r.due(false, true, at(15)));
        for _ in 0..40 {
            r.failed(at(15));
        }
        assert!(!r.due(false, true, at(314)));
        assert!(r.due(false, true, at(315)), "never longer than five minutes");

        r.failed(at(315));
        assert!(!r.due(false, false, at(316)), "Discord closed");
        assert!(r.due(false, true, at(317)), "and opened again: no waiting");
    }

    #[test]
    fn leaves_a_working_connection_alone() {
        let mut r = Retry::default();
        let now = Instant::now();
        assert!(!r.due(true, true, now));
        assert!(r.due(false, true, now), "it dropped");
    }
}
