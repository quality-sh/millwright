//! Pure deterministic scheduler state machine for Millwright.
//!
//! Grounds the core scheduling, lease-ownership, retry, serial-suite, worker-recycling,
//! `maxFailures`, teardown-exemption, and stale-completion invariants mined from
//! Microsoft Playwright v1.62.1 (`26a9e470a7b3c7822084b09fb7f13902c5f37b51`).

pub mod aimd;
pub mod work_steal;

use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub type TestId = u32;
pub type SlotId = usize;
pub type WorkerIndex = u32;
pub type WorkerHash = u32;
pub type ProjectId = u32;
pub type SerialGroupId = u32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum PhaseKind {
    Normal,
    Teardown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum RetryStrategy {
    /// Failed retriable tests append after remaining tests in the job (`dispatcher.ts:562`).
    Immediate,
    /// Failed retriable tests defer to isolated jobs that run only when all slots are idle (`dispatcher.ts:61,161`).
    Isolated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ExpectedStatus {
    Passed,
    Failed,
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum AttemptOutcome {
    Passed,
    Failed,
    TimedOut,
    Crashed,
    Interrupted,
    Skipped,
}

impl AttemptOutcome {
    /// Playwright `dispatcher.ts:358`: a result is a failure when status !== 'skipped' && status !== expectedStatus.
    pub fn is_unexpected_for(self, expected: ExpectedStatus) -> bool {
        !matches!(
            (self, expected),
            (AttemptOutcome::Skipped, _)
                | (AttemptOutcome::Passed, ExpectedStatus::Passed)
                | (AttemptOutcome::Failed, ExpectedStatus::Failed)
                | (AttemptOutcome::Interrupted, _)
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum StopReason {
    MaxFailures,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TestSpec {
    pub id: TestId,
    pub project_id: ProjectId,
    pub worker_hash: WorkerHash,
    pub retries: u32,
    pub expected_status: ExpectedStatus,
    pub serial_group: Option<SerialGroupId>,
    pub phase_kind: PhaseKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct LeaseToken {
    pub test_id: TestId,
    /// Zero-based retry index matching Playwright `test.results.length` (`dispatcher.ts:593`).
    pub attempt: u32,
    /// Monotonically increasing zero-based workerIndex (`workerHost.ts:29,48`).
    pub worker_index: WorkerIndex,
    /// Slot-bounded zero-based parallelIndex in `[0, workers - 1]` (`dispatcher.ts:136,213`).
    pub slot: SlotId,
    pub isolated_retry: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LiveWorker {
    pub worker_index: WorkerIndex,
    pub worker_hash: WorkerHash,
    pub project_id: ProjectId,
    pub did_fail: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct WorkerSlot {
    pub live_worker: Option<LiveWorker>,
    pub active_lease: Option<LeaseToken>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct QueuedEntry {
    pub test_id: TestId,
    pub isolated_retry: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TestRecord {
    pub spec: TestSpec,
    pub attempts_started: u32,
    pub results: Vec<(u32, WorkerIndex, AttemptOutcome)>,
    pub non_retriable: bool,
    pub counted_in_max_failures: bool,
}

impl TestRecord {
    pub fn has_exhausted_retries(&self) -> bool {
        self.results.len() as u32 > self.spec.retries
    }

    /// Mirrors `teleReceiver.ts:854` (`computeTestCaseOutcome`).
    pub fn is_unexpected_outcome(&self) -> bool {
        let mut expected = 0u32;
        let mut unexpected = 0u32;
        let mut skipped = 0u32;
        for &(_, _, outcome) in &self.results {
            if outcome == AttemptOutcome::Interrupted {
                continue;
            }
            if outcome == AttemptOutcome::Skipped {
                if self.spec.expected_status == ExpectedStatus::Skipped {
                    skipped += 1;
                }
                continue;
            }
            if !outcome.is_unexpected_for(self.spec.expected_status) {
                expected += 1;
            } else {
                unexpected += 1;
            }
        }
        unexpected > 0 && expected == 0 && skipped == 0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Mutant {
    None,
    DoubleLease,
    StaleCompletionMutatesState,
    DuplicateTerminalOutcome,
    RetryUnbounded,
    ReuseFailedWorker,
    DispatchAfterStop,
    IgnoreProjectLimit,
    BreakIsolatedRetryExclusivity,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SchedulerState {
    pub workers: usize,
    pub retry_strategy: RetryStrategy,
    pub max_failures: Option<u32>,
    pub phase_kind: PhaseKind,
    pub next_worker_index: WorkerIndex,
    pub slots: Vec<WorkerSlot>,
    pub project_worker_limits: BTreeMap<ProjectId, usize>,
    pub tests: BTreeMap<TestId, TestRecord>,
    pub queue: VecDeque<QueuedEntry>,
    pub isolated_queue: VecDeque<QueuedEntry>,
    pub terminal_log: Vec<(LeaseToken, AttemptOutcome)>,
    pub stopped_reason: Option<StopReason>,
    pub failed_test_count: u32,
    pub non_retriable_serial_groups: BTreeSet<SerialGroupId>,
    /// Tracks worker_index of every worker ever created so uniqueness can be asserted.
    pub created_workers: BTreeSet<WorkerIndex>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransitionEffect {
    Changed,
    NoOp,
}

impl SchedulerState {
    pub fn new(
        workers: usize,
        retry_strategy: RetryStrategy,
        max_failures: Option<u32>,
        project_worker_limits: BTreeMap<ProjectId, usize>,
        specs: Vec<TestSpec>,
    ) -> Self {
        assert!(workers >= 1, "workers must be >= 1");
        let mut tests = BTreeMap::new();
        let mut queue = VecDeque::new();
        for spec in specs {
            let id = spec.id;
            let is_normal = spec.phase_kind == PhaseKind::Normal;
            tests.insert(
                id,
                TestRecord {
                    spec,
                    attempts_started: 0,
                    results: Vec::new(),
                    non_retriable: false,
                    counted_in_max_failures: false,
                },
            );
            if is_normal {
                queue.push_back(QueuedEntry {
                    test_id: id,
                    isolated_retry: false,
                });
            }
        }
        Self {
            workers,
            retry_strategy,
            max_failures,
            phase_kind: PhaseKind::Normal,
            next_worker_index: 0, // Zero-based workerIndex (workerHost.ts:29,48)
            slots: vec![WorkerSlot::default(); workers],
            project_worker_limits,
            tests,
            queue,
            isolated_queue: VecDeque::new(),
            terminal_log: Vec::new(),
            stopped_reason: None,
            failed_test_count: 0,
            non_retriable_serial_groups: BTreeSet::new(),
            created_workers: BTreeSet::new(),
        }
    }

    pub fn is_dispatch_blocked(&self) -> bool {
        match self.stopped_reason {
            None => false,
            Some(StopReason::Cancelled) => true,
            // Teardown phases are exempt from maxFailures (`tasks.ts:400`).
            Some(StopReason::MaxFailures) => self.phase_kind == PhaseKind::Normal,
        }
    }

    pub fn active_count(&self) -> usize {
        self.slots
            .iter()
            .filter(|s| s.active_lease.is_some())
            .count()
    }

    pub fn active_count_for_project(&self, project_id: ProjectId) -> usize {
        self.slots
            .iter()
            .filter_map(|s| s.active_lease)
            .filter(|lease| self.tests[&lease.test_id].spec.project_id == project_id)
            .count()
    }

    pub fn is_test_active(&self, test_id: TestId) -> bool {
        self.slots
            .iter()
            .any(|s| s.active_lease.is_some_and(|l| l.test_id == test_id))
    }

    pub fn can_accept_project(&self, project_id: ProjectId, mutant: Mutant) -> bool {
        if mutant == Mutant::IgnoreProjectLimit {
            return true;
        }
        match self.project_worker_limits.get(&project_id) {
            Some(&limit) => self.active_count_for_project(project_id) < limit,
            None => true,
        }
    }

    /// Pick the best idle slot for a given `worker_hash`, preferring a live compatible worker
    /// (`dispatcher.ts:92`).
    pub fn pick_slot_for_hash(&self, worker_hash: WorkerHash) -> Option<SlotId> {
        // First pass: idle slot with healthy live worker matching worker_hash.
        for (idx, slot) in self.slots.iter().enumerate() {
            if slot.active_lease.is_none() {
                if let Some(w) = slot.live_worker {
                    if !w.did_fail && w.worker_hash == worker_hash {
                        return Some(idx);
                    }
                }
            }
        }
        // Second pass: any idle slot.
        self.slots.iter().position(|s| s.active_lease.is_none())
    }

    /// Dispatch the next eligible queued or isolated-retry test onto `preferred_slot` (or best slot if None).
    pub fn dispatch(&mut self, preferred_slot: Option<SlotId>, mutant: Mutant) -> TransitionEffect {
        if self.is_dispatch_blocked() && mutant != Mutant::DispatchAfterStop {
            return TransitionEffect::NoOp;
        }

        // Mutant: attempt to double-lease an already running test onto an idle slot.
        if mutant == Mutant::DoubleLease {
            if let Some(running_lease) = self.slots.iter().find_map(|s| s.active_lease) {
                if let Some(free_slot) = self.slots.iter().position(|s| s.active_lease.is_none()) {
                    let worker_index = self.allocate_worker(
                        free_slot,
                        self.tests[&running_lease.test_id].spec.worker_hash,
                        self.tests[&running_lease.test_id].spec.project_id,
                        mutant,
                    );
                    let rec = self.tests.get_mut(&running_lease.test_id).unwrap();
                    let attempt = rec.attempts_started;
                    rec.attempts_started += 1;
                    self.slots[free_slot].active_lease = Some(LeaseToken {
                        test_id: running_lease.test_id,
                        attempt,
                        worker_index,
                        slot: free_slot,
                        isolated_retry: false,
                    });
                    return TransitionEffect::Changed;
                }
            }
        }

        // Find first eligible normal-queue entry.
        let mut chosen: Option<(bool, usize)> = None;
        for (idx, entry) in self.queue.iter().enumerate() {
            let rec = &self.tests[&entry.test_id];
            if !self.is_test_active(entry.test_id)
                && self.can_accept_project(rec.spec.project_id, mutant)
            {
                chosen = Some((false, idx));
                break;
            }
        }

        // If none in normal queue, try isolated retries (only when all slots idle unless mutant breaks exclusivity).
        if chosen.is_none()
            && (self.active_count() == 0 || mutant == Mutant::BreakIsolatedRetryExclusivity)
        {
            for (idx, entry) in self.isolated_queue.iter().enumerate() {
                let rec = &self.tests[&entry.test_id];
                if !self.is_test_active(entry.test_id)
                    && self.can_accept_project(rec.spec.project_id, mutant)
                {
                    chosen = Some((true, idx));
                    break;
                }
            }
        }

        let Some((from_isolated, q_idx)) = chosen else {
            return TransitionEffect::NoOp;
        };

        let entry = if from_isolated {
            self.isolated_queue[q_idx]
        } else {
            self.queue[q_idx]
        };

        let spec = self.tests[&entry.test_id].spec.clone();
        let slot_idx = match preferred_slot {
            Some(s) if s < self.workers && self.slots[s].active_lease.is_none() => s,
            Some(_) => return TransitionEffect::NoOp,
            None => match self.pick_slot_for_hash(spec.worker_hash) {
                Some(s) => s,
                None => return TransitionEffect::NoOp,
            },
        };

        // Remove from queue now that slot is confirmed free.
        if from_isolated {
            self.isolated_queue.remove(q_idx);
        } else {
            self.queue.remove(q_idx);
        }

        // Static whole-skip optimization (`dispatcher.ts:642`): no worker needed when statically skipped
        // and not stopped by maxFailures.
        if spec.expected_status == ExpectedStatus::Skipped && !self.is_dispatch_blocked() {
            let rec = self.tests.get_mut(&entry.test_id).unwrap();
            let attempt = rec.attempts_started;
            rec.attempts_started += 1;
            let token = LeaseToken {
                test_id: entry.test_id,
                attempt,
                worker_index: u32::MAX, // Sentinel: no worker spawned (mirroring workerIndex: -1)
                slot: slot_idx,
                isolated_retry: entry.isolated_retry,
            };
            rec.results
                .push((attempt, u32::MAX, AttemptOutcome::Skipped));
            self.terminal_log.push((token, AttemptOutcome::Skipped));
            return TransitionEffect::Changed;
        }

        let worker_index =
            self.allocate_worker(slot_idx, spec.worker_hash, spec.project_id, mutant);
        let rec = self.tests.get_mut(&entry.test_id).unwrap();
        let attempt = rec.attempts_started;
        rec.attempts_started += 1;

        self.slots[slot_idx].active_lease = Some(LeaseToken {
            test_id: entry.test_id,
            attempt,
            worker_index,
            slot: slot_idx,
            isolated_retry: entry.isolated_retry,
        });
        TransitionEffect::Changed
    }

    fn allocate_worker(
        &mut self,
        slot_idx: SlotId,
        worker_hash: WorkerHash,
        project_id: ProjectId,
        mutant: Mutant,
    ) -> WorkerIndex {
        if let Some(w) = self.slots[slot_idx].live_worker {
            if w.worker_hash == worker_hash && (!w.did_fail || mutant == Mutant::ReuseFailedWorker)
            {
                return w.worker_index;
            }
        }
        // Spawn fresh worker with monotonically increasing zero-based workerIndex.
        let worker_index = self.next_worker_index;
        self.next_worker_index += 1;
        self.created_workers.insert(worker_index);
        self.slots[slot_idx].live_worker = Some(LiveWorker {
            worker_index,
            worker_hash,
            project_id,
            did_fail: false,
        });
        worker_index
    }

    /// Deliver a completion event for `token`. Any stale, duplicate, or unknown token is a strict no-op.
    pub fn complete(
        &mut self,
        token: LeaseToken,
        raw_outcome: AttemptOutcome,
        non_retriable: bool,
        mutant: Mutant,
    ) -> TransitionEffect {
        let is_live_lease =
            token.slot < self.workers && self.slots[token.slot].active_lease == Some(token);

        if !is_live_lease {
            if mutant == Mutant::StaleCompletionMutatesState
                && self.terminal_log.iter().any(|(t, _)| *t == token)
            {
                self.failed_test_count = self.failed_test_count.saturating_add(1);
                return TransitionEffect::Changed;
            }
            if mutant == Mutant::DuplicateTerminalOutcome
                && self.terminal_log.iter().any(|(t, _)| *t == token)
            {
                self.terminal_log.push((token, raw_outcome));
                return TransitionEffect::Changed;
            }
            return TransitionEffect::NoOp;
        }

        // Release slot lease.
        self.slots[token.slot].active_lease = None;

        // If stopped by maxFailures during normal phase, rewrite finishing in-flight outcome to Interrupted (`dispatcher.ts:336`).
        let outcome = if self.stopped_reason == Some(StopReason::MaxFailures)
            && self.phase_kind == PhaseKind::Normal
        {
            AttemptOutcome::Interrupted
        } else {
            raw_outcome
        };

        let is_failure = {
            let rec = self.tests.get_mut(&token.test_id).unwrap();
            rec.results
                .push((token.attempt, token.worker_index, outcome));
            if non_retriable {
                rec.non_retriable = true;
            }
            outcome.is_unexpected_for(rec.spec.expected_status)
        };
        self.terminal_log.push((token, outcome));

        // Failure or crash recycles the worker (`dispatcher.ts:155`, `workerMain.ts:480`).
        if is_failure || outcome == AttemptOutcome::Crashed {
            if mutant == Mutant::ReuseFailedWorker {
                if let Some(w) = self.slots[token.slot].live_worker.as_mut() {
                    w.did_fail = true; // Intentionally left in slot to be caught by invariant!
                }
            } else {
                self.slots[token.slot].live_worker = None;
            }
        }

        // Serial suite & retry handling.
        if is_failure {
            let serial_group = self.tests[&token.test_id].spec.serial_group;
            if non_retriable {
                if let Some(sg) = serial_group {
                    self.non_retriable_serial_groups.insert(sg);
                }
            }

            if let Some(sg) = serial_group {
                // Skip remaining queued tests in the same serial group (`dispatcher.ts:540`).
                let mut skipped_members = Vec::new();
                self.queue.retain(|e| {
                    if self.tests[&e.test_id].spec.serial_group == Some(sg) {
                        skipped_members.push(e.test_id);
                        false
                    } else {
                        true
                    }
                });
                for tid in skipped_members {
                    let rec = self.tests.get_mut(&tid).unwrap();
                    let attempt = rec.attempts_started;
                    rec.attempts_started += 1;
                    let sk_tok = LeaseToken {
                        test_id: tid,
                        attempt,
                        worker_index: u32::MAX,
                        slot: token.slot,
                        isolated_retry: false,
                    };
                    rec.results
                        .push((attempt, u32::MAX, AttemptOutcome::Skipped));
                    self.terminal_log.push((sk_tok, AttemptOutcome::Skipped));
                }

                // If serial group is retriable and retries remain, requeue ALL tests in that serial group (`dispatcher.ts:549`).
                if !self.non_retriable_serial_groups.contains(&sg) && !self.is_dispatch_blocked() {
                    let mut group_members: Vec<TestId> = self
                        .tests
                        .values()
                        .filter(|r| r.spec.serial_group == Some(sg))
                        .map(|r| r.spec.id)
                        .collect();
                    group_members.sort();
                    for tid in group_members {
                        let rec = &self.tests[&tid];
                        let eligible = (rec.results.len() as u32) < rec.spec.retries + 1
                            || mutant == Mutant::RetryUnbounded;
                        if eligible && !self.is_queued_or_active(tid) {
                            self.enqueue_retry(tid);
                        }
                    }
                }
            } else {
                // Standalone test retry (`dispatcher.ts:556`).
                let rec = &self.tests[&token.test_id];
                let eligible = !rec.non_retriable
                    && ((rec.results.len() as u32) < rec.spec.retries + 1
                        || mutant == Mutant::RetryUnbounded);
                if eligible
                    && !self.is_dispatch_blocked()
                    && !self.is_queued_or_active(token.test_id)
                {
                    self.enqueue_retry(token.test_id);
                }
            }
        }

        // maxFailures accounting: count ONLY retry-exhausted unexpected outcomes (`dispatcher.ts:667`).
        let should_count_failure = {
            let rec = &self.tests[&token.test_id];
            !rec.counted_in_max_failures
                && rec.is_unexpected_outcome()
                && rec.has_exhausted_retries()
        };
        if should_count_failure {
            self.tests
                .get_mut(&token.test_id)
                .unwrap()
                .counted_in_max_failures = true;
            self.failed_test_count += 1;
            if let Some(max_f) = self.max_failures {
                if max_f > 0
                    && self.failed_test_count >= max_f
                    && self.phase_kind == PhaseKind::Normal
                    && self.stopped_reason.is_none()
                {
                    self.stopped_reason = Some(StopReason::MaxFailures);
                    if mutant != Mutant::DispatchAfterStop {
                        // Drop queued non-teardown work without emitting skipped events (`dispatcher.ts:82,649`).
                        self.queue.clear();
                        self.isolated_queue.clear();
                    }
                }
            }
        }

        TransitionEffect::Changed
    }

    fn is_queued_or_active(&self, test_id: TestId) -> bool {
        self.is_test_active(test_id)
            || self.queue.iter().any(|e| e.test_id == test_id)
            || self.isolated_queue.iter().any(|e| e.test_id == test_id)
    }

    fn enqueue_retry(&mut self, test_id: TestId) {
        match self.retry_strategy {
            // Immediate appends after remaining unexecuted tests (`dispatcher.ts:562`).
            RetryStrategy::Immediate => self.queue.push_back(QueuedEntry {
                test_id,
                isolated_retry: false,
            }),
            // Isolated defers to isolated queue run only when all slots idle (`dispatcher.ts:161`).
            RetryStrategy::Isolated => self.isolated_queue.push_back(QueuedEntry {
                test_id,
                isolated_retry: true,
            }),
        }
    }

    /// Crash the active worker on `slot` (if any).
    pub fn crash_worker(&mut self, slot: SlotId, mutant: Mutant) -> TransitionEffect {
        if slot >= self.workers {
            return TransitionEffect::NoOp;
        }
        if let Some(token) = self.slots[slot].active_lease {
            self.complete(token, AttemptOutcome::Crashed, false, mutant)
        } else if self.slots[slot].live_worker.is_some() {
            self.slots[slot].live_worker = None;
            TransitionEffect::Changed
        } else {
            TransitionEffect::NoOp
        }
    }

    /// Explicit cancellation (SIGINT / globalTimeout): stops all phases, interrupts active leases, drops queues.
    pub fn cancel(&mut self) -> TransitionEffect {
        if self.stopped_reason == Some(StopReason::Cancelled) && self.active_count() == 0 {
            return TransitionEffect::NoOp;
        }
        self.stopped_reason = Some(StopReason::Cancelled);
        self.queue.clear();
        self.isolated_queue.clear();
        for slot in &mut self.slots {
            if let Some(token) = slot.active_lease.take() {
                let rec = self.tests.get_mut(&token.test_id).unwrap();
                rec.results.push((
                    token.attempt,
                    token.worker_index,
                    AttemptOutcome::Interrupted,
                ));
                self.terminal_log.push((token, AttemptOutcome::Interrupted));
            }
            slot.live_worker = None;
        }
        TransitionEffect::Changed
    }

    /// Enter teardown phase once normal phase has drained (exempt from maxFailures, still stopped by Cancelled).
    pub fn enter_teardown_phase(&mut self) -> TransitionEffect {
        if self.phase_kind == PhaseKind::Teardown || self.active_count() > 0 {
            return TransitionEffect::NoOp;
        }
        if !self.is_dispatch_blocked()
            && (!self.queue.is_empty() || !self.isolated_queue.is_empty())
        {
            return TransitionEffect::NoOp;
        }
        self.phase_kind = PhaseKind::Teardown;
        self.queue.clear();
        self.isolated_queue.clear();
        if self.stopped_reason == Some(StopReason::Cancelled) {
            return TransitionEffect::Changed;
        }
        let mut teardown_ids: Vec<TestId> = self
            .tests
            .values()
            .filter(|r| r.spec.phase_kind == PhaseKind::Teardown && r.attempts_started == 0)
            .map(|r| r.spec.id)
            .collect();
        teardown_ids.sort();
        for tid in teardown_ids {
            self.queue.push_back(QueuedEntry {
                test_id: tid,
                isolated_retry: false,
            });
        }
        TransitionEffect::Changed
    }

    /// Verify all 12 formal safety invariants on the current state.
    // @provenance rule: rule_mw_sched_safety_invariants
    pub fn check_invariants(&self) -> Result<(), String> {
        let mut active_tests = BTreeSet::new();
        let mut active_keys = BTreeSet::new();
        let mut active_per_project: BTreeMap<ProjectId, usize> = BTreeMap::new();
        let mut has_isolated_active = false;

        for (slot_idx, slot) in self.slots.iter().enumerate() {
            if let Some(w) = slot.live_worker {
                if w.did_fail {
                    return Err(format!(
                        "I9 failed worker {} still retained in slot {}",
                        w.worker_index, slot_idx
                    ));
                }
                if w.worker_index >= self.next_worker_index {
                    return Err(format!(
                        "I3 live worker index {} >= next_worker_index {}",
                        w.worker_index, self.next_worker_index
                    ));
                }
            }
            if let Some(lease) = slot.active_lease {
                if lease.slot != slot_idx || lease.slot >= self.workers {
                    return Err(format!(
                        "I2 lease slot {} out of bounds or mismatched with slot {}",
                        lease.slot, slot_idx
                    ));
                }
                if !active_tests.insert(lease.test_id) {
                    return Err(format!(
                        "I1 multiple active leases for test {}",
                        lease.test_id
                    ));
                }
                active_keys.insert((lease.test_id, lease.attempt));
                if lease.worker_index >= self.next_worker_index {
                    return Err(format!(
                        "I3 active lease worker_index {} >= next_worker_index {}",
                        lease.worker_index, self.next_worker_index
                    ));
                }
                let pid = self.tests[&lease.test_id].spec.project_id;
                *active_per_project.entry(pid).or_insert(0) += 1;
                if lease.isolated_retry {
                    has_isolated_active = true;
                }
            }
        }

        // I3: zero-based contiguous monotonic worker indices.
        if self.created_workers.len() as u32 != self.next_worker_index {
            return Err(format!(
                "I3 created_workers count {} != next_worker_index {}",
                self.created_workers.len(),
                self.next_worker_index
            ));
        }

        // I7: per-project worker concurrency caps.
        for (&pid, &count) in &active_per_project {
            if let Some(&limit) = self.project_worker_limits.get(&pid) {
                if count > limit {
                    return Err(format!(
                        "I7 project {} active workers {} exceeds limit {}",
                        pid, count, limit
                    ));
                }
            }
        }

        // I8: isolated retry exclusivity.
        if has_isolated_active && active_keys.len() > 1 {
            return Err(format!(
                "I8 isolated retry running alongside {} other active leases",
                active_keys.len() - 1
            ));
        }

        // I4 & I5: at most one terminal outcome per (test_id, attempt), disjoint from active leases.
        let mut terminal_keys = BTreeSet::new();
        for (tok, _) in &self.terminal_log {
            let key = (tok.test_id, tok.attempt);
            if !terminal_keys.insert(key) {
                return Err(format!(
                    "I4 duplicate terminal outcome for test {} attempt {}",
                    tok.test_id, tok.attempt
                ));
            }
            if active_keys.contains(&key) {
                return Err(format!(
                    "I5 lease ({}, {}) is both active and terminal",
                    tok.test_id, tok.attempt
                ));
            }
        }

        // I6, I9 (no retry on failed worker), I11, I12 per test.
        let mut expected_max_failures_count = 0u32;
        for (&tid, rec) in &self.tests {
            if rec.attempts_started > rec.spec.retries + 1 {
                return Err(format!(
                    "I6 test {} started {} attempts exceeding budget {}",
                    tid,
                    rec.attempts_started,
                    rec.spec.retries + 1
                ));
            }

            // I12: attempt accounting conserved.
            let active_for_test = active_keys.iter().filter(|(t, _)| *t == tid).count() as u32;
            let term_for_test = terminal_keys.iter().filter(|(t, _)| *t == tid).count() as u32;
            if active_for_test + term_for_test != rec.attempts_started {
                return Err(format!(
                    "I12 test {} accounting mismatch: active({}) + terminal({}) != started({})",
                    tid, active_for_test, term_for_test, rec.attempts_started
                ));
            }
            if rec.results.len() as u32 != term_for_test {
                return Err(format!(
                    "I12 test {} results len {} != terminal_log count {}",
                    tid,
                    rec.results.len(),
                    term_for_test
                ));
            }

            // I9: retry never reuses worker_index of its failed previous attempt.
            for win in rec.results.windows(2) {
                let (_, w_prev, out_prev) = win[0];
                let (_, w_next, _) = win[1];
                if out_prev.is_unexpected_for(rec.spec.expected_status)
                    && w_prev != u32::MAX
                    && w_next == w_prev
                {
                    return Err(format!(
                        "I9 test {} retry reused failed worker_index {}",
                        tid, w_prev
                    ));
                }
            }

            if rec.counted_in_max_failures {
                if !rec.is_unexpected_outcome() || !rec.has_exhausted_retries() {
                    return Err(format!(
                        "I11 test {} counted in maxFailures without exhausted unexpected outcome",
                        tid
                    ));
                }
                expected_max_failures_count += 1;
            }
        }

        if self.failed_test_count != expected_max_failures_count {
            return Err(format!(
                "I11 failed_test_count {} != counted exhausted tests {}",
                self.failed_test_count, expected_max_failures_count
            ));
        }

        // I10: after explicit cancellation, zero active leases remain.
        if self.stopped_reason == Some(StopReason::Cancelled) && self.active_count() > 0 {
            return Err("I10 active leases remain after explicit cancellation".to_string());
        }

        Ok(())
    }
}
