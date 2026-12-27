import { expect, type Browser, type Page } from "@playwright/test"
import { Context, Data, Effect, Exit, Layer, Result } from "effect"
import { EffectBridge } from "./bridge.js"
import { type EffectApiFailureError, NavigationError, PageCrashError, PlaywrightActionError, PlaywrightTimeoutError } from "./errors.js"

const actionError = (cause: unknown) => new PlaywrightActionError({ message: String(cause) })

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

type Action = Data.TaggedEnum<{ Navigation: {}; Interaction: {}; Assertion: {} }>
const Action = Data.taggedEnum<Action>()

function make(page: Page, bridge: EffectBridge["Service"]) {
  const withTimeoutDiagnostics = Effect.fn("MillwrightPage.withTimeoutDiagnostics")(function* (
    operation: (signal: AbortSignal) => Promise<unknown>, kind: Action = Action.Interaction()
  ) {
    const result = yield* Effect.tryPromise({ try: operation, catch: cause => cause }).pipe(Effect.result)
    if (Result.isSuccess(result)) return
    const cause = result.failure
    const message = String(cause)
    if (/page crashed|target crashed/i.test(message)) return yield* new PageCrashError({ message })
    if ((cause instanceof Error && cause.name === "TimeoutError") ||
      (kind._tag === "Assertion" && /timeout|timed out/i.test(message))) {
      const snapshot = yield* bridge.getSnapshot().pipe(
        Effect.timeout(250), Effect.catch(() => Effect.succeed(undefined))
      )
      return yield* new PlaywrightTimeoutError({
        message: snapshot ? `${message}\nEffect: ${JSON.stringify(snapshot)}` : message, snapshot
      })
    }
    if (kind._tag === "Navigation") return yield* new NavigationError({ message })
    return yield* new PlaywrightActionError({ message })
  })
  const failFast = Effect.fn("MillwrightPage.failFast")(function* <A, E, R>(operation: Effect.Effect<A, E, R>) {
    const result: Exit.Exit<A, E | PlaywrightActionError | EffectApiFailureError> = yield* Effect.race(
      Effect.exit(operation), Effect.exit(bridge.failOnUnexpectedApiError())
    )
    if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
    return result.value
  })
  return {
    withTimeoutDiagnostics, failFast,
    goto: Effect.fn("MillwrightPage.goto")((url: string, timeout: number = 5000) =>
      withTimeoutDiagnostics(signal => page.goto(url, { timeout, signal }), Action.Navigation())),
    click: Effect.fn("MillwrightPage.click")((selector: string, timeout: number = 5000) =>
      withTimeoutDiagnostics(signal => page.locator(selector).click({ timeout, signal }))),
    fill: Effect.fn("MillwrightPage.fill")((selector: string, value: string, timeout: number = 5000) =>
      withTimeoutDiagnostics(signal => page.locator(selector).fill(value, { timeout, signal }))),
    expectVisible: Effect.fn("MillwrightPage.expectVisible")((selector: string, timeout: number = 5000) =>
      withTimeoutDiagnostics(signal => page.locator(selector).waitFor({ state: "visible", timeout, signal }), Action.Assertion())),
    expectText: Effect.fn("MillwrightPage.expectText")((selector: string, text: string, timeout: number = 5000) =>
      withTimeoutDiagnostics(signal => expect(page.locator(selector)).toHaveText(text, { timeout, signal }), Action.Assertion()))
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
