pub mod aimd;
pub mod work_steal;

pub trait Policy<Input> {
    type Output;
    type Feedback;
    fn decide(&mut self, input: Input) -> Self::Output;
    fn observe(&mut self, feedback: Self::Feedback);
}

#[derive(Debug, Clone, Copy, Default)]
pub struct GroupPriority<'a> {
    pub group_key: &'a str,
    pub worker_hash: &'a str,
    pub runner_id: &'a str,
    pub attempts: u32,
    pub estimated_ms: u64,
    pub longest_ms: u64,
    pub preferred: bool,
}
pub struct GroupFeedback<'a> {
    pub group_key: &'a str,
    pub runner_id: &'a str,
    pub duration_ms: u64,
    pub failed_count: u64,
    pub previous_ms: Option<u64>,
    pub estimate_ms: &'a mut u64,
}

pub struct Lpt;
impl<'a> Policy<GroupPriority<'a>> for Lpt {
    type Output = (bool, u64);
    type Feedback = GroupFeedback<'a>;
    fn observe(&mut self, feedback: Self::Feedback) {
        if let Some(previous) = feedback.previous_ms {
            *feedback.estimate_ms =
                ((u128::from(previous) * 7 + u128::from(feedback.duration_ms) * 3) / 10) as u64;
        }
    }
    fn decide(&mut self, group: GroupPriority) -> Self::Output {
        let floor = group.longest_ms.saturating_mul(85) / 100;
        (
            group.preferred && group.estimated_ms >= floor,
            group.estimated_ms,
        )
    }
}
#[test]
fn custom_order_cannot_reassign_a_live_lease() {
    use work_steal::{ClaimDecision, GroupSpec, WorkStealCoordinator};
    struct Shortest;
    impl<'a> Policy<GroupPriority<'a>> for Shortest {
        type Output = std::cmp::Reverse<u64>;
        type Feedback = GroupFeedback<'a>;
        fn observe(&mut self, _: Self::Feedback) {}
        fn decide(&mut self, group: GroupPriority) -> Self::Output {
            std::cmp::Reverse(group.estimated_ms)
        }
    }
    let mut c = WorkStealCoordinator::new(100);
    let groups = [10, 20].map(|estimated_ms| GroupSpec {
        key: estimated_ms.to_string(),
        estimated_ms,
        worker_hash: String::new(),
    });
    c.register_groups("run", &groups, 0, 0);
    for expected in ["10", "20"] {
        let decision = c.claim_with("run", "runner", &[], false, 1, &mut Shortest);
        assert!(matches!(decision, ClaimDecision::Run {group_key,..} if group_key == expected));
    }
    assert_eq!(
        c.claim_with("run", "runner", &[], false, 1, &mut Shortest),
        ClaimDecision::Done
    );
    c.check_invariants().unwrap();
}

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
    Immediate,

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

    pub attempt: u32,

    pub worker_index: WorkerIndex,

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
            next_worker_index: 0,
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

    pub fn pick_slot_for_hash(&self, worker_hash: WorkerHash) -> Option<SlotId> {
        for (idx, slot) in self.slots.iter().enumerate() {
            if slot.active_lease.is_none() {
                if let Some(w) = slot.live_worker {
                    if !w.did_fail && w.worker_hash == worker_hash {
                        return Some(idx);
                    }
                }
            }
        }

        self.slots.iter().position(|s| s.active_lease.is_none())
    }

    pub fn dispatch(&mut self, preferred_slot: Option<SlotId>, mutant: Mutant) -> TransitionEffect {
        if self.is_dispatch_blocked() && mutant != Mutant::DispatchAfterStop {
            return TransitionEffect::NoOp;
        }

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

        if from_isolated {
            self.isolated_queue.remove(q_idx);
        } else {
            self.queue.remove(q_idx);
        }

        if spec.expected_status == ExpectedStatus::Skipped && !self.is_dispatch_blocked() {
            let rec = self.tests.get_mut(&entry.test_id).unwrap();
            let attempt = rec.attempts_started;
            rec.attempts_started += 1;
            let token = LeaseToken {
                test_id: entry.test_id,
                attempt,
                worker_index: u32::MAX,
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

        self.slots[token.slot].active_lease = None;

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

        if is_failure || outcome == AttemptOutcome::Crashed {
            if mutant == Mutant::ReuseFailedWorker {
                if let Some(w) = self.slots[token.slot].live_worker.as_mut() {
                    w.did_fail = true;
                }
            } else {
                self.slots[token.slot].live_worker = None;
            }
        }

        if is_failure {
            let serial_group = self.tests[&token.test_id].spec.serial_group;
            if non_retriable {
                if let Some(sg) = serial_group {
                    self.non_retriable_serial_groups.insert(sg);
                }
            }

            if let Some(sg) = serial_group {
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
            RetryStrategy::Immediate => self.queue.push_back(QueuedEntry {
                test_id,
                isolated_retry: false,
            }),

            RetryStrategy::Isolated => self.isolated_queue.push_back(QueuedEntry {
                test_id,
                isolated_retry: true,
            }),
        }
    }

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

        if self.created_workers.len() as u32 != self.next_worker_index {
            return Err(format!(
                "I3 created_workers count {} != next_worker_index {}",
                self.created_workers.len(),
                self.next_worker_index
            ));
        }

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

        if has_isolated_active && active_keys.len() > 1 {
            return Err(format!(
                "I8 isolated retry running alongside {} other active leases",
                active_keys.len() - 1
            ));
        }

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

        if self.stopped_reason == Some(StopReason::Cancelled) && self.active_count() > 0 {
            return Err("I10 active leases remain after explicit cancellation".to_string());
        }

        Ok(())
    }
}
