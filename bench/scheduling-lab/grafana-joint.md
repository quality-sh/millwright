# Experiment 11: matched two-VM Grafana trial

[Run 52861141334](https://github.com/quality-sh/millwright/actions/runs/52861141334)
at [95eb382](https://github.com/quality-sh/millwright/commit/95eb382f75a8badfa953c322527d37027202e299).
All nine queues had failures. **Zero valid tests/min for every row.**
Times below describe failed runs, not successful suite speeds.

Grafana OSS 11.4.0 ran on a separate VM (different boot IDs). The runner
used four CPUs, an 8 GiB cgroup with swap disabled, Node 22.22.0,
Playwright 1.62.1, Chromium 151.0.7922.34 and @grafana/plugin-e2e 1.8.3.
The [unmodified upstream file](https://github.com/grafana/grafana/blob/b58701869e1a11b696010a6f28bd96b68a2cf0d0/e2e/plugin-e2e/plugin-e2e-api-tests/as-admin-user/datasourceConfigPage.spec.ts)
contains three UI cases, two with upstream mocks for data source health
checks. All use the real Grafana server. Each ran 43 times, with no
retries and a nominal 90 s test timeout. The ordered catalogs matched
across all arms and every ID had a terminal result. These are repeated
attempts, not 129 independent cases.

All arms used one browser root and packed rendering. C is fixed, D is the
existing adaptive scheduler, J uses the [frozen rule](joint/controller.rs)
compiled to WebAssembly. The [adapter](../../packages/millwright-runner/bench/joint.mjs)
samples the cgroup's `cpu.pressure` some-time delta, `memory.current` /
`memory.max` and oldest normalized reservation age each second. Reservation
age includes dispatch. Order rotated C/D/J, D/J/C, J/C/D across caps.
Wall time includes login, any source scan and process startup and exit.

| Arm | Cap | Passed / 129 | Bodies started | Peak attempts | Peak bodies | Wall s | CPU s | memory.peak bytes | oom_kill |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| C | 32 | 65 | 101 | 32 | 32 | 138.50 | 486.89 | 4473233408 | 0 |
| C | 64 | 29 | 53 | 64 | 28 | 90.18 | 330.17 | 4675690496 | 0 |
| C | 128 | 3 | 3 | 128 | 3 | 46.12 | 159.47 | 4890701824 | 0 |
| D | 32 | 78 | 89 | 32 | 32 | 171.05 | 419.14 | 4286652416 | 0 |
| D | 64 | 44 | 89 | 42 | 39 | 129.75 | 467.07 | 4671365120 | 0 |
| D | 128 | 41 | 104 | 48 | 41 | 139.45 | 505.48 | 5056012288 | 0 |
| J | 32 | 70 | 96 | 19 | 18 | 131.02 | 454.92 | 3416887296 | 0 |
| J | 64 | 73 | 101 | 17 | 15 | 134.96 | 464.94 | 3133849600 | 0 |
| J | 128 | 59 | 77 | 17 | 14 | 113.66 | 383.73 | 3036291072 | 0 |

J passed 202/387 attempts versus D's 163 and C's 97. D passed more at
32. J never reached the requested overlap. Its scan cost 241–258 ms,
classified all 129 jobs as browser work and changed the queue order zero
times. There is no evidence here about complementary ranking. J started
at eight slots and changed targets 13, 14 and 12 times respectively.

In J, 113 failures had no recorded body start and 72 came after a body
start. At cap 128, fixed scheduling reported 126 timeouts before body
start. The broad diagnostic categories do not identify a common cause.
The next measurement needs setup-stage and error attribution, including
the inner timeouts, and a clean control before comparing elapsed time.

## Reproduction

Dispatch `zero-patch-two-vm-bench.yml` on this branch with `joint=true`.
Use `mw-zero-patch-3way-results-1` from the run. Each `W-arm.json` has the
exit, verdict and resource counters; `.events` contains the catalog and
attempt intervals. `.joint` holds the source scan, moves and sensor samples.
The harness requires both attempt and body peaks to equal W, complete
intervals, successful cache use, no retries, skips, failures or OOM kills,
and a passing verdict and process exit. Workflow success only indicates
that measurement infrastructure completed.

An [earlier run](https://github.com/quality-sh/millwright/actions/runs/52801969945)
failed before any body ran. Millwright had registered the configured
`provisioningRootDir` as test-scoped before the plugin declared it as a
worker option. The rerun includes the fixture fix and a guard against
empty-body matrices. The earlier run also scored zero valid tests/min in
every arm, with zero OOM kills in each cgroup.

| Cap | C memory.peak bytes | D memory.peak bytes | J memory.peak bytes |
|---|---:|---:|---:|
| 32 | 325754880 | 327442432 | 364634112 |
| 64 | 327266304 | 326234112 | 365146112 |
| 128 | 328310784 | 326844416 | 365170688 |

## Follow-up: cross the runner revisions and workloads

[Run 52865343426](https://github.com/quality-sh/millwright/actions/runs/52865343426)
at [295657f](https://github.com/quality-sh/millwright/commit/295657ffbc452f2801a52761c8bc2fd1e9bfbfd9)
used `joint=true`, `diagnose=true`. All arms shared a new VM pair, with
the same versions, Grafana image and cgroup limits as above. All 15 runs
scored **zero valid tests/min**: none achieved full overlap and a clean suite.

S and M use the earlier packed V8 branch
[064a217](https://github.com/quality-sh/millwright/commit/064a2173af9195cf8729fdf5492be62583fa2c64)
with shadow telemetry. N, D and J use the lab's PR #4-based runner with
the fixture correction, before PR #5. These are two different runner
stacks, not two successive releases. S and N use the original single case
128 times with a 30 s test timeout. M, D and J use the three cases 43
times each with 90 s. Catalogs matched within each workload. Only J uses
the joint rule; all other arms use their respective AIMD implementations.

| Arm | Cap | Pass | Peak attempts | Peak bodies | Wall s | memory.peak bytes | oom_kill |
|---|---:|---:|---:|---:|---:|---:|---:|
| S | 32 | 128/128 | 15 | 14 | 108.39 | 4917178368 | 0 |
| S | 64 | 128/128 | 12 | 11 | 105.50 | 5075111936 | 0 |
| S | 128 | 128/128 | 12 | 11 | 102.03 | 5257875456 | 0 |
| N | 32 | 39/128 | 30 | 30 | 80.16 | 5297033216 | 0 |
| N | 64 | 85/128 | 25 | 25 | 150.98 | 4420780032 | 0 |
| N | 128 | 80/128 | 31 | 31 | 84.88 | 5424431104 | 0 |
| M | 32 | 129/129 | 13 | 13 | 99.60 | 5442473984 | 0 |
| M | 64 | 129/129 | 11 | 10 | 107.68 | 4573818880 | 0 |
| M | 128 | 129/129 | 11 | 11 | 108.38 | 5391876096 | 0 |
| D | 32 | 87/129 | 27 | 27 | 153.53 | 4245991424 | 0 |
| D | 64 | 59/129 | 27 | 27 | 87.29 | 4377489408 | 0 |
| D | 128 | 99/129 | 16 | 16 | 193.50 | 3191009280 | 0 |
| J | 32 | 61/129 | 16 | 15 | 91.83 | 3695079424 | 0 |
| J | 64 | 68/129 | 16 | 16 | 84.51 | 3526553600 | 0 |
| J | 128 | 61/129 | 17 | 16 | 91.69 | 3700432896 | 0 |

The earlier stack passed 771/771. The trial AIMD stack passed 204/384 on
the original case and 245/387 on the expanded workload. Its lead over J
on the expanded workload reversed the previous ordering. Neither the new
cases nor J were necessary for failures. On the single case alone N had
62 closed-target errors creating contexts, 36 waiting for responses, 63
errors mentioning cookie cleanup and 19 timeouts at 30 s. Simultaneous
failures are consistent with loss of a shared browser connection. No
process-exit evidence established the initiating event. The two stacks
also differ in warmup, storage isolation, admission and resource sensing.
This comparison cannot attribute those failures to a particular PR.
