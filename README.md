# Bloodwright

High-density, drop-in Playwright v1.62.1 test runner targeting constrained CI runners (2 vCPU / 8 GiB and 4 vCPU / 16 GiB), grounded in a [Provenance](.provenance/) living specification backtraced from pinned Microsoft Playwright v1.62.1 (`26a9e470a7b3c7822084b09fb7f13902c5f37b51`) and backed by a formally verified Rust scheduler + AIMD admission controller.

## Architecture

- **Single-Isolate Virtual Workers (`--worker-isolation=virtual`, default):** Runs Playwright's real `WorkerMain`, fixtures, assertions, timeouts, retries, and reporters inside one Node process using `AsyncLocalStorage` (`globals`, `expectConfig`, `process.env` overlay, per-worker `process.exit()` containment) and per-worker ESM/CJS spec module isolation (`?bw_worker=<workerIndex>`). Eliminates `N × ~142 MiB` duplicate Playwright/V8 bundle loading while keeping full drop-in compatibility.
- **Opt-In Stronger Isolation:** `--worker-isolation=thread` (`worker_threads.Worker` V8 isolates + pooled loopback `BrowserServer`) and `--worker-isolation=process` (OS `child_process.fork` fallback for legacy tests using `process.chdir()` or native global state).
- **Pooled Chromium Roots (`--browser-roots=auto|N`):** Shares 1–2 Chromium roots directly over in-process CDP pipes (`--worker-isolation=virtual`) or hardened loopback `127.0.0.1` `BrowserServer`s (`thread`/`process`) while creating a fresh ephemeral `BrowserContext` per test by default.
- **Verified Rust Scheduler & Live AIMD Admission Controller ([`crates/bloodwright-scheduler`](crates/bloodwright-scheduler/)):**
  - Pure deterministic state machine verified by exhaustive BFS (**33,813 states / 37,626 edges**, **0 violations** across 12 safety invariants), mutation testing (**8/8 single-fault mutants caught**), and **2,000-seed DST** (`68,409` steps, `7,736` rejected stale completions).
  - Live `bloodwright-sched` NDJSON coprocess (`--adaptive` / `--sched-verify`) reading Linux cgroup v2 memory pressure + rolling p95 latency for 3-gate AIMD concurrency control and real-time slot/lease invariant monitoring.
  - Draft Lean 4 formalization in [`formal/lean/BloodwrightScheduler.lean`](formal/lean/BloodwrightScheduler.lean) (unchecked until `lean`/`lake` is installed).
- **Documented Improvements (Ratified in Provenance):**
  - Fixes 4 Playwright v1.62.1 runtime defects (`trial: true` with `force: true` & `dragAndDrop`, `expectTypes` null + `toHaveURL(predicate)` validation, `expect.poll(...).toBeOK()`, `test.skip()` in `afterEach`/`afterAll` recording failure).
  - Applies 25 Tier-1 drop-in-safe security protections by default (loopback SOCKS5 + launch-error cleanup, `GET /json` hiding `wsPath`, removing `PWTEST_UNDER_TEST` remote RCE bypass, host:port CSWSH origin validation, `createTempFiles` `..` rejection, `0700` artifacts dirs) and exposes 7 Tier-2 strict checks behind `--strict-isolation`.
  - Cleans leaked permissions, geolocation, context `extraHTTPHeaders`, and offline state when explicit `reuseContext` is used.

## Quick Start

```bash
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install
npm run build:rust

# Drop-in test execution
npx bloodwright test
npx bloodwright --adaptive --browser-roots=2 test
npx bloodwright --worker-isolation=process test

# Verify everything
npm run test:rust
npm run test:conformance
npm run bench:4arm
npm run bench:cuj
```

## Measured Local 2-vCPU (`taskset -c 0,1`) Results

Local Linux x86_64 (i7-7700K pinned to 2 logical CPUs via `taskset -c 0,1`, Chrome for Testing `156.0.8078.4` headless shell, whole-process-tree PSS). Not yet calibrated on a hosted GitHub Actions runner; see [`.github/workflows/ci-and-bench.yml`](.github/workflows/ci-and-bench.yml) for CI calibration.

| Workload | Arm (`n=16`, heavy `n=8`) | Median Time | Completions/min | Median Peak PSS | Peak OS Procs |
|---|---|---:|---:|---:|---:|
| Synthetic Light (48 tests, 200 rows) | `stock` | 14.02 s | 205.8 | 3,700 MiB | 114 |
| Synthetic Light (48 tests, 200 rows) | `stock-pooled` | 12.57 s | 229.1 | 3,209 MiB | 39 |
| Synthetic Light (48 tests, 200 rows) | **`bloodwright-1root`** | **5.79 s** | **498.0** | **794 MiB** | **23** |
| Synthetic Light (48 tests, 200 rows) | **`bloodwright-2roots`** | **6.00 s** | **480.6** | **839 MiB** | **28** |
| Synthetic Heavy (48 tests, 6,000 els, `n=8`) | `stock` | 15.59 s | 184.8 | 2,564 MiB | 58 |
| Synthetic Heavy (48 tests, 6,000 els, `n=8`) | **`bloodwright-2roots`** | **11.71 s** | **246.0** | **1,196 MiB** | **20** |
| Multi-Page SaaS CUJ (24 journeys) | `stock` | 17.15 s | 84.1 | 3,854 MiB | 113 |
| Multi-Page SaaS CUJ (24 journeys) | `stock-pooled` | 16.07 s | 89.6 | 3,288 MiB | 39 |
| Multi-Page SaaS CUJ (24 journeys) | **`bloodwright-1root` (`--adaptive`)** | **8.07 s** | **178.6** | **946 MiB** | **23** |
| Multi-Page SaaS CUJ (24 journeys) | **`bloodwright-2roots` (`--adaptive`)** | **8.07 s** | **178.4** | **988 MiB** | **28** |
