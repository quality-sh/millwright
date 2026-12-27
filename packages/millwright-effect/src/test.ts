import { test } from "@playwright/test"
import { Cause, Effect, Exit, type Layer, Option } from "effect"
import { layer, type MillwrightPage } from "./page.js"
import { EffectBridge } from "./bridge.js"
import { PlaywrightActionError } from "./errors.js"

export { allowEffectErrors } from "./bridge.js"

export const expectApiError = Effect.fn("expectApiError")(function* (tag: string) {
  const bridge = yield* EffectBridge
  yield* bridge.waitForSettled()
  const failure = (yield* bridge.getSnapshot()).failures.find(f => f._tag === tag)
  if (!failure) return yield* new PlaywrightActionError({ message: `Expected ${tag}` })
  return failure
})

type Base = MillwrightPage | EffectBridge

export function testEffect<A, E, R, LE>(name: string, ...args:
  | [Effect.Effect<A, E, Base>]
  | [Effect.Effect<A, E, Base | R>, { layer: Layer.Layer<R, LE, Base> }]
) {
  test(name, async ({ browser }, info) => {
    const program = args.length === 1 ? args[0] : args[0].pipe(Effect.provide(args[1].layer))
    const exit = await Effect.runPromiseExit(program.pipe(
      Effect.tapCause(cause => Effect.gen(function* () {
        const bridge = yield* EffectBridge
        const snapshot = yield* bridge.getSnapshot().pipe(Effect.timeout(250), Effect.option)
        yield* Effect.promise(() => info.attach("millwright.json", {
          contentType: "application/json",
          body: JSON.stringify({ cause: Cause.pretty(cause), snapshot: Option.getOrNull(snapshot) }, null, 2)
        }).catch(() => undefined))
      })),
      Effect.provide(layer(browser))
    ))
    if (Exit.isFailure(exit)) {
      // Report the first error with Effect.fn call sites; attach the full cause above.
      const [error] = Cause.prettyErrors(exit.cause)
      if (!error) throw Cause.squash(exit.cause)
      error.stack = error.stack?.split("\n").filter(line =>
        !/^\s+at .*node_modules[\\/]effect[\\/]/.test(line)).join("\n")
      throw error
    }
  })
}
