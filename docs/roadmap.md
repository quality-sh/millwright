# Millwright Roadmap

## Phase 1 — Drop-In Runner, Pool, Asset Cache & Rust Scheduler (`Done`)
- Single-isolate virtual workers (`--worker-isolation=virtual`) with `thread` and `process` fallbacks.
- Pooled Chromium roots + standby untouched ephemeral contexts + automatic crash respawn.
- Strict RFC 9111 loopback HTTP asset proxy (`--asset-cache`).
- Model-checked Rust scheduler (`millwright-sched`, bounded BFS + 2,500-seed DST), live 3-gate AIMD admission controller (`--adaptive`), and dynamic cross-runner work-stealing coordinator (`millwright coord`).
- Playwright v1.62.1 conformance parity (`3 × 15/15`), 4 ratified defect fixes, Tier-1/Tier-2 security hardening, and npm prebuilt binary staging.

## Phase 2 — Zero-Fork Stock-Chromium Engine Optimizations (`Done`)
- **Lazy-Paint Mode (`--lazy-paint`):** Serialized, damage-adaptive `HeadlessExperimental.beginFrame({ noDisplayUpdates: true })` on stock `chrome-headless-shell` with on-demand display updates for screenshots, screencasts, and PDFs (bit-for-bit PNG parity).
- **Bytecode-Cache Mode (`--v8-code-cache`):** Slot-scoped `/dev/shm` persistent profiles preserving native Chromium `Code Cache/js/` bytecode across sequential tests with full CDP/Playwright state wipe between tests.

## Phase 3 — Breaking the Renderer, Clock & Transport Ceilings (`In Progress`)
- **3A. Zero-Fork Single-Renderer Multi-Test Packing (`Done`):** Shipped opt-in `--pack-renderers` + `--renderer-limit=K` using RFC 6761 synthetic per-test loopback origins rewritten transparently by Millwright's loopback proxy (scoped to trusted first-party HTTP CI apps, with automatic fallback to isolated `BrowserContext`s for incompatible options). On our synthetic 1.5s API-wait SPA fixture, reached **518.6 tests/min at 64w on 2 vCPUs** (`1,737 MiB`, `10` OS procs) and **846.1 tests/min at 192w / `512/512` pass at 256w on 4 vCPUs**.
- **3B. Opt-In Deterministic Clock Acceleration (`--timewarp` — `Done`):** Shipped `--timewarp[=factor]` (default `10×`) combining Chromium CDP `Animation.setPlaybackRate` with a lockstep monotonic JS timer/`Date`/`performance.now` scale script (respecting a 15 s watchdog ceiling so long session timers do not fire prematurely).
- **3C. Fleet & Transport Scaling (`Next`):** Native Rust CDP transport evaluation (removing Node single-thread CDP/JSON overhead at 64+ tabs) and Firecracker microVM CoW snapshots for bare-metal KVM fleets.

## Phase 4 — Config File, Workload Profiles & Suite Profiler (`Last`)
- **Project Configuration File (`millwright.config.*` / `.millwrightrc.json`):** Declarative repo-level configuration for Millwright defaults (worker isolation, browser pool, asset cache, lazy-paint, V8 code cache, renderer packing, timewarp, adaptive gates) with clean CLI flag overrides so CI workflows do not have to repeat long flag chains.
- **Named Profiles (`--profile=<name>`):** Thin, overridable CLI and config flag presets (`balanced`, `io-dense`, `spa-heavy`, `compat`) tailored to different suite workload shapes once core modes are built.
- **Workload Profiler (`millwright profile`):** Runs a suite or sample with lightweight instrumentation to measure I/O-vs-CPU ratio, cacheable JS/CSS volume, per-worker PSS breakdown, and test duration skew, then recommends a config/profile and concurrency settings.
