import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { Effect } from "effect"
import { EffectBridge, MillwrightPage, layer } from "../src/index.js"
import { expectApiError } from "../src/test.js"

test("real AtomHttpApi diagnostics, isolation and fail-fast", async t => {
  const bundle = await build({ entryPoints: ["test/app.ts"], bundle: true, write: false })
  let release: (() => void) | undefined
  let first = true
  const server = createServer((req, res) => {
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript")
      return res.end(bundle.outputFiles[0].contents)
    }
    if (req.url === "/save") {
      const reply = () => {
        res.writeHead(422, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ _tag: "ValidationError", field: "email" }))
      }
      if (first) {
        first = false
        release = reply
        return
      }
      return setTimeout(reply, 80)
    }
    res.setHeader("Content-Type", "text/html")
    res.end(`<button id="increment">+</button><button id="save">Save</button>
      <output></output><script src="/app.js"></script>`)
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.close() })
  const address = server.address()
  assert(address && typeof address !== "string")
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  t.after(() => browser.close())
  await Effect.runPromise(Effect.gen(function* () {
    const page = yield* MillwrightPage
    const bridge = yield* EffectBridge
    yield* page.goto(`http://127.0.0.1:${address.port}`)
    yield* page.click("#increment")
    yield* page.expectText("output", "1")
    yield* page.click("#save")
    const pending = yield* bridge.getSnapshot()
    assert(pending.waiting.includes("save user"))
    assert.equal(pending.inFlight[0]?.endpoint, "save")
    const hung = yield* Effect.flip(bridge.waitForSettled(50))
    assert.equal(hung._tag, "PlaywrightTimeoutError")
    assert.deepEqual(hung.snapshot?.inFlight, pending.inFlight)
    assert(release)
    release()
    yield* bridge.waitForSettled()
    const done = yield* bridge.getSnapshot()
    assert.deepEqual(done.waiting, [])
    assert.deepEqual(done.inFlight, [])
    const expected = {
      group: "users", endpoint: "save", status: 422, _tag: "ValidationError",
      payload: { _tag: "ValidationError", field: "email" }
    }
    assert.deepEqual(done.failures[0], expected)
    const timeout = yield* Effect.flip(page.expectVisible("#missing", 50))
    assert.equal(timeout._tag, "PlaywrightTimeoutError")
    assert.deepEqual(timeout.snapshot?.failures[0], expected)
    const start = performance.now()
    yield* bridge.resetRegistry()
    t.diagnostic(`reset: ${(performance.now() - start).toFixed(1)} ms`)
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
    t.diagnostic(`fail-fast: ${elapsed.toFixed(1)} ms vs 5000 ms`)
    assert.deepEqual(failure, expected)
    assert(elapsed < 300)
    let aborted = false
    yield* page.withTimeoutDiagnostics(signal => new Promise<void>((_, reject) => {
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
  }).pipe(Effect.provide(layer(browser))))
  assert.equal(browser.contexts().length, 0)
})
