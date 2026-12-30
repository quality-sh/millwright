# Experiment 02: queued work

Development only. Runner branch `exp/online-adaptation` at
`02441cbe406c9ed51fbab903aea55099577d6b77`, workflow dispatch
[52732743500](https://github.com/quality-sh/millwright/actions/runs/52732743500).
This protocol precedes reading the results. Never use these application
families as unseen projects.

1. Compare operation deadlines in the same runner build and VM pair.
   B = standard contexts, C = packed. In B run default then explicit zero
   action and navigation deadlines; reverse in C. In each pair repeat the
   upstream invalid credentials case W times at 32, 64 and 128 workers.
   Record setup failures, timeouts by operation when available, passes,
   overlap, memory and OOM. No causal inference from a single pair:
   VM drift, cache, server state and execution order can affect outcomes.
2. Use the explicit zeros in C with all three upstream cases repeated
   64 times each, at W=8,32,64,128. Require the whole catalog, all passes,
   verified attempts and body overlap W, zero retries, zero OOM and all
   benchmark guards for valid throughput. List invalid runs with rate zero.
   Score only complete valid runs for duration, without filling missing
   results. Do not pool an incomplete matrix.
3. Separately replay the default `millwright` arm in archived **curated**
   development traces 52183879126 (Grafana) and 52102576965 (Miniflux).
   Use every available width. These predate the new runner. Use them to
   check the algorithm, not as upstream performance or capacity evidence.
   These contain 64 distinct IDs per run, with little variation in test logic.

## Forecast

Start fresh at each run. Predict at the reporter's begin callback, which is
a proxy for admission, not a record of the scheduler's internal decision.
With the new reporter, only learn on receipt of a result. Archived traces
use recorded start/end. Break millisecond ties against the predictor: a
completion must strictly precede the start. Failed, cancelled or missing
results never teach a short successful duration. No test names, application
IDs, hardware IDs, width-specific parameters or information about later work.

Report starts with no previous successful completion separately. Use 500 ms
as a common cold fallback, from the coordinator's unknown single-test cost.
For remaining starts, compare a pooled 70/30 EMA initialised at the first
completion, median of the last W completions, previous slot duration with
median fallback, and online linear regression of log duration relative to
that median. Features: intercept, fraction of occupied slots, fraction of
slots with history, log relative age of active work, previous slot log
ratio. Use ridge 1, no forgetting, clip log ratios and corrections to a
factor of four. This is the same model across runs, updated at completion
using the features and baseline saved at prediction. Primary error per run:
sum of absolute errors / sum of observed durations. Also report absolute
error in ms. Compare to the strongest simple baseline, including median.

The first 8-worker run and previous width never train a later width.
The archived reports use Playwright 1.62.1 and shell build 1234. They
do not independently attest the exact browser version. No wall-time
speedup can be inferred from replay. Measure prototype overhead separately,
including sample lookup, feature construction, prediction, updates and a
single end-of-run state write. Do not extrapolate Python cost to native Rust.

### Secondary diagnostic added after the archived results

The correction tied the median exactly at both archived W=32 runs. Record
how many starts could see any fitted residual. Compare against the same
ridge model with just an intercept: sum of clipped warm log residuals
divided by one plus their count. This isolates global drift from the value
of the four other features. This addition is exploratory, not a change to
the original model, and precedes reading the new shadow artifact.
