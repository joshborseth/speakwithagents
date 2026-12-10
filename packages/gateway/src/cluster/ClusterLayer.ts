import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Layer } from "effect"
import { ClusterWorkflowEngine, SingleRunner } from "effect/cluster"
import { Digest } from "effect/crypto"
import { AgentThreadLive } from "./AgentThread.ts"
import { TurnDeliveryLive } from "./TurnWorkflow.ts"

export const SqlLive = (filename: string) => {
  if (filename !== ":memory:") {
    mkdirSync(dirname(filename), { recursive: true })
  }
  return SqliteClient.layer({ filename })
}

export const ClusterLive = (filename: string) =>
  SingleRunner.layer({ runnerStorage: "sql" }).pipe(
    Layer.provide(Digest.layerWebCrypto),
    Layer.provideMerge(SqlLive(filename))
  )

export const WorkflowEngineLive = (filename: string) =>
  ClusterWorkflowEngine.layer.pipe(Layer.provideMerge(ClusterLive(filename)))

export const AppClusterLive = (filename: string, hearTimeoutSeconds = 900) =>
  Layer.mergeAll(AgentThreadLive, TurnDeliveryLive(hearTimeoutSeconds)).pipe(
    Layer.provideMerge(WorkflowEngineLive(filename))
  )
