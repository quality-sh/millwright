import { Schema } from "effect"

const Endpoint = Schema.Struct({ group: Schema.String, endpoint: Schema.String })
export type Endpoint = typeof Endpoint.Type
export const Failure = Schema.Struct({
  ...Endpoint.fields,
  _tag: Schema.String,
  status: Schema.NullOr(Schema.Number),
  payload: Schema.Unknown
})
export type Failure = typeof Failure.Type
export const Snapshot = Schema.Struct({
  waiting: Schema.Array(Schema.String),
  inFlight: Schema.Array(Endpoint),
  failureCount: Schema.Number,
  failures: Schema.Array(Failure)
})
export type Snapshot = typeof Snapshot.Type

const action = { message: Schema.String }
export class PlaywrightTimeoutError extends Schema.TaggedError<PlaywrightTimeoutError>()(
  "PlaywrightTimeoutError", { ...action, snapshot: Schema.optional(Snapshot) }
) {}
export class NavigationError extends Schema.TaggedError<NavigationError>()("NavigationError", action) {}
export class PageCrashError extends Schema.TaggedError<PageCrashError>()("PageCrashError", action) {}
export class PlaywrightActionError extends Schema.TaggedError<PlaywrightActionError>()("PlaywrightActionError", action) {}
export class EffectApiFailureError extends Schema.TaggedError<EffectApiFailureError>()(
  "EffectApiFailureError", { ...action, failure: Failure }
) {}
