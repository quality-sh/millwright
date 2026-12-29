import { once } from "node:events"
import { createServer } from "node:http"
import { build } from "esbuild"
import { Context, Effect, Layer } from "effect"

const bundleApp = Effect.promise(async () => {
  const bundle = await build({ entryPoints: ["test/app.ts"], bundle: true, write: false })
  return bundle.outputFiles[0].contents
})
const script = Effect.runSync(Effect.cached(bundleApp))

const make = Effect.fn("TestServer.listen")(function* (onClose: () => void) {
  const contents = yield* script
  let requestedAt = 0
  let release: (() => void) | undefined
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost")
    if (url.pathname === "/app.js") {
      res.setHeader("Content-Type", "text/javascript")
      return res.end(contents)
    }
    if (url.pathname === "/save") {
      requestedAt = performance.now()
      const email = url.searchParams.get("email")
      const reply = () => {
        res.setHeader("Content-Type", "application/json")
        switch (email) {
          case "ok@example.com": return res.writeHead(204).end()
          case "taken@example.com": return res.writeHead(409).end(JSON.stringify({ _tag: "EmailTakenError", message: "Already taken" }))
          case "defect@example.com": return res.writeHead(500).end("{}")
          default: return res.writeHead(422).end(JSON.stringify({ _tag: "ValidationError", field: "email", message: "Invalid email" }))
        }
      }
      if (email === "hold") release = reply
      else setTimeout(reply, 80)
      return
    }
    res.setHeader("Content-Type", "text/html")
    res.end(`<input id="email"><button id="increment">+</button><button id="save">Save</button>
      <output></output><script src="/app.js"></script>`)
  })
  yield* Effect.acquireRelease(
    Effect.promise(() => once(server.listen(0, "127.0.0.1"), "listening")),
    () => Effect.promise(async () => {
      const closing = server[Symbol.asyncDispose]()
      server.closeAllConnections()
      await closing
      onClose()
    })
  )
  const address = server.address()
  if (!address || typeof address === "string") return yield* Effect.die("Missing TCP address")
  return {
    url: `http://127.0.0.1:${address.port}`,
    release: () => release?.(),
    requestedAt: () => requestedAt
  }
})

export class TestServer extends Context.Service<TestServer, Effect.Success<ReturnType<typeof make>>>()("demo/TestServer") {
  static observed(onClose: () => void) { return Layer.effect(TestServer, make(onClose)) }
  static readonly layer = TestServer.observed(() => {})
}
