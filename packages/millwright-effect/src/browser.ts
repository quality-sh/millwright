import { Cause, Effect, Exit, type Fiber, Option, Predicate } from "effect"
import { HttpClient, type HttpClientRequest } from "effect/http"
import { AsyncResult, type AtomRegistry } from "effect/reactivity"
import type { Endpoint, Failure, Snapshot } from "./errors.js"

export interface BrowserBridge {
  getSnapshot(): Snapshot
  resetRegistry(): void
}

declare global {
  interface Window {
    __millwright?: { effect?: BrowserBridge }
  }
}

function serialize(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return String(value)
  }
}

interface Call {
  endpoint: Endpoint
  status: number | null
  unsubscribe: () => void
}

export function createHttpApiObserver() {
  const pending = new Map<number, Call>()
  const failures: Failure[] = []
  let failureCount = 0

  function begin(fiber: Fiber.Fiber<unknown, unknown>, endpoint: Endpoint) {
    pending.get(fiber.id)?.unsubscribe()
    const call: Call = {
      endpoint, status: null,
      // A response-only request or interruption may bypass transformResponse.
      unsubscribe: fiber.addObserver(() => pending.delete(fiber.id))
    }
    pending.set(fiber.id, call)
    return call
  }

  function finish(id: number, exit: Exit.Exit<unknown, unknown>) {
    const call = pending.get(id)
    if (!call) return
    call.unsubscribe()
    pending.delete(id)
    if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return
    const error = Cause.squash(exit.cause)
    const tag = Option.isNone(Cause.findErrorOption(exit.cause)) ? "Defect"
      : Predicate.hasProperty(error, "_tag") && typeof error._tag === "string"
      ? error._tag : "UnknownError"
    failureCount++
    failures.push({
      ...call.endpoint, status: call.status, _tag: tag,
      payload: tag === "Defect" ? String(error) : serialize(error)
    })
    if (failures.length > 32) failures.shift()
  }

  return {
    pending, failures, begin, finish, get failureCount() { return failureCount }
  }
}

// @provenance rule: rule_mw_effect_snapshot
export function attachAtomRegistry(registry: AtomRegistry.AtomRegistry) {
  const host = window.__millwright ??= {}
  if (host.effect) throw Error("AtomRegistry already attached")
  const observer = createHttpApiObserver()
  const nodes = new Set(registry.getNodes().values())
  const added = registry.onNodeAdded
  const removed = registry.onNodeRemoved
  registry.onNodeAdded = node => { nodes.add(node); added?.call(registry, node) }
  registry.onNodeRemoved = node => { nodes.delete(node); removed?.call(registry, node) }
  const bridge: BrowserBridge = {
    getSnapshot() {
      const waiting: string[] = []
      for (const node of nodes) {
        const value = node.valueOption()
        if (Option.isSome(value) && AsyncResult.isAsyncResult(value.value) && AsyncResult.isWaiting(value.value)) {
          waiting.push(node.atom.label?.[0] ?? "(unlabelled)")
        }
      }
      return {
        waiting, inFlight: Array.from(observer.pending.values(), call => call.endpoint),
        failureCount: observer.failureCount,
        failures: observer.failures.slice()
      }
    },
    resetRegistry() {
      if (observer.pending.size) throw Error("Cannot reset during an API call")
      registry.reset()
      observer.failures.length = 0
    }
  }
  host.effect = bridge
  return {
    observer,
    detach() {
      if (host.effect !== bridge) return
      registry.onNodeAdded = added
      registry.onNodeRemoved = removed
      delete host.effect
    }
  }
}

// 4.1.3 runs request execution and response decoding in the same endpoint fiber.
export function instrumentAtomHttpApi(
  { observer }: ReturnType<typeof attachAtomRegistry>,
  identify: (request: HttpClientRequest.HttpClientRequest) => Endpoint
) {
  return {
    transformClient: (client: HttpClient.HttpClient) =>
      HttpClient.transform(client, (response, request) => Effect.withFiber(fiber => {
        const call = observer.begin(fiber, identify(request))
        return response.pipe(Effect.onExit(exit => Effect.sync(() => {
          if (Exit.isSuccess(exit)) call.status = exit.value.status
          else observer.finish(fiber.id, exit)
        })))
      })),
    transformResponse: (decoded: Effect.Effect<unknown, unknown, unknown>) =>
      Effect.withFiber(fiber => decoded.pipe(
        Effect.onExit(exit => Effect.sync(() => observer.finish(fiber.id, exit)))
      ))
  }
}
