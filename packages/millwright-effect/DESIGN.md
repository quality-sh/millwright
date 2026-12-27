# Effect-aware Playwright, as an optional package

`packages/millwright` stays a drop-in Playwright runner. No fixture patch,
browser injection, scheduler change, or Effect dependency lives there. A test
opts in by passing a Playwright `Browser` to `@millwright/effect`. A test build
of the app opts in independently by attaching its **actual** registry. Both
sides use Effect 4.1.3; Playwright 1.62.1 supplies abortable operations.

## Three imports, three authorities

| Import | Surface |
| --- | --- |
| `@millwright/effect` | `layer(browser)`, `MillwrightContext`, `MillwrightPage`, `EffectBridge`, errors and wire schemas |
| `@millwright/effect/browser` | `attachAtomRegistry`, `createHttpApiObserver`, `instrumentAtomHttpApi`; no runner imports at runtime |
| `@millwright/effect/test` | `allowEffectErrors(tags)` and `expectApiError(tag)` |

Each authority is a `Context.Service`. `MillwrightContext.layer(browser)`
borrows the browser and owns a fresh context and its page. **4.1.3 has no
`Layer.scoped`**: `Layer.effect` supplies the scope for `Effect.acquireRelease`.
Closing the context releases its pages on success, failure, interruption, or
partial acquisition. `layer(browser)` hides that raw capability and shares
one page between the exposed services:

* `EffectBridge.layer(page)` owns cross-realm reads, schema validation,
  settlement, failure policy and reset. `getSnapshot` is a single evaluation.
* `MillwrightPage.layer` closes over context and bridge. Its named `Effect.fn`
  actions (`goto`, `click`, `fill`, `expectVisible`, `expectText`) translate
  Playwright promises, propagate cancellation and add timeout diagnostics.
  `withTimeoutDiagnostics(signal => promise)` extends that policy to other
  operations. No service is needed for a selector, endpoint or failure record.

## App contract

```ts
const attachment = attachAtomRegistry(registry)
class Users extends AtomHttpApi.Service<Users>()("Users", {
  api, httpClient: FetchHttpClient.layer,
  ...instrumentAtomHttpApi(attachment, request => routes(request.method, request.url))
}) {}
// On app teardown: attachment.detach()
```

`routes` is an application-supplied total function returning `{group, endpoint}`.
The transforms do not receive the schema identifiers. Use an explicit route
table rather than guessing from URL segments. Install only in test builds:
decoded error payloads can contain sensitive data.

One attachment per document installs `window.__millwright.effect`:

```ts
type Endpoint = { group: string; endpoint: string }
type Failure = Endpoint & { _tag: string; status: number | null; payload: unknown }
interface Bridge {
  getSnapshot(): { waiting: string[]; inFlight: Endpoint[]; failures: Failure[] }
  resetRegistry(): void
}
```

Attachment seeds from `getNodes()`, chains `onNodeAdded`/`onNodeRemoved` and
restores both on detach. Membership changes do not signal value changes.
Every read samples each node's `valueOption()` and checks
`AsyncResult.isAsyncResult` and `AsyncResult.isWaiting`. This neither runs
lazy atoms nor pins them with subscriptions. Label important atoms with
`Atom.withLabel`. `waitForSettled` reads immediately and repeats on a 10 ms
Effect schedule only while either waiting list is nonempty. The condition is
exact at the sample, with no idle window. It says nothing about future timers,
untracked fetches, or a framework's next paint. Trigger work before waiting;
use a locator assertion for the rendered result.

`AtomHttpApi.Service` forwards both transforms to `HttpApiClient.make`.
`transformClient` registers a request before I/O, saves status on success,
and records transport failures. `transformResponse` observes the decoded exit,
including a real `Schema.TaggedError` on a declared error status. The observer
correlates by endpoint fiber ID, **not** completion order. This relies on
4.1.3's same-fiber execution for ordinary decoded endpoints. Concurrent fibers
are independent. Middleware that forks execution, streaming and `response-only`
are outside the supported contract; fiber termination removes orphan entries.
Observed `TimeoutError` tags survive, defects become `Defect`, and interruption
alone is not a failure. An outer timeout that only interrupts the HTTP fiber
cannot be distinguished from cancellation here. Status is null before headers.
The last 32 failures retain JSON-safe payloads; cyclic values fall back to text.

## Failure policy

**Default:** `PlaywrightTimeoutError` contains the original message and a
snapshot of stuck labels, active endpoints and recent failures. Diagnostics
have a 250 ms budget; an absent or broken bridge cannot replace the timeout.
Other `Schema.TaggedError` cases are `NavigationError` for navigation rejection,
`PageCrashError` for a reported crash, and `PlaywrightActionError` for other
actions, acquisition and protocol errors.

**Opt in:** `page.expectVisible("#saved", 5000).pipe(page.failFast)` competes
with `bridge.failOnUnexpectedApiError()`. `Effect.race` chooses the first
**success**, so both contenders return `Effect.exit` and the winner's cause
is restored. Interruption aborts the losing Playwright operation via its
`AbortSignal`. It cannot undo an already dispatched click. Use this policy
after navigation, once the bridge exists.

```ts
yield* page.expectVisible("#saved").pipe(
  page.failFast,
  Effect.catchTag("EffectApiFailureError", e => Effect.fail(e.failure))
)
// For an intentional rejection in a separate scenario:
yield* page.expectText("output", "Invalid email").pipe(
  page.failFast, allowEffectErrors(["ValidationError"])
)
const failure = yield* expectApiError("ValidationError")
```

`bridge.allowErrors` is the same fiber-local combinator. It suppresses
fail-fast, not diagnostics. The monitor scans retained history so a failure
between click and wait is visible. Catching or allowing it does not consume it;
reset before a new scenario. `expectApiError` waits for settlement and matches
by tag in that history.

## Warm tabs and evidence

`resetRegistry()` rejects active HTTP calls, runs `registry.reset()` and
clears failures. Use it only for an app that can remount its subscriptions
and recreate state from atoms. It does not reset DOM, cookies, storage, module
globals, preloaded serialization or backend state. Fresh contexts are the
default isolation boundary.

From this directory run `npm ci`, `npm run typecheck`, then
`CHROMIUM=/path/to/chrome-headless-shell npm test` (omit `CHROMIUM` for
Playwright's installed Chromium). The local server gates the first response
to prove the pending condition, then returns a declared 422. Later calls model
80 ms latency. The test verifies failure details, abort propagation, a 300 ms
ceiling against a 5 s wait, the allowed banner, a fresh counter on the same
page and context cleanup.

Future work: drive an app-provided `TestClock` separately from runner deadlines,
seed serializable atoms via `Hydration` after reset, and propagate `Tracer`
span context across the bridge for a single action-to-request trace.
