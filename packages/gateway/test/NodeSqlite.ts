/**
 * Test-only `SqlClient` on Node's built-in `node:sqlite` (vitest runs on Node, where the
 * gateway's `bun:sqlite` driver does not exist). Same shape as the Bun driver: one connection,
 * serialized by a semaphore, WAL, 5 second busy timeout, `BEGIN IMMEDIATE` transactions.
 */
import { DatabaseSync } from "node:sqlite"
import { Effect, Layer, Semaphore, Stream } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, SqlConnection, SqlError, Statement } from "effect/sql"

const classify = (cause: unknown, message: string, operation: string) =>
  new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause, { message, operation }) })

export const NodeSqliteLive = (filename: string): Layer.Layer<SqlClient.SqlClient> =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function*() {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const db = new DatabaseSync(filename)
          db.exec("PRAGMA busy_timeout = 5000;")
          if (filename !== ":memory:") db.exec("PRAGMA journal_mode = WAL;")
          return db
        }),
        (db) => Effect.sync(() => db.close())
      )
      const run = (sql: string, params: ReadonlyArray<unknown>) =>
        Effect.try({
          try: () => db.prepare(sql).all(...(params as Array<never>)) as Array<any>,
          catch: (cause) => classify(cause, "Failed to execute statement", "execute")
        })
      const values = (sql: string, params: ReadonlyArray<unknown>) =>
        Effect.try({
          try: () => {
            const statement = db.prepare(sql)
            statement.setReturnArrays(true)
            return statement.all(...(params as Array<never>)) as unknown as Array<ReadonlyArray<unknown>>
          },
          catch: (cause) => classify(cause, "Failed to execute statement", "executeValues")
        })
      const connection: SqlConnection.Connection & { readonly isTransaction: () => boolean } = {
        isTransaction: () => db.isTransaction,
        execute: (sql, params, transformRows) =>
          transformRows ? Effect.map(run(sql, params), transformRows) : run(sql, params),
        executeRaw: (sql, params) => run(sql, params),
        executeValues: values,
        executeValuesUnprepared: values,
        executeUnprepared: (sql, params, transformRows) =>
          transformRows ? Effect.map(run(sql, params), transformRows) : run(sql, params),
        executeStream: () => Stream.die("executeStream not implemented")
      }
      const { acquirer, borrower, isTransaction, onCommitFailure, transactionAcquirer } = SqlClient
        .makeSqliteAcquirers({
          connection: Effect.succeed(connection),
          semaphore: yield* Semaphore.make(1),
          isTransaction: (conn) => conn.isTransaction()
        })
      return yield* SqlClient.make({
        driver: "sqlite-node-test",
        acquirer,
        borrower,
        compiler: Statement.makeCompilerSqlite(),
        transactionAcquirer,
        onCommitFailure,
        isTransaction,
        releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
        beginTransaction: "BEGIN IMMEDIATE",
        spanAttributes: [["db.system.name", "sqlite"]]
      })
    })
  ).pipe(Layer.provide(Reactivity.layer))
