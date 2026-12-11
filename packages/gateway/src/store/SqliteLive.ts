import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Effect, FileSystem, Layer, Path } from "effect"

/**
 * The gateway's one SQLite database (Bun driver). The cluster runner and message storage,
 * workflow state, the AgentThread entity table, the event log and the gateway store all share
 * this single client: one connection serialized by the driver's semaphore, in WAL mode with a
 * 5 second busy timeout, so concurrent writers in this process never see SQLITE_BUSY. Another
 * process opening the same file (a second gateway on the same `--db`) waits on the busy timeout;
 * give each environment its own file.
 */
export const SqliteLive = (filename: string) =>
  Layer.unwrap(
    Effect.gen(function*() {
      if (filename !== ":memory:") {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(path.dirname(filename), { recursive: true })
      }
      return SqliteClient.layer({ filename })
    })
  )
