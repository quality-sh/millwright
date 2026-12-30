# Experiment 05: search for a feedback controller

## Protocol before search

Use a single process. Change admission targets only. Never reorder jobs,
cancel active work, relax the simulator's reservation bound or change how
timeouts and memory failures are scored. Treat all historical traces as
development data. No production dispatch or unseen-project claims.

The packed Grafana trace from run 52751886369 had 162 downward adjustments,
34 while active work still exceeded the old target. Compare the simulated
packed AIMD gate with a version that suppresses repeated CPU cuts during
drain. Keep its emergency cuts. Compare both with a rule search that can
change the structure of the policy, not just tune AIMD thresholds.

Search ordered programs with up to five threshold branches and a fallback.
Mutate the sensor, threshold, direction, action, order, branch count and
cooldown. Include crossover, fresh candidates and pruning. A proposal can
halve, cut by a quarter, hold, add one, grow by half or double the cap.
Once per simulated second observe CPU utilization, current memory, active
age relative to timeout, width relative to pilot, completion progress and
queue state. The full search also gets a CPU stall surrogate, outstanding
request share, oldest request age and change in pass rate per occupied
slot. Run a matched reduced-sensor search. Shrinking drains active work.
Require a new completion for growth, hold while draining and halve on high
memory outside the program. No future capacity, job costs or identities.

* Search: RNG 731, 8 generations of 16 programs on 64 common training
  scenarios at seeds 60000–60063. Advance elites and simplified variants
  to validation on 192 more training-family seeds starting at 61000.
  Select once by mean utility minus 0.001 per branch. Utility is zero for
  failure and 1 plus relative throughput for success. Divide by the best
  of the five Experiment 04 static post-pilot rates, cap the ratio at 1.2,
  and use 1 when all static runs fail. Never omit failed pilots.
* Freeze both programs before evaluation. Use 100 fresh seeds per
  Experiment 04 split beginning at 70000, stratified in the same order.
  Include keeping the pilot, doubling it after the pilot, the original
  simulated AIMD, packed AIMD with and without the drain guard, and
  Experiment 04's linear, neural, one-shot and bounded neural policies.
  Use the exact same exogenous jobs for all of them. Separately stress
  the full program on the same queues with two seconds of stale sensor
  readings, retaining current safety and occupancy checks.
* Report failures by reason, paired gains and losses, geometric mean
  throughput on joint successes, mean utility and cap changes. Include
  paired uncertainty against bounded refresh and packed AIMD. Measure
  controller costs separately from simulated time. Export the full winner
  as plain Rust and check decisions against Python. An improvement on the
  simulator is a reason for further testing, not for production use.

Also score the best hand-written full-sensor seed by training fitness
to separate the effect of search from the controller scaffold. Use a
stratified paired bootstrap with 2,000 replicates on mean utility differences.
Measure whole Python simulation CPU time and isolate the incremental cost
of sensing and decisions by paired reruns of a fixed-width schedule.

### Follow-up after opening the 600 results

The full and reduced winners differ in cooldown as well as sensor, and
the full winner tied its best starting rule on completions. Freeze the two
winners at SHA-256 `29bc793009ee07b3ff551c017541e22357f8122c966ed625f59781d15189740a`.
Use seeds 80000–80599 in the same six groups for a separate matched
diagnostic, with no more fitting. Swap CPU busy for the stall surrogate
at the reduced winner's threshold but keep the full winner's two-second
cooldown. Remove each of the two discovered branches separately. Compare
to the original best seed and bounded neural policy. Also simulate a
sensor reporting an extra 0.2 stall fraction or missing 0.2, clipped to
[0, 1]. These are sensitivity tests, not calibrated Linux PSI errors.
Check how often the two CPU thresholds disagree on the actual three
Grafana traces without trying to infer the outcome of changing targets.

## What the search returned

Both [finalists](discovered/programs.json) retained the manually supplied
age test. They dropped the soft 50% memory hold. The full program raised
the stall threshold from 40% to 60% and kept a two-second cooldown. The
reduced program uses 85% CPU busy and a one-second cooldown. This was
evolutionary program search with hand-written starting points and a small
instruction set. It did not invent the underlying controller from scratch.

The standalone [Rust version](discovered/controller.rs) expects a reading
every second while work is queued. At 78% memory, halve the target. Otherwise
hold while draining or in cooldown. Halve if the oldest attempt has used
40% of its timeout. Hold if more work wanted CPU than available cores for
at least 60% of the second. Otherwise add one slot if a completion occurred
since the previous increase. Respect the reservation limit and wait two
seconds between ordinary changes. This is advice, not a replacement for
production safety, lease or scheduling code.

### First 600 fresh simulations

[Report](discovered/report.json) · [Paired outcomes](discovered/outcomes.jsonl.gz)
· [Full search](discovered/full.json) · [Reduced search](discovered/reduced.json)

Changes are total target changes across the 600 suites. Utility is the
prespecified success-plus-normalized-speed score without a branch penalty.
The last column compares full search to each alternative on joint successes
only. The policies see the same simulated workloads but use their own update
frequencies and guards. In particular, AIMD samples at 250 ms, the search
uses one-second samples, and the learned models run on completion windows.

| Policy | Passed | Timeout | Memory failure | Changes | Utility | Full vs this |
|---|---:|---:|---:|---:|---:|---:|
| Keep initial width | 490 | 108 | 2 | 0 | 1.510 | +7.0% |
| Double after pilot | 440 | 154 | 6 | 506 | 1.433 | −7.2% |
| Earlier simulated AIMD | 476 | 122 | 2 | 51,971 | 1.424 | +22.4% |
| Packed AIMD approximation | 496 | 102 | 2 | 45,059 | 1.437 | +32.6% |
| Packed plus drain guard | 498 | 100 | 2 | 44,435 | 1.448 | +31.5% |
| 28-parameter linear | 501 | 92 | 7 | 2,323 | 1.605 | −3.8% |
| 130-parameter neural | 499 | 94 | 7 | 2,153 | 1.615 | −6.1% |
| Neural once | 498 | 97 | 5 | 417 | 1.593 | −3.3% |
| Bounded neural | 509 | 86 | 5 | 1,146 | 1.618 | −1.3% |
| Best starting rule on training | 521 | 77 | 2 | 10,857 | 1.631 | +2.9% |
| Reduced search | 515 | 83 | 2 | 15,115 | 1.632 | −0.6% |
| Full search | 521 | 77 | 2 | 14,104 | 1.647 | — |
| Full, two-second stale signals | 514 | 84 | 2 | 13,682 | 1.618 | +0.8% |

Full search gained 30 suites and lost five versus packed AIMD, with 491
joint successes. Against bounded neural it gained 16 and lost four, with
505 joint successes. The 95% bootstrap interval for its mean utility
advantage over packed AIMD was +0.169 to +0.250. Against bounded neural it
was −0.002 to +0.061. The latter does not establish overall superiority.
The learned controller also changed its target much less often. The
handwritten seed and searched program each passed one suite the other
failed. The improvement over that seed came chiefly from speed.

| Group, 100 each | Packed | Bounded neural | Full search |
|---|---:|---:|---:|
| Ordinary | 88 | 94 | 95 |
| Unfamiliar quotas | 84 | 89 | 88 |
| Changing capacity | 84 | 81 | 85 |
| Heavy tails | 72 | 73 | 75 |
| Panel variability | 84 | 87 | 90 |
| Contention and underestimated memory | 84 | 85 | 88 |

### What the real measurements tell us

In [Grafana run 52751886369](https://github.com/quality-sh/millwright/actions/runs/52751886369),
using Playwright 1.62.1 and Chromium 151.0.7922.34, all three adaptive
arms passed 128 attempts each with zero dropped trace records. None
reached its configured width. These are diagnostic observations only.

| Limit | Peak overlap | Peak bytes | OOM kills | Valid tests/min |
|---|---:|---:|---:|---:|
| 32 | 10 | 4,406,722,560 | 0 | 0 |
| 64 | 10 | 4,305,637,376 | 0 | 0 |
| 128 | 10 | 5,068,836,864 | 0 | 0 |

For each second with four completed readings of both types, compare mean
CPU busy to 85% and interval-weighted CPU PSI `some` to 60%. Of 355 usable
seconds, both thresholds fired in 123, neither in 83, CPU alone in 138
and PSI alone in 11. Fifteen incomplete seconds were excluded. This is a
comparison of individual sensors, not a replay of unobserved outcomes.
The simulator's time with runnable work over capacity is only a surrogate
for PSI. Its outstanding request count represents one remote stage per
job, not a browser request fanout. Neither threshold is calibrated for a
real deployment.

### Follow-up: isolate the effects

[Second report](discovered/followup.json) · [Second paired outcomes](discovered/followup.jsonl.gz)

| Variation on 600 different queues | Passed | Timeout | Memory failure | Utility |
|---|---:|---:|---:|---:|
| Frozen full | 510 | 86 | 4 | 1.621 |
| Replace stall by CPU busy at identical cadence | 510 | 86 | 4 | 1.620 |
| Remove oldest-attempt branch | 428 | 168 | 4 | 1.380 |
| Remove CPU-stall branch | 501 | 95 | 4 | 1.588 |
| Hand-written starting rule | 514 | 82 | 4 | 1.620 |
| Overstate stall by 0.2 | 512 | 84 | 4 | 1.625 |
| Understate stall by 0.2 | 511 | 85 | 4 | 1.626 |
| Bounded neural | 496 | 99 | 5 | 1.575 |

The age branch recovered 82 otherwise failing suites without losing one,
but reduced throughput by 4.9% on the 428 common successes. This tests
the presence of a branch supplied in the seed, not optimality of 40%.
Swapping in CPU busy traded one success each way. The utility difference
interval was −0.008 to +0.011. The evidence supports having a CPU signal;
it does not establish that the stall surrogate is better.

Across both batches, the full winner passed 1,031 of 1,200 versus 1,005
for bounded neural. It rescued 33 and lost seven, at 0.6% lower throughput
on the 998 common successes. The seed passed 1,035. Search increased
throughput by 2.7% on the 1,030 common successes with that seed, but
exchanged five losses for one gain. The utility improvement over the
seed did not clearly replicate on the second batch. Keep the seed as a
serious baseline. The next live check should record oldest attempt age
and both suggestions in shadow, including which jobs were already slow
at low concurrency. A legitimately long test is not evidence of overload.

### Wall time on identical work

Run `python3 -B walltime.py` to regenerate the [elapsed-time report](discovered/walltime.json).
For a fixed queue, throughput is `60 × job count / elapsed seconds`.
Maximizing throughput minimizes elapsed time **within that queue**. Averaging
relative speedups across queues differs from minimizing total runner time.
Report both, plus failure pairs. A failed run's time is time until failure,
not time to finish the queue. New outcome records include `elapsed_s` even
on failure. Older successful records recover elapsed seconds from the exact
queue size and rate. Older failed durations are unavailable.

Across 998 joint successes the full program took 141,503 simulated seconds
versus 148,870 for bounded neural, saving 7,367 seconds or 4.95% in total.
It was faster 483 times, slower 488 times and effectively tied 27 times.
The geometric mean elapsed-time ratio was 1.006. Ten large savings
contributed 3,156 seconds of the net difference. This is not a consistent
per-suite improvement, nor does it include CI launch, I/O for telemetry,
teardown or the price of reruns.

The fixed-width sensitivity check uses the first 64 `same` queues with at
least 128 jobs from seed 90000 onward. Hold jobs fixed across widths 16,
32, 64 and 128. Provision generous RAM and a one-hour attempt timeout to
isolate slowdown from failures. At two cores, without an extra contention
penalty, 32 beat 128 in 30/64 queues. With the Experiment 03 stress
assumption of 5% extra CPU cost per doubling above eight active attempts,
32 beat 128 in 64/64 queues, taking 6.5% less time in total. At four
cores those counts were 37/64 and 62/64. This illustrates sensitivity
to an assumed penalty; it cannot estimate that penalty.

Legacy Grafana and Miniflux spans in the report check identical 64 test
IDs, full peak activity, successful attempts and zero OOM kills. These
are first-start to last-end spans, not complete CI timings. A valid live
comparison needs the same queue at every width, separate runner and
application hosts, and repeated runs with the order varied. The recent
fixed arms change the number of jobs with width. The adaptive arms had
identical counts but the same peak overlap of ten.

## Cost and reproduction

The comparison loop took 22.1 CPU seconds on this machine. A paired
fixed-admission microbenchmark measured about 8.3 µs per tick in Python
including extra simulation events, feature construction, history and
advice, or 1.77 ms per simulated suite. This is not runner overhead.
The [Rust check](discovered/rust.json) matched 4,800 decisions with 16
bytes of mutable state on this machine. The isolated optimized loop took
about 5.5 ns per call including the harness, excluding collection, IPC and
logging. No online weight update or persistence is needed. The shadow
trace's asynchronous read times do not measure added suite wall time.

Run from this directory with Python 3.12 and `rustc`. The bundled linear
weights come from `student.fit(list(decisions.training(profiles(), True)),
hidden=0)` using the Experiment 04 environment. Refitting the eight-unit
version at the same time reproduced `direct/model.json` byte for byte.
The commands below use the saved weights and one local process at a time.

```sh
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 ../.venv/bin/python -B -m unittest
python3 -B discovery.py
python3 -B contest.py
python3 -B followup.py
python3 -B verify_controller.py
```

The search writes `discovered/programs.json` and both candidate histories.
The comparison and follow-up check the program hash before scoring. To
restore the archived adaptive samples if missing:

```sh
gh run download 52751886369 -R quality-sh/millwright \
  -n mw-zero-patch-3way-results-1 -D data/52751886369
```
