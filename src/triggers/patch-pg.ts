// patchPgClient — tags the statements a request sends through `pg` so the
// audit trigger knows which request (and person) made each row change.
//
// How: each statement sent inside a captured request (or job) gets a
// comment appended at the very end of its text,
//
//     <the app's SQL>
//     /*ezlogs:<correlation id>:<actor token>*/
//
// which the trigger reads from current_query() (00_install.sql,
// ezlogs_statement_tag). The comment is the only change:
//   - no transaction of ours, no set_config, no extra round trip: the
//     app's statements, transactions and savepoints run exactly as sent;
//   - writes made by a function (`select my_fn()`) are tagged too, since
//     current_query() is the client's top-level statement;
//   - works through transaction poolers (pgbouncer, Supavisor): the tag
//     travels with the statement, never with the session;
//   - pg_stat_statements groups as before (its query id ignores comments).
// Left untagged (rows still ship, as their own action, never on another
// request): named prepared statements (`{ name, text }`: pg requires the
// same text for a name, and a per-request text would defeat the cache),
// submittables (cursors, streams, COPY), and transaction / session
// control statements (BEGIN, COMMIT, SET, …), which write nothing.
//
// The tag carries only the agent's own correlation id format and an
// opaque actor token (actor-tokens.ts): no person's id is ever in the
// statement's text, which reaches database logs and APM spans. Nothing in
// it can end the comment early; an app's data (a string literal) can
// never come after it.
//
// Also: Pool.connect callbacks run in their caller's async context
// (patchPgPool), so a queued `pool.query` is tagged with its own
// request's id, never the one whose release handed it the client.
//
// Idempotent; safe to call from `ezlogs.init`.

import { getCurrentActor } from "../actor.js";
import { current as currentCorrelation, currentScope } from "../correlation.js";
import { actorTokenFor, ACTOR_TOKEN } from "./actor-tokens.js";
import { notePgProbe } from "./pg-probe.js";
import { logger } from "../logger.js";
import { makeAsyncContextCapture } from "../edge-fallback.js";
import { isWriteSql, sqlHead } from "../db/sql-write.js";
import { noteTaggedWrite } from "./reader.js";

interface PgQueryConfig {
  text?: string;
  name?: string;
  values?: unknown[];
  rowMode?: string;
  types?: unknown;
  submit?: unknown;
  // pg accepts arbitrary fields on the config object
  [key: string]: unknown;
}

type PgQueryArg = string | PgQueryConfig;

/**
 * Minimal shape of `pg.Client.prototype.query`. The real signature
 * is overloaded across (text, values?, cb?) and (config, cb?). We
 * forward both shapes through to the original.
 */
type PgClientQuery = (
  this: unknown,
  config: PgQueryArg,
  values?: unknown,
  callback?: unknown,
) => unknown;

interface PgClientCtor {
  prototype: { query: PgClientQuery; _ezlogsPatched?: boolean };
}

interface PgPoolCtor {
  // eslint-disable-next-line @typescript-eslint/ban-types
  prototype: { connect?: Function; _ezlogsPoolPatched?: boolean };
}

interface PgModule {
  Client: PgClientCtor;
  Pool?: PgPoolCtor;
}

/** The agent's own correlation id format (correlation.ts); anything else is never put in a tag. */
const CORRELATION_ID = /^ezl_[0-9]{1,16}_[0-9a-f]{8}$/;
/** Statements that write nothing and that some tools expect verbatim: never tagged. */
const CONTROL_VERBS = new Set([
  "BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE",
  "SET", "RESET", "SHOW", "DISCARD", "DEALLOCATE", "PREPARE", "EXECUTE",
  "LISTEN", "UNLISTEN", "NOTIFY", "LOCK", "VACUUM", "ANALYZE", "EXPLAIN",
]);

/**
 * Patch `pg.Client.prototype.query` to tag the current request's
 * statements. Idempotent.
 *
 * Pass the customer's `pg` module (e.g. `import * as pg from "pg"; ezlogs.init({patchPgClient: pg})`)
 * so we patch the instance the customer's code is using. Importing
 * `pg` from inside the agent could pick up a *different* copy on
 * monorepos and the patch wouldn't take effect.
 */
export function patchPgClient(pgModule: PgModule): void {
  if (!pgModule || !pgModule.Client || !pgModule.Client.prototype) {
    logger.debug("patchPgClient: not a recognized pg module shape, skipping");
    return;
  }
  patchPgPool(pgModule.Pool);
  const proto = pgModule.Client.prototype;
  if (proto._ezlogsPatched) return;

  const originalQuery = proto.query;
  proto.query = function patchedQuery(this: object, config, values, callback) {
    let sent: PgQueryArg = config;
    try {
      noteProbe(config, values);
      sent = tagged(config);
    } catch (error) {
      // Never the app's error: the statement goes out as the app wrote it.
      logger.debug(`patchPgClient: tagging skipped: ${error instanceof Error ? error.message : String(error)}`);
      sent = config;
    }
    return (originalQuery as PgClientQuery).call(this, sent, values, callback);
  } as PgClientQuery;
  proto._ezlogsPatched = true;
}

/** The Prisma extension's set_config query, sent through this `pg`: its client is tagged here (pg-probe.ts). */
function noteProbe(config: PgQueryArg, values: unknown): void {
  const text = typeof config === "string" ? config : config?.text;
  if (typeof text !== "string" || !text.startsWith(PROBE_SQL_START)) return;
  const list = Array.isArray(values) ? values : typeof config === "object" ? config.values : null;
  if (Array.isArray(list)) notePgProbe(list[2]);
}
const PROBE_SQL_START = "SELECT set_config('ezlogs.correlation_id', $1, TRUE), set_config('ezlogs.actor_id', $2, TRUE), $3";

/**
 * The statement to send: the app's own, with the request's tag appended
 * when there is a request and the statement can carry one. Never mutates
 * the app's config object.
 */
function tagged(config: PgQueryArg): PgQueryArg {
  const correlationId = currentCorrelation();
  if (!correlationId || !CORRELATION_ID.test(correlationId)) return config;
  if (typeof config === "object" && config !== null) {
    if (typeof config.submit === "function") return config; // cursor, stream, COPY, pg.Query
    if (config.name) return config; // named prepared statement: its text must stay the same
  }
  const text = typeof config === "string" ? config : typeof config?.text === "string" ? config.text : null;
  if (!text) return config;
  const verb = /^[A-Za-z]+/.exec(sqlHead(text))?.[0]?.toUpperCase() ?? "";
  if (CONTROL_VERBS.has(verb)) return config;

  const scope = currentScope();
  const tag = statementTag(correlationId, scope ? actorTokenFor(scope, getCurrentActor()) : null);
  // A write (or a procedure call) leaves rows for this request to claim. A
  // write made by a function in a SELECT is tagged too; the sweep sends it
  // under this request's id a few minutes later.
  if (isWriteSql(text) || verb === "CALL") noteTaggedWrite(correlationId);
  return typeof config === "string" ? `${text}${tag}` : { ...config, text: `${text}${tag}` };
}

/** `\n/*ezlogs:<id>:<actor token>*\/`, on its own line so an app's trailing `-- comment` never hides it. */
export function statementTag(correlationId: string, actorToken: string | null): string {
  return `\n/*ezlogs:${correlationId}:${actorToken && ACTOR_TOKEN.test(actorToken) ? actorToken : ""}*/`;
}

/**
 * Run each `Pool.connect(callback)` callback in its caller's async
 * context. When every client is busy, pg-pool queues the callback and
 * calls it from whichever request releases a client, so `pool.query`
 * (Drizzle node-postgres, `@prisma/adapter-pg`) would run, and be
 * tagged, under that other request's correlation id. The promise form
 * needs nothing: an `await` resumes in the awaiting context. No-op
 * without `AsyncLocalStorage.snapshot`; a failed capture calls the
 * callback unbound (the old behavior).
 */
function patchPgPool(Pool: PgPoolCtor | undefined): void {
  const proto = Pool?.prototype;
  if (!proto || typeof proto.connect !== "function" || proto._ezlogsPoolPatched) return;
  const captureAndRun = makeAsyncContextCapture();
  if (!captureAndRun) return;
  const originalConnect = proto.connect;
  proto.connect = function patchedConnect(this: unknown, ...args: unknown[]) {
    const cb = args[0];
    if (typeof cb === "function") {
      try {
        const run = captureAndRun();
        args[0] = (...cbArgs: unknown[]) => run(() => cb(...cbArgs));
      } catch {
        // fail open: the callback runs unbound, as before
      }
    }
    return originalConnect.apply(this, args);
  };
  proto._ezlogsPoolPatched = true;
}

/** Test-only: kept for older tests; the patch holds no per-client state any more. */
export function _resetPatchPgStateForTests(): void {}
