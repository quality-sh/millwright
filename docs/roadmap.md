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

## Phase 3 — Workload Profiles & Suite Profiler (`Planned`)
- **Named Profiles (`--profile=<name>`):** Thin, overridable CLI flag presets (`balanced`, `io-dense`, `spa-heavy`, `compat`) tailored to different suite workload shapes instead of hardcoded one-size-fits-all limits.
- **Workload Profiler (`millwright profile`):** Runs a suite or sample with lightweight instrumentation to measure I/O-vs-CPU ratio, cacheable JS/CSS volume, per-worker PSS breakdown, and test duration skew, then recommends a profile and concurrency settings.

## Phase 4 — Exploratory / Infrastructure-Level Research (`Backlog`)
- Opt-in `--timewarp` deterministic clock acceleration (see `docs/research/chromium-spikes/`).
- Firecracker microVM / CoW browser snapshots for fleet-scale cold-start elimination.
- Native Rust CDP transport evaluation.
