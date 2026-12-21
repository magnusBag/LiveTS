//! Per-connection inbound rate limiting for the WebSocket broker.
//!
//! A token bucket per connection: `burst` frames can arrive at once, refilled
//! at `per_second`. Frames over the limit are dropped in Rust, before they
//! cross into JavaScript. A connection that keeps flooding (`close_after`
//! drops within `flood_window`) is closed with 1008 (policy violation).

use crate::parser::EventParser;
use crate::types::ClientFrame;
use std::time::Duration;
use tokio::time::Instant;

/// Limits for inbound frames on one connection.
#[derive(Debug, Clone, PartialEq)]
pub struct ConnRateLimit {
    /// Sustained frames per second.
    pub per_second: f64,
    /// Bucket size: frames accepted in a burst.
    pub burst: f64,
    /// Close the connection after this many dropped frames within `flood_window`
    /// (0 = never close).
    pub close_after: u32,
    pub flood_window: Duration,
    /// At most one generic "rate limited" notice per this interval.
    pub notice_interval: Duration,
}

impl Default for ConnRateLimit {
    fn default() -> Self {
        Self {
            per_second: 100.0,
            burst: 200.0,
            close_after: 500,
            flood_window: Duration::from_secs(10),
            notice_interval: Duration::from_secs(1),
        }
    }
}

/// What to do with one inbound frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    /// Drop it. `notify`: also send the client a notice (throttled).
    Drop {
        notify: bool,
        retry_after_ms: u64,
    },
    /// The connection keeps flooding: close it.
    Close,
}

/// Token bucket state for one connection.
#[derive(Debug)]
pub struct ConnLimiter {
    cfg: ConnRateLimit,
    tokens: f64,
    last: Instant,
    window_start: Instant,
    window_drops: u32,
    unreported: u32,
    last_notice: Option<Instant>,
}

impl ConnLimiter {
    pub fn new(cfg: ConnRateLimit, now: Instant) -> Self {
        let tokens = cfg.burst.max(1.0);
        Self {
            cfg,
            tokens,
            last: now,
            window_start: now,
            window_drops: 0,
            unreported: 0,
            last_notice: None,
        }
    }

    pub fn check(&mut self, now: Instant) -> Verdict {
        let rate = self.cfg.per_second.max(f64::MIN_POSITIVE);
        let elapsed = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + elapsed * rate).min(self.cfg.burst.max(1.0));
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            return Verdict::Allow;
        }

        if now.saturating_duration_since(self.window_start) >= self.cfg.flood_window {
            self.window_start = now;
            self.window_drops = 0;
        }
        self.window_drops += 1;
        self.unreported += 1;
        if self.cfg.close_after > 0 && self.window_drops >= self.cfg.close_after {
            return Verdict::Close;
        }
        let notify = match self.last_notice {
            Some(t) => now.saturating_duration_since(t) >= self.cfg.notice_interval,
            None => true,
        };
        if notify {
            self.last_notice = Some(now);
        }
        let retry_after_ms = (((1.0 - self.tokens) / rate) * 1000.0).ceil().max(1.0) as u64;
        Verdict::Drop {
            notify,
            retry_after_ms,
        }
    }

    /// Dropped frames since the last call (reported to JS for metrics).
    pub fn take_unreported(&mut self) -> u32 {
        std::mem::take(&mut self.unreported)
    }
}

/// Frames the broker sends back for a dropped frame, so the client is never
/// left waiting: an ack for an event ref (clears loading states), and a notice
/// that names a dropped join (the client retries it) or, throttled, says the
/// connection is being limited.
pub fn drop_replies(raw: &str, notify: bool, retry_after_ms: u64) -> Vec<String> {
    let mut out = Vec::new();
    let frame = EventParser::new().parse_frame(raw).ok();
    match &frame {
        Some(ClientFrame::Event {
            component_id,
            event_ref: Some(r),
            ..
        }) => out.push(serde_json::json!(["a", component_id, r]).to_string()),
        Some(ClientFrame::Join { component_id, .. }) => {
            out.push(
                serde_json::json!([
                    "t",
                    {
                        "scope": "connection",
                        "componentId": component_id,
                        "join": true,
                        "retryAfterMs": retry_after_ms
                    }
                ])
                .to_string(),
            );
            return out;
        }
        _ => {}
    }
    if notify {
        out.push(
            serde_json::json!(["t", {"scope": "connection", "retryAfterMs": retry_after_ms}])
                .to_string(),
        );
    }
    out
}

/// True for the ping frame, which is never limited (it keeps the socket alive).
pub fn is_ping(raw: &str) -> bool {
    raw.trim() == r#"["p"]"#
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(per_second: f64, burst: f64, close_after: u32) -> ConnRateLimit {
        ConnRateLimit {
            per_second,
            burst,
            close_after,
            flood_window: Duration::from_secs(10),
            notice_interval: Duration::from_secs(1),
        }
    }

    #[test]
    fn allows_a_burst_then_drops() {
        let t0 = Instant::now();
        let mut l = ConnLimiter::new(cfg(10.0, 3.0, 0), t0);
        for _ in 0..3 {
            assert_eq!(l.check(t0), Verdict::Allow);
        }
        match l.check(t0) {
            Verdict::Drop {
                notify,
                retry_after_ms,
            } => {
                assert!(notify, "first drop notifies");
                assert_eq!(retry_after_ms, 100);
            }
            v => panic!("expected drop, got {:?}", v),
        }
        // Second drop within the notice interval: no notice.
        assert!(matches!(l.check(t0), Verdict::Drop { notify: false, .. }));
        assert_eq!(l.take_unreported(), 2);
        assert_eq!(l.take_unreported(), 0);
    }

    #[test]
    fn refills_over_time() {
        let t0 = Instant::now();
        let mut l = ConnLimiter::new(cfg(10.0, 1.0, 0), t0);
        assert_eq!(l.check(t0), Verdict::Allow);
        assert!(matches!(l.check(t0), Verdict::Drop { .. }));
        assert_eq!(l.check(t0 + Duration::from_millis(100)), Verdict::Allow);
        // Burst caps the refill: a long pause gives back only `burst` tokens.
        let later = t0 + Duration::from_secs(60);
        assert_eq!(l.check(later), Verdict::Allow);
        assert!(matches!(l.check(later), Verdict::Drop { .. }));
    }

    #[test]
    fn closes_a_flooding_connection() {
        let t0 = Instant::now();
        let mut l = ConnLimiter::new(cfg(1.0, 1.0, 5), t0);
        assert_eq!(l.check(t0), Verdict::Allow);
        for _ in 0..4 {
            assert!(matches!(l.check(t0), Verdict::Drop { .. }));
        }
        assert_eq!(l.check(t0), Verdict::Close);
    }

    #[test]
    fn flood_window_resets() {
        let t0 = Instant::now();
        let mut l = ConnLimiter::new(cfg(0.001, 1.0, 3), t0);
        assert_eq!(l.check(t0), Verdict::Allow);
        assert!(matches!(l.check(t0), Verdict::Drop { .. }));
        assert!(matches!(l.check(t0), Verdict::Drop { .. }));
        let t1 = t0 + Duration::from_secs(11);
        assert!(matches!(l.check(t1), Verdict::Drop { .. }));
        assert!(matches!(l.check(t1), Verdict::Drop { .. }));
        assert_eq!(l.check(t1), Verdict::Close);
    }

    #[test]
    fn drop_replies_ack_events_and_name_joins() {
        let ack = drop_replies(r#"["e","c1","inc","",false,"button",7]"#, false, 50);
        assert_eq!(ack, vec![r#"["a","c1",7]"#.to_string()]);

        let no_ref = drop_replies(r#"["e","c1","inc","",false,"button"]"#, false, 50);
        assert!(no_ref.is_empty());

        let with_notice = drop_replies(r#"["h","c1","x",{}]"#, true, 50);
        assert_eq!(
            with_notice,
            vec![r#"["t",{"retryAfterMs":50,"scope":"connection"}]"#.to_string()]
        );

        let join = drop_replies(r#"["j","c9","tok"]"#, false, 20);
        assert_eq!(join.len(), 1);
        let v: serde_json::Value = serde_json::from_str(&join[0]).unwrap();
        assert_eq!(v[0], "t");
        assert_eq!(v[1]["componentId"], "c9");
        assert_eq!(v[1]["join"], true);
        assert_eq!(v[1]["retryAfterMs"], 20);

        assert!(drop_replies("garbage", false, 1).is_empty());
    }
}
