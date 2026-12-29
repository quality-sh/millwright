import { Context, Effect, Layer, Schedule, Schema } from "effect"
import type { Page } from "@playwright/test"
import type {} from "./browser.js"
import { EffectApiFailureError, PlaywrightActionError, PlaywrightTimeoutError, Snapshot } from "./errors.js"

const allowed = Context.Reference<readonly string[]>("@millwright/effect/allowed", {
  defaultValue: () => [],
})
export const allowEffectErrors = (tags: readonly string[]) => Effect.provideService(allowed, tags)

interface BridgeService {
  getSnapshot(): Effect.Effect<Snapshot, PlaywrightActionError>
  waitForSettled(timeout?: number): Effect.Effect<void, PlaywrightTimeoutError | PlaywrightActionError>
  failOnUnexpectedApiError(
    since?: number,
  ): Effect.Effect<never, PlaywrightActionError | EffectApiFailureError>
  resetRegistry(): Effect.Effect<void, PlaywrightActionError>
  allowErrors: typeof allowEffectErrors
}

const make = (page: Page): BridgeService => {
  const getSnapshot = Effect.fn("EffectBridge.getSnapshot")(function* () {
    const raw = yield* Effect.tryPromise({
      try: () => page.evaluate(() => window.__millwright?.effect?.getSnapshot()),
      catch: PlaywrightActionError.fromCause,
    })
    return yield* Schema.decodeUnknownEffect(Snapshot)(raw).pipe(
      Effect.mapError(
        (cause) => new PlaywrightActionError({ message: `Invalid or absent bridge: ${String(cause)}` }),
      ),
    )
  })
  const waitForSettled = Effect.fn("EffectBridge.waitForSettled")(function* (timeout: number = 5000) {
    let snapshot: Snapshot | undefined
    yield* getSnapshot().pipe(
      Effect.repeat({
        schedule: Schedule.spaced(10),
        until: (s) => {
          snapshot = s
          return !s.waiting.length && !s.inFlight.length
        },
      }),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new PlaywrightTimeoutError({
              message: snapshot
                ? `Not settled: ${JSON.stringify(snapshot)}`
                : "No snapshot before settlement deadline",
              snapshot,
            }),
          ),
      }),
    )
  })
  // @provenance rule: rule_mw_effect_failure
  const failOnUnexpectedApiError = Effect.fn("EffectBridge.failOnUnexpectedApiError")(function* (
    since: number = 0,
  ) {
    const tags = yield* allowed
    const check = Effect.gen(function* () {
      const { failureCount, failures } = yield* getSnapshot()
      const oldest = failureCount - failures.length
      const failure = failures.find((f, i) => oldest + i >= since && !tags.includes(f._tag))
      if (failure) {
        return yield* new EffectApiFailureError({ failure, message: JSON.stringify(failure) })
      }
    })
    yield* check.pipe(Effect.repeat(Schedule.spaced(10)))
    return yield* Effect.never
  })
  const resetRegistry = Effect.fn("EffectBridge.resetRegistry")(function* () {
    yield* Effect.tryPromise({
      try: () =>
        page.evaluate(() => {
          const bridge = window.__millwright?.effect
          if (!bridge) {
            throw Error("Missing bridge")
          }
          bridge.resetRegistry()
        }),
      catch: PlaywrightActionError.fromCause,
    })
  })
  return {
    getSnapshot,
    waitForSettled,
    failOnUnexpectedApiError,
    resetRegistry,
    allowErrors: allowEffectErrors,
  }
}

export const diagnosticSnapshot = (bridge: EffectBridge["Service"]) =>
  bridge.getSnapshot().pipe(
    Effect.timeout(250),
    Effect.orElseSucceed(() => undefined),
  )

export class EffectBridge extends Context.Service<EffectBridge, BridgeService>()(
  "@millwright/effect/EffectBridge",
) {
  static layer(page: Page) {
    return Layer.sync(EffectBridge, () => EffectBridge.of(make(page)))
  }
}
