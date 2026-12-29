//! Pure deterministic AIMD 3-gate admission controller for Millwright CI runners.
//!
//! Calibrated for constrained GitHub Actions Linux runners (2 vCPU / 8 GiB and 4 vCPU / 16 GiB)
//! per `docs/research/github-runner-optimizations.md`:
//! - Memory gate: hold >= 0.65, multiplicative shed >= 0.78
//! - CPU gate: hold >= 0.86, shed one above 0.94
//! - Latency gate (p95 / baseline_p95): hold >= 1.8, multiplicative shed >= 2.5
//! - Additive increase (+1) only when all 3 gates are green and slots are saturated.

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

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResourceSample {
    /// Current cgroup or host memory utilization ratio in `[0.0, 1.0+]`.
    pub mem_ratio: f64,
    /// Current CPU utilization ratio in `[0.0, 1.0+]`.
    pub cpu_ratio: f64,
    /// Number of currently active worker slots.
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
pub struct AimdController {
    cfg: AimdConfig,
    target_workers: usize,
    baseline_p95_ms: Option<f64>,
    latencies_ms: VecDeque<f64>,
    pub shed_events: u64,
    pub increase_events: u64,
    pub hold_events: u64,
}

impl AimdController {
    pub fn new(mut cfg: AimdConfig) -> Self {
        cfg.min_workers = cfg.min_workers.max(1);
        cfg.max_workers = cfg.max_workers.max(cfg.min_workers);
        let target = cfg.initial_workers.clamp(cfg.min_workers, cfg.max_workers);
        Self {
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
    pub fn step(&mut self, sample: ResourceSample) -> AimdDecision {
        let lat_ratio = self.latency_ratio();
        let emergency = sample.mem_ratio >= self.cfg.mem_shed || lat_ratio >= self.cfg.lat_shed;
        let must_hold = sample.mem_ratio >= self.cfg.mem_hold
            || sample.cpu_ratio >= self.cfg.cpu_hold
            || lat_ratio >= self.cfg.lat_hold;

        let action = if emergency || sample.cpu_ratio > self.cfg.cpu_shed {
            let reduced = if emergency {
                self.target_workers / 2
            } else {
                self.target_workers - 1
            };
            self.target_workers = reduced.max(self.cfg.min_workers);
            self.shed_events += 1;
            AimdAction::Shed
        } else if must_hold {
            self.hold_events += 1;
            AimdAction::Hold
        } else if sample.active_slots >= self.target_workers
            && self.target_workers < self.cfg.max_workers
        {
            self.target_workers = (self.target_workers + 1).min(self.cfg.max_workers);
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

/// Parse a Linux CPU list string like `"0-1"`, `"0,2,4-7"` into sorted CPU IDs.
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

/// Read the CPU IDs allowed for this process from `/proc/self/status` (`Cpus_allowed_list`),
/// respecting `taskset` and Linux cpuset cgroups.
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

/// Use the workload cgroup, never the host-wide root counters. Otherwise
/// count the coordinator (our parent) and its Chromium/worker descendants.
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
                // Desktop user slices can include unrelated shells and builds.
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
            // Fields 14..17 include CPU of reaped children. Linux USER_HZ is 100 on x86/arm.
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

/// Read current Linux cgroup v2 memory ratio (`memory.current / memory.max`), falling back
/// to `/proc/meminfo` (`(MemTotal - MemAvailable) / MemTotal`).
pub fn read_linux_memory_ratio() -> f64 {
    if let (Ok(cur_s), Ok(max_s)) = (
        fs::read_to_string("/sys/fs/cgroup/memory.current"),
        fs::read_to_string("/sys/fs/cgroup/memory.max"),
    ) {
        let max_t = max_s.trim();
        if max_t != "max" {
            if let (Ok(cur), Ok(max)) = (cur_s.trim().parse::<f64>(), max_t.parse::<f64>()) {
                if max > 0.0 {
                    return (cur / max).clamp(0.0, 2.0);
                }
            }
        }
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
    use super::*;

    #[test]
    fn cpu_knee_holds_inclusive_band_and_sheds_one() {
        let mut ctrl = AimdController::new(AimdConfig::for_max_workers(8));
        for (cpu_ratio, expected) in [(0.86, 8), (0.94, 8), (0.941, 7), (1.0, 6), (0.859, 7)] {
            let d = ctrl.step(ResourceSample {
                cpu_ratio,
                mem_ratio: 0.2,
                active_slots: 8,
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

        // Memory pressure >= 78% -> multiplicative decrease 16 -> 8
        let d1 = ctrl.step(ResourceSample {
            mem_ratio: 0.80,
            cpu_ratio: 0.50,
            active_slots: 16,
        });
        assert_eq!(d1.action, AimdAction::Shed);
        assert_eq!(d1.target_workers, 8);

        // Memory in hold band [65%, 78%) -> holds at 8
        let d2 = ctrl.step(ResourceSample {
            mem_ratio: 0.70,
            cpu_ratio: 0.50,
            active_slots: 8,
        });
        assert_eq!(d2.action, AimdAction::Hold);
        assert_eq!(d2.target_workers, 8);

        // All gates green & saturated -> additive increase 8 -> 9
        let d3 = ctrl.step(ResourceSample {
            mem_ratio: 0.50,
            cpu_ratio: 0.60,
            active_slots: 8,
        });
        assert_eq!(d3.action, AimdAction::Increase);
        assert_eq!(d3.target_workers, 9);

        // Idle slots (< target) -> holds instead of inflating unnecessarily
        let d4 = ctrl.step(ResourceSample {
            mem_ratio: 0.40,
            cpu_ratio: 0.30,
            active_slots: 3,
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

        // Spike p95 to 300ms (3.0x baseline >= 2.5x shed gate)
        ctrl.record_latency_ms(300.0);
        let d1 = ctrl.step(ResourceSample {
            mem_ratio: 0.30,
            cpu_ratio: 0.40,
            active_slots: 4,
        });
        assert_eq!(d1.action, AimdAction::Shed);
        assert_eq!(d1.target_workers, 2);

        // Repeated sheds floor cleanly at min_workers = 1
        let d2 = ctrl.step(ResourceSample {
            mem_ratio: 0.90,
            cpu_ratio: 0.95,
            active_slots: 2,
        });
        assert_eq!(d2.target_workers, 1);
        let d3 = ctrl.step(ResourceSample {
            mem_ratio: 0.95,
            cpu_ratio: 0.99,
            active_slots: 1,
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
            });
            assert!(d.target_workers >= 1);
        }
        assert_eq!(ctrl.target_workers(), 1);
    }
}
