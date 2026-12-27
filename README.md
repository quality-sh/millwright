# Millwright

High-density, drop-in Playwright v1.62.1 CI runner targeting constrained Linux CI runners (2 vCPU / 8 GiB and 4 vCPU / 16 GiB), grounded in a [Provenance](.provenance/) living specification backtraced from pinned Microsoft Playwright v1.62.1 (`26a9e470a7b3c7822084b09fb7f13902c5f37b51`) and backed by a **model-checked Rust scheduler**, AIMD admission controller, and dynamic cross-runner work-stealing coordinator.

## Architecture

- **Single-Isolate Virtual Workers (`--worker-isolation=virtual`, default):** Runs Playwright's real `WorkerMain`, fixtures, TypeScript compilation, assertions, traces, failure screenshots, timeouts, retries, and reporters inside one Node process using `AsyncLocalStorage` (`globals`, `expectConfig`, `process.env` overlay, per-worker `process.exit()` containment, `process.chdir()` safety guard, and scoped `csiListener`/`ArtifactsRecorder`/`SnapshotRecorder` isolation) plus per-worker ESM/CJS spec isolation. Eliminates `N × ~142 MiB` duplicate Playwright/V8 bundle loading while keeping full drop-in compatibility.
- **Opt-In Stronger Isolation:** `--worker-isolation=thread` (`worker_threads.Worker` V8 isolates + pooled loopback `BrowserServer`) and `--worker-isolation=process` (OS `child_process.fork` fallback for legacy suites using `process.chdir()` or native global state).
- **Pooled Chromium Roots (`--browser-roots=auto|N`) + Warm Contexts (`--warm-contexts`):** Shares 1–2 Chromium roots directly over in-process CDP pipes with full normalized launch-option keying, crash auto-respawn, and pre-warmed untouched ephemeral `BrowserContext`s (zero state reuse across tests).
- **Strict RFC-9111 Loopback HTTP Asset Proxy (`--asset-cache`):** Zero-base64 native TCP loopback proxy (`127.0.0.1:0`) that deduplicates strictly RFC-9111 shared-cacheable (`Cache-Control: immutable` or positive `max-age`/`s-maxage`, never caching unmarked/private/`Set-Cookie`/`Vary: Cookie` responses) static assets across isolated contexts, tunnels HTTPS `CONNECT` untouched (zero TLS MITM), and yields cleanly to `page.route()`.
- **Zero-Fork Stock-Chromium Lazy Paint (`--lazy-paint`):** Drives stock `chrome-headless-shell` with `--enable-begin-frame-control` + `--run-all-compositor-stages-before-draw` and per-browser serialized, damage-adaptive `HeadlessExperimental.beginFrame({ noDisplayUpdates: true })`, cutting >90% of Skia tile rasterization and 100% of `SoftwareRenderer::DoDrawQuad` during test interactions while turning full display paint on automatically for screenshots, screencasts, and PDFs (bit-for-bit PNG parity).
- **Experimental HTTPS caching (`--asset-cache`):** Set `MILLWRIGHT_HTTPS_CACHE_ORIGIN=https://your-test-host` (exact origin, no trailing slash; requires OpenSSL 3) to share immutable static HTTPS assets across fresh contexts or V8 slots. The proxy terminates TLS only for that origin, pins its ephemeral CA in Chromium, and verifies upstream certificates. Other HTTPS origins tunnel normally.
- **Experimental V8 slots (`--v8-code-cache`, `spa-heavy`):** Keeps a Chromium process per slot. A loopback proxy answers reset POSTs locally to evict mutable responses while preserving immutable static assets and native bytecode. Tunneled HTTPS causes profile retirement. The `v8cc-preseed` benchmark sets `MILLWRIGHT_V8_PRESEED_URL` to load the entry page twice, close the seed browser, then copy only its HTTP and JS caches into new profiles. Warmup counts toward run time.
  `--v8-code-cache` prewarms matching profiles and sets a soft renderer limit of one per profile. The proxy preserves document cache headers and invalidates mutable URLs, including entry documents, between tests with local POST/204 exchanges.
- **Renderer packing (`--pack-renderers --renderer-limit=K`, opt-in):** Trusted first-party HTTP and HTTPS tests share a Chromium `BrowserContext` and a small pool of renderers. Each test gets a distinct loopback hostname per origin (`t<id>-o<n>.localhost` in page JavaScript). Playwright reports the original URL. Tests with tracing, video, storage state, or custom context headers or permissions use native contexts.
  Packing requires OpenSSL 3 on PATH. For HTTPS aliases Chromium pins a temporary local CA, and the proxy verifies the upstream certificate using Node's trust store. HTTPS uses rewrite mode for Host, Origin, Referer and same-origin redirects, strips cookie domains, and limits shared caching to eligible immutable assets with `--asset-cache`. Other CONNECT requests stay encrypted end to end.
- **Opt-In Clock & Animation Acceleration (`--timewarp[=N]`):** Scales client-side JS timers (up to a 15 s watchdog cap), virtual `Date`/`performance` clocks, and Chromium CDP `Animation.setPlaybackRate` by `N×` (default `10×`) in lockstep so debounces and CSS transitions (`transitionend`/`animationend`) complete faster without breaking long watchdogs or requiring a browser fork.
- **Model-Checked Rust Scheduler, AIMD & Dynamic Cross-Runner Work-Stealing ([`crates/millwright-scheduler`](crates/millwright-scheduler/)):**
  - Single zero-dependency Rust binary (`millwright-sched`, packaged via npm `optionalDependencies` `@millwright/sched-*`).
  - Core scheduler checked by exhaustive bounded BFS (**33,813 states / 37,626 edges**, **0 violations** across 12 safety invariants), mutation testing (**8/8 single-fault mutants caught**), and **2,000-seed DST** (`68,409` steps, `7,736` rejected stale completions).
  - Live NDJSON AIMD 3-gate admission controller (`--adaptive` / `--sched-verify`) reading Linux cgroup v2 memory pressure + rolling p95 latency.
  - Dynamic cross-runner work-stealing HTTP coordinator (`millwright coord`, tested by **500-seed DST**) with Longest-Processing-Time-First (LPT) EMA timing history, monotonic `lease_id` fencing, automatic crash reclaim, Bearer token auth, and global `--max-failures` fast-stop.
  - Unchecked draft Lean 4 specification in [`formal/lean/MillwrightScheduler.lean`](formal/lean/MillwrightScheduler.lean) (not yet CI-checked).
- **Documented Improvements (Ratified in Provenance):**
  - Fixes 4 Playwright v1.62.1 runtime defects (`trial: true` with `force: true` & `dragAndDrop`, `expectTypes` null + `toHaveURL(predicate)` validation, `expect.poll(...).toBeOK()`, `test.skip()` in `afterEach`/`afterAll` recording failure).
  - Applies 25 Tier-1 drop-in-safe security protections by default (loopback SOCKS5 + launch-error cleanup, `GET /json` hiding `wsPath`, removing `PWTEST_UNDER_TEST` remote RCE bypass, host:port CSWSH origin validation, `createTempFiles` `..` rejection, `0700` artifacts dirs) and offers `--strict-isolation` for locally launched browsers. This flag rejects browser contexts with `ignoreHTTPSErrors: true` or nonempty `clientCertificates` (Playwright’s certificate proxy requires a TLS verification bypass). It does not enforce policy on external browser servers.
  - Cleans leaked permissions, geolocation, context `extraHTTPHeaders`, and offline state when explicit `reuseContext` is used.

## Quick Start

```bash
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install
npm run build
npm run build:rust

# Drop-in test execution
npx millwright test
npx millwright --adaptive --asset-cache --browser-roots=2 test
npx millwright --lazy-paint test
npx millwright --pack-renderers --asset-cache --lazy-paint test
npx millwright --timewarp=10 test
npx millwright --fast-headless test
npx millwright --worker-isolation=process test

# Compare modes on a deterministic slice of a trusted Chromium suite
npx millwright profile --autotune --sample-tests=12 --sample-workers=4 -- --project=chromium
npx millwright profile --autotune --json --write-config -- --project=chromium

# Dynamic cross-runner work-stealing (replaces static --shard=i/N)
npx millwright coord --bind 0.0.0.0:7700 --auth-token "$TOKEN" --history-file .mw-history.json
npx millwright --coordinator-url=http://coord:7700 --run-id="$GITHUB_RUN_ID" --auth-token="$TOKEN" test --reporter=blob

# Verify everything
npm run test:rust
npm run test:conformance
npm run stage:npm-binary
```

`--pack-renderers` defaults to one Node host and a soft renderer limit of 8
on 4 or more effective CPUs, or 4 otherwise. `--renderer-limit` overrides
this budget. Set `MILLWRIGHT_UPSTREAM_H2=1` to opt into HTTP/2 for eligible
HTTPS proxy requests. The default upstream transport is HTTP/1.1.

`profile --autotune` runs the same 12 tests by default, once in each direction
through the candidate list: fresh contexts, strict V8 slots, packed renderers
with shared immutable modules (`--pack-v8cc`), and two Node hosts on ≥4 CPUs.
It ignores existing Millwright settings for the probes. Use Playwright file,
project or grep filters after `--`. Tests and setup must tolerate repeated runs.

The table ranks passing modes by measured tests/min including startup. A failure,
skip, changed test list, OOM kill, missing Linux PSS measurement, or sampled peak
above 65% of the runner memory budget disqualifies a mode. The slower round's
p95 must be at most twice the default's (or the first qualifying fallback's).
If none qualify the command exits nonzero without writing a config. Otherwise
`--write-config` writes `millwright.config.json`; use the printed worker count
with `millwright test`. Validate the winner on the full suite before adoption.

Millwright enables the Node stack and channel fast paths, paced pooled Chromium
startup, and Chromium lifecycle and V8 optimizations by default. To compare
against the previous behavior, run `MILLWRIGHT_MEGA_STACK=0 npx millwright test`.
CPU and protocol sweeps use that baseline and enable only the selected
optimizations. Use `mega-stack` for the combined treatment.

## Real GitHub Actions `ubuntu-latest` Benchmark Results

Measured on hosted GitHub Actions `ubuntu-latest` (`4 vCPU / 16 GiB`, 2-vCPU runs pinned via `taskset -c 0,1`, Chrome headless shell, whole-process-tree PSS, 2 reps per arm, 100% pass rate — [Run 51848758961](https://github.com/quality-sh/millwright/actions/runs/51848758961)):

| Workload & Runner Profile | Arm | Workers | Median Time | Completions/min | Median Peak PSS | Peak OS Procs | Origin Asset Fetches |
|---|---|---:|---:|---:|---:|---:|---:|
| Enterprise SPA (48 journeys, **2 vCPU**) | `stock` | 16 | 35.96 s | 80.1 | 4,636 MiB | 193 | 144 |
| Enterprise SPA (48 journeys, **2 vCPU**) | `stock` (fastest) | 4 | 30.40 s | 94.8 | 1,508 MiB | 49 | 144 |
| Enterprise SPA (48 journeys, **2 vCPU**) | **`millwright-cached-1root`** | 16 | **26.77 s** | **107.5** | **1,548 MiB** | 74 | **3** |
| Enterprise SPA (48 journeys, **2 vCPU**) | **`millwright-cached-1root`** | 24 | **26.43 s** | **109.0** | **1,994 MiB** | 106 | **3** |
| Enterprise SPA (48 journeys, **4 vCPU**) | `stock` | 16 | 20.00 s | 144.0 | 4,310 MiB | 193 | 144 |
| Enterprise SPA (48 journeys, **4 vCPU**) | **`millwright-cached-2roots`** | 16 | **19.09 s** | **150.9** | **1,734 MiB** | 69 | **3** |
| Enterprise SPA (48 journeys, **4 vCPU**) | **`millwright-cached-2roots`** | 24 | **19.05 s** | **151.2** | **2,196 MiB** | 100 | **3** |
| Synthetic Light (48 tests, **2 vCPU**) | `stock` | 16 | 27.16 s | 106.0 | 4,558 MiB | 194 | — |
| Synthetic Light (48 tests, **2 vCPU**) | **`millwright-1root`** | 16 | **16.58 s** | **173.7** | **1,445 MiB** | **62** | — |
