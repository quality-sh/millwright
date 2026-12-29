import { Schema } from "effect"

const Endpoint = Schema.Struct({ group: Schema.String, endpoint: Schema.String })
export interface Endpoint extends Schema.Schema.Type<typeof Endpoint> {}
export const Failure = Schema.Struct({
  ...Endpoint.fields,
  _tag: Schema.String,
  status: Schema.NullOr(Schema.Number),
  payload: Schema.Unknown
})
export interface Failure extends Schema.Schema.Type<typeof Failure> {}
export const Snapshot = Schema.Struct({
  waiting: Schema.Array(Schema.String),
  inFlight: Schema.Array(Endpoint),
  failureCount: Schema.Number,
  failures: Schema.Array(Failure)
})
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}

const action = { message: Schema.String }
export class PlaywrightTimeoutError extends Schema.TaggedError<PlaywrightTimeoutError>()(
  "PlaywrightTimeoutError", { ...action, snapshot: Schema.optional(Snapshot) }
) {}
export class NavigationError extends Schema.TaggedError<NavigationError>()("NavigationError", action) {}
export class PageCrashError extends Schema.TaggedError<PageCrashError>()("PageCrashError", action) {}
export class PlaywrightActionError extends Schema.TaggedError<PlaywrightActionError>()("PlaywrightActionError", action) {
  static fromCause(cause: unknown) {
    return new PlaywrightActionError({ message: String(cause) })
  }
}
export class EffectApiFailureError extends Schema.TaggedError<EffectApiFailureError>()(
  "EffectApiFailureError", { ...action, failure: Failure }
) {}
