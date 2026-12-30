# Experiment 03: synthetic worker limits

Question: after observing a common start, can a tiny fitted preference
choose a better worker limit than a fixed multiplier or a pressure rule?
This is a simulator development exercise, not an evaluation on new projects.

## Design fixed before looking at the scores

* Use only the archived Grafana and Miniflux development streams from
  experiment 02. Bootstrap relative job sizes at W=8. Anchor average
  wall time at W=8 and estimate a linear memory reservation from W=8,16.
  Check unperturbed predictions against the other available widths.
  Timing at larger widths is not used to fit the generator. These streams
  have already been inspected; the checks are diagnostics, not holdouts.
* Treat each job as an independently eligible group in a FIFO. Model
  runner CPU, network wait, shared application work and final runner CPU.
  Draw work once per scenario, not once per policy. Start time determines
  exposure to shocks. Keep elapsed time including pilot and drain. Timeout
  or memory exhaustion means zero useful throughput for the whole scenario.
* Compare five caps: half, one, two, four and eight times a common initial
  width of ceil(2 × CPU quota), clipped to [1,128] and a shared memory
  guard. Apply the cap after one initial width of completions. Do not kill
  work on a reduction. Use only observed prefix statistics for learning,
  never profile identity, true service demand, pending job durations,
  future environment changes or post-decision outcomes.
* Training labels: whole-suite throughput divided by the best valid
  throughput of the five choices on the same scenario, zero for failures.
  Skip training on scenarios where all five fail. Fit five linear scores
  with L2 penalty 1. Also select the best single multiplier on training.
  Compare to keeping initial width, a CPU/latency rule, and an AIMD
  approximation running from the start. The best of the five choices in
  hindsight is a reference, not a universal bound on other policies.
* Seed 731. Train 320 scenarios. Score 80 new seeds in each of four
  groups: same generator, unfamiliar quotas, abrupt capacity changes,
  and independent heavy-tailed workloads without an archive template.
  Keep groups separate. Report each policy's mean share of best fixed
  choice on recoverable scenarios, plus failures over *all* scenarios.
  The paired comparison is against the training-selected constant.
  Count scenarios, not jobs, as units. No tuning on these scores.
* One local process. No browsers, network or real benchmark. These jobs
  have no serial dependencies, retries, lease or isolation semantics.
  The simulation cannot certify correctness, observed live capacity or
  a speedup. Reserve entire unseen application families for real evaluation.

## Exploratory sensitivity check after the first pass

Freeze `synthetic/model.json` at SHA-256
`ee98202463e151fdd38c8f616aa74d83fa5fae880147746784e4c3450bd2d371`.
Recreate the same 320 evaluation scenarios; confirm every baseline label
reproduces before changing the simulation. Keep policies and jobs fixed.
Apply two deliberately adverse assumptions separately and together:

* Charge 5% extra CPU work per doubling of active attempts above eight,
  implemented as reduced effective processing capacity. This is a stress
  parameter motivated by the span residuals, not a measured CPU effect.
* Active jobs consume 25% more memory than reserved. The guard still uses
  the original estimate. Telemetry sees actual use; unanticipated exhaustion
  fails the suite. No retry, no additional penalty for memory vs timeout.

Report paired results against both keeping the pilot and the fixed multiplier
chosen in training. Use geometric mean throughput ratio only for pairs with
two successes. Keep failures in the primary scores. Do not treat these
replays of the same seeds as new independent samples.

## Results

**Keeping the pilot width completed more suites.** Doubling it was the
best constant on the training objective. The learner mostly improved on
doubling by avoiding timeouts, not by getting work done faster.

The [dataset](synthetic/episodes.jsonl) contains 101,696 distinct job
positions before replay, not 101,696 independent observations. Of 320
training scenarios, 298 had at least one successful choice. The fitted
[model](synthetic/model.json) has 45 coefficients. Of 320 evaluation
scenarios, 264 had at least one successful choice. The table gives mean
percentage of the best of five rates on those recoverable scenarios.
Each failed schedule gets zero. Failures in the last column count **all**
evaluation scenarios. See the [per-group scores](synthetic/report.json).

| Policy | New seeds | New quotas | Server change | Heavy tails | Failures / 320 |
|---|---:|---:|---:|---:|---:|
| Keep initial width | 85.6 | 84.9 | 75.3 | 83.3 | 68 |
| Double initial width | 87.8 | 87.3 | 79.0 | 75.0 | 92 |
| Pressure rule | 79.4 | 88.2 | 79.8 | 77.9 | 87 |
| Learned preference | 95.3 | 93.2 | 82.0 | 79.9 | 75 |
| AIMD approximation | 75.5 | 80.8 | 67.8 | 43.5 | 82 |
| Recoverable / 80 | 70 | 70 | 70 | 54 | — |

The learner alone finished 17 scenarios that doubling failed, with no
reverse cases. Where both finished, its geometric mean throughput was
1.7% lower over 228 pairs. Against keeping the pilot, it gained one success,
lost eight and delivered 13.0% higher geometric mean throughput across 244
joint successes. These are different comparisons on different subsets.

The [sensitivity run](synthetic/sensitivity.json) reproduced the original
320 evaluation rows exactly before perturbation. Extra contention alone
left the model at 75 failures. With both perturbations, it failed 100
times including 29 memory failures. Keeping the pilot failed 84 times
and doubling failed 120 times. A model preference should remain subordinate
to measured memory headroom. A useful next test is whether a conservative
gate can abstain when memory growth or workload variability is uncertain.
That needs fresh evaluation data.

### How close are the unperturbed traces?

The reference uses the measured 64-job W=8 order and relative durations,
with an assumed 80:8:12 split for CPU, network and application demand.
Scale all stages together to match mean attempt duration at W=8. Compare
first-start to last-finish spans in seconds, not process launch or teardown.

| Application | Workers | Archived span | Simulated span | Error |
|---|---:|---:|---:|---:|
| Grafana | 16 | 59.31 | 58.14 | −2.0% |
| Grafana | 32 | 64.34 | 56.66 | −11.9% |
| Miniflux | 16 | 17.77 | 17.50 | −1.5% |
| Miniflux | 32 | 18.88 | 17.47 | −7.5% |
| Miniflux | 64 | 18.91 | 17.48 | −7.6% |

At higher widths the simulator underestimates contention. Do not treat
the fitted ranking of high widths as evidence for increasing real limits.

## Reproducing a scenario

From `millwright-lab/`, use `python3 -B synthesis.py --out /tmp/opencode/mw-synth`.
Each JSONL row gives the split, source, seed, resource assumptions, initial
width, observed features in model order, realized targets, rates in jobs/min,
failure reasons and AIMD comparison. Only `features` goes to the learner;
`rates` defines the five targets. An empty feature list indicates that the
pilot did not finish. Equal targets can result from the guard or rounding.
Each seed regenerates the complete job list without storing expanded traces:

```python
from synthesis import draw, profiles
from simulator import run

world, jobs, source = draw(profiles(), 'same', 1051)
events = []
result = run(world, jobs, world.initial, multiplier=2, trace=events)
print(source, world, result, events[:2])
```

Use `same` to regenerate rows labelled `train`. Training seeds are
731–1050. Subsequent groups use 80 consecutive seeds each in table order.
Use `python3 -B sensitivity.py` to replay the bundled model and original
rows. The model is frozen after fitting; the policy observes the pilot
and makes one choice, with no online weight updates.

### Assumptions and limits

* Each job alternates CPU, network wait, application work, CPU. CPU
  phases split local work equally. CPU and application stages each share
  their own capacity equally up to one unit per job. Network delays
  overlap freely. A single fixed deadline applies from start to finish.
  Memory is a base plus a per-active-job reservation; the cap is set at
  85% of RAM. Pressure samples include neither cache residency nor GC.
* Draw 96, 160 or 224 jobs; 1–16 training cores, 0.5–64 in the disjoint
  quota set, 2–32 GiB memory and 1–32 server units. Randomize speed,
  demand split, jitter, per-job memory and startup delays for the first
  server slots. Server changes scale capacity by 1/8, 1/4 or 4 at a fixed
  simulated time. The independent group uses capped Pareto job sizes.
* The model observes CPU use, memory fill, p95 duration relative to
  deadline, remote time share, p95 spread, width headroom, suite size
  relative to pilot width, CPU quota and a constant. Remote time includes
  network wait. Its per-job measurement is an assumption, not a signal
  available in all runner versions. The pressure control uses CPU, memory
  and deadline thresholds. The AIMD comparison uses 250 ms samples,
  first-job exclusion, a 24-completion window and 1.5 s shed cooldown.
  It operates on simulated utilization with aggregate admissions. It does
  not execute the native scheduler, and can outperform all five choices.
* On this machine with CPython 3.12.3, seed 1051's two-completion prefix
  took about 6 µs for feature construction and choice from in-memory
  observations, and parsing model JSON took about 13 µs. Medians of five
  batches of 3,000 calls. These omit live collection, IPC, disk access and
  scheduling. No persistence or updates occur on the inference path.
