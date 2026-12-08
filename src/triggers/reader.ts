// Audit-log reader — turn `ezlogs_audit_log` rows into the agent's
// canonical `database_callback` events.
//
// This is the bridge the trigger-based capture path needs. The
// SQL trigger (00_install.sql) writes a JSONB old_row / new_row
// per mutation, tagged with the correlation id of the request that
// made it (from the `ezlogs.correlation_id` GUC on direct `pg`
// connections, or PostgREST's `request.headers` for supabase-js).
// At the end of each request, the HTTP capturer calls
// `flushAuditLog`, which CLAIMS (deletes and returns) every row
// tagged with the current correlation id and emits one
// `database_callback` event per row through `emitDbEvent`.
//
// Correlation rule (CLAUDE.md §4: partial is OK, wrong is not):
// a request only ever emits rows carrying ITS OWN correlation id.
// Rows with no correlation id (writes from a client the agent can't
// tag: Prisma's default Rust engine, postgres.js, cron scripts…) are
// never attributed to whichever request happens to be open. A
// throttled sweep emits them as their own actions, without an actor.
// (Before 0.2.0 a "snapshot" fallback claimed every untagged row
// written during a request; under concurrency that stamped other
// users' writes with the wrong actor.)
//
// Retention: rows are deleted when claimed, so the table only holds
// rows not yet emitted. Untagged rows and rows older than
// ORPHAN_AGE are drained by the sweep; rows older than PRUNE_AGE are
// deleted without emitting (e.g. when no request ran for a week). A
// day-long idle (crons, other processes writing) still ships.
//
// The reader itself doesn't open transactions or connections; it
// takes a `SqlExecutor` (the same shape `applyDatabaseContext` uses).

import { logger } from "../logger.js";
import {
  emitDbEvent,
  type DbAttributeChange,
  type DbOperation,
} from "../db/shared.js";
import {
  current as currentCorrelation,
  currentScope,
  generate as generateCorrelation,
  runWithCorrelation,
  runOutsideRequest,
} from "../correlation.js";
import { getCurrentActor, runWithActorScope } from "../actor.js";
import { currentEmittedAuditIds } from "./emit-dedup.js";
import { storedActor } from "./actor-tokens.js";
import { makeAsyncContextCapture } from "../edge-fallback.js";
import { bufferSize } from "../pipeline/buffer.js";
import { configuration } from "../configuration.js";
import type { SqlExecutor } from "./context.js";
import type { ActorContext } from "../configuration.js";

/**
 * Shape of one row returned by the audit-log query. Matches the
 * column list in `00_install.sql`. Drivers vary on how they
 * deserialize jsonb (`pg` returns plain objects; some serverless
 * drivers return strings) — `coerceJsonb` below handles both.
 */
export interface AuditRow {
  /**
   * The audit log row's primary key, stringified. Used only for
   * within-request emit dedup — never reaches the wire.
   */
  id: string;
  table_name: string;
  op: "INSERT" | "UPDATE" | "DELETE";
  old_row: Record<string, unknown> | string | null;
  new_row: Record<string, unknown> | string | null;
  resource_id: string | null;
  /** Stored correlation id (null when the write couldn't be tagged). */
  correlation_id?: string | null;
  /** Postgres transaction id — groups untagged rows into one action. */
  txid?: string | null;
  /** When the trigger fired — becomes the event timestamp. */
  captured_at?: Date | null;
  /** Actor id the writer set (`ezlogs.actor_id`), null when none. */
  actor_id?: string | null;
}

/**
 * Result shape from `exec`. Drivers diverge; we accept the most
 * common: `{ rows: [...] }` (pg, postgres.js with `.array()`),
 * a bare array (drizzle's `db.execute` returns the rows directly),
 * and `{ rowCount, rows }`. Anything else falls back to "no rows."
 */
type ExecResult =
  | { rows?: ReadonlyArray<unknown> }
  | ReadonlyArray<unknown>
  | null
  | undefined;

const COLUMNS =
  "id, table_name, op, old_row, new_row, resource_id, correlation_id, txid, captured_at, actor_id";

/** Rows older than this are drained by the sweep even if tagged (their request never flushed). */
const ORPHAN_AGE = "5 minutes";
const ORPHAN_AGE_MS = 5 * 60_000;
/** Rows older than this are deleted without emitting (and never swept). */
const PRUNE_AGE = "7 days";
const SWEEP_BATCH = 500;
const SWEEP_MAX_BATCHES = 20;
const SWEEP_BUDGET_MS = 2_000;
// Like the Supabase install's outbox: rows waiting past this many are dropped,
// oldest first, so the table can never grow without bound in the app's database.
const MAX_WAITING_ROWS = 500_000;
const CAP_BATCH = 10_000;
const CAP_WARN_INTERVAL_MS = 60 * 60_000;
// shortcut: prunes at most 2k rows per 10 min per process (~290k/day)
// of expired rows; a bigger backlog takes longer to clear (it stays
// invisible: never swept) and warns once. Raise it if that warning shows.
const PRUNE_BATCH = 2_000;
const SWEEP_INTERVAL_MS = 10_000;
const PRUNE_INTERVAL_MS = 10 * 60_000;

// Module state is per process (per bundle layer); duplicates only mean
// an extra cheap sweep, never a double emit (claims are DELETEs).
let lastSweepAt = 0;
let lastPruneAt = 0;
let pruneBacklogWarned = false;
// Last request / job flush in this process. The timer sweep runs only
// for a while after it, so an idle app doesn't query the database
// forever (keeps Neon & co. asleep).
let lastRequestFlushAt = 0;
// DELETE denied (read-only reader role): fall back to SELECT and
// leave retention to the customer.
let deleteDenied = false;
// txid → generated correlation id, so an untagged transaction split
// across two sweep batches still lands in one action.
const txCorrelation = new Map<string, string>();

// Untagged-writes self-check. A client the agent can't tag (plain
// PrismaClient without the extension, a second `pg` copy, a worker
// that never wired anything) writes rows with no correlation id: each
// request then shows up twice (request without names + DB rows
// without actor). When a request / job claims none of its own rows
// but untagged rows were written while it ran, that is a strike (the
// rows may also come from another process: a strike is a hint, not
// proof). After UNTAGGED_STRIKES strikes spread over at least
// untaggedMinSpanMs, and as long as this process has never claimed a
// tagged row, log one warning naming the likely fix. Only a warning:
// the rows are never attributed to the request.
const UNTAGGED_STRIKES = 5;
// Checks per process (one indexed `SELECT 1 … LIMIT 1` each, at most
// one per untaggedCheckIntervalMs), then give up.
const UNTAGGED_CHECK_BUDGET = 50;
let untaggedCheckIntervalMs = 10_000;
let untaggedMinSpanMs = 2 * 60_000;
// A request's window starts at its correlation id's timestamp, at most this far back.
const UNTAGGED_WINDOW_MAX_MS = 5 * 60_000;
// App clock vs database clock (`captured_at`).
const UNTAGGED_CLOCK_SKEW_MS = 1_000;
let taggedRowSeen = false;
let untaggedStrikes = 0;
let untaggedChecks = 0;
let lastUntaggedCheckAt = 0;
let firstUntaggedStrikeAt = 0;
let untaggedWarned = false;

/**
 * Claim (delete + return) the audit rows tagged with `correlationId`,
 * oldest first. A row can only be claimed once, so concurrent flushes
 * never emit the same row twice.
 *
 * If the reader role may not DELETE, falls back to a plain SELECT
 * (rows then stay until the customer cleans them up) and warns once.
 *
 * `since` limits the claim to rows written at or after that moment
 * (a job claims only what it wrote, never the enqueuing request's rows).
 *
 * Errors are caught and returned as `[]` — a failed audit read must
 * never break the host request.
 */
export async function readAuditRows(
  exec: SqlExecutor,
  correlationId: string,
  since: Date | null = null,
): Promise<AuditRow[]> {
  const where = since ? "correlation_id = $1 AND captured_at >= $2" : "correlation_id = $1";
  const params: unknown[] = since ? [correlationId, since.toISOString()] : [correlationId];
  try {
    if (!deleteDenied) {
      try {
        return sortById(
          extractRows(
            (await exec(
              `DELETE FROM ezlogs_audit_log WHERE ${where} RETURNING ${COLUMNS}`,
              params,
            )) as ExecResult,
          ).map(normalizeAuditRow),
        );
      } catch (err) {
        if (!isPermissionDenied(err)) throw err;
        deleteDenied = true;
        warnDeleteDenied();
      }
    }
    const result = (await exec(
      `SELECT ${COLUMNS} FROM ezlogs_audit_log WHERE ${where} ORDER BY id ASC`,
      params,
    )) as ExecResult;
    return extractRows(result).map(normalizeAuditRow);
  } catch (err) {
    logger.debug(
      `readAuditRows failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

function warnDeleteDenied(): void {
  logger.warn(
    "the database role used by the agent cannot DELETE from ezlogs_audit_log. " +
      "Rows will not be cleaned up after they are sent; grant DELETE or schedule " +
      "`DELETE FROM ezlogs_audit_log WHERE captured_at < now() - interval '7 days'`.",
  );
}

/**
 * Drain rows no request will claim: untagged rows, and tagged rows
 * older than ORPHAN_AGE. Each is emitted under its stored correlation
 * id, or — when it has none — under one fresh id per database
 * transaction, always with no actor. Never attributes a row to the
 * request that happens to run the sweep.
 *
 * Returns the number of rows emitted. Errors are swallowed.
 */
export async function sweepAuditLog(exec: SqlExecutor): Promise<number> {
  if (deleteDenied) return 0;
  // Batch after batch while rows wait, within a time budget: one batch per
  // interval sent ~10 rows a second, and a busy app's untagged writes piled up.
  const started = Date.now();
  let total = 0;
  for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch++) {
    // Never more than half the buffer: swept rows are deleted as they are read,
    // so pushing out queued events (the buffer drops its oldest) would lose them.
    if (bufferSize() + SWEEP_BATCH > configuration().bufferSize / 2) break;
    const sent = await sweepOnce(exec);
    total += sent;
    if (sent < SWEEP_BATCH || Date.now() - started >= SWEEP_BUDGET_MS) break;
  }
  lastSweepFull = total >= SWEEP_BATCH * SWEEP_MAX_BATCHES;
  return total;
}

async function sweepOnce(exec: SqlExecutor): Promise<number> {
  try {
    const rows = sortById(
      extractRows(
        (await exec(
          `DELETE FROM ezlogs_audit_log
            WHERE id IN (
              SELECT id FROM ezlogs_audit_log
               WHERE (correlation_id IS NULL
                      OR captured_at < now() - interval '${ORPHAN_AGE}')
                 -- Never resurface history: past the retention cap a
                 -- row is pruned, not sent as new activity.
                 AND captured_at > now() - interval '${PRUNE_AGE}'
               ORDER BY id
               LIMIT ${SWEEP_BATCH}
               FOR UPDATE SKIP LOCKED)
            RETURNING ${COLUMNS}`,
          [],
        )) as ExecResult,
      ).map(normalizeAuditRow),
    );
    await loadTableMeta(exec, rows);
    for (const row of rows) {
      const correlationId = row.correlation_id ?? correlationForTx(row.txid);
      runWithCorrelation(correlationId, () => emitWithRowActor(row));
    }
    return rows.length;
  } catch (err) {
    logger.debug(
      `sweepAuditLog failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 0;
  }
}

/** Delete rows older than PRUNE_AGE without emitting them. Errors swallowed. */
export async function pruneAuditLog(exec: SqlExecutor): Promise<void> {
  if (deleteDenied) return;
  try {
    const rows = extractRows(
      (await exec(
        `WITH pruned AS (
           DELETE FROM ezlogs_audit_log
            WHERE id IN (
              SELECT id FROM ezlogs_audit_log
               WHERE captured_at < now() - interval '${PRUNE_AGE}'
               LIMIT ${PRUNE_BATCH})
           RETURNING 1)
         SELECT count(*)::int AS n FROM pruned`,
        [],
      )) as ExecResult,
    );
    const pruned = Number((rows[0] as { n?: unknown } | undefined)?.n ?? 0);
    if (pruned >= PRUNE_BATCH && !pruneBacklogWarned) {
      pruneBacklogWarned = true;
      logger.warn(
        `deleted ${pruned} ezlogs_audit_log rows older than ${PRUNE_AGE} unsent; more may remain. ` +
          "The agent only sends rows while requests run; rows written while the app was idle " +
          `for ${PRUNE_AGE}, or faster than the sweep sends them, are dropped.`,
      );
    }
  } catch (err) {
    logger.debug(
      `pruneAuditLog failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Probe whether `ezlogs_audit_log` exists. `true` / `false` when the
 * query answered, `null` when it failed (database unreachable) — the
 * caller must not treat a transient failure as "not installed".
 */
export async function auditLogInstalled(exec: SqlExecutor): Promise<boolean | null> {
  try {
    const rows = extractRows(
      (await exec(
        `SELECT to_regclass('public.ezlogs_audit_log') IS NOT NULL AS installed`,
        [],
      )) as ExecResult,
    );
    const installed = (rows[0] as { installed?: unknown } | undefined)?.installed;
    return typeof installed === "boolean" ? installed : null;
  } catch {
    return null;
  }
}

/**
 * Warn once when the reader's role can't see the audit log's rows.
 * ezlogs_audit_log has row-level security with no policies, so a role
 * that is not the owner (and not superuser / BYPASSRLS) reads 0 rows —
 * silently — even with GRANTs. Returns true when access looks blocked.
 * Errors are swallowed (returns false).
 */
/**
 * Whether the database's EZLogs install reads statement tags (0.4.31+: the pg patch
 * tags statements instead of opening a transaction). An older install still records
 * every change, but cannot tell which request made it: each then shows as its own
 * action until `install-triggers` runs again. Says so once. Errors: assumed current.
 */
export async function checkStatementTagSupport(exec: SqlExecutor): Promise<boolean> {
  try {
    const rows = extractRows(
      (await exec(`SELECT to_regprocedure('public.ezlogs_statement_tag()') IS NOT NULL AS ok`, [])) as ExecResult,
    );
    const ok = (rows[0] as { ok?: unknown } | undefined)?.ok;
    if (ok === false) {
      logger.warn(
        "this database's EZLogs triggers were installed by an older version: database changes are " +
          "recorded but not linked to the request that made them. Run `npx ezlogs-nextjs install-triggers` again.",
      );
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

export async function checkAuditLogAccess(exec: SqlExecutor): Promise<boolean> {
  try {
    const rows = extractRows(
      (await exec(
        `SELECT current_user AS role
           FROM pg_class c
           JOIN pg_roles r ON r.rolname = current_user
          WHERE c.oid = 'public.ezlogs_audit_log'::regclass
            AND c.relrowsecurity
            AND NOT r.rolsuper
            AND NOT r.rolbypassrls
            AND NOT pg_has_role(current_user, c.relowner, 'MEMBER')
            AND NOT EXISTS (SELECT 1 FROM pg_policies p
                             WHERE p.schemaname = 'public'
                               AND p.tablename = 'ezlogs_audit_log')`,
        [],
      )) as ExecResult,
    );
    const role = (rows[0] as { role?: unknown } | undefined)?.role;
    if (typeof role !== "string") return false;
    logger.warn(
      `the database role "${role}" is not the owner of ezlogs_audit_log, which has ` +
        "row-level security, so the agent reads 0 rows and no DB changes are sent. As the " +
        `table owner, run: GRANT SELECT, DELETE ON ezlogs_audit_log TO "${role}"; ` +
        `CREATE POLICY ezlogs_reader ON ezlogs_audit_log TO "${role}" USING (true);`,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect which tables have the `ezlogs_audit` trigger attached. Used
 * by the per-ORM adapters to decide whether their per-mutation emit
 * is redundant (the audit reader will surface the same write with
 * full old/new state) or needs to fire (table isn't tracked, the
 * adapter is the only path that captures it).
 *
 * Read once at agent startup. The result is a Set of table names —
 * we don't read the schema, since `ezlogs_track` only attaches to
 * `public.<table>` and the customer's mutations resolve through the
 * default search_path the same way.
 *
 * Returns null on failure. Callers treat null as "detection unknown,
 * fall back to original suppress-all behavior" — that's the
 * conservative choice: silently double-emitting for trigger-tracked
 * tables is worse than missing capture for an untracked one, because
 * detection failure usually means the trigger install itself isn't
 * complete and there's nothing to read anyway.
 */
export async function detectTriggerTrackedTables(
  exec: SqlExecutor,
): Promise<Set<string> | null> {
  try {
    const result = (await exec(
      `SELECT event_object_table AS table_name
         FROM information_schema.triggers
        WHERE trigger_name = 'ezlogs_audit'
          AND trigger_schema = 'public'`,
      [],
    )) as ExecResult;
    const rows = extractRows(result);
    const tables = new Set<string>();
    for (const row of rows) {
      const r = (row ?? {}) as { table_name?: unknown };
      if (typeof r.table_name === "string" && r.table_name.length > 0) {
        tables.add(r.table_name);
      }
    }
    return tables;
  } catch (err) {
    logger.debug(
      `detectTriggerTrackedTables failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

/**
 * Push every fetched row into the existing `emitDbEvent` pipeline.
 * Public so tests and advanced customers can call it directly.
 */
export function emitAuditRows(rows: ReadonlyArray<AuditRow>): void {
  for (const row of rows) {
    emitWithRowActor(row);
  }
}

/**
 * Emit a row as the actor its writer stored (an opaque token resolved by
 * actor-tokens.ts, or a plain id), never the claiming scope's: several
 * scopes can share a correlation id (a job, workflow steps, an inbound
 * header), and a claim takes every row with that id. A row with no
 * stored actor gets none (who wrote it is unknown).
 */
function emitWithRowActor(row: AuditRow): void {
  runWithActorScope(() => emitOne(row), storedActor(row.actor_id, getCurrentActor()));
}

/**
 * End-of-request entry point. Claims rows for the current correlation
 * id and emits each one, then runs the throttled sweep (untagged /
 * orphaned rows, as their own actions) and prune. Skips when no
 * correlation is in scope or no exec is supplied.
 *
 * The HTTP capturers call this after the user's handler returns,
 * before they push the HTTP event itself, so DB events arrive
 * grouped under the same correlation as the HTTP card.
 */
// Reads that claimed rows (DELETE … RETURNING) and haven't emitted them
// yet. Requests no longer wait for them, so a send or a shutdown waits
// here first, or claimed rows would be lost.
const inFlightFlushes = new Set<Promise<void>>();
const IN_FLIGHT_MAX_MS = 5_000;

/** Resolves once every in-flight audit read has emitted (at most `maxMs`). */
export function settleAuditFlushes(maxMs = IN_FLIGHT_MAX_MS): Promise<void> {
  if (inFlightFlushes.size === 0) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.allSettled([...inFlightFlushes]).then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, maxMs);
      (timer as { unref?: () => void }).unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export function flushAuditLog(
  exec: SqlExecutor | null | undefined,
  options: { since?: Date | null } = {},
): Promise<void> {
  const work = readAndEmit(exec, options);
  inFlightFlushes.add(work);
  const done = () => inFlightFlushes.delete(work);
  work.then(done, done);
  // A read stuck on a stalled database stops holding up sends after a while.
  const forget = setTimeout(done, IN_FLIGHT_MAX_MS);
  (forget as { unref?: () => void }).unref?.();
  work.then(() => clearTimeout(forget), () => clearTimeout(forget));
  return work;
}

// ── Requests' rows: one claim for many requests ─────────────────────────────
//
// A request claims its rows only when it made a tagged write (noteTaggedWrite: a
// database client the agent tags ran a write under its correlation id); a request
// that only read, or touched no database, costs the database nothing. The claims of
// all requests go through one query at a time (`DELETE … WHERE correlation_id =
// ANY($1)`), never one query per request: under load, per-request claims queued on
// the reader's small pool without bound, each holding its request alive (memory grew
// until the process died). Pending claims are bounded; a request past the bound
// leaves its rows to the sweep, which sends them under their own correlation id
// (ORPHAN_AGE later), never on another request.

/**
 * The request and job scopes (correlation.ts CorrelationScope objects) that made a
 * tagged write and have not claimed it yet. Keyed by the scope, never by its id:
 * several scopes can share one id (an inbound header, a job and its request), and one
 * scope's claim must not consume another's mark while its write is still in flight.
 * A WeakSet: a finished scope is forgotten with it. Pinned to globalThis: the Prisma
 * and postgres.js entry points ("ezlogs-nextjs/prisma", "ezlogs-nextjs/postgres") are
 * separate bundles with their own copy of this module.
 */
const TAGGED_SCOPES_KEY = Symbol.for("ezlogs-nextjs:tagged-scopes");
const taggedScopes: WeakSet<object> = ((globalThis as Record<symbol, unknown>)[TAGGED_SCOPES_KEY] ??=
  new WeakSet<object>()) as WeakSet<object>;
/** Requests waiting for the next claim, with the actor each one ran as (for its label and kind). */
const pendingClaims = new Map<string, ActorContext | null>();
const PENDING_CLAIMS_MAX = 2_000;
const CLAIM_BATCH = 200;
/** Serverless: a request waits (through waitUntil) for the claim that covers it. */
const claimWaiters = new Map<string, Array<() => void>>();
let claimRun: Promise<void> | null = null;
/** The newest request that wrote nothing tagged: the untagged-writes self-check's window. */
let untaggedCandidate: { id: string; since: Date | null } | null = null;
/** Without DELETE (SELECT fallback) a row can be read again: the ids already sent. */
const emittedRowIds = new Set<string>();
const EMITTED_ROW_IDS_MAX = 10_000;

/** A tagging client ran a write in the current request or job scope. Never throws. */
export function noteTaggedWrite(correlationId?: string | null): void {
  try {
    const scope = currentScope();
    if (!scope || (correlationId && scope.id !== correlationId)) return;
    taggedScopes.add(scope);
  } catch {
    // never disturb the write
  }
}

/**
 * End of a request: queue its rows for the next claim when it made a tagged write.
 * Returns at once; the returned promise settles when the claim that covers this
 * request has emitted (for serverless, which must keep the function alive until then),
 * or at once when there is nothing to claim. Never rejects.
 */
export function claimRequestRows(
  exec: SqlExecutor | null | undefined,
  options: { since?: Date | null } = {},
): Promise<void> {
  try {
    if (!exec) return Promise.resolve();
    const id = currentCorrelation();
    if (!id) return Promise.resolve();
    lastRequestFlushAt = Date.now();
    startMaintenance(exec); // throttled inside (maintainAuditLog)
    const scope = currentScope();
    if (!scope || !taggedScopes.delete(scope)) {
      // A job's start bounds the self-check's window (its id may be its request's, older).
      untaggedCandidate = { id, since: options.since ?? null };
      return Promise.resolve();
    }
    if (!pendingClaims.has(id)) {
      if (pendingClaims.size >= PENDING_CLAIMS_MAX) return Promise.resolve(); // the sweep sends them
      pendingClaims.set(id, getCurrentActor());
    }
    const waited = new Promise<void>((resolve) => {
      const list = claimWaiters.get(id) ?? [];
      list.push(resolve);
      claimWaiters.set(id, list);
    });
    startClaims(exec);
    return waited;
  } catch {
    return Promise.resolve();
  }
}

// The agent's own background work runs outside any request: from a context taken
// when this module loaded (no request yet), then with correlation, actor and the
// excluded flag cleared. It never tags its own queries as a request's (the pg patch
// reads the correlation), and never keeps a request's state alive while it runs.
const captureRoot = makeAsyncContextCapture();
const runAtRoot: (<R>(fn: () => R) => R) | null = captureRoot ? captureRoot() : null;
function detached<R>(fn: () => R): R {
  const outside = () => runOutsideRequest(fn);
  return runAtRoot ? runAtRoot(outside) : outside();
}

/** Longest a claim or maintenance query holds the loop: a stuck one is left to finish on its own. */
const CLAIM_TIMEOUT_MS = 10_000;
let maintenanceRun: Promise<void> | null = null;

function startClaims(exec: SqlExecutor): void {
  if (claimRun || pendingClaims.size === 0) return;
  const run = detached(() => runClaims(exec))
    .catch((e) => logger.debug(`audit claim failed: ${e instanceof Error ? e.message : String(e)}`))
    .finally(() => {
      if (claimRun === run) claimRun = null;
      // Ids queued while the last query ran: claim them too.
      if (pendingClaims.size > 0) startClaims(exec);
    });
  claimRun = run;
  trackInFlight(run);
}

/**
 * Untagged-writes self-check, prune, sweep and the row cap, one at a time and never
 * in the claim loop: claims never wait behind a sweep. Tracked like a claim: a send,
 * a serverless flush (through waitUntil) and a shutdown wait for it (bounded), so rows
 * a sweep took from the table are emitted before the process freezes or ends.
 */
function startMaintenance(exec: SqlExecutor): void {
  if (maintenanceRun) return;
  const run = detached(async () => {
    const candidate = untaggedCandidate;
    untaggedCandidate = null;
    if (candidate) await withTimeout(checkUntaggedWrites(exec, candidate.id, candidate.since));
    await withTimeout(maintainAuditLog(exec));
  })
    .catch((e) => logger.debug(`audit maintenance failed: ${e instanceof Error ? e.message : String(e)}`))
    .finally(() => {
      if (maintenanceRun === run) maintenanceRun = null;
    });
  maintenanceRun = run;
  trackInFlight(run);
}

/** Settles with `work` or after CLAIM_TIMEOUT_MS, whichever comes first; `work` itself keeps running. */
function withTimeout(work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        logger.debug(`audit-log query still running after ${CLAIM_TIMEOUT_MS} ms: not waiting for it`);
        resolve();
      }, CLAIM_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function trackInFlight(work: Promise<void>): void {
  inFlightFlushes.add(work);
  const done = () => inFlightFlushes.delete(work);
  void work.then(done, done);
  const forget = setTimeout(done, IN_FLIGHT_MAX_MS);
  (forget as { unref?: () => void }).unref?.();
  void work.then(() => clearTimeout(forget), () => clearTimeout(forget));
}

async function runClaims(exec: SqlExecutor): Promise<void> {
  while (pendingClaims.size > 0) {
    const batch = [...pendingClaims].slice(0, CLAIM_BATCH);
    for (const [id] of batch) pendingClaims.delete(id);
    const actors = new Map(batch);
    try {
      // A claim that outlives the timeout still emits its rows when it returns
      // (they were claimed); the loop just stops waiting for it.
      let full = false;
      await withTimeout(claimAndEmit(exec, actors).then((n) => (full = n >= CLAIM_ROW_LIMIT)));
      // A bulk write: more rows wait. Claim them in the next batches while the
      // buffer has room; past that the sweep sends them, under the same id.
      if (full && !deleteDenied && bufferSize() + CLAIM_ROW_LIMIT <= configuration().bufferSize / 2) {
        for (const [id, actor] of batch) if (!pendingClaims.has(id)) pendingClaims.set(id, actor);
      }
    } finally {
      for (const [id] of batch) {
        for (const resolve of claimWaiters.get(id) ?? []) resolve();
        claimWaiters.delete(id);
      }
    }
  }
}

/** Rows one claim query returns at most: a bulk write never comes back in one result. */
const CLAIM_ROW_LIMIT = 1_000;

/** Claims and emits one batch; returns how many rows the query returned. */
async function claimAndEmit(exec: SqlExecutor, actors: Map<string, ActorContext | null>): Promise<number> {
  const rows = await claimRows(exec, [...actors.keys()]);
  await loadTableMeta(exec, rows);
  for (const row of rows) {
    if (!row.correlation_id) continue;
    if (row.id !== "") {
      if (emittedRowIds.has(row.id)) continue;
      if (deleteDenied) rememberEmitted(row.id);
    }
    const actor = storedActor(row.actor_id, actors.get(row.correlation_id) ?? null);
    runWithCorrelation(row.correlation_id, () => runWithActorScope(() => emitOne(row), actor));
  }
  if (rows.length > 0) taggedRowSeen = true;
  return rows.length;
}

function rememberEmitted(rowId: string): void {
  if (emittedRowIds.size >= EMITTED_ROW_IDS_MAX) {
    const oldest = emittedRowIds.values().next().value;
    if (oldest !== undefined) emittedRowIds.delete(oldest);
  }
  emittedRowIds.add(rowId);
}

/** Claim (delete + return) the rows of these correlation ids, oldest first; SELECT without DELETE. */
async function claimRows(exec: SqlExecutor, ids: string[]): Promise<AuditRow[]> {
  if (!deleteDenied) {
    try {
      return sortById(
        extractRows(
          (await exec(
            `DELETE FROM ezlogs_audit_log
              WHERE id IN (SELECT id FROM ezlogs_audit_log WHERE correlation_id = ANY($1)
                            ORDER BY id LIMIT ${CLAIM_ROW_LIMIT} FOR UPDATE SKIP LOCKED)
             RETURNING ${COLUMNS}`,
            [ids],
          )) as ExecResult,
        ).map(normalizeAuditRow),
      );
    } catch (err) {
      if (!isPermissionDenied(err)) throw err;
      deleteDenied = true;
      warnDeleteDenied();
    }
  }
  return sortById(
    extractRows(
      (await exec(
        `SELECT ${COLUMNS} FROM ezlogs_audit_log WHERE correlation_id = ANY($1) ORDER BY id LIMIT ${CLAIM_ROW_LIMIT}`,
        [ids],
      )) as ExecResult,
    ).map(normalizeAuditRow),
  );
}

async function readAndEmit(
  exec: SqlExecutor | null | undefined,
  options: { since?: Date | null },
): Promise<void> {
  if (!exec) return;
  const correlationId = currentCorrelation();
  if (!correlationId) return;
  lastRequestFlushAt = Date.now();
  const read = await readAuditRows(exec, correlationId, options.since ?? null);
  // Without DELETE a row is read again by every claim: one record of what was sent,
  // shared with the batched claims (claimAndEmit).
  const rows = deleteDenied ? read.filter((row) => row.id === "" || !emittedRowIds.has(row.id)) : read;
  if (deleteDenied) for (const row of rows) if (row.id !== "") rememberEmitted(row.id);
  await loadTableMeta(exec, rows);
  emitFresh(rows);
  if (rows.length > 0) taggedRowSeen = true;
  else await checkUntaggedWrites(exec, correlationId, options.since ?? null);

  await maintainAuditLog(exec);
}

/**
 * Flush-timer entry: the throttled prune + sweep, but only until
 * ORPHAN_AGE (+ one sweep) after this process's last request flush, so
 * that request's leftover rows (untagged, or tagged and orphaned) ship
 * without waiting for another request, and an idle app stops querying.
 */
export async function maintainAuditLogAfterRequests(exec: SqlExecutor): Promise<void> {
  if (Date.now() - lastRequestFlushAt >= ORPHAN_AGE_MS + SWEEP_INTERVAL_MS) return;
  await maintainAuditLog(exec);
}

/** Throttled prune + sweep (end of each request, and the flush timer). */
export async function maintainAuditLog(exec: SqlExecutor): Promise<void> {
  const now = Date.now();
  // Prune first, so the sweep never sees rows past the retention cap.
  if (now - lastPruneAt >= PRUNE_INTERVAL_MS) {
    lastPruneAt = now;
    // Awaited: a customer-supplied reader may be a single client, and
    // overlapping queries on it would interleave. Small batch (indexed
    // on captured_at) keeps the cost to a few ms on the request path.
    await pruneAuditLog(exec);
  }
  if (now - lastSweepAt >= SWEEP_INTERVAL_MS) {
    lastSweepAt = now;
    await sweepAuditLog(exec);
    // The cap is read by count (an index scan up to MAX_WAITING_ROWS entries): with the
    // prune, or at once when the sweep could not keep up.
    if (lastSweepFull || now - lastCapCheckAt >= PRUNE_INTERVAL_MS) {
      lastCapCheckAt = now;
      await enforceRowCap(exec);
    }
  }
}

let lastSweepFull = false;
let lastCapCheckAt = 0;

let lastCapWarnAt = 0;
const SIZE_CAP_INTERVAL_MS = 60 * 60_000;
let sizeCap = 0;
let sizeCapAt = 0;

/**
 * Past MAX_WAITING_ROWS waiting rows, or past the size cap (EZLogs could not keep up, or the
 * app wrote while no request ran for days), drop the oldest, never the newest: the table is in
 * the app's own database and must stay bounded. The size cap is the Supabase install's: 5% of
 * the database, between 10 MB and 50 MB, against the waiting rows' size (their count times the
 * newest 100 rows' average), never the table's size on disk, which a drained backlog leaves
 * high; past it, the oldest go until half the cap is left. Index-only reads when under both
 * caps. Errors swallowed.
 */
export async function enforceRowCap(exec: SqlExecutor): Promise<number> {
  if (deleteDenied) return 0;
  try {
    let keep = MAX_WAITING_ROWS;
    // The cap reads the database's size (a walk of its files): once an hour.
    const capSql =
      Date.now() - sizeCapAt >= SIZE_CAP_INTERVAL_MS
        ? "greatest(10485760, least(52428800, pg_database_size(current_database()) / 20))::float8"
        : "NULL::float8";
    let size: { live?: unknown; avg_bytes?: unknown; disk?: unknown; cap?: unknown } | undefined;
    try {
      size = extractRows(
        (await exec(
          `SELECT (SELECT n_live_tup FROM pg_stat_user_tables WHERE relid = to_regclass('ezlogs_audit_log'))::float8 AS live,
                  (SELECT avg(pg_column_size(a.*)) FROM (SELECT * FROM ezlogs_audit_log ORDER BY id DESC LIMIT 100) a)::float8 AS avg_bytes,
                  pg_total_relation_size(to_regclass('ezlogs_audit_log'))::float8 AS disk,
                  ${capSql} AS cap`,
          [],
        )) as ExecResult,
      )[0] as typeof size;
    } catch {
      size = undefined; // the size can't be read here: the count cap still applies
    }
    if (Number(size?.cap) > 0) {
      sizeCap = Number(size!.cap);
      sizeCapAt = Date.now();
    }
    const live = Number(size?.live ?? 0);
    const avg = Number(size?.avg_bytes ?? 0);
    const disk = Number(size?.disk ?? 0);
    const cap = sizeCap;
    // Over the cap by the estimate and on disk (the table's size bounds its rows': an estimate
    // swollen by a few recent large rows drops nothing).
    if (live > 0 && avg > 0 && cap > 0 && live * avg > cap && disk > cap) keep = Math.min(keep, Math.floor(cap / 2 / avg));
    // The id of the newest row past what is kept, by count (ids skip: rolled-back inserts,
    // rows already claimed). Null while fewer rows wait.
    const found = extractRows(
      (await exec(`SELECT id FROM ezlogs_audit_log ORDER BY id DESC OFFSET ${keep} LIMIT 1`, [])) as ExecResult,
    );
    const floor = (found[0] as { id?: unknown } | undefined)?.id;
    if (floor === undefined || floor === null) return 0;
    let dropped = 0;
    for (let batch = 0; batch < 10; batch++) {
      const rows = extractRows(
        (await exec(
          `WITH dropped AS (
             DELETE FROM ezlogs_audit_log
              WHERE id IN (SELECT id FROM ezlogs_audit_log WHERE id <= $1 ORDER BY id LIMIT ${CAP_BATCH})
             RETURNING 1)
           SELECT count(*)::int AS n FROM dropped`,
          [String(floor)],
        )) as ExecResult,
      );
      const n = Number((rows[0] as { n?: unknown } | undefined)?.n ?? 0);
      dropped += n;
      if (n < CAP_BATCH) break;
    }
    if (dropped > 0 && Date.now() - lastCapWarnAt >= CAP_WARN_INTERVAL_MS) {
      lastCapWarnAt = Date.now();
      logger.warn(
        `ezlogs_audit_log held more unsent rows than it may keep (${MAX_WAITING_ROWS} rows or ${Math.round(cap / 1048576) || 50} MB): ` +
          `dropped the ${dropped} oldest. EZLogs could not keep up with this app's writes, or they were made while no request ran.`,
      );
    }
    return dropped;
  } catch (err) {
    logger.debug(`enforceRowCap failed: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}

async function checkUntaggedWrites(
  exec: SqlExecutor,
  correlationId: string,
  since: Date | null,
): Promise<void> {
  if (taggedRowSeen || untaggedWarned || untaggedChecks >= UNTAGGED_CHECK_BUDGET) return;
  const now = Date.now();
  if (now - lastUntaggedCheckAt < untaggedCheckIntervalMs) return;
  const idMs = Number(/^ezl_(\d{13})_/.exec(correlationId)?.[1] ?? NaN);
  const startMs = Math.max((since?.getTime() ?? idMs) - UNTAGGED_CLOCK_SKEW_MS, now - UNTAGGED_WINDOW_MAX_MS);
  if (!Number.isFinite(startMs)) return;
  lastUntaggedCheckAt = now;
  untaggedChecks++;
  try {
    const rows = extractRows(
      (await exec(
        `SELECT 1 FROM ezlogs_audit_log WHERE correlation_id IS NULL AND captured_at >= $1 LIMIT 1`,
        [new Date(startMs).toISOString()],
      )) as ExecResult,
    );
    if (rows.length === 0) return;
  } catch {
    return;
  }
  if (untaggedStrikes++ === 0) firstUntaggedStrikeAt = now;
  if (untaggedStrikes < UNTAGGED_STRIKES || now - firstUntaggedStrikeAt < untaggedMinSpanMs) return;
  // Concurrent flushes can pass the gate together: exactly one warns.
  if (untaggedWarned) return;
  untaggedWarned = true;
  const where = since ? "background jobs" : "requests";
  logger.warn(
    `database writes made while ${where} ran in this process reached ezlogs_audit_log ` +
      "with no request tag, and this process has never sent a tagged row. They show up " +
      "as separate actions with no actor (they are never guessed onto a request). Most " +
      "likely the database client this app writes with is not tagged (or another process " +
      "wrote them during these windows). Prisma: `new PrismaClient().$extends(ezlogsPrisma())` (from " +
      '"ezlogs-nextjs/prisma"). Drizzle / node-postgres: let the agent patch `pg` (set ' +
      "DATABASE_URL, or `ezlogs.init({ patchDatabaseClient: pg })` with your app's `pg`). " +
      "postgres.js / Drizzle postgres-js: `wrapPostgresJs(postgres(url))` (from " +
      '"ezlogs-nextjs/postgres"). ' +
      "In a worker process (BullMQ, …), call `ezlogs.init` there too and build the client " +
      "the same way. Writes inside your own `prisma.$transaction(...)` stay untagged " +
      'either way. See README, "Database changes".',
  );
}

/** Test-only: shrink the self-check's throttle and span. */
export function _setUntaggedCheckTimingForTests(intervalMs: number, minSpanMs: number): void {
  untaggedCheckIntervalMs = intervalMs;
  untaggedMinSpanMs = minSpanMs;
}

/** Test-only: pretend this process's last request flush happened at `at`. */
export function _setLastRequestFlushForTests(at: number): void {
  lastRequestFlushAt = at;
}

/** Test-only. */
export function _resetAuditReaderForTests(): void {
  taggedRowSeen = false;
  untaggedStrikes = 0;
  untaggedChecks = 0;
  lastUntaggedCheckAt = 0;
  firstUntaggedStrikeAt = 0;
  untaggedWarned = false;
  untaggedCheckIntervalMs = 10_000;
  untaggedMinSpanMs = 2 * 60_000;
  lastSweepAt = 0;
  lastPruneAt = 0;
  pruneBacklogWarned = false;
  lastCapWarnAt = 0;
  sizeCap = 0;
  sizeCapAt = 0;
  lastSweepFull = false;
  lastCapCheckAt = 0;
  lastRequestFlushAt = 0;
  deleteDenied = false;
  txCorrelation.clear();
  pendingClaims.clear();
  claimWaiters.clear();
  claimRun = null;
  maintenanceRun = null;
  untaggedCandidate = null;
  emittedRowIds.clear();
  tableMeta.clear();
  metaRetryAt = 0;
}

// Per-table column facts, read once per table from the catalog:
//   - single-column foreign keys, so rows of tables without a primary
//     key value (join tables) still name the records they link;
//   - `timestamp without time zone` columns, whose values get `Z`.
interface TableMeta {
  fks: ReadonlyArray<{ column: string; refTable: string }>;
  naiveTimestamps: ReadonlySet<string>;
}
const tableMeta = new Map<string, TableMeta>();
// After a failed lookup, wait before asking the catalog again.
const META_RETRY_MS = 60_000;
let metaRetryAt = 0;

async function loadTableMeta(exec: SqlExecutor, rows: ReadonlyArray<AuditRow>): Promise<void> {
  if (Date.now() < metaRetryAt) return;
  const tables = [
    ...new Set(rows.map((r) => r.table_name).filter((t) => t !== "" && !t.includes(",") && !tableMeta.has(t))),
  ];
  if (tables.length === 0) return;
  // Table names travel as one comma-joined text param (no array
  // parameter: not every driver serializes JS arrays).
  const list = tables.join(",");
  try {
    const fkRows = extractRows(
      (await exec(
        `SELECT cl.relname AS table_name, a.attname AS column_name, rf.relname AS ref_table
           FROM pg_constraint c
           JOIN pg_class cl ON cl.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = cl.relnamespace
           JOIN pg_class rf ON rf.oid = c.confrelid
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
          WHERE c.contype = 'f'
            AND n.nspname = 'public'
            AND array_length(c.conkey, 1) = 1
            AND cl.relname = ANY(string_to_array($1, ','))
          ORDER BY cl.relname, a.attnum`,
        [list],
      )) as ExecResult,
    );
    const tsRows = extractRows(
      (await exec(
        `SELECT cl.relname AS table_name, a.attname AS column_name
           FROM pg_attribute a
           JOIN pg_class cl ON cl.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = cl.relnamespace
          WHERE n.nspname = 'public'
            AND cl.relname = ANY(string_to_array($1, ','))
            AND a.attnum > 0
            AND NOT a.attisdropped
            AND a.atttypid = 'timestamp'::regtype`,
        [list],
      )) as ExecResult,
    );
    const fks = new Map<string, Array<{ column: string; refTable: string }>>();
    for (const raw of fkRows) {
      const r = (raw ?? {}) as { table_name?: unknown; column_name?: unknown; ref_table?: unknown };
      if (typeof r.table_name !== "string" || typeof r.column_name !== "string" || typeof r.ref_table !== "string") {
        continue;
      }
      fks.set(r.table_name, [...(fks.get(r.table_name) ?? []), { column: r.column_name, refTable: r.ref_table }]);
    }
    const timestamps = new Map<string, Set<string>>();
    for (const raw of tsRows) {
      const r = (raw ?? {}) as { table_name?: unknown; column_name?: unknown };
      if (typeof r.table_name !== "string" || typeof r.column_name !== "string") continue;
      timestamps.set(r.table_name, (timestamps.get(r.table_name) ?? new Set()).add(r.column_name));
    }
    for (const table of tables) {
      tableMeta.set(table, { fks: fks.get(table) ?? [], naiveTimestamps: timestamps.get(table) ?? new Set() });
    }
  } catch (err) {
    metaRetryAt = Date.now() + META_RETRY_MS;
    logger.debug(`table metadata lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function relatedResourceIds(
  table: string,
  row: Record<string, unknown>,
): Array<{ resource_type: string; resource_id: string }> {
  const out: Array<{ resource_type: string; resource_id: string }> = [];
  for (const fk of tableMeta.get(table)?.fks ?? []) {
    const value = row[fk.column];
    if (typeof value === "string" || typeof value === "number") {
      out.push({ resource_type: fk.refTable, resource_id: String(value) });
    }
  }
  return out;
}

function emitFresh(rows: AuditRow[]): void {
  if (rows.length === 0) return;
  // Within-request dedup. Claims are DELETEs so a row normally comes
  // back once, but the SELECT fallback (no DELETE privilege) re-reads
  // the same rows on every flush of the request. Null = no scope open
  // = adapter call path; emit unconditionally.
  const emitted = currentEmittedAuditIds();
  if (emitted === null) {
    emitAuditRows(rows);
    return;
  }
  const fresh: AuditRow[] = [];
  for (const row of rows) {
    if (row.id === "" || emitted.has(row.id)) continue;
    emitted.add(row.id);
    fresh.push(row);
  }
  emitAuditRows(fresh);
}

function correlationForTx(txid: string | null | undefined): string {
  if (!txid) return generateCorrelation();
  let id = txCorrelation.get(txid);
  if (!id) {
    if (txCorrelation.size >= 1000) txCorrelation.clear();
    id = generateCorrelation();
    txCorrelation.set(txid, id);
  }
  return id;
}

function isPermissionDenied(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "42501";
}

function sortById(rows: AuditRow[]): AuditRow[] {
  // RETURNING order is unspecified; emit in capture order.
  return rows.sort((a, b) =>
    a.id.length !== b.id.length ? a.id.length - b.id.length : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}

// ---------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------

function emitOne(row: AuditRow): void {
  const op = mapOp(row.op);
  if (!op) return;

  // Rows past a transaction's budget, recorded by the statement trigger as one
  // change with their count (ezlogs_audit_overflow): a bulk step, the shape a
  // Prisma updateMany already sends.
  const bulk = (coerceJsonb(row.new_row) as { ezlogs_bulk?: { row_count?: unknown } } | null)?.ezlogs_bulk;
  if (bulk && typeof bulk === "object") {
    const count = Number(bulk.row_count);
    if (Number.isFinite(count) && count > 0) {
      emitDbEvent({
        modelClass: row.table_name,
        operation: op,
        resourceId: null,
        rowCount: count,
        timestamp: row.captured_at ?? null,
        _fromTrigger: true,
      });
    }
    return;
  }

  const naive = tableMeta.get(row.table_name)?.naiveTimestamps ?? null;
  const oldRow = withUtcTimestamps(coerceJsonb(row.old_row), naive);
  const newRow = withUtcTimestamps(coerceJsonb(row.new_row), naive);
  const related =
    row.resource_id === null ? relatedResourceIds(row.table_name, newRow ?? oldRow ?? {}) : null;

  // For creates we ship the full new row as initial_attributes;
  // shared.ts strips ignored fields + sensitive keys. For updates
  // we compute changed-only diffs from old/new. For deletes we have
  // no business-meaningful payload — emit the bare event so the
  // dashboard at least surfaces the deletion.
  if (op === "create" && newRow) {
    emitDbEvent({
      modelClass: row.table_name,
      operation: "create",
      resourceId: row.resource_id,
      initialAttributes: newRow,
      modelInstance: newRow,
      displayName: null,
      timestamp: row.captured_at ?? null,
      relatedResourceIds: related,
      _fromTrigger: true,
    });
    return;
  }

  if (op === "update" && oldRow && newRow) {
    const changes = computeChanges(oldRow, newRow);
    if (changes.length === 0) {
      // Trigger fired but no business attributes changed (e.g. a
      // touch-only update of `updated_at`). Skip — users don't want
      // empty cards.
      return;
    }
    emitDbEvent({
      modelClass: row.table_name,
      operation: "update",
      resourceId: row.resource_id,
      changes,
      // Prefer the post-state for the display name — that's what the
      // user just told the system to call this row.
      modelInstance: newRow,
      displayName: null,
      timestamp: row.captured_at ?? null,
      relatedResourceIds: related,
      _fromTrigger: true,
    });
    return;
  }

  if (op === "destroy" && oldRow) {
    // Delete: keep the pre-state visible so the card has something
    // to render ("Razvan deleted invite alice@…"). filterMeaningful…
    // strips ignored + sensitive fields.
    // filterMeaningfulAttributes returns null when nothing survives —
    // emitDbEvent itself will run the same filter again, so we just
    // pass the raw oldRow through and let the canonical pipe handle
    // the empty case.
    emitDbEvent({
      modelClass: row.table_name,
      operation: "destroy",
      resourceId: row.resource_id,
      initialAttributes: oldRow,
      modelInstance: oldRow,
      displayName: null,
      timestamp: row.captured_at ?? null,
      relatedResourceIds: related,
      _fromTrigger: true,
    });
    return;
  }
}

// `to_jsonb` renders `timestamp without time zone` with no zone
// ("2026-11-16T10:12:34.921"). Prisma and Drizzle write those columns
// in UTC, so they are marked UTC. Assumption: values written by the
// database itself (`DEFAULT now()`) are in the session time zone, which
// is UTC on hosted Postgres (Supabase, Neon, RDS defaults); a non-UTC
// server time zone shifts those. Only columns the catalog reports as
// `timestamp` are touched; without catalog info, only `*_at` / `*At`
// columns. timestamptz values, dates and text pass through.
const NAIVE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

function withUtcTimestamps(
  row: Record<string, unknown> | null,
  naiveColumns: ReadonlySet<string> | null,
): Record<string, unknown> | null {
  if (!row) return row;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const isNaiveColumn = naiveColumns ? naiveColumns.has(key) : /(_at|At)$/.test(key);
    out[key] = isNaiveColumn && typeof value === "string" && NAIVE_TIMESTAMP.test(value) ? `${value}Z` : value;
  }
  return out;
}

function mapOp(op: AuditRow["op"]): DbOperation | null {
  if (op === "INSERT") return "create";
  if (op === "UPDATE") return "update";
  if (op === "DELETE") return "destroy";
  return null;
}

function computeChanges(
  oldRow: Record<string, unknown>,
  newRow: Record<string, unknown>,
): DbAttributeChange[] {
  const out: DbAttributeChange[] = [];
  // Iterate the new row's keys (a delete-only column wouldn't appear
  // in newRow on an UPDATE — Postgres triggers fire AFTER UPDATE so
  // the schema is the same on both sides).
  for (const key of Object.keys(newRow)) {
    const before = oldRow[key];
    const after = newRow[key];
    if (deepEqual(before, after)) continue;
    out.push({ attribute: key, from: before, to: after });
  }
  return out;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  // jsonb columns can hold nested objects/arrays. Cheap deep equal:
  // JSON.stringify is fine for the sizes we see (< 1 KB rows in the
  // 99% case). Keys are not guaranteed stable order across Postgres
  // versions, so we sort.
  try {
    return stableStringify(a) === stableStringify(b);
  } catch {
    return false;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((v) => stableStringify(v)).join(",") + "]";
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => JSON.stringify(k) + ":" + stableStringify((value as Record<string, unknown>)[k]));
  return "{" + entries.join(",") + "}";
}

function extractRows(result: ExecResult): ReadonlyArray<unknown> {
  if (!result) return [];
  if (Array.isArray(result)) return result;
  if (typeof result === "object" && Array.isArray((result as { rows?: unknown[] }).rows)) {
    return (result as { rows: unknown[] }).rows;
  }
  return [];
}

function toDate(value: unknown): Date | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

function normalizeAuditRow(raw: unknown): AuditRow {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    id: r.id == null ? "" : String(r.id),
    table_name: String(r.table_name ?? ""),
    op: r.op as AuditRow["op"],
    old_row: (r.old_row ?? null) as AuditRow["old_row"],
    new_row: (r.new_row ?? null) as AuditRow["new_row"],
    resource_id: r.resource_id == null ? null : String(r.resource_id),
    correlation_id: r.correlation_id == null ? null : String(r.correlation_id),
    txid: r.txid == null ? null : String(r.txid),
    captured_at: toDate(r.captured_at),
    actor_id: r.actor_id == null ? null : String(r.actor_id),
  };
}

/**
 * Postgres jsonb usually round-trips as a parsed object via `pg`,
 * but some drivers (older postgres.js, Neon serverless HTTP) return
 * a JSON string. Coerce both shapes to a plain object.
 */
function coerceJsonb(
  value: Record<string, unknown> | string | null,
): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof value === "object" && !Array.isArray(value)) return value;
  return null;
}
