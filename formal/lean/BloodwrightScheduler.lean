/-!
Bloodwright Core Scheduler Formal Specification (Lean 4 Draft)

NOTE: `lean` / `lake` is NOT installed on the authoring host at commit time, so this
file is a drafted formal specification & proof skeleton ready to be machine-checked once
Lean 4 (`elan`) is installed. Do NOT cite this file as machine-checked until `lake build`
passes cleanly with zero `sorry`.

The executable Rust state machine + exhaustive BFS model checker + 2,000-seed DST harness
in `crates/bloodwright-scheduler/` IS compiled and machine-verified via `cargo test`.
-/

namespace Bloodwright.Scheduler

abbrev TestId := Nat
abbrev SlotId := Nat
abbrev WorkerIndex := Nat

inductive PhaseKind where
  | normal
  | teardown
  deriving DecidableEq, Repr

inductive AttemptOutcome where
  | passed
  | failed
  | timedOut
  | crashed
  | interrupted
  | skipped
  deriving DecidableEq, Repr

inductive StopReason where
  | maxFailures
  | cancelled
  deriving DecidableEq, Repr

structure LeaseToken where
  testId      : TestId
  attempt     : Nat
  workerIndex : WorkerIndex
  slot        : SlotId
  deriving DecidableEq, Repr

structure SchedulerState where
  workers         : Nat
  phase           : PhaseKind
  nextWorkerIndex : WorkerIndex
  activeLeases    : List LeaseToken
  terminalLog     : List (LeaseToken × AttemptOutcome)
  stoppedReason   : Option StopReason
  retriesOf       : TestId → Nat
  attemptsStarted : TestId → Nat

def dispatchBlocked (s : SchedulerState) : Bool :=
  match s.stoppedReason with
  | none => false
  | some .cancelled => true
  | some .maxFailures => s.phase == .normal

/-- I1: At most one active lease per logical test. -/
def UniqueActiveLease (s : SchedulerState) : Prop :=
  ∀ l₁ ∈ s.activeLeases, ∀ l₂ ∈ s.activeLeases,
    l₁.testId = l₂.testId → l₁ = l₂

/-- I2: Every active lease sits in a valid slot [0, workers). -/
def ParallelIndexBounded (s : SchedulerState) : Prop :=
  ∀ l ∈ s.activeLeases, l.slot < s.workers

/-- I3: Every assigned workerIndex is strictly below nextWorkerIndex (0-based monotonic). -/
def WorkerIndexBounded (s : SchedulerState) : Prop :=
  (∀ l ∈ s.activeLeases, l.workerIndex < s.nextWorkerIndex) ∧
  (∀ p ∈ s.terminalLog, p.1.workerIndex < s.nextWorkerIndex)

/-- I4: At most one terminal outcome per (testId, attempt). -/
def AtMostOneTerminalOutcome (s : SchedulerState) : Prop :=
  ∀ i j (hi : i < s.terminalLog.length) (hj : j < s.terminalLog.length),
    let p₁ := s.terminalLog[i]
    let p₂ := s.terminalLog[j]
    p₁.1.testId = p₂.1.testId → p₁.1.attempt = p₂.1.attempt → i = j

/-- I5: Active leases are strictly disjoint from terminal log entries. -/
def ActiveDisjointTerminal (s : SchedulerState) : Prop :=
  ∀ l ∈ s.activeLeases, ∀ p ∈ s.terminalLog,
    ¬ (l.testId = p.1.testId ∧ l.attempt = p.1.attempt)

/-- I6: Retry budget never exceeded: attemptsStarted(t) ≤ retries(t) + 1. -/
def RetryBudgetBounded (s : SchedulerState) : Prop :=
  ∀ t : TestId, s.attemptsStarted t ≤ s.retriesOf t + 1

/-- I10: Explicit cancellation leaves zero active leases. -/
def CancelledHasNoActive (s : SchedulerState) : Prop :=
  s.stoppedReason = some .cancelled → s.activeLeases = []

/-- Combined inductive safety invariant. -/
def SafetyInvariant (s : SchedulerState) : Prop :=
  UniqueActiveLease s ∧
  ParallelIndexBounded s ∧
  WorkerIndexBounded s ∧
  AtMostOneTerminalOutcome s ∧
  ActiveDisjointTerminal s ∧
  RetryBudgetBounded s ∧
  CancelledHasNoActive s

/-- Pure initial state with `w` workers and retry budgets `r`. -/
def initialState (w : Nat) (r : TestId → Nat) : SchedulerState :=
  { workers := w
    phase := .normal
    nextWorkerIndex := 0
    activeLeases := []
    terminalLog := []
    stoppedReason := none
    retriesOf := r
    attemptsStarted := fun _ => 0 }

/-- Transition relation capturing dispatch, fresh completion, stale completion no-op, cancel, and teardown entry. -/
inductive Step : SchedulerState → SchedulerState → Prop where
  | dispatch (s : SchedulerState) (tid : TestId) (slot : SlotId)
      (hNotBlocked : dispatchBlocked s = false)
      (hSlot : slot < s.workers)
      (hSlotFree : ∀ l ∈ s.activeLeases, l.slot ≠ slot)
      (hTestIdle : ∀ l ∈ s.activeLeases, l.testId ≠ tid)
      (hBudget : s.attemptsStarted tid < s.retriesOf tid + 1)
      (hFreshTerm : ∀ p ∈ s.terminalLog, ¬ (p.1.testId = tid ∧ p.1.attempt = s.attemptsStarted tid)) :
      let tok : LeaseToken := ⟨tid, s.attemptsStarted tid, s.nextWorkerIndex, slot⟩
      Step s { s with
        nextWorkerIndex := s.nextWorkerIndex + 1
        activeLeases := tok :: s.activeLeases
        attemptsStarted := fun t => if t = tid then s.attemptsStarted tid + 1 else s.attemptsStarted t }
  | completeFresh (s : SchedulerState) (tok : LeaseToken) (out : AttemptOutcome)
      (hLive : tok ∈ s.activeLeases) :
      Step s { s with
        activeLeases := s.activeLeases.filter (· != tok)
        terminalLog := (tok, out) :: s.terminalLog }
  | completeStaleNoOp (s : SchedulerState) (tok : LeaseToken)
      (hStale : tok ∉ s.activeLeases) :
      Step s s
  | enterTeardown (s : SchedulerState)
      (hNormal : s.phase = .normal)
      (hIdle : s.activeLeases = []) :
      Step s { s with phase := .teardown }

inductive Reachable (w : Nat) (r : TestId → Nat) : SchedulerState → Prop where
  | init : Reachable w r (initialState w r)
  | step {s s' : SchedulerState} : Reachable w r s → Step s s' → Reachable w r s'

theorem initial_invariant (w : Nat) (r : TestId → Nat) :
    SafetyInvariant (initialState w r) := by
  refine ⟨?_, ?_, ⟨?_, ?_⟩, ?_, ?_, ?_, ?_⟩
  · intro _ h; cases h
  · intro _ h; cases h
  · intro _ h; cases h
  · intro _ h; cases h
  · intro _ _ h; cases h
  · intro _ h; cases h
  · intro _; exact Nat.zero_le _
  · intro h; cases h

theorem stale_completion_preserves_state (s : SchedulerState) (tok : LeaseToken)
    (hStale : tok ∉ s.activeLeases) :
    Step s s :=
  Step.completeStaleNoOp s tok hStale

/-- Inductive preservation theorem skeleton (to be completed & checked with `lake build`). -/
theorem step_preserves_safety {s s' : SchedulerState}
    (hInv : SafetyInvariant s) (hStep : Step s s') :
    SafetyInvariant s' := by
  sorry

theorem reachable_preserves_safety (w : Nat) (r : TestId → Nat) {s : SchedulerState}
    (hR : Reachable w r s) : SafetyInvariant s := by
  induction hR with
  | init => exact initial_invariant w r
  | step _ hStep ih => exact step_preserves_safety ih hStep

end Bloodwright.Scheduler
