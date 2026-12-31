# Engine upstream oracles

## Cache regression checks

The [cache baseline](cache-baseline.json) uses [run 52699991048](https://github.com/quality-sh/millwright/actions/runs/52699991048). The scorer checks the 475 case IDs, 118 passes, 38 positive behavior observations and 13 asset controls. It checks each response against the origin trace, including cache hits and deliberate disconnects. It rejects new setup failures, all harness aborts, transport errors and repeated origin requests. The 81 existing setup failures remain gaps.

In [run 52968372799](https://github.com/quality-sh/millwright/actions/runs/52968372799), a setup PUT returned 502. The next request returned 409. The case already failed during setup, so the totals hid the empty origin trace. A separate HTTP/1.1 regression reproduces a 502 when a streamed PUT reuses a connection as the origin closes it. For plain HTTP the proxy retires idle connections after four seconds, before the test server's five-second keep-alive expires. This can require a fresh connection after an idle period. It cannot prevent an earlier disconnect. If the origin closes after reading the PUT, the proxy returns 502 without replay. The archived trace does not establish why that connection failed.

[Run 52970609452](https://github.com/quality-sh/millwright/actions/runs/52970609452) stalled on the four interim-response cases. They use the pinned Undici 8.12.3 dispatcher. In a direct 102 then 200 probe, Node 22.22.0 (Undici 6.23.0) recorded 102 but never delivered the final response before the deadline. Node 26.15.1 (Undici 8.14.1) delivered both. The cache shard uses Node 26.15.1. With that runtime the four prior aborts became assertion failures: the proxy did not forward the interim responses. One is required and three are optional.

If the cache client starts no request for 150 seconds or the suite takes ten minutes, the job fails and saves `cache-progress.json`. It lists cases without origin evidence and the last client activity recorded for each. The upstream ten-second test request deadline still applies.

## Lazy Paint

Chromium schedules frames by default. The [engine comparison](page.sh) explicitly sets `MW_LAZY_PAINT=1` to exercise the experimental scheduler with CBOR. Use native scheduling for shared browsers. A dialog inside an animation callback can block manual frame requests for another page until the dialog closes.

In Chromium 151.0.7922.34, issuing another frame after 500 ms while the first was still running caused `Got overlapping IssueExternalBeginFrame` and GPU process exit 133. The [two-page regressions](../../packages/millwright-runner/test/packed.test.js) check two different cases. With lazy paint, a slow callback finishes without a GPU restart. With native scheduling, a sibling click completes before a dialog closes.

### Historical measurements

[Run 52965738186](https://github.com/quality-sh/millwright/actions/runs/52965738186) tested `8d8667b` after removal of the 500 ms watchdog, before the change to native scheduling by default. Of 2,716 cases, both arms passed the same 2,687, skipped 22 and failed seven. This run did not exercise the cross-page dialog regression.

[Run 52699991048](https://github.com/quality-sh/millwright/actions/runs/52699991048) tested `69144dca5389e7d1cd992e6fd6edac9b5a3b41d9`: **2,687/2,687 stock passes matched (100.00%)**. The downloaded artifacts contain exactly the same passing IDs for stock, the shim and the prior stock baseline (run 52692501323). Both arms skipped 22 and failed seven of 2,716 paired cases, including the shared OOPIF reconnect failure. All 13 cache controls matched; the 18 required cache misses remain.

`65bb20e8eb8a3871d002810b66a83c86a3954832` requests `noDisplayUpdates: true` for normal bursts, network activity, animation and runtime callbacks. Idle pages stop ticking. Display frames cover compositor barriers, outstanding display-dependent commands and active screencasts. A timeout yields the slot without satisfying a barrier. `Another frame is pending` defers a barrier retry to the next tick; a stale reply cannot satisfy the retry.

[Run 52697348385](https://github.com/quality-sh/millwright/actions/runs/52697348385) matched 2,480/2,480 page passes and 206/207 library passes (2,686/2,687). The only lost pass was `library/capabilities.spec.ts:247`. Locally, the trace showed a pending `exitFullscreen()` call waiting for `fullscreenchange`. `69144dc` requests display updates while a runtime expression, function declaration or string argument contains a direct `.requestFullscreen(` or `.exitFullscreen(` call. This is a source-text heuristic; indirect calls can escape detection. The upstream test then passed three times locally.

On CPUs 2,3, Chrome Headless Shell 151.0.7922.34 completed four successive fresh-page grid screenshots in JSON and four in required CBOR. A separate JSON wire trace at `65bb20e` counted 34 skipped-display requests and nine display requests across four successful captures. The local CBOR selection passed 66/66: 41 screenshot regressions, 23 OOPIF cases and both CBOR cases. With `--site-per-process` and `MW_TIMEWARP_FACTOR=3`, `Animation.getPlaybackRate` returned 3. All 102 Rust tests including the 11 opt-in Chromium tests passed, as did workspace Clippy with warnings denied.

Direct CDP control with the same frame flags, four fresh pages per sequence. Each pre-capture frame acknowledged. Timeouts occurred after fonts loaded (10 s each).

| Frames after navigation, before capture | Display frames during readback | Completed |
|---|---|---:|
| Display only | None | 0/4 |
| Animate-only, then display | None | 0/4 |
| Animate-only, then display | Every 32 ms until reply | 4/4 |

A prior skipped display does not permanently wedge Chromium. A successful pre-capture frame alone does not guarantee readback progress. The older scheduler at `4151f1b` also completed 40/40 fresh-page captures in a local JSON trace without a busy reply. The original unacknowledged navigation frame did not recur in that trace. A paused-clock regression exercises the recorded timeout and busy reply sequence independently of browser timing.

## Before and after

[Run 52692501323](https://github.com/quality-sh/millwright/actions/runs/52692501323) tested `895225b79d318117d669d758a13e54f4dcfe414e` with the pinned versions below. All 15 jobs succeeded. The 2,687 stock pass IDs were identical in both runs. The shim recovered all 67 lost passes.

| Run | Page shared / stock | Library shared / stock | Combined shared / stock | Parity | Lost |
|---|---:|---:|---:|---:|---:|
| [Before](https://github.com/quality-sh/millwright/actions/runs/52688936055) | 2436 / 2480 | 184 / 207 | 2620 / 2687 | 97.51% | 67 |
| [After](https://github.com/quality-sh/millwright/actions/runs/52692501323) | 2480 / 2480 | 207 / 207 | 2687 / 2687 | 100.00% | 0 |
| [Lazy Paint](https://github.com/quality-sh/millwright/actions/runs/52699991048) | 2480 / 2480 | 207 / 207 | 2687 / 2687 | 100.00% | 0 |

Of 2,716 paired cases, both arms skipped 22 and failed seven: six expected page failures and the same unexpected OOPIF reconnect failure at `library/chromium/oopif.spec.ts:372`. The shared-cache counts below were unchanged, including 13/13 asset controls and 18 required misses.

The screenshot trace showed an unacknowledged `noDisplayUpdates` frame during navigation. After the scheduler deadline, Chromium rejected subsequent frames with `Another frame is pending`. Scheduled bursts now allow presentation and stop when idle. Navigation retains outstanding command IDs until reply or detach. Explicit site isolation uses Chromium's own compositor without injected frames. CBOR conversion now returns a session-scoped error for excessively deep results and skips invalid UTF-8 in text while preserving tagged binary data.

Local checks on CPUs 2,3: fresh-page grid captures completed 4/4 in each transport. The paired selection matched all 30 stock passes, including 23 OOPIF cases, both CBOR regressions and the sticky-header click. The click also passed before the change, so its original timeout remains unexplained. A separate candidate screenshot sweep passed 85/86; `elementhandle-screenshot.spec.ts:273` timed out waiting for stability. Lines 255 and 273 and the sticky-header case subsequently passed three times each on both arms. The Actions result measures one run, not a flake rate.

## Original run and divergence details

Engine `d407f07e869cd9356bcbf5c1e9b7eee8a41e89c9`, locked debug binaries. [Actions evidence](https://github.com/quality-sh/millwright/actions/runs/52688936055) at `3e0315ac628f8d4928d9ab43c4cf152b8b2010ea`. The branch push started the workflow. Local checks inherited CPU affinity 2,3.

## Browser

[Playwright v1.62.1](https://github.com/microsoft/playwright/tree/26a9e470a7b3c7822084b09fb7f13902c5f37b51/tests/page), `26a9e470a7b3c7822084b09fb7f13902c5f37b51`. Both arms use published `@playwright/test@1.62.1` and Chrome Headless Shell 151.0.7922.34 (revision 1234). The fixture imports resolve to the published core bundle via symlink. The candidate executable runs the shim's built-in begin-frame scheduler with `MW_PIPE_FORMAT=cbor` and `MW_REQUIRE_CBOR=1`. No retries, snapshot updates or upstream test edits. One worker per shard, stock first.

Pass means raw `passed`, excluding skips and expected failures. Parity is the fraction of stock passes that also passed on the shim, paired by test ID. Library cases supplement `tests/page/` for CDP sessions, OOPIF, touch, downloads, popup, tracing, capabilities, CSP, viewport and devices.

The Actions job for shard 3 failed because the initial guard rejected zero tests. Playwright assigned the whole group spanning its boundary to shard 2. Local `--shard=3/12` confirmed empty discovery on both arms after correcting the guard. The scorer accepts a missing candidate report only for an empty stock shard and requires 2,716 distinct paired IDs overall.

### Actions results

Both merged ID lists exactly matched independent local discovery, including all 132 page spec files. Six page tests failed as expected on both sides. The library had one shared unexpected failure. No candidate-only passes. All 67 lost stock passes are detailed below; a difference on one run alone does not prove causation.

| Scope | Cases | Stock pass | Shim pass | Both pass | Parity | Lost | Skipped both |
|---|---:|---:|---:|---:|---:|---:|---:|
|tests/page|2505|2480|2436|2436|98.226%|44|19|
|tests/library selection|211|207|184|184|88.889%|23|3|
|Combined|2716|2687|2620|2620|97.507%|67|22|

### Local pilot and Actions: page screenshot

Local: stock 128/128; candidate 109/128; shared 109 (85.156%). Frame hierarchy, dialog, mouse, wheel and Chromium session specs matched. All local differences were in `page/page-screenshot.spec.ts`. Actions had 31 timeouts in this file. Snippet: `Error: page.screenshot: Test timeout of 30000ms exceeded.` Line 504 had a 90000ms deadline; line 532 reported `locator.screenshot` and 541 `elementHandle.screenshot`.

**Both local and Actions (17):**

| Line | page screenshot |
|---:|---|
|31|should work @smoke|
|154|should clip rect with fullPage|
|212|should run in parallel|
|230|should take fullPage screenshots|
|239|should take fullPage screenshots and mask elements outside of it|
|282|should produce a valid webp screenshot|
|356|should work for canvas|
|394|should work for webgl|
|411|should work while navigating|
|430|path option should work|
|446|path option should detect jpeg|
|504|should take fullPage screenshots during navigation|
|532|mask option › should work with locator|
|561|mask option › should mask inside iframe|
|591|mask option › should remove mask after screenshot|
|629|mask option › should work when mask color is not pink #F0F|
|653|mask option › should remove elements based on attr|

**Local only (2):** 258 `page screenshot › should allow transparency`; 941 `page screenshot animations › should wait for fonts to load`.

**Actions only (14):**

| Line | page screenshot |
|---:|---|
|140|should clip rect|
|170|should clip elements to the viewport|
|250|should restore viewport after fullPage screenshot|
|275|should render white background on jpeg file|
|290|path option should detect webp|
|313|should allow transparency with webp|
|404|should work for translateZ|
|424|should work with iframe in shadow|
|438|path option should create subdirectories|
|496|should work with Array deleted|
|524|mask option › should work|
|541|mask option › should work with elementhandle|
|550|mask option › should mask multiple elements|
|638|mask option › should hide elements based on attr|

**Local isolation:** in one browser per arm, open four successive fresh pages with `browser.newPage()`, set a 500×500 viewport, navigate to the local `tests/assets/grid.html` file, take a screenshot with a 10 s deadline, close the page. Stock completed 4/4, also 4/4 with `--run-all-compositor-stages-before-draw --disable-threaded-animation`. The shim completed only the first screenshot in both JSON and CBOR modes. All six timeouts occurred after `fonts loaded`. This implicates behavior shared by both shim transports, consistent with begin-frame scheduling. It does not isolate a line of Rust or demonstrate a CBOR-specific defect.

### Actions: OOPIF launch incompatibility

All 23 candidate-only failures in `library/chromium/oopif.spec.ts` have the same Chromium diagnostic: `Frame control is not compatible with --site-per-process switch.` The shim adds `--enable-begin-frame-control`; Chromium exits before the assertions. Line 65 skipped on both. Both failed line 372, `should allow to re-connect to OOPIFs with CDP when iframes were there already`, `Expected: 1 Received: 0`.

| Line | Test |
|---:|---|
|26|should report oopif frames|
|33|should handle oopif detach|
|46|should handle remote -> local -> remote transitions|
|84|should expose function|
|96|should emulate media|
|106|should emulate offline|
|116|should support context options|
|138|should respect route|
|150|should take screenshot|
|158|should load oopif iframes with subresources and route|
|164|should report main requests|
|202|should support exposeFunction|
|214|should support addInitScript|
|226|should click a button when it overlays oopif|
|233|should report google.com frame with headed|
|259|ElementHandle.boundingBox() should work|
|282|should click|
|299|contentFrame should work|
|309|should allow cdp sessions on oopifs|
|324|should emit filechooser event for iframe|
|339|should be able to click in iframe|
|353|should not throw on exposeFunction when oopif detaches|
|363|should intercept response body from oopif|

### Actions: other page divergences

The two closed-target failures reproduced locally with native CBOR and passed with the same shim switched to JSON. The sticky-header case passed with both transports and then passed four more paired stock/CBOR trials. Its cause is uncertain.

| File:line | Test | Snippet |
|---|---|---|
|page-evaluate.spec.ts:442|should throw for too deep reference chain 2|`Target page, context or browser has been closed` instead of `Cannot serialize result: object reference chain is too long.`|
|page-network-request.spec.ts:235|should work with binary post data and interception|`page.evaluate: Target page, context or browser has been closed`|
|page-click.spec.ts:378|should click the button behind sticky header|`page.click: Test timeout of 30000ms exceeded` waiting for visible, enabled and stable|
|page-add-locator-handler.spec.ts:184|should work with toHaveScreenshot|`expect(page).toHaveScreenshot(expected) failed` / `Timeout 10000ms exceeded`|
|expect-matcher-result.spec.ts:312|toHaveScreenshot should populate matcherResult|`Expected - 2` / `Received + 0` (two missing attachments)|

### Actions: element screenshot

`page/elementhandle-screenshot.spec.ts`, `element screenshot`. Snippet: `Error: elementHandle.screenshot: Test timeout of 30000ms exceeded.` Line 213 also timed out in `page.evaluate`; line 245 reported only `page.evaluate: Test timeout of 30000ms exceeded.`

| Line | Test |
|---:|---|
|29|should work|
|38|should work with webp|
|50|should work when main world busts JSON.stringify|
|135|should scroll element into view|
|213|should wait for visible|
|245|should wait for element to stop moving|
|263|path option should create subdirectories|
|273|should prefer type over extension|

## Shared cache

[http-tests/cache-tests](https://github.com/http-tests/cache-tests/tree/39450150029596b5da5bb4a380d91e06c9844faa), `39450150029596b5da5bb4a380d91e06c9844faa`. The upstream runner in shared mode targets the reverse address printed by `mw-asset-proxy --asset-cache --sut-origin=<upstream server>`. Statuses use upstream `determineTestResult` with dependency masking off. Yes/no denotes a behavior question. Setup failures do not establish whether the tested behavior works.

**Coverage limit:** the official client inserts `Pragma: foo` and `Cache-Control: nothing-to-see-here` to defeat browser caching. Either header excludes a request from this proxy's cache. The default UUID path also lacks an asset suffix. Official cases alone cannot establish shared-cache safety.

Separate probes use the same upstream origin's configuration API, distinct response bodies, new connections and `/bundle.js` URLs without synthetic cache-defeating headers. A public fresh hit must return A again. Other reads must return B, or C after POST. These are targeted checks, not upstream passes.

Local: 475 cases; 118 pass, 18 required failures, 142 optional failures, 38 yes, 74 no, 81 setup failures and 4 harness aborts. All 18 required failures expected a cache hit. One setup PUT returned 502 and the subsequent request returned 409. All 13 asset probes matched, including the public hit.

### Actions scorecard

Categories overlap. Cache-Control covers `cc-*`, ETag is `conditional-inm`, Cookie includes Set-Cookie and Set-Cookie2, Age includes parsing and `other-age-*`. Miss is a subset across statuses with the exact assertion `does not come from cache`.

| Group | Pass | Required fail | Optional fail | Yes | No | Setup fail | Harness fail | Miss |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
|Cache-Control|18|2|20|11|16|3|0|34|
|Vary|15|0|12|0|0|0|0|12|
|ETag|0|2|7|1|10|1|0|14|
|Authorization|1|0|3|0|0|0|0|3|
|Cookie|0|0|2|0|0|4|0|4|
|304 updates|0|0|0|0|0|21|0|0|
|POST invalidation|1|0|1|2|0|0|0|1|
|Age|6|11|0|2|1|0|0|11|
|Expires|15|0|12|0|1|0|0|13|
|Pragma|0|0|0|0|5|0|0|5|
|All 475|118|18|142|38|74|81|4|264|

**No unsafe reuse observed.** All 18 required failures, 137 optional failures, 50 negative observations and 59 setup failures were explicit misses. All 21 update304 setups lacked a conditional request. `interim-102`, `interim-103`, `interim-not-cached` and `interim-no-header-reuse` aborted. These gaps preclude a general safety or RFC conformance claim.

**Asset controls: 13/13.** Public hit confirmed. No cross-request reuse for private, conflicting public/private, no-store, no-cache, max-age=0, excessive Age, Authorization, changed Cookie, Set-Cookie, changed X-User under Vary or changed Accept-Encoding under Vary. POST invalidated the warmed URL.

## Recompute

```sh
gh run download 52688936055 --pattern 'evidence-*' -D /tmp/mw-engine-oracles/gha
node conformance/engine-oracles/score.mjs /tmp/mw-engine-oracles/gha
gh run download 52692501323 --pattern 'evidence-*' -D /tmp/mw-engine-oracles/v2
node conformance/engine-oracles/score.mjs /tmp/mw-engine-oracles/v2
gh run download 52699991048 --pattern 'evidence-*' -D /tmp/mw-engine-oracles/lazy
node conformance/engine-oracles/score.mjs /tmp/mw-engine-oracles/lazy
```
