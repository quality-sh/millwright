# Scheduling from source and measured interference

## 06: What can we infer before running a test?

[fingerprint.mjs](fingerprint.mjs) uses the TypeScript parser and symbol
resolver without executing test modules. It counts call sites in the body,
then in a bounded traversal of statically resolved helpers, methods, scoped
before/after-each hooks and requested fixtures. It follows local imports
and a supplied Grafana plugin build. Traversal visits each implementation
once, with a 96-function bound. Branches may not run, loops may run many
times, callbacks may not be invoked, and method names can be ambiguous.
There is no full fixture scope, dynamic dispatch or automatic-fixture model.
Every matched Grafana test has unresolved calls. Treat counts as hints only.

The [two-VM archive](https://github.com/quality-sh/millwright/actions/runs/52730930378)
uses Grafana `d1729c53a7f44e2e58947eb44eb896c2fb1c30b3`, plugin-e2e
3.2.0 and stock Playwright 1.62.1. The scan took about 0.99 s for 157
files (389 syntactic declarations); 87 cases across 45 files matched
the W=16 catalog uniquely by relative path and literal title. Only five
bodies contained direct navigation sites. All 87 had reachable navigation
sites when including fixtures, including shared bootstrap work.

This was a failed suite: 75 passed, 11 failed and one timed out. For a
duration diagnostic only, take the 75 successes in 42 files. Hold out one
entire spec file at a time. Compare training median to ridge regression on
log duration with log1p counts standardized on training files and penalty
`n_train / 4`. This uses other files' labels from the same run; it tests
source features, not cold transfer to another application. No W=32 or
W=64 labels enter the analysis.

| Inputs | Mean absolute attempt error | Mean absolute body error | Body rank correlation |
|---|---:|---:|---:|
| Training median | 6.23 s | 5.15 s | — |
| Body | 5.65 s | 4.39 s | 0.64 |
| Expanded graph | 6.19 s | 4.61 s | 0.57 |

The expanded graph exposes hidden work but adds little separation when
fixtures are common to nearly everyone. Keep shared setup separate from
test-specific calls. Durations are not labels for CPU, rendering or server
demand. [Matched inputs](data/52730930378/static.json) · [Report](envelope.json).

## 07: Can we measure contention?

[mix.mjs](mix.mjs) runs six independent, purpose-built [Playwright
bodies](workload.spec.cjs) directly, with separate preallocated contexts.
One compute loop, two forced DOM layouts, three loopback API calls with
70/110/150 ms delays. All processes inherit affinity to one logical CPU;
the CPU is not reserved. One Chromium 151.0.7922.34 headless shell,
Playwright 1.62.1, GPU disabled. No Grafana application or Millwright
runner in this probe. One unscored warm-up, six rotated rounds, every
body checks its result. The harness aborts on failure.

Compare serial uninstrumented and instrumented runs. For the three page
bodies, enable CDP Performance with `threadTicks`, difference the counters
and detach. For API bodies measure request wall time in the runner. No
renderer cost is inferred from a missing CDP session.

| Body | Median serial wall | TaskDuration range | Median LayoutDuration |
|---|---:|---:|---:|
| Compute | 92.9 ms | 89.90–90.27 ms | 0 |
| Layout | 53.7 ms | 53.04–53.48 ms | 48.3 ms |
| Relayout | 78.6 ms | 73.18–75.18 ms | 67.6 ms |

`ScriptDuration` stayed zero even in the compute loop invoked via
`page.evaluate`. It would miss that work on its own. The counters overlap;
do not add layout to task time. They exclude other processes and cannot
establish paint cost. Serial median queue time went from 569 to 581 ms
with instrumentation. Attaching, collecting and detaching cost 3.3–6.8 ms
per page by median outside the body. The probe samples CDP serially only;
it does not establish concurrent attribution in shared renderers.

At width two, alternating browser and API calls in source order beat FIFO
six times (381 versus 415 ms median), but shuffled order took 346 ms
median. Alternation left the longest wait until last. [Raw calibration](data/mix.json).

## 08: Is an exact solver worth it?

Satisfiability asks whether a schedule is allowed. Here each of the six
bodies is independent and eligible; the objective is to minimize makespan.
[envelope.py](envelope.py) exhaustively checks all 720 orders at each of
widths 1–3. This is exact **only** for fixed-width, non-idling list
schedules in the simulator. No SAT library. Use serial median wall time,
assign median CDP task time to local work, the balance to delay and a
nominal microsecond to service. API bodies are modeled as nearly pure
wait. Use the existing split CPU–delay–service–CPU model with one core,
three servers and ample RAM. All 2,160 candidates succeeded. The search
took about 120 ms of Python CPU time. Its best predicted times were 285 ms
at width two and 225 ms at three.

Freeze the selected orders, then run **new repetitions of the same work**
without CDP. Within each width rotate six policies over six rounds; alternate
which width runs first. Shuffle uses one deterministic permutation per round,
shared between widths. Source-only prefers a browser job if none is active,
otherwise an API job, breaking ties in file order. Greedy uses the same rule
but takes the longest previous serial duration within the preferred group.
Longest uses only historical duration. Planned uses the offline order.

| Policy | W=2 queue | W=3 queue | W=2 with contexts | W=3 with contexts |
|---|---:|---:|---:|---:|
| FIFO | 418 ms | 385 ms | 601 ms | 578 ms |
| Shuffle | 365 ms | 316 ms | 526 ms | 470 ms |
| Source-only | 343 ms | 229 ms | 538 ms | 382 ms |
| Longest first | 383 ms | 229 ms | 536 ms | 383 ms |
| Greedy | 300 ms | 229 ms | 464 ms | 384 ms |
| Planned | 294 ms | 229 ms | 451 ms | 388 ms |

These are medians, 72 queues and 432 successful bodies. Queue times include
dispatch and drain. Context columns add serial creation and teardown, not
browser launch, source scan, prior collection or planning. At W=2 the
greedy rule took 1,814 ms summed over six rounds versus 1,809 ms planned.
At W=3, longest-first alone was competitive. The compute body took 232 ms
at W=3 FIFO and 95 ms with source-only. Even W=2 source-only beat W=3 FIFO
on queue time. This is a deliberately clustered workload, not a representative
production queue. Six repetitions cannot distinguish sub-millisecond differences.

Median greedy dispatch bookkeeping for all six choices was 0.034 ms at
W=2. Scanning these six bodies took 46–47 ms with TypeScript loaded, or
224 ms median across five fresh Node subprocesses including startup, loading
TypeScript and returning the features. The cold standalone scan alone
exceeds the W=3 queue saving. No disk cache, training or model persistence
was charged to any arm; cache integration and invalidation remain untested.

Use an exact search as a small offline reference. For the live scheduler,
rank only groups already eligible under deterministic ordering, isolation,
lease and capacity rules. Keep unknown work conservative and include fairness
before testing long queues. The next useful comparison is shadow ranking
on mixed real suites using already-parsed source or cached history, with
full setup, telemetry and wall costs and untouched applications and hosts.

[Raw follow-up](data/dispatch.json) · [Paired summaries](dispatch.json)

## Reproduction

From the lab, Python 3.12 with NumPy 2.5.5 and SciPy 1.18.1. Node 22
with TypeScript 5.9.3 and Playwright 1.62.1 available via `NODE_PATH`.
The saved `static.json` and browser records suffice for analysis. For a
fresh browser run use the matching Playwright headless shell, set
`PLAYWRIGHT_BROWSERS_PATH` if needed, and select an allowed CPU below.
Save the original records elsewhere before regenerating.

```sh
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
../.venv/bin/python -B -m unittest
node --test test_fingerprint.mjs test_mix.mjs
nice -n 12 taskset -c 2 node mix.mjs > data/mix.json
../.venv/bin/python -B envelope.py
nice -n 12 taskset -c 2 node mix.mjs envelope.json > data/dispatch.json
../.venv/bin/python -B envelope.py --dispatch
```

To rebuild the Grafana inputs, use `gh run download 52730930378 -R
quality-sh/millwright -n fullstack-1 -D data/52730930378` if the archive
is missing. Point `GRAFANA` at the pinned checkout with `e2e-playwright`
present, and `PLUGIN` at the installed `@grafana/plugin-e2e/dist`.

```sh
node fingerprint.mjs "$GRAFANA/e2e-playwright" "$PLUGIN" > /tmp/opencode/mw-static.json
python3 -B - <<'PY'
import json
from pathlib import Path
p = Path('data/52730930378')
catalog = json.loads((p/'16-stock.json.events').open().readline())['catalog']
rows = json.load(open('/tmp/opencode/mw-static.json'))
matched = [r for r in rows if r['file']+':'+str(r['title']) in catalog]
assert len(matched) == len(set(catalog)) == len(catalog)
(p/'static.json').write_text(json.dumps(matched, indent=2)+'\n')
PY
```
