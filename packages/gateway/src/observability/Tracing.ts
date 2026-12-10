import * as NodeSdk from "@effect/opentelemetry/NodeSdk"
import { ConsoleSpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace"
import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { OtlpSerialization, OtlpTracer } from "effect/observability"

export const TracingConsole = NodeSdk.layer(() => ({
  resource: { serviceName: "swa-gateway", serviceVersion: "0.1.0" },
  spanProcessor: new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() })
}))

export const TracingLive = (mode: "off" | "console" | "otlp", otlpUrl: string) => {
  if (mode === "console") return TracingConsole
  if (mode === "otlp") {
    return OtlpTracer.layer({
      url: otlpUrl,
      resource: { serviceName: "swa-gateway", serviceVersion: "0.1.0" }
    }).pipe(Layer.provide(OtlpSerialization.layerJson), Layer.provide(FetchHttpClient.layer))
  }
  return Layer.empty
}
