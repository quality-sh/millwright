import { Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { AsyncResult, Atom, AtomHttpApi, AtomRegistry } from "effect/reactivity"
import { attachAtomRegistry, instrumentAtomHttpApi } from "../src/browser.js"

class ValidationError extends Schema.TaggedError<ValidationError>()("ValidationError", {
  field: Schema.String
}) {}

const registry = AtomRegistry.make()
const bridge = attachAtomRegistry(registry)
const api = HttpApi.make("demo").add(HttpApiGroup.make("users").add(
  HttpApiEndpoint.get("save", "/save", {
    error: ValidationError.pipe(HttpApiSchema.status(422))
  })
))
class Client extends AtomHttpApi.Service<Client>()("Client", {
  api, httpClient: FetchHttpClient.layer,
  ...instrumentAtomHttpApi(bridge, () => ({ group: "users", endpoint: "save" }))
}) {}

const count = Atom.make(0).pipe(Atom.keepAlive)
const output = document.querySelector("output")
if (!output) throw Error("missing output")
document.querySelector("#increment")?.addEventListener("click", () => {
  registry.update(count, n => n + 1)
  output.textContent = String(registry.get(count))
})
document.querySelector("#save")?.addEventListener("click", () => {
  output.textContent = "Saving"
  const save = Client.mutation("users", "save").pipe(Atom.withLabel("save user"))
  registry.subscribe(save, result => {
    if (AsyncResult.isFailure(result)) output.textContent = "Invalid email"
  })
  registry.set(save, {})
})
