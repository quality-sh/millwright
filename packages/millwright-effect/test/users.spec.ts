import assert from "node:assert/strict"
import { test } from "@playwright/test"
import { Cause, Effect, Exit, Layer } from "effect"
import { MillwrightPage, layer } from "../src/index.js"
import { testEffect } from "../src/test.js"
import { TestServer } from "./server.js"
import { UsersPage } from "./users.js"
import { EmailTakenError, ValidationError } from "./api.js"

const options = { layer: UsersPage.layer.pipe(Layer.provideMerge(TestServer.layer)) }

testEffect("raw Locator interop", Effect.gen(function* () {
  const page = yield* MillwrightPage
  yield* page.use("content", raw => raw.setContent("<button>Save</button>"))
  const text = yield* page.use("read", (raw, signal) => raw.getByRole("button").innerText({ signal }))
  assert.equal(text, "Save")
}))

testEffect("save succeeds", Effect.gen(function* () {
  const users = yield* UsersPage
  yield* users.save("ok@example.com")
}), options)

for (const email of ["bad", "taken@example.com", "defect@example.com"]) {
  testEffect(`fail fast: ${email}`, Effect.gen(function* () {
    const users = yield* UsersPage
    const start = performance.now()
    const error = yield* Effect.flip(email === "bad" ? users.save(email) : users.save(email).pipe(
      Effect.catchTag("ValidationError", err => users.expectErrorBanner(err.message))
    ))
    const end = performance.now()
    const elapsed = end - start
    const latency = end - (yield* TestServer).requestedAt()
    console.log(`${email}: ${elapsed.toFixed(1)} ms total, ${latency.toFixed(1)} ms from request vs 5000 ms`)
    assert(elapsed < 250)
    if (email === "bad") assert(error instanceof ValidationError)
    else if (email === "taken@example.com") assert(error instanceof EmailTakenError)
    else {
      assert.equal(error._tag, "EffectApiFailureError")
      assert.equal(error.failure.status, 500)
      assert.equal(error.failure._tag, "Defect")
    }
  }), options)
}

testEffect("validation banner", Effect.gen(function* () {
  const users = yield* UsersPage
  yield* users.save("bad").pipe(
    Effect.catchTag("ValidationError", err => users.expectErrorBanner(err.message))
  )
  yield* users.save("ok@example.com")
}), options)

// @provenance verification: examples
// @provenance rule: rule_mw_effect_release
for (const outcome of ["pass", "failure", "interrupt"]) {
  test(`teardown: ${outcome}`, async ({ browser }) => {
    const events: string[] = []
    const graph = layer(browser).pipe(Layer.provideMerge(TestServer.observed(() => events.push("server"))))
    const exit = await Effect.runPromiseExit(Effect.gen(function* () {
      const page = yield* MillwrightPage
      yield* page.goto((yield* TestServer).url)
      yield* page.use("observe", async raw => { raw.on("close", () => events.push("page")) })
      if (outcome === "failure") return yield* Effect.fail("expected")
      if (outcome === "interrupt") return yield* Effect.interrupt
    }).pipe(Effect.provide(graph)))
    assert.equal(Exit.isSuccess(exit), outcome === "pass")
    if (Exit.isFailure(exit)) {
      if (outcome === "interrupt") assert(Cause.hasInterruptsOnly(exit.cause))
      else assert.equal(Cause.squash(exit.cause), "expected")
    }
    assert.deepEqual(events, ["page", "server"])
    assert.equal(browser.contexts().length, 0)
  })
}
