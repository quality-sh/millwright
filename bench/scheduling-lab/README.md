# Millwright adaptation lab

Standalone replay of [Millwright's two-VM Grafana workflow](https://github.com/quality-sh/millwright/blob/c82892d03e4732d142e265f651dd24e7ee427eb9/.github/workflows/zero-patch-two-vm-bench.yml).
See [the protocol](protocol.md) for the prediction targets and exclusions.
The lab uses archived traces, simulators and isolated browser probes.

The [two-VM Grafana trial](grafana-joint.md) loaded the frozen Rust rule
only for an opt-in benchmark. On the working packed V8 runner, both policies
passed 387/387 attempts. Joint scheduling increased overlap and took 3.7%
longer overall. Neither policy reached the requested concurrency.
The [completion feedback experiment](productive.md) retrains width with a
cost for slowing down individual attempts and tests whether undoing a
width increase helps. The [joint ranker](joint/controller.rs) stays frozen.
The Rust module has no external dependencies or Cargo workspace changes.
The lab's historical loopback and low-width probes are mechanism checks,
not qualifying Millwright performance benchmarks. For live measurements
follow the [repository benchmark invariants](../../AGENTS.md).

### Local checks

From the repository root, with Python 3.12, Node 22 and Rust installed:

```sh
npm ci --ignore-scripts
python3 -m venv bench/.venv
bench/.venv/bin/python -m pip install numpy==2.5.5 scipy==1.18.1
cd bench/scheduling-lab
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 ../.venv/bin/python -B -m unittest
node --test --test-concurrency=1 test_*.mjs
rustfmt --edition 2021 --check joint/controller.rs discovered/controller.rs
```

The simulator inputs, frozen search results and derived reports are
included. The original GitHub Actions downloads, host identifiers,
browser sessions and tunnel handoffs are excluded. Historical replays
that use raw Actions events need the downloads documented in their
experiment notes. Run commands in those notes from this directory.
Some scripts overwrite generated reports; use a scratch checkout for
reproduction.

## Experiment 12: completion feedback

[Method and results](productive.md) · [Rust rule](productive/controller.rs) ·
[Paired simulations](productive/report.json)

On 400 new simulated queues the retrained rule finished 24 more suites
than the previous joint rule. It took 6.1% longer on their common successes.
Turning off just the rollback check improved simulated wall time by about 1%.
On [Grafana](productive.md#live-results), retraining cut individual duration
by 19% vs the previous joint rule but took 2.1% longer overall than AIMD.
Every rollback was reversed at the next width change.

## Experiment 10: joint discovery of concurrency and job selection

[Method and results](joint.md) · [Rust rule](joint/controller.rs) ·
[400 simulated queues](joint/report.json) · [Chromium probe](joint/browser-report.json)

The frozen rule passed 341 of 400 simulations versus 326 for a hand
combination and 343 for the selected width rule alone. In a controlled
one-core mixed workload it beat fixed two-slot file order, but not the
earlier fixed three-slot greedy ranker. There is no clear general winner.

## Experiment 09: bounded planning and online correction

[Method and results](hybrid.md) · [Ranker](hybrid.mjs) · [Browser comparison](hybrid.json)

Compare first-eligible dispatch, greedy ranking, a bounded offline plan
and a hybrid on identical constrained queues. Time the entire Node process
including browser launch, source analysis, local history and teardown.
The [larger simulation](data/hybrid-scale.json) covers 60 queues of 87
jobs each, including noisy classifications and server contention.
Across the 48 controlled browser queues, greedy saved 19.1% and hybrid
13.9% on summed wall time against file order. Keep greedy as the baseline
for any live evaluation.

## Experiments 06–08: source hints, interference and an exact reference

[Method, costs and results](fingerprints.md) · [Source and probe report](envelope.json)
· [Chromium comparison](dispatch.json)

Following fixtures exposed navigation in all 87 archived Grafana cases, but
test-body features predicted duration better. On six controlled Playwright
bodies sharing one logical CPU, a cheap online rule came close to the best
simulated order when replayed in Chromium. A fresh Node process to scan
the source cost more than the time saved on this tiny queue. These are
lab probes, not production scheduling results.

## Experiment 05: algorithm discovery

[Protocol and results](discovery.md) · [Rust controller](discovered/controller.rs)
· [Comparison](discovered/report.json) · [Matched follow-up](discovered/followup.json)

Evolutionary search selected two conditions: the oldest attempt's fraction
of its timeout and a CPU-stall estimate. Across two synthetic batches the
controller completed 1,031 of 1,200 suites versus 1,005 for bounded neural
advice and 1,035 for its best hand-written starting rule. It ran 2.7% faster
than that starting rule on common successes. Most of the reliability benefit
came from the age check supplied in the seed. Live benefit is untested.

## Experiment 04: repeated advice and failure risk

[Training protocol, results and reproduction](student.md) ·
[130-parameter model](direct/model.json) · [600-scenario comparison](direct/report.json) ·
[600 fresh scenarios with a cap on later increases](direct/ceiling.json)

The tiny model estimates remaining speed and failure risk for each feasible
worker count. Repeated updates helped reliability when bounded by the first
recommendation. In the fresh simulation the bounded policy completed 511
suites, compared with 505 for choosing once and 494 for unrestricted
refresh. It delivered 1.8% less throughput than choosing once across their
505 joint successes. A larger teacher has not yet been justified.

## Experiment 03: synthetic schedules

The [simulator and synthesis study](simulation.md) replays the same queue
under five worker limits and an AIMD approximation. It generated 640
scenarios containing 101,696 jobs. On the 320 evaluation scenarios the
learned preference succeeded 245 times, compared with 252 for keeping
the initial width and 228 for the fixed multiplier selected in training.
The learned choice traded reliability for speed relative to keeping the
initial width. Results are synthetic; the policies did not dispatch live tests.

```sh
python3 -B -m unittest
python3 -B synthesis.py --out /tmp/opencode/mw-synth
python3 -B sensitivity.py
```

The first command checks all three experiments. The second regenerates the
[training and evaluation rows](synthetic/episodes.jsonl), [model](synthetic/model.json)
and [report](synthetic/report.json) in a new directory. The last one checks
the bundled frozen model and writes [sensitivity results](synthetic/sensitivity.json).
Python 3.12.3, standard library only. Use `--out` for alternate datasets.

## Experiment 02: learning while there is work left

[Protocol](waves.md) · [benchmark commit](https://github.com/quality-sh/millwright/commit/02441cbe406c9ed51fbab903aea55099577d6b77) · [two-VM run](https://github.com/quality-sh/millwright/actions/runs/52732743500)

The two-VM dispatch was cancelled before either job started. Only the
archived replay is available.

```sh
python3 -B -m unittest
python3 -B waves.py legacy data/legacy > legacy.json
```

### Archived development traces

The older runner ran 64 curated cases per stream. These data do not measure
the new runner or establish performance on upstream suites. `data/legacy/`
retains just the inputs used from `results.json` and `steps-millwright-w*.json`
in [Grafana](https://github.com/quality-sh/millwright/actions/runs/52183879126)
and [Miniflux](https://github.com/quality-sh/millwright/actions/runs/52102576965).
See [all scores and archive metadata](legacy.json).

Duration error as a percentage of observed duration, lower is better.
Warm counts starts after the first successful completion. Fit counts starts
after the first **warm** completion. Only those starts can benefit from the
correction: the first wave establishes the scale and the second supplies
the first residuals. Bias is the exploratory intercept-only control.

| Project | W | Warm | Fit | Median | Slot | EMA | Bias | Five features |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Grafana | 8 | 56 | 48 | 5.38 | 5.89 | 5.62 | 4.41 | 4.70 |
| Grafana | 16 | 48 | 32 | 3.87 | 4.43 | 4.17 | 4.12 | 3.23 |
| Grafana | 32 | 32 | 0 | 4.46 | 6.93 | 6.18 | 4.46 | 4.46 |
| Miniflux | 8 | 56 | 48 | 10.80 | 12.65 | 10.86 | 9.78 | 9.92 |
| Miniflux | 16 | 48 | 32 | 13.84 | 13.46 | 12.91 | 8.70 | 8.13 |
| Miniflux | 32 | 32 | 0 | 13.39 | 17.04 | 16.43 | 13.39 | 13.39 |
| Miniflux | 64 | 0 | 0 | — | — | — | — | — |

The single correction wins both 8-worker streams. The five-feature learner
wins both 16-worker streams. This is too little evidence to select a model
by width. Cold errors were 81–98% with the shared 500 ms fallback. This
suggests checking the value of a prior separately from online corrections.

The Python loop took 0.32–0.71 ms per 64 attempts for the five forecasts
combined on this machine. State was 854–1,304 bytes including baselines;
serialization, temporary file write, flush and fsync took 0.39–1.36 ms per
stream. Single observations only. No resource samples exist in this archive.
These timings exclude parsing and sorting, and do not measure live tracing.

## Experiment 01 result

The [new main run](https://github.com/quality-sh/millwright/actions/runs/52729623249)
reproduced a high-concurrency failure, but earlier batches did not predict
later ones consistently. One batch had an OOM kill, so the predeclared pooled
score is unavailable. The [full audit](results.json) includes exact memory
peaks in bytes, OOM kills, both overlap counts, and per-batch predictions for
each run. The old run is [52709164721](https://github.com/quality-sh/millwright/actions/runs/52709164721).

| Workers | Mode | Passed | Peak attempts / bodies | memory.peak | oom_kill | Valid tests/min |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 16 | B | 16 | 16 / 16 | 4144218112 | 0 | 65.25 |
| 16 | C | 16 | 16 / 16 | 3227590656 | 0 | 66.80 |
| 32 | B | 32 | 32 / 32 | 7812284416 | 0 | 65.22 |
| 32 | C | 32 | 32 / 32 | 4402708480 | 0 | 74.15 |
| 64 | B | 0 | 64 / 23 | 8044761088 | 0 | 0 |
| 64 | C | 64 | 64 / 64 | 7508033536 | 0 | 73.34 |
| 128 | B | 1 | 128 / 1 | 8589938688 | 1 | 0 |
| 128 | C | 22 | 128 / 22 | 5220483072 | 0 | 0 |

Absolute error in mean attempt duration, seconds. History and calibration are
available before launch. Setup and combined use 20 seconds of observations.

| Workers | Mode | History | Calibration | Setup | Combined |
| ---: | --- | ---: | ---: | ---: | ---: |
| 32 | B | 8.81 | 5.87 | 8.52 | 5.60 |
| 32 | C | 6.54 | 4.23 | 5.86 | 3.61 |
| 64 | B | 0.61 | 4.92 | 0.61 | 4.92 |
| 64 | C | 0.92 | 5.13 | 1.12 | 4.95 |
| 128 | B | excluded | excluded | excluded | excluded |
| 128 | C | 1.07 | 4.04 | 1.32 | 4.28 |

At 64 workers in C, 56 attempts were still in setup at 20 s, yet all 64
passed. The historical pre-body failure estimate was 18.75%; setup progress
adjusted it to 16.67%. In B, 41 failed before the body and 23 after entering
it. B's 33.83 s mean looks faster than C's 49.61 s only because failures
count in this diagnostic. Optimising raw duration could reward a broken run.

No adaptive policy controlled these runs. Each launched all attempts within
5 ms in the new build. Even a perfect 20 s signal could only inform later
admissions. Test the timeout control below before attributing failures to
the server, then use a multi-wave workload to assess admission decisions.

## What counts as generalisation

Grafana is a development project. The fresh run is a time holdout for
experiment 01 only. Both runs repeat the same upstream test. Miniflux,
XYFlow and Lexical are also development projects because prior exploration
has informed the design. Keep forks, versions and repeated runs of each
application together. No new seed, commit or worker count makes one of
these projects an unseen application.

For a transfer experiment, choose untouched application families before
looking at outcomes. Freeze the project list, code, priors, feature set,
thresholds, update rule, baselines and metrics before the first evaluation.
Do not use evaluation projects to train the prior or choose a checkpoint.
If a result influences a design change, retire that family to development.

Report cold start separately from adaptation. Start each held-out project
with a fresh copy of the frozen prior and no project history. Score each
prediction before updating from observed results. Only carry history forward
within that project's chronological stream. Compare against the same baseline
with access to the same history. Report individual projects and an equal-weight
project average, including failures. Hold out hardware independently to
distinguish new projects, new hardware and both together.

## Replay

From this directory, with Python 3.10+ and GitHub CLI:

```sh
gh run download 52709164721 -R quality-sh/millwright -n mw-zero-patch-3way-results-1 -D data/52709164721
gh run download 52729623249 -R quality-sh/millwright -n mw-zero-patch-3way-results-1 -D data/52729623249
python3 -B -m unittest
python3 -B replay.py data/52709164721 data/52729623249 > results.json
```

`B` is the new runner with ordinary contexts. `C` enables packed renderers.
Both use the native engine. `peakOverlap` counts overlapping attempts including
setup; `body_peak` counts overlapping test bodies. The `early` count uses only
standalone successful Before Hooks events in the first 20 seconds. The primary
forecast is a batch mean, not the wall clock of the suite. Risks are fractions.
The aggregate uses six equally weighted batches, never 448 independent trials.

## Timeout control

`timeout-probe.mjs` inspects the actual page timeout settings in the pinned
Playwright 1.62.1 client. Use a checkout at `c82892d` with Node 22.22.0,
`npm ci --prefix packages/millwright-runner` and the corresponding Chromium
headless shell 151.0.7922.34 installed. The probe runs one worker, with no
application server, navigation or network requests. It is a configuration check.

```sh
node timeout-probe.mjs /path/to/millwright > timeouts.json
```

With a 90,000 ms test deadline, the stock defaults for action and navigation
are both zero, so there is no separate operation deadline. Millwright's
`packages/millwright-runner/src/fixtures.ts` sets these only when specified,
leaving Playwright Core's 30,000 ms defaults in effect. Setting only the
action timeout also affects navigation in Millwright. The following test
config control matched stock for the three cases in [the probe](timeouts.json):

```js
use: { actionTimeout: 0, navigationTimeout: 0 }
```

The pinned `@grafana/plugin-e2e@1.8.3` [page fixture](https://unpkg.com/@grafana/plugin-e2e@1.8.3/dist/fixtures/page.js)
navigates to `/` before yielding. The [version fixture](https://unpkg.com/@grafana/plugin-e2e@1.8.3/dist/fixtures/grafanaVersion.js)
can navigate again. A successful setup can therefore take more than 30 s even
with a 30 s deadline per operation. The existing diagnostic tag `Timeout` does
not identify which operation timed out. A controlled rerun with the two
explicit defaults and a per-operation timeout tag is needed for attribution.
