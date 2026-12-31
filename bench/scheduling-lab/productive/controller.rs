//! Experiment 12. Supply monotone seconds, successful completion counts and
//! cumulative completed duration. The caller owns reservation and drain.
pub struct Reading {
    pub now: f64,
    pub done: usize,
    pub active: usize,
    pub width: usize,
    pub limit: usize,
    pub cpu: f64,
    pub memory: f64,
    pub age: f64,
    pub total: f64,
}

#[derive(Default)]
pub struct Controller {
    last: f64,
    start: f64,
    count: usize,
    total: f64,
    busy: f64,
    previous: Option<(usize, f64, f64)>,
}

impl Controller {
    pub fn start(cores: f64, limit: usize) -> usize {
        (cores.ceil() as usize).clamp(1, limit)
    }

    pub fn target(&mut self, s: Reading, compare: bool) -> usize {
        self.busy += (s.now - self.last) * s.cpu;
        self.last = s.now;
        let elapsed = s.now - self.start;
        let count = s.done - self.count;
        let n = s.width;
        let target = if s.memory >= 0.78 || (s.active <= n && elapsed >= 2.0 && s.age >= 0.35) {
            self.previous = None;
            (n / 2).max(1)
        } else if s.active > n || elapsed < 3.0 || count < n {
            return n;
        } else {
            let rate = count as f64 / elapsed;
            let cost = (s.total - self.total) / count as f64;
            let previous = self.previous.replace((n, rate, cost));
            match previous {
                Some((width, before, duration))
                    if compare && n > width && rate <= before * 1.05 && cost >= duration * 1.2 =>
                {
                    width
                }
                _ if self.busy / elapsed >= 0.95 || s.memory >= 0.7 => n,
                _ => n.saturating_add(n.div_ceil(4)).min(s.limit),
            }
        };
        self.start = s.now;
        self.count = s.done;
        self.total = s.total;
        self.busy = 0.0;
        target
    }
}
