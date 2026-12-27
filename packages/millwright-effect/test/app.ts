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
  // Model an app that considers an undeclared 500 a defect.
  transformResponse: decoded => observer.transformResponse(decoded.pipe(
    Effect.catchIf(error => HttpClientError.isHttpClientError(error) && error.response?.status === 500, Effect.die)
  ))
}) {}

const count = Atom.make(0).pipe(Atom.keepAlive)
const output = document.querySelector("output")
if (!output) throw Error("missing output")
document.querySelector("#increment")?.addEventListener("click", () => {
  registry.update(count, n => n + 1)
  output.textContent = String(registry.get(count))
})
document.querySelector("#save")?.addEventListener("click", () => {
  output.removeAttribute("id")
  output.textContent = "Saving"
  const save = Client.mutation("users", "save").pipe(Atom.withLabel("save user"))
  registry.subscribe(save, result => {
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause)
      output.textContent = error instanceof Error ? error.message : String(error)
    } else if (AsyncResult.isSuccess(result) && !result.waiting) {
      output.id = "saved"
      output.textContent = "Saved"
    }
  })
  registry.set(save, { query: { email: document.querySelector<HTMLInputElement>("#email")?.value ?? "" } })
})
