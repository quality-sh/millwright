import { Context, Effect, Layer, Schedule, Schema } from "effect"
import type { Page } from "@playwright/test"
import type {} from "./browser.js"
import { EffectApiFailureError, PlaywrightActionError, PlaywrightTimeoutError, Snapshot } from "./errors.js"

const allowed = Context.Reference<readonly string[]>("@millwright/effect/allowed", {
  defaultValue: () => []
})
export const allowEffectErrors = (tags: readonly string[]) => Effect.provideService(allowed, tags)

const make = (page: Page) => {
  const getSnapshot = Effect.fn("EffectBridge.getSnapshot")(function* () {
    const raw = yield* Effect.tryPromise({
      try: () => page.evaluate(() => window.__millwright?.effect?.getSnapshot()),
      catch: cause => new PlaywrightActionError({ message: String(cause) })
    })
    return yield* Schema.decodeUnknownEffect(Snapshot)(raw).pipe(
      Effect.mapError(cause => new PlaywrightActionError({ message: `Invalid or absent bridge: ${cause}` }))
    )
  })
  const waitForSettled = Effect.fn("EffectBridge.waitForSettled")(function* (timeout: number = 5000) {
    yield* getSnapshot().pipe(
      Effect.repeat({
        schedule: Schedule.spaced(10),
        until: s => !s.waiting.length && !s.inFlight.length
      }),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.gen(function* () {
          const snapshot = yield* getSnapshot()
          return yield* new PlaywrightTimeoutError({ message: `Not settled: ${JSON.stringify(snapshot)}`, snapshot })
        })
      })
    )
  })
  // @provenance rule: rule_mw_effect_failure
  const failOnUnexpectedApiError = Effect.fn("EffectBridge.failOnUnexpectedApiError")(function* (since = 0) {
    const tags = yield* allowed
    const check = Effect.gen(function* () {
      const snapshot = yield* getSnapshot()
      const failure = snapshot.failures.find((f, i) =>
        snapshot.failureCount - snapshot.failures.length + i >= since && !tags.includes(f._tag))
      if (failure) return yield* new EffectApiFailureError({ failure, message: JSON.stringify(failure) })
    })
    yield* check.pipe(Effect.repeat(Schedule.spaced(10)))
    return yield* Effect.never
  })
  const resetRegistry = Effect.fn("EffectBridge.resetRegistry")(function* () {
    yield* Effect.tryPromise({
      try: () => page.evaluate(() => {
        const bridge = window.__millwright?.effect
        if (!bridge) throw Error("Missing bridge")
        bridge.resetRegistry()
      }),
      catch: cause => new PlaywrightActionError({ message: String(cause) })
    })
  })
  return { getSnapshot, waitForSettled, failOnUnexpectedApiError, resetRegistry, allowErrors: allowEffectErrors }
}

export class EffectBridge extends Context.Service<EffectBridge, ReturnType<typeof make>>()(
  "@millwright/effect/EffectBridge"
) {
  static layer(page: Page) {
    return Layer.sync(EffectBridge, () => EffectBridge.of(make(page)))
  }
}
