# First-wave forecast, experiment 01

Question: in a repeated Grafana batch on a new CI host, do early observations
improve on looking up the previous run for the same worker count and mode?

Frozen before reading the new run. Reference: quality-sh/millwright run
52709164721, commit 0829a7dabfb3d9ddf741dd6d9051897d105c8c1d. Prospective
replay: 52729623249, commit c82892d03e4732d142e265f651dd24e7ee427eb9.
Same benchmark harness, different runner builds. Both use the unmodified
Grafana 11.4.0 datasource test, Playwright 1.62.1 and Chromium 151.0.7922.34.
The workflow uses separate application and runner VMs, 4 runner vCPUs,
8,589,934,592 bytes of cgroup memory and no swap.

Use the scale arm B and packed arm C separately, in execution order. W=16
calibrates the first prediction; score W=32, 64 and 128, equally weighted
per batch. The compatibility cases, other engines, older reporter formats
and legacy custom workloads are outside this study.

* Primary: absolute error in mean reported attempt duration, including
  failed attempts. Compare the same arm and width from the reference run
  with a per-arm online time multiplier. Start at 1. After each complete
  batch update the multiplier to 70% old + 30% actual / reference mean.
  Never update from the batch being predicted.
* At 20 s after the first begin, split the current batch into attempts
  that have cleared Before Hooks and those that have not. Use only standalone
  setup events, never timings copied into final results. Estimate the mean
  duration by reweighting the reference batch's two conditional means by
  current counts. Use the overall reference mean for empty strata. Score
  with and without the online multiplier. This is an event-time replay:
  the reporter did not store delivery latency. Require the whole batch to
  have begun and no attempts to have finished by that checkpoint.
* Secondary: absolute error in the percentage that fail before entering the
  body. Compare reference rate, fraction still waiting at 20 s, and the
  same historical reweighting for this outcome. A timeout is not proof of
  remote overload. No attribution of CPU, memory or server cost to a test.

Require separate boot IDs, matching image, complete one-wave attempt records,
no retries, no OOM kills and verified attempt peak overlap W for diagnostic
scoring. Count failures as outcomes, never as throughput. Report full benchmark
validity separately, including body overlap, memory.peak and oom_kill. An
invalid batch always has zero valid tests/min. No replacement or imputation of
missing batches. Report exclusions; do not pool an incomplete matrix.

One test repeated W times is one batch, not W independent experiments.
Predictions have no effect on execution. This study cannot demonstrate a
scheduling speedup, causal bottleneck or generalisation across architectures.
