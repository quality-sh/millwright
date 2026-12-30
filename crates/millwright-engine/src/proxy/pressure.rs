use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const WINDOW: Duration = Duration::from_secs(5);
const LIMIT: usize = 4096;

pub(super) fn classify(h: &super::HeaderMap, path: &str, eligible: bool) -> &'static str {
    match h.get("sec-fetch-dest").map(|v| v.as_bytes()) {
        Some(b"document" | b"iframe") => "document",
        Some(b"script" | b"style" | b"font" | b"image") => "asset",
        _ if path.starts_with("/api/") => "api",
        _ if eligible => "asset",
        None if h
            .get("accept")
            .is_some_and(|v| v.as_bytes().starts_with(b"text/html")) =>
        {
            "document"
        }
        _ => "other",
    }
}

#[derive(Clone, Copy)]
struct Sample {
    kind: &'static str,
    end: Instant,
    elapsed_ms: u64,
    status: Option<u16>,
}

#[derive(Default)]
struct State {
    started: u64,
    completed: u64,
    pending: BTreeMap<u64, Instant>,
    recent: VecDeque<Sample>,
    evicted: Option<Instant>,
}

#[derive(Default)]
pub(super) struct Live(Mutex<State>);

pub(super) struct Flight<'a> {
    live: &'a Live,
    id: u64,
    kind: &'static str,
    start: Instant,
    finished: bool,
}

impl Live {
    pub fn start(&self, kind: &'static str, start: Instant) -> Flight<'_> {
        let mut state = self.0.lock().unwrap();
        state.started += 1;
        let id = state.started;
        state.pending.insert(id, start);
        Flight {
            live: self,
            id,
            kind,
            start,
            finished: false,
        }
    }

    pub fn snapshot(&self, now: Instant) -> Value {
        let state = self.0.lock().unwrap();
        let pending = state.pending.len() as u64;
        let oldest = state
            .pending
            .values()
            .min()
            .map(|at| now.saturating_duration_since(*at).as_millis());
        let started = state.started;
        let completed = state.completed;
        let fresh = |at| now.saturating_duration_since(at) < WINDOW;
        let truncated = state.evicted.is_some_and(fresh);
        let samples = state.recent.clone();
        drop(state);
        let mut groups = BTreeMap::<_, Vec<_>>::new();
        for sample in samples.into_iter().filter(|s| fresh(s.end)) {
            groups.entry(sample.kind).or_default().push(sample);
        }
        let mut recent = json!({});
        for (kind, group) in groups {
            let mut times: Vec<_> = group
                .iter()
                .filter_map(|s| s.status.map(|_| s.elapsed_ms))
                .collect();
            times.sort_unstable();
            let p = |q: usize| times.get((times.len() * q).div_ceil(100).saturating_sub(1));
            recent[kind] = json!({
                "responses": times.len(), "errors": group.len() - times.len(),
                "status_429": group.iter().filter(|s| s.status == Some(429)).count(),
                "status_5xx": group.iter().filter(|s| matches!(s.status, Some(500..=599))).count(),
                "p50_ms": p(50), "p95_ms": p(95), "p99_ms": p(99)
            });
        }
        json!({"started": started, "completed": completed, "pending_headers": pending,
               "cancelled": started - completed - pending, "oldest_ms": oldest,
               "recent": recent, "truncated": truncated})
    }
}

impl Flight<'_> {
    pub fn finish(mut self, end: Instant, status: Option<u16>) {
        let mut state = self.live.0.lock().unwrap();
        state.pending.remove(&self.id);
        self.finished = true;
        state.completed += 1;
        if state.recent.len() == LIMIT {
            state.evicted = state.recent.pop_front().map(|s| s.end);
        }
        state.recent.push_back(Sample {
            kind: self.kind,
            end,
            status,
            elapsed_ms: end.saturating_duration_since(self.start).as_millis() as u64,
        });
    }
}

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.live.0.lock().unwrap().pending.remove(&self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_navigation_without_fetch_metadata_is_not_an_api_or_asset() {
        let mut headers = crate::proxy::HeaderMap::new();
        headers.insert("accept", "text/html,application/xhtml+xml".parse().unwrap());
        assert_eq!(classify(&headers, "/login", false), "document");
        assert_eq!(classify(&headers, "/api/logout", false), "api");
        headers.insert("sec-fetch-dest", "style".parse().unwrap());
        assert_eq!(classify(&headers, "/theme", false), "asset");
    }

    // @provenance verification: examples
    // @provenance rule: rule_mw_shadow_pressure
    #[test]
    fn pending_and_cancelled_fetches_do_not_look_like_fast_responses() {
        let live = Live::default();
        let at = Instant::now();
        let slow = live.start("document", at);
        let other = live.start("asset", at + Duration::from_millis(10));
        let now = at + Duration::from_millis(20);
        let before = live.snapshot(now);
        assert_eq!(before["pending_headers"], 2);
        assert_eq!(before["oldest_ms"], 20);
        drop(slow);
        other.finish(now, Some(429));
        let after = live.snapshot(now);
        assert_eq!(after["pending_headers"], 0);
        assert_eq!(after["cancelled"], 1);
        assert_eq!(after["started"], 2);
        assert_eq!(after["recent"]["asset"]["p95_ms"], 10);
        assert_eq!(after["recent"]["asset"]["status_429"], 1);
        assert!(after["recent"]["document"].is_null());
    }

    #[test]
    fn recent_window_expires_and_excludes_transport_errors_from_ttfb() {
        let live = Live::default();
        let at = Instant::now();
        let now = at + Duration::from_secs(6);
        live.start("api", at).finish(at, Some(503));
        live.start("api", now).finish(now, None);
        let snapshot = live.snapshot(now);
        let api = &snapshot["recent"]["api"];
        assert_eq!(api["errors"], 1);
        assert_eq!(api["status_5xx"], 0);
        assert!(api["p95_ms"].is_null());
        assert_eq!(snapshot["completed"], 2);
    }
}
