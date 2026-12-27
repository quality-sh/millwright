import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"

export class ValidationError extends Schema.TaggedError<ValidationError>()("ValidationError", {
  field: Schema.String, message: Schema.String
}) {}
export class EmailTakenError extends Schema.TaggedError<EmailTakenError>()("EmailTakenError", {
  message: Schema.String
}) {}

const errors = [ValidationError.pipe(HttpApiSchema.status(422)), EmailTakenError.pipe(HttpApiSchema.status(409))] as const
export const SaveError = Schema.Union(errors)
export const save = HttpApiEndpoint.get("save", "/save", { query: { email: Schema.String }, error: errors })
export const api = HttpApi.make("demo").add(HttpApiGroup.make("users").add(save))
