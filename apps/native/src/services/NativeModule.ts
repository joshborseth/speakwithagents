import type * as Native from "@effect/ui-native/Native"
import { Data, Effect, Option, Predicate, Queue, Schema, Stream } from "effect"

/** A native module call that failed, or a module or method this build doesn't have. */
export class NativeCallError extends Data.TaggedError("NativeCallError")<{
  readonly module: string
  readonly method: string
  /** The promise's rejection code, such as `MIC_PERMISSION_DENIED`, when native gave one. */
  readonly code: string | null
  readonly cause: unknown
}> {
  override get message(): string {
    if (Predicate.hasProperty(this.cause, "message") && Predicate.isString(this.cause.message)) {
      return this.cause.message
    }
    return `${this.module}.${this.method} failed`
  }
}

const methodOf = (
  device: Native.Device,
  module: string,
  method: string
): ((...args: ReadonlyArray<unknown>) => unknown) | undefined => {
  const mod: unknown = device.module(module)
  if (!Predicate.hasProperty(mod, method)) return undefined
  const fn = mod[method]
  return Predicate.isFunction(fn) ? (...args) => fn.apply(mod, args) : undefined
}

/**
 * Calls a fire-and-forget native method (`RCT_EXTERN_METHOD` without a
 * promise). A module or method this build lacks is skipped, so the iOS app
 * can call Mac-only modules and the other way round.
 */
export const callVoid = (
  device: Native.Device,
  module: string,
  method: string,
  args: ReadonlyArray<unknown> = []
): Effect.Effect<void> =>
  Effect.sync(() => {
    methodOf(device, module, method)?.(...args)
  })

const codeOf = (cause: unknown): string | null =>
  Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code) ? cause.code : null

/**
 * Calls a promise-returning native method (`resolver:rejecter:`) and decodes
 * what it resolves with. A missing module or method fails with
 * `NativeCallError`.
 */
export const callPromise = <S extends Schema.Top>(
  device: Native.Device,
  module: string,
  method: string,
  args: ReadonlyArray<unknown>,
  result: S
): Effect.Effect<S["Type"], NativeCallError, S["DecodingServices"]> =>
  Effect.tryPromise({
    try: () => {
      const fn = methodOf(device, module, method)
      if (fn === undefined) return Promise.reject(new Error(`${module}.${method} isn't available in this build`))
      return Promise.resolve(fn(...args))
    },
    catch: (cause) => new NativeCallError({ module, method, code: codeOf(cause), cause })
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(result)(raw).pipe(
        Effect.mapError((cause) => new NativeCallError({ module, method, code: "DECODE", cause }))
      )
    )
  )

/**
 * Native events from an `RCTEventEmitter` module, decoded with `schema`;
 * payloads that don't decode are dropped. While subscribed it holds one of
 * the module's listeners: iOS emitters send nothing without one.
 */
export const events = <S extends Schema.Codec<unknown, unknown>>(
  device: Native.Device,
  module: string,
  event: string,
  schema: S,
  options: { readonly bufferSize: number; readonly strategy: "dropping" | "sliding" | "suspend" }
): Stream.Stream<S["Type"]> => {
  const decode = Schema.decodeUnknownOption(schema)
  return Stream.callback<S["Type"]>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          methodOf(device, module, "addListener")?.(event)
          return device.on(event, (payload: unknown) => {
            const decoded = decode(payload)
            if (Option.isSome(decoded)) Queue.offerUnsafe(queue, decoded.value)
          })
        }),
        (off) =>
          Effect.sync(() => {
            off()
            methodOf(device, module, "removeListeners")?.(1)
          })
      ),
    options
  )
}
