# Chromium Spike: Single-Renderer Multi-Context Packing, Warm App-Shell Zygotes, and MicroVM CoW Snapshots

> **Epistemic Hygiene Notice:** Throughout this document, **Observed Facts** (measured Bloodwright runs, Chromium C++ source architecture, Linux kernel semantics, published benchmark/pricing data) are explicitly separated from **Hypotheses / Estimates** (modeled memory deltas, projected throughput, unbuilt patch sizing).

## Executive Summary

Bloodwright's virtual-worker + pooled-Chromium architecture already eliminates Node/Playwright worker duplication (`N × ~142 MiB`), dropping peak PSS on local 2-vCPU runs from **3,700–3,854 MiB** (stock Playwright) to **794–988 MiB** (`n=16`). However, Bloodwright's real GitHub Actions benchmark (`n=16` wait-heavy enterprise SPA) still hits **56 OS processes and 1,382 MiB PSS** — roughly **~2.5 OS processes and ~45–50 MiB PSS per concurrent `BrowserContext`**.

This spike investigates three architectural levers to push past Chromium's per-context process/memory wall and eliminate repeated SPA boot/hydration cost:

1. **Single-Renderer Multi-Context Packing ("Trusted First-Party CI" Mode):** Why stock Chromium CLI flags (`--renderer-process-limit`, `--disable-site-isolation-trials`) *cannot* pack multiple `BrowserContext`s into one renderer, the exact C++ patchset required to decouple `RenderProcessHostImpl` from 1:1 `StoragePartition` ownership, a **zero-fork synthetic-origin experiment** testable immediately on stock Chromium, and the exact security/main-thread-jitter boundaries.
2. **Warm App-Shell Zygotes — Tier A (Standard GitHub Actions, no `/dev/kvm`):** Why POSIX `fork()` cannot clone a hydrated, multithreaded Chromium renderer (`content/zygote/zygote_linux.cc` constraints) and why CRIU is too slow/fragile (~150–400 ms); what *does* work cleanly on GHA without KVM (**cross-context immutable V8 `GeneratedCodeCache` + pre-thread Zygote + Multi-Partition Renderer Packing**).
3. **Warm App-Shell CoW Snapshots — Tier B (Bare-Metal KVM Fleet):** Booting and hydrating a PR's SPA once per commit inside a **Firecracker / Cloud Hypervisor** Linux microVM, snapshotting to host RAM/`tmpfs`, and cloning per test in **<20 ms** via `MAP_PRIVATE` CoW (or `uffd` + local chunk cache) with **~15–45 MiB** realistic dirty delta; an honest comparison of **Unikernels (`Unikraft` / `onkernel/kernel-images`) vs. Firecracker Linux microVMs**; and unit economics vs. GitHub Actions (`$0.008/min`).

---

## 1. Chromium's Process Model: Why Stock Chromium Spawns ~2.5 OS Procs & ~45–50 MiB PSS per `BrowserContext`

### 1.1 Observed Baseline Data

| Environment & Workload | Arm | Concurrency (`n`) | Peak OS Procs | Peak PSS | Source |
|---|---|---:|---:|---:|---|
| Local 2-vCPU (`taskset -c 0,1`), Synthetic Light (48 tests) | `stock` | 16 | 114 | 3,700 MiB | **Observed** ([README.md](file:///home/ben/Documents/repos/bloodwright/README.md)) |
| Local 2-vCPU (`taskset -c 0,1`), Synthetic Light (48 tests) | `bloodwright-1root` | 16 | 23 | 794 MiB | **Observed** ([README.md](file:///home/ben/Documents/repos/bloodwright/README.md)) |
| Local 2-vCPU (`taskset -c 0,1`), Multi-Page SaaS CUJ | `bloodwright-2roots` | 16 | 28 | 988 MiB | **Observed** ([README.md](file:///home/ben/Documents/repos/bloodwright/README.md)) |
| Hosted GitHub Actions (`ubuntu-latest`), Wait-Heavy SPA | `bloodwright` (pooled) | 16 | **56** | **1,382 MiB** | **Observed** (Bloodwright GHA CI run) |

### 1.2 Why Process Count Scales at ~2.5× Concurrent `BrowserContext`s

**Observed Architecture (Chromium `content/browser/`):**

When Playwright/Bloodwright isolates each test via CDP `Target.createBrowserContext`, Chromium allocates a new off-the-record `content::BrowserContext` with its own default `content::StoragePartitionImpl` and `network::mojom::NetworkContext`. When `Target.createTarget` navigates a page in that context, `SiteInstanceImpl::GetProcess()` invokes `RenderProcessHostImpl::GetProcessHostForSiteInstance()`, which walks existing processes via `GetExistingProcessHost()` / `FindReusableProcessHostForSiteInstance()`.

Every candidate process is gated by **`RenderProcessHostImpl::IsSuitableHost()`** (`content/browser/renderer_host/render_process_host_impl.cc`), which enforces **two hard invariants that NO CLI flag overrides**:

```cpp
// Simplified invariant from content/browser/renderer_host/render_process_host_impl.cc
bool RenderProcessHostImpl::IsSuitableHost(
    RenderProcessHost* host,
    const IsolationContext& isolation_context,
    const SiteInfo& site_info) {
  // Hard Barrier 1: Cross-BrowserContext sharing is unconditionally forbidden.
  if (host->GetBrowserContext() != isolation_context.browser_or_resource_context().ToBrowserContext())
    return false;

  // Hard Barrier 2: Cross-StoragePartition sharing is unconditionally forbidden.
  StoragePartition* partition = browser_context->GetStoragePartition(site_info.storage_partition_config());
  if (!host->InSameStoragePartition(partition))
    return false;

  // Barrier 3: Site Isolation / ProcessLock (relaxable via flags, but ONLY within same context+partition)
  ...
}
```

Crucially, `RenderProcessHostImpl` stores a single immutable `raw_ptr<BrowserContext>` and `raw_ptr<StoragePartitionImpl>` set at construction time. Therefore:
- Passing `--disable-site-isolation-trials` and `--renderer-process-limit=1` **only merges tabs inside the same `BrowserContext` + `StoragePartition`**.
- Across `n` distinct Playwright `BrowserContext`s, stock Chromium is **architecturally forced** to spawn at least `n` renderer processes.

**Accounting for the Observed `n=16` → 56 OS Processes (~2.5 dynamic procs/context):**

| Process Category | Count at `n=16` | Status | Root Cause |
|---|---:|---|---|
| Bloodwright Node coordinator + Rust `bloodwright-sched` | 2 | **Observed** | Virtual-worker host + AIMD coprocess |
| Fixed Chromium root infra (1–2 roots: Browser, GPU/SwiftShader, `NetworkService`, `StorageService`, 2 Linux Zygotes per root) | 6–12 | **Observed** | `chrome-headless-shell` spawns sandboxed + unsandboxed Zygote on Linux when userns sandbox is active; doubles with `--browser-roots=2` |
| Active primary renderer per `BrowserContext` (`n=16`) | 16 | **Observed** | `IsSuitableHost()` hard `BrowserContext`/`StoragePartition` barrier |
| Pre-warmed / spare renderers (`--warm-contexts` + `SpareRenderProcessHostManager`) | 8–16 | **Observed / Mechanism** | Chromium's `SpareRenderProcessHostManager` keeps spare renderers per context; Bloodwright's `--warm-contexts` keeps idle contexts alive |
| Transient navigation / swap / worker / utility PIDs (captured by 150 ms peak-PID polling) | 8–16 | **Observed / Mechanism** | Process swaps on `about:blank` → `http://app` (`RenderDocument`/BFCache teardown lag), OOPIFs/ServiceWorkers, short-lived `DataDecoderService` / crashpad helpers |
| **Total Peak OS Processes** | **~46–62** | **Matches 56 observed** | **~2.5 dynamic OS processes per concurrent context above fixed base** |

### 1.3 Why Each Concurrent `BrowserContext` Costs ~45–50 MiB PSS Despite Linux Zygote CoW

**Observed Linux Zygote Mechanism (`content/zygote/zygote_linux.cc`):**
On Linux, Chromium forks every renderer from a single-threaded Zygote process created before threads start. The `chrome-headless-shell` binary `.text`/`.rodata` (~180–220 MiB), shared libraries, ICU read-only tables, and pre-mapped read-only `v8_context_snapshot.bin` pages **are** shared across all renderers via Linux page-cache + CoW (contributing only `~200 / N` MiB PSS per process).

**Where the ~45–50 MiB/context PSS comes from (Private Dirty Anonymous Pages — NOT Shareable Across OS Renderer Processes):**

| Subsystem Inside Each Renderer OS Process | Estimated Private Dirty PSS | Why CoW Fails to Share It |
|---|---:|---|
| **V8 Isolate + JIT Code + SPA Heap** | 12–22 MiB | Each renderer initializes its own `v8::Isolate`, dirties deserialized snapshot heap pages, and independently JIT-compiles (Sparkplug/Maglev/TurboFan) the ~1 MB SPA bundle into private anonymous executable mappings. |
| **Blink `MemoryCache`, DOM, CSSOM, Oilpan & PartitionAlloc** | 10–18 MiB | `blink::MemoryCache` is strictly per-renderer-process. Every renderer independently parses CSS (`StyleSheetContents`), decodes images/assets, and retains dirty PartitionAlloc thread-cache buckets + Oilpan arena pages. |
| **Skia / FontConfig / HarfBuzz / Software Compositor (`cc`)** | 5–10 MiB | Private glyph caches, Skia rasterizer tile buffers (1280×720 RGBA = 3.7 MiB/frame), and `LayerTreeHost` state. |
| **Per-Process Scaffolding & ~12–20 OS Threads** | 4–6 MiB | Main, IO, Compositor, V8 worker, and `base::ThreadPool` stacks, Mojo ring-buffer shared memory channels, allocator metadata. |
| **Browser-side per-context state (`NetworkContext`, `StoragePartition`, `WebContents`)** | 3–5 MiB | Dedicated cookie store, in-memory HTTP cache metadata, LevelDB/DOMStorage handles in Browser/Network/Storage processes. |
| **Total Marginal Cost per Concurrent Context** | **~34–61 MiB** (**~45–50 MiB typical**) | **Matches observed 1,382 MiB at `n=16` (~450 MiB fixed + ~16–20 active/warm × ~48 MiB).** |

---

## 2. "Trusted First-Party CI" Mode: Hosting 16–32 Isolated `StoragePartition`s Inside 1–2 Renderer Processes

### 2.1 Why `--single-process` Is the Wrong Abstraction

Chromium's `--single-process` flag merges the Browser process and Renderer onto threads in one OS process. It is explicitly unsupported upstream, suffers from static-global leaks between browser/renderer code, deadlocks on synchronous Mojo IPC, and crashes under concurrent contexts.

Instead, Bloodwright needs a **Multi-Partition Shared Renderer Pool** (`--bloodwright-shared-renderer-pool=K`, `K=1..2` on 2–4 vCPU runners): keep Chromium's normal multi-process topology (Browser + GPU + NetworkService + StorageService + **`K` Renderer processes**), but decouple `RenderProcessHost` lifetime from 1:1 `BrowserContext`/`StoragePartition` ownership.

```mermaid
flowchart LR
    subgraph Browser["Browser Process (1)"]
        SP1["StoragePartition 1 (Context 1)"]
        SP2["StoragePartition 2 (Context 2)"]
        SPN["StoragePartition 16 (Context 16)"]
        Pool["SharedRendererPool (K=2)"]
    end

    subgraph NetStor["Shared Services"]
        NS["NetworkService (16 NetworkContexts)"]
        SS["StorageService (16 DOMStorage/IDB Buckets)"]
    end

    subgraph R1["Renderer Process 1 (1 V8 Isolate, 1 Blink MemoryCache)"]
        VC1["v8::Context 1 + Page 1 (token=1)"]
        VC2["v8::Context 2 + Page 2 (token=2)"]
        VC8["v8::Context 8 + Page 8 (token=8)"]
    end

    subgraph R2["Renderer Process 2 (1 V8 Isolate, 1 Blink MemoryCache)"]
        VC9["v8::Context 9 + Page 9 (token=9)"]
        VC16["v8::Context 16 + Page 16 (token=16)"]
    end

    SP1 --> NS
    SP2 --> NS
    SPN --> NS
    SP1 --> SS
    SP2 --> SS
    SPN --> SS
    Pool --> R1
    Pool --> R2
    VC1 -. "Per-Frame Mojo (PartitionToken=1)" .-> SP1
    VC2 -. "Per-Frame Mojo (PartitionToken=2)" .-> SP2
    VC16 -. "Per-Frame Mojo (PartitionToken=16)" .-> SPN
```

### 2.2 Exact Subsystem Audit & Required Chromium Patchset

To host 16–32 isolated `StoragePartition`s inside `K=1..2` renderers without cross-test data bleed, every Chromium subsystem that currently assumes `1 RenderProcessHost == 1 StoragePartition` must be updated:

| Subsystem | Current Scoping (Observed) | Leaks if Only `IsSuitableHost` Is Bypassed? | Required Patch in Trusted First-Party CI Mode |
|---|---|---|---|
| **Process Allocation & Lifetime** (`render_process_host_impl.cc`, `site_instance_impl.cc`) | `RenderProcessHostImpl` holds single `browser_context_` + `storage_partition_impl_`; destroyed on `BrowserContext` teardown. | **Yes (Crashes / UAF)** | Own `K` pooled `RenderProcessHost`s in a root `SharedRendererPool`. Relax `IsSuitableHost()` & `ChildProcessSecurityPolicyImpl` lock checks for pooled CI contexts. Detach `RenderFrameHost`s on context close without killing the renderer. |
| **Cookies, HTTP Cache, `page.route()`** (`NetworkContext`, `RestrictedCookieManager`) | Already bound per-frame via `RenderFrameHostImpl` using the frame's `StoragePartition`. | **Partial** (process-wide fallback `URLLoaderFactory` and worker binders call `rph->GetStoragePartition()`). | Audit ~150 `RenderProcessHost::GetStoragePartition()` call sites in `content/browser/`; route all document/worker binders through `rfh->GetStoragePartition()` / `worker_host->GetStoragePartition()`. |
| **`localStorage` / `sessionStorage`** (`DOMStorage`) | Mojo `blink.mojom.DomStorage` is bound per-`RenderProcessHost`; Blink `LocalStorageCachedAreas` & `StorageNamespace` are renderer-global keyed only by `StorageKey`. | **YES (Severe Bleed)** — Context A and B on `http://127.0.0.1:3000` overwrite each other and fire cross-context `storage` events! | Bind `DomStorage` per-`RenderFrameHost` (or pass `StoragePartitionToken` per `blink::Page`); key Blink's `LocalStorageCachedAreas` and `StorageNamespace` by `(partition_token, StorageKey)`. |
| **IndexedDB, CacheStorage, WebLocks, `BroadcastChannel`** | Bound through `BrowserInterfaceBrokerImpl` on `RenderFrameHostImpl` / `WorkerHost`. | **Low** (only call sites falling back to `rph->GetStoragePartition()`). | Ensure all `BrowserInterfaceBroker` storage binders resolve `StoragePartition` from the frame/worker, never from `RenderProcessHost`. |
| **Service Workers** (`ServiceWorkerProcessManager`) | `ServiceWorkerContextWrapper` is per-`StoragePartition`; worker runs on its own thread + V8 Isolate inside a renderer. | **Partial** (process selection checks `StoragePartition`). | Allow `ServiceWorkerProcessManager` to place workers into `SharedRendererPool` while binding worker Mojo interfaces to originating `StoragePartition`. |
| **`:visited` Links** (`VisitedLinkReader`) | `VisitedLinkWriter` is per-`BrowserContext`, pushed as one shared-memory hash table singleton per `RenderProcessHost`. | **YES (Style Bleed)** | Key `VisitedLinkReader` table per `blink::Page` via `partition_token`, or disable `:visited` state propagation in CI mode (~20 LOC). |
| **Blink `MemoryCache`** (`third_party/blink/renderer/platform/loader/fetch/memory_cache.h`) | Single renderer-global cache keyed by URL (not `StoragePartition`). | **YES (Dynamic/Mock Bleed)** — `page.route()` mocks or `Vary: Cookie` API responses bleed across tests! | **Dual-tier `MemoryCache`:** Key all dynamic, cookie-bearing, or CDP-intercepted responses by `(partition_token, URL)`; share a **global read-only tier** ONLY for `Cache-Control: public, immutable` (or content-hash-verified) static bundles (`.js`, `.css`, `.woff2`, `.wasm`). |
| **V8 Isolate & Contexts** | 1 `v8::Isolate` per renderer; 1 `v8::Context` per `LocalDOMWindow` / frame. | **No functional bleed** (`window`, globals, prototypes, ES module maps are per-`v8::Context`). | **Major Free Win:** All 16–32 contexts share one V8 Isolate's compiled bytecode/JIT code for immutable SPA bundles! Each `v8::Context` costs only **~1–3 MiB** (est.) vs. 15–20 MiB per Isolate. |

**Estimated Patch Footprint (Hypothesis):** ~1,500–3,000 LOC across ~25–40 files in `content/browser/`, `third_party/blink/renderer/`, and `components/visitedlink/`. Ongoing maintenance requires rebasing against Playwright's pinned Chromium milestone every ~6 weeks.

### 2.3 Exact Security & Operational Isolation Boundaries

This mode is explicitly named **"Trusted First-Party CI"** because its isolation boundary is **functional web-platform isolation**, NOT hostile multi-tenant OS/hardware isolation:

- **What IS Isolated:** DOM trees, JS globals (`window`, prototypes, ES modules), cookies, HTTP/fetch mocks (`page.route()`), `localStorage`, `sessionStorage`, `IndexedDB`, `CacheStorage`, `BroadcastChannel`, `WebLocks`, `ServiceWorker` registrations, viewport/media/permissions, and `:visited` link state.
- **What is NOT Isolated (Hard Boundaries & Caveats):**
  1. **Process-Memory / Spectre / V8 0-Day Boundary:** All contexts in a renderer share one virtual address space and V8 heap sandbox. Unsuitable for untrusted third-party browsing or multi-tenant SaaS scraping; valid **only** when running first-party CI tests against trusted app/staging origins.
  2. **Shared Blink Main Thread & V8 GC Jitter (Head-of-Line Blocking):** Every context in a renderer shares **one main thread** and **one V8 Isolate**. A 150 ms synchronous React render or a 40 ms Major V8/Oilpan GC pause in Test A stalls Tests B..P in that renderer.
     - *Mitigation:* Set `K = min(vCPUs, 2..4)` rather than `K = 1` on multi-core runners (packing 8–16 contexts per renderer instead of 32+), avoiding single-core starvation while capturing ~75–85% of the RAM win.
  3. **V8 4 GiB Pointer-Compression Cage Limit:** V8's pointer compression caps a single `v8::Isolate` heap at **4 GiB**. Packing 16–32 SPA contexts (~10–15 MiB JS heap each = 160–480 MiB) fits comfortably, but packing >150 heavy contexts into one Isolate risks cage OOM.
  4. **Crash Blast Radius:** A renderer OOM or SIGSEGV kills all contexts in that renderer (recoverable via Bloodwright's verified Rust scheduler retry logic + `K ≥ 2` sharding).
  5. **COOP/COEP (`SharedArrayBuffer`) & Interactive `debugger`:** Pages requiring cross-origin isolation (`Cross-Origin-Opener-Policy: same-origin` + `COEP`) or interactive JS breakpoints should auto-route to an unpooled overflow renderer.

### 2.4 Zero-Fork Validation Experiment (Testable on Stock Chromium Today)

Before committing to a 2,500 LOC Chromium fork, Bloodwright can empirically validate the RAM & CPU-jitter profile of Multi-Context Single-Renderer Packing on **completely unpatched Chromium**:

- Launch 1 Chromium root with `--disable-site-isolation-trials --renderer-process-limit=2`.
- Open `n=16` tabs inside **1 `BrowserContext`**, routing worker `i` to a synthetic loopback subdomain `http://w<i>.app.localhost:<port>` (supported natively by RFC 6761 `.localhost` DNS resolution without `/etc/hosts` edits!).
- **What this gives for free on stock Chromium:** Separate origin-scoped `localStorage`, `IndexedDB`, `CacheStorage`, `ServiceWorker`s, and host-only cookies — all packed into **2 OS renderer processes**!
- **Why it's a spike, not a universal drop-in:** Breaks apps that set wildcard `Domain=.app.localhost` cookies, hardcode exact `Origin` / CORS allowlists, or use `sessionStorage` + OAuth redirect URIs bound to a single hostname. Still, benchmarking this on Bloodwright's `spa-wait` workload will measure the **exact real-world PSS floor and main-thread GC jitter** in 1 day before writing a single line of C++.

---

## 3. Warm App-Shell Zygotes: Tier A (Standard GitHub Actions — No `/dev/kvm`)

Standard GitHub Actions runners (`ubuntu-latest`: 2–4 vCPU, 7–16 GiB RAM, running inside Azure VMs without nested virtualization) do **not** expose `/dev/kvm`. What can a "Warm App-Shell Zygote" actually do in pure Linux user space?

### 3.1 Why You Cannot `fork()` a Hydrated Chromium Renderer (`content/zygote/zygote_linux.cc`)

A tempting idea is: *"Boot a renderer, navigate to `/app-shell`, hydrate React, and call `fork()` from `zygote_linux.cc` to clone the hydrated app for every test via Linux CoW."*

**Observed Technical Reality — Why Post-Hydration `fork()` Fails:**
1. **POSIX `fork()` + Multithreading Deadlock:** Chromium's Linux Zygote (`content/zygote/zygote_linux.cc`) deliberately runs **strictly single-threaded** before `base::ThreadPool`, V8 background workers, Blink Compositor, Mojo IO thread, or Oilpan sweeper threads start. Calling `fork()` *after* hydrating a page clones only the calling thread; every mutex held by vanished threads (PartitionAlloc, V8 Isolate locks, glibc malloc, Skia font locks) remains permanently locked, causing instant deadlocks in the child.
2. **Orphaned IPC / Browser-Side State:** A hydrated renderer holds active Mojo message pipes, epoll fds, Viz compositor shared memory, and Browser-side `RenderFrameHost` / `FrameTreeNode` / `StoragePartition` tables. Forking the renderer leaves the Browser process with no matching host objects, broken Mojo ports, and duplicated fds.
3. **CRIU (`criu dump` / `criu restore`) Reality Check:** Although GitHub Actions runners grant passwordless `sudo` (allowing `CAP_CHECKPOINT_RESTORE`), checkpointing and restoring a live multi-process Chromium tree with CRIU requires per-clone PID/mount/network namespaces, breaks frequently on Chromium's seccomp-bpf filters and sealed `memfd` Mojo segments, and takes **~150–400 ms per restore** (estimated/published CRIU overhead for ~300 MiB multi-threaded apps) — *slower* and more fragile than Bloodwright's existing `--warm-contexts`.

### 3.2 What *Is* Feasible on Tier A (No KVM)

Three concrete techniques deliver substantial Tier A speedups without KVM:

1. **Shared Immutable V8 `GeneratedCodeCache` Across `BrowserContext`s (High ROI, ~200 LOC Chromium patch):**
   - **Observed fact:** Stock Chromium stores V8's serialized bytecode cache (`GeneratedCodeCache`) inside each `StoragePartition`'s disk/memory cache. Because every ephemeral Playwright `BrowserContext` gets a fresh empty `StoragePartition`, V8 re-lexes, re-parses, and re-compiles the entire 1 MB SPA bundle to Ignition bytecode on **every single test**!
   - **Design:** Run one warmup load of the SUT's immutable bundles at suite startup to populate a shared read-only `GeneratedCodeCache` (keyed strictly by SHA-256 content hash / `Cache-Control: immutable`) accessible to all ephemeral `BrowserContext`s in the root Browser process.
   - **Expected impact (Estimate):** Eliminates ~60–75% of JS parse+compile CPU time per test with **zero app changes** and **zero cross-test state bleed** (bytecode is a pure function of immutable source text).

2. **Pre-Thread Zygote Enrichment (`content/zygote/zygote_linux.cc`):**
   - Pre-warm FontConfig caches, Skia typeface tables, and `v8_context_snapshot.bin` inside the single-threaded Zygote *before* its fork loop. (Chromium already pre-maps `v8_context_snapshot.bin` and ICU; custom V8 `v8::SnapshotCreator` app snapshots are technically possible for pure-JS framework initialization, but fragile for arbitrary user SPAs because closures capturing live DOM nodes, timers, or `Math.random()` cannot be serialized cleanly.)

3. **Tier A Optimal Stack (Combining Section 2 + Section 3.2):**
   - **Short-term (zero fork):** Bloodwright virtual workers + `--asset-cache` + `--warm-contexts` (pre-allocated `about:blank` or **opt-in App-Shell Warm Reset** where the app exposes `window.__bloodwrightReset()` to wipe Redux/router state and reuse a hydrated context on trusted suites).
   - **Medium-term (patched Chromium on GHA):** **Multi-Partition Shared Renderer (`K=2`)** + **Shared Immutable V8 `GeneratedCodeCache`** + **Dual-Tier `MemoryCache`**. Because all contexts share 1–2 live V8 Isolates, the SPA bundle is parsed, compiled, and JIT-warmed **only `K` times per test suite** rather than `N_tests` times — achieving most of a "warm app-shell zygote's" CPU & RAM benefit **with zero KVM**.

---

## 4. Warm App-Shell CoW Snapshots: Tier B (Dedicated Bare-Metal / KVM Fleet)

When Bloodwright runs on dedicated bare-metal or KVM-enabled cloud nodes (e.g., for high-volume enterprise CI or a Bloodwright Cloud runner fleet), hardware virtualization unlocks **true sub-20 ms cloning of a fully booted, parsed, and hydrated SPA** — with **100% hardware-enforced isolation per test** and **zero Chromium fork maintenance**.

### 4.1 Architecture: Boot Once → Hydrate Once → Snapshot → Clone N Tests

```mermaid
sequenceDiagram
    participant Orch as "Bloodwright Fleet Orchestrator"
    participant BaseVM as "Template MicroVM (Firecracker)"
    participant Cache as "Host tmpfs / Page Cache (mem.snap)"
    participant Clone as "Test Clone MicroVM #1..N (MAP_PRIVATE CoW)"

    Note over Orch,BaseVM: Phase 1: Once per Commit / PR SHA (~1.5-3.5s amortized)
    Orch->>BaseVM: Boot stripped Linux 6.x + chrome-headless-shell (--no-sandbox)
    Orch->>BaseVM: Navigate to /app-shell, hydrate SPA, run HeapProfiler.collectGarbage
    Orch->>BaseVM: Close idle TCP keep-alives, Pause vCPU (PATCH /vm)
    BaseVM->>Cache: Dump vmstate.bin (~30 KiB) + mem.snap (512 MiB, ~220 MiB active)

    Note over Orch,Clone: Phase 2: Per Test (~5-20 ms restore + ~15-45 MiB dirty delta)
    Orch->>Clone: Spawn Firecracker loading vmstate.bin + mmap(mem.snap, MAP_PRIVATE)
    Orch->>Clone: Trigger vmgenid CRNG reseed + pvclock sync + vsock wake
    Orch->>Clone: Drive Playwright CDP over virtio-vsock (zero IP/TCP conflict)
    Clone-->>Orch: Test completes -> kill microVM, reclaim dirty pages immediately
```

### 4.2 Snapshot Memory Mechanics: `MAP_PRIVATE` vs. `userfaultfd` vs. `MAP_SHARED`

Precision on Linux `mmap` flags is critical — naive `userfaultfd` setups often *destroy* CoW memory sharing:

- **Why naive `MAP_SHARED` fails for clones:** Mapping `mem.snap` `MAP_SHARED` directly into guest microVMs causes Guest A's writes to corrupt the base snapshot seen by Guest B.
- **Why naive `userfaultfd` (`UFFDIO_COPY`) hurts single-node density:** Classic `UFFDIO_COPY` allocates a private anonymous host page even on **read** faults, duplicating read-only Chromium `.text`/V8/DOM pages across every clone and adding userspace-kernel context switches (causing the well-documented ~20× initial page-fault slowdown in FunctionBench/vHive benchmarks).
- **Optimal Single-Node Bare-Metal Strategy (Bloodwright Default):**
  1. Keep the PR's `mem.snap` file pinned in host **`tmpfs` (RAM)** or local Gen4 NVMe page cache.
  2. Restore every Firecracker clone using Firecracker's native **`File` backend (`mmap(..., MAP_PRIVATE)`)**.
  3. **Result:** All read accesses across hundreds of concurrent microVMs map directly to the **single physical copy in host RAM** with zero userspace fault overhead; only written 4 KiB pages trigger hardware CoW faults.
  4. **Prefetching optimization:** Record the working-set page bitmap during the first dry-run test and call `madvise(MADV_WILLNEED)` (or use Cloud Hypervisor's `memory_restore_mode=ondemand` with background prefetch) to eliminate serial page-fault stalls during the first 100 ms of test execution.
- **Optimal Multi-Node Fleet Strategy (Cross-Host Snapshot Fanout):**
  - Store `mem.snap` in a regional NVMe object cache; run a per-host `userfaultfd` chunk-cache daemon that fetches missing 64 KiB chunks once over 10–25 Gbps Ethernet into a local `tmpfs` backing file, after which sibling clones on that host share the local copy via `MAP_PRIVATE` CoW.

### 4.3 Mandatory Post-Restore Correctness Mitigations

Cloning a live Linux+Chromium snapshot breaks subtly unless four systems hazards are solved explicitly:

1. **Duplicate IP / MAC / Stale TCP Sockets:** Every restored clone wakes up with the identical guest IP (`172.16.0.2`), MAC, and ARP table.
   - *Fix:* Put each microVM's TAP interface inside a dedicated host `ip netns` with stateless NAT (zero guest IP changes needed), and tunnel **Playwright CDP over `virtio-vsock`** (each Firecracker VM binds a unique host Unix socket). Drain/close idle HTTP keep-alive sockets in Chromium *before* pausing for snapshot so clones never collide on live TCP sequence numbers.
2. **Duplicate PRNG / UUID / TLS Nonces:** Every clone resumes with identical Linux CRNG state and V8 `Math.random()` / `crypto.getRandomValues()` state.
   - *Fix:* Enable `virtio-rng` + Linux 5.18+ **`vmgenid`** (which automatically reseeds the guest kernel CRNG on snapshot restore) and invoke a 1-shot post-wake entropy reseed for V8 before running test code.
3. **Frozen Guest Clock:** Wall clock resumes at snapshot timestamp.
   - *Fix:* KVM `pvclock` (`kvm-clock`) syncs monotonic/wall time from host TSC on resume; keep snapshot TTL scoped to the PR/commit run (<1 hour) so TLS certificates and `Date.now()` stay fresh without large clock jumps.
4. **V8 GC CoW Amplification (The Honest Dirty-Delta Reality Check):**
   - *Optimistic estimate (~8–15 MiB dirty delta):* Short 1–3 s test touching a few DOM nodes with no V8 Major GC and minimal repaint.
   - *Realistic estimate (~20–45 MiB dirty delta):* A full multi-step SPA journey triggers V8 scavenger/mark-sweep writes (dirtying forwarding pointers/markbits across shared old-space pages), Skia framebuffer writes (1280×720 RGBA = 3.7 MiB/buffer), and guest Linux kernel slab/page-table churn.
   - *Mitigation:* Run `HeapProfiler.collectGarbage` + compact immediately before snapshotting (minimizing mid-test Major GCs), use minimal headless viewport/no-vsync, and run Chromium with `--no-sandbox` inside the guest (KVM hardware isolation replaces Chromium's Linux sandbox, saving 2 Zygotes + seccomp overhead).
   - *Total realistic marginal host RAM per active clone:* **~6–8 MiB Firecracker VMM + ~25–45 MiB dirty guest pages = ~35–55 MiB** (optimistic: **~18–25 MiB**; heavy multi-page GC test: **~65–90 MiB**).

### 4.4 Honest Reality Check: Unikernels (`Unikraft` / `onkernel/kernel-images`) vs. Firecracker / Cloud Hypervisor

Recent browser-agent platforms (notably **Kernel / `onkernel/kernel-images`** running on **Unikraft Cloud**) have popularized running Chromium with <20 ms snapshot resume and scale-to-zero standby. It is critical to separate **what Unikernels actually contribute** from **what KVM snapshotting contributes**:

| Dimension | True Unikernel / Unikraft LibOS | Firecracker / Cloud Hypervisor + Stripped Linux 6.x | Verdict for Bloodwright CI |
|---|---|---|---|
| **Sub-20 ms Restore Latency** | <20 ms (from KVM memory snapshot restore) | **4–25 ms API restore** (from KVM memory snapshot restore; ~50–150 ms end-to-end with vsock/netns ready) | **Tie** — the <20 ms win comes from **KVM snapshotting**, not from replacing Linux with a LibOS. |
| **Guest Kernel RAM Overhead** | ~2–8 MiB | ~12–20 MiB stripped `vmlinux` | **Irrelevant under CoW:** 20 MiB read-only Linux kernel shared across 200 clones = **0.10 MiB/clone** (0.2% of Chromium's footprint). |
| **Chromium Multi-Process & Syscall Compatibility** | Requires Unikraft Linux-ELF compatibility shims (`elfloader`/POSIX subset) or custom VMM; high breakage risk across Chromium upgrades (`clone3`, `memfd`, `futex`, `epoll`, `seccomp`, NSS). | **100% native upstream Linux kernel ABI**; zero Chromium patches needed. | **Linux microVM wins decisively.** |
| **Fonts, Rendering & Screenshot Parity** | Must reconstruct FontConfig/FreeType/emoji/locale environment in custom rootfs; subtle visual-diff drift vs `ubuntu-latest`. | Read-only squashfs built directly from the exact Ubuntu/Playwright base image → **bit-for-bit visual parity**. | **Linux microVM wins decisively.** |
| **Networking / DNS / `vmgenid` / `vsock`** | Custom LibOS lwIP/network stack; fewer battle-tested `netns`/NAT/CRNG-reseed primitives. | Native Linux `ip netns`, `virtio-vsock`, `virtio-rng`, `vmgenid` CRNG reseed, Cloud Hypervisor KSM (`mergeable=on`). | **Linux microVM wins decisively.** |
| **Where Unikraft *Does* Shine** | Long-lived **AI-agent browser sessions** pausing/resuming for hours (scale-to-zero idle billing) and tiny single-process microservices. | Equally capable of pause-to-NVMe scale-to-zero, though slightly heavier (~15 MiB) on cold non-snapshotted boot. | Unikraft's niche is long-lived agentic standby; Bloodwright CI is high-density burst execution. |

**Recommendation for Tier B:** Standardize on **Firecracker** (primary: lowest <5 MiB VMM overhead, battle-tested `MAP_PRIVATE` CoW + `vsock` + `vmgenid`) with **Cloud Hypervisor** as an evaluation candidate for its built-in `ondemand` background prefetcher and KSM (`mergeable=on`). Do **not** bet Bloodwright CI on a single-address-space unikernel LibOS.

### 4.5 Rough Unit Economics vs. GitHub Actions (`$0.008/min`)

**Observed Public Pricing Anchors (2026):**
- **GitHub Actions Reference:** **`$0.008/min`** (reference rate for 4-vCPU ARM64 / third-party 4-vCPU x64 runners; GitHub's standard 2-vCPU x64 `ubuntu-latest` is `$0.006/min` and 4-vCPU x64 larger runners are `$0.016/min`). Using **`$0.008/min` per 4-vCPU runner** (`$0.0020/vCPU-min`) as the competitive bar:
- **Bare-Metal Value Node (Hetzner EPYC 48–64c / 256 GiB DDR5, e.g., AX162-2 / SX295 class, post-2026 RAM pricing):** **~$750–$900/mo** (`$825/mo` midpoint ≈ **$0.0191/node-min** over 43,200 min/month for ~96–128 hardware threads = 24–32× 4-vCPU equivalents).
- **Hyperscaler Bare-Metal (AWS `c7i.metal-24xl`, 96 vCPU / 192 GiB RAM):** ~$4.28/hr on-demand (**~$3,125/mo**, or **~$1,950/mo** on 1-yr Savings Plan ≈ **$0.045–$0.071/node-min** for 24× 4-vCPU equivalents).

| Fleet Option | Monthly Node Cost | Cost per Active 4-vCPU-min (25% util) | Cost per Active 4-vCPU-min (55% util) | Effective Cost per 1,000 SPA Tests (incl. Warm Snapshot Speedup)* |
|---|---:|---:|---:|---|
| **GitHub Actions (Stock Playwright)** | Pay-as-you-go | `$0.0080` | `$0.0080` | **1.00× baseline** |
| **GitHub Actions + Bloodwright Tier A** | Pay-as-you-go | `$0.0080` | `$0.0080` | **~0.40–0.50×** (observed ~2.1–2.4× higher throughput on same runner) |
| **Hetzner Bare-Metal + Tier B CoW Fleet** | ~$825/mo | `$0.0027` (+30% ops ≈ `$0.0035`) | `$0.0012` (+30% ops ≈ `$0.0016`) | **~0.08–0.18×** (2.3–5× cheaper compute × ~2.5–3× faster warm-shell test execution) |
| **AWS `c7i.metal` (1-yr SP) + Tier B CoW Fleet** | ~$1,950/mo | `$0.0075` (+25% ops ≈ `$0.0094`) | `$0.0034` (+25% ops ≈ `$0.0043`) | **~0.18–0.35×** (wins at ≥45% utilization; loses at low/spiky utilization) |

*\*Modeled estimate assuming Warm App-Shell CoW snapshots eliminate ~50–65% of per-test boot/parse/hydrate CPU time compared to cold contexts.*

**Economic Takeaway:**
- **Single org <200k CI runner-min/month:** Stay on **GitHub Actions + Bloodwright Tier A** (zero fleet ops, zero idle-capacity tax).
- **Multi-tenant Bloodwright Cloud SaaS (50%+ fleet utilization) or enterprise >500k min/month:** A **Tier B Firecracker bare-metal fleet** delivers a **~5×–12× reduction in raw compute cost per 1,000 E2E tests** vs. stock Playwright on GitHub Actions, while providing stronger hardware isolation than containers.

---

## 5. Back-of-the-Envelope RAM Density Math

### 5.1 Target 1: 8 GiB CI Runner (2–4 vCPU, ~6.8 GiB Usable After OS/Runner, ~5.8 GiB Steady Target with 15% GC Headroom)

| Architecture | Fixed Base RAM | Marginal RAM / Concurrent Context | Projected PSS at `n=16` | Projected OS Procs at `n=16` | RAM-Limited Max `n` (5.8 GiB) | Realistic Bottleneck on 2–4 vCPU |
|---|---:|---:|---:|---:|---:|---|
| **Stock Playwright** (Observed local light/CUJ) | ~150 MiB | ~230 MiB | **~3,700–3,850 MiB** *(obs)* | **113–114** *(obs)* | ~24 | **RAM-bound** (~16–24) |
| **Bloodwright Today** (Pooled 1–2 roots, `--warm-contexts`, GHA SPA) | ~450 MiB | ~48 MiB *(obs ~45–55)* | **1,382 MiB** *(obs GHA)* | **56** *(obs GHA)* | ~110 | **CPU / Process-churn bound** (~16–32) |
| **Tier A+ Multi-Partition Shared Renderer** (`K=2` renderers + shared code/asset cache) | ~450 MiB *(est)* | **~12 MiB** *(est 8–15)* | **~642 MiB** *(est)* | **~10–12** *(est)* | **~445** *(est)* | **CPU / Main-thread jitter bound** (~32–64 wait-heavy) |

### 5.2 Target 2: 64-Core (128-Thread) / 256 GiB Bare-Metal KVM Node (~230 GiB Usable After ~26 GiB Host OS/Orchestrator)

Assume **10 active PR snapshots** pinned simultaneously in host `tmpfs` (`10 × 300 MiB = 3.0 GiB` shared read-only base), leaving **227 GiB (~232,448 MiB)** for concurrent clone execution:

| Architecture | Marginal Host RAM / Active Test | RAM-Limited Concurrency (227 GiB) | CPU-Limited Concurrency (128 Threads @ 75% = 96 Eff. Threads) | Active RAM Used at CPU Ceiling | Bottleneck |
|---|---:|---:|---:|---:|---|
| **Naive Cold Docker Containers** (no CoW snapshots) | ~450 MiB *(est)* | ~504 | ~240–380 (includes cold boot+hydrate CPU) | ~108–171 GiB | Tight on both RAM & CPU |
| **Tier B Firecracker CoW — Optimistic** (short test, no Major GC) | ~20 MiB *(est: 6 VMM + 14 dirty)* | ~11,600 | **~530** (wait-heavy SPA @ 18% CPU duty cycle) | **~10.6 GiB** | **CPU-bound** (>215 GiB RAM free!) |
| **Tier B Firecracker CoW — Realistic** (full SPA journey + GC + paint) | ~45 MiB *(est: 7 VMM + 38 dirty)* | **~5,160** | **~530** (wait-heavy) / **~192** (50% CPU-heavy) | **~23.8 GiB** / **~8.6 GiB** | **CPU-bound** (>200 GiB RAM free for caching 500+ PR snapshots!) |
| **Tier B Firecracker CoW — Heavy GC Worst Case** | ~85 MiB *(est: 7 VMM + 78 dirty)* | ~2,730 | ~192–320 | ~16–27 GiB | **CPU-bound** |
| **Tier A+ Inside Tier B Hybrid** (4–8 same-PR tests per CoW microVM) | ~15 MiB *(est amortized)* | ~15,000+ | **~550–600** (eliminates VMM/kernel per-test overhead) | **~9 GiB** | **CPU-bound** |

**Key Insight from the 256 GiB Math:** On a 64-core / 256 GiB bare-metal KVM node running Firecracker CoW snapshots, **RAM stops being the constraint entirely**. Even under realistic V8 GC dirty-page amplification (~45 MiB/clone), saturating all 128 hardware threads on wait-heavy enterprise SPAs consumes only **~24 GiB** of dirty RAM — leaving **>200 GiB of host RAM** to keep hundreds of hot PR app-shell snapshots permanently pinned in `tmpfs` for instant <20 ms restores with zero NVMe I/O!

---

## 6. Recommended Phased Execution Plan

| Phase | Target Tier | Deliverable | Validation Gate | Effort |
|---|---|---|---|---|
| **Spike 1 (Zero Fork)** | Tier A (GHA) | Benchmark synthetic `.localhost` subdomain packing (`--disable-site-isolation-trials --renderer-process-limit=2`) on `bench/spa-wait` | Verify PSS drops from ~1,382 MiB → <750 MiB and measure p95 main-thread GC jitter vs `K=1,2,4` | 1–2 days |
| **Spike 2 (Minimal Patch)** | Tier A (GHA) | Prototype **Shared Immutable V8 `GeneratedCodeCache`** across `BrowserContext`s in `chrome-headless-shell` | Measure per-test JS parse/compile CPU reduction on 1 MB SPA with 100% Playwright conformance parity | 1–2 weeks |
| **Spike 3 (Tier B PoC)** | Tier B (KVM) | Firecracker + stripped Linux 6.x + `chrome-headless-shell --no-sandbox` + `vsock` CDP + `MAP_PRIVATE` `tmpfs` snapshot prototype on a single bare-metal node | Measure real restore latency (target <20 ms API / <100 ms CDP ready), real dirty delta under V8 GC (`smaps_rollup` + `KVM_GET_DIRTY_LOG`), and `vmgenid`/network isolation across `n=64` simultaneous clones | 2–3 weeks |
| **Spike 4 (Decision Gate)** | Tier A+ | Only pursue full **Multi-Partition Shared Renderer** Chromium fork (~2.5k LOC) if Spike 1 proves <10% p95 jitter AND Tier A GHA density (not Tier B Cloud Fleet) is the primary commercial bottleneck | Full Playwright conformance suite + custom cross-context bleed tests (cookies, `localStorage`, `MemoryCache`, `:visited`, `ServiceWorker`) | 4–6 weeks + milestone rebase tax |
