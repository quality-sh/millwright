# Playwright density, compatibility and native runner research — agent handoff
**Date:** 25 December 2026  
**Purpose:** Continue the research and build a faster, denser browser-test execution engine, using a living specification and measured correctness as the basis for any port. Treat this as an engineering brief, not a claim that a replacement has already been built.

## 1. Objective and product direction

Ben's priority is **how many real browser tests can run concurrently and efficiently on a small CI machine**, not merely reducing the latency of an individual test. An enterprise suite may contain thousands of browser-only tests and take hours; the opportunity is to get substantially more *correctly completed tests per minute per machine/dollar*, while preserving isolation, observability, failure handling and useful assertions. Target a standard small private GitHub Actions Linux runner (2 vCPU/8 GB) first; also evaluate 4 vCPU/16 GB, representative of standard public Linux hosted runners. Do not conflate the two runner classes.

Desired capabilities:
- High-density, adaptive scheduling; less process, memory and browser-coordination overhead; efficient queueing across machines.
- Embeddable native core (Rust likely first choice; investigate Blood for suitable hotspots). Keep multiple language bindings feasible.
- First-class component testing, with real-browser mounting, isolated component states, accessibility and property-based tests, potentially integrating Bombadil rather than rebuilding it.
- Source-linked locator identity and evidence-based recovery, with an explicit abstain outcome; no silent false-green behaviour.
- Eventually investigate a specialised execution environment or unikernel if evidence justifies it. A native rewrite alone does not eliminate Chromium's rendering costs. The browser engine itself must remain a credible reference for correctness.

## 2. Findings from experiments already run

All experiments below used local disposable synthetic fixtures on the Dot's Linux x86_64 machine, Playwright Test 1.62.1 and Chromium 152.0.7977.0 (from @sparticuz/chromium). Some experiments restricted the process tree to two logical CPUs via taskset; this was not a real hosted GitHub runner nor a hard 8 GB cgroup. Peak memory was whole-process-tree proportional set size (PSS), not summed RSS or cgroup memory. No production workload or native driver has been benchmarked yet.

### A. Process and browser topology (unconstrained local baseline)

48 invoice fixture tests per run, light (200 DOM rows) and heavy (6,000 elements). Real fill/click, assertions and storage checks. 36 measured runs, 1,728 successful test executions. Three arms:
1. Stock Playwright Test: one worker OS process / browser per worker.
2. Stock worker processes sharing one browser via launchServer/connectOptions.
3. One async Node coordinator, a shared browser and a new isolated context per logical test.

| Light workload | Time (s) | Peak PSS (MiB) |
|---|---:|---:|
| Stock, 16 workers | 5.11 | 3206 |
| Stock pooled, 16 workers | 4.42 | 2755 |
| Async, 16 contexts | 2.71 | 688 |
| Best stock, 8 workers | 4.42 | 2084 |

At equal 16, async was 1.89× faster with about 79% less PSS; heavy fixture at 8, stock 6.45 s/2,522 MiB vs async 4.86 s/1,058 MiB. Stock pooled control matters: browser sharing and scheduling are separate variables. The async prototype omits full Playwright worker fixture lifecycle, retries, reporter and module/global isolation, so these are not yet parity comparisons.

### B. Is JavaScript the root problem?

16 runs × 48 = 768 successful cases. Python 3.12.16, Playwright Python 1.62.0, pytest-playwright 0.10.0, xdist 3.9.0; JS 1.62.1.

| At concurrency 16 | Time (s) | Peak PSS (MiB) |
|---|---:|---:|
| Node stock | 4.51 | 3413 |
| Python stock (xdist) | 5.11 | 3134 |
| Node async | 2.29 | 698 |
| Python asyncio | 2.45 | 704 |

Python async vs Python stock was 2.08× faster and about 78% lower PSS. Node and Python async were close. The evidence points to process topology and scheduling, not JS intrinsically. Official non-Node bindings use a Node driver, so rewriting a language binding alone will not remove the shared driver architecture. Java and .NET were investigated conceptually, not benchmarked.

### C. Constrained CPU and batched observation pilot

Two logical CPU cores; 34 measured runs, 1,632 successful executions, plus 21/21 deliberately injected regression controls detected.

| Light workload | Time (s) | Peak PSS (MiB) |
|---|---:|---:|
| Best stock, 4 workers | 7.83 | 1526 |
| Stock, 16 workers | 12.575 | 3360 |
| Async, 8 contexts | 4.785 | 502 |
| Best async, 16 contexts | 4.44 | 683 |

Best vs best: 1.76× faster; equal concurrency 16: 2.83× faster and about 80% lower PSS. Separate stable DOM observation experiment, 32 independent read-only facts: median serial reads 9.555 ms, Promise.all 4.877 ms, one page.evaluate 0.867 ms, one CDP Runtime.evaluate via a Playwright CDP session 0.384 ms. This is ~11× for the batched read microbenchmark, **not** the whole test suite. Entire 48-case workload at 32 facts: 4.60 s serial, 3.96 s parallel, 3.95 s batched. At four facts, batching did not improve whole-suite time. Do not batch mutable actions, bypass actionability or remove retry semantics. The fixture used real fill/click/wait, checked selector counts/text, cookies and storage; seven intentional faults per mode were rejected (21 total).

Cached browser launch median 135.5 ms. Warm fresh context ~2.36 ms plus new page ~19.78 ms (about 22 ms total). These are warm-process primitives, not evidence of a VM snapshot benefit.

### D. Density pilot (the most relevant experiment)

Two logical CPU cores, one browser root with independent contexts; contexts were all mounted at a barrier, then kept open until all completed. Each session executed three genuine fill/click interactions, each with simulated 500 ms API echo, unique response token, DOM/status/cookie/localStorage verification and initially clean state. No disguised serial reuse.

| Light fixture (200 rows) | Peak PSS (GiB) | Verified operations/s | p95 operation latency (s) |
|---|---:|---:|---:|
| 16 live contexts | 0.83 | 14.8 | 1.28 |
| 32 | 1.35 | 23.0 | 1.88 |
| 64 | 2.46 | 36.2 | 2.57 |
| 128 | 4.57 | 36.1 | 4.48 |
| 192 | 6.54 | 39.0 | 6.73 |

64 and 128 are medians of two trials each. CPU capacity utilisation ~85.7%, 93.6%, and 98.3% at 64, 128 and 192 respectively. At 192, 101 peak pending requests. 192 genuine contexts fit within 6.54 GiB PSS in this local run, but cannot be claimed to fit an actual 8 GB runner including OS/backend/cgroup charges. **The efficiency knee is near 64**, not 192: 64→192 yields only 7.7% more throughput for 2.66× memory and 2.62× p95 latency. At 192 we achieved resident burst capacity, not materially better sustainable throughput.

Heavy fixture (6,000 DOM elements): 16 contexts 2.37 GiB, 9.5 ops/s, p95 2.1 s; 32 contexts average 4.25 GiB, 9.84 ops/s, p95 ~4.37 s, CPU ~99.2%. At 64 a protective 7,000 MiB PSS guard stopped the run; this was not a proven OOM. Four browser roots at 64 light contexts: ~2,643 MiB, 33.59 ops/s, p95 ~2.68 s (one trial); slightly worse than one root but reduces correlated browser failures. Total: 864 successful sessions/2,592 verified operations across 12 successful trials, plus one guarded trial.

**Conclusion:** reuse browsers and pack contexts by measured marginal resource demand. Increasing session count alone is not success. To move the throughput knee, address actual renderer/app work, coordination cost and wait-heavy workloads. Heavy pages reach the CPU/memory limit much earlier.

## 3. Correctness strategy: living spec before a port

Use Ben's Provenance invariant mining / swarm-backtrace approach on documentation and implementation, then maintain a distributed-systems conformance suite and optionally formalise the scheduler in Lean. Treat inferred rules as provisional and challenge them, rather than requiring perfection before experiments.

Existing conformance scout pins Playwright v1.62.1 at commit 26a9e470a7b3c7822084b09fb7f13902c5f37b51. Its candidate-spec.json contains 21 provisional rule/requirement candidates, with pinned source/doc evidence and check IDs, plus one disputed question. This staging JSON is **not** a native Provenance payload or approved spec. No hosted spec mutation, no actual swarm mining run, no Lean execution. Ben planned to provide Provenance access/spec; use actual CLI and schema once available.

Existing witness suite: 12 executable reference scenarios × two full trials; 15 checks passed both; 15 negative trace mutants rejected each. Cases include default ordering, parallel isolation, retries in fresh workers, retry exhaustion, serial group skip/retry, fixture dependency/cleanup order, setup failure preventing body, teardown failure, context cookie/local/session isolation and closure, timeout cleanup, worker loss/recovery, maximum failures and reporter attempt uniqueness. Intentional failing cases have expected non-zero exits. Mutants are altered traces, not actual mutated upstream implementations; distinguish the two.

One documentation/source dispute: pinned docs/src/test-parallel-js.md line 210 says workerIndex starts at 1; packages/playwright/src/runner/workerHost.ts lines 29 and 48 implement zero-based post-increment, also observed at runtime. Preserve as a question, not a promoted requirement.

Python bounded scheduler model: two logical tests, two slots, max two attempts, 407 reachable states / 6,919 transitions. Six explicit faults detected: double lease, duplicate terminal, stale completion incorrectly targeting a retry, leaked lease, unbounded retries, dispatch after stop. This is a bounded abstract model, not proof of Playwright or the next implementation.

Proposed invariants for a native scheduler: unique active lease per logical attempt; at most one terminal outcome per logical test; freshness / generation of completion messages; stale/unknown completion no-op; bounded retries; capacity and accounting preserved; stop/max-failures prevents new dispatch; clean disposal and fresh context/worker state according to scope; no false-green setup/teardown failure. Separate safety from conditional liveness/fairness. In Lean, model transitions and prove inductive preservation of these invariants; separately test correspondence between implementation traces and model. Extend to actual distributed messages (delay, duplicate, reorder, disconnect, crash/restart), including separate loss of one worker and of a shared browser.

Provenance mining procedure: pin source, partition code/docs, extract candidate requirements/rules with precise evidence, merge evidence, independently refute, retain contradictory/unsettled intent as Questions, and admit only reviewed candidates. Source: https://github.com/quality-sh/provenance/blob/d612e24c4ca4ab807a87e408abaf8e7fc4f47045/skills/provenance-swarm-backtrace/SKILL.md

## 4. Agent's recommended next milestone — representative density + parity

**First prove a meaningful performance gain on a real browser-only workload with compatibility preserved; do not begin by porting everything.**

Use a pinned, disposable local Grafana instance with a small independent dashboard-cujs Playwright subset (auth/setup and teardown included); no tests against public demos. Ben's Playwright skeleton is an additional compatibility fixture for page objects, steps and Allure reporting. Choose browser-required journeys, not trivial pages that inflate context counts. Record exact commit, browser, test selection, app version, seed and environment.

Benchmark four arms under the same measured cgroup v2 envelope (2 vCPU/8 GB and subsequently 4 vCPU/16 GB):
1. Tuned stock Playwright worker-per-browser.
2. Tuned stock Playwright workers sharing one pre-launched loopback Chromium BrowserServer (retains real Node worker boundaries).
3. Async coordinator with one browser root and fresh contexts.
4. Async coordinator with two browser pools and fresh contexts.

Use public chromium.launchServer({ host: '127.0.0.1' }) and use.connectOptions.wsEndpoint; keep browser inside the same measured cgroup, confirm root/worker process counts, preserve launch flags and close server in teardown. Playwright v1.62.1 implementation connects workers to the same pre-launched browser. This has already shown modest gains in synthetic tests, not measured on Grafana. Compare tuned best vs tuned best and equal concurrency, not a deliberately weak stock default.

Fix equivalent assertions, fixtures, retries / reporting, artefact and trace policy, cache conditions, browser version, backend utilisation and test-data isolation. If parity is not supported, report unsupported features separately rather than quietly weakening test semantics. Repeat and report variability. Sweep from small concurrency to the sustained resource knee with protective bounds.

Metrics:
- Primary: verified correct completions/minute, cost per verified completion, maximum sustainable live sessions at a fixed correctness/retry/error/resource budget.
- Secondary: setup vs execution, p50/p95/p99 completion latency, peak whole-job cgroup memory.peak and memory.events, CPU cpu.stat/pressure, browser tree PSS, process count, retries and failure blast radius. Measure backend separately or count it in the box if modelling all-in-one CI.
- Include overlapping module/global-state sentinels in logical workers (prove overlap with barrier/trace). BrowserContext isolation protects browser state, not Node module globals. Add cookie/storage isolation and deliberate setup/teardown failure, individual worker loss and shared browser disconnect controls. Compare affected work, restart, retries, cleanup and final verdict. Preserve the actual browser sandbox and tenant/process isolation; optimisation must not disable them.

Decision gate: if pooled stock recovers most of the gains, prefer the smaller change or use it as the new baseline. If async still materially wins with parity, implement a native scheduler and repeat. If renderer/backend CPU dominates, isolate which repeated work can be eliminated before investing in driver language or VM changes. A useful proposed go/no-go is a reproducible ~1.5× improvement in verified completions/minute at matched correctness and resource limits (or a substantial reduction in peak memory at matched throughput), not a claimed benchmark result or rigid requirement.

## 5. Architecture hypotheses (not yet implemented)

- Thin embeddable native Rust core; direct browser-protocol transport with a compatible actionability, locator and waiter layer. Async bounded pipeline, weighted scheduling by measured resource cost, pools that confine failure blast radius, explicit attempt/lease state and fair work-stealing across CI boxes. Preserve fixture/test semantics independently of scheduling. Expose C ABI and bindings (PyO3, NAPI-RS, JNI, .NET P/Invoke); keep optional standalone daemon using same core. Prove against reference traces. Rust ecosystem maturity favours it for embeddability. Blood supports C-compatible staticlib/cdylib and FFI, but is pre-alpha; investigate targeted experimental modules only after ABI/thread/trap and compile support validation. No Rust/Blood performance win has been measured.
- Profile per-context renderer memory and CPU, independent waits and command transport. Batch read-only observations only when their semantics permit a stable snapshot; avoid removing waits/actionability checks. For larger suites, dynamic dispatch instead of fixed shards can reduce the straggler tail. Pool counts should be adaptive, not "as many as possible".
- Specialised CI runtime: start by benchmarking stock Linux + headless shell/browser pool and resource controls. Investigate warm snapshot or microVM/unikernel only as a separate experiment, with compatible browser sandboxing, networking, fonts, codecs, storage, tooling, app dependencies and clean per-job state. Kernel's Unikraft-backed Chromium images are relevant prior art, with vendor-reported sub-20ms restart; not a measured comparable suite gain. Standard GitHub-hosted runners run in fixed VMs; a true specialised runtime would need a suitable self-hosted or dedicated execution service. No KVM was exposed on Dot's box; no unikernel was tested.

## 6. Locator recovery and component testing

Locator strategy should model identity, not just a selector string. At test build time, optionally instrument source components with explicit stable test-only IDs and semantic instance keys (e.g. invoice record ID), using framework/compiler adapters; avoid raw line numbers or permanent source hashes as identity. Preserve accessible role/name, scope, nearby semantics and action/postcondition contract. On mismatch, distinguish transient not-ready state, a compatible same-identity replacement and no safe replacement. Require evidence for a repaired target, log the recovery and abstain if ambiguous. A tiny WASM scorer can rank candidates but cannot overrule the test's intent or conceal an actual regression.

Benchmark on held-out apps and independently adjudicated historical locator breaks (ReproBreak as a potential dataset; validate dataset/splits). Compare deterministic role/name/scope matcher, classical SIMILO and any tiny model under the same false-suggestion budget. Include deliberate controls for removed/disabled/permission-gated elements, slow loading, duplicate controls in different rows, renamed controls, and intentional accessibility-label regressions. Measure correct repair/review minutes saved, wrong suggestions, masked regressions, and overhead; shadow mode first. Distinguish correct node selection from behaviour equivalence. Returning no safe replacement is a successful resolver outcome. Do not change CI verdicts automatically on unsupported guesses.

Make component testing first-class: mount isolated real-browser component states (e.g. Storybook stories), with deterministic fixtures/data, scoped source identity, interaction and accessibility assertions. A property-testing adapter could hand locally mounted state URLs and declared invariants to Bombadil, a Rust browser property-testing tool with Chromium/TS properties and action generation, then collect its traces. Example: date picker invariant that end date never precedes start date. Keep normal scripted component tests and property exploration available through one mount harness; investigate existing Vitest/Storybook component testing before reinventing it. No Bombadil integration or source-linked resolver has been implemented in these pilots.

## 7. Existing artefacts and primary references

The five previously delivered ZIPs contain scripts, fixtures, raw data and notes. Retrieve them from the user's saved files / prior Dot chat by filename.
- playwright-concurrency-pilot.zip — baseline three-topology experiment.
- playwright-language-comparison.zip — Node/Python async versus stock.
- playwright-ci-optimisation-pilot.zip — two-core suite and stable snapshot observation batching.
- playwright-conformance-scout.zip — candidate spec, reference traces, checker and bounded model.
- playwright-session-density-pilot.zip — density harness and raw measurements.

Primary sources:
- Pinned Playwright source: https://github.com/microsoft/playwright/tree/26a9e470a7b3c7822084b09fb7f13902c5f37b51
- Parallelism: https://playwright.dev/docs/test-parallel ; context isolation: https://playwright.dev/docs/browser-contexts
- Shared server: https://playwright.dev/docs/api/class-browsertype#browser-type-launch-server ; https://playwright.dev/docs/api/class-testoptions#test-options-connect-options
- Pinned server launcher: https://github.com/microsoft/playwright/blob/v1.62.1/packages/playwright-core/src/browserServerImpl.ts#L54-L85 ; https://github.com/microsoft/playwright/blob/v1.62.1/packages/playwright-core/src/remote/playwrightServer.ts#L231-L246 ; https://github.com/microsoft/playwright/blob/v1.62.1/packages/playwright/src/index.ts#L224-L248
- Grafana workload candidates: https://github.com/grafana/grafana/blob/main/playwright.config.ts ; https://github.com/grafana/grafana/blob/main/contribute/style-guides/e2e-playwright.md (pin revision before testing).
- Compatibility sample: https://github.com/BNasraoui/playwright-skeleton
- GitHub runner specs: https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-private-repositories
- Whole-job memory accounting: https://docs.kernel.org/admin-guide/cgroup-v2.html
- Blood FFI: https://github.com/anomalyco/blood/blob/dev/docs/guide/ffi.md
- Runtime prior art: https://github.com/kernel/kernel-images

## 8. Outputs requested from the receiving agent

1. Reproduce the provided baseline and conformance tests before changing code. Inspect raw trial data, preserve raw traces and record environment/version.
2. Build the four-arm representative controlled benchmark; produce throughput/memory curves, parity/negative-control results, and an explanation of bottlenecks.
3. In parallel with experiments, use Provenance to mine and review the pinned living spec once authorised access is available; refine the trace contract and model. Do not publish, accept provisional rules, or change unrelated repos without Ben's direction.
4. Propose a minimal native-core design informed by measured evidence; build only the next tractable prototype and compare with the strongest stock baseline. Document unsupported behaviours, proof bounds, and uncertainty.
5. Keep locator recovery, component testing, runtime optimisation and distribution as independently evaluable workstreams with empirically grounded acceptance criteria. Do not claim parity, native speedup, or unikernel advantage until tested.

The important result so far: this is not simply a JavaScript performance problem. Existing measurements suggest substantial savings from reducing worker and browser overhead, but browser rendering and correctness constraints set the real density limit. The next milestone must show that the architecture provides more useful verified browser coverage on small boxes, not merely more open pages.
