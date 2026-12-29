import assert from "node:assert/strict"
import { Effect } from "effect"
import { EffectBridge, MillwrightPage } from "../src/index.js"
import { expectApiError, testEffect } from "../src/test.js"
import { TestServer } from "./server.js"

testEffect("settlement deadline survives a stalled browser read", Effect.gen(function* () {
  const page = yield* MillwrightPage
  const bridge = yield* EffectBridge
  yield* page.use("stall", raw => raw.addScriptTag({
    content: "window.__millwright = { effect: { getSnapshot: () => new Promise(() => {}) } }"
  }))
  const error = yield* bridge.waitForSettled(50).pipe(Effect.timeout(750), Effect.flip)
  assert.equal(error._tag, "PlaywrightTimeoutError")
  assert.equal(error.snapshot, undefined)
}))

// @provenance verification: examples
// @provenance rule: rule_mw_effect_failure
// @provenance rule: rule_mw_effect_snapshot
testEffect("real AtomHttpApi diagnostics, isolation and fail-fast", Effect.gen(function* () {
  const server = yield* TestServer
  const page = yield* MillwrightPage
  const bridge = yield* EffectBridge
  yield* page.goto(server.url)
  yield* page.click("#increment")
  yield* page.expectText("output", "1")
  yield* page.fill("#email", "hold")
  yield* page.click("#save")
  const pending = yield* bridge.getSnapshot()
  assert(pending.waiting.includes("save user"))
  assert.equal(pending.inFlight[0]?.endpoint, "save")
  const reset = yield* Effect.flip(bridge.resetRegistry())
  assert.match(reset.message, /Cannot reset during an API call/)
  const hung = yield* Effect.flip(bridge.waitForSettled(50))
  assert.equal(hung._tag, "PlaywrightTimeoutError")
  assert.deepEqual(hung.snapshot?.inFlight, pending.inFlight)
  const rawTimeout = yield* Effect.flip(page.use("missing", (raw, signal) =>
    raw.getByRole("heading").waitFor({ signal, timeout: 50 })))
  assert.equal(rawTimeout._tag, "PlaywrightTimeoutError")
  assert.deepEqual(rawTimeout.snapshot?.waiting, pending.waiting)
  assert.deepEqual(rawTimeout.snapshot?.inFlight, pending.inFlight)
  server.release()
  yield* page.fill("#email", "bad")
  yield* bridge.waitForSettled()
  const done = yield* bridge.getSnapshot()
  assert.deepEqual(done.waiting, [])
  assert.deepEqual(done.inFlight, [])
  const expected = {
    group: "users", endpoint: "save", status: 422, _tag: "ValidationError",
    payload: { _tag: "ValidationError", field: "email", message: "Invalid email" }
  }
  assert.deepEqual(done.failures[0], expected)
  const timeout = yield* Effect.flip(page.expectVisible("#missing", 50))
  assert.equal(timeout._tag, "PlaywrightTimeoutError")
  assert.deepEqual(timeout.snapshot?.failures[0], expected)
  const start = performance.now()
  yield* bridge.resetRegistry()
  console.log(`reset: ${(performance.now() - start).toFixed(1)} ms`)
  assert.deepEqual((yield* bridge.getSnapshot()).failures, [])
  yield* page.click("#increment")
  yield* page.expectText("output", "1")
  yield* page.click("#save")
  const before = performance.now()
  const failure = yield* page.expectVisible("#missing", 5000).pipe(
    page.failFast,
    Effect.catchTag("EffectApiFailureError", error => Effect.succeed(error.failure))
  )
  const elapsed = performance.now() - before
  console.log(`fail-fast: ${elapsed.toFixed(1)} ms vs 5000 ms`)
  assert.deepEqual(failure, expected)
  assert(elapsed < 300)
  let aborted = false
  yield* page.use("abort", (_, signal) => new Promise<void>((_, reject) => {
    signal.addEventListener("abort", () => {
      aborted = true
      reject(signal.reason)
    })
  })).pipe(page.failFast, Effect.catchTag("EffectApiFailureError", () => Effect.void))
  assert(aborted)
  yield* bridge.waitForSettled()
  yield* bridge.resetRegistry()
  yield* page.click("#save")
  yield* page.expectText("output", "Invalid email").pipe(
    page.failFast, bridge.allowErrors(["ValidationError"])
  )
  assert.deepEqual(yield* expectApiError("ValidationError"), expected)
}), { layer: TestServer.layer })
