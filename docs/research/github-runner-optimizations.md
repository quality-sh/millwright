# GitHub Actions Runner Optimizations & 4-Arm Benchmark Architecture for Bloodwright

**Provenance Question:** `question_github_runner_optimizations`  
**Target Reference:** Pinned Playwright `v1.62.1` (commit `26a9e470a7b3c7822084b09fb7f13902c5f37b51`)  
**Target Environments:** GitHub Actions Linux runners — **2 vCPU / 8 GiB** (standard private-repo / small runner, primary target) and **4 vCPU / 16 GiB** (standard public-repo `ubuntu-latest` runner, secondary target). These two runner classes are never conflated.  
**Epistemic Boundary (per `PLAYWRIGHT_AGENT_BRIEF.md` Section 8):** Every claim below explicitly distinguishes **(A) Directly Verified Source/Pilot Facts** (from pinned Playwright `v1.62.1` code and Dot's local Linux `taskset` pilots) from **(B) Engineering Hypotheses** that have not yet been measured on real GitHub-hosted runners or against a real production application.

---

## 1. How Stock Playwright v1.62.1 Sizes Workers & Launches Chromium on CI

### 1.1 Default Worker Sizing Heuristic (`config.ts` & CI docs)

**Directly Verified in Source:**
- In `packages/playwright/src/common/config.ts:110`, `FullConfigInternal` resolves `workers` with a default fallback of `'50%'`:
  ```ts
  workers: resolveWorkers(takeFirst(
    (configCLIOverrides.debug || configCLIOverrides.pause) ? 1 : undefined,
    configCLIOverrides.workers,
    userConfig.workers,
    '50%'
  ))
  ```
- `resolveWorkers()` (`packages/playwright/src/common/config.ts:221-242`) computes percentage workers from `os.cpus().length` (lines `229-230`):
  ```ts
  const cpus = os.cpus().length;
  return Math.max(1, Math.floor(cpus * (percent / 100)));
  ```
- **Crucial detail:** `config.ts` does **not** inspect `process.env.CI` when sizing `workers`. (`process.env.CI` is only used for `defaultReporter = process.env.CI ? 'dot' : 'list'` at `packages/playwright/src/common/config.ts:301`.) However, Playwright's CI guide (`docs/src/ci.md:47-55`) explicitly recommends overriding `workers` in `playwright.config.ts` with `workers: process.env.CI ? 1 : undefined` (and `docs/src/test-parallel-js.md:38-45` shows `workers: process.env.CI ? 2 : undefined`).

| Runner Class | `os.cpus().length` (bare VM) | Unconfigured Default (`'50%'`) | `docs/src/ci.md:54` Recommended CI Config |
|---|---:|---:|---:|
| Private Linux (2 vCPU / 8 GiB) | 2 | **1 worker** (`floor(2 * 0.5)`) | **1 worker** |
| Public `ubuntu-latest` (4 vCPU / 16 GiB) | 4 | **2 workers** (`floor(4 * 0.5)`) | **1 worker** |

- **Process & browser topology per worker:**
  - `Dispatcher.run()` (`packages/playwright/src/runner/dispatcher.ts:213-214`) allocates `this._testRun.config.config.workers` static slots.
  - Each active slot spawns a dedicated OS Node.js child process via `WorkerHost` (`packages/playwright/src/runner/workerHost.ts:47-55`).
  - Inside each worker, the worker-scoped `browser` fixture (`packages/playwright/src/index.ts:246-270`) launches a dedicated browser process tree via `playwright[browserName].launch()` (`index.ts:265`), **unless** `connectOptions` is configured (`index.ts:250-263`), in which case workers connect over WebSocket to a pre-launched browser (`packages/playwright-core/src/browserServerImpl.ts:41-99`, `packages/playwright-core/src/remote/playwrightServer.ts:147-166,255-272`).
  - On any test failure, `Dispatcher._runJobInWorker()` (`packages/playwright/src/runner/dispatcher.ts:152-157`) calls `worker.stop(true)`, tearing down **both** the OS Node worker process and its Chromium browser tree and cold-launching replacements for subsequent tests.
  - Because stock Playwright ties concurrency 1:1 to OS Node worker + browser process trees, scaling workers to hide I/O wait explodes process count and memory: in the local pilot (`playwright-concurrency-pilot/README.md:34-47`), 16 stock workers spawned **114 processes / 3,206 MiB PSS (8,047 MiB summed RSS)** vs **22 processes / 688 MiB PSS** for 16 async contexts on 1 browser.

### 1.2 Exact Chromium Executable Selection & Launch Flags (`chromium.ts` & `chromiumSwitches.ts`)

**Directly Verified in Source:**
- **Headless Shell vs Full Chromium (`chromium.ts:416-424`):**
  ```ts
  override getExecutableName(options: types.LaunchOptions): string {
    if (options.channel && registry.isChromiumAlias(options.channel))
      return 'chromium';
    if (options.channel === 'chromium-tip-of-tree')
      return options.headless ? 'chromium-tip-of-tree-headless-shell' : 'chromium-tip-of-tree';
    if (options.channel)
      return options.channel;
    return options.headless ? 'chromium-headless-shell' : 'chromium';
  }
  ```
  - When `headless: true` and no `channel` is set, Playwright v1.62.1 launches **`chromium-headless-shell`** (pinned in `packages/playwright-core/browsers.json:11-18` to revision `1234` / version `151.0.7922.34`). Passing `channel: 'chromium'` opts into full Chrome-for-Testing "new headless mode" (`browsers.json:4-10`, `docs/src/browsers.md:371-391`).
  - Both binaries are `installByDefault: true`; CLI supports `--only-shell` and `--no-shell` (`packages/playwright-core/src/cli/program.ts:82-83`).
- **Transport & Profile Flags (`chromium.ts:354-362`):**
  - Appends `--user-data-dir=${userDataDir}` (fresh temp dir created by `BrowserType._prepareToLaunch`, `packages/playwright-core/src/server/browserType.ts:166-168`), `--remote-debugging-pipe` (anonymous pipe IPC rather than a TCP port), and `--no-startup-window` for non-persistent launches (`about:blank` for persistent).
- **GPU / SwiftShader, Headless UI & Sandbox (`chromium.ts:364-390`):**
  - Always appends `--enable-unsafe-swiftshader` (`chromium.ts:376`, citing `issues.chromium.org/issues/40277080`) so WebGL/Canvas software rendering continues working on headless Linux CI without a hardware GPU.
  - When `options.headless` is true (`chromium.ts:378-386`): adds `--headless`, `--hide-scrollbars`, `--mute-audio`, `--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4`.
  - **Sandbox default (`chromium.ts:388-389`):**
    ```ts
    if (options.chromiumSandbox !== true)
      chromeArguments.push('--no-sandbox');
    ```
    Stock Playwright disables Chromium's sandbox by default unless `chromiumSandbox: true` is explicitly specified. (Note: `PLAYWRIGHT_AGENT_BRIEF.md` Section 4 explicitly requires preserving the actual browser sandbox and tenant/process isolation where enabled — Bloodwright must never silently strip `chromiumSandbox: true`.)
- **Core Switches (`packages/playwright-core/src/server/chromium/chromiumSwitches.ts:20-99`):**
  - **`/dev/shm`:** `--disable-dev-shm-usage` (`chromiumSwitches.ts:66`) is enabled unconditionally, redirecting Chromium shared memory backing files from `/dev/shm` to `/tmp`.
  - **Renderer Process & Throttling:** Playwright keeps Chromium's multi-process renderer architecture (no `--single-process` / `--in-process-gpu`) and disables background throttling so concurrent tabs/contexts execute at full speed: `--disable-background-timer-throttling` (`:57`), `--disable-backgrounding-occluded-windows` (`:58`), `--disable-renderer-backgrounding` (`:76`), `--disable-back-forward-cache` (`:59`), `--allow-pre-commit-input` (`:71`), `--disable-hang-monitor` (`:72`), `--disable-ipc-flooding-protection` (`:73`). Context isolation is created via CDP `Target.createBrowserContext({ disposeOnDetach: true, ... })` (`packages/playwright-core/src/server/chromium/crBrowser.ts:121-125`).
  - **Already-Disabled Background Subsystems:** `--disable-field-trial-config` (`:55`), `--disable-background-networking` (`:56`), `--disable-breakpad` (`:60`), `--disable-client-side-phishing-detection` (`:61`), `--disable-component-extensions-with-background-pages` (`:62`), `--disable-component-update` (`:63`), `--no-default-browser-check` (`:64`), `--disable-default-apps` (`:65`), `--disable-extensions` (`:68`), `--metrics-recording-only` (`:79`), `--no-first-run` (`:80`), `--password-store=basic` (`:81`), `--use-mock-keychain` (`:82`), `--no-service-autorun` (`:84`), `--disable-sync` (`:98`), plus `--disable-features=...` (`:20-52`, including `OptimizationHints`, `Translate`, `MediaRouter`, `GlobalMediaControls`, `PaintHolding`, `LensOverlay`, `HttpsUpgrades`, `ThirdPartyStoragePartitioning`, `BlockOriginHeaderModificationOnRedirect`, `DestroyProfileOnBrowserClose`).
  - **Rendering Determinism:** `--force-color-profile=srgb` (`:78`), `--enable-features=CDPScreenshotNewSurface` (`:70`), `--export-tagged-pdf` (`:85`).

---

## 2. GitHub Actions Runner Hardware & cgroup v2 Constraints

### 2.1 Runner Classes (Never Conflate)

| Attribute | Primary Target: Standard Private Linux Runner | Secondary Target: Standard Public Linux Runner (`ubuntu-latest`) | Dot Pilot Machine (Not a GitHub Runner) |
|---|---|---|---|
| **vCPU** | 2 vCPU | 4 vCPU | 9 logical CPUs host, `taskset` to 2 CPUs |
| **RAM** | 8 GiB (approx. 7.7–7.8 GiB usable after kernel) | 16 GiB (approx. 15.6 GiB usable) | ~9.7 GiB host RAM, **no 8 GiB cgroup limit** |
| **OS / Disk** | Ubuntu LTS VM, ~14 GB free SSD | Ubuntu LTS VM, ~14 GB free SSD | Linux x86_64 cloud VM |
| **Default `/dev/shm`** | Bare VM: ~50% RAM (~4 GiB `tmpfs`)<br>Docker `jobs.<id>.container`: **64 MiB** unless `--shm-size` set | Bare VM: ~50% RAM (~8 GiB `tmpfs`)<br>Docker `jobs.<id>.container`: **64 MiB** unless `--shm-size` set | Host `tmpfs` |
| **Non-browser RAM overhead** | Linux OS + `Runner.Worker` + Node + SUT (e.g. Grafana + DB) share the 8 GiB envelope (~1.5–2.5 GiB typical — **must be measured per workload**) | Same fixed OS/SUT overhead leaves proportionally more headroom (~13–14 GiB) | Synthetic in-browser mocked routes; zero external SUT |
| **Billing Granularity** | Billed per job, **rounded up to the nearest whole minute** (`ceil(job_seconds / 60)`) | Free for public repos; private larger 4-vCPU runners billed per rounded-up minute at higher rate | N/A |

*Note on verification:* GitHub occasionally updates runner image specs; the harness MUST dynamically record `nproc`, `/proc/cpuinfo`, `/proc/meminfo`, `df -h /dev/shm /tmp`, kernel version, and cgroup limits at job start.

### 2.2 Why `os.cpus().length` Lies & Exact cgroup v2 Introspection

**Directly Verified Defect in Stock Playwright:**
- `packages/playwright/src/common/config.ts:229` uses `os.cpus().length`.
- Inside containerized jobs (`jobs.<id>.container`, Kubernetes self-hosted runners, or systemd slices with `CPUQuota`), `os.cpus().length` reports the **host** logical CPU count rather than the container's CFS bandwidth quota. Even Node's `os.availableParallelism()` only reflects `sched_getaffinity()` (cpuset) and ignores cgroup v2 `cpu.max` quota throttling.
- Similarly, `os.totalmem()` reports host physical RAM, ignoring cgroup v2 `memory.max`.

**Required cgroup v2 Sensing Contract for Bloodwright:**
1. Resolve active cgroup v2 mount path from `/proc/self/cgroup` (unified hierarchy line `0::<relpath>` → `/sys/fs/cgroup<relpath>`, walking up parent directories to take the **minimum** ancestor limit, because nested cgroups inherit tighter parent bounds).
2. **Effective vCPU count:**
   - Read `cpu.max` (`"<quota_us> <period_us>"`, e.g. `200000 100000` → `2.0`, or `"max 100000"` → `∞`).
   - Read effective CPU affinity via `sched_getaffinity(0)` (or `cpuset.cpus.effective`).
   - Compute: `effective_vcpus = min(affinity_count, quota === 'max' ? Infinity : quota / period)`.
3. **Effective memory ceiling & real-time accounting:**
   - Read `memory.max` (hard OOM ceiling) and `memory.high` (kernel reclaim throttling threshold); take `min(ancestor memory.max, MemTotal_from_/proc/meminfo)`.
   - Track live usage via `memory.current` minus reclaimable `inactive_file` from `memory.stat` (`working_set = memory.current - stat.inactive_file`), **plus** whole-process-tree PSS (`/proc/<pid>/smaps_rollup`) for browser-attributed memory.
   - Monitor `memory.events` (`high`, `max`, `oom`, `oom_kill`), `memory.peak`, `cpu.stat` (`usage_usec`, `nr_throttled`, `throttled_usec`), and Linux PSI (`memory.pressure` and `cpu.pressure` `some`/`full` `avg10`).
4. **Why PSS ≠ cgroup OOM boundary:** In Dot's density pilot (`density-pilot/README.md:70`), 192 light contexts fit in **6,701 MiB PSS (6.54 GiB)** on a 9.7 GiB VM with no 8 GiB cgroup cap and no external backend. On a real 2 vCPU / 8 GiB GitHub runner, OS + GitHub Actions agent + SUT + page cache + kernel slabs count against the 8 GiB envelope, so 6.54 GiB browser PSS would trigger severe reclaim/throttling or OOM (`PLAYWRIGHT_AGENT_BRIEF.md` Section 2D).

### 2.3 `/dev/shm` Sizing Interaction
- Stock Playwright unconditionally passes `--disable-dev-shm-usage` (`chromiumSwitches.ts:66`), moving shared-memory files from `/dev/shm` (`tmpfs`) to `/tmp`.
- On **containerized runners** with Docker's default 64 MiB `/dev/shm`, `--disable-dev-shm-usage` is **mandatory** to prevent immediate renderer `SIGBUS` crashes.
- On **bare GitHub VM runners** where `/dev/shm` is a ~4–8 GiB RAM-backed `tmpfs` while `/tmp` resides on the ext4 root SSD, `--disable-dev-shm-usage` forces shared memory onto disk-backed page cache (creating dirty-page writeback overhead while still charging `memory.current` file cache). **Hypothesis:** probing `statvfs("/dev/shm")` and omitting `--disable-dev-shm-usage` only when `/dev/shm` free capacity ≥ 1 GiB (and RAM headroom allows) may reduce I/O stalls under high context density on bare VMs — must be verified on real GitHub runners.

---

## 3. Adaptive Concurrency & Browser-Root Pool Controller Design

### 3.1 Empirical Grounding from Dot Pilot Measurements

All numbers below are **directly measured pilot facts** (synthetic invoice fixture, Playwright `1.62.1`, Chromium `152.0.7977.0` from `@sparticuz/chromium`, 2 logical CPUs via `taskset`):

1. **2-vCPU Suite Throughput (`CI-PILOT.md:56-65`, 48 light tests/run):**
   - Stock Playwright peaks at **4 workers** (**7.83 s**, **1,526 MiB PSS**, **368 tests/min**); at 8 workers it degrades to **8.51 s / 2,116 MiB**, and at 16 workers it collapses to **12.57 s / 3,360 MiB (229 tests/min)**.
   - Async coordinator reaches **4.79 s / 502 MiB PSS (602 tests/min)** at 8 contexts and peaks at **16 contexts** (**4.44 s**, **682 MiB PSS**, **649 tests/min**) — **1.76× faster best-vs-best** and **2.83× faster with ~80% less PSS at equal concurrency 16**.
2. **2-vCPU Session Density Knee (`density-pilot/README.md:62-77`, 500 ms simulated API delay, 3 ops/session):**
   - **Light (200 DOM rows):**
     - `16 ctx`: 852 MiB PSS, 14.82 ops/s, p95 1,283 ms
     - `32 ctx`: 1,382 MiB PSS, 23.04 ops/s, p95 1,877 ms
     - **`64 ctx` (efficiency knee):** 2,481–2,560 MiB PSS (~2.46 GiB), **35.60–36.80 ops/s (~36.2)**, p95 **2,504–2,634 ms**, ~85.7% CPU capacity
     - `96 ctx`: 3,594 MiB PSS, 37.02 ops/s, p95 3,387 ms
     - `128 ctx`: 4,656–4,710 MiB PSS (~4.57 GiB), 34.89–37.39 ops/s (~36.1), p95 4,235–4,729 ms, ~93.6% CPU
     - `192 ctx`: 6,701 MiB PSS (~6.54 GiB), 39.00 ops/s, p95 6,726 ms, ~98.3% CPU, 101 peak pending requests
     - *Takeaway:* Scaling 64 → 192 contexts yielded only **+7.7% throughput** for **2.66× memory** and **2.62× p95 latency**. Marginal memory ≈ **~33–35 MiB PSS/context** (above ~300–350 MiB base).
   - **Heavy (6,000 DOM rows):**
     - `16 ctx`: 2,423 MiB PSS (~2.37 GiB), 9.50 ops/s, p95 2,101 ms
     - **`32 ctx` (ceiling/knee):** 4,310–4,404 MiB PSS (~4.25 GiB), **9.69–9.99 ops/s (~9.84)**, p95 **4,279–4,456 ms**, **~99.2% CPU**
     - `64 ctx`: hit 7,000 MiB PSS protective guard (7,046 MiB; aborted, not proven OOM)
     - *Takeaway:* Heavy pages plateaued between **16 and 32 contexts** at ~10 ops/s with marginal memory ≈ **~121 MiB PSS/context** (~3.5× light).
3. **Browser-Root Pool Trade-Off (`density-pilot/README.md:67`, `PLAYWRIGHT_AGENT_BRIEF.md` Section 2D):**
   - `64 light ctx` on **1 browser root**: 2,481–2,560 MiB PSS, 35.60–36.80 ops/s, p95 2,504–2,634 ms.
   - `64 light ctx` across **4 browser roots** (1 trial): **2,643 MiB PSS** (+~120 MiB / +~5% PSS), **33.59 ops/s** (-~7%), p95 **2,682 ms**.
   - *Takeaway:* Adding browser roots costs very little PSS (read-only Chromium binary/shared library pages are apportioned across processes) while linearly dividing single-browser crash blast radius (`1/R`).

### 3.2 Concrete AIMD + Pressure-Gated Concurrency Controller (Hypothesis for Calibration)

Because optimal concurrency varies by 4×+ across workloads (16–32 on heavy DOM vs 48–64 on light wait-heavy DOM on 2 vCPU) and static `workers` either underutilizes the machine (`workers: 1–2`) or triggers thrashing/OOM, Bloodwright should run a closed-loop **AIMD + Pressure-Gated Admission Controller** sampling every **250–500 ms**:

```text
State:
  limit          := c_init = clamp(2 * floor(effective_vcpus), 4, 8)
  c_min          := max(1, floor(effective_vcpus))
  c_max          := min(hard_cap, floor(mem_soft_budget / est_mb_per_ctx))
  ramp_batch     := min(8, max(2, floor(effective_vcpus * 2)))   # prevents startup storm (density-pilot/run.mjs:46)
  L_base         := EWMA p50 step/op latency observed during warmup (first 2*c_init completions)
  est_mb_per_ctx := EWMA marginal PSS/working_set per active context (seeded at 128 MiB conservative)
```

**Three Independent Pressure Gates (evaluated each tick; strictest wins):**

| Signal | Metric Source | Green (Allow Additive Increase) | Yellow (Hold / Freeze Admission) | Red (Multiplicative Decrease + Pause New Dispatch) |
|---|---|---|---|---|
| **1. Memory Headroom** | `cgroup working_set` (`memory.current - inactive_file`) vs `mem_budget = mem_limit - OS_SUT_reserve`; plus `memory.pressure` PSI & `memory.events` | `< 65%` of `mem_budget` AND `PSI some avg10 < 1%` AND `events.high == 0` | `65%–78%` of `mem_budget` OR `PSI some avg10 ∈ [1%, 5%)` | `≥ 78%` of `mem_budget` OR `PSI some avg10 ≥ 5%` OR `events.high` incremented |
| **2. CPU Saturation** | `cgroup cpu.stat` (`usage_usec` & `throttled_usec` delta) + `cpu.pressure` PSI | `cpu_util < 80%` AND `throttle_ratio < 10%` | `cpu_util ∈ [80%, 90%)` OR `throttle_ratio ∈ [10%, 20%)` | `cpu_util ≥ 90%` OR `throttle_ratio ≥ 20%` OR `PSI some avg10 ≥ 15%` |
| **3. Latency Knee** | Sliding-window (last 30–50 ops or test steps) `L_p95` vs `L_base`, plus throughput slope `Δ(ops/s)` | `L_p95 < 1.8 × L_base` AND throughput increased since last step | `L_p95 ∈ [1.8, 2.5) × L_base` OR throughput flat (`< +3%` after adding slots) | `L_p95 ≥ 2.5 × L_base` (matches 64→128 light & 16→32 heavy knees) |

**Update Rule (every 2 s evaluation window or 16 completed ops):**
- **If any gate is Red:** `limit = max(c_min, floor(limit * 0.75))`. Pause admitting new tests until `in_flight <= limit`. Never kill already-running healthy tests unless emergency OOM guard (`≥ 88%` `mem_budget` or `MemAvailable < 768 MiB`) fires.
- **Else if any gate is Yellow:** Hold `limit` constant.
- **Else (all gates Green AND `in_flight >= limit` for window):** Additive increase `limit = min(c_max, limit + max(1, floor(effective_vcpus / 2)))`, subject to `est_mb_per_ctx` admitting at least 1 more context inside `65% mem_budget`.

**Concrete Illustrative Budgets (Pilot-Grounded Targets, Subject to Real-Runner Measurement):**
- **2 vCPU / 8 GiB runner:** Reserve ~2.0 GiB for OS + Actions runner + SUT → `mem_budget ≈ 6.0 GiB`, soft ceiling (`65%`) ≈ **3.9 GiB**, hard pause (`78%`) ≈ **4.7 GiB**.
  - On light workloads (~35 MiB/ctx), CPU/latency knee halts growth around **~48–64 contexts** (~2.1–2.5 GiB PSS).
  - On heavy workloads (~121 MiB/ctx), memory + CPU knee halts growth around **~16–28 contexts** (~2.4–3.8 GiB PSS) well below OOM.
- **4 vCPU / 16 GiB runner:** Reserve ~2.5 GiB → `mem_budget ≈ 13.5 GiB`, soft ceiling ≈ **8.8 GiB**, hard pause ≈ **10.5 GiB**. Expected knee (hypothesis, not yet measured): ~80–128 light contexts or ~32–56 heavy contexts, bounded by Chromium browser-process IO/CDP thread and SUT backend limits.

### 3.3 Browser-Root Pool Sizing & Failure Blast-Radius Splitting (`1` vs `2` vs `4` Roots)

| Runner Class | Recommended Default Roots (`R`) | Estimated Extra PSS vs 1 Root | Blast Radius per Browser Crash | When to Override |
|---|---:|---:|---:|---|
| **2 vCPU / 8 GiB** | **2 roots** | ~40–60 MiB (interpolated from 4-root measurement of +~120 MiB) | ≤ 50% of active contexts | `R = 1` for tiny suites (< 16 tests) or minimum-RAM ceiling tests; `R = 4` only for crash-prone/untrusted pages |
| **4 vCPU / 16 GiB** | **2 roots** (scale to **4 roots** when `limit > 48`) | ~40–160 MiB | ≤ 25%–50% of active contexts | Keeps per-root CDP/IO thread under ~32 active contexts |

**Crash Recovery Protocol (Aligned with `PLAYWRIGHT_AGENT_BRIEF.md` Section 3 Invariants):**
- Assign each test attempt a unique `(test_id, attempt_gen, root_id)` lease.
- When root `r` disconnects unexpectedly (`Browser.Events.Disconnected`), mark `r` dead, immediately spawn replacement root `r'`, invalidate only active leases bound to `r` (ignoring any stale late completions from `r`), and re-queue affected tests against retry policy (`retries`) without interrupting healthy roots.
- If a root crashes twice within 60 s, halve per-root context cap and emit a structured blast-radius diagnostic event.

---

## 4. Chromium & Cold-Start Optimizations Safe for Drop-In Parity

### 4.1 Verified Wins (Measured in Pilots / Present in Playwright v1.62.1)

1. **Warm Pooled Browser + Fresh `BrowserContext` per Test:**
   - Directly measured in `CI-PILOT.md:83-85`: cached cold browser launch median **135.51 ms**, whereas a warm browser creates a fresh `BrowserContext` in **2.36 ms**, opens a page in **19.78 ms** (~22.1 ms total), and closes the context in **3.37 ms**.
   - Eliminates both per-worker startup cost and post-failure browser relaunch storms (`dispatcher.ts:154-157`).
   - Preserves full browser-side isolation via CDP `Target.createBrowserContext({ disposeOnDetach: true })` (`crBrowser.ts:121-125`).
2. **`chromium-headless-shell` + `--only-shell` CI Installation:**
   - Default headless executable in v1.62.1 (`chromium.ts:423`, `browsers.json:11-18`).
   - Running `npx playwright install --with-deps --only-shell chromium` (`docs/src/browsers.md:346-352`, `program.ts:82`) skips downloading the full Chrome-for-Testing package (~280+ MiB), trimming setup wall time and billed minutes.
   - **Parity constraint:** Must honor explicit `channel: 'chromium'` ("new headless mode", `docs/src/browsers.md:371-391`), `'chrome'`, or `'msedge'` whenever configured, since `chromium-headless-shell` has known behavioral differences (Playwright issue `#33566`).
3. **Pre-Baked Runner / Container Images over Naive Actions Cache:**
   - Playwright's own CI documentation (`docs/src/ci.md:979-984`) warns that caching `~/.cache/ms-playwright` via `actions/cache` takes roughly as long to restore as downloading from CDN and cannot cache Linux `apt` OS dependencies.
   - Using pre-baked images (`mcr.microsoft.com/playwright:v1.62.1-noble`, `docs/src/ci.md:196-221`) or GitHub Larger Runner custom images / warm self-hosted AMIs eliminates both `--with-deps` and binary download from every job's billed minutes (**hypothesis to quantify in total-job billed minutes**).
4. **Conditional Read-Only Snapshot Batching (Strictly Opt-In / Proven-Safe Sites):**
   - Measured in `CI-PILOT.md:67-81`: on 32 independent read-only DOM facts, microbenchmark median dropped from **9.555 ms** (serial) → **4.877 ms** (`Promise.all`) → **0.867 ms** (`page.evaluate`) → **0.384 ms** (CDP `Runtime.evaluate`).
   - Whole-suite impact was modest at 32 facts (**4.60 s → 3.95 s**, nearly identical to `Promise.all` at **3.96 s**) and **zero benefit at 4 facts** (3.95 s vs 3.74 s). Only worth considering for assertion-dense stable snapshots, never across mutating actions or retrying waits.

### 4.2 Candidate Parity-Safe Optimizations (Hypotheses Requiring Benchmark + Conformance Proof)

- **Adaptive `/dev/shm` Usage:** Probe `statvfs("/dev/shm")`. Keep `--disable-dev-shm-usage` (`chromiumSwitches.ts:66`) unconditionally whenever `/dev/shm < 1 GiB` (e.g., default Docker 64 MiB). On bare GitHub VMs with ≥ 2 GiB free `tmpfs` `/dev/shm`, benchmark whether dropping `--disable-dev-shm-usage` reduces ext4 `/tmp` writeback latency without increasing cgroup OOM risk.
- **Direct Pipe CDP Transport (`--remote-debugging-pipe`):** Stock Playwright uses pipe IPC (`chromium.ts:357`) for local launches, whereas `launchServer` + `connectOptions` inserts a Node WebSocket server hop (`playwrightServer.ts:96-166`). Bloodwright's local coordinator talking directly over `--remote-debugging-pipe` eliminates the extra WebSocket framing/serialization hop.
- **Narrow Background-Subsystem Flags Not Yet in `chromiumSwitches.ts`:** Because `chromiumSwitches.ts:20-99` already strips almost all major startup/background subsystems, only narrow additions remain worth testing against the conformance suite (e.g., `--disable-domain-reliability`, `--disable-print-preview`, `--no-pings`, `--disable-speech-api`, `--disable-crash-reporter`). Expect small marginal gains; measure before adopting.
- **Read-Only Loopback Static-Asset Proxy (Only If Profiling Shows JS Parse/Fetch Bottleneck):** Because `Target.createBrowserContext` creates isolated incognito profiles, neither HTTP disk cache nor V8 bytecode cache is shared across contexts. Never share mutable `userDataDir` profiles across tests. If Grafana profiling shows repeated static JS/CSS transfer/parse dominates CPU, test a strictly read-only loopback asset cache for immutable content-hashed assets (never caching cookies, auth, or API responses) as a separate opt-in experiment.
- **Specialised MicroVM / Unikernel Snapshots (Separate Future Workstream):** Prior art such as Kernel's Unikraft Chromium images reports sub-20 ms VM restarts (`PLAYWRIGHT_AGENT_BRIEF.md` Section 5, `CI-PILOT.md:38-44`), but warm `BrowserContext` creation is already **2.36 ms** (`CI-PILOT.md:84`). Must not be claimed as a suite speedup unless end-to-end benchmarks prove advantage over warm pooled Linux browsers while preserving sandbox, fonts, codecs, and clean state.

### 4.3 Explicit DO NOT TOUCH List (Breaks Parity, Isolation, or Hides Real Bugs)

| Anti-Optimization | Why It Must Be Rejected |
|---|---|
| Silently adding `--no-sandbox` when `chromiumSandbox: true` is configured | Violates tenant/process security boundary (`PLAYWRIGHT_AGENT_BRIEF.md` Section 4). |
| `--single-process` or `--in-process-gpu` | Breaks Chromium site/process isolation; any renderer crash kills the entire browser root and causes known upstream instability. |
| `--disable-gpu` / disabling WebGL or Canvas | Breaks Canvas/WebGL rendering (including Grafana dashboard panels); Playwright deliberately enables `--enable-unsafe-swiftshader` (`chromium.ts:376`). |
| Globally disabling images, webfonts, or CSS animations (`imagesEnabled=false`, forced `reducedMotion`) | Alters layout geometry, hit-testing coordinates, visual regression baselines, and masks layout/timing regressions. |
| Reusing `BrowserContext` / `Page` across tests via JS `localStorage.clear()` / cookie deletion | Leaks IndexedDB, Service Workers, CacheStorage, BroadcastChannel, in-memory globals, open WebSockets, and timers; fresh context costs only 2.36 ms. |
| Bypassing Playwright actionability checks, auto-waiting, or retry semantics; batching mutating actions | Produces silent false-greens and breaks Playwright parity (`CI-PILOT.md:21-26`). |
| Dropping Playwright's determinism flags (`--force-color-profile=srgb`, `CDPScreenshotNewSurface`, `BlockOriginHeaderModificationOnRedirect`) | Breaks screenshot color consistency and request interception on HTTP redirects (`chromiumSwitches.ts:42,70,78`). |
| Assuming `BrowserContext` isolation isolates Node.js test code | `BrowserContext` isolates browser state only; shared-process virtual workers still share Node module caches/globals unless isolated via V8 contexts/worker threads or verified immutable (`PLAYWRIGHT_AGENT_BRIEF.md` Section 4). |

---

## 5. 4-Arm Real-App Benchmark Harness Specification (Section 4 of Brief)

### 5.1 The Four Benchmark Arms (Unifying Brief Section 4 & Bloodwright Evaluation)

All four arms run identical test files, assertions, fixtures, retries, trace/artifact policy, browser binary, and cgroup v2 limits:

| Arm | Name | Architecture | What Variable It Isolates |
|---|---|---|---|
| **Arm 1** | `stock` | Tuned stock Playwright Test `v1.62.1` (1 OS Node worker + 1 Chromium per worker). Swept across `workers ∈ {1, 2, 4, 8, 16}` to find **tuned best** (never compared only against stock CI default `workers: 1`). | Full stock baseline (Node workers + per-worker browsers). |
| **Arm 2** | `stock + connectOptions` | Tuned stock Playwright Test `v1.62.1` workers connecting via `use.connectOptions.wsEndpoint` to pre-launched loopback `chromium.launchServer({ host: '127.0.0.1' })` (measured inside the same cgroup; confirm process counts & close server in teardown; optionally sweep 1 vs 2 server roots). | Isolates **browser sharing** while retaining 100% stock OS Node worker isolation and runner semantics. |
| **Arm 3** | `Bloodwright virtual` | Bloodwright high-density runner with Playwright parity (fixture lifecycle, retries, reporters, traces/artifacts, worker-scoped isolation, adaptive AIMD controller). Evaluated at **1 browser root** (`Arm 3a`) and **2 browser roots** (`Arm 3b`) per Brief Section 4 to quantify crash-isolation cost. | Measures full drop-in Bloodwright performance + parity overhead + blast-radius trade-off. |
| **Arm 4** | `async baseline` | Minimal single-process Node async coordinator driving `playwright-core` directly over shared browser(s) + fresh contexts (no full Playwright Test worker/fixture/reporter machinery; evaluated at 1 and 2 roots). | Empirical **overhead floor / JS-driver upper bound** so Bloodwright's parity tax (`Arm 3` vs `Arm 4`) is transparent. |

### 5.2 Pinned Workload & Environment Matrix

- **Primary Real-App Workload:** Pinned, disposable local **Grafana** instance (exact git commit SHA / pinned container digest + seeded local DB, zero external internet calls) executing a curated browser-required subset of Grafana dashboard CUJs (`playwright.config.ts` / `e2e-playwright` style guide): authentication setup, dashboard load & Canvas/panel rendering, time-range & template-variable filtering, panel edit/save, and teardown.
- **Secondary Compatibility Fixture:** Pinned `BNasraoui/playwright-skeleton` (page objects, `test.step`, Allure reporter) + Playwright v1.62.1 conformance witness suite.
- **Pinned Toolchain (identical across all 4 arms):**
  - Playwright: `v1.62.1` (`26a9e470a7b3c7822084b09fb7f13902c5f37b51`)
  - Browser: Pinned `chromium-headless-shell` rev `1234` (`151.0.7922.34`) (and separately logged if running `channel: 'chromium'`; never mix binaries across arms)
  - Node.js: Pinned LTS minor version; OS/kernel, `nproc`, `/proc/meminfo`, `df -h /dev/shm /tmp`, and exact cgroup v2 settings logged into every trial's JSONL metadata.
- **Hardware Envelopes (strictly separated):**
  1. **Envelope A (Primary):** 2 vCPU / 8 GiB — dev via local cgroup v2 (`cpu.max="200000 100000"`, `memory.max=8589934592`), final validation on actual GitHub-hosted 2 vCPU / 8 GiB private runner.
  2. **Envelope B (Secondary):** 4 vCPU / 16 GiB — dev via local cgroup v2 (`cpu.max="400000 100000"`, `memory.max=17179869184`), final validation on actual GitHub-hosted 4 vCPU / 16 GiB `ubuntu-latest` runner.
- **SUT Accounting (Two Modes):**
  - *Mode 1 (Isolated Runner Envelope):* Grafana + DB pinned to a separate cgroup/core set so browser+runner scaling curves are clean.
  - *Mode 2 (All-in-One CI Box):* Grafana + DB + browser + runner inside the **same** 8 GiB / 16 GiB cgroup, modeling standard single-runner GitHub Actions jobs.

### 5.3 Mandatory Metrics & Instrumentation

Every trial writes raw JSONL events + 250 ms resource time-series + preserved traces:

1. **Wall Time Breakdown:** `setup_install_s`, `sut_boot_s`, `test_exec_s`, `teardown_artifact_s`, `total_job_s`.
2. **GitHub Actions Billed Minutes (Economic Primary Metric):**
   - `billed_minutes_per_job = ceil(total_job_s / 60)` (exact GitHub per-job whole-minute rounding).
   - `total_billed_minutes = sum(ceil(job_i_total_s / 60))` across shards (if sharded), and `cost_per_1000_verified_completions`.
3. **Throughput & Sustainable Density:** `verified_completions_per_minute` (excluding setup and including setup, reported separately) and `max_sustainable_live_sessions` under fixed SLO (0% false-green, 0 OOM kills, retry rate ≤ 1%, p95 latency ≤ budget).
4. **Memory Accounting:**
   - Whole-job cgroup v2 `memory.peak`, `memory.current` time series, `memory.events` (`high`, `max`, `oom`, `oom_kill`), `memory.pressure` PSI.
   - Whole-process-tree **peak PSS** (via `/proc/<pid>/smaps_rollup` every 250 ms) AND **peak summed RSS** (reported side-by-side to expose shared-page double-counting) + peak process count (explicitly verifying browser root count and Node worker count per arm).
5. **Latency:** `p50`, `p95`, `p99` per-test duration and per-operation/step latency; context/page init latency.
6. **CPU Saturation:** cgroup v2 `cpu.stat` (`usage_usec`, `user_usec`, `system_usec`, `nr_throttled`, `throttled_usec`), `cpu.pressure` PSI, and active-phase CPU capacity %.

### 5.4 Parity, Isolation & Failure-Injection Controls (Mandatory Every Run)

No performance number is valid unless the same arm passes all controls:
- **Overlapping Node Module/Global-State Sentinels:** Barrier-synchronized tests that mutate module-level variables concurrently; proves whether logical workers truly isolate JS state (exposes leaks that `BrowserContext` alone does not prevent).
- **Browser State Isolation Controls:** Verify empty cookies, `localStorage`, `sessionStorage`, and IndexedDB at test start, and unique per-test token persistence on completion.
- **Negative & Fault-Injection Controls (0 false-greens allowed):**
  - Intentional DOM/text assertion failure, missing element, disabled button, setup hook failure (must prevent test body execution), teardown failure (must fail the test), test timeout cleanup.
  - **Worker process kill (`SIGKILL`)** recovery and retry accounting.
  - **Shared browser root crash (`SIGKILL` to Chromium root)** in Arms 2, 3, and 4: record blast radius (exact count of interrupted tests), replacement launch latency, retry count, artifact/trace integrity, clean teardown, and final exit verdict.
- **Statistical Hygiene:** Fixed-seed randomized test order; counter-ordered arm execution; ≥ 5 trials per sweep point on actual GitHub runners; report median, IQR, and min/max (never single-trial best).

### 5.5 Acceptance Gates (Before Claiming Speedup or Starting Native Port)

1. **Gate 1 — Strict Correctness & Parity (Hard Blocker):**
   - 100% pass on pinned Playwright v1.62.1 conformance witness suite.
   - 100% rejection of all negative / failure-injection controls; zero silent false-greens.
   - Zero browser-state or Node-global leakage across overlapping sentinel tests.
   - Browser sandbox (`chromiumSandbox`) and trace/artifact/retry parity preserved identically across compared arms.
2. **Gate 2 — Fair Baseline Discipline:**
   - Claims must compare `Arm 3 (Bloodwright virtual)` against **both** `tuned best Arm 1 (stock)` **and** `tuned best Arm 2 (stock + connectOptions)` at identical correctness, trace policy, and cgroup limits — never against stock CI default `workers: 1`.
3. **Gate 3 — Material Gain Threshold (per `PLAYWRIGHT_AGENT_BRIEF.md` Section 4):**
   - Reproducible **≥ 1.5× improvement in verified completions/minute** over the strongest stock baseline (`max(Arm 1, Arm 2)`) at matched correctness and cgroup envelope, **OR** a **≥ 40–50% reduction in whole-job `memory.peak` / peak PSS** at matched throughput (enabling smaller runner class or higher safe density), **AND** a demonstrated net reduction in **GitHub Actions billed minutes (`ceil(total_job_s / 60)`)** on actual GitHub-hosted runners.
4. **Gate 4 — Architectural Decision Branches:**
   - **Branch A (`Arm 2` wins):** If `stock + connectOptions` recovers ≥ 75–80% of `Arm 4`'s throughput/memory gain on real Grafana workloads, prefer the low-risk pooled-browser approach or promote `Arm 2` as the new baseline before building a new runner.
   - **Branch B (`Arm 3` wins cleanly):** If `Bloodwright virtual` beats both `Arm 1` and `Arm 2` by ≥ 1.5× while staying within ≤ 15% overhead of `Arm 4 (async baseline)` with full parity, profile remaining hot paths before evaluating a native Rust core.
   - **Branch C (Renderer/SUT bound):** If Chromium rendering or Grafana backend CPU exceeds ~80% of active wall time across all four arms, optimize repeated app/renderer work before investing in driver language rewrites or custom VM/unikernel runtimes.

---

## 6. Summary of Verified Facts vs. Open Hypotheses

| Category | Status | Evidence / Next Verification Step |
|---|---|---|
| Stock `config.ts` defaults to `50%` of `os.cpus().length` (1 worker on 2 vCPU, 2 on 4 vCPU); `docs/src/ci.md` recommends `workers: 1` on CI | **Verified Fact** | `packages/playwright/src/common/config.ts:110,229-230`, `docs/src/ci.md:54` |
| Stock Chromium launches `chromium-headless-shell` with `--disable-dev-shm-usage`, `--enable-unsafe-swiftshader`, `--no-sandbox` (unless `chromiumSandbox: true`), `--remote-debugging-pipe` | **Verified Fact** | `chromium.ts:354-390,416-424`, `chromiumSwitches.ts:54-99` |
| 2-vCPU synthetic light knee ~64 ctx (~2.5 GiB PSS, ~36 ops/s); heavy knee 16–32 ctx (~4.3 GiB PSS, ~10 ops/s); 4 roots at 64 ctx costs ~5% PSS / ~7% ops/s | **Verified Fact (Synthetic Local Pilot)** | `density-pilot/README.md:62-77`, `CI-PILOT.md:56-65` |
| Warm context + page creation (~22.1 ms) vs cached cold Chromium launch (135.5 ms) | **Verified Fact (Synthetic Local Pilot)** | `CI-PILOT.md:83-85` |
| AIMD pressure-gated thresholds (65%/78% mem, 80%/90% CPU, 1.8×/2.5× p95 knee) & 2-root default on 2 vCPU / 8 GiB | **Hypothesis** | Calibrate on real 2 vCPU/8 GiB and 4 vCPU/16 GiB GitHub runners with Grafana |
| Omitting `--disable-dev-shm-usage` on bare GitHub VMs when `/dev/shm ≥ 1 GiB` | **Hypothesis** | Benchmark I/O & `memory.peak` on actual GitHub `ubuntu-latest` VMs |
| ≥ 1.5× verified completions/min and net billed-minute savings on real Grafana workload with full parity | **Hypothesis** | Execute 4-Arm Harness (Section 5) and evaluate Acceptance Gates |
