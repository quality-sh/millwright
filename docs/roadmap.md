# Millwright Roadmap

## Phase 1 — Drop-In Runner, Pool, Asset Cache & Rust Scheduler (`Done`)
- Single-isolate virtual workers (`--worker-isolation=virtual`) with `thread` and `process` fallbacks.
- Pooled Chromium roots + standby untouched ephemeral contexts + automatic crash respawn.
- Strict RFC 9111 loopback HTTP asset proxy (`--asset-cache`).
- Formally verified Rust scheduler (`millwright-sched`), live 3-gate AIMD admission controller (`--adaptive`), and dynamic cross-runner work-stealing coordinator (`millwright coord`).
- Playwright v1.62.1 conformance parity (`3 × 15/15`), 4 ratified defect fixes, Tier-1/Tier-2 security hardening, and npm prebuilt binary staging.

## Phase 2 — Zero-Fork Stock-Chromium Engine Optimizations (`Done`)
- **Lazy-Paint Mode (`--lazy-paint`):** Serialized, damage-adaptive `HeadlessExperimental.beginFrame({ noDisplayUpdates: true })` on stock `chrome-headless-shell` with on-demand display updates for screenshots, screencasts, and PDFs (bit-for-bit PNG parity).
- **Bytecode-Cache Mode (`--v8-code-cache`):** Slot-scoped `/dev/shm` persistent profiles preserving native Chromium `Code Cache/js/` bytecode across sequential tests with full CDP/Playwright state wipe between tests.

## Phase 3 — Breaking the Renderer, Clock & Transport Ceilings (`Next`)
- **3A. Zero-Fork Single-Renderer Multi-Test Packing (`zygote-and-cow-snapshots.md`):** Pack concurrent tests into a small fixed pool of warm Chromium Renderer processes (attacking the 61–66% Renderer PSS + per-test renderer spawn cost measured at 48–64 workers) using synthetic per-test origin partitioning through Millwright's loopback proxy.
- **3B. Opt-In Deterministic Clock Acceleration (`--timewarp`):** Fast-forward idle JS timers, debounces, and CSS transitions/animations deterministically via opt-in flag when tests wait on client-side time rather than backend I/O.
- **3C. Fleet & Transport Scaling:** Native Rust CDP transport evaluation (removing Node single-thread CDP/JSON overhead at 64+ tabs) and Firecracker microVM CoW snapshots for bare-metal KVM fleets.

## Phase 4 — Workload Profiles & Suite Profiler (`Last`)
- **Named Profiles (`--profile=<name>`):** Thin, overridable CLI flag presets (`balanced`, `io-dense`, `spa-heavy`, `compat`) tailored to different suite workload shapes once core modes are built.
- **Workload Profiler (`millwright profile`):** Runs a suite or sample with lightweight instrumentation to measure I/O-vs-CPU ratio, cacheable JS/CSS volume, per-worker PSS breakdown, and test duration skew, then recommends a profile and concurrency settings.
