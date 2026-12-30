#[derive(Clone, Copy)]
pub struct Reading {
    pub second: u64,
    pub done: usize,
    pub active: usize,
    pub target: usize,
    pub limit: usize,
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
    /// One sample per second while work is queued. Ages are fractions of
    /// the attempt deadline; stall is the fraction of the last second
    /// with more runnable work than available cores.
    /// Caller owns admission, the hard limit and the validity of input readings.
    pub fn suggest(&mut self, s: Reading) -> usize {
        let n = s.target;
        let next = if s.memory >= 0.78 {
            (n / 2).max(1)
        } else if s.active > n || s.second < self.next_change {
            n
        } else if s.age >= 0.4 {
            (n / 2).max(1)
        } else if s.stall >= 0.6 || s.done <= self.last_growth {
            n
        } else {
            (n + 1).min(s.limit)
        };
        if next > n {
            self.last_growth = s.done;
        }
        if next != n {
            self.next_change = s.second + 2;
        }
        next
    }
}
