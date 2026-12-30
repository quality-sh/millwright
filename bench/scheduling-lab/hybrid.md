# Experiment 09: is an upfront plan worth paying for?

The comparison is against a cheap online ranker with the **same** source
hints and history, as well as the first eligible job in file order. Count
time from immediately before spawning Node until the child exits. That
includes loading Playwright, parsing source on a miss, planning, browser
launch, each fresh page or request context, execution, cleanup, recording
observations, saving the cache and emitting the result. The loopback server
also runs inside the timed process. A failed assertion aborts the experiment;
the harness never treats an early failure as a fast time.

## Design

* [hybrid.mjs](hybrid.mjs) is a lab-only, dependency-free JavaScript ranker.
  [hybrid-run.mjs](hybrid-run.mjs) uses the TypeScript scanner and Playwright.
  The six [probe bodies](workload.spec.cjs) run six times apiece with new
  isolated contexts. Six medium requests must follow their corresponding
  short requests, and three layout jobs share an exclusive lock. These are
  artificial constraints to exercise eligibility. The ranker gets no power
  to bypass them. No Millwright dispatch, fixture, lease or retry code is
  involved.
* File order (FIFO) takes the first eligible job. Greedy keeps one browser
  job active where possible, fills other slots with API work and prefers
  the longest estimate within the chosen class. Both use a hard ceiling
  of three concurrent jobs. All processes in a trial share one logical CPU.
* The planner estimates browser work by equal CPU sharing and treats API
  work as independent wait. It simulates greedy and longest-first schedules
  across widths 1–3, then tries deterministic random swaps of the incumbent.
  It stops after 192 candidates or 1% of the estimated lower bound on suite
  time, capped at 250 ms. The deadline is checked between candidates, so
  one simulation may overrun. This is bounded constrained search, with no
  optimality guarantee. Planned takes the first eligible job in that order.
* Hybrid uses the planned width and order, preferring the complementary
  class as slots open. Within the preferred class it keeps plan order unless
  the current longest estimate exceeds the first estimate by over 50%.
  Neither hybrid nor planned changes the width mid-run. This isolates
  ordering from the earlier adaptive-width experiment.
* The three informed policies start with an identical 120 ms prior per
  body. Source distinguishes browser work from request-only work. After
  completion, update the estimate for that body (35% new observation,
  first observation replaces the prior). For browser jobs integrate
  `dt / active_browser_count` during each admission, including setup and
  cleanup, as a rough solo cost. API cost is elapsed time. Save smoothed
  slowdown alongside the cost for diagnosis. Greedy and hybrid refresh
  pending estimates; planned applies observations only to the next run.
  No CDP attachment during dispatch.
* Use independent, atomically replaced local JSON histories per policy and
  block, versioned by probe, scanner, runner, policy and Playwright version.
  A different input digest forces a miss. The fixture names are unique
  in this probe; real projects need stable project/test IDs, transitive
  dependency invalidation and separate machine calibration. Temporary
  histories persist between processes and are discarded after the study.
* [hybrid_bench.py](hybrid_bench.py) rotates four arms in four blocks,
  two clustered and two shuffled. Within each block: cold cache, warm
  repeat, then warm with loopback delays tripled for requests arriving
  one second or later after queue start. Changing the order changes
  exposure to this time-based shock. Check coverage, overlap, locks,
  predecessors and the expected cache state after each process exits.
  Small samples and a shared host make small timing differences noisy.

The scale simulation inadvertently shared the pinned CPU near the end of
block 2 (zero-based). The [original block](data/hybrid-overlap.json) is
retained separately. We repeated that whole block from empty histories
in isolation rather than replacing individual slow times.

## Browser measurements

[Paired summaries](hybrid.json) · [Per-job records](data/hybrid.json)

Use a fresh Chromium 151.0.7922.34 headless shell via Playwright 1.62.1
per queue, with GPU disabled. These are genuine API requests and browser
operations on controlled test bodies. The harness does not run a real
application, and the local server has no saturation or rate limits.
An upstream delay is therefore a better candidate for overlap here than
it necessarily would be against a real backend.

| Policy | Cold median | Warm median | Shock median | Sum, 12 queues |
|---|---:|---:|---:|---:|
| FIFO | 3.378 s | 3.311 s | 4.522 s | 44.653 s |
| Greedy | 3.112 s | 2.955 s | 2.967 s | 36.104 s |
| Planned | 3.227 s | 2.937 s | 4.019 s | 40.914 s |
| Hybrid | 3.190 s | 2.916 s | 3.499 s | 38.457 s |

All 48 queues passed (1,728 bodies). Greedy saved 19.14% against FIFO
on summed wall time; hybrid saved 13.87%. Hybrid took 6.52% longer than
greedy overall despite beating it in all four stable warm pairs by 1.38%
in aggregate. It lost all four cold pairs. Its two biggest shock losses
were on shuffled queues where the plan had selected width two instead of
three. The hybrid saved 25.88% against FIFO across clustered blocks, but
took 0.39% longer across shuffled blocks. Do not extrapolate from clustered
inputs alone.

Remove the shock phase to separate ordinary operation from the deliberate
stress. Over those eight queues FIFO took 26.672 s, greedy 24.321 s
(8.81% saved) and hybrid 24.392 s (8.55% saved). Mean individual body
times were 179, 152 and 143 ms respectively. Hybrid reduced individual
duration more than greedy but did not shorten the overall run further.
The body timer excludes context setup and disposal; total time includes both.

For hybrid the median scan/cache load fell from 239.45 ms cold to 0.68 ms
warm. Warm medians were 34.48 ms planning, 0.73 ms measured dispatch and
feedback bookkeeping, 0.19 ms persistence. Timers for the individual
components need not sum to elapsed time. The 1% budget is soft; scheduling
and garbage collection can delay the next deadline check.

### Follow-up on the two narrow plans

After seeing the results, [width_probe.py](width_probe.py) reconstructs
the pre-shock histories for blocks 1 and 3 from prior cold and warm
observations. It verifies the first predicted cost for each family and
reuses the corresponding initial plan. With the same online ranker,
compare fixed width two, starting at three, or opening the third slot
after a successful API job takes at least twice its prediction. Repeat
with and without the delay shock. These are selected failure cases, not
an independent evaluation. No new search or source scan in this follow-up.
An increase in latency alone cannot distinguish slower transport from an
overloaded service, so the growth rule is specific to this loopback probe.

[Replay records](data/width-probe.json). Under the shock, starting at
three won both pairs (2.834 and 2.876 s versus 4.001 and 3.941 s at two).
Opening the third slot after feedback at about 1.38 s gave mixed results:
3.441 and 4.622 s. The second run included a layout job occupying a slot
for 2.10 s. Its cause is unknown and the run is included. Neither stable
feedback run opened a third slot. This supports testing initial width
separately from ordering; it does not justify increasing width on slow
requests in production.

## Larger synthetic queues

[hybrid-scale.mjs](hybrid-scale.mjs) uses 87 jobs in 12 repeating families,
with job sizes scaled by the relative spread of successful dashboard timings
in `data/shapes.json`. Seeds 101000–101011 produce 12 queues per regime.
The evaluator has three sequential stages (shared local CPU, independent wait
and limited shared service), distinct from the planner's two job classes.
The noisy regime flips class hints for three of 12 families. The server
regime moves 93% of nonlocal time into service on one upstream slot.
Only local constraints and class estimates are visible at dispatch.

Charge each informed arm 1.26 s for cold analysis, the median of three
separate fresh-process scans of 45 Grafana files with 87 cases. This
is an assumed cost for a comparable source count, not a new Grafana run.
Add measured planning and dispatch time. Simulations omit startup, cache
writes, memory and deadline failures. These are sensitivity checks and
cannot establish live reliability or transfer.

Mean seconds per queue, including the cost assumptions above. Lower wins.
[Paired synthetic outcomes](data/hybrid-scale.json)

| Regime | FIFO | Greedy | Planned | Hybrid |
|---|---:|---:|---:|---:|
| Clustered | 214.63 | 178.39 | 177.33 | 178.03 |
| Shuffled | 180.13 | 178.30 | 178.93 | 178.55 |
| Noisy hints | 180.13 | 180.79 | 179.34 | 179.65 |
| Browser only | 297.91 | 298.79 | 299.25 | 298.62 |
| Server limited | 239.73 | 234.22 | 257.50 | 232.41 |
| All 60 | 222.51 | 214.10 | 218.47 | 213.45 |

The hybrid saved 4.07% of summed time against FIFO, but just 0.30%
against greedy (38/60 wins). Excluding the deliberately clustered queues,
the saving against FIFO fell to 0.97%. Under server contention the fixed
plan lost 7.41% against FIFO; online corrections helped. All plans selected
three slots. This evaluation says little about choosing a worker count.

## Reproduction

From the lab with Node 22, TypeScript 5.9.3 and Playwright 1.62.1 on
`NODE_PATH`, and the matching Chromium headless shell available. Set
`PLAYWRIGHT_BROWSERS_PATH` if needed. Pick an allowed logical CPU. Save
existing results before re-running; the commands overwrite them.

```sh
node --test --test-concurrency=1 test_*.mjs
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 ../.venv/bin/python -B -m unittest
nice -n 12 taskset -c 2 python3 -B hybrid_bench.py
nice -n 12 taskset -c 2 python3 -B width_probe.py
nice -n 12 taskset -c 2 node hybrid-scale.mjs > data/hybrid-scale.json
```

The width follow-up depends on the recorded plans. Run it on the saved
`data/hybrid.json` for the selected cases. A new measurement may choose
different widths and may not yield any two-slot shock plans.

To summarize the two raw diagnostic files:

```sh
python3 -B - <<'PY'
import json
from statistics import mean
from pathlib import Path
load = lambda name: json.loads(Path(f'data/{name}.json').read_text())
rows = load('hybrid-scale')
for kind in sorted({r['kind'] for r in rows}):
    group = [r['arms'] for r in rows if r['kind']==kind]
    print(kind, {m:round(mean(g[m]['total_ms'] for g in group)/1000, 3) for m in group[0]})
for r in load('width-probe'):
    print(r['block'],r['phase'],r['variant'],round(r['total_ms']),r.get('grew_ms'))
PY
```
