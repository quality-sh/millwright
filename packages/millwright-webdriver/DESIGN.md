# Millwright WebDriver Classic PoC

Run one loopback server per job. Use Node 22.22+, OpenSSL and Playwright Core 1.62.1's **Chromium Headless Shell** (revision 1234). Set `PLAYWRIGHT_BROWSERS_PATH` to the installed browser directory, or `CHROME_BIN` to the shell executable. From `packages/millwright-webdriver`:

```sh
npm ci
npm run build
npm test
PACK=1 npm test
npm start
# Instead, for a trusted single-origin fixture:
BASE_URL=http://127.0.0.1:3000 npm start -- --pack-renderers
```

`PORT` defaults to 4444. Use the root URL directly. Each line below creates a remote driver with ordinary Chrome options. Only JS was exercised; these are connection examples, not cross-binding certification.

```text
Java    new RemoteWebDriver(new URL("http://127.0.0.1:4444"), new ChromeOptions());
Python  webdriver.Remote(command_executor="http://127.0.0.1:4444", options=webdriver.ChromeOptions())
C#      new RemoteWebDriver(new Uri("http://127.0.0.1:4444"), new ChromeOptions());
Ruby    Selenium::WebDriver.for(:remote, url: 'http://127.0.0.1:4444', options: Selenium::WebDriver::Chrome::Options.new)
JS      await new Builder().forBrowser('chrome').usingServer('http://127.0.0.1:4444').build()
```

## Lifecycle and trust

* `server.ts` wraps JSON in `{value}`, negotiates a limited Chrome capability set, and queues commands FIFO per random session ID. `session.ts` owns one page, frame selection, timeouts and input state. `dom.ts` keeps element identity in the current document under a session-specific key. References use `element-6066-11e4-a52e-4f735466cecf`; detached nodes and replaced documents go stale. DELETE drains earlier commands and disposes the lease. Always quit drivers; there is no abandoned-session reaper.
* `engine.ts` calls Millwright directly. One `sharedBrowserPool` root, `warmContextPool` blank context/page refill, and a **disposable BrowserContext per session** by default. Playwright drives input and navigation. A dedicated CDP session feeds `LazyPaintDriver`; screenshots demand display frames. `experimentArgs('chromium-combo')` merges lifecycle flags without setting window size and `--js-flags=--single-threaded --battery-saver-mode` after packed options.
* `sharedAssetProxy` caches eligible HTTP responses. Set `MILLWRIGHT_HTTPS_CACHE_ORIGIN=https://host:port` to opt in one exact HTTPS origin (no trailing slash). `localIdentity` generates an ephemeral SPKI exception; Node validates upstream TLS. Other non-packed HTTPS origins tunnel. Use a dedicated trusted job: no authentication, public listener or tenant boundary is provided.
* `--pack-renderers` chooses `PackedRendererPool`, K=4 (a Chromium hint), rewrite mode, persistent temporary profile, packed V8 cache and zero-churn targets. The mode uses **one shared context** with distinct per-lease synthetic `.localhost` origins. It replaces disposable contexts and their standby pool. WebDriver URLs are mapped back, but JS sees aliases. Domain cookies, OAuth, CORS, CSP, service workers and third-party frames can differ. Use only with compatible trusted fixtures. Eligible immutable scripts can share bytecode; these timings do not measure V8 cache consumption.

## Classic compatibility

`interop.mjs` uses unmodified `selenium-webdriver` 4.36.0 plus direct HTTP checks. Passing this slice does not establish WPT conformance.

| Surface | Exercised | Limits or untested paths |
|---|---|---|
| Sessions | status, create, quit, invalid ID, concurrent cookie/localStorage and handle isolation | Chrome only; partial alwaysMatch/firstMatch validation, no custom launch options or mandatory BiDi |
| Navigation | URL get/set, title, back, forward, refresh, page-load timeout | normal load only |
| Find | CSS, XPath, link and partial link, tag, ID via Selenium, plural, implicit wait, missing, invalid selector, stale | direct ID extension and element-scoped search implemented; no shadow roots |
| Elements | click, clear, sendKeys, text, name, attribute/property, displayed, enabled, selected, rect | Playwright actionability and approximate text/visibility, incomplete special keys, no uploads or `/se/file` |
| JS and paint | sync, callback async, element argument/result, script timeout, viewport PNG | limited clone semantics; timeout does not interrupt running JS; no element screenshot |
| Frames and windows | iframe by element/index, parent/default, handles, viewport rect | one window, position fixed at zero; no popup switching, native alerts or prompt handling |
| State | cookie add/read/list/delete, script storage, timeout read/write | current top-level host; incomplete domain/path/SameSite semantics |
| Actions | keyboard ticks and release | basic viewport mouse move/left button and pauses implemented; no full source synchronization, relative pointer, touch or wheel |
| Proxy | HTTP fixture, pooled HTTPS immutable script with two sessions | no certificate or network-observability parity |

## Paired wait-heavy SPA

From this directory with Python 3 and `psutil`, run `taskset -c 4,5 python3 bench.py`. `results.jsonl` contains the measured cells. Linux, Intel i7-7700K, two logical CPUs, Node 22.22.0, shell 151.0.7922.34. One cold process per cell, rotating arm order, same 32 journey IDs at each width, no retries. Each worker takes the next ID after quit. `journeys.mjs` starts the repository's `bench/spa-wait/spa-server.mjs` and the HTTP endpoint in the client process. Selenium verifies login redirect, immutable bundles, tenant, initial project count, creation, refreshed count, project visibility and logout redirect. Four API waits total 1.1 s. One block is descriptive, not a confidence interval.

**Fresh** is the same WebDriver adapter launching a new stock Playwright Chromium shell per session, without pooling, proxy or lazy paint. ChromeDriver was unavailable. This compares browser lifecycle and optimization bundles, not ChromeDriver throughput. **Pool** and **packed** are the two server modes above.

Wall includes Node startup through last child exit, including teardown and sampling granularity. Throughput is passes per wall minute. p95 is nearest rank across attempted session lifetimes from Builder through quit. CPU sums user + system via Linux `wait4` with a child subreaper, including client, server, fixture and browser descendants. Peak is summed process-tree RSS sampled at ~50 ms intervals; it double-counts shared pages and can miss brief peaks. The external Python sampler is excluded from CPU and memory.

The original W=32 block hit two 1 s pooled click timeouts (30/32, 6.509 s, 276.5 passes/min, 11.052 CPU s, 5917 ms p95, 4123 MiB). One had already delivered input. The adapter now allows up to 30 s within the page-load timeout, without replaying the click. The table uses the complete `WIDTH=32` rerun for all three arms; W=4/8/16 are the original passing cells. `initial-w32.jsonl` preserves the initial block.

| W | Mode | Pass | Wall s | Pass/min | CPU s | p95 ms | Peak RSS MiB |
|--:|:--|--:|--:|--:|--:|--:|--:|
| 4 | fresh | 32/32 | 19.257 | 99.7 | 21.323 | 2452 | 2123 |
| 4 | pool | 32/32 | 16.157 | 118.8 | 15.769 | 2231 | 1146 |
| 4 | packed | 32/32 | 14.922 | 128.7 | 14.409 | 2500 | 1216 |
| 8 | fresh | 32/32 | 14.261 | 134.6 | 20.659 | 3541 | 4052 |
| 8 | pool | 32/32 | 10.463 | 183.5 | 13.286 | 2788 | 1594 |
| 8 | packed | 32/32 | 9.998 | 192.0 | 12.133 | 3263 | 1234 |
| 16 | fresh | 32/32 | 11.601 | 165.5 | 20.146 | 6775 | 7900 |
| 16 | pool | 32/32 | 7.787 | 246.6 | 11.919 | 4261 | 2520 |
| 16 | packed | 32/32 | 7.394 | 259.7 | 10.965 | 4493 | 1253 |
| 32 | fresh | 32/32 | 11.169 | 171.9 | 20.370 | 10639 | 15630 |
| 32 | pool | 32/32 | 6.687 | 287.1 | 11.347 | 6152 | 4346 |
| 32 | packed | 32/32 | 6.291 | 305.2 | 10.107 | 5697 | 1260 |

At W=32, default pooling cut wall by 40.1% and CPU by 44.3% vs fresh. Packing saved a further 5.9% wall and 71.0% summed RSS vs pooling, but raised p95 vs pooling at W=4/8/16. In every block upstream asset fetches fell from 96 to 3. Prefer disposable contexts unless the fixture tolerates synthetic origins.
