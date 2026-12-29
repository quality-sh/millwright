import { Context, Effect, Layer } from "effect"
import { MillwrightPage } from "../src/index.js"
import { save, SaveError } from "./api.js"
import { TestServer } from "./server.js"

const make = Effect.gen(function* () {
  const page = yield* MillwrightPage
  yield* page.goto((yield* TestServer).url)
  const saving = page.apiAction("users", save, SaveError)
  return {
    save: Effect.fn("UsersPage.save")(function* (email: string) {
      yield* page.fill("#email", email)
      yield* page.click("#save")
      yield* page.expectVisible("#saved")
    }, saving),
    expectErrorBanner: Effect.fn("UsersPage.expectErrorBanner")((message: string) => page.expectText("output", message))
  }
})

export class UsersPage extends Context.Service<UsersPage, Effect.Success<typeof make>>()("demo/UsersPage") {
  static readonly layer = Layer.effect(UsersPage, make)
}
