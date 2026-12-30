# Experiment 04: direct training before distillation

Development protocol. Freeze choices before scoring fresh simulations.
No production runner changes. Retain experiment 03 and its seeds separately.

* Use the same five guarded caps, simulator and FIFO semantics. Start with
  ceil(2 × CPU quota) capped by the reservation limit. Reconsider the cap
  after that many completions and then every max(8, initial width)
  completions while work is queued. Do not cancel in-flight jobs.
  Update observations, not weights, during a suite. No future state,
  template identity, raw errors or post-decision timing is available.
* Training: 1,536 seeds beginning at 20,000. Draw ordinary and changing
  server capacity scenarios and randomize CPU contention and the memory
  estimation error. Compare original distributions to augmentation at
  equal scenario budget. Rescale successful archived duration samples to
  mean one and use them to redistribute sizes within a queue. Use Grafana
  dashboards, data sources and another Miniflux run for augmentation;
  reserve the panels distribution for stress. Never train on an actual
  failure duration as fast successful work.
* Select one decision per training scenario, either the initial decision
  or a later decision after a common randomized cap. Fork the same state
  by deterministic replay. Hold each candidate through the remaining queue.
  For each distinct effective cap, label failure and relative remaining
  throughput among successful choices. If all fail, teach risk only.
  Ignore scenarios that never reach the decision. Give each scenario equal
  training weight, independent of the number of distinct caps.
* Direct supervision. Compare a linear two-output predictor, a single
  hidden layer of 8 tanh units with two sigmoid outputs, and the same
  hidden width trained for normalized valid throughput alone. Predict
  conditional speed and failure probability with squared error and binary
  cross entropy. Rank by speed × (1 − risk) − risk. Also compare the
  same predictions without the extra risk penalty, and the same trained
  model with only one decision. Compare against keeping width, doubling,
  the simulator AIMD approximation, and refitting the earlier ridge on
  first decisions. No teacher or checkpoint search. Use fixed optimizer
  settings, model seed and training duration.
* Evaluation: beginning at seed 40,000, 100 fresh scenarios each for new
  draws, disjoint quotas, server changes, independent heavy tails, reserved
  panel shapes and combined contention + memory stress. Report all failures,
  geometric throughput ratio on pairs where both policies succeed, and
  Brier score for holding the first selected cap. Never score a hold
  forecast against a run that subsequently changed its cap. Preserve
  per-group results. Inspect the matched static five-cap outcomes as an
  opportunity check; a changing policy can beat all five.
* Capacity diagnostic: train at 1/4 and full budget. Compare the linear
  model and tiny network at the same budget. Check for identical observations
  with conflicting outcomes under unseen future server changes. Consider
  a larger teacher only if there is evidence that available inputs support
  better predictions and the direct student has stopped improving.
* All projects are development families. Additional archived distributions
  are not evidence of transfer to new applications. The simulator's known
  high-width errors, synthetic resource split and missing interaction types
  still apply.

Training details: standardize the 13 observation and action features on
training rows only. Full-batch Adam, 300 updates at 0.03, seed 731,
L2 penalty 0.0001 on non-bias terms. Fold normalization into the first
layer and round parameters to FP32 for inference. Fixed architecture and
weights across the six evaluation groups. Report the primary model even
if an ablation does better. Compare quarter-budget fits on the first
384 seeds, not a sample of individual labels.

### Follow-up after the first 600 scenarios

All 18 new failures relative to choosing once had at least one upward
move above the initial recommendation. Freeze the student at SHA-256
`a801f1cff46d10ad21514c91000f883766bf1120917363f23646eb0575cf0acc`.
Use seeds 50,000–50,599 with the same six groups. Test one intervention:
keep refreshing predictions but clamp subsequent recommendations to the
first recommendation. Compare to unconstrained refresh, one decision and
keeping initial width on these new matched scenarios. Count all failures
and geometric throughput on joint successes. This is exploratory and still
uses the same simulator families.

## What happened

The first comparison used [600 simulated suites](direct/report.json).
Below, share is the mean fraction of the fastest of five static choices
on the 520 scenarios where at least one static choice succeeded. For
that metric a failure counts as zero. Failures in the second column are
over all 600. Brier is mean squared error of predicted failure probability,
lower is better, averaged over distinct caps per first decision. Only
568 suites reached a first decision with work still queued.

| Preference | Failures | Share | Brier |
|---|---:|---:|---:|
| Keep pilot | 109 | 80.62% | — |
| Double pilot | 155 | 81.59% | — |
| Simulated AIMD | 136 | 69.88% | — |
| Earlier ridge refit on first decisions | 113 | 87.53% | — |
| Linear, quarter budget | 94 | 88.88% | 0.1026 |
| Linear, full budget | 103 | 88.30% | 0.1006 |
| Eight hidden units, quarter budget | 116 | 86.14% | 0.1208 |
| Eight hidden units, full budget | 110 | 88.80% | 0.0933 |
| Full, original shapes only | 111 | 89.00% | 0.0904 |
| Full, throughput only | 122 | 89.08% | — |
| Full, two heads without extra penalty | 124 | 87.58% | 0.0933 |
| Full, choose once | 100 | 88.92% | 0.0933 |

The unpenalized selection has identical per-cap predictions to the
two-head model. Its selected-cap Brier is 0.1057 versus 0.0975 for
penalized selection. Per-cap Brier for both is 0.0933.

The risk penalty improved the failure count. Extra duration distributions
showed no clear overall benefit. The model refreshed 7,266 times and
changed caps 2,075 times. Relative to choosing once, it saved eight suites
and lost 18 (13 timeouts and five memory failures). Among their 482 joint
successes, refresh increased geometric mean throughput by 2.6%.
The training targets assume a cap will be held. Repeatedly overriding that
assumption changes the problem. [Per-seed outcomes](direct/outcomes.jsonl.gz)
retain changes, initial choices, failures and rates.

### Frozen ceiling test

The [second comparison](direct/ceiling.json) has different seeds. Here
`student` means bounded refresh and `refresh` means unrestricted. Run all
comparisons within this second set. The ceiling prevented 17 net failures
versus unrestricted refresh and six versus deciding once. It also cost speed.

| Alternative | Successes / 600 | Joint successes with bounded | Bounded throughput vs alternative |
|---|---:|---:|---:|
| Keep pilot | 497 | 493 | +11.8% |
| Unrestricted refresh | 494 | 493 | −3.4% |
| Choose once | 505 | 505 | −1.8% |
| Bounded refresh | 511 | 511 | — |

The bounded controller made 1,205 cap changes instead of 2,290. Against
choosing once it gained six successful suites without losing any, but the
mean share of the best static choice fell slightly from 90.53% to 90.08%.
No throughput comparison above is a wall-time measurement on Playwright.

### Teacher decision

The full student improved over its quarter-budget fit on both average share
and all-cap risk error. A 28-parameter linear model was competitive. There is
no evidence yet of a student capacity plateau. For the 93 ordinary scenarios
with a pilot, branch a second future 1 ms later with eightfold lower server
capacity. In 46 pairs at least one success label changed. In 21 of the 78
pairs with viable choices in both futures, no single cap was within 5% of
the best rate in both. The pilot observations were identical by construction.
A teacher given the same observations cannot identify which of those futures
will occur. A useful next check is better recent pressure measurements and
training against subsequent policy decisions rather than holding forever.

## Inputs, implementation and reproduction

[Shape data](data/shapes.json) store only duration samples and audit fields.
The additional distributions are the 47 successful dashboard and 28 panel
cases in the [stock Grafana W=16 trace](https://github.com/quality-sh/millwright/actions/runs/52730930378),
32 repeated datasource successes in [packed Grafana](https://github.com/quality-sh/millwright/actions/runs/52739772112),
and 128 categories in [packed Miniflux](https://github.com/quality-sh/millwright/actions/runs/52158470242).
The stock run had four dashboard failures, seven panel failures and one
panel timeout, so its valid throughput was zero. Its successful durations
are a biased shape sample, not true costs. No observed failures were relabelled
as successful jobs. The 28 panel durations were reserved for stress, not an
unseen application. Randomly multiply each job's three stages by a sampled
duration and renormalize total work in the queue. This varies dispersion
without changing total work or hardware.

Training produced 1,356 usable decision points, including 588 later points,
from 1,536 scenarios. The other 180 did not reach the requested decision.
There were 5,969 distinct candidate labels, 1,155 failures. The unaugmented
control used identical scenario seeds and 1,360 reachable decisions.
No future labels are passed to the policy. Captured hold outcomes are
used only in offline supervision and scoring. `hold_brier` is for the
initial selected cap assuming it was held. `all_brier` covers all feasible
first caps. The student takes 13 inputs, including observed deadline and
memory pressure, oldest active age and candidate size. The hidden layer
and two outputs have 130 weights and biases in total, 520 bytes as raw
FP32. The JSON includes feature order and readable weights. Python uses
double arithmetic with FP32-rounded parameters. One five-cap score took
about 58 µs on this machine (seed 20,000, median of five 5,000-call batches),
including candidate construction, excluding telemetry and window aggregation.
No model persistence or weight update occurs between observations.

From `millwright-lab/` with Python 3.12.3 and NumPy 2.5.5 for training:

```sh
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
python -B -m unittest
python -B study.py --out /tmp/opencode/mw-direct
python -B ceiling.py
```

`study.py` generates both training sets and the six evaluation groups.
`ceiling.py` uses the bundled [frozen weights](direct/model.json). A fixed
hash guards against inadvertently testing a different model. Scoring
and inference require only the standard library. Experiment 03's caveats
about simulated controls and the estimated memory limit still apply.
