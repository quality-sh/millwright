import { Cause, Effect } from "effect"
import { FetchHttpClient, HttpClientError } from "effect/http"
import { api } from "./api.js"
import { AsyncResult, Atom, AtomHttpApi, AtomRegistry } from "effect/reactivity"
import { attachAtomRegistry, instrumentAtomHttpApi } from "../src/browser.js"

const registry = AtomRegistry.make()
const bridge = attachAtomRegistry(registry)
const observer = instrumentAtomHttpApi(bridge, () => ({ group: "users", endpoint: "save" }))
class Client extends AtomHttpApi.Service<Client>()("Client", {
  api, httpClient: FetchHttpClient.layer,
  transformClient: observer.transformClient,
  transformResponse: decoded => observer.transformResponse(decoded.pipe(
    Effect.catchIf(error => HttpClientError.isHttpClientError(error) && error.response?.status === 500, Effect.die)
  ))
}) {}

const count = Atom.make(0).pipe(Atom.keepAlive)
const save = Client.mutation("users", "save").pipe(Atom.withLabel("save user"))
const output = document.querySelector("output")
if (!output) throw Error("missing output")
document.querySelector("#increment")?.addEventListener("click", () => {
  registry.update(count, n => n + 1)
  output.textContent = String(registry.get(count))
})
document.querySelector("#save")?.addEventListener("click", () => {
  output.removeAttribute("id")
  output.textContent = "Saving"
  const unsubscribe = registry.subscribe(save, result => {
    if (AsyncResult.isWaiting(result)) return
    unsubscribe()
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause)
      output.textContent = error instanceof Error ? error.message : String(error)
    } else if (AsyncResult.isSuccess(result)) {
      output.id = "saved"
      output.textContent = "Saved"
    }
  })
  registry.set(save, { query: { email: document.querySelector<HTMLInputElement>("#email")?.value ?? "" } })
})
