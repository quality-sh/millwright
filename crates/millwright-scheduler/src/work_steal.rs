use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupSpec {
    pub key: String,
    pub worker_hash: String,
    pub estimated_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GroupStatus {
    Pending,
    Leased {
        runner_id: String,
        lease_id: u64,
        claimed_at_ms: u64,
        expires_at_ms: u64,
    },
    Completed {
        runner_id: String,
        lease_id: u64,
        duration_ms: u64,
        failed_count: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupEntry {
    pub key: String,
    pub worker_hash: String,
    pub estimated_ms: u64,
    pub attempts: u32,
    pub status: GroupStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimDecision {
    Run {
        group_key: String,
        lease_id: u64,
        estimated_ms: u64,
        attempts: u32,
    },
    Wait {
        retry_after_ms: u64,
    },
    Done,
    Stop {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompleteResult {
    pub accepted: bool,
    pub stop: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunnerStats {
    pub claimed: u64,
    pub completed: u64,
    pub failed_tests: u64,
    pub total_duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunSnapshot {
    pub total: usize,
    pub pending: usize,
    pub leased: usize,
    pub completed: usize,
    pub reclaimed: u64,
    pub stale_rejected: u64,
    pub total_failures: u64,
    pub max_failures: u64,
    pub stopped: bool,
    pub runners: BTreeMap<String, RunnerStats>,
}

#[derive(Debug, Clone)]
pub struct RunState {
    pub groups: BTreeMap<String, GroupEntry>,
    pub max_failures: u64,
    pub total_failures: u64,
    pub stopped: bool,
    pub stop_reason: Option<String>,
    pub reclaimed_count: u64,
    pub stale_rejected_count: u64,
    pub created_at_ms: u64,
    pub runners: BTreeMap<String, RunnerStats>,
}

impl RunState {
    fn new(max_failures: u64, now_ms: u64) -> Self {
        Self {
            groups: BTreeMap::new(),
            max_failures,
            total_failures: 0,
            stopped: false,
            stop_reason: None,
            reclaimed_count: 0,
            stale_rejected_count: 0,
            created_at_ms: now_ms,
            runners: BTreeMap::new(),
        }
    }

    // @provenance rule: rule_mw_ws_global_max_failures
    fn record_failures_and_check_stop(&mut self, failed_count: u64) {
        self.total_failures = self.total_failures.saturating_add(failed_count);
        if self.max_failures > 0 && self.total_failures >= self.max_failures {
            self.stopped = true;
            self.stop_reason = Some("max_failures".to_string());
        }
    }
}

#[derive(Debug, Clone)]
pub struct WorkStealCoordinator {
    pub lease_ttl_ms: u64,
    pub next_lease_id: u64,
    pub runs: BTreeMap<String, RunState>,
    pub history_ms: BTreeMap<String, u64>,
}

impl WorkStealCoordinator {
    pub fn new(lease_ttl_ms: u64) -> Self {
        Self {
            lease_ttl_ms: lease_ttl_ms.max(100),
            next_lease_id: 1,
            runs: BTreeMap::new(),
            history_ms: BTreeMap::new(),
        }
    }

    pub fn load_history(&mut self, history: BTreeMap<String, u64>) {
        for (k, v) in history {
            if v > 0 {
                self.history_ms.insert(k, v);
            }
        }
    }

    pub fn register_groups(
        &mut self,
        run_id: &str,
        specs: &[GroupSpec],
        max_failures: u64,
        now_ms: u64,
    ) -> RunSnapshot {
        let run = self
            .runs
            .entry(run_id.to_string())
            .or_insert_with(|| RunState::new(max_failures, now_ms));

        if max_failures > 0 && (run.max_failures == 0 || max_failures < run.max_failures) {
            run.max_failures = max_failures;
        }

        for spec in specs {
            if run.groups.contains_key(&spec.key) {
                continue;
            }
            let est = self
                .history_ms
                .get(&spec.key)
                .copied()
                .unwrap_or_else(|| spec.estimated_ms.max(1));
            run.groups.insert(
                spec.key.clone(),
                GroupEntry {
                    key: spec.key.clone(),
                    worker_hash: spec.worker_hash.clone(),
                    estimated_ms: est,
                    attempts: 0,
                    status: GroupStatus::Pending,
                },
            );
        }

        self.snapshot_run(run_id, now_ms)
    }

    fn reclaim_expired(run: &mut RunState, now_ms: u64) {
        for entry in run.groups.values_mut() {
            if let GroupStatus::Leased { expires_at_ms, .. } = entry.status {
                if now_ms >= expires_at_ms {
                    entry.status = GroupStatus::Pending;
                    run.reclaimed_count += 1;
                }
            }
        }
    }

    // @provenance rule: rule_mw_ws_lpt_claim
    pub fn claim(
        &mut self,
        run_id: &str,
        runner_id: &str,
        preferred_hashes: &[String],
        wait_for_reclaim: bool,
        now_ms: u64,
    ) -> ClaimDecision {
        self.claim_with(
            run_id,
            runner_id,
            preferred_hashes,
            wait_for_reclaim,
            now_ms,
            &mut crate::Lpt,
        )
    }

    pub fn claim_with<P, Score: Ord>(
        &mut self,
        run_id: &str,
        runner_id: &str,
        preferred_hashes: &[String],
        wait_for_reclaim: bool,
        now_ms: u64,
        policy: &mut P,
    ) -> ClaimDecision
    where
        P: for<'a> crate::Policy<crate::GroupPriority<'a>, Output = Score>,
    {
        let Some(run) = self.runs.get_mut(run_id) else {
            return ClaimDecision::Done;
        };

        Self::reclaim_expired(run, now_ms);

        if run.stopped {
            return ClaimDecision::Stop {
                reason: run
                    .stop_reason
                    .clone()
                    .unwrap_or_else(|| "stopped".to_string()),
            };
        }

        let mut max_est: u64 = 0;
        let mut has_pending = false;
        let mut has_leased = false;
        for entry in run.groups.values() {
            match entry.status {
                GroupStatus::Pending => {
                    has_pending = true;
                    if entry.estimated_ms > max_est {
                        max_est = entry.estimated_ms;
                    }
                }
                GroupStatus::Leased { .. } => {
                    has_leased = true;
                }
                GroupStatus::Completed { .. } => {}
            }
        }

        if !has_pending {
            if wait_for_reclaim && has_leased {
                let mut soonest = u64::MAX;
                for entry in run.groups.values() {
                    if let GroupStatus::Leased { expires_at_ms, .. } = entry.status {
                        soonest = soonest.min(expires_at_ms.saturating_sub(now_ms));
                    }
                }
                let retry_after_ms = soonest.clamp(50, 1000);
                return ClaimDecision::Wait { retry_after_ms };
            }
            return ClaimDecision::Done;
        }

        let pref_set: BTreeSet<&str> = preferred_hashes.iter().map(String::as_str).collect();

        let (_, std::cmp::Reverse(key)) = run
            .groups
            .values()
            .filter(|e| matches!(e.status, GroupStatus::Pending))
            .map(|e| {
                (
                    policy.decide(crate::GroupPriority {
                        group_key: &e.key,
                        worker_hash: &e.worker_hash,
                        runner_id,
                        attempts: e.attempts,
                        estimated_ms: e.estimated_ms,
                        longest_ms: max_est,
                        preferred: pref_set.contains(e.worker_hash.as_str()),
                    }),
                    std::cmp::Reverse(&e.key),
                )
            })
            .max()
            .expect("has_pending guarantees at least one candidate");
        let chosen_key = key.clone();
        let lease_id = self.next_lease_id;
        self.next_lease_id += 1;

        let entry = run.groups.get_mut(&chosen_key).expect("chosen key exists");
        entry.attempts += 1;
        entry.status = GroupStatus::Leased {
            runner_id: runner_id.to_string(),
            lease_id,
            claimed_at_ms: now_ms,
            expires_at_ms: now_ms.saturating_add(self.lease_ttl_ms),
        };
        let estimated_ms = entry.estimated_ms;
        let attempts = entry.attempts;

        run.runners
            .entry(runner_id.to_string())
            .or_default()
            .claimed += 1;

        ClaimDecision::Run {
            group_key: chosen_key,
            lease_id,
            estimated_ms,
            attempts,
        }
    }

    pub fn heartbeat(
        &mut self,
        run_id: &str,
        runner_id: &str,
        lease_ids: &[u64],
        now_ms: u64,
    ) -> (usize, bool) {
        let Some(run) = self.runs.get_mut(run_id) else {
            return (0, false);
        };
        Self::reclaim_expired(run, now_ms);

        let id_set: BTreeSet<u64> = lease_ids.iter().copied().collect();
        let mut renewed = 0;
        for entry in run.groups.values_mut() {
            if let GroupStatus::Leased {
                runner_id: holder,
                lease_id,
                expires_at_ms,
                ..
            } = &mut entry.status
            {
                if holder == runner_id && id_set.contains(lease_id) {
                    *expires_at_ms = now_ms.saturating_add(self.lease_ttl_ms);
                    renewed += 1;
                }
            }
        }
        (renewed, run.stopped)
    }

    pub fn release(
        &mut self,
        run_id: &str,
        runner_id: &str,
        lease_id: u64,
        group_key: &str,
        now_ms: u64,
    ) -> bool {
        let Some(run) = self.runs.get_mut(run_id) else {
            return false;
        };
        Self::reclaim_expired(run, now_ms);
        if let Some(entry) = run.groups.get_mut(group_key) {
            if matches!(&entry.status, GroupStatus::Leased { runner_id: holder, lease_id: id, .. }
                if holder == runner_id && *id == lease_id)
            {
                entry.status = GroupStatus::Pending;
                return true;
            }
        }
        run.stale_rejected_count += 1;
        false
    }

    // @provenance rule: rule_mw_ws_lease_fencing
    #[expect(
        clippy::too_many_arguments,
        reason = "preserve the scheduler completion API"
    )]
    pub fn complete(
        &mut self,
        run_id: &str,
        runner_id: &str,
        lease_id: u64,
        group_key: &str,
        duration_ms: u64,
        failed_count: u64,
        now_ms: u64,
    ) -> CompleteResult {
        self.complete_with(
            run_id,
            runner_id,
            lease_id,
            group_key,
            duration_ms,
            failed_count,
            now_ms,
            &mut crate::Lpt,
        )
    }
    #[expect(
        clippy::too_many_arguments,
        reason = "preserve the scheduler completion API"
    )]
    pub fn complete_with<P>(
        &mut self,
        run_id: &str,
        runner_id: &str,
        lease_id: u64,
        group_key: &str,
        duration_ms: u64,
        failed_count: u64,
        now_ms: u64,
        policy: &mut P,
    ) -> CompleteResult
    where
        P: for<'a> crate::Policy<crate::GroupPriority<'a>, Feedback = crate::GroupFeedback<'a>>,
    {
        let Some(run) = self.runs.get_mut(run_id) else {
            return CompleteResult {
                accepted: false,
                stop: false,
                reason: Some("unknown_run".to_string()),
            };
        };

        Self::reclaim_expired(run, now_ms);

        let Some(entry) = run.groups.get_mut(group_key) else {
            run.stale_rejected_count += 1;
            return CompleteResult {
                accepted: false,
                stop: run.stopped,
                reason: Some("unknown_group".to_string()),
            };
        };

        match &entry.status {
            GroupStatus::Leased {
                runner_id: holder,
                lease_id: active_lease,
                ..
            } if holder == runner_id && *active_lease == lease_id => {
                let dur = duration_ms.max(1);
                entry.status = GroupStatus::Completed {
                    runner_id: runner_id.to_string(),
                    lease_id,
                    duration_ms: dur,
                    failed_count,
                };

                let mut estimate = dur;
                policy.observe(crate::GroupFeedback {
                    group_key,
                    runner_id,
                    duration_ms: dur,
                    failed_count,
                    previous_ms: self.history_ms.get(group_key).copied(),
                    estimate_ms: &mut estimate,
                });
                self.history_ms
                    .insert(group_key.to_string(), estimate.max(1));

                run.record_failures_and_check_stop(failed_count);
                let stats = run.runners.entry(runner_id.to_string()).or_default();
                stats.completed += 1;
                stats.failed_tests = stats.failed_tests.saturating_add(failed_count);
                stats.total_duration_ms = stats.total_duration_ms.saturating_add(dur);

                CompleteResult {
                    accepted: true,
                    stop: run.stopped,
                    reason: None,
                }
            }
            _ => {
                run.stale_rejected_count += 1;
                CompleteResult {
                    accepted: false,
                    stop: run.stopped,
                    reason: Some("stale_or_unowned_lease".to_string()),
                }
            }
        }
    }

    pub fn snapshot_run(&mut self, run_id: &str, now_ms: u64) -> RunSnapshot {
        let Some(run) = self.runs.get_mut(run_id) else {
            return RunSnapshot {
                total: 0,
                pending: 0,
                leased: 0,
                completed: 0,
                reclaimed: 0,
                stale_rejected: 0,
                total_failures: 0,
                max_failures: 0,
                stopped: false,
                runners: BTreeMap::new(),
            };
        };
        Self::reclaim_expired(run, now_ms);

        let mut pending = 0;
        let mut leased = 0;
        let mut completed = 0;
        for entry in run.groups.values() {
            match entry.status {
                GroupStatus::Pending => pending += 1,
                GroupStatus::Leased { .. } => leased += 1,
                GroupStatus::Completed { .. } => completed += 1,
            }
        }
        RunSnapshot {
            total: run.groups.len(),
            pending,
            leased,
            completed,
            reclaimed: run.reclaimed_count,
            stale_rejected: run.stale_rejected_count,
            total_failures: run.total_failures,
            max_failures: run.max_failures,
            stopped: run.stopped,
            runners: run.runners.clone(),
        }
    }

    pub fn check_invariants(&self) -> Result<(), String> {
        let mut active_lease_ids = BTreeSet::new();
        for (run_id, run) in &self.runs {
            let mut count = 0usize;
            for (key, entry) in &run.groups {
                if key != &entry.key {
                    return Err(format!("run {run_id}: key mismatch {key} != {}", entry.key));
                }
                count += 1;
                match &entry.status {
                    GroupStatus::Pending => {}
                    GroupStatus::Leased { lease_id, .. } => {
                        if *lease_id == 0 || *lease_id >= self.next_lease_id {
                            return Err(format!(
                                "WS-INV-2 run {run_id}: invalid lease_id {lease_id}"
                            ));
                        }
                        if !active_lease_ids.insert(*lease_id) {
                            return Err(format!(
                                "WS-INV-1/2 run {run_id}: duplicate active lease_id {lease_id}"
                            ));
                        }
                    }
                    GroupStatus::Completed { lease_id, .. } => {
                        if *lease_id == 0 || *lease_id >= self.next_lease_id {
                            return Err(format!(
                                "WS-INV-2 run {run_id}: invalid completed lease_id {lease_id}"
                            ));
                        }
                    }
                }
            }
            if count != run.groups.len() {
                return Err(format!("WS-INV-3 run {run_id}: partition count mismatch"));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{ClaimDecision, GroupSpec, WorkStealCoordinator};

    // @provenance verification: examples
    // @provenance rule: rule_mw_ws_lease_fencing
    #[test]
    fn only_live_completions_train_policy_and_zero_is_floored() {
        struct Hostile(usize);
        impl<'a> crate::Policy<crate::GroupPriority<'a>> for Hostile {
            type Output = ();
            type Feedback = crate::GroupFeedback<'a>;
            fn decide(&mut self, _: crate::GroupPriority<'a>) {}
            fn observe(&mut self, f: Self::Feedback) {
                self.0 += 1;
                *f.estimate_ms = 0;
            }
        }
        let mut c = WorkStealCoordinator::new(1000);
        let mut policy = Hostile(0);
        c.register_groups(
            "r",
            &[GroupSpec {
                key: "g".into(),
                worker_hash: String::new(),
                estimated_ms: 50,
            }],
            0,
            0,
        );
        let ClaimDecision::Run { lease_id: old, .. } = c.claim("r", "a", &[], false, 1) else {
            panic!()
        };
        let ClaimDecision::Run { lease_id: new, .. } = c.claim("r", "a", &[], false, 2000) else {
            panic!()
        };
        for (who, id, key) in [("a", old, "g"), ("b", new, "g"), ("a", new, "bad")] {
            assert!(
                !c.complete_with("r", who, id, key, 10, 0, 2001, &mut policy)
                    .accepted
            );
        }
        assert_eq!(policy.0, 0);
        assert!(c.history_ms.is_empty());
        for accepted in [true, false] {
            assert_eq!(
                c.complete_with("r", "a", new, "g", 10, 0, 2002, &mut policy)
                    .accepted,
                accepted
            );
        }
        assert_eq!(policy.0, 1);
        assert_eq!(c.history_ms["g"], 1);
    }
    struct XorShift64(u64);
    impl XorShift64 {
        fn next(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            x
        }
        fn range(&mut self, n: usize) -> usize {
            (self.next() as usize) % n
        }
    }

    // @provenance verification: examples
    // @provenance rule: rule_mw_ws_lease_fencing
    #[test]
    fn missing_local_group_is_released_not_completed() {
        let mut coord = WorkStealCoordinator::new(1000);
        let specs = [GroupSpec {
            key: "missing".into(),
            worker_hash: "h".into(),
            estimated_ms: 500,
        }];
        coord.register_groups("run", &specs, 0, 0);
        let ClaimDecision::Run { lease_id, .. } = coord.claim("run", "old", &[], false, 1) else {
            panic!()
        };
        assert!(!coord.release("run", "other", lease_id, "missing", 2));
        assert!(coord.release("run", "old", lease_id, "missing", 3));
        let snapshot = coord.snapshot_run("run", 4);
        assert_eq!((snapshot.pending, snapshot.completed), (1, 0));
        assert!(matches!(
            coord.claim("run", "new", &[], false, 5),
            ClaimDecision::Run { .. }
        ));
        assert!(!coord.release("run", "old", lease_id, "missing", 6));
        assert!(
            !coord
                .complete("run", "old", lease_id, "missing", 1, 0, 7)
                .accepted
        );
    }

    // @provenance verification: examples
    // @provenance rule: rule_mw_ws_lpt_claim
    #[test]
    fn lpt_ordering_and_affinity_and_idempotent_register() {
        let mut coord = WorkStealCoordinator::new(5_000);
        let specs = vec![
            GroupSpec {
                key: "fast-a".into(),
                worker_hash: "h1".into(),
                estimated_ms: 500,
            },
            GroupSpec {
                key: "slow-a".into(),
                worker_hash: "h2".into(),
                estimated_ms: 8_000,
            },
            GroupSpec {
                key: "slow-b".into(),
                worker_hash: "h1".into(),
                estimated_ms: 7_500,
            },
        ];

        let s1 = coord.register_groups("run-1", &specs, 0, 1000);
        let s2 = coord.register_groups("run-1", &specs, 0, 1005);
        assert_eq!(s1.total, 3);
        assert_eq!(s2.total, 3);

        let d1 = coord.claim("run-1", "r1", &["h1".into()], false, 1010);
        assert!(matches!(d1, ClaimDecision::Run { ref group_key, .. } if group_key == "slow-b"));

        let d2 = coord.claim("run-1", "r2", &[], false, 1011);
        assert!(matches!(d2, ClaimDecision::Run { ref group_key, .. } if group_key == "slow-a"));

        let d3 = coord.claim("run-1", "r3", &[], false, 1012);
        assert!(matches!(d3, ClaimDecision::Run { ref group_key, .. } if group_key == "fast-a"));

        assert_eq!(
            coord.claim("run-1", "r4", &[], false, 1013),
            ClaimDecision::Done
        );

        assert!(matches!(
            coord.claim("run-1", "r4", &[], true, 1013),
            ClaimDecision::Wait { .. }
        ));
        coord.check_invariants().unwrap();
    }

    // @provenance verification: examples
    // @provenance rule: rule_mw_ws_lease_fencing
    #[test]
    fn lease_expiry_reclaim_and_stale_completion_fencing() {
        let mut coord = WorkStealCoordinator::new(1_000);
        let specs = vec![GroupSpec {
            key: "g1".into(),
            worker_hash: "h1".into(),
            estimated_ms: 2_000,
        }];
        coord.register_groups("run-x", &specs, 0, 0);

        let ClaimDecision::Run { lease_id: l1, .. } =
            coord.claim("run-x", "r-crashed", &[], false, 100)
        else {
            panic!("expected claim");
        };

        let (renewed, _) = coord.heartbeat("run-x", "r-crashed", &[l1], 900);
        assert_eq!(renewed, 1);
        assert_eq!(
            coord.claim("run-x", "r-healthy", &[], false, 1_500),
            ClaimDecision::Done
        );

        let ClaimDecision::Run {
            lease_id: l2,
            attempts,
            ..
        } = coord.claim("run-x", "r-healthy", &[], false, 2_000)
        else {
            panic!("expected stolen claim after expiry");
        };
        assert!(l2 > l1);
        assert_eq!(attempts, 2);

        let stale = coord.complete("run-x", "r-crashed", l1, "g1", 500, 1, 2_100);
        assert!(!stale.accepted);

        let ok = coord.complete("run-x", "r-healthy", l2, "g1", 1_800, 0, 2_200);
        assert!(ok.accepted);
        assert_eq!(coord.history_ms.get("g1"), Some(&1_800));
        let snap = coord.snapshot_run("run-x", 2_300);
        assert_eq!(snap.completed, 1);
        assert_eq!(snap.reclaimed, 1);
        assert_eq!(snap.stale_rejected, 1);
        assert_eq!(snap.total_failures, 0);
        coord.check_invariants().unwrap();
    }

    // @provenance verification: property
    // @provenance rule: rule_mw_ws_lpt_claim
    // @provenance rule: rule_mw_ws_lease_fencing
    // @provenance rule: rule_mw_ws_global_max_failures
    #[test]
    fn dst_500_seeds_work_steal_crashes_reclaims_and_max_failures() {
        let mut total_reclaimed = 0u64;
        let mut total_stale_rejected = 0u64;
        let mut total_completed = 0u64;

        for seed in 1..=500u64 {
            let mut rng = XorShift64(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15).wrapping_add(7));
            let ttl = 200 + (rng.range(4) as u64) * 100;
            let mut coord = WorkStealCoordinator::new(ttl);

            let n_groups = 4 + rng.range(10);
            let n_runners = 2 + rng.range(4);
            let max_failures = if seed % 5 == 0 { 2 } else { 0 };

            let specs: Vec<GroupSpec> = (0..n_groups)
                .map(|i| GroupSpec {
                    key: format!("spec-{i:02}"),
                    worker_hash: format!("h{}", i % 3),
                    estimated_ms: 100 + (rng.range(20) as u64) * 100,
                })
                .collect();

            let mut now = 1_000u64;

            for _ in 0..n_runners {
                coord.register_groups("dst", &specs, max_failures, now);
            }

            let mut inflight: Vec<(String, u64, String, u64, bool)> = Vec::new();
            let mut stale_queue: Vec<(String, u64, String)> = Vec::new();

            for _step in 0..300 {
                now += 25 + (rng.range(80) as u64);
                let action = rng.range(10);

                if action < 4 {
                    let r = format!("runner-{}", rng.range(n_runners));
                    let pref = vec![format!("h{}", rng.range(3))];
                    match coord.claim("dst", &r, &pref, true, now) {
                        ClaimDecision::Run {
                            group_key,
                            lease_id,
                            ..
                        } => {
                            let will_crash = rng.range(5) == 0;
                            let finish_at = now + 40 + (rng.range(300) as u64);
                            inflight.push((r, lease_id, group_key, finish_at, will_crash));
                        }
                        ClaimDecision::Done | ClaimDecision::Stop { .. } => {
                            if inflight.is_empty() {
                                break;
                            }
                        }
                        ClaimDecision::Wait { .. } => {}
                    }
                } else if action < 7 && !inflight.is_empty() {
                    let idx = rng.range(inflight.len());
                    let (r, lid, key, finish_at, will_crash) = inflight[idx].clone();
                    if will_crash {
                        inflight.remove(idx);
                        stale_queue.push((r, lid, key));
                    } else if now >= finish_at {
                        inflight.remove(idx);
                        let failed = if rng.range(7) == 0 { 1 } else { 0 };
                        coord.complete("dst", &r, lid, &key, 100, failed, now);
                    } else {
                        coord.heartbeat("dst", &r, &[lid], now);
                    }
                } else if !stale_queue.is_empty() {
                    let idx = rng.range(stale_queue.len());
                    let (r, lid, key) = stale_queue.remove(idx);

                    let _ = coord.complete("dst", &r, lid, &key, 999, 1, now + ttl);
                }

                coord.check_invariants().unwrap();
            }

            now += ttl * 2;
            for _ in 0..(n_groups * 3) {
                match coord.claim("dst", "runner-drain", &[], false, now) {
                    ClaimDecision::Run {
                        group_key,
                        lease_id,
                        ..
                    } => {
                        let res = coord.complete(
                            "dst",
                            "runner-drain",
                            lease_id,
                            &group_key,
                            50,
                            0,
                            now + 10,
                        );
                        assert!(res.accepted);
                    }
                    ClaimDecision::Done | ClaimDecision::Stop { .. } => break,
                    ClaimDecision::Wait { .. } => now += ttl,
                }
                coord.check_invariants().unwrap();
            }

            let snap = coord.snapshot_run("dst", now);
            assert_eq!(snap.total, n_groups);
            if !snap.stopped {
                assert_eq!(snap.completed, n_groups, "seed {seed}: lost work detected");
                assert_eq!(snap.pending, 0);
                assert_eq!(snap.leased, 0);
            } else {
                assert!(snap.total_failures >= max_failures && max_failures > 0);
            }
            total_reclaimed += snap.reclaimed;
            total_stale_rejected += snap.stale_rejected;
            total_completed += snap.completed as u64;
        }

        assert!(total_completed > 3_000);
        assert!(
            total_reclaimed > 100,
            "DST must exercise real lease reclaims"
        );
        assert!(
            total_stale_rejected > 100,
            "DST must exercise stale completion fencing"
        );
    }
}
