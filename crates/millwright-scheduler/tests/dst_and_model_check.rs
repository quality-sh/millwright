use millwright_scheduler::*;
use std::collections::{BTreeMap, HashSet, VecDeque};

/// Deterministic xorshift64* PRNG for reproducible DST fault injection.
struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn gen_range(&mut self, upper: usize) -> usize {
        (self.next_u64() as usize) % upper
    }
}

#[derive(Debug)]
struct ExploreReport {
    pass: bool,
    states: usize,
    edges: usize,
    violation: Option<String>,
    counterexample: Vec<String>,
}

fn explore_bfs(initial: SchedulerState, mutant: Mutant, max_states: usize) -> ExploreReport {
    let mut seen: HashSet<SchedulerState> = HashSet::new();
    let mut queue: VecDeque<(SchedulerState, Vec<String>)> = VecDeque::new();
    if let Err(err) = initial.check_invariants() {
        return ExploreReport {
            pass: false,
            states: 1,
            edges: 0,
            violation: Some(err),
            counterexample: vec![],
        };
    }
    seen.insert(initial.clone());
    queue.push_back((initial, Vec::new()));

    let mut edges = 0usize;

    while let Some((state, path)) = queue.pop_front() {
        let mut transitions: Vec<(String, SchedulerState, bool)> = Vec::new();

        // 1. Dispatch onto each slot.
        for slot in 0..state.workers {
            let mut nxt = state.clone();
            let eff = nxt.dispatch(Some(slot), mutant);
            if eff == TransitionEffect::Changed {
                let illegal_after_stop = state.is_dispatch_blocked();
                transitions.push((format!("dispatch(slot={slot})"), nxt, illegal_after_stop));
            }
        }

        // 2. Deliver completions for BOTH live leases AND stale/unknown/already-terminal leases.
        let mut candidate_tokens: Vec<LeaseToken> =
            state.slots.iter().filter_map(|s| s.active_lease).collect();
        // Inject stale tokens from terminal_log + synthetic unknown token.
        for (tok, _) in state.terminal_log.iter().take(2) {
            candidate_tokens.push(*tok);
        }
        candidate_tokens.push(LeaseToken {
            test_id: 99,
            attempt: 0,
            worker_index: 99,
            slot: 0,
            isolated_retry: false,
        });

        for tok in candidate_tokens {
            let was_live =
                tok.slot < state.workers && state.slots[tok.slot].active_lease == Some(tok);
            for &outcome in &[
                AttemptOutcome::Passed,
                AttemptOutcome::Failed,
                AttemptOutcome::Crashed,
            ] {
                let mut nxt = state.clone();
                let eff = nxt.complete(tok, outcome, false, mutant);
                if !was_live && eff == TransitionEffect::Changed {
                    return ExploreReport {
                        pass: false,
                        states: seen.len(),
                        edges: edges + 1,
                        violation: Some(format!("stale/unknown completion {tok:?} mutated state")),
                        counterexample: {
                            let mut p = path.clone();
                            p.push(format!("stale_complete({tok:?}, {outcome:?})"));
                            p
                        },
                    };
                }
                if eff == TransitionEffect::Changed {
                    transitions.push((format!("complete({tok:?}, {outcome:?})"), nxt, false));
                }
            }
        }

        // 3. Explicit cancel.
        {
            let mut nxt = state.clone();
            if nxt.cancel() == TransitionEffect::Changed {
                transitions.push(("cancel()".to_string(), nxt, false));
            }
        }

        // 4. Enter teardown phase.
        {
            let mut nxt = state.clone();
            if nxt.enter_teardown_phase() == TransitionEffect::Changed {
                transitions.push(("enter_teardown_phase()".to_string(), nxt, false));
            }
        }

        for (label, nxt, illegal_after_stop) in transitions {
            edges += 1;
            if illegal_after_stop {
                return ExploreReport {
                    pass: false,
                    states: seen.len(),
                    edges,
                    violation: Some("I10 dispatched work while stopped".to_string()),
                    counterexample: {
                        let mut p = path.clone();
                        p.push(label);
                        p
                    },
                };
            }
            if let Err(err) = nxt.check_invariants() {
                return ExploreReport {
                    pass: false,
                    states: seen.len(),
                    edges,
                    violation: Some(err),
                    counterexample: {
                        let mut p = path.clone();
                        p.push(label);
                        p
                    },
                };
            }
            if seen.len() < max_states && seen.insert(nxt.clone()) {
                let mut p = path.clone();
                p.push(label);
                queue.push_back((nxt, p));
            }
        }
    }

    ExploreReport {
        pass: true,
        states: seen.len(),
        edges,
        violation: None,
        counterexample: vec![],
    }
}

fn two_test_model(
    strategy: RetryStrategy,
    max_failures: Option<u32>,
    proj_limit: usize,
) -> SchedulerState {
    let mut limits = BTreeMap::new();
    limits.insert(0, proj_limit);
    SchedulerState::new(
        2,
        strategy,
        max_failures,
        limits,
        vec![
            TestSpec {
                id: 0,
                project_id: 0,
                worker_hash: 1,
                retries: 1,
                expected_status: ExpectedStatus::Passed,
                serial_group: None,
                phase_kind: PhaseKind::Normal,
            },
            TestSpec {
                id: 1,
                project_id: 0,
                worker_hash: 1,
                retries: 1,
                expected_status: ExpectedStatus::Passed,
                serial_group: None,
                phase_kind: PhaseKind::Normal,
            },
        ],
    )
}

// @provenance verification: exhaustion
// @provenance rule: rule_mw_sched_safety_invariants
#[test]
fn exhaustive_bfs_clean_model_and_all_8_mutants_caught() {
    // Clean model: immediate retries, 2 workers, 2 tests, 1 retry each.
    let clean = explore_bfs(
        two_test_model(RetryStrategy::Immediate, Some(1), 2),
        Mutant::None,
        25_000,
    );
    assert!(
        clean.pass,
        "clean immediate model failed: {:?} via {:?}",
        clean.violation, clean.counterexample
    );
    assert!(
        clean.states > 50,
        "expected substantial state space, got {}",
        clean.states
    );
    println!(
        "BFS clean immediate: {} states, {} edges",
        clean.states, clean.edges
    );

    // Clean model: isolated retries + project concurrency limit = 1.
    let clean_iso = explore_bfs(
        two_test_model(RetryStrategy::Isolated, None, 1),
        Mutant::None,
        25_000,
    );
    assert!(
        clean_iso.pass,
        "clean isolated model failed: {:?} via {:?}",
        clean_iso.violation, clean_iso.counterexample
    );
    println!(
        "BFS clean isolated+proj_limit: {} states, {} edges",
        clean_iso.states, clean_iso.edges
    );

    // Clean model: serial suite (2 tests) + teardown test under maxFailures = 1.
    let serial_teardown = SchedulerState::new(
        2,
        RetryStrategy::Immediate,
        Some(1),
        BTreeMap::new(),
        vec![
            TestSpec {
                id: 0,
                project_id: 0,
                worker_hash: 1,
                retries: 1,
                expected_status: ExpectedStatus::Passed,
                serial_group: Some(10),
                phase_kind: PhaseKind::Normal,
            },
            TestSpec {
                id: 1,
                project_id: 0,
                worker_hash: 1,
                retries: 1,
                expected_status: ExpectedStatus::Passed,
                serial_group: Some(10),
                phase_kind: PhaseKind::Normal,
            },
            TestSpec {
                id: 2,
                project_id: 1,
                worker_hash: 2,
                retries: 0,
                expected_status: ExpectedStatus::Passed,
                serial_group: None,
                phase_kind: PhaseKind::Teardown,
            },
        ],
    );
    let clean_st = explore_bfs(serial_teardown, Mutant::None, 25_000);
    assert!(
        clean_st.pass,
        "clean serial+teardown model failed: {:?} via {:?}",
        clean_st.violation, clean_st.counterexample
    );

    println!(
        "BFS clean serial+teardown: {} states, {} edges",
        clean_st.states, clean_st.edges
    );

    // Verify all 8 single-fault mutants produce counterexamples.
    let mutant_cases = [
        (
            Mutant::DoubleLease,
            two_test_model(RetryStrategy::Immediate, None, 2),
        ),
        (
            Mutant::StaleCompletionMutatesState,
            two_test_model(RetryStrategy::Immediate, None, 2),
        ),
        (
            Mutant::DuplicateTerminalOutcome,
            two_test_model(RetryStrategy::Immediate, None, 2),
        ),
        (
            Mutant::RetryUnbounded,
            two_test_model(RetryStrategy::Immediate, None, 2),
        ),
        (
            Mutant::ReuseFailedWorker,
            two_test_model(RetryStrategy::Immediate, None, 2),
        ),
        (
            Mutant::DispatchAfterStop,
            two_test_model(RetryStrategy::Immediate, Some(1), 2),
        ),
        (
            Mutant::IgnoreProjectLimit,
            two_test_model(RetryStrategy::Immediate, None, 1),
        ),
        (
            Mutant::BreakIsolatedRetryExclusivity,
            two_test_model(RetryStrategy::Isolated, None, 2),
        ),
    ];
    for (mutant, init) in mutant_cases {
        let rep = explore_bfs(init, mutant, 25_000);
        assert!(
            !rep.pass,
            "NEGATIVE CONTROL ESCAPED: mutant {mutant:?} passed {} states without violation!",
            rep.states
        );
        println!(
            "Mutant {mutant:?} CAUGHT ({} states, {} edges): {:?} via {} steps",
            rep.states,
            rep.edges,
            rep.violation,
            rep.counterexample.len()
        );
    }
}

#[test]
fn max_failures_exempts_teardown_phase_and_rewrites_inflight_to_interrupted() {
    let mut st = SchedulerState::new(
        2,
        RetryStrategy::Immediate,
        Some(1),
        BTreeMap::new(),
        vec![
            TestSpec {
                id: 0,
                project_id: 0,
                worker_hash: 1,
                retries: 0,
                expected_status: ExpectedStatus::Passed,
                serial_group: None,
                phase_kind: PhaseKind::Normal,
            },
            TestSpec {
                id: 1,
                project_id: 0,
                worker_hash: 1,
                retries: 0,
                expected_status: ExpectedStatus::Passed,
                serial_group: None,
                phase_kind: PhaseKind::Normal,
            },
            TestSpec {
                id: 2,
                project_id: 0,
                worker_hash: 1,
                retries: 0,
                expected_status: ExpectedStatus::Passed,
                serial_group: None,
                phase_kind: PhaseKind::Normal,
            },
            TestSpec {
                id: 3,
                project_id: 1,
                worker_hash: 2,
                retries: 0,
                expected_status: ExpectedStatus::Passed,
                serial_group: None,
                phase_kind: PhaseKind::Teardown,
            },
        ],
    );

    assert_eq!(
        st.dispatch(Some(0), Mutant::None),
        TransitionEffect::Changed
    );
    assert_eq!(
        st.dispatch(Some(1), Mutant::None),
        TransitionEffect::Changed
    );
    let l0 = st.slots[0].active_lease.unwrap();
    let l1 = st.slots[1].active_lease.unwrap();
    assert_eq!(l0.worker_index, 0);
    assert_eq!(l1.worker_index, 1);

    // Test 0 fails -> hits maxFailures=1, drops queued test 2 without emitting skipped.
    st.complete(l0, AttemptOutcome::Failed, false, Mutant::None);
    assert_eq!(st.stopped_reason, Some(StopReason::MaxFailures));
    assert!(st.queue.is_empty());
    assert!(st.tests[&2].results.is_empty());

    // In-flight test 1 completes -> rewritten to Interrupted (`dispatcher.ts:336`).
    st.complete(l1, AttemptOutcome::Passed, false, Mutant::None);
    assert_eq!(st.tests[&1].results[0].2, AttemptOutcome::Interrupted);

    // Teardown phase still runs despite maxFailures (`tasks.ts:400`)!
    assert_eq!(st.enter_teardown_phase(), TransitionEffect::Changed);
    assert_eq!(
        st.dispatch(Some(0), Mutant::None),
        TransitionEffect::Changed
    );
    let lt = st.slots[0].active_lease.unwrap();
    assert_eq!(lt.test_id, 3);
    assert_eq!(lt.slot, 0);
    // Worker 0 failed so teardown gets fresh worker_index 2!
    assert_eq!(lt.worker_index, 2);
    st.complete(lt, AttemptOutcome::Passed, false, Mutant::None);
    assert_eq!(st.tests[&3].results[0].2, AttemptOutcome::Passed);
    st.check_invariants().unwrap();
}

// @provenance verification: property
// @provenance rule: rule_mw_sched_safety_invariants
#[test]
fn dst_fault_injection_2000_seeds() {
    let mut total_steps = 0usize;
    let mut total_stale_rejected = 0usize;
    let mut total_crashes = 0usize;
    let mut total_teardowns_after_max_failures = 0usize;

    for seed in 1u64..=2000 {
        let mut rng = Rng::new(seed);
        let workers = 1 + rng.gen_range(6); // 1..=6 slots
        let strategy = if rng.gen_range(2) == 0 {
            RetryStrategy::Immediate
        } else {
            RetryStrategy::Isolated
        };
        let max_failures = match rng.gen_range(4) {
            0 => None,
            n => Some(n as u32),
        };
        let mut proj_limits = BTreeMap::new();
        proj_limits.insert(0, 1 + rng.gen_range(workers));
        proj_limits.insert(1, 1 + rng.gen_range(workers));

        let n_normal = 4 + rng.gen_range(10);
        let n_teardown = 1 + rng.gen_range(3);
        let mut specs = Vec::new();
        for id in 0..n_normal {
            let serial_group = if (2..=4).contains(&id) && rng.gen_range(2) == 0 {
                Some(1)
            } else {
                None
            };
            specs.push(TestSpec {
                id: id as u32,
                project_id: (rng.gen_range(2)) as u32,
                worker_hash: (rng.gen_range(3)) as u32,
                retries: rng.gen_range(3) as u32,
                expected_status: match rng.gen_range(10) {
                    0 => ExpectedStatus::Skipped,
                    1 => ExpectedStatus::Failed,
                    _ => ExpectedStatus::Passed,
                },
                serial_group,
                phase_kind: PhaseKind::Normal,
            });
        }
        for k in 0..n_teardown {
            specs.push(TestSpec {
                id: (n_normal + k) as u32,
                project_id: 2,
                worker_hash: 99,
                retries: rng.gen_range(2) as u32,
                expected_status: ExpectedStatus::Passed,
                serial_group: None,
                phase_kind: PhaseKind::Teardown,
            });
        }

        let mut st = SchedulerState::new(workers, strategy, max_failures, proj_limits, specs);
        let mut seen_tokens: Vec<LeaseToken> = Vec::new();

        for step in 0..300 {
            st.check_invariants()
                .unwrap_or_else(|e| panic!("seed={seed} step={step}: {e}"));
            total_steps += 1;

            let action = rng.gen_range(100);
            if action < 40 {
                // Dispatch
                st.dispatch(None, Mutant::None);
                for s in &st.slots {
                    if let Some(tok) = s.active_lease {
                        if !seen_tokens.contains(&tok) {
                            seen_tokens.push(tok);
                        }
                    }
                }
            } else if action < 75 {
                // Complete an active lease
                let active: Vec<LeaseToken> =
                    st.slots.iter().filter_map(|s| s.active_lease).collect();
                if !active.is_empty() {
                    let tok = active[rng.gen_range(active.len())];
                    let outcome = match rng.gen_range(10) {
                        0..=5 => AttemptOutcome::Passed,
                        6..=7 => AttemptOutcome::Failed,
                        8 => AttemptOutcome::TimedOut,
                        _ => AttemptOutcome::Crashed,
                    };
                    let non_retriable = rng.gen_range(8) == 0;
                    st.complete(tok, outcome, non_retriable, Mutant::None);
                } else if st.phase_kind == PhaseKind::Normal
                    && st.queue.is_empty()
                    && st.isolated_queue.is_empty()
                {
                    if st.stopped_reason == Some(StopReason::MaxFailures) {
                        total_teardowns_after_max_failures += 1;
                    }
                    st.enter_teardown_phase();
                } else {
                    st.dispatch(None, Mutant::None);
                }
            } else if action < 88 {
                // Fault injection: deliver stale/duplicate/unknown completion and prove strict no-op!
                let fake_tok = if !seen_tokens.is_empty() && rng.gen_range(2) == 0 {
                    seen_tokens[rng.gen_range(seen_tokens.len())]
                } else {
                    LeaseToken {
                        test_id: rng.gen_range(30) as u32,
                        attempt: rng.gen_range(5) as u32,
                        worker_index: rng.gen_range(20) as u32,
                        slot: rng.gen_range(workers + 1),
                        isolated_retry: false,
                    }
                };
                let is_live = fake_tok.slot < st.workers
                    && st.slots[fake_tok.slot].active_lease == Some(fake_tok);
                if !is_live {
                    let snapshot = st.clone();
                    let eff = st.complete(fake_tok, AttemptOutcome::Passed, false, Mutant::None);
                    assert_eq!(
                        eff,
                        TransitionEffect::NoOp,
                        "seed={seed}: stale token mutated state"
                    );
                    assert_eq!(
                        st, snapshot,
                        "seed={seed}: stale token changed state fields"
                    );
                    total_stale_rejected += 1;
                }
            } else if action < 96 {
                // Fault injection: random worker crash
                let slot = rng.gen_range(workers);
                if st.crash_worker(slot, Mutant::None) == TransitionEffect::Changed {
                    total_crashes += 1;
                }
            } else {
                // Fault injection: rare explicit cancellation (SIGINT / globalTimeout)
                if rng.gen_range(6) == 0 {
                    st.cancel();
                } else if st.active_count() == 0
                    && st.phase_kind == PhaseKind::Normal
                    && (st.is_dispatch_blocked()
                        || (st.queue.is_empty() && st.isolated_queue.is_empty()))
                {
                    if st.stopped_reason == Some(StopReason::MaxFailures) {
                        total_teardowns_after_max_failures += 1;
                    }
                    st.enter_teardown_phase();
                }
            }

            // Stop early once drained in teardown or cancelled.
            if st.stopped_reason == Some(StopReason::Cancelled) && st.active_count() == 0 {
                break;
            }
            if st.phase_kind == PhaseKind::Teardown
                && st.active_count() == 0
                && st.queue.is_empty()
                && st.isolated_queue.is_empty()
            {
                break;
            }
        }

        // Liveness drain under fair delivery: ensure every started run terminates cleanly!
        let mut drain_guard = 0;
        while drain_guard < 500 {
            drain_guard += 1;
            st.check_invariants()
                .unwrap_or_else(|e| panic!("seed={seed} drain={drain_guard}: {e}"));
            if st.stopped_reason == Some(StopReason::Cancelled) {
                break;
            }
            if let Some(tok) = st.slots.iter().find_map(|s| s.active_lease) {
                st.complete(tok, AttemptOutcome::Passed, false, Mutant::None);
            } else if !st.is_dispatch_blocked()
                && (!st.queue.is_empty() || !st.isolated_queue.is_empty())
            {
                assert_eq!(st.dispatch(None, Mutant::None), TransitionEffect::Changed);
            } else if st.phase_kind == PhaseKind::Normal {
                st.enter_teardown_phase();
            } else {
                break;
            }
        }
        assert_eq!(
            st.active_count(),
            0,
            "seed={seed}: failed to drain active leases"
        );
        st.check_invariants().unwrap();
    }

    println!(
        "DST 2000 seeds passed: steps={total_steps}, stale_rejected={total_stale_rejected}, crashes={total_crashes}, teardowns_after_max_failures={total_teardowns_after_max_failures}"
    );
    assert!(total_steps > 50_000);
    assert!(total_stale_rejected > 1_000);
    assert!(total_crashes > 500);
    assert!(total_teardowns_after_max_failures > 50);
}
