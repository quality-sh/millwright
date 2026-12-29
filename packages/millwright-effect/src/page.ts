import { expect, type Browser, type Page } from "@playwright/test"
import { Context, Effect, Layer, Schema } from "effect"
import type { HttpApiEndpoint } from "effect/http-api"
import { diagnosticSnapshot, EffectBridge } from "./bridge.js"
import {
  type EffectApiFailureError,
  NavigationError,
  PageCrashError,
  PlaywrightActionError,
  PlaywrightTimeoutError,
} from "./errors.js"

// @provenance rule: rule_mw_effect_release
const acquire = Effect.fn("MillwrightContext.acquire")(function* (browser: Browser) {
  const context = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => browser.newContext(), catch: PlaywrightActionError.fromCause }),
    (context) =>
      Effect.tryPromise({ try: () => context.close(), catch: PlaywrightActionError.fromCause }).pipe(
        Effect.orDie,
      ),
  )
  const page = yield* Effect.tryPromise({
    try: () => context.newPage(),
    catch: PlaywrightActionError.fromCause,
  })
  return MillwrightContext.of({ page })
})

export class MillwrightContext extends Context.Service<MillwrightContext, { readonly page: Page }>()(
  "@millwright/effect/MillwrightContext",
) {
  static layer(browser: Browser) {
    return Layer.effect(MillwrightContext, acquire(browser))
  }
}

type Action<A> = Effect.Effect<A, PlaywrightTimeoutError | PageCrashError | PlaywrightActionError>
type Monitored<A, E, R> = Effect.Effect<A, E | EffectApiFailureError | PlaywrightActionError, R>
type EndpointError<EP extends HttpApiEndpoint.Constraint> = NoInfer<HttpApiEndpoint.Error<EP>["Type"]>

interface PageService {
  use<A>(label: string, operation: (page: Page, signal: AbortSignal) => Promise<A>): Action<A>
  failFast<A, E, R>(operation: Effect.Effect<A, E, R>): Monitored<A, E, R>
  apiAction<EP extends HttpApiEndpoint.Constraint>(
    group: string,
    endpoint: EP,
    decoder: Schema.Decoder<EndpointError<EP>>,
  ): <A, E, R>(operation: Effect.Effect<A, E, R>) => Monitored<A, E | EndpointError<EP>, R>
  goto(
    url: string,
    timeout?: number,
  ): Effect.Effect<void, PlaywrightTimeoutError | NavigationError | PageCrashError>
  click(selector: string, timeout?: number): Action<void>
  fill(selector: string, value: string, timeout?: number): Action<void>
  expectVisible(selector: string, timeout?: number): Action<void>
  expectText(selector: string, text: string, timeout?: number): Action<void>
}

function make(page: Page, bridge: EffectBridge["Service"]): PageService {
  const classify = Effect.fnUntraced(function* (cause: Error | string) {
    const message = String(cause)
    if (/page crashed|target crashed/i.test(message)) {
      return yield* new PageCrashError({ message })
    }
    if (
      (cause instanceof Error && cause.name === "TimeoutError") ||
      /timed out|timeout \d+ms/i.test(message)
    ) {
      const snapshot = yield* diagnosticSnapshot(bridge)
      return yield* new PlaywrightTimeoutError({
        message: snapshot ? `${message}\nEffect: ${JSON.stringify(snapshot)}` : message,
        snapshot,
      })
    }
    return yield* new PlaywrightActionError({ message })
  })

  const use = <A>(label: string, operation: (page: Page, signal: AbortSignal) => Promise<A>) =>
    Effect.fn(`Playwright.${label}`)(() =>
      Effect.tryPromise({
        try: (signal) => operation(page, signal),
        catch: (cause) => (cause instanceof Error ? cause : String(cause)),
      }).pipe(Effect.catch(classify)),
    )()

  const failFast = Effect.fn("MillwrightPage.failFast")(<A, E, R>(operation: Effect.Effect<A, E, R>) =>
    Effect.raceFirst(operation, bridge.failOnUnexpectedApiError()),
  )

  const apiAction = <EP extends HttpApiEndpoint.Constraint>(
    group: string,
    endpoint: EP,
    decoder: Schema.Decoder<NoInfer<HttpApiEndpoint.Error<EP>["Type"]>>,
  ) =>
    Effect.fn(`Playwright.${group}.${endpoint.identifier}`)(function* <A, E, R>(
      operation: Effect.Effect<A, E, R>,
    ) {
      const { failureCount } = yield* bridge.getSnapshot()
      const monitor = bridge.failOnUnexpectedApiError(failureCount).pipe(
        Effect.catchTag("EffectApiFailureError", (error) => {
          const { failure } = error
          if (failure.group !== group || failure.endpoint !== endpoint.identifier) {
            return Effect.fail(error)
          }
          return Schema.decodeUnknownEffect(decoder)(failure.payload).pipe(
            Effect.matchEffect({ onFailure: () => Effect.fail(error), onSuccess: Effect.fail }),
          )
        }),
      )
      return yield* Effect.raceFirst(operation, monitor)
    })

  return {
    use,
    failFast,
    apiAction,
    goto: (url: string, timeout = 5000) =>
      use("goto", (raw, signal) => raw.goto(url, { timeout, signal })).pipe(
        Effect.asVoid,
        Effect.mapError((e) =>
          e._tag === "PlaywrightActionError" ? new NavigationError({ message: e.message }) : e,
        ),
      ),
    click: (selector: string, timeout = 5000) =>
      use("click", (raw, signal) => raw.locator(selector).click({ timeout, signal })),
    fill: (selector: string, value: string, timeout = 5000) =>
      use("fill", (raw, signal) => raw.locator(selector).fill(value, { timeout, signal })),
    expectVisible: (selector: string, timeout = 5000) =>
      use("expectVisible", (raw, signal) =>
        raw.locator(selector).waitFor({ state: "visible", timeout, signal }),
      ),
    expectText: (selector: string, text: string, timeout = 5000) =>
      use("expectText", (raw, signal) => expect(raw.locator(selector)).toHaveText(text, { timeout, signal })),
  }
}

export class MillwrightPage extends Context.Service<MillwrightPage, PageService>()(
  "@millwright/effect/MillwrightPage",
) {
  static readonly layer = Layer.effect(
    MillwrightPage,
    Effect.gen(function* () {
      const { page } = yield* MillwrightContext
      return MillwrightPage.of(make(page, yield* EffectBridge))
    }),
  )
}

export const layer = (browser: Browser) => {
  const bridge = Layer.unwrap(Effect.map(MillwrightContext, ({ page }) => EffectBridge.layer(page)))
  return MillwrightPage.layer.pipe(
    Layer.provideMerge(bridge),
    Layer.provide(MillwrightContext.layer(browser)),
  )
}
