# Experiment 12: when does adding workers pay?

In the [packed Grafana control](grafana-joint.md#paired-packed-v8-control),
the previous joint rule more than doubled mean attempt duration for no net
gain in suite time. This experiment keeps that rule's ordering and retrains
the width controller. The unit of reward is a complete suite.

## What changed

The [selected rule](productive/winner.json) starts one slot per available CPU
(round up, respect the cap). It waits at least three seconds and one width's
worth of successful completions. It compares completions per elapsed second
and mean completed duration with the preceding window. If width increased,
rate improved by at most 5%, and duration rose by at least 20%, it restores
the previous target. For example, going from eight slots to ten and still
finishing one job per second while durations rise from four to six seconds
would send it back to eight.

Otherwise it holds at 95% window-average CPU use or 70% memory use, and
grows by a quarter (round up) below those gates. Memory at 78% halves the
target immediately. An oldest attempt at 35% of its timeout also halves it
after two seconds unless already draining. No cut cancels work. The
[Rust implementation](productive/controller.rs) matched Python for 9,600
decisions, with 72 bytes of state on x86-64. The simulator uses simulated
CPU time. The live adapter uses `cpu.stat` divided by elapsed time and
effective CPU quota. Live duration spans reservation to release.

This comparison is a heuristic: work can span windows, and later tests
may simply be harder. A rebound after startup can also disguise a bad
increase. Arm H removes just the rollback check to test its contribution.

## Training

[Training code](productive.py) · [Search log](productive/search.json) ·
[Frozen revision](https://github.com/quality-sh/millwright/commit/3fb6902)

* 96 candidate programs, search seed 1212, 80 training queues starting
  at 131000. The best 12 went to 128 validation queues starting at 132000.
  The search varied starting width, minimum seconds and completions, CPU
  gate, gain and slowdown thresholds, growth fraction and age cut.
* Each block of eight queues contains three mixed, two packed, one
  network-heavy, one server-limited and one capacity-shock queue.
  The mixed cases reuse the Grafana and Miniflux shapes from Experiment 10.
  No Super Productivity data enters training or this evaluation.
* Packed variants use the six development queues in run 52875258163.
  The mean CPU cost at lower overlap was 374.48 CPU seconds / 129 jobs.
  The higher-overlap queues consumed 404.30 CPU seconds at a mean overlap
  of 15.38. We use that difference to center a randomized contention
  penalty. A line through the two mean memory peaks vs peak overlap gives
  a rough memory intercept and slope. These are aggregate estimates,
  not causal measurements. Job variation, waits, server capacity,
  CPU scaling, quotas and memory errors are simulated.
* Failure earns zero. For each identical queue, the fastest successful
  fixed-width run with the same ranking supplies the reference times.
  Success earns `1 + .9 * wall_ratio + .1 * mean_attempt_ratio`, where
  ratios are reference / candidate capped at 1.2. If all fixed runs
  fail, success earns 2. There is no reward for increasing overlap.

## Locked simulation

Seeds 133000–133399, 50 each of packed, different CPU quotas, heavy tails,
combined contention and memory error, clustered, infrastructure shock,
network-heavy and server-limited. See [per-group results](productive/report.json).
Rows compare F with each other arm on identical queues. Time and duration
ratios use only common successes. Attempt means give each queue equal weight.

| Comparator | Passed / 400 | Both passed | F only | Other only | F wall change | F mean attempt change |
|---|---:|---:|---:|---:|---:|---:|
| J: previous joint | 340 | 340 | 24 | 0 | +6.1% | −16.8% |
| H: retrained without rollback | 365 | 363 | 1 | 2 | +1.2% | −4.9% |
| D: approximate packed AIMD | 337 | 336 | 28 | 1 | −20.5% | +8.7% |

F completed 364/400. Fourteen of its 24 additional successes over J came
from the server-limited group. The largest time penalty against J was on
network-heavy queues (+18.0%). H is evidence against crediting rollback
for the reliability gain. The AIMD simulation is an older approximation,
uses first-eligible order, and omits the actual packed runtime. These
results do not establish a win against real AIMD.

## Live protocol

[Two-VM run](https://github.com/quality-sh/millwright/actions/runs/52883697529)
on [09afb1b](https://github.com/quality-sh/millwright/commit/09afb1b5f5aa470d4b9876a4241f13f4e7a8d72a)
uses the working packed V8 runner, shadow telemetry, three unmodified
Grafana 11.4.0 tests repeated 43 times, no retries and a 90-second timeout.
Order at caps 32/64/128: D F J H, H J F D, J D H F. F vs D tests the
whole implementation, F vs J changes width, F vs H isolates rollback.
Grafana is a development workload. This is a fresh measurement on a known
application. Compare only complete successful queues at observed overlap,
and report zero qualifying throughput unless the requested width is reached.

## Live results

[Verified measurements](productive/grafana.json). All 1,548 attempts passed
on separate Grafana and runner VMs. Playwright 1.62.1, Chromium 151.0.7922.34,
four runner CPUs, 8 GiB, no swap. All twelve ordered catalogs matched the
previous run. Each had 129 unique terminal results and complete intervals,
with no retries or skips. No arm reached its cap: **zero valid tests/min**
at the requested widths. These wall times include benchmark login, launch,
source analysis where used, test execution and teardown. They measure
the same work at observed concurrency, not throughput at the listed caps.

| Arm | Cap | Peak attempts | Peak bodies | Mean overlap | Attempt p95 ms | Wall s | CPU s | memory.peak bytes | oom_kill |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| D | 32 | 11 | 11 | 8.19 | 7263 | 82.029 | 279.60 | 4765306880 | 0 |
| J | 32 | 16 | 16 | 11.64 | 10286 | 82.138 | 290.82 | 6819094528 | 0 |
| F | 32 | 15 | 15 | 10.67 | 9865 | 82.243 | 280.80 | 5690138624 | 0 |
| H | 32 | 19 | 19 | 14.14 | 12605 | 81.420 | 287.21 | 6357569536 | 0 |
| D | 64 | 9 | 8 | 7.36 | 6543 | 81.111 | 281.56 | 4841906176 | 0 |
| J | 64 | 23 | 22 | 15.84 | 14461 | 81.306 | 290.21 | 6843027456 | 0 |
| F | 64 | 15 | 15 | 10.43 | 10482 | 84.429 | 287.90 | 6954606592 | 0 |
| H | 64 | 19 | 19 | 13.91 | 14979 | 81.924 | 286.25 | 6769295360 | 0 |
| D | 128 | 11 | 10 | 8.52 | 7074 | 80.619 | 280.02 | 5095587840 | 0 |
| J | 128 | 19 | 18 | 11.51 | 11559 | 83.553 | 287.95 | 6873886720 | 0 |
| F | 128 | 15 | 14 | 10.19 | 9572 | 82.199 | 284.24 | 6205255680 | 0 |
| H | 128 | 19 | 19 | 10.39 | 10675 | 83.949 | 285.38 | 7013765120 | 0 |

Summing unrounded times, D finished in 243.76 s, J in 247.00 s, F in
248.87 s and H in 247.29 s. Mean attempt durations were 4.94, 8.07,
6.54 and 7.96 s respectively. F reduced attempt duration by 19.0% vs J,
but took 0.8% longer overall. Compared with D, F took 2.1% longer and
used 1.4% more CPU. D beat F at each cap. No ranked arm reordered any
jobs. This is one VM pair and one repeated file; small time differences
do not establish a general ranking. Keep AIMD as the control.

### What happened after rollback

All F and H width decisions matched the frozen Python rule on replay.
F backed out three, two and three increases respectively, excluding
memory cuts. **All eight were restored at the next width change**, 3–15
seconds later. At cap 64, F cut its target from 12 to 9 with 12 still
active. Nine attempts then finished in three seconds and the target
rose to 12 again. The window counts completions of work already in flight
before the cut. Once width falls, the comparison against a lower width
no longer applies, so growth can resume from CPU and memory headroom
alone. Against H, enabling rollback cut mean attempt time by 17.9%
but added 1.58 s to total suite time.

The next hypothesis to test is to remember a rejected width and require
fresh work admitted after draining before trying it again. This result
does not show that waiting longer would improve wall time.

## Reproduce

From `bench/scheduling-lab` in a scratch checkout:

```sh
python3 -B -m unittest test_productive test_simulator test_joint
python3 -B productive.py --train
python3 -B productive.py --evaluate 2115f826a3c517164623b64b683906c77d36fc2a41f15e0217210db876304e65
python3 -B verify_productive.py
gh run download 52883697529 -R quality-sh/millwright -n mw-zero-patch-3way-results-1 -D data/52883697529
python3 -B productive_live.py data/52883697529
```
