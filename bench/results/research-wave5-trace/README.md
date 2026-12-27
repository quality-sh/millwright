# Wave 6C: packed V8 and coordinator CPU

**Target renderer script loading and execution first.** In the full untraced runs the renderer used 55% of xyflow CPU and 77% of packed Grafana CPU. Node was second (25%, 9%). Neither TLS nor top-tier JIT accounts for the bulk of the measured work. This is a CPU ranking, not proof of what blocks each wall-clock critical path. JS slices include automation and framework code, not just application logic.

Based on `a01ec7c6010c51ca1560696b50b5cab0f62630fa`. Timing and profiling revision `13c394a375b2703a69fea8607ba82f81deafb56d`; GC counts only `e02fbfef3dfd25534b0feeb9150288ede4c4b2cd`. Two-runner OSS workflow, 4 vCPU/8 GiB bench cgroup, 8 renderer limit, Node 22.24.0. All times below exclude CPU profilers; normal harness sampling remained enabled.

## Untraced timing and CPU share

App / W / tests | Run | Wall s | p95 ms | CPU s | Node % | Browser % | GPU % | Utility % | Render % | Other % | Unsampled %
---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:
xyflow packed 16 / 58 | 52119651668 | 7.41 | 3297 | 21.139 | 24.60 | 12.82 | 1.56 | 2.84 | 55.44 | 0 | 2.74
Grafana packed 8 / 64 | 52119651293 | 45.50 | 6390 | 139.132 | 9.39 | 6.53 | 0.93 | 4.74 | 76.86 | 0 | 1.55
Grafana v8cc-20ms-pc 8 / 64 | 52119651293 | 37.72 | 4949 | 127.698 | 11.35 | 12.84 | 2.33 | 4.80 | 65.69 | 2.15 | 0.84

Shares = last sampled process ticks / cgroup cpu.stat usage. The sampler runs outside the arm cgroup, so use `cpuSec`, not the sampler-subtracted field. Sampling misses exit tails; utility includes zygotes and non-network services. Grafana packed used less browser CPU but more renderer CPU than strict slots and was slower on the full workload.

## Separate attribution

xyflow 52119651229 (58 tests); Grafana 52119651184 (64, both Node profiles, unusable Chromium: startup only for slots, packed missing). Grafana 52158417616 captured both Chromium traces for the 8-test `grep:1h sample → 5m` subset; matching untraced 52158417848. This subset measures one wave, not steady state. [Profiles](profiles.md) contains Node top 15 per arm and process details. Ignore the 0.21 s startup browser sample in 52119651184.

Renderer % | xyflow packed | Grafana packed | Grafana slots
---|---:|---:|---:
Covered thread s | 12.8533 | 14.6988 | 15.0722
Parse | 20.641 | 26.079 | 23.875
Other compile/cache/deserialization | 20.218 | 14.003 | 13.407
Maglev | 2.203 | 5.605 | 5.302
Deopt | 0.058 | 0.174 | 0.181
GC | 2.086 | 5.579 | 4.031
JS execution | 15.305 | 29.690 | 28.149
Style/layout | 4.467 | 2.884 | 4.163
Paint/compositor | 2.507 | 0.834 | 1.939
Mojo | 3.773 | 1.472 | 1.884
DevTools | 0.945 | 0.196 | 0.176
Viz | 0.641 | 0.170 | 0.506
Other | 27.157 | 13.314 | 16.386

No separately labelled Sparkplug/baseline or TurboFan slices: 0% identified, true shares unknown. `analysis.py` uses exclusive Chromium thread time (`tts`/`tdur`, nested slices counted once), not wall duration. Percentages describe captured time only. Node percentages are non-idle V8 sample counts, not process CPU seconds; group names use frame/stack heuristics including the pinned patched Playwright pipe frame range. Neither native TLS work nor JSON can be exactly separated from generic I/O. Explicit TLS slices were absent from Network Service. No extrapolation of traced wall times.

Packed xyflow / Grafana subset: Browser DevTools 29.73 / 13.90% (HandleMessage alone 17.47 / 6.09%), Mojo 24.04 / 44.44%; GPU Viz 31.78 / 22.60%, Mojo 11.34 / 9.68%; Network Service Mojo 24.55 / 17.60%, ReadMoreAsync 28.33 / 33.66%. Full Node xyflow / packed Grafana: CDP/JSON 13.69 / 14.12%, HTTP/socket 3.91 / 22.27%, assetCache 2.03 / 6.16%, TLS 0.49 / 0.77%, GC 6.05 / 5.81%, ALS/async hooks 4.99 / 3.73%, runner/reporter 0.75 / 0.93%, remainder unclassified.

**Warm-process caveat:** all 58 xyflow module events were streamed across [13 distinct renderer PIDs](modules.md), peak 8 concurrent. PID 3460 alone compiled the same module URL 9 times. Across the run, exclusive PreParse was 1.905 s and ParseProgram 0.350 s. A warm same-process microcheck cannot be applied to the full concurrent suite. Investigate overlapping first loads, process replacement and streaming cache consumption before further JIT tuning. Per-PID inclusive totals are not per-script cache-miss counts.

## Paired experiments

[All pairs, raw means and deltas](paired.md). One ABBA per cell, clean timing, same runner within cell; arithmetic mean of two arm values including per-run hook p95, not pooled p95. xyflow 58 × 3; Grafana 64 × 1. Absolute speeds differ substantially across runners. Treat small effects as screening signals. Invalid cells are excluded rather than averaging failed tests.

### 3A — KEEP 32 MiB for confirmation; reject a global 16 or 64 MiB override

32 MiB reduced mean Node CPU and wall time in all six comparisons. At W=32 Grafana p95 fell 19.7%, but xyflow p95 rose 1.9%. At W=64 Grafana CPU overall rose 2.3% and the wall gain was only 0.3%. Peak memory increased 1.1–8.7%. No unconditional default recommendation from one ABBA.

64 MiB was the strongest xyflow-only candidate (Node −9.2/−9.1/−4.2%, p95 −11.4/−12.3/−4.5% at W=16/32/64). Grafana W=16 peak memory rose 34.4%, W=32 Node rose 2.6%, W=64 treatment 1 passed 62/64 with two timeouts. This was not a tunnel preflight failure. 16 MiB regressed both apps at W=64.

[Separate W=32 GC diagnostics](counts.md), one run each in default/16/32/64 order: xyflow minor collections 111/120/65/39; Grafana 156/161/88/51. At 32 MiB, summed minor-GC duration fell from 529 to 411 ms and 1184 to 881 ms respectively. These are `perf_hooks` durations, not CPU seconds. Fewer collections did not guarantee better p95.

### 3B — KEEP no-TurboFan for confirmation; REJECT stock tiering

Against `--single-threaded --battery-saver-mode`, `--single-threaded --sparkplug --maglev --no-turbofan` improved xyflow wall and p95 at all three W. Grafana wall −2.9/+0.8/−3.6% and p95 −3.9/−3.1/+1.7% at W=8/16/32. CPU deltas mixed, so keep current defaults pending replication. The treatment also removes battery saver; the result cannot be attributed to disabling TurboFan alone. Stock (no V8 overrides, lifecycle flags retained) cost more cgroup CPU in all six cells and increased xyflow W=16 p95 35.2%.

### Reproduction

From this directory, `python3 collect.py RUN_ID ...` downloads raw OSS artifacts into `raw/`. Use `python3 analysis.py 52119651184 52119651229 52158417616`, then `python3 profiles.py`, `python3 modules.py`, `python3 tables.py` and `python3 counts.py`. Raw profiles and logs stay out of Git. Workflow selectors: `protocol_sweep=true`, `protocol_candidates=w6-profile` (toggle `cpu_trace`), `w6-16`, `w6-32`, `w6-64`, `w6-stock`, `w6-maglev` or `w6-gc`. No preflight retry was needed.
