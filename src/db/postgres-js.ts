// wrapPostgresJs — link postgres.js writes to the request that made them.
//
// postgres.js has no driver hook the agent can patch (unlike `pg`), so
// without this its writes reach `ezlogs_audit_log` with no correlation
// id and show up as their own actions with no actor (Drizzle on
// postgres-js, Vercel Postgres templates). Wrapping the `sql` instance
// tags each write the way the `pg` patch does: inside a transaction,
// after `set_config('ezlogs.correlation_id', …, true)` (and the actor
// id), which the audit trigger reads.
//
//   import postgres from "postgres"
//   import { wrapPostgresJs } from "ezlogs-nextjs/postgres"
//
//   export const sql = wrapPostgresJs(postgres(process.env.DATABASE_URL!))
//   export const db = drizzle(sql, { schema })   // Drizzle postgres-js
//
// Tagged (only inside a captured request / job, with the trigger reader
// wired):
//   - a standalone write (`sql\`insert …\``, `sql.unsafe("update …")`,
//     Drizzle inserts / updates / deletes) runs as BEGIN; set_config;
//     <write>; COMMIT on one idle pooled connection (postgres.js 3.4+: the
//     first three sent together, 2 round trips; see dispatchReserved; a busy
//     pool runs it untagged). The query object the
//     caller holds settles after COMMIT (a COMMIT error rejects it, as
//     autocommit would have).
//   - `sql.begin(fn)` (Drizzle's `db.transaction`) runs set_config first
//     inside the transaction, then `fn`.
// Left untagged (rows still ship, as their own actions, never on another
// request): reads, cursors / forEach / COPY streams, `sql.file`,
// `sql.reserve()` connections (the caller may hold its own BEGIN there),
// and writes hidden in a function call (`select my_fn()`).

import { configuration } from "../configuration.js";
import { isWriteSql } from "./sql-write.js";
import { getDatabaseContext, type DatabaseContextSnapshot } from "../triggers/context.js";
import { noteTaggedWrite } from "../triggers/reader.js";

/** The parts of a postgres.js `Query` (a lazy Promise subclass) we use. */
interface PgJsQuery extends Promise<unknown> {
  strings: ReadonlyArray<string>;
  args: unknown[];
  tagged: boolean;
  options: Record<string, unknown>;
  handler: ((query: PgJsQuery) => void) & { debug?: unknown };
  canceller: ((query: PgJsQuery) => unknown) | null;
  cancel(): unknown;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  isRaw?: unknown;
  cancelled?: unknown;
  cursorFn?: unknown;
  forEachFn?: unknown;
  onlyDescribe?: unknown;
  streaming?: unknown;
}

interface PgJsSql {
  (...args: unknown[]): unknown;
  unsafe(...args: unknown[]): unknown;
  begin(...args: unknown[]): Promise<unknown>;
  reserve?: () => Promise<PgJsReserved>;
}

interface PgJsReserved {
  (...args: unknown[]): unknown;
  unsafe(...args: unknown[]): unknown;
  release(): void;
}

const SET_CONTEXT_SQL =
  "select set_config('ezlogs.actor_id', $1, true), set_config('ezlogs.correlation_id', $2, true)";

const wrappedInstances = new WeakSet<object>();

/**
 * Wrap a postgres.js `sql` instance so writes made inside a captured
 * request carry its correlation id and actor. Returns the same API (a
 * Proxy); pass the result to `drizzle()` for Drizzle on postgres-js.
 * Anything that isn't a postgres.js instance is returned unchanged.
 */
export function wrapPostgresJs<T>(sql: T): T {
  if (typeof sql !== "function" || wrappedInstances.has(sql)) return sql;
  const base = sql as unknown as PgJsSql;
  if (typeof base.unsafe !== "function" || typeof base.begin !== "function") return sql;

  const unsafe = (...args: unknown[]) => tagIfWrite(base, base.unsafe(...args));
  const begin = (...args: unknown[]) => beginWithContext(base, args);
  const proxy = new Proxy(base, {
    apply: (target, thisArg, args) => tagIfWrite(base, Reflect.apply(target, thisArg, args)),
    get: (target, prop) =>
      prop === "unsafe" ? unsafe : prop === "begin" ? begin : Reflect.get(target, prop),
  });
  wrappedInstances.add(proxy);
  return proxy as unknown as T;
}

/** Context to tag with, or null when tagging can't matter (no reader / no request). */
function tagContext(): DatabaseContextSnapshot | null {
  if (configuration().databaseReader == null) return null;
  const ctx = getDatabaseContext();
  return ctx.correlationId ? ctx : null;
}

function setContext(tx: PgJsSql, ctx: DatabaseContextSnapshot): unknown {
  return tx.unsafe(SET_CONTEXT_SQL, [ctx.actorId ?? "", ctx.correlationId]);
}

// The query is lazy: it runs when awaited. Swap its dispatch so the
// decision (and the context read) happens at that moment, in the
// awaiting request's async context.
function tagIfWrite(base: PgJsSql, value: unknown): unknown {
  if (!isQuery(value) || !isWrite(value.strings)) return value;
  const original = value.handler;
  value.handler = Object.assign((query: PgJsQuery) => dispatch(base, query, original), {
    debug: original.debug,
  });
  return value;
}

function dispatch(base: PgJsSql, query: PgJsQuery, original: PgJsQuery["handler"]): void {
  const ctx = tagContext();
  // Already cancelled: postgres.js's own dispatch skips it.
  if (!ctx || query.cancelled || query.cursorFn || query.forEachFn || query.onlyDescribe || query.streaming) {
    original(query);
    return;
  }
  if (typeof base.reserve === "function") {
    dispatchReserved(base, query, original, ctx);
    return;
  }
  let tagged = false;
  let setFailed = false;
  // `query.cancel()` must reach the statement that actually runs.
  let copy: PgJsQuery | null = null;
  let cancelled = false;
  // Only a running statement is cancelled at once: postgres.js never runs nor
  // settles a query cancelled while it waits behind another on the
  // connection; one cancelled before it runs is rolled back after it.
  query.canceller = () => {
    cancelled = true;
    if ((copy as { active?: boolean } | null)?.active) copy!.cancel();
  };
  base
    .begin(async (tx: PgJsSql) => {
      // Cancelled during BEGIN: never run it.
      if (cancelled) throw cancelError();
      // Same statement, same modifiers (`.values()`, `.raw()`, simple
      // mode), on the transaction's connection. Built before `tagged` is
      // set: if postgres.js internals ever differ, the write runs untagged.
      const built = (
        query.tagged
          ? tx(query.strings, ...query.args)
          : tx.unsafe(query.strings[0], query.args, query.options)
      ) as PgJsQuery;
      Object.assign(built.options, query.options);
      built.isRaw = query.isRaw;
      copy = built;
      noteTaggedWrite(ctx.correlationId);
      // set_config and the write sent together (postgres.js pipelines queries
      // on a connection): one round trip less (0.4.32). If set_config fails,
      // the transaction is aborted and the write ran nothing: it runs again
      // untagged.
      const [set, written] = await Promise.allSettled([setContext(tx, ctx) as Promise<unknown>, built]);
      if (set.status === "rejected") {
        setFailed = true;
        throw set.reason;
      }
      tagged = true;
      if (written.status === "rejected") throw written.reason;
      if (cancelled) throw cancelError(); // ran before the cancel could reach it: rolled back
      return written.value;
    })
    .then(
      (result) => query.resolve(result),
      // BEGIN, the copy or set_config failed before the write could run: run
      // it untagged (unless the caller cancelled it). Once the write was sent
      // (the connection closed under it), its error is the caller's, as
      // postgres.js gives it: never run twice.
      (error) => (tagged || cancelled || (copy && !setFailed) ? query.reject(error) : original(query)),
    );
}

// How long a tagged write waits for an idle connection before it runs untagged, as it would have.
const RESERVE_WAIT_MS = 50;

// Errors after which the connection is gone: postgres.js already took it out of the pool, so nothing
// more is sent on it and it is not released (a statement sent on a closed connection throws an
// uncaught error in postgres.js, which ends the app's process).
function connectionGone(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code.startsWith("CONNECTION_") || /^57P0[1-3]$/.test(code));
}

// postgres.js 3.4+ (`sql.reserve()`): the write in its own transaction on a reserved connection,
// BEGIN, set_config and the write sent together, then COMMIT (or ROLLBACK when the write failed or
// was cancelled): 2 round trips. Not `sql.begin`: postgres.js's begin, its connection closed under it
// (a failover, a killed backend), throws an uncaught error that ends the process and leaves the pool
// stuck. A reserved connection is one with nothing queued: when none is idle within RESERVE_WAIT_MS
// (a busy pool), the write runs untagged at once rather than waiting.
function dispatchReserved(
  base: PgJsSql,
  query: PgJsQuery,
  original: PgJsQuery["handler"],
  ctx: DatabaseContextSnapshot,
): void {
  let copy: (PgJsQuery & { active?: boolean }) | null = null;
  let cancelled = false;
  let gaveUp = false;
  // Only a running statement is cancelled at once: postgres.js never runs nor settles a query
  // cancelled while it waits behind another on the connection; one cancelled before it runs is
  // rolled back after it.
  query.canceller = () => {
    cancelled = true;
    if (copy?.active) copy.cancel();
  };
  const untagged = Symbol("untagged");
  let reserved = false;
  const timer = setTimeout(() => {
    if (reserved) return;
    gaveUp = true;
    if (cancelled) query.reject(cancelError());
    else original(query);
  }, RESERVE_WAIT_MS);
  (timer as { unref?: () => void }).unref?.();
  base.reserve!()
    .then(async (conn) => {
      clearTimeout(timer);
      reserved = true;
      let release = true;
      try {
        if (gaveUp) return untagged;
        if (cancelled) throw cancelError();
        let built: PgJsQuery & { active?: boolean };
        try {
          // Same statement, same modifiers (`.values()`, `.raw()`, simple mode).
          built = (
            query.tagged ? conn(query.strings, ...query.args) : conn.unsafe(query.strings[0], query.args, query.options)
          ) as PgJsQuery;
          Object.assign(built.options, query.options);
          built.isRaw = query.isRaw;
        } catch {
          return untagged; // postgres.js internals differ: the write runs as it would have
        }
        const begin = conn.unsafe("begin") as Promise<unknown>;
        const set = conn.unsafe(SET_CONTEXT_SQL, [ctx.actorId ?? "", ctx.correlationId]) as Promise<unknown>;
        copy = built;
        noteTaggedWrite(ctx.correlationId);
        const outcome = await Promise.allSettled([begin, set, built]);
        const gone = outcome.find((o) => o.status === "rejected" && connectionGone(o.reason));
        if (gone) {
          release = false;
          throw (gone as PromiseRejectedResult).reason;
        }
        const [begun, setDone, written] = outcome;
        const end = async (verb: "commit" | "rollback") => {
          try {
            await conn.unsafe(verb);
          } catch (error) {
            if (connectionGone(error)) release = false;
            throw error;
          }
        };
        if (begun!.status === "rejected" || setDone!.status === "rejected") {
          await end("rollback").catch(() => {});
          return untagged; // the transaction was aborted: the write ran nothing
        }
        if (written!.status === "rejected" || cancelled) {
          await end("rollback").catch(() => {});
          throw written!.status === "rejected" ? written!.reason : cancelError();
        }
        await end("commit");
        return written!.value;
      } finally {
        if (release) conn.release();
      }
    })
    .then(
      (result) => {
        if (gaveUp) return;
        if (result !== untagged) query.resolve(result);
        else if (cancelled) query.reject(cancelError());
        else original(query);
      },
      (error) => {
        clearTimeout(timer);
        reserved = true;
        if (gaveUp) return;
        // No connection could be reserved: run it as postgres.js would (unless cancelled). Once the
        // write was sent, its error is the caller's: never run twice.
        if (copy || cancelled) query.reject(error);
        else original(query);
      },
    );
}

function cancelError(): Error {
  return Object.assign(new Error("canceling statement due to user request"), { code: "57014" });
}

function beginWithContext(base: PgJsSql, args: unknown[]): Promise<unknown> {
  const last = args.length - 1;
  const fn = args[last];
  const ctx = tagContext();
  if (typeof fn !== "function" || !ctx) return base.begin(...args);
  const withContext = async (tx: PgJsSql) => {
    await setContext(tx, ctx);
    noteTaggedWrite(ctx.correlationId);
    const result = fn(tx);
    // postgres.js runs an array of queries returned from the callback.
    return Array.isArray(result) ? Promise.all(result) : result;
  };
  return base.begin(...args.slice(0, last), withContext);
}

function isQuery(value: unknown): value is PgJsQuery {
  const q = value as PgJsQuery | null;
  return (
    value instanceof Promise &&
    typeof q!.handler === "function" &&
    Array.isArray(q!.strings) &&
    typeof q!.resolve === "function"
  );
}

/** INSERT / UPDATE / DELETE / MERGE, or a WITH whose body writes (isWriteSql). @internal */
export function isWrite(strings: ReadonlyArray<string>): boolean {
  return isWriteSql(strings.join(" "));
}
