# CPU investigations with fresh browser contexts

Research baseline: `e262ee0`, Playwright 1.62.1 and Chrome Headless Shell
151.0.7922.34 (revision 1234). The [xyflow results](xyflow-cpu.md) are
measurements on GitHub Actions. The probes below use synthetic fixtures
on Linux to identify mechanisms. Do not use their times as capacity estimates.

## Decision: stop URL-based compilation cache work

The CDP `Page` compilation cache did not produce a blob for an external ES
module with script streaming on or off. In contrast, it produced a blob for
the same bytes as a classic script. Only the classic script with streaming
off reused the supplied blob. This matches the pinned Chromium
[script runner](https://github.com/chromium/chromium/blob/151.0.7922.34/third_party/blink/renderer/bindings/core/v8/v8_script_runner.cc)
and [Page agent](https://github.com/chromium/chromium/blob/151.0.7922.34/third_party/blink/renderer/core/inspector/inspector_page_agent.cc).
This CDP path is distinct from Chromium's native cache in a persistent profile.

All 12 loads used fresh contexts, made a new origin request and saw empty
cookies and local storage. A fresh request did **not** guarantee fresh code.
In the classic-script control, the origin served B at the same URL and with
the same length as A. With a cache entry for A, the page executed A. A longer
script executed correctly after a rejected deserialization attempt.
Check the executed result, not just `V8.CompileDeserialize`.

Comparing the actual response bytes before injection avoided stale execution
in the single-load fixture. A 50,706-byte source required 67,608 base64
characters from Chromium and 168,320 back on a hit. The experiment did not
establish a binding between an entry and one particular request if another
load uses that URL. Do not ship this approach.

## Where a fresh page spends CPU

The staged stock Playwright diagnostic used four blocks, ten cycles per
stage, 280 fresh contexts and two-CPU affinity. Each block varied the order
of the stages. Values are medians of adjacent stage differences within
each block, including Node, browser descendants and the loopback server.
The harness used Linux `wait4` and collected adopted children separately.

| Added operation | Incremental CPU ms per cycle | Range across blocks |
|---|---:|---:|
| Context creation and close | 4 | −25 to 13 |
| Blank page creation and close | 47 | 46 to 53 |
| Static navigation and check | 36 | 25 to 48 |
| Load a 1.07 MB external module without mounting | 30 | 12 to 52 |
| Mount an interactive graph | 24 | −2 to 35 |
| Two locator clicks with a verified interaction | 61 | 49 to 93 |

Context cost was below reliable measurement resolution. The page and click
costs include necessary browser and application work. They justify measuring
page setup and first-use locator costs separately, not reusing test state
or disabling actionability checks. Removing unused functions saved a median
28 CPU-ms, but one block regressed by 36 ms. Millwright cannot assume that
it can remove application code.

## Playwright's first locator

In the [six-worker xyflow trace](https://github.com/quality-sh/millwright/actions/runs/52014781145),
a parse signature calibrated against Playwright's `InjectedScript` appeared
85 times across 58 tests. It accounted for about 0.50 renderer CPU-seconds
in Millwright and 0.49 in the repeat control. In 27 renderers it appeared
twice. A synthetic `locator.evaluateAll()` after a click reproduced the
second injection in a different JavaScript world. Sharing handles between
these worlds would change behavior.

A separate three-click diagnostic sent 79 CDP commands. The injected script
accounted for about 331 KB of 388 KB outbound JSON. Replaying serialization
with a pre-escaped constant fragment reduced Node thread time from roughly
949 to 350 microseconds per large message. This is a small opportunity at
one or two messages per test. It saves neither the transfer nor the parse.
Keep dynamic options, custom selectors, event ordering and input barriers
intact. CPU samples in `writeUtf8String` do not measure avoidable JSON work.

One candidate to measure is the internal locator result. In Playwright
1.62.1, `_retryWithProgressIfNotConnected` gets `{log, success, element}`
then reads the metadata and the element handle in two separate evaluations.
`ElementHandle` also initializes a preview after the locator already
computed one for its log. In the diagnostic these operations accounted for
nine of 28 `Runtime.callFunctionOn` commands across three clicks. This is
an investigation target, not nine removable calls. Any change must retain
the same element, public handle previews, strictness errors, detachment
handling, actionability, navigation waits and trace output.

## Native CBOR versus JSON

The stock shell supports `--remote-debugging-pipe=cbor`. Chromium's
[pipe handler](https://github.com/chromium/chromium/blob/151.0.7922.34/content/browser/devtools/devtools_pipe_handler.cc)
uses [CRDTP framing](https://github.com/chromium/chromium/blob/151.0.7922.34/third_party/inspector_protocol/crdtp/cbor.h).
The local probe switched only Playwright's pipe and launch argument in
memory. The browser used its native implementation; the Node adapter was
JavaScript. This was a prototype for selected commands, not a full codec.

The smoke check exercised large Unicode strings, an exception and a
byte-identical screenshot. Across four fresh pages with three locator
clicks and reads each, both arms sent 322 commands. Total wire bytes fell
from 1,640,444 to 1,583,431 (3.5%). Most outbound data was source text.

Timing runs disabled wire counts and tracing. Each batch used four
concurrent loops on two CPUs. One workload opened 20 fresh contexts and
pages, navigated to a local counter, verified storage isolation, clicked
three times, checked each value and closed each context. The other issued
6,000 small `Runtime.evaluate` commands via four page CDP sessions and
verified every result. Linux `wait4` CPU includes the entire process tree
from startup through shutdown. Wall time covers the worker loop only.

In six alternating pairs, median whole-tree CPU changed by −2.7% for
fresh pages and −3.3% for the CDP loop. The binary adapter uses one write
per message while Playwright sends JSON and its NUL delimiter separately.

We added single-write JSON and ran all six orders of the three transports.
The table shows median within-block differences. Negative means less CPU.

| Workload | One-write JSON vs stock | CBOR vs stock | CBOR vs one-write JSON |
|---|---:|---:|---:|
| Fresh page and three clicks | −2.4% | −5.7% | −4.1% |
| Small CDP calls | −1.4% | −2.9% | −1.3% |

Across both experiments, CBOR used less CPU than stock JSON in 11 of 12
pairs for each workload. Paired median reductions were 4.55% for fresh
pages and 2.96% for CDP. The first three-way block had an unusually slow
stock page batch (10.6 s versus a typical 1.6 s). It remains in the table.
Without that block the page CPU differences versus stock and one-write JSON
were −5.0% and −3.5%. All workload assertions passed. Two single-write
JSON batches had one adopted child each exit on SIGTERM; the harness
included their CPU and both Node processes exited successfully.

Treat this as a candidate for an opt-in xyflow comparison, not a reason
to rewrite the transport. No application bundle or Playwright Test runner
ran in this probe. Compare with both stock and single-write JSON using
the same command stream, verify diagnostics and traces, and check p95
and CPU per test on real workloads before deciding. The binary protocol
does not eliminate locator calls, script injection or actionability checks.

## Fresh-context xyflow experiment

Use `protocol_sweep=true` in the two-runner workflow with `target_app=xyflow`.
This runs stock, Millwright, single-write JSON, native CBOR, locator reads,
window lookup overlap, stack processing, CBOR + locator reads + stacks,
then Millwright again. Only the selected benchmark processes load
`bench/protocol-experiment.cjs`. The binary codec is a diagnostic subset
for the pinned browser. No runner default changes.

The locator arm reads the temporary result's own properties once, including
the node reference and its preview. Public handles still get their normal
preview. The window arm starts the same window lookup and waits for it
before viewport setup, allowing independent page setup to proceed. It
excludes popups, persistent contexts, headed mode and video. In six local
pairs with 288 fresh contexts, median CPU fell 3.1%, but one pair regressed
7.8%. Test it separately from the combined changes.

The harness rejects a candidate row if the expected pipe or locator code
never ran, or if the overlap arm never started a window lookup. Keep
untraced CPU, test p95 and overlap separate from trace attribution. Compare
each arm with the two controls on that runner and inspect stock outcomes
including any failures and skips.

For a shorter comparison, set `protocol_candidates=protocol-combined,stacks`
with `protocol_sweep=true`. Each runner runs stock and Millwright, the
selected candidates in order, then Millwright again. Separate comparisons
can run in parallel. Keep the low-worker stock reference on the same
machine when measuring capacity.

The workflow checks the pinned xyflow test tree before discovery and after
the sweep. It fails on changes to tracked files or extra files in `e2e`.
Both runners use the same separate `mw-bench.config.mjs` for Chromium,
the remote React example, worker count, zero retries and reporting. The
test timeout is Playwright's normal 30 seconds. The 58-test selection and
the full 186-test run use the same upstream assertions and helpers.

### Results at `25fe033`

The [timing run](https://github.com/quality-sh/millwright/actions/runs/52023592213)
used six workers and five repetitions. The [capacity run](https://github.com/quality-sh/millwright/actions/runs/52023592180)
used two, six and seven workers and three repetitions each. The two
machines each had a two-CPU limit, 8 GiB of memory and no swap. Both ran
xyflow `69efc8e`, Playwright 1.62.1 and headless shell 1234. No PSS scans
or CPU tracing ran during timing.

All 36 rows passed: **7,308 of 7,308 executions**, including stock and
the controls. Each row had the discovered execution IDs. The protocol
markers matched the requested operations. Differences in counts of
reported steps occurred only at the `expectToStay` assertion and the
`getTransform` read in `utils.ts`. The upstream helper repeats its checks
until a wall-clock deadline. In a separate synthetic diagnostic, both the
combined and window configurations matched Millwright on 61 reporter
events and 24 stack-bearing trace entries, including four intended failures.

Each cell is the median of four percentage changes. For each worker count
and run, compare with the mean of the two Millwright controls on that
machine. CPU covers the benchmark cgroup less monitor CPU. The Node and
renderer columns are samples and can miss short-lived processes. Overlap
is the time-weighted mean number of active tests, including waits.

| Candidate | CPU | Node | Renderer | Test p95 | Tests/min | Overlap |
|---|---:|---:|---:|---:|---:|---:|
| Single-write JSON | −0.8% | −0.7% | −1.1% | +0.9% | +0.7% | 0.0% |
| CBOR | −3.1% | −0.6% | −2.0% | 0.0% | +2.6% | −0.3% |
| Locator read | −0.5% | +0.3% | −1.8% | −1.1% | +1.3% | −0.1% |
| Window overlap | −0.6% | −0.2% | −1.2% | +1.0% | +1.5% | −0.1% |
| Stacks | −4.6% | −20.3% | −1.1% | −6.6% | +3.5% | +1.3% |
| CBOR + locator + stacks | −6.1% | −16.7% | −1.8% | −5.8% | +6.0% | +1.1% |

CBOR used less CPU than single-write JSON in all four comparisons
(median −2.4%). The combined configuration used 2.1% less CPU than
stacks alone, but its median paired p95 was 1.0% higher. Against stock,
combined used 30.8% less CPU and completed 42.2% more tests per minute.
The four settings come from only two runners with a fixed candidate order.
The two Millwright controls differed by up to 4.5% of their mean CPU.

The capacity runner measured a stock p95 of 1,103 ms at two workers,
giving a limit of 2,206 ms. At seven workers, combined sustained 6.86
overlapping tests (median and peak seven), 1,921 ms p95 and 311.5 tests
per minute. Both Millwright controls and stock also met the limit at seven
on this machine. This does not establish a higher capacity than the
controls. Start at six on this workload and measure on the target runner.

The [full suite](https://github.com/quality-sh/millwright/actions/runs/52023592214)
had the same per-ID outcomes for all nine configurations at six and twelve
workers. Each had 183 expected outcomes, one unexpected pass
(`react-wiring.spec.ts:35`) and two skips (`keyboard.spec.ts:285` and
`viewport.spec.ts:73`). None of the 18 rows qualified as a strict pass.
The combined CPU changes were −5.0% and −4.0%, respectively. Keep these
3,348 scheduled executions separate from the passing subset.

Prioritize the stack changes for cross-application validation. Leave CBOR
in the benchmark until the codec and diagnostics cover more workloads.
The locator probe reduced commands from 79 to 73 for three click/read
pairs, but neither that change nor window overlap showed enough CPU savings
to justify a production patch.

The [focused follow-up](https://github.com/quality-sh/millwright/actions/runs/52027067225)
ran combined before stacks at seven workers. Both pinned-source checks
passed. All five configurations passed the same 58 tests. CPU fell 5.3%
for combined and 4.5% for stacks versus the mean of the controls. The
single worker setting does not give a low-concurrency reference.

### Compiling the JavaScript codec

[scriptc 0.6.0](https://github.com/vercel-labs/scriptc/releases/tag/v0.6.0)
compiled the unchanged `bench/crdtp.cjs` and a standalone driver to a
Linux x64 executable with Clang 19. Its coverage report accepted all 152
codec statements, with 99 in the dynamic tier. This experiment does not
compile Playwright or measure a bridge from Node to native code.

In six alternating pairs on one CPU, the compiled executable used 4.78
times the CPU of Node 22.22.0 for 60,000 small round trips. For 500 large
round trips with a 336,000-byte string it used 0.50 times the CPU. These
are median paired ratios of user plus system CPU, including startup.
Each case encoded and decoded its own messages, split every fourth frame,
and checked the decoded fields. A large round trip is atypical: Playwright
sends large scripts but generally receives a small acknowledgement.

To measure that asymmetry, we recorded four fresh contexts on the
synthetic counter page, with three clicks and reads in each. The 323
outbound commands had a median size of 201 bytes. Four commands accounted
for 1,268,821 of 1,503,817 outbound bytes. The 459 incoming messages took
only 79,797 bytes in 345 chunks. Before each timed replay, we checked
every encoded byte and compared the decoded messages as JSON.

| Replay phase | Node CPU ms | Compiled CPU ms | Paired CPU ratio |
|---|---:|---:|---:|
| Encode commands | 1.95 | 13.90 | 7.16× |
| Frame and decode replies | 1.21 | 1.88 | 1.57× |
| Both | 3.22 | 15.94 | 4.92× |

Each result is the median over six alternating pairs. Subtract the CPU of
a zero-loop process that loads and verifies the same capture, then divide
by 60 replays. The combined result is a separate measurement. This test
uses the original untyped JavaScript. It says little about other programs
or purpose-built native implementations.

For in-browser attribution use `protocol_sweep=true` with the explicit
`protocol_candidates=cbor,cbor-profile`. Only the second candidate times
the Node main thread around encoding, framing and decoding. Framing includes
scheduling deferred delivery. The counts include clock overhead and omit
pipe I/O and the browser's own processing. Treat these as an estimate of
the cost in scope, not a prediction of the savings from native code.

On [xyflow at six workers](https://github.com/quality-sh/millwright/actions/runs/52038873287),
all five configurations passed 58/58. The diagnostic measured 115 ms
encoding 6,633 messages, 13 ms framing and 92 ms decoding 9,837 messages.
That is 3.81 CPU-ms per test, or 0.71% of 31.08 workload CPU-seconds.
Uninstrumented CBOR used 0.04% more CPU than the mean of the two controls
and its test p95 rose 8.1%. The savings from the longer runs did not
repeat here. Keep JSON as the default and stop the native codec work.

Two four-worker Lexical comparisons at `fcbcad1` tested the same seven
configurations with different candidate orders. Both source checks passed.
The reported step categories, titles and locations matched stock for every
execution ID. The table compares each uninstrumented candidate with the
mean of the two Millwright controls on that machine.

| Lexical selection | CBOR CPU | Stacks CPU | Combined CPU | Combined p95 | Profiled codec share |
|---|---:|---:|---:|---:|---:|
| [Editing and formatting](https://github.com/quality-sh/millwright/actions/runs/52039305020) | +5.2% | +0.8% | +2.7% | +16.1% | 0.31% |
| [Links, code, rules and dates](https://github.com/quality-sh/millwright/actions/runs/52038873635) | −1.6% | −2.1% | −6.5% | −10.4% | 0.34% |

Editing and formatting passed all 217 executions. Its two controls differed
by 8.7% of their mean CPU. The other selection matched stock in all seven
rows: 53 passed and one skipped per row. The pinned `CodeActionMenu.spec.mjs`
calls `test.skip(true)` before its copy test. The strict check rejected those
rows. Do not pool the two workloads or infer a general speedup. Stacks alone
reduced sampled Node CPU on both (9.0% and 16.9%), but that did not
consistently reduce whole-workload CPU.

## Stack compatibility beyond xyflow

Stock, the combined stack experiment and two Millwright controls produced
the same four intended failures (in-flight cancellation, a closed page, a
nested boxed step and fixture teardown) and one success. All four matched
on failure locations and the 24 stack-bearing trace entries. Raw reporter
events differed from stock in browser launch events and ANSI formatting.
The candidate matched both Millwright controls on the checked fields.

The [xyflow CPU savings](xyflow-cpu.md#stack-processing-without-profile-reuse)
are still specific to that application. To check another application, use
`target_app=lexical`, `cpu_sweep=true`, `workers_list=1`, `repeat_each=1`
and the default Cloudflare tunnel. The default smoke case is Lexical's
`Clear.spec.mjs`. Use `spec_filter` to select further upstream files.

Both jobs check out Lexical at `327711e55dbcfa616772ca849fd38aace4eeb4b0`.
The host builds the playground and transfers the assets that the upstream
helper looks up during discovery. The test machine forwards localhost:4000
to the app host. It does not serve the copied build. The adapter imports the
original CI config, removing its local server, disabling retries and pinning
Chromium and Playwright. It keeps the 150 s test, 10 s action and 30 s
navigation timeouts and upstream 50 ms slow motion. All four configurations
must fetch assets from the host and pass the same discovered tests. A
one-test smoke run says nothing about throughput or capacity.

The [five-file comparison](https://github.com/quality-sh/millwright/actions/runs/52027067201)
ran `Clear`, `ClearFormatting`, `TextFormatting`, `Toolbar` and `History`
at four workers. All four configurations passed 31/31 with identical
reported step categories, titles and locations by execution ID. Git
confirmed that the tests and upstream configuration were unchanged.
The startup check matched 17 responses against the build. Earlier runs
failed during editor startup with `Unexpected token '<'`. The static host
had returned the HTML shell for missing scripts. A synthetic page reproduced
that error. The host now limits SPA fallback to document requests.

Stacks used 3.6% less workload CPU and 13.1% less sampled Node CPU than
the mean of the two Millwright controls in this one comparison. The two
controls differed by 3.3% of their mean workload CPU. Stock fetched 601
assets from the host and each Millwright configuration fetched 26 through
the HTTP relay with asset caching enabled. Do not attribute the difference
from stock to stacks alone.

Do not use this run for capacity. In each JSON report, the start time
plus duration of `Multiline selection format ignores new lines` extended
381–482 ms past the next test's start on the same worker, including 416 ms
on stock. This gave a spurious peak of five at four workers. The xyflow
subset reports above had no overlapping intervals on the same worker.

### Correction: measure elapsed time at the worker

Playwright 1.62.1 can count part of a test twice when it calls
`page.pause()` in headless mode. The first pause tells the timeout manager
to ignore timeouts. The manager adds elapsed time to the current slot at
that transition and again at the end of the test body, using the same
start time. The resulting duration is not an elapsed interval. On stock
Playwright, a synthetic test showed 405 ms of apparent overlap with its
successor. The worker actually had a 0.290 ms gap before the next test.

The benchmark now uses worker timestamps from the start of `Before Hooks`
through the end of `After Hooks`. This includes setup, waits and teardown
inside those hooks, but excludes later worker cleanup. `timingSource` is
`worker-hooks`. Each step file includes the test ID, attempt, worker,
parallel slot and both endpoints. Missing or inconsistent measurements
invalidate the row. The runner does not clip overlapping intervals.
`playwrightTiming` retains the original duration statistics. Earlier
artifacts lack the worker endpoints, so their latency and overlap figures
cannot be converted to this time basis.

Cold and warm synthetic stock and virtual runs at four workers all gave
peak four from the hooks and from independent monotonic worker dispatch
timestamps. Reconstructing endpoints from JSON durations gave peak six.

Epic Stack still needs a dynamic host and consistent database and mock
state between fixtures and application.

Local experiments under `bench/results/`: `research-bytecode/`,
`research-startup/`, `research-protocol/`, `research-cbor/` and
`research-stack/`. These scripts and raw results are outside version control.
