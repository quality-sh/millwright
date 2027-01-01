# Millwright

Millwright is a drop-in Playwright test runner that scales unmodified Playwright suites from small runners to large multi-core hosts and multi-runner fleets while keeping each test isolated. This glossary separates upstream Playwright and Chromium concepts from Millwright-specific concepts.

## Playwright compatibility

**Playwright defines behavior. Millwright optimizes execution.**

The installed version of stock Playwright sets the expected behavior for each test.
Millwright can change how it schedules work and shares browser processes. It must
keep the same test selection, identities, isolation, fixture and hook behavior,
timeouts, retries, results and diagnostics. For example, `--last-failed` must
select the same tests when a user switches runners in either direction.

Restore one-to-one compatibility before adding further optimizations. A faster
run or a higher pass count cannot compensate for a regression in another test.

## Upstream Playwright and Chromium Terms

**Playwright Worker**:
A Playwright execution slot that runs test groups and manages fixtures.
_Avoid_: Slot process, runner thread

**Test Group**:
Playwright's schedulable unit of tests that share worker configuration and execution order.
_Avoid_: Shard unit, job batch

**Browser Context**:
An isolated Playwright and Chromium session with separate cookies, storage, and permissions.
_Avoid_: Tab session, browser profile

**Chromium**:
The stock upstream browser engine controlled by Playwright.
_Avoid_: Stock browser, default engine

## Millwright-Specific Terms

**Virtual Mode**:
A Millwright runner mode that hosts multiple Playwright workers inside one Node runtime instead of one OS runtime per worker.
_Avoid_: Single-isolate mode, in-process mode

**Browser Pool**:
A Millwright layer above Chromium that shares Chromium instances across compatible workers while giving each test an isolated browser context.
_Avoid_: Shared browser root, Chromium cache

**Standby Context**:
A clean browser context opened ahead of time by Millwright's browser pool before a test claims it.
_Avoid_: Pre-warmed context, warm slot

**Asset-Cache Mode**:
An opt-in Millwright mode that routes Chromium HTTP traffic through a local loopback memory proxy for explicit RFC 9111 public responses.
_Avoid_: Loopback cache, HTTP interceptor

**Local Scheduler**:
Millwright's deterministic single-host dispatch engine that assigns Playwright test groups to worker slots without duplicates and preserves serial sequence.
_Avoid_: Rust scheduler, host dispatcher

**Adaptive Mode**:
An opt-in Millwright mode in which the local scheduler monitors host memory, CPU, and latency and lowers active workers during high pressure down to a floor of one.
_Avoid_: AIMD mode, pressure throttle

**Multi-Runner Mode**:
A Millwright execution mode where parallel runners claim test groups dynamically from a coordinator instead of splitting suites into static Playwright shards.
_Avoid_: Work-stealing mode, dynamic sharding

**Coordinator**:
Millwright's central lease server for multi-runner mode that grants exclusive test-group leases, releases expired leases, and enforces a global error limit across runners.
_Avoid_: Rust coordinator, lease broker

**Lazy-Paint Mode**:
An opt-in Millwright mode on stock headless Chromium that pulses serialized `noDisplayUpdates` begin-frame ticks during normal test steps and enables full display paint on demand for screenshots, screencasts, and PDFs.
_Avoid_: No-paint fork, Millwright Chromium, pre-paint cut

**Bytecode-Cache Mode**:
An experimental Millwright mode (`--v8-code-cache`) that uses a RAM profile per slot. The reset clears Chromium's HTTP cache as well as site storage. On Chromium 151.0.7922.34, the slot stayed warm but the next test did not reuse compiled code.
_Avoid_: Persistent profile reuse, shared browser profile

**Packed-Renderer Mode**:
An opt-in Millwright mode (`--pack-renderers`) on stock Chromium that packs concurrent tests onto a fixed pool of warm Chromium renderer processes while isolating each test on its own synthetic loopback origin rewritten transparently by Millwright's local HTTP proxy.
_Avoid_: Single-process Chromium, shared origin mode

**Timewarp Mode**:
An opt-in Millwright mode (`--timewarp[=factor]`) on stock Chromium that scales client-side JS timers (up to a configurable watchdog cap), virtual `Date`/`performance` clocks, and CDP CSS/Web Animations playback rate by a constant factor so UI debounces and animations complete faster without changing real backend I/O.
_Avoid_: Fake clock mode, instant timers
