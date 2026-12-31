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
