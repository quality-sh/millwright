# Empirical Spike: Stock Chromium Tuning Levers for Bloodwright

**Date:** 2026-12-25  
**Target Binary:** `chrome-headless-shell` `156.0.8078.4` (`~/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell`)  
**Playwright Version:** `1.62.1` (`playwright-core`)  
**Host Environment:** Linux `6.8.0-163-generic`, Intel Core i7-7700K @ 4.20 GHz (4C/8T), 15 GiB RAM, Node.js `v22.22.0`  
**Constraint:** Zero Chromium recompile; all levers evaluated on stock cached `chrome-headless-shell`.

---

## Executive Summary

We empirically benchmarked two classes of zero-recompile Chromium tuning levers for Bloodwright's pooled-root architecture:

1. **CDP V8 Bytecode Compilation Caching (`Page.produceCompilationCache` + `Page.addCompilationCache`)** on a realistic **2.03 MiB (2,128,259 B)** executable JS SPA bundle across 24 fresh ephemeral `BrowserContext`s on 1 warm Chromium root (sequential and 8-way concurrent under `taskset -c 0,1`), verified with Chromium V8 trace events (`V8.CompileDeserialize`, `v8.parseOnBackground`, `v8.compile`, `v8.run`).
2. **Stock Chromium Launch Flags** across 16 concurrent ephemeral `BrowserContext`s on 1 warm Chromium root pinned to 2 vCPUs (`taskset -c 0,1`), measuring wall time, whole-tree PSS (`/proc/<pid>/smaps_rollup`), peak OS process count, and a full Playwright compatibility suite (`getBoundingClientRect()`, `isVisible()`, overlay hit-target occlusion, CSS flex/grid layout, `localStorage`/cookie isolation, cross-origin iframe, `page.screenshot()` pixel validation, CSS `@media (hover)/(pointer)`, Canvas 2D, and WebGL).

### Headline Findings

- **No tested launch flag or CDP cache lever qualifies as an unconditional safe default.** Playwright 1.62.1's stock `chrome-headless-shell` flags are already well-tuned; every lever that yields a real win carries an explicit semantic or isolation trade-off and belongs behind an opt-in flag (`--fast-headless`).
- **Biggest verified win (`--fast-headless` opt-in): merged `--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4,imagesEnabled=false`** cuts 16-context wall time by **-31.5%** (`5284 -> 3619 ms`), steady-state whole-tree PSS by **-35.3%** (`836.8 -> 541.5 MiB`, saving **295 MiB**), and peak PSS by **-33.6%** (`869.4 -> 577.5 MiB`).
  - **Critical pitfall caught:** Passing `--blink-settings=imagesEnabled=false` standalone **clobbers** Playwright's built-in `--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4` and breaks `@media (hover: hover)` / `@media (pointer: fine)` (`true -> false`). It **must** be merged into a single `--blink-settings=...` switch.
- **Secondary opt-in win (`--fast-headless`): `--in-process-gpu`** removes the separate `gpu-process` (`21 -> 20` OS procs) and reduces 16-context wall time by **-6.7%** (`4771 -> 4452 ms`) on 2 vCPUs, passing all compatibility checks (including screenshots and WebGL), at the cost of `+15.6 MiB` PSS (`+2.0%`) and losing GPU-process crash isolation. Combined with merged `imagesEnabled=false`, total 16-context wall time drops **-30.2%** (`4771 -> 3330 ms`) and steady PSS drops **-34.4%** (`785.7 -> 515.8 MiB`).
- **CDP V8 Bytecode Caching works *only* when two non-obvious Chromium traps are worked around, and its net gain is sharply bounded by CDP base64 IPC:**
  1. Calling `produceCompilationCache` / `addCompilationCache` on `about:blank` before `page.goto()` is a **100% silent no-op** (cross-process navigation discards renderer-side `InspectorPageAgent` state). Both must be issued after navigation commits and before script compilation (e.g., inside `context.route('**/*.js', ...)`).
  2. Under stock Chromium 156 flags, Blink's default **`ScriptStreaming` (`BackgroundJSStreamManager`) completely ignores `Page.addCompilationCache`** (`V8.CompileDeserialize = 0`), causing a **+14.4% to +21.7% regression** from wasted base64 IPC.
  3. With `--disable-features=<Playwright defaults>,ScriptStreaming` + route-hook injection + `eager: false`, V8 genuinely deserializes bytecode (`V8.CompileDeserialize = 2.38 ms` vs `36.0 ms` background parse = **15x faster compile**; JS boot drops **4.9x–7.4x**). However, sending the `1.34 MB` base64 payload over CDP pipe costs `22.5 ms` (uncontended) to `80.6 ms` (contended on 2 vCPUs), capping total wall-time savings to **-5.7% (seq) / -6.6% (2-vCPU concurrent)** (`goto` p50 **-11.8% / -6.5%**). With `eager: true`, the `3.59 MB` base64 payload costs `58–150 ms` IPC and produces a **net wash/regression (+0.1% to +1.7%)**.
- **Three widely recommended Chromium flags are verified NO-OPs on `chrome-headless-shell` 156 with isolated `BrowserContext`s:**
  - `--renderer-process-limit=2` / `4`: **100% no-op** across separate `BrowserContext`s (`16` renderers regardless; Chromium never shares `RenderProcessHost` across distinct `StoragePartition`s). Verified to work *only* for multiple tabs inside a *single* shared `BrowserContext`.
  - `--disable-site-isolation-trials`: **No-op** on `chrome-headless-shell` 156 (`21 -> 21` procs even with true cross-site `app.site-a.test -> embed.site-b.test` OOPIFs, because `chrome-headless-shell` does not enable desktop Chrome's strict `SitePerProcess` field trials).
  - `--disable-gpu --disable-software-rasterizer`: **No-op + breaks WebGL** (`gpu-process` still spawns at `115.2 MiB` vs `119.1 MiB` baseline; `-0.6%` peak PSS; WebGL context creation fails).

---

## Classification Summary

### 1. Verified Win (Safe Default)

| Lever | Verdict | Rationale |
|---|---|---|
| *(None of the tested flags/CDP levers)* | **Keep Playwright 1.62.1 stock defaults** | Every tested lever that delivers a reproducible win carries either a DOM/image semantic change (`imagesEnabled=false`), a crash-isolation/RAM trade-off (`--in-process-gpu`), or disables `ScriptStreaming` globally (`Page.addCompilationCache`). Playwright's default `chrome-headless-shell` flags already avoid hardware GPU/OOPIF bloat. |

### 2. Verified Win (Opt-In `--fast-headless` / `--trusted-ci`, With Exact Caveats)

| Lever | Measured Impact | Recommended Flag / Gate | Exact Caveats |
|---|---|---|---|
| **Merged `--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4,imagesEnabled=false`** | **-31.5% wall time**, **-35.3% steady PSS (-295 MiB)**, **-33.6% peak PSS (-292 MiB)** on 16 concurrent contexts with 6× 640×480 PNGs | `--fast-headless` | (1) **Must merge** Playwright's 4 hover/pointer settings or `@media (hover: hover)` and `@media (pointer: fine)` break. (2) Images do not fetch or decode (`img.naturalWidth === 0`, `img.complete === false`). (3) Explicitly-sized `<img>` preserves exact geometry, but **un-sized `<img>` collapses** from intrinsic size (`640×480`) to alt-text box (`47×60`). Unsuitable for visual regression tests or image-load assertions. |
| **`--in-process-gpu`** | **-6.7% wall time** (`4771 -> 4452 ms`) on 2 vCPUs, **-1 OS process** (`21 -> 20`), passes all compat including screenshots & WebGL | `--fast-headless` (optional pairing) | Adds `+15.6 MiB` steady PSS (`+2.0%`) by folding Viz into the browser process (`61.5 -> 143.2 MiB`), and **removes GPU-process crash isolation** (a Viz/SwiftShader crash terminates the entire Chromium root and all co-hosted virtual workers). |
| **CDP V8 Bytecode Caching** (`--disable-features=<Playwright defaults>,ScriptStreaming` + route-hook `produceCompilationCache`/`addCompilationCache`, `eager: false`) | **-5.7% (seq) to -6.6% (2-vCPU c=8) wall time**, **-6.5% to -11.8% `goto` p50**, **4.9x–7.4x faster JS mount**, **12x–15x faster V8 compile** (`2.38 ms` deserialize vs `32–36 ms` parse) on a 2.03 MiB JS bundle | Narrow opt-in (`--v8-code-cache` for large ≥1.5 MiB SPA bundles only) | (1) **Must merge** `ScriptStreaming` into Playwright's full `--disable-features=...` list (passing a second `--disable-features` flag overwrites Playwright's defaults). (2) Disabling `ScriptStreaming` slightly hurts uncached scripts (`+4.6%` seq wall time in Arm A2 control). (3) Must be injected via route hook after navigation commits (not on `about:blank`). (4) Gains are capped by CDP base64 IPC (`~22.5 ms/MB` uncontended, `~60–80 ms` contended on 2 vCPUs). (5) **Never use `eager: true`** (3.59 MB base64 IPC wipes out the win). |
| **`--renderer-process-limit=4` + `--disable-site-isolation-trials`** | **-11.0% PSS** (`733.5 -> 652.5 MiB`, `16 -> 4` renderers) or **-26.7% PSS** with limit `2` (`538.0 MiB`, `16 -> 2` renderers) **only within 1 shared `BrowserContext`** | `--trusted-ci` *only* for single-context multi-tab workloads (or if using full `chrome` instead of `chrome-headless-shell`) | **Zero effect** on Bloodwright's standard model (ephemeral `BrowserContext` per test) on `chrome-headless-shell`. Weakens cross-site process isolation if used with untrusted third-party frames in a shared context. |

### 3. No-Op or Broken (Do Not Use)

| Lever | Classification | Observed Failure / Why Not to Use |
|---|---|---|
| **Naive `--blink-settings=imagesEnabled=false` (unmerged)** | **Broken** | Overwrites Playwright's default `--blink-settings`, flipping `@media (hover: hover)` and `@media (pointer: fine)` from `true` to `false` (breaks Tailwind v4 hover states, Radix/shadcn hover menus, desktop pointer media queries). |
| **Naive `Page.produceCompilationCache` / `Page.addCompilationCache` before `goto`** | **Broken / No-op** | `Page.compilationCacheProduced` never fires (`0 bytes`); `V8.CompileDeserialize = 0`. Cross-process navigation from `about:blank` discards renderer-side `InspectorPageAgent` state. |
| **Route-injected `Page.addCompilationCache` on default flags (`ScriptStreaming` ON)** | **Broken / Regression** | Blink's `BackgroundJSStreamManager` silently ignores `addCompilationCache` (`V8.CompileDeserialize = 0`), causing **+14.4% to +21.7% slower** wall time from wasted base64 IPC. |
| **Working `Page.addCompilationCache` with `eager: true`** | **No-op / Regression** | Bytecode cache swells to `2.69 MiB` (`3.59 MB` base64 — 1.7× source size). CDP IPC takes `58.3 ms` (seq) / `149.7 ms` (2-vCPU c=8), yielding **+0.1% to +1.7% slower** total wall time despite 6.6× faster deferred execution. |
| **`--disable-gpu --disable-software-rasterizer` (and `--disable-gpu` alone)** | **No-op + Breaks WebGL** | On `chrome-headless-shell` 156, `gpu-process` still spawns (`21 -> 21` procs, `115.2` vs `119.1 MiB` PSS), saving `-0.6%` peak PSS and `-1.2%` wall time (noise) while breaking `canvas.getContext('webgl')` (`true -> false`). |
| **`--renderer-process-limit=2` / `4` across isolated `BrowserContext`s** | **No-op** | Chromium's `RenderProcessHost` never shares renderer processes across distinct `BrowserContext`s (`StoragePartition`s). 16 contexts still spawn 16 renderers (`21` procs, `840–856 MiB` PSS vs `837 MiB` baseline). |
| **`--disable-site-isolation-trials` on `chrome-headless-shell`** | **No-op** | `chrome-headless-shell` 156 already runs without desktop Chrome's strict `SitePerProcess` OOPIFs (`21` procs on baseline even with cross-site `site-a.test -> site-b.test` iframes). |
| **`--js-flags=--optimize-for-size`** | **No-op** | Controlled 2-rep 16-context run shows `+6.3 MiB` steady PSS (`792.0` vs `785.7 MiB`), `-0.5 MiB` peak PSS, `+1.7%` wall time (`4850.5` vs `4771.1 ms`). |
| **`--js-flags=--lite-mode`** | **Broken / Regression** | Saves only `-1.8%` steady PSS (`-14.3 MiB`) while causing a **5.2× slowdown** (`14.3–18.0 ms -> 79.1–93.2 ms`) on hot JS loops by disabling V8 Maglev/TurboFan JIT compilers. |

---

## Experiment 1: CDP V8 Bytecode Compilation Caching

### Methodology

- **Workload:** A deterministic, zero-comment **2.03 MiB (2,128,259 B)** executable JS SPA bundle served from `127.0.0.1` with `Cache-Control: public, max-age=31536000, immutable`:
  - **320 active component classes (~30% of bundle):** instantiated and executed on initial mount (`mountApp()`), hashing/reducing state and rendering 60 `.card` DOM nodes + verifying a deterministic `window.__mountChecksum` across every context (`23/23` verified in all arms).
  - **740 deferred route/controller classes (~70% of bundle):** parsed/compiled lazily unless `eager: true`; a post-mount interaction (`window.__runInteraction(250)`) executes 250 deferred controllers to measure lazy-parse vs eager-cache behavior.
- **Protocol:** 1 warm `chrome-headless-shell` root running **24 fresh ephemeral `BrowserContext`s** (Context 0 warms/produces the bytecode cache; Contexts 1–23 are measured).
- **Load Modes:**
  1. **Sequential (`c=1`, unpinned):** isolates pure per-context parse/compile/IPC latency.
  2. **2-vCPU Concurrent (`c=8`, `taskset -c 0,1`):** models Bloodwright's dense 2-vCPU GitHub Actions runner where V8 background parse threads contend directly for CPU cores.
- **Ground-Truth Verification:** Before measuring contexts 1–23, a dedicated browser-level CDP `Tracing.start` capture (`v8,v8.compile,disabled-by-default-v8.compile,devtools.timeline,blink`) records exact `v8.parseOnBackground`, `v8.compile`, `V8.CompileDeserialize`, `EvaluateScript`, and `v8.run` durations.
- **Flag Merging Note:** Playwright 1.62.1 passes a 16-item `--disable-features=...` default switch. Because Chromium's `base::CommandLine` overwrites earlier values for duplicate switches, `ScriptStreaming` was appended to Playwright's full default list (`--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,...,ScriptStreaming`).

### Results — Mode 1: Sequential (`c=1`, 23 Measured Fresh Contexts, 2.03 MiB JS Bundle)

| Arm | Cache Payload (Binary / Base64) | Total Wall (23 ctx) | vs Arm A | `goto` p50 | `scriptExec` p50 | `addCache` IPC p50 | `interact` p50 | Trace: `parseBg` / `v8.compile` / `Deserialize` | Trace: `v8.run` |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|
| **Arm A:** Stock Baseline (`ScriptStreaming` ON, no cache) | 0 B | **3050.1 ms** | — | 63.05 ms | 20.6 ms | 0 ms | 37.8 ms | `36.00 / 0.39 / 0.00 ms` (`streamed=true`) | 31.57 ms |
| **Arm B0:** Naive CDP (`produce`/`add` before `goto`, stock flags) | **0 B** *(never fired)* | **2995.9 ms** | -1.8% *(noise)* | 62.76 ms | 20.3 ms | 0 ms | 37.8 ms | `35.80 / 0.27 / 0.00 ms` (`streamed=true`) | 30.86 ms |
| **Arm B1:** Route CDP on Stock Flags (`ScriptStreaming` ON, `eager: false`) | 1.00 MB / 1.34 MB | **3711.9 ms** | **+21.7% slower** | 88.58 ms | 20.9 ms | 22.55 ms | 38.2 ms | `37.23 / 0.30 / 0.00 ms` (`streamed=true`) | 31.83 ms |
| **Arm A2:** Control (`ScriptStreaming` OFF, no cache) | 0 B | **3191.4 ms** | +4.6% slower | 69.47 ms | 20.2 ms | 0 ms | 38.0 ms | `0.00 / 32.03 / 0.00 ms` (`streamed=false`) | 31.28 ms |
| **Arm B2:** Working CDP Cache (`ScriptStreaming` OFF, route inject, `eager: false`) | 1.00 MB / 1.34 MB | **2877.1 ms** | **-5.7% faster** | **55.63 ms** (-11.8%) | **4.2 ms** (**4.9×**) | 22.47 ms | 37.9 ms | `0.00 / 2.65 / 2.38 ms` (**HIT**) | **4.48 ms** (**7.0×**) |
| **Arm B3:** Working CDP Cache (`ScriptStreaming` OFF, route inject, `eager: true`) | 2.69 MB / 3.59 MB | **3053.4 ms** | +0.1% *(wash)* | 95.79 ms (+51.9%) | **4.5 ms** (**4.6×**) | **58.34 ms** | **5.7 ms** (**6.6×**) | `0.00 / 6.02 / 5.74 ms` (**HIT**) | **4.75 ms** (**6.6×**) |
| **Arm A3:** Control `route.fulfill` (`ScriptStreaming` ON, no cache) | 0 B | **3681.4 ms** | +20.7% *(fulfill IPC)* | 92.00 ms | 20.4 ms | 0 ms | 37.9 ms | `36.22 / 0.28 / 0.00 ms` (`streamed=true`) | 31.54 ms |
| **Arm B4:** Working CDP Cache + `route.fulfill` (`ScriptStreaming` OFF, `eager: false`) | 1.00 MB / 1.34 MB | **3622.8 ms** | -1.6% vs A3 | **83.60 ms** (-9.1% vs A3) | **4.1 ms** | 22.59 ms | 37.8 ms | `0.00 / 2.65 / 2.37 ms` (**HIT**) | **4.40 ms** |

### Results — Mode 2: 2-vCPU Concurrent (`taskset -c 0,1`, `c=8`, 23 Measured Fresh Contexts)

| Arm | Total Wall (23 ctx) | vs Arm A | `ctxWall` p50 | `goto` p50 | `scriptExec` p50 | `addCache` IPC p50 | `interact` p50 | Trace `V8.CompileDeserialize` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Arm A:** Stock Baseline (`ScriptStreaming` ON, no cache) | **2276.7 ms** | — | 751.6 ms | 362.4 ms | 104.2 ms | 0 ms | 194.1 ms | 0.00 ms (miss) |
| **Arm B0:** Naive CDP (`produce`/`add` before `goto`, stock flags) | **2276.5 ms** | 0.0% | 774.9 ms | 378.9 ms | 99.5 ms | 0 ms | 211.6 ms | 0.00 ms (miss) |
| **Arm B1:** Route CDP on Stock Flags (`ScriptStreaming` ON, `eager: false`) | **2605.7 ms** | **+14.4% slower** | 902.3 ms | 497.8 ms | 74.7 ms | 74.7 ms | 145.3 ms | 0.00 ms (miss) |
| **Arm A2:** Control (`ScriptStreaming` OFF, no cache) | **2260.6 ms** | -0.7% | 742.5 ms | 393.1 ms | 108.8 ms | 0 ms | 172.3 ms | 0.00 ms (miss) |
| **Arm B2:** Working CDP Cache (`ScriptStreaming` OFF, route inject, `eager: false`) | **2125.5 ms** | **-6.6% faster** | **705.8 ms** | **338.8 ms** (-6.5%) | **14.0 ms** (**7.4×**) | 80.6 ms | 161.2 ms | **2.37 ms (HIT)** |
| **Arm B3:** Working CDP Cache (`ScriptStreaming` OFF, route inject, `eager: true`) | **2316.5 ms** | **+1.7% slower** | 729.0 ms | 408.8 ms | **9.8 ms** (**10.6×**) | **149.7 ms** | **25.1 ms** (**7.7×**) | **5.83 ms (HIT)** |
| **Arm A3:** Control `route.fulfill` (`ScriptStreaming` ON, no cache) | **2605.4 ms** | +14.4% | 845.4 ms | 365.6 ms | 85.5 ms | 0 ms | 162.9 ms | 0.00 ms (miss) |
| **Arm B4:** Working CDP Cache + `route.fulfill` (`ScriptStreaming` OFF, `eager: false`) | **2456.1 ms** | **-5.7% vs A3** | 820.2 ms | **323.9 ms** (-11.4% vs A3) | **6.7 ms** | 79.7 ms | 106.2 ms | **2.35 ms (HIT)** |

### Key Mechanism Findings (Experiment 1)

1. **`Page.produceCompilationCache` DOES fire on `chrome-headless-shell` 156, but ONLY in the committed renderer:** Context 0 produces `1,003,360 B` (`eager: false`) or `2,688,832 B` (`eager: true`) asynchronously after script execution when requested after navigation commits (e.g., inside `context.route('**/app.js', ...)`). Calling it on `about:blank` before `page.goto()` produces zero events (`prodMs = 1602 ms`, hitting the 1500 ms wait timeout).
2. **`ScriptStreaming` (`BackgroundJSStreamManager`) silently bypasses `Page.addCompilationCache`:** On default Chromium 156 flags, even a 10 KB script triggers `BackgroundProcessor::MaybeStartProcessingResponse -> BackgroundJSStreamManager::RunScriptStreamingTask -> v8.parseOnBackground`, setting `streamed: true` and skipping `InspectorPageAgent`'s injected cache entirely.
3. **Why the real V8 speedup (12×–15× compile, 7× mount) only yields ~6% end-to-end wall-time gain:** CDP transfers `Page.addCompilationCache` as a JSON-encoded **base64 string** over `--remote-debugging-pipe` at ~59 MB/s effective throughput (`22.5 ms` for `1.34 MB`, `58.3 ms` for `3.59 MB`, rising to `80.6 ms` / `149.7 ms` under 8-way 2-vCPU contention). Until Chromium supports shared-memory / browser-process-wide V8 code cache reuse across ephemeral `BrowserContext`s, per-context CDP base64 injection hits an IPC wall that eats ~75% of the V8 CPU savings for `eager: false` and >100% for `eager: true`.

---

## Experiment 2: Chromium Launch Flags for Density & Safety

### Methodology

- **CPU Pinning:** `taskset -c 0,1` (confirmed `Cpus_allowed_list: 0-1` via `/proc/self/status`).
- **Concurrency:** **16 concurrent ephemeral `BrowserContext`s** launched via `Promise.all` on **1 warm `chrome-headless-shell` root** (`launchServer` + `connect` so the exact root PID is tracked).
- **Workload per Context:** Realistic SPA page with CSS Grid (`120px 1fr 120px`, `12px` gap) + Flexbox, 24 JS-rendered cards (~200 KB workload JS), **6 real 640×480 RGB PNG images** (allocating real decoded RGBA bitmaps in Blink/Skia), an un-sized `<img id="auto-img">` to expose intrinsic-size collapse, a `position: fixed; z-index: 100` overlay blocking `#action-btn`, and a cross-origin `<iframe src="http://localhost:<port2>/embed">` embedded inside `http://127.0.0.1:<port1>/app`.
- **Memory & Process Accounting:** Recursive process-tree walk of `/proc/*/stat` rooted at `server.process().pid`, summing `/proc/<pid>/smaps_rollup` (`Pss:`, `Rss:`) every `40 ms` plus an exact simultaneous-16-context barrier snapshot (`steady16PssMb`, `steady16Procs`, and per-process-type breakdown: `browser`, `renderer`, `gpu`, `utility`, `zygote`). Two full repetitions per flag set.
- **Playwright Compatibility Suite (verified across all 16 contexts per run):**
  1. `getBoundingClientRect()` exact box coordinates/sizes (`120px` sidebars, `12px` gaps).
  2. CSS Grid + Flexbox alignment.
  3. `locator.isVisible()` on visible, `visibility: hidden`, and `display: none` nodes.
  4. Overlay hit-target blocking (`click({ timeout: 350 })` must fail with `"intercepts pointer events"`, then succeed after dismissing overlay).
  5. Simultaneous `localStorage` and `document.cookie` / `context.cookies()` isolation across all 16 live contexts at a barrier.
  6. Cross-origin `frameLocator` content read.
  7. `page.screenshot({ type: 'png' })` verified via PNG magic bytes + full zlib scanline decode asserting non-blank RGB pixels (`sawRed=true, sawGreen=true`).
  8. `@media (hover: hover)` and `@media (pointer: fine)` media-query fidelity.
  9. Separate Canvas 2D + WebGL probe (`canvas.getContext('2d')` pixel readback and `canvas.getContext('webgl')`).

### Results — Core Flag Matrix (`taskset -c 0,1`, 16 Concurrent Contexts, Mean of 2 Reps)

| # | Flag Set | Wall Time (ms) | vs Base | Steady-16 PSS (MiB) | Peak PSS (MiB) | vs Base Peak | Peak Procs (`R` = renderers) | Compat Suite | Notable Caveat / Failure |
|---|---|---:|---:|---:|---:|---:|---:|:---:|---|
| 1 | **Baseline** (Playwright 1.62.1 defaults) | **5284.2** *(5251 / 5318)* | — | **836.8** | **869.4** | — | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | Reference (`hover=true, ptr=true, webgl=true`) |
| 2 | `--disable-gpu --disable-software-rasterizer` | **5218.4** *(5388 / 5048)* | -1.2% | **830.8** | **863.9** | -0.6% | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS*** | **`gpu` proc still 115.2 MiB; breaks WebGL** (`webgl=false`) |
| 3 | `--disable-gpu` *(only)* | **5162.9** *(5195 / 5131)* | -2.3% | **841.1** | **869.0** | -0.0% | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | No-op (`gpu` proc still 117.4 MiB) |
| 4 | `--blink-settings=imagesEnabled=false` *(naive)* | **3505.9** *(3492 / 3520)* | **-33.7%** | **540.5** | **576.7** | **-33.7%** | **21** (`16R, 1G, 1U, 2Z, 1B`) | **FAIL (MQ)** | **BREAKS `@media (hover: hover)` & `(pointer: fine)` (`false`)**; `autoImg` collapses `640×480 -> 47×60` |
| 5 | `--blink-settings=<Playwright 4 defaults>,imagesEnabled=false` *(merged)* | **3619.4** *(3586 / 3653)* | **-31.5%** | **541.5** | **577.5** | **-33.6%** | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | Preserves hover/pointer MQ; `img.naturalWidth=0`, un-sized `<img>` collapses `640×480 -> 47×60` |
| 6 | `--disable-site-isolation-trials` | **5149.0** *(5128 / 5170)* | -2.6% | **829.9** | **861.2** | -0.9% | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | No-op on `chrome-headless-shell` |
| 7 | `--renderer-process-limit=2` | **5229.2** *(5123 / 5336)* | -1.0% | **840.4** | **871.2** | +0.2% | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | **100% no-op across separate `BrowserContext`s** |
| 8 | `--renderer-process-limit=4` | **5368.3** *(5312 / 5425)* | +1.6% | **856.3** | **887.9** | +2.1% | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | **100% no-op across separate `BrowserContext`s** |
| 9 | `--disable-site-isolation-trials --renderer-process-limit=4` | **5116.6** *(4964 / 5269)* | -3.2% | **840.7** | **874.2** | +0.6% | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | No-op across separate `BrowserContext`s |
| 10 | `--disable-site-isolation-trials --renderer-process-limit=2` | **5111.4** *(5073 / 5150)* | -3.3% | **829.6** | **864.1** | -0.6% | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | No-op across separate `BrowserContext`s |
| 11 | Combined `--fast-headless` (`--disable-gpu` + merged `imagesEnabled=false`) | **3721.8** *(3721 / 3723)* | **-29.6%** | **535.8** | **565.4** | **-35.0%** | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | Gains come entirely from merged `imagesEnabled=false` |
| 12 | Combined (`--disable-gpu` + merged `imagesEnabled=false` + `--disable-site-isolation-trials` + `--renderer-process-limit=4`) | **3589.6** *(3613 / 3566)* | **-32.1%** | **538.7** | **574.6** | **-33.9%** | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS** | Same as #5; site-iso/rlimit contribute nothing |
| 13 | Combined aggressive (`--disable-gpu --disable-software-rasterizer` + merged `imagesEnabled=false` + no-site-iso + `rlimit=2`) | **3540.6** *(3545 / 3537)* | **-33.0%** | **538.4** | **575.3** | **-33.8%** | **21** (`16R, 1G, 1U, 2Z, 1B`) | **PASS*** | Breaks WebGL via `--disable-software-rasterizer` |

> **Process-type PSS breakdown (Baseline vs Merged `imagesEnabled=false`):**
> - **Baseline (`824.3 MiB` rep 1):** `browser=61.5`, `renderer(×16)=552.4`, `gpu=119.1`, `utility(network)=75.0`, `zygote(×2)=16.4 MiB`.
> - **Merged `imagesEnabled=false` (`544.0 MiB` rep 1):** `browser=59.8`, `renderer(×16)=321.8` (**-230.6 MiB / -41.7%**), `gpu=108.2` (**-10.9 MiB**), `utility(network)=37.9` (**-37.1 MiB / -49.5%**), `zygote(×2)=16.3 MiB`. Blink avoids fetching, decoding, and uploading all 6×16 = 96 PNG bitmaps.

### Results — Follow-Up Verification Probes (`taskset -c 0,1`)

#### Probe A: True Cross-Site OOPIF Test (`app.site-a.test` embedding `<iframe src="http://embed.site-b.test/embed">`, 16 contexts)

| Flag Set | Wall (ms) | Steady-16 PSS (MiB) | Total Procs (`byType`) |
|---|---:|---:|---|
| Baseline (`--host-resolver-rules` only) | 1551.8 | 802.5 | **21** (`16R, 1G, 1U, 2Z, 1B`) |
| `+ --disable-site-isolation-trials` | 1495.9 | 780.5 | **21** (`16R, 1G, 1U, 2Z, 1B`) |
| `+ --disable-site-isolation-trials --disable-features=SitePerProcess` | 1470.5 | 798.0 | **21** (`16R, 1G, 1U, 2Z, 1B`) |

*Finding:* `chrome-headless-shell` 156 does **not** spawn extra cross-site OOPIF renderers by default (`16` renderers, not `32`), so `--disable-site-isolation-trials` yields no process reduction.

#### Probe B: Why `--renderer-process-limit` Failed — 16 Separate Contexts vs 16 Pages in 1 Shared Context

| Configuration | Steady-16 PSS (MiB) | Total Procs | Renderer Procs |
|---|---:|---:|---:|
| 16 pages in **1 shared `BrowserContext`** (16 distinct `site0..15.test` origins), default | 733.5 | 21 | **16** |
| 16 pages in **1 shared `BrowserContext`** (16 distinct sites), `--disable-site-isolation-trials --renderer-process-limit=4` | **652.5** (-11.0%) | **9** | **4** |
| 16 pages in **1 shared `BrowserContext`** (16 distinct sites), `--disable-site-isolation-trials --renderer-process-limit=2` | **538.0** (-26.7%) | **7** | **2** |
| 16 **separate `BrowserContext`s** (Playwright/Bloodwright isolation), `--renderer-process-limit=2` | 840.4 (+0.4%) | **21** | **16** *(ignored)* |

*Finding:* Chromium's `RenderProcessHostImpl` enforces strict `BrowserContext` / `StoragePartition` boundaries and refuses to reuse renderer processes across separate `BrowserContext`s. `--renderer-process-limit` therefore has **zero effect** on Bloodwright's per-test isolated context model.

#### Probe C: Controlled 2-Rep Verification of Bonus V8 & GPU Levers (16 Concurrent Contexts, `taskset -c 0,1`, With Hot-JS Loop Check)

| Flag Set | Wall Time (ms) | vs Base | Hot-JS p50 (ms) | Steady-16 PSS (MiB) | Peak PSS (MiB) | Peak Procs | Compat Suite |
|---|---:|---:|---:|---:|---:|---:|:---:|
| **Baseline** (Playwright defaults) | **4771.1** *(4797 / 4745)* | — | 14.3 / 18.0 | **785.7** | **820.8** | 21 (`1G`) | **PASS** |
| `--js-flags=--optimize-for-size` | **4850.5** *(4846 / 4855)* | +1.7% | 22.6 / 17.5 | **792.0** | **820.3** | 21 (`1G`) | **PASS** |
| `--js-flags=--lite-mode` | **4739.4** *(4754 / 4725)* | -0.7% | **79.1 / 93.2 (5.2× slower)** | **771.4** (-1.8%) | **796.8** (-2.9%) | 21 (`1G`) | **PASS** *(severe JIT regression)* |
| `--in-process-gpu` | **4451.6** *(4538 / 4366)* | **-6.7%** | 15.4 / 22.6 | **801.3** (+2.0%) | **839.5** (+2.3%) | **20 (`0G`)** | **PASS** *(incl. screenshots & WebGL)* |
| `--js-flags=--optimize-for-size` + `--in-process-gpu` | **4434.8** *(4457 / 4413)* | **-7.0%** | 37.1 / 21.8 | **793.3** (+1.0%) | **823.3** (+0.3%) | **20 (`0G`)** | **PASS** |
| **Combined `--fast-headless`:** merged `imagesEnabled=false` + `--js-flags=--optimize-for-size` + `--in-process-gpu` | **3330.4** *(3370 / 3290)* | **-30.2%** | 26.9 / 24.4 | **515.8** (**-34.4%**) | **547.4** (**-33.3%**) | **20 (`0G`)** | **PASS** |

#### Canvas 2D & WebGL Sanity Check (`chrome-headless-shell` 156)

| Flag Set | Canvas 2D Pixel Readback | `getContext('webgl')` | `getContext('webgl2')` |
|---|:---:|:---:|:---:|
| Baseline (Playwright defaults) | `true` | `true` (`WebKit WebGL`) | `false` |
| `--disable-gpu` | `true` | `true` (`WebKit WebGL`) | `false` |
| `--disable-gpu --disable-software-rasterizer` | `true` | **`false` (BROKEN)** | `false` |
| `--in-process-gpu` | `true` | `true` (`WebKit WebGL`) | `false` |

---

## Actionable Recommendations for Bloodwright

1. **Default launch flags:** Keep Playwright 1.62.1's stock `chrome-headless-shell` flags untouched. Do **not** add `--disable-gpu`, `--disable-software-rasterizer`, `--disable-site-isolation-trials`, `--renderer-process-limit`, or `--js-flags=--optimize-for-size`/`--lite-mode` to defaults—none provide a reliable safe win on `chrome-headless-shell` 156.
2. **Ship `--fast-headless` opt-in preset** containing:
   ```text
   --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4,imagesEnabled=false
   --in-process-gpu   (optional; omit if strict GPU crash isolation is required)
   ```
   - Delivers **~30–34% lower wall time and ~34–35% lower whole-tree PSS** on image-bearing SPAs while keeping Playwright's hover/pointer media queries, CSS flex/grid layout, hit-target occlusion, `localStorage`/cookie isolation, and `page.screenshot()` intact.
   - Document clearly that `--fast-headless` disables image fetching/decoding (incompatible with visual-diff tests of image assets, `img.naturalWidth > 0` assertions, and layouts depending on intrinsic un-sized `<img>` dimensions).
3. **De-prioritize CDP `Page.addCompilationCache` unless targeting multi-megabyte cold JS bundles:**
   - Although real V8 deserialization works when `ScriptStreaming` is disabled (properly merged into Playwright's `--disable-features` switch) and injected inside a `context.route()` handler with `eager: false`, CDP base64 IPC caps end-to-end speedup to **~6%** on a 2.03 MiB executable bundle.
   - If ever added as an opt-in (`--v8-code-cache`), gate it to bundles `>= 1 MiB`, enforce `eager: false`, merge `ScriptStreaming` cleanly into `--disable-features`, and piggyback on `SharedAssetCache`'s existing `context.route()` hook rather than adding a second interception layer.
4. **Architectural takeaway on renderer memory:** Because Chromium refuses to share renderer processes across `BrowserContext`s, **stock flags cannot compress the 16-renderer baseline (`~34 MiB/renderer` without images, `~55 MiB/renderer` with images)** beyond skipping image decoding (`imagesEnabled=false`). Further order-of-magnitude per-context RAM reduction requires either same-context page reuse (trading off full `BrowserContext` isolation) or a custom Chromium/V8 snapshot/zygote architecture.
