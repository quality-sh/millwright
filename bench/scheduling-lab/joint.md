# Experiment 10: discovering width and order together

## Protocol before selection

Evolve [one rule](joint.py) for initial width, oldest-attempt protection,
stall gate, cooldown, growth, desired local work per core, eligible lookahead
and duration preference. Seed with Experiment 05's full rule and its
combination with the Experiment 09 complementary-work heuristic. Search
128 distinct parameter tuples (eight batches of 16, elite mutation,
ranking crossover and random restarts, RNG 1031). Select the best eight
on 48 training queues (111000–111047); choose one on 96 validation queues
(112000–112095). Freeze it before evaluating. Fitness is zero on failure;
otherwise one plus relative throughput capped at 1.2, normalized by best
successful fixed FIFO at 1, 2, 4 or 8 slots per core, or relative speed
one if none passes. Wall time includes pilot and drain.

Use the existing discrete-event simulator with eligible dispatch. Only
completed observations update family duration estimates. The ranker sees
class hints, active IDs and a bounded ready prefix, not true costs, future
arrivals or capacities. First eligible wins ties. Hard constraints include
a predecessor every 11 jobs, an exclusive resource for family 4, the
reservation ceiling and draining on width cuts. The original controller
handles emergency memory and requires completion feedback to grow.

Test on 400 fresh queues, 50 each of clustered, shuffled, noisy labels,
fractional/unfamiliar quotas, server change, heavy tails, a single busy
upstream and combined CPU/memory stress. Seeds 120000–120399. Generated
12-family browser/API mixtures use rescaled legacy sizes, not measured
per-test CPU labels. Training includes 48–96 jobs, random contention,
class imbalance and occasional wrong hints. Evaluation uses 72–120 jobs.
This is distribution stress, not unseen live applications.

The first evaluation stopped before aggregation: some base queues have
96 jobs while the new generator requested 120. Cap at available length,
restart evaluation on the same seeds with the same frozen program. Training
and validation never request more than 96, so selection is unaffected.

Compare fixed FIFO, fixed greedy, Experiment 05 alone and with greedy,
the selected width alone, the selected ranking alone at fixed width
and the full winner. Report completions, failures and paired elapsed
time on joint successes. Compare utility with 2,000 paired bootstrap
resamples stratified by regime. Equal group weights, no re-selection.
The primary comparison is joint search vs combining the previous two
rules by hand. Simulation excludes host inference and collection costs.

## Selection and synthetic results

[Search history](joint/search.json) · [Frozen winner](joint/winner.json)
· [Report](joint/report.json) · [Per-seed results](joint/outcomes.jsonl.gz)

SHA-256 `eb8e468999e4ea3489bbd267df44817dc9ef4cf6f0dd2f2b4422958a217c4edf`.
Validation fitness 1.7355 versus 1.7063 for the hand combination.
Start at twice the core quota, rounded up and clamped. Keep the old
78% emergency memory cut, drain guard, two-second cooldown and completion
gate. At each second, halve when the oldest attempt reaches **35%** of
timeout, hold at 60% CPU stall, otherwise add one. When admitting, look
at up to **32 eligible groups**. If fewer than ceil(cores) browser-heavy
groups are active, prefer the first such group; otherwise prefer a
non-browser-heavy group. If none matches, take the first eligible group.
No learned timing tie-break. Bounded lookahead does not guarantee fairness
for an unbounded incoming queue.

| Policy | Passed / 400 | Timeout | Target changes | Utility | Joint elapsed vs policy |
|---|---:|---:|---:|---:|---:|
| Fixed FIFO | 315 | 85 | 0 | 1.497 | −8.48% |
| Fixed greedy | 315 | 85 | 0 | 1.499 | −7.35% |
| Experiment 05 width, FIFO | 341 | 59 | 7,168 | 1.653 | −0.01% |
| Experiment 05 width + greedy | 326 | 74 | 7,210 | 1.572 | +0.01% |
| Selected width, FIFO | 343 | 57 | 7,620 | 1.657 | −1.09% |
| Selected rank, fixed | 316 | 84 | 0 | 1.514 | −5.88% |
| Joint | 341 | 59 | 7,729 | 1.654 | — |

Fixed means two slots per core subject to the same reservation limit.
Greedy here uses one local group per core and longest observed family
duration, with a 2 s prior and 35% weight on each new elapsed observation.
This adapts Experiment 09 to multiple cores and cold queues; there is no
preloaded project history or sharing correction. No memory failures
occurred. The last column uses ratios of summed times only on each pair's
joint successes, so the compared populations differ.

Relative to the hand combination, joint rescued 18 suites and lost three.
The stratified 95% interval for mean utility difference was +0.038 to
+0.127. Across the 323 joint successes their total times differed by
about 0.01%. Relative to the selected width alone, joint rescued five but
lost seven (three under server pressure). It saved 396 s across 336
shared successes, with a zero median difference and a 95% utility
interval of −0.038 to +0.031. Relative to the previous width-only rule
joint traded seven successes each way. Search helped compared with the
naive combination, but not clearly compared with width control alone.

The [dependency-free Rust export](joint/controller.rs) assumes valid
normalized readings, positive capacities and prefiltered ready jobs.
[Parity check](joint/rust.json): 4,800 width and ranking pairs matched,
including fractional quotas, threshold boundaries and 31/32/33-job
prefixes. Mutable state was 16 bytes. An optimized harness measured about
26 ns per tick plus pick on this machine, excluding sensor collection,
source analysis, eligibility checks and persistence.

## Controlled browser check

Use the existing 36-job probe on one logical CPU. All six policies get
fresh processes and empty caches in each of four blocks: clustered and
shuffled, first stable and then with the threefold delay shock after a
second. Compare fixed two-slot FIFO, selected width with FIFO, selected
ranking at two slots, previous rules combined, the joint rule, and
Experiment 09 greedy at three slots. Rotate policy order and include
source analysis for ranking arms. This is a diagnostic on familiar probe
bodies, not a holdout. Unlike simulation, the contention input here is
the fraction of the interval with multiple browser jobs in flight,
including setup and wait. It is not measured CPU stall. Use host
MemAvailable and a 30 s nominal age denominator. Check every admission
against the current target, plus isolation constraints and full coverage.

[Raw trials](joint/browser.json) · [Summary](joint/browser-report.json)
· [One-core adapter](joint-policy.mjs)

| Policy | Sum of four full processes | Sum of queue times | Mean test body |
|---|---:|---:|---:|
| Fixed two, FIFO | 17.581 s | 15.719 s | 177.7 ms |
| Selected width, FIFO | 16.027 s | 14.124 s | 183.5 ms |
| Selected ranking, fixed two | 13.777 s | 11.149 s | 128.0 ms |
| Hand combination | 12.687 s | 10.047 s | 140.0 ms |
| Joint | 12.799 s | 10.124 s | 142.8 ms |
| Fixed three, Experiment 09 greedy | 12.527 s | 9.515 s | 149.4 ms |

All 864 bodies passed in 24 queues using Playwright 1.62.1 and Chromium
151.0.7922.34. Full times include cold startup, any source scan, browser
launch, context lifecycle, dispatch, persistence and process exit. The
joint arm's median scan was 226 ms; measured decision bookkeeping was
0.87 ms per queue. Width-only uses the known page/request fixture type
for the overlap sensor without scanning. Fixed-three greedy uses the
earlier 120 ms prior and sharing correction. Joint and hand both grew
from two to three at the first tick in all four blocks. These jobs were
too short to exercise the timeout cut. The joint rule took 27.2% less
time than fixed-two FIFO but 2.2% more than fixed-three greedy. Four
observations per policy cannot establish the order of the close finishers.

Conclusion: retain width-only as the reliability baseline and test
complementary ranking where queue composition suggests interference.
The simple greedy rule remains competitive. Validate the frozen rules
in shadow on independent application families and hosts before changing
Millwright admission. No production dispatch change in this experiment.

## Reproduction

Saved results are overwritten by the commands below. Python 3.12 with
the earlier lab environment for the full tests; the joint search and
simulation use only the standard library. For the browser check use Node
22, TypeScript 5.9.3 and Playwright 1.62.1 via `NODE_PATH`, its matching
headless shell, and an available CPU in place of 2. Run sequentially.

```sh
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 ../.venv/bin/python -B -m unittest
node --test --test-concurrency=1 test_*.mjs
nice -n 12 python3 -B joint.py
nice -n 12 python3 -B joint_eval.py
nice -n 12 taskset -c 2 python3 -B joint_browser.py
python3 -B verify_joint.py
rustfmt --edition 2021 --check joint/controller.rs
```
