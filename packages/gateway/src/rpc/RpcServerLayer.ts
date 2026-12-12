import { GatewayRpcs } from "@swa/protocol"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { GatewayConfig, type RpcSerializationMode } from "../config/GatewayConfig.ts"
import { Stt } from "../speech/Stt.ts"
import { Tts } from "../speech/Tts.ts"
import { GatewayActivity } from "./GatewayActivity.ts"
import { RpcHandlersLive } from "./RpcHandlers.ts"

export const serializationLayer = (mode: RpcSerializationMode) =>
  mode === "binary" ? RpcSerialization.layerSchemaBinary() : RpcSerialization.layerNdjson

/** The app's `/rpc` WebSocket (wire format from `SWA_SERIALIZATION`, NDJSON by default). */
export const GatewayRpcRoute = (mode: RpcSerializationMode) =>
  RpcServer.layer(GatewayRpcs).pipe(
    Layer.provide(RpcHandlersLive),
    Layer.provide(RpcServer.layerProtocolWebsocket({ path: "/rpc" })),
    Layer.provide(serializationLayer(mode))
  )

export const HealthRoute = HttpRouter.add("GET", "/health", HttpServerResponse.text("ok"))

export const StatusRoute = HttpRouter.add(
  "GET",
  "/status",
  Effect.gen(function*() {
    const cfg = yield* GatewayConfig
    const stt = yield* Stt
    const tts = yield* Tts
    const activity = yield* GatewayActivity
    return HttpServerResponse.jsonUnsafe({
      ok: true,
      environment: cfg.environment,
      demoMode: cfg.demoMode,
      dryRunActions: cfg.dryRunActions,
      stt: stt.provider,
      tts: tts.provider,
      // Counts and sizes only (see GatewayActivity); the CI end-to-end test reads them.
      activity: yield* activity.snapshot
    })
  })
)
