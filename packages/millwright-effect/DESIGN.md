# Effect-aware Playwright, as an optional package

`packages/millwright` stays a drop-in Playwright runner. No fixture patch,
browser injection, scheduler change, or Effect dependency lives there. A test
opts in with `testEffect`, or passes a Playwright `Browser` to `layer(browser)`. A test build
of the app opts in independently by attaching its **actual** registry. Both
sides use Effect 4.1.3; Playwright 1.62.1 supplies abortable operations.

## Three imports, three authorities

| Import | Surface |
| --- | --- |
| `@millwright/effect` | `layer(browser)`, `MillwrightContext`, `MillwrightPage`, `EffectBridge`, errors and wire schemas |
| `@millwright/effect/browser` | `attachAtomRegistry`, `createHttpApiObserver`, `instrumentAtomHttpApi`; no runner imports at runtime |
| `@millwright/effect/test` | `testEffect(name, effect, options?)`, `allowEffectErrors(tags)` and `expectApiError(tag)` |

Each authority is a `Context.Service`. `MillwrightContext.layer(browser)`
borrows the browser and owns a fresh context and its page. **4.1.3 has no
`Layer.scoped`**: `Layer.effect` supplies the scope for `Effect.acquireRelease`.
Closing the context releases its pages on success, failure, interruption, or
partial acquisition. `layer(browser)` hides that raw capability and shares
one page between the exposed services:

* `EffectBridge.layer(page)` owns cross-realm reads, schema validation,
  settlement, failure policy and reset. `getSnapshot` is a single evaluation.
* `MillwrightPage.layer` closes over context and bridge. One promise boundary,
  `page.use(label, (raw, signal) => promise)`, preserves the result, adds a
  `Playwright.<label>` span and enriches timeouts. `goto`, `click`, `fill`,
  `expectVisible` and `expectText` use that boundary. Forward `signal` to
  cancellable Playwright calls; interruption cannot stop an arbitrary promise.

```ts
const title = yield* page.use("title", (raw, signal) =>
  raw.getByRole("heading").innerText({ signal }))
```

## Test runner and typed actions

`testEffect` borrows Playwright's browser fixture and supplies `MillwrightPage`
plus `EffectBridge`. An optional Layer consumes those services and supplies
application capabilities. Failures attach `millwright.json` with the complete
cause and a bounded snapshot before the browser context closes. Playwright
reports the first error with Effect call sites. The example in `test/users.ts`
uses an Effect service because it owns navigation, selectors, and the policy for
what counts as a successful save. The endpoint and schemas are ordinary values.

```ts
const options = { layer: UsersPage.layer.pipe(Layer.provide(TestServer.layer)) }

testEffect("save user", Effect.gen(function* () {
  yield* (yield* UsersPage).save("ok@example.com")
}), options)

testEffect("invalid email", Effect.gen(function* () {
  const users = yield* UsersPage
  yield* users.save("bad").pipe(
    Effect.catchTag("ValidationError", err => users.expectErrorBanner(err.message))
  )
}), options)
```

`page.apiAction("users", save, SaveError)` wraps the whole fill/click/wait
sequence. It samples the failure counter before starting, so the next action
ignores earlier failures even when the history buffer rolls over. It monitors
all new failures on the page, not just the selected endpoint. For matching
routes it decodes the JSON payload with the shared `Schema.Union` from
`test/api.ts`. The endpoint supplies the error **type**; its runtime `error`
set erases schema types in 4.1.3, so the shared decoder supplies the checked
conversion back to error instances. This example uses JSON-stable fields.
Other routes, malformed payloads, defects and undeclared statuses retain
`EffectApiFailureError`. Playwright failures remain in the error channel too.
`catchTag` handles only the selected rejection; no global allowlist changes.
The monitor ends with the action. Use a fresh action for a new request; do not
navigate or replace the attached registry during one.

`TestServer.layer` owns the loopback listener with `Effect.acquireRelease`.
The runner builds the custom layer inside its browser scope. For an explicit
server-first graph, `layer(browser).pipe(Layer.provideMerge(TestServer.layer))`
acquires the server before the context. The teardown tests observe page close
before listener close on success, typed failure and interruption.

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
  getSnapshot(): { waiting: string[]; inFlight: Endpoint[]; failureCount: number; failures: Failure[] }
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
`PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers taskset -c 4,5 npm test`.
The suite gates a request to verify pending diagnostics, then uses 80 ms
responses. It measures both request-to-error and full action latency against
a 5 s locator timeout (250 ms full-action ceiling). The fixture explicitly
turns an undeclared 500 into a defect; the client normally reports an
`HttpClientError`. `test/users.types.ts` checks endpoint coverage at compile
time, including a negative case for a missing handler.
