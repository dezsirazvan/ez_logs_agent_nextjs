// Calls the app makes to outside services (Stripe, Resend, OpenAI, ...), recorded as
// `outbound_call` steps of the current action (docs/plans/outbound_calls_design.md on the
// server). This side only measures; the server decides what a call means.
//
// Never slow, never block, never change the app's call:
//   - Node: Node's own diagnostics channels (undici for fetch, http.client for http/https, which
//     stripe-node and axios use; Node 20 has no http.client error channel, so there an http/https
//     call that got no answer is not recorded). A subscriber runs synchronously beside the call and only reads:
//     the clock, the method, origin and path, the status. Nothing is awaited, nothing is wrapped.
//   - Edge (no channels): the fetch wrapper in outgoing-fetch.ts calls recordFetch* around the
//     promise it already returns.
//   - The event is built later, when the buffer drains (PendingCall.toEvent): the path pattern,
//     the domain and the per-action cap never run in the call's path.
//
// Never recorded: calls outside an action, to the EZLogs server, the agent's own calls (its
// Supabase actor lookup and pre-reads run inside runInternal), the app's own data stores reached
// over HTTP (its Supabase project, its Upstash Redis), and excludedHosts.

import { current as currentCorrelation, currentJobRun, currentScope, excludedCorrelation } from "../correlation.js";
import { configuration } from "../configuration.js";
import { createScopedStorage } from "../edge-fallback.js";
import { build, type Event } from "../event-builder.js";
import { logger } from "../logger.js";
import { loadNodeBuiltin } from "../node-builtin.js";
import { pushEvent } from "../pipeline/buffer.js";

const MAX_PER_ACTION = 50;
const MAX_SEGMENTS = 8;
// The first word after the version is kept only when it is one of these common API collections
// ("/v1/charges" → "Created a charge"). Any other word becomes :id, even one that looks plural:
// "charles" or "james" could be a person. Identical to the server's and ez_logs_agent's lists.
const COLLECTIONS = new Set([
  "accounts", "activities", "addresses", "agents", "alerts", "apps", "assets", "assistants",
  "attachments", "audiences", "balances", "batches", "bookings", "calendars", "calls",
  "campaigns", "cards", "carts", "categories", "channels", "charges", "chats", "checkouts",
  "comments", "companies", "completions", "contacts", "conversations", "coupons", "credits",
  "customers", "deals", "deployments", "devices", "discounts", "disputes", "documents", "domains",
  "emails", "embeddings", "events", "files", "forms", "groups", "images", "invoices", "issues",
  "items", "jobs", "leads", "links", "lists", "locations", "logs", "meetings", "members",
  "messages", "metrics", "models", "notes", "notifications", "orders", "organizations", "pages",
  "payment_intents", "payment_methods", "payments", "payouts", "people", "plans", "posts", "prices", "products", "profiles", "projects",
  "prompts", "queries", "records", "refunds", "reports", "requests", "responses", "reviews",
  "rooms", "runs", "sessions", "shipments", "sites", "sources", "spaces", "subscribers",
  "subscriptions", "tasks", "teams", "templates", "threads", "tickets", "tokens", "transactions",
  "transcriptions", "transfers", "translations", "uploads", "users", "videos", "webhooks",
  "workspaces",
]);
// An API prefix: "api" or a version ("v1", "v2"), kept wherever it sits ("/api/v2/models"):
// never a name. A date version ("2010-04-01") stays an id.
const API_PREFIX = /^(?:api|v\d{1,2})$/;
const SECOND_LEVEL = new Set(["co", "com", "net", "org", "gov", "ac", "edu", "ne", "or"]);
const PRIVATE_SUFFIXES = new Set(["local", "internal", "localhost", "lan", "home", "intranet", "corp", "test", "example", "invalid"]);
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const READS = new Set(["GET", "HEAD"]);

/** One measured call waiting in the buffer; becomes its event when the buffer drains. */
export class PendingCall {
  readonly source_type = "outbound_call";
  constructor(
    readonly correlation_id: string,
    readonly at: Date,
    readonly durationMs: number,
    readonly url: string,
    readonly method: string,
    readonly status: number,
    readonly errorName: string | null,
    /** The job run the call was made in (read when it started), else null. */
    readonly runId: string | null = null,
  ) {}

  toEvent(): Event | null {
    return buildCallEvent(this);
  }
}

const internal = createScopedStorage<boolean>(Symbol.for("ezlogs-nextjs:internal-calls"));

/** Runs the agent's own calls (Supabase actor lookup, pre-reads): never recorded. */
export function runInternal<R>(callback: () => R): R {
  return internal.run(true, callback);
}

/** The current action's id when a call to `origin` should be recorded, else null. */
export function correlationForCall(origin: string): string | null {
  try {
    const config = configuration();
    if (config.captureOutbound === false) return null;
    if (internal.read()) return null;
    const id = currentCorrelation();
    // An excluded job's call: never recorded (decided at the call's start, in the caller's context).
    if (!id || id === excludedCorrelation()) return null;
    if (isOwnOrExcluded(origin)) return null;
    return id;
  } catch {
    return null;
  }
}

// Supabase Auth's sign-out (`POST /auth/v1/logout`, what supabase.auth.signOut() sends), answered
// 2xx inside a request: the person signed out there, whatever the route's name or method. Sent as
// the request's `signed_out`, the evidence field the Ruby agent sends from Warden. Read on every
// call, its host included (the Supabase host is never an outbound step).
const SIGN_OUT_PATH = /^\/auth\/v1\/logout(?:[?#]|$)/;

export function signOutWatch(method: string, url: string): ((status: number) => void) | null {
  try {
    if (method.toUpperCase() !== "POST") return null;
    const parsed = new URL(url, "http://local");
    if (!SIGN_OUT_PATH.test(parsed.pathname)) return null;
    // scope=others ends the person's other sessions and keeps this one: not a sign-out here.
    if (parsed.searchParams.get("scope") === "others") return null;
    const scope = currentScope();
    if (!scope || !currentCorrelation()) return null;
    return (status) => {
      if (status >= 200 && status < 300) scope.signedOut = true;
    };
  } catch {
    return null;
  }
}

export function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

// Counted when the call is recorded, so one busy action can't push other actions' events out of
// the buffer. Bounded: past 2000 action ids the counts start over.
const perAction = new Map<string, number>();

// The app's own telemetry is not its work: an OpenTelemetry exporter (OTLP/HTTP posts to
// `…/v1/traces`, `/v1/metrics`, `/v1/logs`; @vercel/otel, Sentry and Datadog's OTel setups use it),
// Sentry's envelopes (`/api/<project>/envelope/`) and Datadog's trace agent (`/v0.4/traces`). Their
// batch timers fire inside whatever request was running, so they would read as steps of it, and as
// its failure when no collector answers (a laptop with no local collector). By protocol path,
// any host, sent only (each of these protocols posts or puts; a GET of a vendor's `/v1/logs` stays a
// step): never recorded (identical to ez_logs_agent's telemetry_export?).
const TELEMETRY_EXPORT_PATH = /(?:^|\/)v1\/(?:traces|metrics|logs)\/?$|^\/api\/\d+\/(?:envelope|store)\/?$|^\/v0\.\d+\/traces\/?$/;

export function isTelemetryExport(method: string, url: string): boolean {
  if (!["POST", "PUT"].includes(method.toUpperCase())) return false;
  const parsed = parse(url);
  return parsed !== null && TELEMETRY_EXPORT_PATH.test(parsed.pathname);
}

export function recordCall(correlationId: string, startedAt: number, url: string, method: string, status: number, errorName: string | null, runId: string | null = null): void {
  try {
    if (isTelemetryExport(method, url)) return;
    if (perAction.size > 2000) perAction.clear();
    const n = (perAction.get(correlationId) ?? 0) + 1;
    perAction.set(correlationId, n);
    if (n > MAX_PER_ACTION) return;
    pushEvent(new PendingCall(correlationId, new Date(), Math.max(0, Math.round(now() - startedAt)), url, method.toUpperCase(), status, errorName, runId) as unknown as Event);
  } catch {
    // never disturb the app's call
  }
}

// ---------------------------------------------------------------- channels (Node)

interface CallState { id: string; run: string | null; started: number; url: string; method: string; done: boolean }
const undiciCalls = new WeakMap<object, CallState>();
const httpCalls = new WeakMap<object, CallState>();
const signOuts = new WeakMap<object, (status: number) => void>();
// On globalThis like the buffer: a bundler that duplicates this module must not subscribe twice
// (every call recorded twice) or let the fetch wrapper measure beside live channels.
const STATE_KEY = Symbol.for("ezlogs-nextjs:outbound-channels");
const state = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= { installed: false, active: false }) as { installed: boolean; active: boolean };

interface Channels {
  subscribe(name: string, onMessage: (message: unknown) => void): void;
  unsubscribe(name: string, onMessage: (message: unknown) => void): boolean;
}

/** True once Node's channels record calls (the fetch wrapper then only stamps the header). */
export function channelsRecordCalls(): boolean {
  return state.active;
}

export function installOutboundCapture(): void {
  if (state.installed) return;
  state.installed = true;
  const channels = loadNodeBuiltin<Channels>(["diagnostics", "channel"].join("_"));
  if (!channels || typeof channels.subscribe !== "function") return;
  try {
    for (const [name, handler] of SUBSCRIPTIONS) channels.subscribe(name, handler);
    state.active = true;
  } catch (error) {
    // All or nothing: the fetch wrapper measures instead, never both.
    for (const [name, handler] of SUBSCRIPTIONS) {
      try { channels.unsubscribe(name, handler); } catch { /* not subscribed */ }
    }
    logger.debug(`outbound capture channels unavailable: ${String(error)}`);
  }
}

export function uninstallOutboundCapture(): void {
  if (!state.installed) return;
  state.installed = false;
  const channels = loadNodeBuiltin<Channels>(["diagnostics", "channel"].join("_"));
  if (channels && state.active) for (const [name, handler] of SUBSCRIPTIONS) channels.unsubscribe(name, handler);
  state.active = false;
}

type UndiciRequest = { origin?: unknown; path?: unknown; method?: unknown };

function onUndiciCreate(message: unknown): void {
  try {
    const request = (message as { request?: UndiciRequest } | null)?.request;
    if (!request) return;
    const origin = String(request.origin ?? "");
    const signOut = signOutWatch(String(request.method ?? "GET"), String(request.path ?? "/"));
    if (signOut) signOuts.set(request as object, signOut);
    const id = correlationForCall(origin);
    if (!id) return;
    undiciCalls.set(request as object, { id, run: currentJobRun(), started: now(), url: origin + String(request.path ?? "/"), method: String(request.method ?? "GET"), done: false });
  } catch {
    // never disturb the call
  }
}

function onUndiciHeaders(message: unknown): void {
  try {
    const m = message as { request?: object; response?: { statusCode?: number } } | null;
    if (m?.request) signOuts.get(m.request)?.(Number(m.response?.statusCode ?? 0));
    const state = m?.request ? undiciCalls.get(m.request) : undefined;
    if (!state || state.done) return;
    state.done = true;
    recordCall(state.id, state.started, state.url, state.method, Number(m?.response?.statusCode ?? 0), null, state.run);
  } catch {
    // never disturb the call
  }
}

function onUndiciError(message: unknown): void {
  try {
    const m = message as { request?: object; error?: { name?: string } } | null;
    const state = m?.request ? undiciCalls.get(m.request) : undefined;
    if (!state || state.done) return;
    state.done = true;
    recordCall(state.id, state.started, state.url, state.method, 0, m?.error?.name ?? "Error", state.run);
  } catch {
    // never disturb the call
  }
}

type HttpRequest = { method?: unknown; host?: unknown; path?: unknown; protocol?: unknown };

function onHttpStart(message: unknown): void {
  try {
    const request = (message as { request?: HttpRequest } | null)?.request;
    if (!request) return;
    const origin = `${String(request.protocol ?? "https:")}//${String(request.host ?? "")}`;
    const signOut = signOutWatch(String(request.method ?? "GET"), String(request.path ?? "/"));
    if (signOut) signOuts.set(request as object, signOut);
    const id = correlationForCall(origin);
    if (!id) return;
    httpCalls.set(request as object, { id, run: currentJobRun(), started: now(), url: origin + String(request.path ?? "/"), method: String(request.method ?? "GET"), done: false });
  } catch {
    // never disturb the call
  }
}

function onHttpFinish(message: unknown): void {
  try {
    const m = message as { request?: object; response?: { statusCode?: number } } | null;
    if (m?.request) signOuts.get(m.request)?.(Number(m.response?.statusCode ?? 0));
    const state = m?.request ? httpCalls.get(m.request) : undefined;
    if (!state || state.done) return;
    state.done = true;
    recordCall(state.id, state.started, state.url, state.method, Number(m?.response?.statusCode ?? 0), null, state.run);
  } catch {
    // never disturb the call
  }
}

function onHttpError(message: unknown): void {
  try {
    const m = message as { request?: object; error?: { name?: string; code?: string } } | null;
    const state = m?.request ? httpCalls.get(m.request) : undefined;
    if (!state || state.done) return;
    state.done = true;
    recordCall(state.id, state.started, state.url, state.method, 0, m?.error?.name ?? "Error", state.run);
  } catch {
    // never disturb the call
  }
}

const SUBSCRIPTIONS: ReadonlyArray<[string, (message: unknown) => void]> = [
  ["undici:request:create", onUndiciCreate],
  ["undici:request:headers", onUndiciHeaders],
  ["undici:request:error", onUndiciError],
  ["http.client.request.start", onHttpStart],
  ["http.client.response.finish", onHttpFinish],
  ["http.client.request.error", onHttpError],
];

// ---------------------------------------------------------------- building (at drain)

function buildCallEvent(pending: PendingCall): Event | null {
  try {
    const url = parse(pending.url);
    const data: Record<string, unknown> = { kind: "http" };
    const domain = url ? domainOf(url.host) : "";
    if (domain) data.host = domain;
    // A host never sent: only what it is, and an internal one's port ("an internal service, :4318").
    const kind = !domain && url ? hostKind(url.host) : null;
    if (kind) {
      data.host_kind = kind;
      const port = Number(url!.port || (url!.protocol === "https:" ? 443 : 80));
      if (kind === "internal" && port >= 1 && port <= 65535) data.port = port;
    }
    if (pending.runId) data.run_id = pending.runId;
    if (METHODS.has(pending.method)) data.method = pending.method;
    data.path = pathPattern(url ? url.pathname : "/");
    data.status_code = pending.status;
    if (pending.errorName && /^[A-Za-z][A-Za-z0-9]{0,80}$/.test(pending.errorName)) data.error_class = pending.errorName;
    const failed = callFailed(pending.method, pending.status);
    return build({
      source_type: "outbound_call",
      source_data: data,
      outcome: failed ? "failure" : "success",
      correlation_id: pending.correlation_id,
      resource_ids: [],
      context: null,
      duration_ms: pending.durationMs,
      error_message: failed ? (pending.errorName ?? `HTTP ${pending.status}`) : null,
      timestamp: pending.at.toISOString(),
    });
  } catch (error) {
    logger.debug(`outbound call build failed: ${String(error)}`);
    return null;
  }
}

// Generic API vocabulary, kept by REST structure (deny by default): a verb only as the last segment;
// a noun, like a collection, only first (after the version), after an id, or after a kept noun. Right
// after a collection comes an id's place, where a name could be. Identical to the server's lists.
const API_VERBS = new Set([
  "approve", "archive", "authorize", "cancel", "capture", "complete", "confirm", "create", "delete", "download",
  "exchange", "export", "finalize", "get", "import", "invalidate", "list", "lookup", "pay", "refresh",
  "refund", "reject", "remove", "resend", "restore", "retrieve", "reverse", "search", "send", "start",
  "stop", "sync", "update", "upload", "validate", "verify", "void",
]);
const API_NOUNS = new Set(["auth", "balance", "chat", "checkout", "graphql", "item", "link", "token"]);

/**
 * The server's rule, kept by REST structure (keepSegment: "/v1/customers/cus_9x/orders" →
 * "/v1/customers/:id/orders"). No unknown word: grammar can't tell a name ("charles") from a
 * collection ("charges").
 */
export function pathPattern(path: string): string {
  const all = path.split(/[?#]/, 1)[0]!.split("/").filter(Boolean);
  const kept: string[] = [];
  all.slice(0, MAX_SEGMENTS).forEach((segment, i) => {
    kept.push(keepSegment(segment, i, all.length, kept) ? segment : ":id");
  });
  return `/${kept.join("/")}`;
}

// The server's keep_segment?: an API prefix ("api", a version) anywhere; a collection or API noun where a collection sits;
// an API verb only as the very last segment, after an id that follows a kept collection or noun or after a kept noun.
function keepSegment(segment: string, index: number, total: number, kept: string[]): boolean {
  if (API_PREFIX.test(segment)) return true;
  const previous = kept[kept.length - 1];
  const idSlot = previous === ":id" && kept.length >= 2 && kept[kept.length - 2] !== ":id" && !API_PREFIX.test(kept[kept.length - 2]!);
  const afterNoun = previous !== undefined && API_NOUNS.has(previous);
  if (API_VERBS.has(segment)) return index === total - 1 && (idSlot || afterNoun);
  if (!COLLECTIONS.has(segment) && !API_NOUNS.has(segment)) return false;
  return previous === undefined || API_PREFIX.test(previous) || idSlot || afterNoun;
}

/**
 * Only the registrable domain leaves the app: a subdomain can name a customer. Never an address
 * or an internal name ("10.0.3.7", "billing.internal").
 */
export function domainOf(host: string): string {
  const full = host.toLowerCase();
  if (full.length > 260 || !HOST.test(full)) return "";
  const name = full.replace(/:\d+$/, "");
  if (/^[\d.]+$/.test(name)) return "";
  const labels = name.split(".");
  if (labels.length < 2 || PRIVATE_SUFFIXES.has(labels[labels.length - 1]!)) return "";
  const keep = labels.length > 2 && labels[labels.length - 1]!.length === 2 && SECOND_LEVEL.has(labels[labels.length - 2]!) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

// What a host that is never sent is: "internal" (a private or loopback address, a one-label name such
// as a container's, a private suffix such as .local), "address" (a public address), null when it is no
// host at all. Identical to ez_logs_agent's host_kind.
export function hostKind(host: string): "internal" | "address" | null {
  const full = host.toLowerCase();
  if (full.length > 260 || !HOST.test(full)) return null;
  const name = full.replace(/:\d+$/, "");
  const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    if ([a, b, Number(ip[3]), Number(ip[4])].some((n) => n > 255)) return null;
    const internal = a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    return internal ? "internal" : "address";
  }
  const labels = name.split(".");
  return labels.length < 2 || PRIVATE_SUFFIXES.has(labels[labels.length - 1]!) ? "internal" : null;
}

export function callFailed(method: string, status: number): boolean {
  if (status === 0) return true;
  if (status < 400) return false;
  return !(status === 404 && READS.has(method));
}

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- what is never recorded

// Compared by host name without the port: Node's http module gives no port.
function hostnameOf(url: string): string {
  const parsed = parse(url);
  return parsed ? parsed.hostname.toLowerCase() : "";
}

let serverFor: string | null = null;
let serverHost = "";
function ezlogsHost(serverUrl: string | null): string {
  if (!serverUrl) return "";
  if (serverUrl !== serverFor) {
    serverFor = serverUrl;
    serverHost = hostnameOf(serverUrl);
  }
  return serverHost;
}

function isOwnOrExcluded(origin: string): boolean {
  const name = hostnameOf(origin);
  if (!name) return true;
  const config = configuration();
  if (name === ezlogsHost(config.serverUrl)) return true; // EZLogs itself
  if (ownDataStores().has(name)) return true;
  return (config.excludedHosts ?? []).some((h) => {
    const x = String(h).toLowerCase();
    return name === x || name.endsWith(`.${x}`);
  });
}

// The app's own data stores reached over HTTP: its Supabase project and its Upstash Redis. Their
// writes already show as data changes; their calls are not outside calls. Found from the env and
// from every Supabase client the agent wraps (a client built from any other setting).
// On globalThis: Next loads this module more than once (instrumentation and each route's chunk), and a
// client wrapped in a route must count for the fetch patch installed from instrumentation.
const OWN_STORES_KEY = Symbol.for("ezlogs-nextjs:own-data-stores");
function ownDataStores(): Set<string> {
  const g = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  const existing = g[OWN_STORES_KEY];
  if (existing) return existing;
  const env = typeof process !== "undefined" ? process.env ?? {} : {};
  const stores = new Set(
    [env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_URL, env.UPSTASH_REDIS_REST_URL, env.KV_REST_API_URL]
      .filter((u): u is string => typeof u === "string" && u.length > 0)
      .map(hostnameOf)
      .filter(Boolean),
  );
  g[OWN_STORES_KEY] = stores;
  return stores;
}

/** The app's own Supabase project or Upstash Redis (from the env or a wrapped client). */
export function isOwnDataStore(hostname: string): boolean {
  return ownDataStores().has(hostname.toLowerCase());
}

/** A data store the app reaches over HTTP (a wrapped Supabase client's URL): never an outside call. */
export function addOwnDataStore(url: unknown): void {
  try {
    const name = typeof url === "string" || url instanceof URL ? hostnameOf(String(url)) : "";
    if (name) ownDataStores().add(name);
  } catch {
    // never disturb the app
  }
}

/** Tests: forget memoized state. */
export function _resetOutboundForTests(): void {
  perAction.clear();
  delete (globalThis as unknown as Record<symbol, unknown>)[OWN_STORES_KEY];
  serverFor = null;
}
