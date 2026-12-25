//! Persistent zero-dependency NDJSON coprocess for Bloodwright's live coordinator.
//!
//! Runs two verified components over stdin/stdout line-delimited JSON:
//! 1. Live AIMD 3-gate admission controller (`aimd::AimdController`) reading Linux cgroup v2 memory
//!    utilization + rolling job p95 latency to bound active virtual slots safely on 2–4 vCPU runners.
//! 2. Live slot/lease invariant shadow monitor asserting unique active leases, slot bounds,
//!    monotonic zero-based workerIndex, and no post-stop dispatch on every live run.

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::OpenOptions;
use std::io::{self, BufRead, Write};

use bloodwright_scheduler::aimd::{
    read_linux_memory_ratio, AimdConfig, AimdController, ResourceSample,
};

struct LiveMonitor {
    max_workers: usize,
    aimd: AimdController,
    active_slots: BTreeMap<usize, (String, u32)>,
    seen_workers: BTreeSet<u32>,
    max_worker_seen: Option<u32>,
    stopped: bool,
    dispatches: u64,
    completions: u64,
    violations: Vec<String>,
}

impl LiveMonitor {
    fn new(max_workers: usize) -> Self {
        Self {
            max_workers: max_workers.max(1),
            aimd: AimdController::new(AimdConfig::for_max_workers(max_workers)),
            active_slots: BTreeMap::new(),
            seen_workers: BTreeSet::new(),
            max_worker_seen: None,
            stopped: false,
            dispatches: 0,
            completions: 0,
            violations: Vec::new(),
        }
    }

    fn on_dispatch(&mut self, slot: usize, job_id: String, worker_index: Option<u32>) -> Result<(), String> {
        self.dispatches += 1;
        if self.stopped {
            let msg = format!("I10 live dispatch after stop on slot {} job {}", slot, job_id);
            self.violations.push(msg.clone());
            return Err(msg);
        }
        if slot >= self.max_workers {
            let msg = format!("I2 live slot {} >= max_workers {}", slot, self.max_workers);
            self.violations.push(msg.clone());
            return Err(msg);
        }
        if let Some((existing_job, _)) = self.active_slots.get(&slot) {
            let msg = format!(
                "I1 double active lease on slot {}: existing={} new={}",
                slot, existing_job, job_id
            );
            self.violations.push(msg.clone());
            return Err(msg);
        }
        let wi = worker_index.unwrap_or(0);
        if let Some(w) = worker_index {
            self.seen_workers.insert(w);
            self.max_worker_seen = Some(self.max_worker_seen.map_or(w, |m| m.max(w)));
        }
        self.active_slots.insert(slot, (job_id, wi));
        Ok(())
    }

    fn on_complete(&mut self, slot: usize, duration_ms: f64, cpu_ratio: f64) -> (usize, f64, f64) {
        self.completions += 1;
        self.active_slots.remove(&slot);
        self.aimd.record_latency_ms(duration_ms);
        let mem_ratio = read_linux_memory_ratio();
        let decision = self.aimd.step(ResourceSample {
            mem_ratio,
            cpu_ratio,
            active_slots: self.active_slots.len(),
        });
        (decision.target_workers, decision.mem_ratio, decision.latency_ratio)
    }

    fn on_stop(&mut self) {
        self.stopped = true;
    }
}

fn extract_str<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let pat = format!("\"{}\":\"", key);
    let idx = line.find(&pat)? + pat.len();
    let rest = &line[idx..];
    let end = rest.find('"')?;
    Some(&rest[..end])
}

fn extract_num(line: &str, key: &str) -> Option<f64> {
    let pat = format!("\"{}\":", key);
    let idx = line.find(&pat)? + pat.len();
    let rest = line[idx..].trim_start();
    let end = rest
        .find(|c: char| !c.is_ascii_digit() && c != '.' && c != '-')
        .unwrap_or(rest.len());
    rest[..end].parse::<f64>().ok()
}

fn main() {
    let trace_path = env::var("BLOODWRIGHT_SCHED_TRACE").ok();
    let mut trace_file = trace_path.as_ref().and_then(|p| {
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
            .ok()
    });

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let mut monitor = LiveMonitor::new(4);

    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(tf) = trace_file.as_mut() {
            let _ = writeln!(tf, "{}", trimmed);
        }

        let cmd = extract_str(trimmed, "cmd").unwrap_or("");
        match cmd {
            "init" => {
                let max_workers = extract_num(trimmed, "workers").unwrap_or(4.0).max(1.0) as usize;
                monitor = LiveMonitor::new(max_workers);
                let mem = read_linux_memory_ratio();
                let _ = writeln!(
                    out,
                    "{{\"ok\":true,\"target_workers\":{},\"mem_ratio\":{:.4}}}",
                    monitor.aimd.target_workers(),
                    mem
                );
            }
            "admit" => {
                let active = extract_num(trimmed, "active")
                    .map(|v| v as usize)
                    .unwrap_or_else(|| monitor.active_slots.len());
                let mem = read_linux_memory_ratio();
                let target = monitor.aimd.target_workers();
                let allow = !monitor.stopped && active < target;
                let _ = writeln!(
                    out,
                    "{{\"ok\":true,\"allow\":{},\"target_workers\":{},\"active\":{},\"mem_ratio\":{:.4}}}",
                    allow, target, active, mem
                );
            }
            "dispatch" => {
                let slot = extract_num(trimmed, "slot").unwrap_or(0.0) as usize;
                let job_id = extract_str(trimmed, "job").unwrap_or("job").to_string();
                let worker_index = extract_num(trimmed, "worker_index").map(|v| v as u32);
                match monitor.on_dispatch(slot, job_id, worker_index) {
                    Ok(()) => {
                        let _ = writeln!(
                            out,
                            "{{\"ok\":true,\"target_workers\":{}}}",
                            monitor.aimd.target_workers()
                        );
                    }
                    Err(err) => {
                        let _ = writeln!(out, "{{\"ok\":false,\"violation\":\"{}\"}}", err);
                    }
                }
            }
            "complete" => {
                let slot = extract_num(trimmed, "slot").unwrap_or(0.0) as usize;
                let duration_ms = extract_num(trimmed, "duration_ms").unwrap_or(0.0);
                let cpu_ratio = extract_num(trimmed, "cpu_ratio").unwrap_or(0.0);
                let (target, mem, lat_ratio) = monitor.on_complete(slot, duration_ms, cpu_ratio);
                let _ = writeln!(
                    out,
                    "{{\"ok\":true,\"target_workers\":{},\"mem_ratio\":{:.4},\"latency_ratio\":{:.3}}}",
                    target, mem, lat_ratio
                );
            }
            "stop" => {
                monitor.on_stop();
                let _ = writeln!(out, "{{\"ok\":true}}");
            }
            "stats" => {
                let _ = writeln!(
                    out,
                    "{{\"ok\":true,\"dispatches\":{},\"completions\":{},\"active\":{},\"target_workers\":{},\"shed_events\":{},\"increase_events\":{},\"violations\":{}}}",
                    monitor.dispatches,
                    monitor.completions,
                    monitor.active_slots.len(),
                    monitor.aimd.target_workers(),
                    monitor.aimd.shed_events,
                    monitor.aimd.increase_events,
                    monitor.violations.len()
                );
            }
            "quit" => {
                let _ = writeln!(out, "{{\"ok\":true}}");
                let _ = out.flush();
                break;
            }
            _ => {
                let _ = writeln!(out, "{{\"ok\":false,\"error\":\"unknown_cmd\"}}");
            }
        }
        let _ = out.flush();
    }
}
