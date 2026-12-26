# Millwright Chromium (`millwright-headless-shell`) — Phase 2 Build & Patchset

Millwright Chromium is an optional Millwright-patched headless Chromium engine built with pure Ozone headless GN arguments (`chromium/args/headless-ozone.gn`) and two minimal, opt-in C++ patches (~450–650 LOC total):

1. **`--millwright-lazy-paint`** (`chromium/patches/0001-millwright-lazy-paint.patch`, implements `rule_mw_chromium_prepaint_cut`):
   - Runs Blink lifecycle through `DocumentLifecycle::kPrePaintClean` (preserving 100% DOM, LayoutNG, `getBoundingClientRect()`, `requestAnimationFrame`, `PaintLayer::HitTest`, `ResizeObserver`, `IntersectionObserver`, and `AXObjectCacheImpl` accessibility parity).
   - Short-circuits paint/compositor commit in `cc::ProxyMain::BeginMainFrame()` via `CommitEarlyOutReason::kFinishedNoUpdates` while `paint_demand_count_ == 0`.
   - Ref-counted `paint_demand_count_` on `content::RenderWidgetHostImpl` automatically wakes full paint + Viz surface activation on the three pixel-producing CDP commands (`Page.captureScreenshot`, `Page.startScreencast` / `Page.stopScreencast`, and `Page.printToPDF`) with a 750 ms cooldown before purging tile caches.

2. **`--millwright-shared-code-cache`** (`chromium/patches/0002-millwright-shared-v8-code-cache.patch`, implements `rule_mw_chromium_shared_v8_cache`):
   - Shares immutable compiled V8 script bytecode read-only across fresh isolated `BrowserContext`s inside a pooled browser instance, keyed by `(script_url, response_content_hash)`.
   - Keeps per-context cookies, storage, renderer memory, and V8 heaps strictly isolated.

## Using a Custom Build with Millwright

Point Millwright at a built `millwright-headless-shell` binary via either:
- `MILLWRIGHT_CHROMIUM_BIN=/path/to/millwright-headless-shell`
- Installing into `~/.cache/millwright/chromium/millwright-headless-shell`

Enable opt-in modes from the CLI:
```sh
millwright test --lazy-paint --shared-code-cache
```

When no custom `millwright-headless-shell` binary is present, Millwright falls back transparently to stock Playwright `chrome-headless-shell`.

## Building & Verifying Capture Parity

Trigger `.github/workflows/build-chromium.yml` via GitHub Actions `workflow_dispatch` with a target Chromium milestone tag (e.g. `136.0.7103.92`). Every release build must pass `conformance/millwright-cases/chromium-capture-parity.spec.mjs` before artifact publication.
