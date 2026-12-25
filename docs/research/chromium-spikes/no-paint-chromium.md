# Technical Spike: No-Paint / Lazy-Paint Chromium (`bloodwright-chromium`) for High-Density Headless Playwright CI

**Status:** Technical Research & Feasibility Spike  
**Target Stack:** Bloodwright (drop-in Playwright `v1.62.1`, pinned commit `26a9e470a7b3c7822084b09fb7f13902c5f37b51`) on constrained Linux CI runners (`2 vCPU / 8 GiB` primary, `4 vCPU / 16 GiB` secondary)  
**Epistemic Boundary:** Every section explicitly distinguishes **Observed Facts** (verified directly in `.playwright-ref/`, locally installed Chrome for Testing binaries, and upstream Chromium architecture) from **Engineering Hypotheses & Estimates** (projections requiring empirical validation on Chromium traces/builds).

---

## Executive Summary

1. **Playwright no longer patches Chromium on x64/macOS/Windows.** In pinned Playwright `v1.62.1`, `browser_patches/chromium/` does not exist; Playwright ships unpatched official Google Chrome for Testing (`chrome-headless-shell`) everywhere except `linux-arm64`. However, Google's CfT `chrome-headless-shell` (`276 MiB` uncompressed) is compiled from the shared desktop Linux GN config: it still bundles `52 MiB` of unused locales and dynamically links X11, ALSA, DBus, GLib, ATK, and DRM/GBM.
2. **The exact safe cut-line is `DocumentLifecycle::kPrePaintClean` — NOT `kLayoutClean`.** Playwright's click/hover hit-testing (`elementFromPoint` / `elementsFromPoint` / `PaintLayer::HitTest`), `IntersectionObserver`, `ResizeObserver`, and `AXObjectCacheImpl` all require `kPrePaintClean` (paint property trees for transforms, clips, and scrolls), AND Playwright's stability checks (`rafCountForStablePosition() === 1`) require `BeginMainFrame` to keep ticking `requestAnimationFrame`. Everything *after* `kPrePaintClean` — `RunPaintLifecyclePhase`, `PaintArtifactCompositor`, `cc` commit, `TileManager` Skia rasterization, full image decoding, glyph bitmap rasterization, and `Viz` draw/swap — can be skipped cleanly via `cc`'s built-in `CommitEarlyOutReason::kFinishedNoUpdates`.
3. **Lazy On-Demand Paint requires zero Playwright JS changes.** An exhaustive audit of Playwright `v1.62.1`'s Chromium backend shows only **three** pixel-producing CDP entry points: `Page.captureScreenshot`, `Page.startScreencast` / `Page.stopScreencast` (serving both `video` and `trace: { screenshots: true }`), and `Page.printToPDF`. A ref-counted `paint_demand_count_` inside `content::PageHandler` (~250–450 LOC across ~8–12 files) can flip a renderer out of No-Paint mode on demand, synchronize a fresh `LocalSurfaceId` with `Viz` (avoiding `CDPScreenshotNewSurface` empty-surface failures), and purge raster tile caches after a short cooldown.
4. **Go/No-Go Gate:** Because Bloodwright's virtual workers + pooled browser roots already cut 2-vCPU PSS by ~75–79% (`3,854 MiB -> 946 MiB` on SaaS CUJ), we should run a **1–2 day Phase 0 trace profile** of stock `chrome-headless-shell` first to verify that paint/raster/SwiftShader actually consumes ≥20% of CPU or PSS on target workloads before taking on the operational burden of a Chromium fork.

---

## 1. Observed Baseline: Playwright's Chromium Infrastructure & Binary Audit

### 1.1 How Playwright v1.62.1 Patches, Builds, and Ships Chromium (Observed Facts)

Inspecting `/home/ben/Documents/repos/bloodwright/.playwright-ref/` reveals a major architectural shift compared to older Playwright releases:

- **No `browser_patches/chromium/` directory exists.** [roll_from_upstream.sh](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/browser_patches/roll_from_upstream.sh#L1-L72) only syncs `firefox/`, `webkit/`, and `winldd/` from Microsoft's separate `playwright-browsers` repository (`lines 8, 32-46`). Chromium requires **zero source patches** in Playwright `v1.62.1`.
- **Official Google Chrome for Testing (CfT) is shipped directly.**
  - [browsers.json](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/browsers.json#L4-L34) pins `chromium` (`"Chrome for Testing"`) and `chromium-headless-shell` (`"Chrome Headless Shell"`) at revision `1234` (`151.0.7922.34`), both with `installByDefault: true`.
  - [registry/index.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/registry/index.ts#L74-L103) and [registry/index.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/registry/index.ts#L144-L275) pull official CfT archives (`builds/cft/${browserVersion}/linux64/chrome-headless-shell-linux64.zip`) for `linux-x64`, `mac-x64`, `mac-arm64`, and `win64`.
  - Only **`linux-arm64`** still uses Playwright's own non-CfT Chromium build (`builds/chromium/%s/chromium-headless-shell-linux-arm64.zip`, executable `chrome-linux/headless_shell`), built out of `playwright-browsers`.
- **Executable selection & launch switches:**
  - [chromium.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/chromium.ts#L416-L424): When `options.headless` is `true` and no `channel` is set, Playwright defaults to `chromium-headless-shell`.
  - [chromium.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/chromium.ts#L375-L389): Unconditionally passes `--enable-unsafe-swiftshader` (`line 376`, citing `crbug/40277080`), `--no-sandbox` (unless `chromiumSandbox: true`), and in headless mode `--headless --hide-scrollbars --mute-audio --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4`.
  - [chromiumSwitches.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/chromiumSwitches.ts#L20-L99): Unconditionally enables `--enable-features=CDPScreenshotNewSurface` (`line 70`, unless `PLAYWRIGHT_LEGACY_SCREENSHOT` is set), `--disable-features=...,PaintHolding,...` (`line 34`), `--disable-dev-shm-usage` (`line 66`), `--force-color-profile=srgb` (`line 78`), `--export-tagged-pdf` (`line 85`), and disables background throttling (`--disable-background-timer-throttling`, `--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding`).

### 1.2 Playwright's Exact CDP & Rendering Contract (Observed Facts)

Auditing [crPage.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/crPage.ts), [crPdf.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/crPdf.ts), [screencast.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/screencast.ts), [dom.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/dom.ts), and [injectedScript.ts](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/injected/src/injectedScript.ts) establishes the exact contract any custom Chromium must preserve:

| Playwright Mechanism | Observed Source Location | Rendering Pipeline Requirement |
|---|---|---|
| Navigation wait (`load`, `domcontentloaded`) | [crPage.ts:574-581](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/crPage.ts#L574-L581) | Only listens for `Page.lifecycleEvent` `load` and `DOMContentLoaded`. **Never waits on `firstPaint` or `firstContentfulPaint`.** |
| Element stability checks | [crPage.ts:304-306](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/crPage.ts#L304-L306), [dom.ts:96](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/dom.ts#L96), [injectedScript.ts:690-727](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/injected/src/injectedScript.ts#L690-L727) | Requires **`requestAnimationFrame` to keep firing** (`rafCountForStablePosition() === 1`) and `getBoundingClientRect()` to be accurate (`kLayoutClean`). |
| Hit-testing & pointer interception | [dom.ts:266,459-516,927-958](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/dom.ts#L927-L958), [injectedScript.ts:995-1060](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/injected/src/injectedScript.ts#L995-L1060) | Calls `DOM.getContentQuads`, `root.elementsFromPoint()`, `root.elementFromPoint()`, and `getComputedStyle()`. Requires **`DocumentLifecycle::kPrePaintClean`**. |
| Screenshots & visual assertions | [screenshotter.ts:165-248](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/screenshotter.ts#L165-L248), [crPage.ts:250-273](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/crPage.ts#L250-L273) | Calls `Page.getLayoutMetrics` then **`Page.captureScreenshot`** (used by `page.screenshot()`, `locator.screenshot()`, `toHaveScreenshot()`). |
| Video recording & Trace screenshots | [screencast.ts:88-139](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/screencast.ts#L88-L139), [crPage.ts:291-302](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/crPage.ts#L291-L302), [videoRecorder.ts:60](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/videoRecorder.ts#L60), [tracing.ts:224,816](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/trace/recorder/tracing.ts#L816) | Both `video: 'on'` and `trace: { screenshots: true }` route through `Screencast.addClient()` -> **`Page.startScreencast`** / **`Page.stopScreencast`**. |
| PDF generation | [crPdf.ts:104-122](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/crPdf.ts#L104-L122) | Calls **`Page.printToPDF`**. |

### 1.3 Disk & Dynamic Library Audit of Shipped `chrome-headless-shell` (Observed Facts)

Measured directly on locally installed Playwright CfT `chromium_headless_shell-1248` (`Google Chrome for Testing 156.0.8078.4`, `linux-x64`) vs full `chromium-1248`:

| Artifact / Component | Measured Size | Notes |
|---|---:|---|
| Full `chromium-1248` directory | **405 MiB** | Baseline full CfT binary + resources |
| `chromium_headless_shell-1248` directory (total) | **276 MiB** | Uncompressed on-disk footprint |
| `chrome-headless-shell` (main ELF) | **198 MiB** | Includes Blink, V8, Skia, PDFium, FFmpeg, Net, Content |
| `locales/` (50+ `.pak` files) | **52 MiB** | **18.8% of total bundle**; almost entirely unused in `en-US` CI |
| `icudtl.dat` | **11 MiB** | ICU Unicode/Intl tables (needed for `Intl.*`, text breaking) |
| `headless_lib_strings.pak` + `headless_lib_data.pak` | **5.5 MiB** | Headless resources |
| SwiftShader / ANGLE (`libvk_swiftshader.so` 3.9M, `libvulkan.so.1` 684K, `libEGL.so` 236K, `libGLESv2.so` 236K) | **5.1 MiB** | CPU Vulkan/GLES3 rasterizer loaded due to `--enable-unsafe-swiftshader` |
| `LICENSE.headless_shell` + `hyphen-data/` + `v8_context_snapshot.bin` | **5.4 MiB** | Misc static data |

**Critical `ldd` finding:** Running `ldd` on Google's shipped `chrome-headless-shell` shows it **still dynamically links 52 shared libraries**, including desktop-only dependencies:
- **X11 / Display:** `libX11.so.6`, `libXcomposite.so.1`, `libXdamage.so.1`, `libXext.so.6`, `libXfixes.so.3`, `libXrandr.so.2`, `libxcb.so.1`, `libXrender.so.1`, `libXi.so.6`, `libgbm.so.1`, `libdrm.so.2`
- **Desktop Audio / IPC / Accessibility Bridge:** `libasound.so.2` (ALSA), `libdbus-1.so.3`, `libglib-2.0.so.0`, `libgio-2.0.so.0`, `libatk-1.0.so.0`, `libatk-bridge-2.0.so.0`, `libatspi.so.0`, `libudev.so.1`

This occurs because Google builds CfT `chrome-headless-shell` from the shared Linux Chrome GN config rather than a stripped `//build/args/headless.gn` (`use_alsa=false`, `use_dbus=false`, `use_glib=false`, `ozone_platform_x11=false`).

---

## 2. Exact Blink / cc / Viz / Skia Pipeline Cut-Line

### 2.1 Where Chrome-Identical Semantics End and Pixel Production Begins

```text
[Renderer Main Thread — Blink]
  1. V8 Execution, DOM Mutations, Timers, Microtasks, Fetch/ServiceWorker
  2. BeginMainFrame -> PageAnimator::ServiceScriptedAnimations()
       • requestAnimationFrame() [REQUIRED by Playwright stable-position check]
       • CSS Animations / Web Animations / Scroll / Input dispatch
  3. LocalFrameView::UpdateLifecyclePhasesInternal()
       ├── [a] RunStyleAndLayoutLifecyclePhase()  ──► DocumentLifecycle::kLayoutClean
       │        • CSS cascade/style recalc, Flexbox/Grid/LayoutNG geometry
       │        • FontCache -> HarfBuzzShaper -> SkScalerContext METRICS ONLY (advances, ascent/descent)
       │        • Image header decode (naturalWidth / naturalHeight / img.onload)
       │        • getBoundingClientRect(), offsetWidth, DOM.getContentQuads
       │
       ├── [b] RunPrePaintLifecyclePhase()        ──► DocumentLifecycle::kPrePaintClean
       │        • Paint property trees (Transform, Clip, Effect, Scroll)
       │        • Stacking contexts / PaintLayer geometry & visual rects
       │        • REQUIRED FOR: PaintLayer::HitTest (elementFromPoint / pointer interception),
       │          ResizeObserver, IntersectionObserver, AXObjectCacheImpl (Accessibility Tree)
       │
       ├── [c] Post-PrePaint Observers & Accessibility
       │        • AXObjectCacheImpl updates (ARIA roles/names/bounds)
       │        • IntersectionObserver & ResizeObserver notifications
       │
==================== EXACT BLOODWRIGHT NO-PAINT CUT-LINE ====================
       (Short-circuited when paint_demand_count_ == 0; executed on demand when > 0)

       ├── [d] RunPaintLifecyclePhase()           ──► DocumentLifecycle::kPaintClean
       │        • DisplayItemList / cc::PaintRecord / PaintChunk recording
       └── [e] PushPaintArtifactToCompositor()
                • PaintArtifactCompositor::Update() (layerization, squashing, cc::Layer sync)

[Renderer Main -> Compositor (Impl) Thread — cc]
  4. cc::ProxyMain::BeginMainFrame()
       • No-Paint Mode returns CommitEarlyOutReason::kFinishedNoUpdates here!
       • Skips: LayerTreeHost::DoUpdateLayers(), Commit serialization, Pending->Active tree sync
  5. cc::TileManager + Raster Worker Pool
       • Skips: Skia software/GPU tile rasterization, SkScalerContext::generateImage() glyph bitmaps,
         cc::SoftwareImageDecodeCache / GpuImageDecodeCache full image pixel decoding & mipmaps

[GPU / Viz Process]
  6. CompositorFrame submission -> Viz Display::DrawAndSwap() -> SkiaRenderer / SoftwareOutputDevice
       • Skips: Surface aggregation, SwiftShader Vulkan/GLES shader JIT & software framebuffer draw
```

### 2.2 Why the Cut-Line MUST Be `kPrePaintClean` (Not `kLayoutClean` or `BeginFrameControl`)

Two tempting shortcuts fail Playwright parity and must be avoided:

1. **Why NOT stop at `kLayoutClean`?**
   - In Blink (`third_party/blink/renderer/core/paint/paint_layer.cc`), modern composited/property-tree-aware `PaintLayer::HitTest` and `LayoutView::HitTest` assert `Lifecycle().GetState() >= DocumentLifecycle::kPrePaintClean`.
   - Transform/clip/scroll property trees are computed during `RunPrePaintLifecyclePhase()`. Without them, CSS `transform: translate(...)`, `overflow: hidden` clipping, `position: sticky`, and `IntersectionObserver` break.
   - `RunPrePaintLifecyclePhase` is a pure layout-tree/property-tree walk with **no Skia drawing, no glyph rasterization, and no image decoding**.

2. **Why NOT use `--enable-begin-frame-control` (`HeadlessExperimental.beginFrame`)?**
   - Under `BeginFrameControl`, Chromium halts its internal VSync/BeginMainFrame loop completely until CDP explicitly pulses `HeadlessExperimental.beginFrame`.
   - That breaks `requestAnimationFrame` (hanging Playwright's `waitForElementState('stable')` at [injectedScript.ts:721-726](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/injected/src/injectedScript.ts#L721-L726)), stalls CSS animations/transitions, and breaks app code relying on `rAF` (React/Vue/Svelte schedulers, virtualized tables).
   - Conversely, keeping `BeginMainFrame` active and exiting inside `ProxyMain::BeginMainFrame` with **`CommitEarlyOutReason::kFinishedNoUpdates`** is an existing, first-class `cc::SchedulerStateMachine` path: `rAF`, style, layout, pre-paint, `ResizeObserver`, `IntersectionObserver`, and `AXObjectCacheImpl` all execute normally, while the compositor scheduler never waits on a `Viz` `DidReceiveCompositorFrameAck`.

### 2.3 Subsystem-by-Subsystem Fidelity Matrix

| Subsystem | Runs in No-Paint Mode? | Fidelity & Mechanism |
|---|---|---|
| **DOM / CSS Style / Flexbox / Grid / LayoutNG** | **Yes (100%)** | Identical Chromium execution up to `kPrePaintClean`. |
| **Hit-Testing (`elementFromPoint`, pointer interception)** | **Yes (100%)** | `PaintLayer::HitTest` operates on `kPrePaintClean` property trees; zero pixel dependency. |
| **Accessibility Tree (`AXObjectCacheImpl`)** | **Yes (100%)** | Run accessibility lifecycle step directly after `kPrePaintClean` (before the paint early-out) so `getByRole()`, `ariaSnapshot()`, and `Accessibility.getFullAXTree` stay 100% identical. |
| **Fonts (Layout Metrics vs Glyph Rasterization)** | **Metrics Yes / Bitmaps No** | `FontCache` + `HarfBuzzShaper` + `SkScalerContext` metric queries run during layout (`getBoundingClientRect` on text is pixel-identical). `SkScalerContext::generateImage` bitmap rasterization only runs during Skia tile raster, so it is skipped automatically! |
| **Images (`<img>` load & dimensions vs pixel decode)** | **Headers Yes / Pixels No** | Network fetch + `BitmapImage::SetData` header parsing sets `naturalWidth`/`naturalHeight` and fires `onload` during resource loading. Full pixel decompression inside `cc::ImageDecodeCache` only happens on raster, so it is skipped automatically. Explicit JS `img.decode()` still works. |
| **2D `<canvas>` (`getImageData`, `toDataURL`)** | **Yes (100%)** | `CanvasRenderingContext2D` draws to its own `CanvasResourceProvider` / `SkSurface` independent of `LocalFrameView::RunPaintLifecyclePhase`. |
| **WebGL (`<canvas>` 3D)** | **Configurable** | Default build keeps SwiftShader **lazy-loaded** (only initialized if a page actually creates a WebGL context, instead of eagerly via `--enable-unsafe-swiftshader`). Optional `nano` build compiles SwiftShader out (`angle_enable_swiftshader=false`). |
| **Audio / Video Codecs** | **Strippable / Muted** | Playwright already passes `--mute-audio`. Compile with `use_alsa=false`, `use_pulseaudio=false`, `proprietary_codecs=false`. |
| **SafeBrowsing / Extensions / Sync / Translate / NaCl** | **Compile-Out** | Playwright already disables these at runtime (`chromiumSwitches.ts`); compiling them out reduces binary size and cold-start overhead with zero behavioral change. |
| **PDFium (`page.pdf()`)** | **Keep (default) / Strip (`nano`)** | `Page.printToPDF` uses PDFium. Keep `enable_pdf=true` for 100% drop-in Playwright parity; offer `enable_pdf=false` only in an opt-in minimal build. |

---

## 3. Lazy On-Demand Paint Architecture

### 3.1 Control Plane: Ref-Counted `paint_demand_count_`

Introduce a CLI flag `--bloodwright-lazy-paint` (off by default so the binary stays upstream-compatible when run normally). When enabled:

1. **Browser-Process State (`RenderWidgetHostImpl` / `WebContentsImpl`):**
   - Maintain an integer `paint_demand_count_` (initialized to `0`) per `RenderWidgetHostImpl` (and propagated to child OOPIF `RenderWidgetHost`s for cross-origin iframes).
   - Expose internal methods `AcquirePaintDemand()` (increments counter; on `0 -> 1`, sends Mojo IPC `blink::mojom::Widget::SetLazyPaintSuspended(true)` to the renderer) and `ReleasePaintDemand()` (decrements counter; on `1 -> 0`, starts a **500–1,000 ms cooldown timer** before sending `SetLazyPaintSuspended(false)` and purging `cc::TileManager` + `ImageDecodeCache` memory).
   - **Why the cooldown timer matters:** Playwright's `expect(page).toHaveScreenshot()` calls `Page.captureScreenshot` in a retry loop until two consecutive frames stabilize. Without hysteresis, every retry would purge and re-rasterize the entire page's tiles and decoded images.

2. **Renderer-Process Fast Path (`WidgetBase` / `WebFrameWidgetImpl` / `LocalFrameView` / `ProxyMain`):**
   - In `WidgetBase::UpdateVisualState()` (`third_party/blink/renderer/platform/widget/widget_base.cc`):
     - When `lazy_paint_active_ == true`, request `client_->UpdateLifecycle(WebLifecycleUpdate::kPrePaint, reason)` instead of `WebLifecycleUpdate::kAll`.
   - In `LocalFrameView::UpdateLifecyclePhasesInternal()` (`third_party/blink/renderer/core/frame/local_frame_view.cc`):
     - Ensure `RunAccessibilityLifecyclePhase` / post-prepaint observers (`IntersectionObserver`, `ResizeObserver`) still execute when `target_state == kPrePaintClean` under lazy-paint mode.
     - Set `needs_full_paint_on_resume_ = true` whenever any layout or paint invalidation occurs while paint is skipped.
   - In `cc::ProxyMain::BeginMainFrame()` (`cc/trees/proxy_main.cc`):
     - After `UpdateVisualState()` completes `kPrePaintClean`, if `lazy_paint_active_ == true`, short-circuit before `LayerTreeHost::DoUpdateLayers()` and invoke `NotifyMainFrameAborted(CommitEarlyOutReason::kFinishedNoUpdates)`.
   - **On Transition `0 -> 1` (`SetLazyPaintSuspended(true)`):**
     - Clear `lazy_paint_active_`, mark the root `LocalFrameView` and all subframes dirty for paint (`SetNeedsPaintPropertyUpdate()` / invalidate display item cache), call `LayerTreeHost::SetNeedsCommit()`, and trigger an immediate full `BeginMainFrame` (`kAll` -> `PaintArtifactCompositor` -> `cc` Commit -> `TileManager` raster -> `Viz` `CompositorFrame` submission).

### 3.2 Exact On-Demand Triggers (Zero Playwright Changes Required)

```mermaid
sequenceDiagram
    participant PW as Playwright / Bloodwright
    participant PH as content::PageHandler (Browser)
    participant RWH as RenderWidgetHostImpl
    participant Blink as Blink + cc (Renderer)
    participant Viz as Viz Display Compositor

    Note over Blink: Normal test actions (click, fill, expect) - paint_demand_count_ == 0 (stops at kPrePaintClean -> kFinishedNoUpdates)

    PW->>PH: CDP Page.captureScreenshot(...)
    PH->>RWH: AcquirePaintDemand() (0 -> 1)
    RWH->>Blink: Mojo SetLazyPaintSuspended(true) + ForceFullPaint()
    Blink->>Blink: RunPaintLifecyclePhase() + PaintArtifactCompositor
    Blink->>Blink: cc::Commit + TileManager Skia Raster + Image Decode
    Blink->>Viz: SubmitCompositorFrame(new LocalSurfaceId)
    Viz-->>RWH: Surface Activated (FrameToken ack)
    PH->>Viz: CopyFromSurface / CopyOutputRequest(clip)
    Viz-->>PH: SkBitmap
    PH-->>PW: base64 PNG/JPEG/WebP
    PH->>RWH: ReleasePaintDemand() (1 -> 0, 750ms cooldown)
    Note over RWH,Blink: After 750ms idle: SetLazyPaintSuspended(false) and purge TileManager + ImageDecodeCache
```

1. **`Page.captureScreenshot` (`content/browser/devtools/protocol/page_handler.cc`):**
   - Covers `page.screenshot()`, `locator.screenshot()`, and `expect(...).toHaveScreenshot()`.
   - **Critical `CDPScreenshotNewSurface` synchronization:** Playwright enables `--enable-features=CDPScreenshotNewSurface` ([chromiumSwitches.ts:70](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/chromium/chromiumSwitches.ts#L70)). In stock Chromium, if `CopyFromSurface` runs before `Viz` has received any `CompositorFrame` for the active `LocalSurfaceId`, the screenshot fails with an empty-surface error. Therefore, `PageHandler::CaptureScreenshot` **must** wait for the newly forced `CompositorFrame` (`ForceRedraw` / `InsertVisualStateCallback` or `RequestNewLayerTreeFrameSink` surface activation ack) *before* dispatching `CopyFromSurface`.
   - **Cold first-screenshot latency (Hypothesis):** Because layout and pre-paint are already clean, waking paint for a single viewport frame only pays `RunPaintLifecyclePhase` + 1 viewport of software raster + PNG encode — estimated **~15–60 ms** on 2 vCPU (or ~80–200 ms on heavy image-rich full-page screenshots).

2. **`Page.startScreencast` / `Page.stopScreencast` (`content/browser/devtools/protocol/page_handler.cc`):**
   - Automatically covers **both** `video: 'on'` ([videoRecorder.ts:60](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/videoRecorder.ts#L60)) and `trace: { screenshots: true }` ([tracing.ts:816](file:///home/ben/Documents/repos/bloodwright/.playwright-ref/packages/playwright-core/src/server/trace/recorder/tracing.ts#L816)).
   - `StartScreencast` calls `AcquirePaintDemand()` (guarded by a boolean `screencast_holding_paint_demand_` on `PageHandler`) and requests an initial frame so `DevToolsVideoConsumer` / `FrameSinkVideoCapturer` never stalls waiting for the first frame.
   - `StopScreencast` and `PageHandler::Disable()` / destructor release the demand guard cleanly.

3. **`Page.printToPDF` (`content/browser/devtools/protocol/page_handler.cc` / `headless/lib/browser/protocol/page_handler.cc`):**
   - Acquires a scoped paint demand around the Blink printing pipeline (which independently invokes `DocumentLifecycle::kPaintClean` for paginated `SkDocument` recording) and releases on completion.

### 3.3 Known Semantic Edge Cases & Mitigations

| Edge Case | Root Cause | Impact on Playwright Suites | Mitigation |
|---|---|---|---|
| **Web Vitals (`first-paint`, `first-contentful-paint`, LCP)** | `PerformancePaintTiming` records timestamps upon compositor frame presentation in `Viz`. | Functional E2E tests rarely assert `performance.getEntriesByType('paint')`; RUM/perf tests will see 0 paint entries. | Document clearly; allow per-project/CLI opt-out (`--no-lazy-paint` or `channel: 'chromium'`). |
| **`CSS background-image` lazy network fetch** | Blink defers starting some CSS `background-image` fetches until first paint of the element. | Tests using `page.route('**/*.png')` or asserting network requests for CSS backgrounds may miss the request until a screenshot occurs. | Optional 10-line Blink tweak to eagerly trigger `StyleImage::LoadDeferredImage()` during `RunPrePaintLifecyclePhase` if route parity is needed. |
| **`trace: 'retain-on-failure'` / `video: 'retain-on-failure'`** | Playwright calls `Page.startScreencast` at test *start* and discards the recording if the test passes. | **Holds `paint_demand_count_ >= 1` for the entire test**, negating No-Paint savings! | **Operational best practice:** Recommend `trace: 'on-first-retry'`, `video: 'on-first-retry'`, and `screenshot: 'only-on-failure'` in CI. Passing tests (95%+) pay zero paint; retries capture full video/traces automatically. |
| **`IntersectionObserver` v2 (`trackVisibility: true`)** | Occlusion/filter visibility tracking inspects paint/compositor opacity & effects. | Rare in standard E2E tests (most use v1 geometry intersection, which works at `kPrePaintClean`). | Verify via Blink's `IntersectionObserver` layout tests; if v2 fails, trigger paint only when a v2 observer is registered (`has_v2_intersection_observer_`). |
| **Animated `<canvas>` / `requestVideoFrameCallback`** | Video element decoding / `rVFC` depends on media frame presentation. | Video-player E2E tests. | Keep media decoder functional or auto-acquire paint demand when an `<audio>`/`<video>` element starts playing (`HTMLMediaElement::Play`). |

---

## 4. Quantitative Estimates (Engineering Hypotheses vs Observed Facts)

*Note: Only the `chrome-headless-shell` disk footprint (`276 MiB`), `ldd` linkages, and Bloodwright's local 2-vCPU PSS/throughput baselines are **Observed Facts**. All savings, LOC, and build-cost projections below are **Engineering Hypotheses** that must be validated empirically in Phase 0/1.*

### 4.1 CPU & Wall-Time Savings (Hypothesis)

Bloodwright's measured 2-vCPU baseline ([README.md](file:///home/ben/Documents/repos/bloodwright/README.md#L33-L45)) already eliminates duplicate Node/Playwright isolates and browser roots (`bloodwright-1root`: `5.79 s` / `794 MiB PSS` on Synthetic Light; `8.07 s` / `946 MiB PSS` on Multi-Page SaaS CUJ). Inside what remains (pure Chromium browser + renderer + GPU work):

| Workload Archetype | Expected CPU Time in Paint + PAC + Raster + Image Decode + Viz | Estimated Wall-Time Speedup on 2-vCPU CI (No-Paint vs Stock `headless_shell`) |
|---|---|---|
| **Wait-heavy / Light DOM** (200 rows, network latency dominated) | ~10–20% of renderer/GPU CPU | **~5–15% faster** (mostly network/V8/layout bound) |
| **SaaS CUJ / Typical React/Next.js SPA** (tables, modals, icons, CSS shadows/gradients) | ~20–35% of renderer/GPU CPU | **~15–28% faster** |
| **Heavy DOM / Image-rich / Rapid Re-render** (6,000+ elements, charts, hero images, CSS animations) | ~35–55% of renderer/GPU CPU | **~25–45% faster** |
| **Continuous `video: 'on'` or `trace: { screenshots: true }`** | 0% skipped (`paint_demand_count_ > 0`) | **~0% speedup** (falls back to standard paint) |

### 4.2 RAM / PSS Savings & Context Density Impact (Hypothesis)

| Memory Bucket | Stock `chrome-headless-shell` (w/ `--enable-unsafe-swiftshader`) | `bloodwright-chromium` (Lazy-Paint + Software-Default) | Estimated Savings |
|---|---:|---:|---:|
| **GPU / SwiftShader Process** (per browser root) | ~40–150 MiB PSS (spikes to 150–400 MiB if WebGL/SwiftShader JIT initializes) | **~0–25 MiB PSS** (no SwiftShader JIT; pure `SoftwareOutputDevice` or lazy GPU init) | **~40–150 MiB / browser root** |
| **Per-Context Raster Tiles (`cc::TileManager`)** | ~8–25 MiB / active tab (viewport + offscreen prepaint tiles) | **0 MiB** (until screenshot; purged after 750 ms cooldown) | **~8–25 MiB / context** |
| **Per-Context Decoded Images (`ImageDecodeCache`) & Skia Glyph Strikes** | ~2–20 MiB / tab (higher on image-heavy pages) | **~0–1 MiB** (headers & font metrics only) | **~2–20 MiB / context** |
| **Net Marginal PSS / Context** (Bloodwright baseline: ~34 MiB light, ~121 MiB heavy) | ~34 MiB (light) / ~121 MiB (heavy) | **~24–29 MiB (light) / ~80–95 MiB (heavy)** | **~15–30% more contexts inside 8 GiB CI RAM** |

### 4.3 Binary Size & CI Container Footprint

| Build Variant | Uncompressed Size | Compressed `.tar.zst` / `.zip` | System Shared Libs (`apt` deps) | Trade-offs |
|---|---:|---:|---|---|
| **Baseline: Official CfT `chrome-headless-shell` 156** *(Observed)* | **276 MiB** | ~105 MiB | 52 libs (X11, ALSA, DBus, GLib, ATK, DRM/GBM) | Zero build maintenance; Playwright default. |
| **Tier 1: Repackaged `headless_shell` (0 C++ patches, pure GN)** *(Estimate)* | **~155–185 MiB** (-33% to -44%) | ~55–70 MiB | ~20 libs (pure Ozone headless; **no X11, ALSA, DBus, ATK, GLib**) | Drops 52 MiB locales (`en-US` only), desktop UI/audio/extensions/SafeBrowsing. Keeps `page.pdf()` & SwiftShader. **Zero rebase risk.** |
| **Tier 2: Lazy-Paint `bloodwright-chromium` (GN + ~350 LOC patch)** *(Estimate)* | **~155–185 MiB** | ~55–70 MiB | ~20 libs | Full drop-in Playwright parity (`screenshot`, `video`, `trace`, `pdf`, lazy WebGL) + No-Paint CPU/RAM wins. |
| **Tier 3: `bloodwright-chromium-nano` (Aggressive strip)** *(Estimate)* | **~110–145 MiB** (-47% to -60%) | ~40–55 MiB | ~15 libs | Adds `enable_pdf=false`, `angle_enable_swiftshader=false`, `angle_enable_vulkan=false`, `proprietary_codecs=false`, `optimize_for_size=true`. **Drops `page.pdf()` and WebGL.** |

**Recommended Tier 1/2 `args.gn` baseline:**
```gn
import("//build/args/headless.gn")

is_debug = false
is_official_build = true
is_component_build = false
symbol_level = 0
blink_symbol_level = 0
enable_stripping = true

# Pure headless Ozone — eliminate X11, ALSA, PulseAudio, DBus, GLib, ATK linkages
use_ozone = true
ozone_platform = "headless"
ozone_platform_headless = true
ozone_platform_x11 = false
ozone_platform_wayland = false
use_alsa = false
use_pulseaudio = false
use_dbus = false
use_glib = false
use_atk = false
use_cups = false
use_udev = false

# Strip non-test Chrome subsystems
enable_extensions = false
enable_nacl = false
safe_browsing_mode = 0
enable_print_preview = false
enable_remoting = false
enable_widevine = false
proprietary_codecs = false
ffmpeg_branding = "Chromium"

# Drop-in Playwright parity toggles (flip to false only for Tier 3 nano build)
enable_pdf = true
angle_enable_swiftshader = true
angle_enable_vulkan = true
```
*(Plus a post-build packaging step pruning `locales/` down to `en-US.pak` alone, immediately reclaiming ~51 MiB.)*

### 4.4 Patch Surface, Rebase Maintenance, and Build Infrastructure Cost (Estimates)

#### Patch Surface (~250–450 LOC across ~8–12 files)
1. `headless/public/switches.h` + `headless/app/headless_shell_switches.cc` (~25 LOC): `--bloodwright-lazy-paint` CLI switch + propagation to renderer command line.
2. `third_party/blink/public/mojom/widget/platform_widget.mojom` (~10 LOC): `SetLazyPaintSuspended(bool suspended)`.
3. `content/browser/renderer_host/render_widget_host_impl.{h,cc}` (~80 LOC): `paint_demand_count_`, `AcquirePaintDemand()` / `ReleasePaintDemand()`, 750 ms cooldown timer, OOPIF propagation.
4. `content/browser/devtools/protocol/page_handler.{h,cc}` (~90 LOC): Scoped demand acquisition + surface-activation wait in `CaptureScreenshot`, ref-counted guard in `StartScreencast` / `StopScreencast` / `Disable`, scoped guard in `PrintToPDF`.
5. `third_party/blink/renderer/platform/widget/widget_base.{h,cc}` (~35 LOC): Route `UpdateVisualState()` to `WebLifecycleUpdate::kPrePaint` when lazy-paint is active; trigger tile/image cache purge on idle.
6. `third_party/blink/renderer/core/frame/local_frame_view.{h,cc}` (~50 LOC): Ensure `AXObjectCacheImpl` & `IntersectionObserver` flush cleanly at `kPrePaintClean`; track `needs_full_paint_on_resume_`.
7. `cc/trees/proxy_main.cc` & `cc/trees/layer_tree_host.{h,cc}` (~60 LOC): Early-out with `CommitEarlyOutReason::kFinishedNoUpdates` when lazy-paint is active; force full commit & cache purge helpers.

#### Rebase & Operational Burden
- **Code rebase effort:** **Low (~0.5–1 engineer-day per 4-week Chromium milestone)** — `DocumentLifecycle`, `ProxyMain::BeginMainFrame`, and `PageHandler` are stable core abstractions.
- **Hidden operational cost (the real tax!):** Chromium ships a new milestone every **4 weeks** plus frequent security point releases. Maintaining a custom binary means:
  - Running automated builds for `linux-x64` and `linux-arm64` (and `mac-arm64` if devs run it locally).
  - Hosting versioned binaries on a CDN/R2/S3 bucket (Playwright's `browsers.json` updates every 2–4 weeks).
  - Running Playwright's Chromium conformance suite against every milestone roll to catch subtle Blink lifecycle regressions.

#### Build Infrastructure & Cost
- **Disk requirement:** ~40–50 GiB shallow checkout (`fetch --no-history chromium`) + **150–250 GiB** peak NVMe scratch space during compilation.
- **Build orchestrator:** Use Chromium's native **`Siso`** (`use_siso=true`) rather than `sccache` (which is not natively supported by Chromium's GN/Clang build graph).
- **Compile times & cloud cost for `headless_shell` (~28k–35k targets):**

| Build Setup | Cold Build (`headless_shell`) | Incremental Rebuild (patch tweak) | Estimated Cost |
|---|---:|---:|---|
| **Ephemeral Spot VM** (64–88 vCPU, 128 GiB RAM, local NVMe — e.g., AWS `c7i.16xlarge` / GCP `c3-standard-88` spot) | **~35–55 min** | ~3–8 min (if disk kept warm) | **~$0.60–$1.50 / release build** (best ROI for monthly milestone rolls!) |
| **GitHub Actions Large Runner** (64-core Linux) | ~45–70 min | N/A (ephemeral disk) | ~$12–$18 / build (expensive vs spot VM) |
| **Siso + Remote Execution (Buildbarn / NativeLink / EngFlow)** | **~8–15 min** | **~1–3 min** | ~$150–$500/mo fixed cluster or SaaS RBE (only justified if iterating daily on Chromium C++) |

---

## 5. Recommended Phased Execution Plan (Go / No-Go Gates)

Do **not** fork Chromium blindly. Execute in three gated phases:

### Phase 0: Zero-Fork Empirical Profile (1–2 Days) — **MANDATORY GATE**
Before writing a single line of C++ or setting up a Chromium checkout:
1. Capture Chrome `Tracing` (`--trace-startup=blink,cc,viz,skia,gpu`) and per-process `/proc/<pid>/smaps_rollup` PSS breakdowns on Bloodwright's existing **Synthetic Heavy (6,000 els)** and **Multi-Page SaaS CUJ** benchmarks using stock `chrome-headless-shell`.
2. Measure the **exact % of CPU time** spent in `RunPaintLifecyclePhase`, `PaintArtifactCompositor`, `TileManager`/Skia raster, `ImageDecodeCache`, and the GPU process — plus **exact GPU process PSS** under:
   - Stock Playwright flags (`--enable-unsafe-swiftshader`)
   - Pure software flags (`--disable-gpu --disable-gpu-compositing` without `--enable-unsafe-swiftshader`)
3. **Go/No-Go Threshold:** Proceed to Phase 2 (C++ Lazy-Paint fork) **only if** Paint + PAC + Raster + Image Decode + SwiftShader accounts for **≥20% of total CPU time OR ≥20% of peak PSS** on realistic SaaS CUJ workloads. (If it is <10%, Bloodwright's effort is far better spent on Phase 1 pure-GN packaging or test-runner optimizations.)

### Phase 1: Zero-Patch Pure-GN `bloodwright-headless-shell` (1 Week)
- Build unpatched upstream `headless_shell` on an ephemeral 64-vCPU spot VM using the stripped `//build/args/headless.gn` config in Section 4.3 + `en-US`-only locale pruning.
- **Payoff:** ~35–45% smaller download/container (~160 MiB vs 276 MiB), zero X11/ALSA/DBus/ATK Docker dependencies, **zero C++ patch maintenance**, and establishes the repeatable spot-VM build pipeline needed for Phase 2.

### Phase 2: `--bloodwright-lazy-paint` C++ Patch (~350 LOC, 2–3 Weeks)
- Implement the `kPrePaintClean` + `CommitEarlyOutReason::kFinishedNoUpdates` cut-line and `PageHandler` ref-counted triggers (`CaptureScreenshot`, `StartScreencast`/`StopScreencast`, `PrintToPDF`) with `LocalSurfaceId` activation sync and 750 ms cache-purge cooldown.
- Validate 100% pass rate against Bloodwright's Playwright conformance suite + visual regression (`toHaveScreenshot`), video, trace, `elementFromPoint`, `AXObjectCache` (`getByRole`/`ariaSnapshot`), and `page.pdf()` tests.
- Expose as an opt-in Bloodwright browser channel (`--browser=bloodwright-chromium`), keeping stock CfT `chromium-headless-shell` as the instant fallback.
