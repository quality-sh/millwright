# Phase 3C Empirical Evaluation — Native Rust CDP Transport & Firecracker CoW Snapshots

**Date:** 2026-12-26  
**Harness:** [`bench/phase3c-cdp-profiler.mjs`](../../bench/phase3c-cdp-profiler.mjs)  
**Raw Profile Data:** [`bench/results/phase3c-cdp-profile.json`](../../bench/results/phase3c-cdp-profile.json)

## Executive Verdict

1. **Native Rust CDP transport (`PipeTransport` / JSON framing): DEFER (do not build).**
   - Follow-up: [Chromium's native CBOR pipe versus stock and single-write JSON](fresh-context-cpu.md#native-cbor-versus-json) tests a separate option without Rust or a browser fork.
   - Even under an extreme 128-worker CDP-chatter stress test (35+ Playwright commands/test, 0 ms API wait), raw CDP framing + JSON serialization (`PipeTransport.send`, `writeUtf8String`, `JSON.parse`/`stringify`) accounts for only **~3–5.2% of active Node CPU** (`~1.5–2.5%` of total 4-core CPU).
   - Moving CDP transport across a JS ↔ Rust FFI/N-API boundary would add substantial maintenance complexity for `< 2%` net wall-time gain.

2. **Firecracker microVM CoW snapshots: DEFER to fleet infrastructure (out of scope for the runner).**
   - Cold `chrome-headless-shell` launch + `newContext()` + `newPage()` measured **`57–73 ms`** across 3 cold runs (`< 0.5 ms` amortized per test across a 128-test suite on 1 pooled browser root).
   - Firecracker CoW snapshots solve CI runner VM cold boot (`npm ci`, container image pull, database seeding — `30–90 s`), not in-runner Playwright concurrency density, and require bare-metal `/dev/kvm` (unavailable on standard GitHub-hosted runners).

3. **Real Node Bottleneck Uncovered by V8 Profiling (High-ROI Alternative):**
   - Node's single thread **does** saturate at high concurrency (`82.6%` CPU on `spa-io-128w`, **`94.1%` CPU on `chatter-64w`**), causing `chatter` throughput to drop from `538.6/m` (64w) to `471.1/m` (128w).
   - **~35–40% of ALL active Node CPU** (plus `6–10%` V8 GC pressure) is NOT CDP transport — it is **Playwright eagerly capturing and source-map-wrapping full V8 stack traces on every single successful API call and CDP message**:
     - `captureLibraryStackTrace()` (`coreBundle.js:56882`) calls `captureRawStack()` (`Error.stackTraceLimit = 50; new Error().stack`) on every Playwright API call (`goto`, `fill`, `click`, `toHaveText`, `evaluate`), triggering `source-map-support`'s `prepareStackTrace` → `wrapCallSite` → `cloneCallSite` (`utilsBundle.js:24673-24739`), which allocates hundreds of JS closures per call.
     - `CRSession.send()` (`coreBundle.js:39812`) eagerly allocates `new ProtocolError("error", method)` (capturing a full stack trace) on every outbound CDP message even though 99.99% succeed.
     - `PipeTransport.send()` (`coreBundle.js:39169-39170`) performs two `write()` calls per CDP frame (`JSON.stringify(message)` + `"\0"`) instead of one.

---

## Gate 1 — Node.js V8 CPU Profile & Event-Loop Measurements

All four runs executed cleanly (`exit=0`, `0` failures) under `--worker-isolation=virtual --pack-renderers --pack-origin-mode=passthrough --pack-host-invariant-assets --asset-cache --lazy-paint`:

| Scenario | CPUs | Workers / Tests | Wall | Rate | Peak PSS | Procs | Node CPU Share (Tree) | Node Thread Util | Event Loop p50 / p95 / p99 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `spa-io-64w-2cpu` | 2 (`0,1`) | 64w / 128 | 13.14 s | **584.5/m** | 1,032 MiB | 10 | 33.5% | 82.3% | 11.6 / 42.4 / 74.4 ms |
| `spa-io-128w-4cpu` | 4 (`0-3`) | 128w / 256 | 17.04 s | **901.6/m** | 1,920 MiB | 14 | 26.6% | 82.6% | 11.9 / 38.7 / 66.4 ms |
| `chatter-64w-4cpu` | 4 (`0-3`) | 64w / 128 | 14.26 s | **538.6/m** | 1,185 MiB | 14 | 45.7% | **94.1%** | 11.3 / 18.9 / 31.6 ms |
| `chatter-128w-4cpu` | 4 (`0-3`) | 128w / 128 | 16.30 s | **471.1/m** | 1,382 MiB | 14 | 48.6% | **90.4%** | 12.2 / 19.5 / 29.7 ms |

### Where Node's Active CPU Actually Went (`chatter-128w-4cpu`, `14,606 ms` active)

| Hot Function / Subsystem | Share of Active Node CPU | Self Time |
| --- | --- | --- |
| `source-map-support` (`cloneCallSite`, `wrapCallSite`, `prepareStackTrace`, `utilsBundle.js:24673-24739`) | **26.3%** | 3,837 ms |
| `captureRawStack` (`coreBundle.js:9679`) + `ProtocolError` (`coreBundle.js:13036`) | **5.7%** | 838 ms |
| V8 Garbage Collector (`(garbage collector)`) — heavily driven by CallSite allocations | **6.1%** | 890 ms |
| Playwright `instrumentation` proxy (`coreBundle.js:12765`) | **3.6%** | 526 ms |
| `runMicrotasks` + `AsyncLocalStorage` `promiseInitHook` | **6.6%** | 952 ms |
| **CDP Pipe Transport (`PipeTransport.send` + `writeUtf8String` + JSON)** | **~5.2%** | ~760 ms |
| Millwright `LazyPaintDriver` (`lazyPaintDriver.js`) | **0.2%** | ~29 ms |
| Millwright HTTP Proxy & Router (`assetCache.js`, `syntheticOriginRouter.js`) | **0.3%** | ~44 ms |
| Millwright Virtual + Packed Pool (`packedRendererPool.js`, `asyncContext.js`) | **1.3%** | ~190 ms |

*(On `spa-io-128w-4cpu`, the pattern is identical: `source-map-support` + `captureRawStack` + `filteredStackTrace` consume **29.8%** of active Node CPU plus **9.3%** GC, while `PipeTransport.send` + `writeUtf8String` is **5.6%**, HTTP proxy is **1.4%**, and `LazyPaintDriver` is **0.1%**.)*

---

## Gate 2 — Firecracker MicroVM CoW Snapshot Feasibility

- **Host check:** `/dev/kvm` exists on bare-metal Linux hosts, while Firecracker/CRIU are not present by default and nested KVM is unavailable on standard hosted GitHub Actions runners (`ubuntu-latest`).
- **Measured browser cold-start cost:** Launching stock `chrome-headless-shell` + opening the first `BrowserContext` and `Page` took **`[73 ms, 57 ms, 59 ms]`** (median **59 ms**).
- **Amortization math:** With Millwright's pooled browser roots (`--browser-roots=1`), that 59 ms is paid once per runner across 100–500+ tests (`< 0.5 ms/test`, `< 0.4%` of wall time).
- **Conclusion:** Firecracker CoW snapshots belong in a bare-metal CI fleet orchestrator (to cut 30–90 s VM/app/DB startup), not inside the Millwright Playwright runner.

---

## Phase 3C Option B (`M × K` Hybrid Node Sharding) Empirical Results

Instead of building a Rust CDP FFI transport (deferred above for `< 2%` upside) or adding fragile Playwright-internal monkey-patches for V8 stack capture, Phase 3C Option B ships opt-in **`--node-hosts=M`** (`nodeHosts` in config, default `1`): one authoritative Playwright coordinator owns `globalSetup`/`globalTeardown`, `webServer`, reporters, retries, the Rust scheduler, and the shared loopback RFC-9111 asset proxy, while `M` lazily-forked Node worker hosts each run `K = ceil(W / M)` virtual workers via `AsyncLocalStorage` against a local pooled Chromium root (partitioning `--renderer-limit` across the `M` hosts).

**Harness:** [`bench/phase3c-sharding-bench.mjs`](../../bench/phase3c-sharding-bench.mjs)  
**Raw Benchmark Data:** [`bench/results/phase3c-sharding-bench.json`](../../bench/results/phase3c-sharding-bench.json)

### Methodology
- **Disjoint SUT CPU:** Mock HTTP SUT server runs as a separate helper process pinned via `taskset -c 7` on an 8-logical-CPU host (`i7-7700K`, 4 physical cores `0-3` + HT siblings `4-7`), while runner arms run pinned to `0-3` (4 vCPUs) or `0,1` (2 vCPUs). SUT CPU never competes with runner cores or contaminates runner process-tree accounting.
- **Strict Pass Validation:** Every trial requires `exitCode === 0`, `signal === null`, complete Playwright `--reporter=json` output, `errors.length === 0`, exact expected unique passed test count, `0` failures, `0` duplicate outcomes, and matching `stats`. **All 48/48 trials (`3` clean reps + `1` instrumented run × `12` cells) passed strict validation.**
- **Clean Timing vs. Instrumentation Separation:** `3` clean unprofiled repetitions per `(arm, M)` interleaved by round (`M = 1, 2, 4` × 3 rounds, no `--cpu-prof`, no event-loop probe) establish wall time, throughput, peak whole-tree PSS, and actual observed peak OS `type=renderer` & total process counts. `1` separate instrumented run per `(arm, M)` collects latched per-PID `/proc/<pid>/stat` CPU time (`unlatchedPids = 0` and `other = 0.00 s` across all 12 runs) and coordinator-only `monitorEventLoopDelay` (`pidMatchesRoot = true` across all 12 runs).
- **Fixed Flags (varying ONLY `--node-hosts=M`):** `--no-config --worker-isolation=virtual --node-hosts=<M> --pack-renderers --pack-origin-mode=passthrough --pack-host-invariant-assets --renderer-limit=<R> --asset-cache --lazy-paint`, guarded by a `5,500 MiB` PSS watchdog.

### Before/After Results (`M = 1` vs `M = 2` vs `M = 4`)

| Arm (Pinned CPUs, Workload, Workers, Tests, `rendererLimit`) | `M` (`--node-hosts`) | Median Wall (min–max) | Median Rate | Speedup vs `M=1` | Peak PSS Med (Max) | Obs. Peak Renderers / Procs | Coord EL p95 / Max | CPU: Coord / Worker-Hosts / Chromium (Eff. Cores) |
| --- | :---: | ---: | ---: | :---: | ---: | :---: | ---: | --- |
| **Arm 1:** `4 vCPUs (0-3)`, `chatter`, 128w, 256t, `rLimit=8` | `1` | 29.38 s (29.33–30.01) | 522.8/m | 1.000× | 1,803 MiB (1,924) | 8 / 14 | 20.32 / 463.99 ms | 31.06 s / 0.00 s / 39.14 s (`2.35/4`) |
| **Arm 1:** `4 vCPUs (0-3)`, `chatter`, 128w, 256t, `rLimit=8` | **`2`** | **20.48 s** (20.35–20.67) | **750.0/m** | **1.435×** | 1,920 MiB (2,008) | 8 / 21 | **12.17 / 126.88 ms** | 2.60 s / 32.25 s / 40.44 s (`3.61/4`) |
| **Arm 1:** `4 vCPUs (0-3)`, `chatter`, 128w, 256t, `rLimit=8` | `4` | 20.87 s (20.69–20.90) | 736.0/m | 1.408× | 2,412 MiB (2,528) | 8 / 33 | 13.11 / 215.88 ms | 2.62 s / 35.69 s / 43.76 s (`3.82/4`) |
| **Arm 2:** `4 vCPUs (0-3)`, `spa-io`, 128w, 256t, `rLimit=8` | `1` | 16.17 s (16.08–16.33) | 949.9/m | 1.000× | 1,744 MiB (1,777) | 8 / 14 | 38.37 / 333.19 ms | 15.13 s / 0.00 s / 28.86 s (`2.64/4`) |
| **Arm 2:** `4 vCPUs (0-3)`, `spa-io`, 128w, 256t, `rLimit=8` | **`2`** | **14.16 s** (13.78–14.33) | **1,084.7/m** | **1.142×** | 2,191 MiB (2,238) | 8 / 21 | **16.06 / 81.59 ms** | 2.32 s / 15.44 s / 31.13 s (`3.36/4`) |
| **Arm 2:** `4 vCPUs (0-3)`, `spa-io`, 128w, 256t, `rLimit=8` | `4` | 14.20 s (13.95–14.52) | 1,081.7/m | 1.139× | 2,629 MiB (2,704) | 8 / 33 | 19.79 / 110.23 ms | 2.32 s / 17.59 s / 32.52 s (`3.59/4`) |
| **Arm 3:** `2 vCPUs (0,1)`, `spa-io`, 64w, 192t, `rLimit=4` | **`1`** | **18.55 s** (18.49–18.91) | **621.0/m** | **1.000×** | **1,270 MiB** (1,284) | 4 / 10 | 34.34 / 221.38 ms | 10.33 s / 0.00 s / 20.45 s (`1.71/2`) |
| **Arm 3:** `2 vCPUs (0,1)`, `spa-io`, 64w, 192t, `rLimit=4` | `2` | 18.82 s (18.42–19.21) | 612.1/m | 0.986× | 1,675 MiB (1,680) | 4 / 17 | 16.10 / 131.66 ms | 1.69 s / 10.93 s / 21.95 s (`1.86/2`) |
| **Arm 3:** `2 vCPUs (0,1)`, `spa-io`, 64w, 192t, `rLimit=4` | `4` | 20.03 s (19.76–20.23) | 575.1/m | 0.926× | 1,997 MiB (2,038) | 4 / 29 | 16.11 / 163.32 ms | 1.68 s / 13.12 s / 23.00 s (`1.87/2`) |
| **Arm 4:** `2 vCPUs (0,1)`, `chatter`, 64w, 192t, `rLimit=4` | **`1`** | **26.09 s** (25.77–26.39) | **441.5/m** | **1.000×** | **1,113 MiB** (1,165) | 4 / 10 | 23.02 / 203.82 ms | 21.57 s / 0.00 s / 26.23 s (`1.81/2`) |
| **Arm 4:** `2 vCPUs (0,1)`, `chatter`, 64w, 192t, `rLimit=4` | `2` | 26.44 s (26.13–26.64) | 435.7/m | 0.987× | 1,332 MiB (1,449) | 4 / 17 | 12.96 / 67.90 ms | 2.10 s / 22.85 s / 28.96 s (`1.95/2`) |
| **Arm 4:** `2 vCPUs (0,1)`, `chatter`, 64w, 192t, `rLimit=4` | `4` | 28.42 s (28.42–28.49) | 405.3/m | 0.918× | 1,859 MiB (1,874) | 4 / 29 | 13.30 / 102.83 ms | 1.93 s / 24.97 s / 29.32 s (`1.96/2`) |

### Engineering Takeaways & Defaults Recommendation

1. **Keep `nodeHosts = 1` as the conservative default.**
   - On standard **2-vCPU CI runners** (Arms 3 & 4), `M = 1` already drives `1.71–1.81` of `2.00` cores (`85–90%` total CPU). Adding Node worker hosts cannot create more cores; it only adds fixed per-host overhead (`+6` OS processes per host: 1 Node worker host + 1 Chromium browser + 1 GPU + 3 utility/zygote, `+219` to `+405 MiB` PSS at `M = 2`, and `+3.8–6.1 s` extra CPU). Consequently, `M = 2` regresses throughput by **`-1.3%` to `-1.4%`** (`0.986×–0.987×`) and `M = 4` regresses by **`-7.4%` to `-8.2%`** (`0.918×–0.926×`) at `+57–67%` higher PSS.
2. **`M = 2` is the clear sweet spot on 4-vCPU runners once Node's single thread saturates.**
   - On **Arm 1 (`4 vCPUs, chatter, 128w`)**, `M = 1` hits a hard single-thread Node wall (`31.06 s` coordinator CPU in `29.85 s` wall), leaving `1.65` of `4` cores idle (`2.35/4` effective cores). Splitting into **`M = 2`** unlocks **`1.435×` speedup (`29.38 s → 20.48 s`, `522.8 → 750.0 tests/min`)**, lifts core utilization to `3.61/4`, and cuts coordinator event-loop delay from `20.32 / 463.99 ms` → **`12.17 / 126.88 ms`** for only **`+117 MiB` (`+6.5%`)** median PSS.
   - On **Arm 2 (`4 vCPUs, spa-io, 128w`)**, `M = 1` runs the coordinator at `~91%` of one core (`15.13 s / 16.64 s`, EL p95 `38.37 ms`). **`M = 2`** delivers **`1.142×` speedup (`16.17 s → 14.16 s`, breaking `1,084.7 tests/min`)** and cuts coordinator EL p95/max by `58%` / `76%` (`16.06 / 81.59 ms`) at `+447 MiB` (`+25.6%`) median PSS.
   - Observed renderer-process partitioning held exactly across all 48 runs (`8` observed `type=renderer` OS processes on `rLimit=8` and `4` on `rLimit=4`, regardless of `M`), confirming `--node-hosts` did not trigger renderer multiplication.
3. **`M = 4` loses to `M = 2` on 4 vCPUs — reserve `M >= 4` for `>= 8`-vCPU runners.**
   - Because `M = 2` already saturates `3.36–3.61` of `4` vCPUs (two Node worker hosts + Chromium renderers/browser processes + lightweight `~2.3–2.6 s` coordinator), `M = 4` on 4 vCPUs adds `+438` to `+492 MiB` PSS and `+12` OS processes over `M = 2` while delivering **slightly worse** throughput (`1.408×` vs `1.435×` on `chatter`, `1.139×` vs `1.142×` on `spa-io`) due to `+3.5–6.8 s` of duplicate isolate/browser-root CPU tax.
4. **How Phase 4 (`millwright profile`) should recommend `nodeHosts`:**
   - **Recommend `nodeHosts: 1`** whenever `vcpus <= 2`, OR total runner CPU utilization is already saturated (`totalCpuSec / (wallSec * vcpus) >= 0.85`), OR single-thread Node utilization is `< 0.75` cores (and coordinator EL p95 `< 25 ms`).
   - **Recommend `nodeHosts: 2`** on `>= 4` vCPU runners when `workers >= 64` AND the profile observes single-thread Node saturation (`nodeCpuSec / wallSec >= 0.80` or coordinator EL p95 `>= 25 ms`) with `>= 0.8` vCPUs of unused runner headroom and `>= 500 MiB` free RAM headroom.
   - **Recommend `nodeHosts: Math.min(4, Math.floor(vcpus / 2))`** only on `>= 8` vCPU runners where `M = 2` still shows per-host Node saturation and RAM headroom accommodates `~350–450 MiB` per additional host.

---

## Next Steps

Phase 3C is complete: Rust CDP transport and Firecracker CoW snapshots are empirically deferred, and Option B `--node-hosts=M` (`M × K` Hybrid Node Sharding) is shipped and validated. Remaining future work:
1. **Phase 4 (`--profile` & `millwright profile`):** Encode the empirical `nodeHosts` decision rule above (plus `--pack-renderers`, `--renderer-limit`, `--asset-cache`, `--lazy-paint`, and `--v8-code-cache` recommendations) directly into the workload profiler.
2. **Optional future micro-optimization:** Lazy `ProtocolError` stack capture and fast `captureRawStack` when `trace: 'off'` (the `~35%` Playwright active-Node CPU hotspot identified in Gate 1) if we ever want to reduce per-host Node CPU further without breaking Playwright upgradeability.
