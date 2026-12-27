import { Effect } from "effect"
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
