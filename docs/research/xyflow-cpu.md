# xyflow: where the two-CPU runner spends time

For this workload, use **six workers** as the starting point. CPU time per
test changes little once the CPUs are busy. More tests share the same CPUs
and wait longer for each operation. A high count of tests in flight does
not imply high throughput.

## Controlled comparisons

Tests and the static app ran on separate public GitHub Actions machines.
The test machine had four vCPUs. In the capacity runs, affinity and a cgroup
limited the whole benchmark to two CPUs, 8 GiB and no swap. For the CPU
comparison, each test process tree had an affinity of two or four CPUs,
verified by the reporter. The monitor could use four CPUs in that comparison.
The same HTTPS tunnel served all configurations within a run. Both runners
used Playwright 1.62.1 and the same Chromium headless shell. xyflow at
`69efc8ec49fd8521326898377a568ece0870da7b` originally requested `^1.65.1`.
The test files were unchanged. No retries.

[Click-connect comparison](https://github.com/quality-sh/millwright/actions/runs/51956618259):
nine tests repeated twelve times. All rows below passed 108/108.
Overlap includes waits, from the first test start to the last finish.

| CPUs | Workers | Mean overlap | Median test | p95 test | Suite | CPU ms/test¹ |
|---:|---:|---:|---:|---:|---:|---:|
| 2 | 8 | 7.51 | 1.54 s | 2.15 s | 23.67 s | 418 |
| 2 | 58 | 53.19 | 10.83 s | 19.60 s | 24.16 s | 432 |
| 4 | 58 | 53.32 | 7.60 s | 13.24 s | 16.80 s | 434 |
| 2 | 58 (repeat control) | 53.27 | 10.79 s | 20.03 s | 24.29 s | 437 |

¹ Approximate cgroup CPU time minus monitor process CPU time, divided by
executions. Includes startup and teardown. Role totals use the last observed
`/proc/<pid>/stat` user and system ticks for each process. They miss work
after its last sample and processes that start and stop between samples.

At 58 workers, two CPUs supplied about 46.7 CPU-seconds after subtracting
the monitor. Renderers used 26.05 s, Node 10.25 s, browser roots 5.19 s,
helpers 2.30 s and the GPU process 0.66 s. About 2.2 s was unattributed.
At least one task waited for CPU during 81% of the run. Memory pressure was
zero. Median origin probe time was 99 ms, versus 106 ms at eight workers.
This probe measures a small request, not total browser network time.

Two Node hosts reduced coordinator event-loop p95 from 68 to 13 ms, but
suite time rose to 25.55 s. Four browser roots took 25.09 s; bypassing
the proxy took 23.99 s. Normal paint took 26.30 s and missed one drag.
In the [broader 116-execution comparison](https://github.com/quality-sh/millwright/actions/runs/51956618339)
at 32 workers, all modes passed. Four CPUs reduced p95 from 14.39 to 9.80 s.
Normal paint reduced p95 to 12.49 s but raised suite time from 25.02 to
27.17 s. Frame scheduling can affect tail latency even when CPU is the
main limit on throughput.

## Capacity, without process memory scans

[58 tests × 5](https://github.com/quality-sh/millwright/actions/runs/51957467735).
The threshold was twice stock's two-worker p95 (954 ms), or 1,908 ms.
Each row below passed all 290 executions.

| Workers | Mean overlap | p95 | Tests/min | Mean CPUs including monitor |
|---:|---:|---:|---:|---:|
| 4 | 3.88 | 1,092 ms | 331 | 1.85 |
| 5 | 4.84 | 1,309 ms | 334 | 1.95 |
| 6 | 5.79 | 1,573 ms | 340 | 1.96 |
| 7 | 6.79 | 2,184 ms | 310 | 1.97 |
| 8 | 7.75 | 2,381 ms | 315 | 1.98 |
| 24 | 23.18 | 10,129 ms | 308 | 1.97 |

At 32 workers one run passed 289/290; a [second sweep](https://github.com/quality-sh/millwright/actions/runs/51957467877)
passed 290/290 at 32, 287/290 at 40, 283/290 at 58 and 32/290 at 256.
The last row peaked at 256 and averaged 216 in flight. It is not usable
capacity. These counts are for the subset, not the full 186-test suite.

## Measurement limits

The [first diagnostic](https://github.com/quality-sh/millwright/actions/runs/51951587115)
spent 19.3 CPU-seconds in the monitor at 58 workers. Reading `smaps_rollup`
for every process every 150 ms also delayed the monitor's network probes.
Use `skip_pss=true` for timing. Monitor CPU fell to 0.68 s in the new run.
Use a separate run for memory density. Do not combine those measurements
as if they came from a single trial. `cpu_trace=true` is for attribution only.

## What the renderer and Node do

[Chromium trace, click-connect](https://github.com/quality-sh/millwright/actions/runs/51960428660):
63/63 passed at 8 and 58 workers. At 58, the renderer traces contained
18.41 CPU-seconds. Counts below use completed events with thread timestamps
and thread durations (`tts`, `tdur`), charging nested time once to the
innermost event on each thread. Times are CPU time, not elapsed time.

| Renderer event | Self CPU seconds | Share of traced renderer CPU |
|---|---:|---:|
| `v8.evaluateModule` (63 calls) | 3.80 | 20.6% |
| `FunctionCall` | 3.59 | 19.5% |
| `v8.parseOnBackgroundParsing` | 3.07 | 16.7% |
| `Receive mojo message` | 2.66 | 14.5% |

These are the largest events, not an exhaustive breakdown. Message handling
includes work without a more specific trace label. Module evaluation and
background parsing alone took about 109 CPU-ms per test. A compiled code
cache could avoid some parsing; it cannot skip executing the module in each
fresh page. The trace does not measure the savings of a cache.

[Chromium trace, 58 different tests](https://github.com/quality-sh/millwright/actions/runs/51960428864):
58 module evaluations at both 6 and 16 workers. At 16, module evaluation
and background parsing took 6.86 of 18.43 renderer CPU-seconds. Style and
layout events took about 4%, painting and rasterization 1.3%, and compositor
events 2.8%. With normal paint the latter two categories rose to 3.8% and
6.9%, respectively. These groupings use trace names and categories, not a
complete accounting of native instructions. Tracing itself adds work,
especially in Chromium's tracing service.

In the Node V8 profile at 58 workers, 1,728 of 5,998 active samples included
stack capture or formatting, often in Playwright step and fixture handling.
811 samples were in `writeUtf8String` under `_rawSend`. Active samples
exclude `(idle)` and `(program)`; these fractions are not whole-machine CPU
shares. At six workers in the broader suite, the same counts were 1,858
and 890 of 6,073 active samples.

[Full suite after the focus fix](https://github.com/quality-sh/millwright/actions/runs/51959440240):
outcomes matched stock at 2, 4, 6, 8, 12 and 16 workers, including the
unexpected pass and two skips. At 32 workers Millwright also timed out in
`controls.spec.ts:76`. Outcome parity is not a strict pass.

## CPU experiments: stack work, pipe writes and persistent profiles

**Correction:** the persistent profiles below retained HTTP responses between
tests. Exclude those rows from performance recommendations and bytecode
savings estimates. See [HTTP cache isolation](#http-cache-isolation).

Two [290-execution](https://github.com/quality-sh/millwright/actions/runs/51964068077)
and [232-execution](https://github.com/quality-sh/millwright/actions/runs/51964068017)
sweeps at `da0ead2` compared each change against Millwright on the same
two CPUs. Each worker count had a baseline before and after the experiments.
For each metric, divide the result by the mean of its two controls, then
take the median percentage change across the six comparisons (4/6/8 and
6/7/10 workers). Negative values mean less time. All 47 rows passed strict
validation: 12,296 executions, including stock and controls. These are
observed changes, not confidence bounds. For example, at eight workers the
controls used 157.0 and 144.2 CPU-seconds. A single comparison can mislead.

| Change | Sampled Node CPU | Workload CPU | Wall time | Test p95 |
|---|---:|---:|---:|---:|
| Skip redundant step stacks | −15.3% | −2.4% | −2.5% | −3.2% |
| Send each CDP message and delimiter in one write | −1.5% | −0.3% | −0.4% | +0.2% |
| Both | −16.0% | −3.5% | −3.7% | −4.3% |
| Persistent V8 profiles | +8.3% | +3.9% | +3.8% | −1.5% |
| Both plus persistent profiles | −3.8% | +2.5% | +1.7% | −0.7% |

At six workers in the 290-execution sweep, step stacks used 144.1 CPU-seconds
(497 ms/test) versus 150.4 and 160.4 for the controls and 197.9 for stock.
Mean overlap was 5.88, median latency 1,418 ms, p95 2,221 ms and throughput
234.7 tests/min. The 232-execution sweep at six workers showed only a 0.7%
workload CPU reduction. These comparisons do not establish a higher
comfortable concurrency limit. The two-worker reference from the earlier
capacity sweep does not transfer to a different machine.

In two full-suite comparisons, [before](https://github.com/quality-sh/millwright/actions/runs/51964068070)
and [after](https://github.com/quality-sh/millwright/actions/runs/51964566915)
retiring profiles with context-wide code, all 32 rows matched stock:
183 expected, one unexpected pass (`react-wiring.spec.ts:35`), two skips
(`keyboard.spec.ts:285`, `viewport.spec.ts:73`). None passed strict validation.
The step change reduced sampled Node CPU in all four full-suite comparisons
(median 12.8%). The pipe change had no consistent benefit and was removed.

### Why the existing cache missed

At six workers in the 290-execution sweep, the cache reused 284 slots,
reduced asset requests from 580 to 12, and increased peak browser roots
from two to seven. In the separate [116-execution trace](https://github.com/quality-sh/millwright/actions/runs/51964068083),
each of six persistent profiles produced module bytecode. All 116 module
compilations still used script streaming. Background parsing used 4.35
CPU-seconds versus 4.37 for baseline and 4.26 for repeat control. Module
evaluation used 5.20 versus 5.22 and 5.06. A populated cache directory and
a slot hit do not prove that Chromium consumed bytecode.

A local headless-shell probe loaded the same immutable external script in
seven fresh pages on one persistent profile. With normal streaming, classic
scripts showed five `V8.CompileDeserialize` events after two cold loads,
but ES modules showed none and parsed seven times. Disabling `ScriptStreaming`
in Playwright's feature list gave five deserializations for modules too.
This held with and without the storage reset. A nonpersistent context did
not show module deserialization in either configuration. This probe tests a
mechanism, not overall CPU savings. Bytecode still runs in a new JS realm;
skipping module execution would also skip its observable side effects.

### Compatibility checks

`node --test bench/oss-concurrency-bench.test.js` compares step locations
and data transfer, plus intentional boxed, API and fixture failures with
stock JSON and trace stacks. The tests found two existing problems:
virtual dispatcher frames displaced a boxed call site, and a per-worker ESM
URL missed the original TypeScript source map. Keep the distinct imports
for isolation and use the original URL for map lookup. The optimization
keeps stack capture for boxing and inferred public locations.

The V8 isolation checks also found that context scripts, exposed functions,
event listeners and storage writes during `pagehide` could survive a reset.
Close old pages before clearing storage. Retire a slot with persistent code,
changed listeners or incomplete cleanup. Use a fresh directory on retirement.
Results above describe their linked revisions, before this last cleanup change.

## HTTP cache isolation

Dot reported that a reused slot could serve A after the server changed the
same URL to B. We reproduced this on `488b619` with Playwright 1.62.1 and
Chrome Headless Shell 151.0.7922.34 (revision 1234). Stock returned B in 3/3
runs. A reused slot returned stale A in 3/3. `CacheStorage` and Chromium's
HTTP response cache are different stores.

`conformance/millwright-cases/http-cache-isolation.spec.js` checks that the
first test still gets A twice from one origin request, even after the server
changes the response. The next test must get B from a second request.
With `--v8-code-cache`, it must also use the same slot. After old pages close,
the reset now awaits `Network.clearBrowserCache` and retires the slot on
failure. The separate `--asset-cache` proxy also served stale A for a public
`fetch()` with `max-age=3600`. It now checks the destination before lookup
or request coalescing. If the destination is absent, only recognized static
asset paths qualify. The corrected slot and the combined settings each
returned B in 3/3 runs.

**No cross-test bytecode benefit survived this reset in the probe.** For
each row, seven fresh pages loaded the same immutable script on one slot.
The control opened those pages within one lease. The other arm released
and reacquired the actual Millwright slot between pages. A control made
one script request, and a reset arm made seven. Counts are completed
`V8.CompileDeserialize` events, not files, bytes or profile hits.

| Script | Streaming | One lease | Reset between pages |
|---|---|---:|---:|
| Classic | On | 5 | 0 |
| Classic | Off | 5 | 0 |
| ES module | On | 0 | 0 |
| ES module | Off | 5 | 0 |

Run with `CHROME_BIN` pointing to the pinned headless shell:

```sh
node bench/v8-cache-consumption.mjs
MILLWRIGHT_EXPERIMENT_NO_STREAM=1 node bench/v8-cache-consumption.mjs
```

The [earlier streaming-off trace](https://github.com/quality-sh/millwright/actions/runs/52012880107)
showed 46 accepted cached modules in 58 loads at six workers. That experiment
kept old HTTP responses, so it cannot establish an isolated speedup. The
profiler now recommends `balanced` rather than inferring bytecode reuse from
Chromium CPU time or the size of cached assets. `spa-heavy` remains available
for explicit experiments.

The [post-fix xyflow trace](https://github.com/quality-sh/millwright/actions/runs/52014781145)
at `fd455a2` confirmed the local result. All nine configurations passed
58/58 with six workers. Each persistent configuration created six slots
and reused them 52 times. All made 116 origin asset requests, matching
stock, versus 12 before the fix. Chromium consumed **zero of 58** cached
modules, even with streaming disabled. This trace establishes cache
behavior, not a timing comparison.

## Stack processing without profile reuse

The `stacks` experiment also captures an error at the start of a Playwright
scope race and delays formatting its stack until the scope closes with an
error. Successful operations avoid that formatting. This comparison uses
fresh browser contexts. It excludes all persistent configurations.

| Run | Workers | Tests per configuration | Node CPU change | Workload CPU change |
|---|---:|---:|---:|---:|
| [Three repeats](https://github.com/quality-sh/millwright/actions/runs/52012879764) | 2 | 174 | −14.1% | −2.8% |
| Same | 6 | 174 | −19.4% | −3.1% |
| Same | 7 | 174 | −22.5% | −4.9% |
| [Four repeats](https://github.com/quality-sh/millwright/actions/runs/52012880171) | 6 | 232 | −16.2% | +0.3% |
| Same | 8 | 232 | −22.2% | −3.2% |
| [Five repeats](https://github.com/quality-sh/millwright/actions/runs/52013463299) | 6 | 290 | −22.4% | −4.2% |

All 1,276 `stacks` executions passed strict validation. Relative to the
mean of the two Millwright controls at each setting, the median reduction
was 20.8% in sampled Node CPU, 3.2% in workload CPU and 3.8% in test p95.
The [three-repeat run](https://github.com/quality-sh/millwright/actions/runs/52012879764)
had a stock two-worker p95 of 1,145 ms. Six workers averaged 5.85 tests
in flight with p95 2,151 ms, within the 2,290 ms limit. Seven workers
averaged 6.85 but exceeded the limit at 2,432 ms. Keep six as the starting
point for this workload.
