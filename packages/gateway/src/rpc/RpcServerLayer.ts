import { GatewayRpcs } from "@swa/protocol"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { GatewayConfig } from "../config/GatewayConfig.ts"
import { Stt } from "../speech/Stt.ts"
import { Tts } from "../speech/Tts.ts"
import { RpcHandlersLive } from "./RpcHandlers.ts"

export const serialization =
  process.env.SWA_SERIALIZATION === "binary"
    ? RpcSerialization.layerSchemaBinary()
    : RpcSerialization.layerNdjson

export const GatewayRpcRoute = RpcServer.layer(GatewayRpcs).pipe(
  Layer.provide(RpcHandlersLive),
  Layer.provide(RpcServer.layerProtocolWebsocket({ path: "/rpc" })),
  Layer.provide(serialization)
)

export const HealthRoute = HttpRouter.add("GET", "/health", HttpServerResponse.text("ok"))

export const StatusRoute = HttpRouter.add(
  "GET",
  "/status",
  Effect.gen(function*() {
    const cfg = yield* GatewayConfig
    const stt = yield* Stt
    const tts = yield* Tts
    return HttpServerResponse.jsonUnsafe({
      ok: true,
      environment: cfg.environment,
      demoMode: cfg.demoMode,
      stt: stt.provider,
      tts: tts.provider
    })
  })
)
