//! Experiment 10 advisory rule. Caller supplies positive core quotas, a
//! positive hard limit and normalized observations once per queued second.
//! Reset state per suite. Admission and lease checks remain with the caller.
#[derive(Clone, Copy)]
pub struct Reading {
    pub limit: usize,
    pub second: u64,
    pub width: usize,
    pub active: usize,
    pub done: usize,
    pub memory: f64,
    pub age: f64,
    pub stall: f64,
}

#[derive(Default)]
pub struct Controller {
    next_change: u64,
    last_growth: usize,
}

impl Controller {
    pub fn start(cores: f64, limit: usize) -> usize {
        ((2.0 * cores).ceil() as usize).clamp(1, limit)
    }

    pub fn target(&mut self, s: Reading) -> usize {
        let width = s.width;
        let half = (width / 2).max(1);
        let next = if s.memory >= 0.78 {
            half
        } else if s.active > width || s.second < self.next_change {
            width
        } else if s.age >= 0.35 {
            half
        } else if s.stall >= 0.6 || s.done <= self.last_growth {
            width
        } else {
            width.saturating_add(1)
        }
        .clamp(1, s.limit);
        if next != width {
            self.next_change = s.second.saturating_add(2);
        }
        if next > width {
            self.last_growth = s.done;
        }
        next
    }

    /// Return an offset into the already eligible queue. True denotes
    /// a browser-heavy job. `local` counts active jobs of that class.
    pub fn choose(cores: f64, local: usize, ready: &[bool]) -> Option<usize> {
        let want_local = local < cores.ceil() as usize;
        ready
            .iter()
            .take(32)
            .position(|&cpu| cpu == want_local)
            .or_else(|| (!ready.is_empty()).then_some(0))
    }
}
