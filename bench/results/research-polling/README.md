# Smart wait experiment, Playwright 1.62.1

Base `237ca20`, measured runtime `7a443f1`. Use `MILLWRIGHT_SMART_WAIT=1` to enable.
Off by default. Do not infer an average E2E sleep fraction from these workloads.

## Audit

Line references are for `playwright-core/lib/coreBundle.js` before patching:

- 23742–23845: `Frame.expect` runs action prechecks and one `_expectInternal`
  with `nullProgress` (no abort), then on mismatch immediately repeats with
  real progress. Each retry runs prechecks and queries again. Strict except count
  and array matchers. `callMatchedElements` checks strictness before the callback.
  Utility-world `injected.expect` uses element states (visible, hidden, enabled),
  text matcher or array length. No match satisfies hidden, negated visible and
  count zero, not positive enabled/visible/text. Mismatches may compute an ARIA
  snapshot; missing single selectors can cost a second CDP evaluation per attempt.
- 23446–23489: `retryWithProgressAndBackoff` supplies 20, 50, 100, 100, 500 ms,
  dropping trailing intervals above timeout/5 for nonzero timeouts. The helper
  prepends zero and repeats the last interval. Default nominal expect attempts
  at 0, 0, 20, 70, 170, 270, 770, 1270… plus work. Node timers race page,
  frame and progress closure. Non-retriable errors escape immediately.
  `pollAgainstDeadline` (4285) is for `expect.poll` / `toPass` (playwright/lib/
  matchers/expect.js:12976,13394), not these locators. No `expectWithPolling`,
  `pollMutation` or `pollRaf` here. `waitForFunction` (23855–23907) actually
  loops in the browser via rAF or numeric timeout, with outer retries on errors.
- 23177,23490: `waitFor` uses the frame backoff, checking attached/detached or
  actual visibility; no stability. Click/fill resolve strict handles with the
  same backoff and re-resolve on detachment. An existing handle uses a separate
  `_retryAction` (19778) with browser sleeps 0/20/100/100/500 repeating 500.
  `waitForElementState` (20291) also uses that loop. Normal click (19870)
  checks stable first, then visible/enabled; scrolls, computes a point, checks
  frame hit targets and installs an input interceptor. Failed checks retry.
  Injected code (19475) compares exact top/left/width/height on two rAFs in
  Chromium (one equal pair); motion fails that attempt. Fill (20028) checks
  visible/enabled/editable, not position or hit target. Force bypasses checks.
- `lazyPaintDriver.js:72–124,158–245`: per-connection scheduler checks every
  10 ms, serializes due frames round-robin, skips overlapping rounds. Activity
  within 500 ms, damage (fewer than five clean frames), or paint demand keeps it
  active. Wrapped non-HeadlessExperimental sends, including assertion evaluates,
  and lifecycle/network-finish events reset activity. No general DOM mutation
  wake. BeginFrame uses original send and usually no display update. Idle target
  32 ms quantizes to ~40 ms. A fresh stability evaluate reactivates the driver
  before its two samples; an already pending rAF loop can slow down. Geometry
  flush for DOM.getBoxModel separately forces two frames. No evidence for a
  mandatory 500 ms rAF stall. Long scheduler rounds can still queue work.

## Evidence and limitations

`analyze.py ORIGINAL_BENCH_RESULTS TRACE_ZIP` produced `steps.txt`; the third
run was absent locally, retrieved via Actions artifact 17950341266 from
52044097833. `bench/step-probe.cjs:31` records only top-level steps. Durations
include real work, queueing and necessary waits; nested hooks and DOM-ready times
are unknown. W6 Millwright expect time / summed test duration: xyflow 4.18%,
Lexical 1.75%, traced Lexical 1.92%. Click/fill/wait titles account for another
9.99%, 12.41%, 11.43%, respectively. These are not wasted-sleep percentages.
Traced Chromium Scheduler::BeginFrame event counts 3721 MW vs 1266 stock
(different process coverage); MW Node profile only four direct self samples
in retry helpers out of 47731. Neither measurement isolates parked CPU.

Run `node bench/results/research-polling/probe.cjs stock` then `mw`, then
`mw` with the flag. `SHELL_PATH` selects a shell (local cache revision 1248,
Chrome 156.0.8078.4). Same for `parity.cjs`. Local one-page direct launch
with Millwright patch loader and lazy paint flags, not the full runner.
DOM mutation timestamp to API completion in ms (Date.now, same host; includes
necessary input/transport, no post-measurement evaluation). SPA uses the
status mutation observer; synthetic input inserted after 410 ms.

| Arm | SPA load | SPA refresh | visible | waitFor | click | fill |
|---|---:|---:|---:|---:|---:|---:|
| Stock | 2 | 227 | 374 | 371 | 385 | 373 |
| MW | 4 | 229 | 378 | 368 | 398 | 370 |
| Smart | 3 | 1 | 2 | 3 | 22 | 4 |

Parked CPU ms/s = Node process.cpuUsage + browser tree SystemInfo.getProcessInfo;
outgoing CDP commands/s via CRConnection._rawSend. Short noisy samples (2.5 s
unmatched response, 2.6 s unmatched visible; initial active burst included).

| Arm | Network CPU / commands | Expect CPU / commands | Expect beginFrame/s |
|---|---:|---:|---:|
| Stock | 6 / 0 | 13 / 7.7 | 0 |
| MW | 31 / 36.8 | 75 / 92.0 | 84.3 |
| Smart | 25 / 37.6 | 73 / 94.9 | 84.6 |
| Smart + diagnostic short burst | 18 / 26.0 | 44 / 46.5 | 36.1 |

Smart races a utility-world MutationObserver against the original Node timer
on selector backoffs >=100 ms. One extra attempt per interval, with original
checks, errors and actionability. Observer self-cleans on mutation or timer.
Does not optimize inner retries. Registration races, frames, shadow DOM and
CSS-only changes rely on fallback. Extra attempts can observe transient states
including strict violations. A parked miss increased calls from 20 to 27.
This is a latency experiment, not a general CPU win.

`-r ./bench/results/research-polling/short-burst.cjs` simulates a 60 ms hold
instead of 500 ms in the probe only. Measured active/idle rAF medians:
stock 16.7/16.7 ms, MW 9.9/40.2, Smart 10.7/40.2, short burst 40.2/40.3
(windows 0–450 and 700–1150 ms). Lower burn trades off animation cadence.
Do not turn frames off: JS rAF-only progress and CSS animations need them.

Stock, MW, Smart and short-burst passed focused parity (strict, hidden,
concurrent assertions, movement, CSS-only visibility, overlay, readonly,
navigation). Omitting MW's required `--disable-threaded-animation` in an
initial manual launch allowed a click during motion. Keep the real flags.
`node --test bench/oss-concurrency-bench.test.js` passed 17/17 before and
with the experiment. Passing probes are not proof of universal equivalence.

## GitHub Actions, two CPUs

- [xyflow](https://github.com/quality-sh/millwright/actions/runs/52076759662):
  W6, 58/58 in all arms. Wall stock 19.95 s, MW 14.78 s, smart 14.57 s,
  repeat MW 14.70 s. Smart p95 2053 ms vs 2291/2200 ms. One sweep only.
- [SPA](https://github.com/quality-sh/millwright/actions/runs/52076761028):
  W8 one-root cached, 48 journeys, three successful runs per arm. MW wall
  34.83/34.81/35.08 s, smart 33.46/34.87/32.89 s, median -3.9%. Same run's
  conformance reached the profiler after passing Chromium capture parity 4/4;
  duration skew 2.27 vs required >=3 and mixed vs HTTP stopped the suite.
- [Profiler isolation](https://github.com/quality-sh/millwright/actions/runs/52077424699):
  both arms failed the same two assertions. Duration skew was 1.26 disabled
  vs 2.45 enabled, and both reported mixed. These reproduce without the patch;
  full conformance remains unverified.
- [Lexical smoke](https://github.com/quality-sh/millwright/actions/runs/52076760270):
  only one Clear test by default, passed all arms. The first attempt at the
  full historical filter hit ERR_EMPTY_RESPONSE in relay verification before
  any test (52077046328).
- [Lexical historical filter](https://github.com/quality-sh/millwright/actions/runs/52077309428):
  W6 MW 24.22 s, smart 24.43 s, repeat MW 24.06 s, 31/31 each. Smart
  p95 7293 ms vs 7171/6644 ms. Stock 30/31 (History IME innerHTML mismatch)
  caused a red workflow. No clear speedup on either OSS workload; keep opt-in.
