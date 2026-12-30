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
