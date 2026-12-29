import type { Effect } from "effect"
import type { HttpApiEndpoint } from "effect/http-api"
import type { EmailTakenError, ValidationError, save } from "./api.js"
import type { UsersPage } from "./users.js"
import type { EffectBridge } from "../src/index.js"

type Cursor = Parameters<EffectBridge["Service"]["failOnUnexpectedApiError"]>[0]
type NumericCursor = Exhaustive<Extract<string, Cursor>>

type SaveErrors = Effect.Error<ReturnType<UsersPage["Service"]["save"]>>
type Declared = HttpApiEndpoint.Errors<typeof save>
type Exhaustive<T extends never> = T
type AllErrorsReachPage = Exhaustive<Exclude<Declared, SaveErrors>>
type AllHandlersPresent = Exhaustive<Exclude<Declared, ValidationError | EmailTakenError>>
// @ts-expect-error Catching ValidationError alone leaves EmailTakenError in the channel.
type MissingHandler = Exhaustive<Exclude<Extract<SaveErrors, Declared>, ValidationError>>
