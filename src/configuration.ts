/**
 * Configuration mirrors EzLogsAgent::Configuration.
 *
 * Defaults match Ruby exactly. User-supplied excluded* arrays are MERGED with
 * the DEFAULT_* constants via the `all*` getters — same semantics as
 * Ruby's `all_excluded_paths`, `all_excluded_tables`, etc.
 *
 * Public surface is intentionally narrow. Anything not in InitOptions is
 * not configurable.
 */

import { detectAppVersion } from "./pipeline/app-version.js";
import type { LogLevel } from "./logger.js";

/** Categories of who/what performed an action. Mirrors the Ruby
 *  `Event#actor_kind` enum. Defaults to "human" on the server when
 *  absent. */
export type ActorKind = "human" | "agent" | "system" | "hybrid";

export interface ActorContext {
  /** Stable identifier for the user (e.g. `user.id`). REQUIRED. */
  id: string;
  /** Human-readable label (e.g. `user.email`). Optional. */
  label?: string | undefined;
  /** Category of actor. Optional — the server stamps `human` when
   *  absent. Auto-detection from the User-Agent fills this when the
   *  request looks like it came from an LLM client. */
  kind?: ActorKind;
  /** The human principal who authorized this agent / hybrid action.
   *  Optional — only meaningful when `kind` is `"hybrid"` (or sometimes
   *  `"agent"` if the customer wants to surface the human owner of
   *  the running agent). Drives the "Claude updated employee, on
   *  behalf of Razvan" framing on the server's AiExplainer. */
  principal?: ActorPrincipal;
}

/**
 * Sub-actor representing the human principal who authorized an agent
 * action. Always human; mirrors the shape of `ActorContext` minus the
 * `kind` field (principals don't nest indefinitely).
 */
export interface ActorPrincipal {
  /** Stable identifier (e.g. `user.id`). REQUIRED. */
  id: string;
  /** Human-readable label. Optional. */
  label?: string;
}

/**
 * What `actorFromRequest` receives: the route's `Request` (App Router),
 * or a request-like object whose `headers` is a Web `Headers` (Server
 * Actions, Pages Router). Read headers only. `Request` and
 * `NextRequest` both satisfy it.
 */
export interface ActorRequest {
  readonly headers: Headers;
}

/**
 * The hook may return a value or a Promise — Phase 4 actor extractors
 * (Clerk, NextAuth, Auth.js) are async because they call into the
 * framework's auth helpers, which lazy-import the SDK.
 */
export type ActorFromRequest = (
  request: ActorRequest,
) =>
  | ActorContext
  | null
  | undefined
  | Promise<ActorContext | null | undefined>;

/**
 * Resolver for a display name. Either:
 *   - a column name on the row (e.g. "name"), or
 *   - a function that returns a string from the row (e.g.
 *     `(row) => \`${row.first_name} ${row.last_name}\``).
 *
 * Functions let users compose names from multiple columns when no
 * single field is sufficient. Resolver functions are invoked inside a
 * try/catch — a thrown resolver collapses to "no display name" so a
 * buggy resolver can never crash the host application.
 */
export type DisplayNameResolver =
  | string
  // `unknown`: a non-string result is stringified, null / undefined / "" falls through.
  | ((row: Record<string, unknown>) => unknown);

/**
 * Maps a model class name → resolver used to derive the human-readable
 * display value, mirroring Ruby's `display_name_for`.
 */
export type DisplayNameMap = Record<string, DisplayNameResolver>;

/**
 * Classifier for Server Action failure return values.
 *
 * Many Next.js codebases (in-house action wrappers, next-safe-action templates, the
 * Vercel App Router examples, tRPC) catch errors inside the action and
 * return `{ success: false, error: "..." }` instead of throwing. The
 * HTTP response is 200, so the agent can't tell the action failed
 * without inspecting the return value.
 *
 * If this classifier returns true the event is recorded as a failure
 * with the supplied `errorMessage`. A thrown classifier or one that
 * returns undefined is treated as "no opinion" — the default heuristic
 * (`{ success: false, error: <truthy string> }`) still applies.
 *
 * @param result the value the Server Action returned
 * @returns true / failure descriptor when the result represents a
 *   failure, false / undefined otherwise
 */
export type ServerActionErrorClassifier = (
  result: unknown,
) => boolean | { errorMessage: string } | null | undefined;

export interface InitOptions {
  /**
   * Capture under `NODE_ENV=test` too (default false; or `EZLOGS_CAPTURE_IN_TEST=1`): a test run's
   * records (fixtures, fake orders) are not the app's activity, so the test environment sends nothing.
   */
  captureInTest?: boolean;
  /** Default: `process.env.EZLOGS_SERVER_URL`, else `"https://app.ezlogs.io"`. Set only if you self-host. */
  serverUrl?: string;
  projectToken: string;
  captureHttp?: boolean;
  captureDb?: boolean;
  captureJobs?: boolean;
  bufferSize?: number;
  /** Send interval in milliseconds. Ruby uses seconds (3); Node uses ms (3000). */
  sendInterval?: number;
  retryAttempts?: number;
  excludedPaths?: string[];
  excludedTables?: string[];
  excludedJobClasses?: string[];
  excludedGraphqlOperations?: string[];
  excludedGraphqlVariableKeys?: string[];
  actorFromRequest?: ActorFromRequest;
  displayNameFor?: DisplayNameMap;
  /**
   * Detect when a Server Action's return value represents a failure.
   * See {@link ServerActionErrorClassifier}. The default heuristic
   * (`{ success: false, error: <string> }`) runs in addition to any
   * classifier you supply.
   */
  isServerActionError?: ServerActionErrorClassifier;
  /**
   * Patch globalThis.fetch to inject X-Correlation-ID on calls to the app's own services (its internal
   * network, the hosts it answers on and their subdomains, `correlationHosts`), never a third party.
   * Default true.
   */
  patchGlobalFetch?: boolean;
  /** The app's own services on other domains that get X-Correlation-ID too ("api.example.com", "*.example.com"). Default []. */
  correlationHosts?: string[];
  /**
   * Record calls to outside services (Stripe, Resend, OpenAI, ...) as steps of the action that
   * made them: host's domain, method, path pattern, status, time. Never a body, query or header.
   * Default true.
   */
  captureOutbound?: boolean;
  /** Hosts never recorded as outside calls, with their subdomains. Default []. */
  excludedHosts?: string[];
  /**
   * Suppress the "serverUrl is not HTTPS" warning when intentionally
   * pointing the agent at a non-HTTPS endpoint (a local relay, a
   * staging proxy on a private network, …). HTTPS is otherwise
   * enforced by warning at init time so a typo in production
   * (`http://app.ezlogs.io`) doesn't silently ship events in
   * cleartext. localhost / 127.0.0.1 / [::1] / *.local are exempt
   * by default — those are dev environments. Default false.
   */
  allowInsecureTransport?: boolean;
  /**
   * When true (default), the HTTP capturer extracts the current actor
   * from the most-recently-constructed Supabase client by calling
   * `.auth.getUser()` once per request. Use the actorFromRequest hook
   * to override or disable. Set to false to skip the extra auth call
   * when you don't use Supabase or want a custom actor source only.
   */
  actorFromSupabase?: boolean;
  /**
   * Trigger-based DB capture path. When set, the HTTP capturers flush
   * `ezlogs_audit_log` rows tagged with the current correlation_id at
   * the end of each request and emit them as `database_callback`
   * events. Run `npx ezlogs-nextjs install-triggers` once per
   * database to set up the audit table + trigger function, then
   * either:
   *   - set this option to a function that runs a single SQL
   *     statement (e.g. `(sql, params) => pg.query(sql, params)`),
   *   - or wrap your mutations in `withDatabaseContext(client, cb)`
   *     so the trigger sees the actor + correlation GUCs.
   *
   * `params` is positional Postgres-style (`$1`, `$2`). The result
   * shape can be `{ rows: [...] }` (pg) or a bare array (drizzle's
   * `db.execute`). The agent never inspects the return value.
   */
  databaseReader?: DatabaseReader;
  /**
   * If supplied, the agent monkey-patches `pgModule.Client.prototype.query`
   * at init so every `client.query(...)` (and therefore `pool.query(...)`,
   * which routes through the same Client method) auto-injects
   * `SET LOCAL ezlogs.actor_id` / `ezlogs.correlation_id` for the
   * current request. Without this you'd have to wrap each customer
   * mutation with `getDatabaseContext()` + manual SET statements.
   *
   * Pass the customer's own `pg` import — NOT the agent's — so the
   * patch lands on the same Client class their app code uses (in a
   * monorepo there can be multiple copies of pg).
   *
   *   import * as pg from "pg";
   *   ezlogs.init({ patchDatabaseClient: pg, databaseReader: ... });
   *
   * Idempotent. The shape is `unknown` so we don't import `pg` types
   * in the configuration module — the actual structural check lives
   * in `patchPgClient`.
   */
  patchDatabaseClient?: unknown;
  /**
   * @deprecated Since 0.2.0 this option is ignored. The old time-window
   * fallback attributed untagged audit rows to whichever request was
   * open, which under concurrency stamped other users' writes with the
   * wrong actor. Untagged rows are now reported as their own actions.
   * supabase-js writes are tagged exactly via the request header (re-run
   * `install-triggers` after upgrading).
   */
  databaseSnapshotMode?: boolean;
  /**
   * One-line install for the trigger-based capture. Pass your Postgres
   * connection string; the agent does the rest:
   *   1. Lazy-imports `pg` and constructs a Pool (4 connections, max).
   *      `pg` must be in your project's dependencies — the agent logs
   *      one warning at startup and skips the trigger path if it's
   *      missing, or if `ezlogs_audit_log` is not installed.
   *   2. Wires that Pool as `databaseReader` for the audit-log drain.
   *   3. Patches `pg.Client.prototype.query` so every customer query
   *      auto-injects SET LOCAL. Drizzle (node-postgres) and Prisma
   *      (`@prisma/adapter-pg`) both run on `pg` and inherit zero-touch
   *      capture without any extra wiring on the customer's side.
   *
   * Customers who want to override individual pieces can still pass
   * `databaseReader` / `patchDatabaseClient` directly; explicit values
   * win over the auto-wired pieces.
   */
  databaseUrl?: string;
  logLevel?: LogLevel;
  /**
   * The running app's version (its deployed commit). Unset: EZLOGS_APP_VERSION, else the commit the host sets
   * (Vercel production, Render, Railway, Heroku, Kamal, Fly, Coolify; not in a preview the host marks). EZLogs sees a deploy when
   * a new one first arrives.
   */
  appVersion?: string;
}

/**
 * SQL executor for the trigger-based capture path. See `databaseReader`
 * on {@link InitOptions}.
 */
export type DatabaseReader = (
  sql: string,
  params: ReadonlyArray<unknown>,
) => Promise<unknown>;

/**
 * Default-excluded path pattern. Either a plain path glob (excludes
 * all methods on that path) or a `{ path, methods }` object that
 * narrows the exclusion to specific HTTP methods. The narrowed shape
 * exists for endpoints whose READ side is high-frequency noise but
 * whose WRITE side represents real business events worth capturing —
 * NextAuth being the canonical case: `GET /api/auth/session` polls
 * every few seconds, but `POST /api/auth/callback/*` is a sign-in
 * or registration event.
 */
export type ExcludedPathPattern =
  | string
  | { readonly path: string; readonly methods: readonly string[]; readonly except?: readonly string[] };

export const DEFAULT_EXCLUDED_PATHS: readonly ExcludedPathPattern[] = Object.freeze([
  // Next.js / Vercel infrastructure noise
  "/_next/*",
  "/_vercel/*",
  // ezlogs-nextjs/page-views: its own route records the page view; the request itself is plumbing.
  "/api/ezlogs/*",
  "/__nextjs_*",
  // NextAuth.js / Auth.js / Better Auth — skip session-refresh polls and
  // CSRF/provider metadata GETs (high-frequency, no business meaning), but
  // CAPTURE POSTs (callbacks, signin, signout, register) and the links
  // that sign someone in when opened: a provider's link back
  // (`GET /api/auth/callback/google`, Better Auth's generic OAuth
  // `/api/auth/oauth2/callback/<id>`) and Better Auth's magic link, as a
  // Rails app's OmniAuth callback is, and Better Auth's email verification
  // link, as a Rails app's Devise confirmation link is. Their `code`,
  // `state` and `token` are filtered like any auth route's.
  Object.freeze({
    path: "/api/auth/*",
    methods: ["GET", "HEAD"],
    except: ["/api/auth/callback/*", "/api/auth/oauth2/callback/*", "/api/auth/magic-link/verify", "/api/auth/verify-email"],
  }),
  // Generic infrastructure
  "/health*",
  "/api/health",
  "/up",
  "/alive",
  "/ready",
  "/metrics",
  "/favicon.ico",
  "/.well-known*",
  "/robots.txt",
  "/sitemap.xml",
  "/*.hot-update.*",
  // Auth.js / NextAuth plumbing that is never a user action, any method:
  // session refresh (`update()` POSTs too), CSRF token, provider list,
  // client log relay.
  "/api/auth/session",
  "/api/auth/csrf",
  "/api/auth/providers",
  "/api/auth/_log",
  // Sign-in routes (common patterns across Clerk, NextAuth, custom auth):
  // the GETs are page loads, probes and OAuth / email-link callbacks;
  // the POSTs are sign-in / sign-up attempts (succeeded or failed) and
  // ARE captured. Sign-out routes are never excluded, whatever the
  // method: a GET /logout link signs out. Passwords and tokens in the
  // body are filtered by the usual param sanitization.
  ...["*/login*", "*/sign-in*", "*/signin*", "/session*"].map(
    (path) => Object.freeze({ path, methods: ["GET", "HEAD"] }),
  ),
]);

export const DEFAULT_EXCLUDED_EXTENSIONS: readonly string[] = Object.freeze([
  ".js",
  ".css",
  ".map",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".ico",
  ".webp",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
]);

export const DEFAULT_EXCLUDED_TABLES: readonly string[] = Object.freeze([
  // Prisma migration ledger
  "_prisma_migrations",
  // Auth.js / NextAuth Prisma adapter — session/verification-token churn
  // is auth machinery, not business activity. Account/User stay captured.
  "Session",
  "VerificationToken",
  // Common cross-stack convention names for the same things
  "sessions",
  "session",
  "verification_tokens",
]);

/**
 * Auth-session / verification-token / session-store table names
 * (Auth.js, Lucia, better-auth, Rails / Laravel / connect-pg-simple
 * session stores). Such a table is treated as auth plumbing when it
 * also has a session-store column (see `isSessionStoreColumn`); the
 * same name also holds business data (Umami's visitor `session`).
 */
export const AUTH_SESSION_TABLE_NAMES =
  /^(sessions?|user_?sessions?|auth_?sessions?|verification_?tokens?|verifications?)$/i;

/** Token / expiry / serialized-session columns: `sessionToken`, `expires_at`, `sess`, `data`, `payload`, `last_activity`. */
export function isSessionStoreColumn(column: string): boolean {
  if (/token|expir/i.test(column)) return true;
  return ["sess", "data", "payload", "lastactivity"].includes(column.toLowerCase().replace(/_/g, ""));
}

// No Next.js infrastructure jobs reliably emit noise across all three
// runners (BullMQ / Inngest / Trigger.dev). Customers add their own
// health-check job classes via excludedJobClasses.
export const DEFAULT_EXCLUDED_JOB_CLASSES: readonly string[] = Object.freeze([]);

export const DEFAULT_EXCLUDED_GRAPHQL_OPERATIONS: readonly string[] =
  Object.freeze(["IntrospectionQuery", "__*"]);

// SaaS endpoint, the same for every customer (tenants are told apart by projectToken).
export const DEFAULT_SERVER_URL = "https://app.ezlogs.io";

export class Configuration {
  serverUrl: string | null = null;
  projectToken: string | null = null;
  captureHttp = true;
  captureDb = true;
  captureJobs = true;
  bufferSize = 10_000;
  /** Default 3000 ms — equivalent to Ruby's 3 seconds. */
  sendInterval = 3_000;
  retryAttempts = 3;
  logLevel: LogLevel = "warn";
  /** The running app's version, sent with every batch (detectAppVersion). */
  appVersion: string | null = null;
  patchGlobalFetch = true;
  correlationHosts: string[] = [];
  captureOutbound = true;
  excludedHosts: string[] = [];
  actorFromSupabase = true;
  allowInsecureTransport = false;

  excludedPaths: string[] = [];
  excludedTables: string[] = [];
  excludedJobClasses: string[] = [];
  excludedGraphqlOperations: string[] = [];
  excludedGraphqlVariableKeys: string[] = [];

  actorFromRequest: ActorFromRequest | null = null;
  displayNameFor: DisplayNameMap = {};
  isServerActionError: ServerActionErrorClassifier | null = null;
  databaseReader: DatabaseReader | null = null;
  databaseUrl: string | null = null;

  /**
   * Tables that have the `ezlogs_audit` trigger attached. Detected once
   * at agent startup by reading `information_schema.triggers`. The
   * supabase / drizzle / prisma adapters use this to decide whether
   * their per-mutation emit is redundant: if the table is trigger-
   * tracked the audit-log reader will surface the same write with full
   * old/new state, so the adapter's emit is suppressed. Tables NOT in
   * this set fall through to the adapter so they're still captured.
   *
   * `null` means "detection hasn't run yet or failed" — in that state
   * `databaseReader`-wired apps suppress every adapter emit (the
   * original Phase 5 behavior). After detection completes the agent
   * gives the more accurate per-table answer.
   */
  triggerTrackedTables: Set<string> | null = null;

  apply(options: InitOptions): void {
    this.serverUrl =
      options.serverUrl ||
      (typeof process !== "undefined" ? process.env?.EZLOGS_SERVER_URL : undefined) ||
      DEFAULT_SERVER_URL;
    this.projectToken = options.projectToken;
    this.appVersion = detectAppVersion(options.appVersion);
    if (options.captureHttp !== undefined) this.captureHttp = options.captureHttp;
    if (options.captureDb !== undefined) this.captureDb = options.captureDb;
    if (options.captureJobs !== undefined) this.captureJobs = options.captureJobs;
    if (options.bufferSize !== undefined) this.bufferSize = options.bufferSize;
    if (options.sendInterval !== undefined) this.sendInterval = options.sendInterval;
    if (options.retryAttempts !== undefined) this.retryAttempts = options.retryAttempts;
    if (options.excludedPaths) this.excludedPaths = [...options.excludedPaths];
    if (options.excludedTables) this.excludedTables = [...options.excludedTables];
    if (options.excludedJobClasses) {
      this.excludedJobClasses = [...options.excludedJobClasses];
    }
    if (options.excludedGraphqlOperations) {
      this.excludedGraphqlOperations = [...options.excludedGraphqlOperations];
    }
    if (options.excludedGraphqlVariableKeys) {
      this.excludedGraphqlVariableKeys = [...options.excludedGraphqlVariableKeys];
    }
    if (options.actorFromRequest) this.actorFromRequest = options.actorFromRequest;
    if (options.displayNameFor) this.displayNameFor = { ...options.displayNameFor };
    if (options.isServerActionError) this.isServerActionError = options.isServerActionError;
    if (options.patchGlobalFetch !== undefined) {
      this.patchGlobalFetch = options.patchGlobalFetch;
    }
    if (options.captureOutbound !== undefined) this.captureOutbound = options.captureOutbound;
    if (options.excludedHosts) this.excludedHosts = [...options.excludedHosts];
    if (options.correlationHosts) this.correlationHosts = [...options.correlationHosts];
    if (options.allowInsecureTransport !== undefined) {
      this.allowInsecureTransport = options.allowInsecureTransport;
    }
    if (options.actorFromSupabase !== undefined) {
      this.actorFromSupabase = options.actorFromSupabase;
    }
    if (options.databaseReader !== undefined) {
      this.databaseReader = options.databaseReader;
    }
    if (options.databaseUrl !== undefined) {
      this.databaseUrl = options.databaseUrl;
    }
    if (options.logLevel) this.logLevel = options.logLevel;
  }

  /**
   * init() ran here without a key: EZLogs was turned off for this process. Not the same as
   * `!capturing()`, which is also true in an isolate where init never runs (Edge middleware),
   * where the middleware still passes its correlation id to the app's Node entry points.
   */
  startedWithoutKey = false;

  /**
   * True once init() has given a server and a key. Without a key the agent
   * captures nothing: no events are buffered, no audit rows are claimed and
   * no database work is added to the app's queries.
   */
  capturing(): boolean {
    return Boolean(this.serverUrl && this.projectToken);
  }

  /** HTTP capture is on: a key, and captureHttp not turned off. */
  capturesHttp(): boolean {
    return this.captureHttp && this.capturing();
  }

  allExcludedPaths(): ExcludedPathPattern[] {
    return [...DEFAULT_EXCLUDED_PATHS, ...this.excludedPaths];
  }

  allExcludedTables(): string[] {
    return [...DEFAULT_EXCLUDED_TABLES, ...this.excludedTables];
  }

  allExcludedJobClasses(): string[] {
    return [...DEFAULT_EXCLUDED_JOB_CLASSES, ...this.excludedJobClasses];
  }

  allExcludedGraphqlOperations(): string[] {
    return [...DEFAULT_EXCLUDED_GRAPHQL_OPERATIONS, ...this.excludedGraphqlOperations];
  }
}

// Pinned to globalThis to survive module-graph duplication across
// Next.js / Webpack / Turbopack chunk boundaries. Without this, each
// extracted copy of this module would have its own `instance`,
// `init()` would mutate one of them, and the wrapped routes (running
// in a different chunk) would read from a fresh, never-configured
// copy and bail with "serverUrl not configured".
//
// The Symbol is unique to the package so we don't collide with any
// host code that uses globalThis.
const GLOBAL_CONFIG_KEY = Symbol.for("ezlogs-nextjs:configuration");

interface GlobalWithConfig {
  [GLOBAL_CONFIG_KEY]?: Configuration;
}

export function configuration(): Configuration {
  const g = globalThis as unknown as GlobalWithConfig;
  if (!g[GLOBAL_CONFIG_KEY]) {
    g[GLOBAL_CONFIG_KEY] = new Configuration();
  }
  return g[GLOBAL_CONFIG_KEY]!;
}

/** Test-only reset. Not exported from the package entry. */
export function resetConfigurationForTests(): void {
  const g = globalThis as unknown as GlobalWithConfig;
  g[GLOBAL_CONFIG_KEY] = new Configuration();
}
