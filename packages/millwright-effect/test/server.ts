import { createServer } from "node:http"
import { build } from "esbuild"
import { Context, Effect, Layer } from "effect"

const bundleApp = async () => {
  const bundle = await build({ entryPoints: ["test/app.ts"], bundle: true, write: false })
  return bundle.outputFiles[0].contents
}
let script: ReturnType<typeof bundleApp> | undefined

const make = (onClose: () => void) => Effect.gen(function* () {
  const contents = yield* Effect.promise(() => script ??= bundleApp())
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
    Effect.promise(() => new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })),
    () => Effect.promise(() => new Promise<void>((resolve, reject) => {
      server.close(error => {
        if (error) return reject(error)
        onClose()
        resolve()
      })
      server.closeAllConnections()
    }))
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
