use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AimdConfig {
    pub min_workers: usize,
    pub max_workers: usize,
    pub initial_workers: usize,
    pub mem_hold: f64,
    pub mem_shed: f64,
    pub cpu_hold: f64,
    pub cpu_shed: f64,
    pub lat_hold: f64,
    pub lat_shed: f64,
    pub window_size: usize,
    pub min_samples_for_baseline: usize,
}

impl AimdConfig {
    pub fn for_max_workers(max_workers: usize) -> Self {
        let max_w = max_workers.max(1);
        Self {
            min_workers: 1,
            max_workers: max_w,
            initial_workers: max_w,
            mem_hold: 0.65,
            mem_shed: 0.78,
            cpu_hold: 0.86,
            cpu_shed: 0.94,
            lat_hold: 1.8,
            lat_shed: 2.5,
            window_size: 24,
            min_samples_for_baseline: 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct ResourceSample {
    pub growth_blocked: bool,
    pub upstream_ttfb_p95_ms: Option<u64>,
    pub status_429: Option<u64>,
    pub status_5xx: Option<u64>,
    pub target_workers: usize,
    pub latency_ratio: f64,
    pub mem_ratio: f64,

    pub cpu_ratio: f64,

    pub active_slots: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AimdAction {
    Increase,
    Hold,
    Shed,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AimdDecision {
    pub action: AimdAction,
    pub target_workers: usize,
    pub mem_ratio: f64,
    pub cpu_ratio: f64,
    pub latency_ratio: f64,
}

#[derive(Debug, Clone)]
pub struct SafetyEnvelope<P> {
    policy: P,
    cfg: AimdConfig,
    target_workers: usize,
    baseline_p95_ms: Option<f64>,
    latencies_ms: VecDeque<f64>,
    pub shed_events: u64,
    pub increase_events: u64,
    pub hold_events: u64,
}

pub type AimdController = SafetyEnvelope<Aimd>;
#[derive(Debug, Clone)]
pub struct Aimd(AimdConfig);
impl SafetyEnvelope<Aimd> {
    pub fn new(cfg: AimdConfig) -> Self {
        Self::with_policy(cfg, Aimd(cfg))
    }
}
impl<P: crate::Policy<ResourceSample, Output = usize, Feedback = f64>> SafetyEnvelope<P> {
    pub fn with_policy(mut cfg: AimdConfig, policy: P) -> Self {
        cfg.max_workers = cfg.max_workers.max(1);
        cfg.min_workers = cfg.min_workers.clamp(1, cfg.max_workers);
        let target = cfg.initial_workers.clamp(cfg.min_workers, cfg.max_workers);
        Self {
            policy,
            cfg,
            target_workers: target,
            baseline_p95_ms: None,
            latencies_ms: VecDeque::with_capacity(cfg.window_size + 1),
            shed_events: 0,
            increase_events: 0,
            hold_events: 0,
        }
    }

    pub fn target_workers(&self) -> usize {
        self.target_workers
    }

    pub fn record_latency_ms(&mut self, duration_ms: f64) {
        if !duration_ms.is_finite() || duration_ms <= 0.0 {
            return;
        }
        self.policy.observe(duration_ms);
        if self.latencies_ms.len() >= self.cfg.window_size {
            self.latencies_ms.pop_front();
        }
        self.latencies_ms.push_back(duration_ms);
        if self.baseline_p95_ms.is_none()
            && self.latencies_ms.len() >= self.cfg.min_samples_for_baseline
        {
            self.baseline_p95_ms = self.current_p95_ms();
        }
    }

    pub fn current_p95_ms(&self) -> Option<f64> {
        if self.latencies_ms.is_empty() {
            return None;
        }
        let mut sorted: Vec<f64> = self.latencies_ms.iter().copied().collect();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let idx = ((sorted.len() as f64 * 0.95).ceil() as usize)
            .saturating_sub(1)
            .min(sorted.len() - 1);
        Some(sorted[idx])
    }

    pub fn latency_ratio(&self) -> f64 {
        match (self.baseline_p95_ms, self.current_p95_ms()) {
            (Some(base), Some(cur)) if base > 0.0 => cur / base,
            _ => 1.0,
        }
    }

    // @provenance rule: rule_mw_aimd_three_gate
    pub fn step(&mut self, mut sample: ResourceSample) -> AimdDecision {
        let lat_ratio = self.latency_ratio();
        sample.target_workers = self.target_workers;
        sample.latency_ratio = lat_ratio;
        let emergency = sample.mem_ratio >= self.cfg.mem_shed || !sample.mem_ratio.is_finite();
        let proposal = if emergency {
            self.target_workers / 2
        } else {
            self.policy.decide(sample)
        };
        self.target_workers = proposal.clamp(self.cfg.min_workers, self.cfg.max_workers);
        let action = if emergency || proposal < sample.target_workers {
            self.shed_events += 1;
            AimdAction::Shed
        } else if self.target_workers > sample.target_workers {
            self.increase_events += 1;
            AimdAction::Increase
        } else {
            self.hold_events += 1;
            AimdAction::Hold
        };

        AimdDecision {
            action,
            target_workers: self.target_workers,
            mem_ratio: sample.mem_ratio,
            cpu_ratio: sample.cpu_ratio,
            latency_ratio: lat_ratio,
        }
    }
}

impl crate::Policy<ResourceSample> for Aimd {
    type Output = usize;
    type Feedback = f64;
    fn observe(&mut self, _: f64) {}
    fn decide(&mut self, s: ResourceSample) -> usize {
        let cfg = self.0;
        let target = s.target_workers;
        if s.latency_ratio >= cfg.lat_shed {
            target / 2
        } else if s.cpu_ratio > cfg.cpu_shed {
            target.saturating_sub(1)
        } else if s.growth_blocked
            || s.mem_ratio >= cfg.mem_hold
            || s.cpu_ratio >= cfg.cpu_hold
            || s.latency_ratio >= cfg.lat_hold
            || s.active_slots < target
        {
            target
        } else {
            target.saturating_add(1)
        }
    }
}

pub fn parse_cpu_list(spec: &str) -> Vec<usize> {
    let mut ids = BTreeSet::new();
    for part in spec.trim().split(',') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        if let Some((a, b)) = p.split_once('-') {
            if let (Ok(start), Ok(end)) = (a.trim().parse::<usize>(), b.trim().parse::<usize>()) {
                if start <= end && (end - start) < 4096 {
                    for id in start..=end {
                        ids.insert(id);
                    }
                }
            }
        } else if let Ok(id) = p.parse::<usize>() {
            ids.insert(id);
        }
    }
    ids.into_iter().collect()
}

pub fn allowed_cpu_ids() -> Vec<usize> {
    if let Ok(status) = fs::read_to_string("/proc/self/status") {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("Cpus_allowed_list:") {
                let ids = parse_cpu_list(rest);
                if !ids.is_empty() {
                    return ids;
                }
            }
        }
    }
    Vec::new()
}

pub fn allowed_cpu_count() -> usize {
    let ids = allowed_cpu_ids();
    if !ids.is_empty() {
        return ids.len();
    }
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
}

#[derive(Debug, Clone)]
pub struct LinuxCpuSampler {
    stat: Option<std::path::PathBuf>,
    capacity: f64,
    previous: Option<(std::time::Instant, u64)>,
}

impl Default for LinuxCpuSampler {
    fn default() -> Self {
        Self::new()
    }
}
impl LinuxCpuSampler {
    pub fn new() -> Self {
        let stat = fs::read_to_string("/proc/self/cgroup")
            .ok()
            .and_then(|text| {
                let group = text.lines().find_map(|l| l.strip_prefix("0::/"))?;

                if group.is_empty() || group.starts_with("user.slice/") {
                    return None;
                }
                Some(
                    std::path::Path::new("/sys/fs/cgroup")
                        .join(group)
                        .join("cpu.stat"),
                )
            })
            .filter(|path| path.is_file());
        let mut sampler = Self {
            stat,
            capacity: allowed_cpu_count() as f64,
            previous: None,
        };
        sampler.sample();
        sampler
    }

    fn usage_usec(&self) -> Option<u64> {
        if let Some(stat) = &self.stat {
            return fs::read_to_string(stat)
                .ok()?
                .lines()
                .find_map(|line| line.strip_prefix("usage_usec ")?.parse().ok());
        }
        let mut children = HashMap::<u32, Vec<u32>>::new();
        let mut ticks = HashMap::new();
        let mut root = None;
        for entry in fs::read_dir("/proc").ok()?.flatten() {
            let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
                continue;
            };
            let Ok(stat) = fs::read_to_string(entry.path().join("stat")) else {
                continue;
            };
            let Some((_, fields)) = stat.rsplit_once(')') else {
                continue;
            };
            let mut fields = fields.split_whitespace();
            let Some(parent) = fields.nth(1).and_then(|p| p.parse::<u32>().ok()) else {
                continue;
            };
            if pid == std::process::id() {
                root = Some(parent);
            }
            children.entry(parent).or_default().push(pid);

            ticks.insert(
                pid,
                fields
                    .skip(9)
                    .take(4)
                    .filter_map(|t| t.parse::<u64>().ok())
                    .sum::<u64>(),
            );
        }
        let mut pending = vec![root?];
        let mut total = 0;
        while let Some(pid) = pending.pop() {
            total += ticks.get(&pid)?;
            if let Some(ids) = children.remove(&pid) {
                pending.extend(ids);
            }
        }
        Some(total * 10_000)
    }

    pub fn sample(&mut self) -> f64 {
        let Some(usage) = self.usage_usec() else {
            return 0.0;
        };
        let now = std::time::Instant::now();
        let Some((then, prev)) = self.previous.replace((now, usage)) else {
            return 0.0;
        };
        let available = now.duration_since(then).as_secs_f64() * 1e6 * self.capacity;
        (usage.saturating_sub(prev) as f64 / available.max(1.0)).min(1.0)
    }
}

fn memory_ratio(root: &std::path::Path, membership: &str) -> Option<f64> {
    let group = membership.lines().find_map(|l| l.strip_prefix("0::/"))?;
    let dir = root.join(group);
    for path in dir.ancestors().take_while(|p| p.starts_with(root)) {
        let read = |name: &str| {
            fs::read_to_string(path.join(name))
                .ok()?
                .trim()
                .parse::<u64>()
                .ok()
        };
        if let (Some(current), Some(max @ 1..)) = (read("memory.current"), read("memory.max")) {
            return Some((current as f64 / max as f64).min(2.0));
        }
    }
    None
}
pub fn read_linux_memory_ratio() -> f64 {
    if let Some(ratio) = fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|group| memory_ratio(std::path::Path::new("/sys/fs/cgroup"), &group))
    {
        return ratio;
    }
    if let Ok(meminfo) = fs::read_to_string("/proc/meminfo") {
        let mut total_kb = 0.0;
        let mut avail_kb = 0.0;
        for line in meminfo.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                if let Some(val) = rest.split_whitespace().next() {
                    total_kb = val.parse::<f64>().unwrap_or(0.0);
                }
            } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
                if let Some(val) = rest.split_whitespace().next() {
                    avail_kb = val.parse::<f64>().unwrap_or(0.0);
                }
            }
        }
        if total_kb > 0.0 {
            return ((total_kb - avail_kb) / total_kb).clamp(0.0, 1.0);
        }
    }
    0.0
}

#[cfg(test)]
mod tests {
    use super::{parse_cpu_list, AimdAction, AimdConfig, AimdController, ResourceSample};

    #[test]
    fn envelope_bounds_hostile_policy() {
        struct Fixed(usize);
        impl crate::Policy<ResourceSample> for Fixed {
            type Output = usize;
            type Feedback = f64;
            fn observe(&mut self, _: f64) {
                self.0 = 0;
            }
            fn decide(&mut self, _: ResourceSample) -> usize {
                self.0
            }
        }
        let mut ctrl =
            SafetyEnvelope::with_policy(AimdConfig::for_max_workers(8), Fixed(usize::MAX));
        assert_eq!(ctrl.step(ResourceSample::default()).target_workers, 8);
        assert_eq!(
            ctrl.step(ResourceSample {
                mem_ratio: 0.9,
                ..Default::default()
            })
            .target_workers,
            4
        );
        ctrl.record_latency_ms(10.);
        assert_eq!(ctrl.step(ResourceSample::default()).target_workers, 1);
    }

    #[test]
    fn nested_memory_limit_takes_precedence_over_host() {
        let dir = std::env::temp_dir().join(format!("mw-mem-{}", std::process::id()));
        let group = dir.join("bench");
        fs::create_dir_all(&group).unwrap();
        fs::write(group.join("memory.max"), "8589934592\n").unwrap();
        fs::write(group.join("memory.current"), "6442450944\n").unwrap();
        assert_eq!(memory_ratio(&dir, "0::/bench\n"), Some(0.75));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cpu_knee_holds_inclusive_band_and_sheds_one() {
        let mut ctrl = AimdController::new(AimdConfig::for_max_workers(8));
        for (cpu_ratio, expected) in [(0.86, 8), (0.94, 8), (0.941, 7), (1.0, 6), (0.859, 7)] {
            let d = ctrl.step(ResourceSample {
                cpu_ratio,
                mem_ratio: 0.2,
                active_slots: 8,
                ..Default::default()
            });
            assert_eq!(d.target_workers, expected);
        }
    }

    // @provenance verification: examples
    // @provenance rule: rule_mw_aimd_three_gate
    #[test]
    fn aimd_sheds_holds_and_recovers_cleanly() {
        let mut ctrl = AimdController::new(AimdConfig {
            initial_workers: 16,
            ..AimdConfig::for_max_workers(16)
        });
        assert_eq!(ctrl.target_workers(), 16);

        let d1 = ctrl.step(ResourceSample {
            mem_ratio: 0.80,
            cpu_ratio: 0.50,
            active_slots: 16,
            ..Default::default()
        });
        assert_eq!(d1.action, AimdAction::Shed);
        assert_eq!(d1.target_workers, 8);

        let d2 = ctrl.step(ResourceSample {
            mem_ratio: 0.70,
            cpu_ratio: 0.50,
            active_slots: 8,
            ..Default::default()
        });
        assert_eq!(d2.action, AimdAction::Hold);
        assert_eq!(d2.target_workers, 8);

        let d3 = ctrl.step(ResourceSample {
            mem_ratio: 0.50,
            cpu_ratio: 0.60,
            active_slots: 8,
            ..Default::default()
        });
        assert_eq!(d3.action, AimdAction::Increase);
        assert_eq!(d3.target_workers, 9);

        let d4 = ctrl.step(ResourceSample {
            mem_ratio: 0.40,
            cpu_ratio: 0.30,
            active_slots: 3,
            ..Default::default()
        });
        assert_eq!(d4.action, AimdAction::Hold);
        assert_eq!(d4.target_workers, 9);
    }

    // @provenance verification: examples
    // @provenance rule: rule_mw_aimd_three_gate
    #[test]
    fn aimd_latency_spike_triggers_shed_without_below_min() {
        let mut ctrl = AimdController::new(AimdConfig {
            initial_workers: 4,
            ..AimdConfig::for_max_workers(8)
        });
        for _ in 0..4 {
            ctrl.record_latency_ms(100.0);
        }
        assert!((ctrl.latency_ratio() - 1.0).abs() < 1e-6);

        ctrl.record_latency_ms(300.0);
        let d1 = ctrl.step(ResourceSample {
            mem_ratio: 0.30,
            cpu_ratio: 0.40,
            active_slots: 4,
            ..Default::default()
        });
        assert_eq!(d1.action, AimdAction::Shed);
        assert_eq!(d1.target_workers, 2);

        let d2 = ctrl.step(ResourceSample {
            mem_ratio: 0.90,
            cpu_ratio: 0.95,
            active_slots: 2,
            ..Default::default()
        });
        assert_eq!(d2.target_workers, 1);
        let d3 = ctrl.step(ResourceSample {
            mem_ratio: 0.95,
            cpu_ratio: 0.99,
            active_slots: 1,
            ..Default::default()
        });
        assert_eq!(d3.target_workers, 1);
    }

    #[test]
    fn parse_cpu_list_handles_ranges_and_singles() {
        assert_eq!(parse_cpu_list("0-1\n"), vec![0, 1]);
        assert_eq!(parse_cpu_list("0,2,4-6"), vec![0, 2, 4, 5, 6]);
        assert_eq!(parse_cpu_list(""), Vec::<usize>::new());
    }

    #[test]
    fn aimd_zero_min_workers_still_floors_at_one() {
        let mut ctrl = AimdController::new(AimdConfig {
            min_workers: 0,
            max_workers: 4,
            initial_workers: 2,
            ..AimdConfig::for_max_workers(4)
        });
        for _ in 0..4 {
            let d = ctrl.step(ResourceSample {
                mem_ratio: 0.99,
                cpu_ratio: 0.99,
                active_slots: 1,
                ..Default::default()
            });
            assert!(d.target_workers >= 1);
        }
        assert_eq!(ctrl.target_workers(), 1);
    }
}
