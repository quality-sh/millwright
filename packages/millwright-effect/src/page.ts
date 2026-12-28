import { expect, type Browser, type Page } from "@playwright/test"
import { Context, Effect, Exit, Layer, Result, Schema } from "effect"
import type { HttpApiEndpoint } from "effect/http-api"
import { EffectBridge } from "./bridge.js"
import { NavigationError, PageCrashError, PlaywrightActionError, PlaywrightTimeoutError } from "./errors.js"

const actionError = (cause: unknown) => new PlaywrightActionError({ message: String(cause) })

// @provenance rule: rule_mw_effect_release
const acquire = (browser: Browser) => Effect.gen(function* () {
  const context = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => browser.newContext(), catch: actionError }),
    context => Effect.promise(() => context.close())
  )
  const page = yield* Effect.tryPromise({ try: () => context.newPage(), catch: actionError })
  return MillwrightContext.of({ page })
})

export class MillwrightContext extends Context.Service<MillwrightContext, { readonly page: Page }>()(
  "@millwright/effect/MillwrightContext"
) {
  static layer(browser: Browser) {
    return Layer.effect(MillwrightContext, acquire(browser))
  }
}

function make(page: Page, bridge: EffectBridge["Service"]) {
  const use = <A>(label: string, operation: (page: Page, signal: AbortSignal) => Promise<A>) =>
    Effect.fn(`Playwright.${label}`)(function* () {
      const result = yield* Effect.tryPromise({
        try: signal => operation(page, signal), catch: cause => cause
      }).pipe(Effect.result)
      if (Result.isSuccess(result)) return result.success
      const cause = result.failure
      const message = String(cause)
      if (/page crashed|target crashed/i.test(message)) return yield* new PageCrashError({ message })
      if ((cause instanceof Error && cause.name === "TimeoutError") || /timed out|timeout \d+ms/i.test(message)) {
        const snapshot = yield* bridge.getSnapshot().pipe(
          Effect.timeout(250), Effect.catch(() => Effect.succeed(undefined))
        )
        return yield* new PlaywrightTimeoutError({
          message: snapshot ? `${message}\nEffect: ${JSON.stringify(snapshot)}` : message, snapshot
        })
      }
      return yield* new PlaywrightActionError({ message })
    })()

  const race = <A, E, R, F>(operation: Effect.Effect<A, E, R>, monitor: Effect.Effect<never, F>) => Effect.gen(function* () {
    const result: Exit.Exit<A, E | F> = yield* Effect.race(
      Effect.exit(operation), Effect.exit(monitor)
    )
    if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
    return result.value
  })
  const failFast = Effect.fn("MillwrightPage.failFast")(<A, E, R>(operation: Effect.Effect<A, E, R>) =>
    race(operation, bridge.failOnUnexpectedApiError()))

  const apiAction = <EP extends HttpApiEndpoint.Constraint>(
    group: string, endpoint: EP, decoder: Schema.Decoder<NoInfer<HttpApiEndpoint.Error<EP>["Type"]>>
  ) => Effect.fn(`Playwright.${group}.${endpoint.identifier}`)(function* <A, E, R>(operation: Effect.Effect<A, E, R>) {
    const { failureCount } = yield* bridge.getSnapshot()
    const monitor = bridge.failOnUnexpectedApiError(failureCount).pipe(Effect.catchTag("EffectApiFailureError", error => {
      const { failure } = error
      if (failure.group !== group || failure.endpoint !== endpoint.identifier) return Effect.fail(error)
      return Schema.decodeUnknownEffect(decoder)(failure.payload).pipe(
        Effect.matchEffect({ onFailure: () => Effect.fail(error), onSuccess: Effect.fail })
      )
    }))
    return yield* race(operation, monitor)
  })

  return {
    use, failFast, apiAction,
    goto: (url: string, timeout = 5000) =>
      use("goto", (raw, signal) => raw.goto(url, { timeout, signal })).pipe(
        Effect.asVoid, Effect.mapError(e => e._tag === "PlaywrightActionError" ? new NavigationError({ message: e.message }) : e)),
    click: (selector: string, timeout = 5000) =>
      use("click", (raw, signal) => raw.locator(selector).click({ timeout, signal })),
    fill: (selector: string, value: string, timeout = 5000) =>
      use("fill", (raw, signal) => raw.locator(selector).fill(value, { timeout, signal })),
    expectVisible: (selector: string, timeout = 5000) =>
      use("expectVisible", (raw, signal) => raw.locator(selector).waitFor({ state: "visible", timeout, signal })),
    expectText: (selector: string, text: string, timeout = 5000) =>
      use("expectText", (raw, signal) => expect(raw.locator(selector)).toHaveText(text, { timeout, signal }))
  }
}

export class MillwrightPage extends Context.Service<MillwrightPage, ReturnType<typeof make>>()(
  "@millwright/effect/MillwrightPage"
) {
  static readonly layer = Layer.effect(MillwrightPage, Effect.gen(function* () {
    const { page } = yield* MillwrightContext
    return MillwrightPage.of(make(page, yield* EffectBridge))
  }))
}

export const layer = (browser: Browser) => {
  const bridge = Layer.unwrap(Effect.map(MillwrightContext, ({ page }) => EffectBridge.layer(page)))
  return MillwrightPage.layer.pipe(
    Layer.provideMerge(bridge),
    Layer.provide(MillwrightContext.layer(browser))
  )
}
