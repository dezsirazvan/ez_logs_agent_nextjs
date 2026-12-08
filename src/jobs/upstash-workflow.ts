// Upstash Workflow / QStash jobs adapter.
//
// Upstash Workflow is HTTP-callback driven: each workflow step is a
// separate signed POST from QStash to a Next.js route. Without an
// adapter those step requests look like ordinary inbound HTTP. This
// adapter reclassifies them as background_job events and propagates
// correlation through the QStash header chain.
//
// Three surfaces:
//
// 1. wrapQStashClient(client):
//    Patches `client.publishJSON` (and `publish`) so each outbound
//    request seeds the current correlation id under `headers["upstash-
//    forward-x-ezlogs-correlation-id"]`. QStash forwards headers
//    prefixed with `Upstash-Forward-` to the destination, so our
//    captured handler sees `x-ezlogs-correlation-id` on the inbound
//    request.
//
//    Use:
//      import { Client } from "@upstash/qstash"
//      import { wrapQStashClient } from "ezlogs-nextjs/upstash-workflow"
//      const qstash = wrapQStashClient(new Client({ token }))
//
// 2. wrapWorkflowClient(client):
//    Patches `@upstash/workflow`'s `Client.trigger()` so the workflow
//    run carries the current correlation id, so each step joins the
//    action of the request that started the run (instead of one
//    URL-titled action per step). Two carriers:
//      - a user header, which reaches the first delivery only: the SDK
//        (1.3.x) publishes later steps, context.call results and
//        parallel steps without the trigger's user headers;
//      - the run id (`wfr_<correlation id>_<24 hex>`), which Upstash
//        sends as `Upstash-Workflow-RunId` on every delivery. Only
//        when the caller didn't pick a `workflowRunId`.
//
//    Use:
//      import { Client } from "@upstash/workflow"
//      import { wrapWorkflowClient } from "ezlogs-nextjs/upstash-workflow"
//      const workflows = wrapWorkflowClient(new Client({ token }))
//
// 3. captureWorkflowRequest({ request, workflowName, ...}, work):
//    Worker-side wrapper called inside a Next.js route that's
//    serving an Upstash Workflow step. Reads correlation back from
//    the request headers (or generates a new id), scopes the work,
//    emits a background_job event with the runtime metadata Upstash
//    surfaces in headers (`Upstash-Workflow-Runid`,
//    `Upstash-Retried`, etc.).
//
//    Use:
//      import { serve } from "@upstash/workflow/nextjs"
//      import { captureWorkflowRequest } from "ezlogs-nextjs/upstash-workflow"
//
//      export const { POST } = serve(async (context) => {
//        await captureWorkflowRequest(
//          { context, workflowName: "send-welcome" },
//          async () => {
//            await context.run("send-email", async () => {/* ... */})
//          },
//        )
//      })

import { logger } from "../logger.js";
import {
  actorToken,
  emitJobEvent,
  readActorToken,
  runJobWithCapture,
  toHex,
} from "./shared.js";
import { current as currentCorrelation } from "../correlation.js";
import { maybeExtractSupabaseActor } from "../actor.js";
import { createScopedStorage } from "../edge-fallback.js";
import { markJobDelivery } from "../job-delivery.js";
import { instrumentClass, instrumentFrom } from "../instrument.js";

// QStash forwards any header with this prefix to the destination URL.
const FORWARD_PREFIX = "upstash-forward-";
// The header every agent entry point (captureRoute, captureServerAction,
// middleware) reads the inbound correlation id from.
const CORRELATION_HEADER = "x-ezlogs-correlation-id";
// Pre-0.3.0 QStash stamping used this one; still read for queued messages.
const LEGACY_CORRELATION_HEADER = "x-correlation-id";
// Agent id format, at most 24 hours old (other inbound ids: 1 hour). A
// workflow step can run hours after the run started (sleeps, retries);
// `captureWorkflowRequest` runs inside `serve()`, which has already
// verified the QStash signature, so the longer window only applies to
// signed step deliveries.
const AGENT_CORRELATION_ID = /^ezl_(\d{13})_[0-9a-f]{8}$/;
// Run ids minted by wrapWorkflowClient: `wfr_` (added by the SDK) +
// correlation id + a 96-bit random suffix. Upstash treats a reused run
// id as a duplicate and silently starts no run, so one request fanning
// out many runs needs a collision-free suffix. (No length / charset
// limit in the SDK 1.3.3 source or the docs; the default id is a
// 21-char nanoid, this one is 55 chars of [a-z0-9_].)
// Optionally followed by `_<actor token>` (see actorToken).
const AGENT_RUN_ID = /^wfr_(ezl_\d{13}_[0-9a-f]{8})_[0-9a-f]{24}(?:_(a[0-9a-f]{2,128}_[0-9a-f]{16}))?$/;
// Header carrying the actor token next to the correlation id.
const ACTOR_HEADER = "x-ezlogs-actor";
const RUN_ID_SUFFIX_BYTES = 12;
const STEP_ID_MAX_AGE_MS = 24 * 60 * 60_000;
const STEP_ID_MAX_SKEW_MS = 5 * 60_000;

function isAcceptableStepId(value: string): boolean {
  const match = AGENT_CORRELATION_ID.exec(value);
  if (!match) return false;
  const age = Date.now() - Number(match[1]);
  return age <= STEP_ID_MAX_AGE_MS && age >= -STEP_ID_MAX_SKEW_MS;
}

// Loose on purpose: @upstash/qstash's generic `publishJSON<TBody,
// TRequest>` is not assignable to any concrete signature, and the
// wrapper returns the caller's own client type.
interface QStashClientLike {
  // eslint-disable-next-line @typescript-eslint/ban-types
  publishJSON?: Function;
  // eslint-disable-next-line @typescript-eslint/ban-types
  publish?: Function;
}

interface QStashPublishRequest {
  headers?: unknown;
  [key: string]: unknown;
}

const WRAPPED_FLAG = "__ezlogsUpstashQStashWrapped";
const WORKFLOW_WRAPPED_FLAG = "__ezlogsUpstashWorkflowWrapped";

interface WorkflowClientLike {
  // eslint-disable-next-line @typescript-eslint/ban-types
  trigger?: Function;
}

interface WorkflowTriggerOptions {
  headers?: Record<string, string>;
  [key: string]: unknown;
}

/**
 * Patches `trigger` on the user's `@upstash/workflow` Client so each
 * started run (single or batch) carries the current correlation id to
 * every step. A caller-supplied `x-ezlogs-correlation-id` header wins.
 * No-op outside a captured request. Idempotent.
 */
export function wrapWorkflowClient<T extends WorkflowClientLike>(client: T): T {
  if ((client as unknown as Record<string, unknown>)[WORKFLOW_WRAPPED_FLAG]) return client;
  if (typeof client.trigger === "function") {
    const original = client.trigger.bind(client) as (params: unknown) => unknown;
    (client as { trigger?: unknown }).trigger = async (params: unknown) => {
      // Once per call, not per run of a batch (it may call Supabase auth).
      if (currentCorrelation()) await maybeExtractSupabaseActor();
      return original(
        Array.isArray(params)
          ? await Promise.all(params.map(stampTriggerOptions))
          : await stampTriggerOptions(params),
      );
    };
  }
  Object.defineProperty(client, WORKFLOW_WRAPPED_FLAG, {
    value: true,
    enumerable: false,
    configurable: false,
  });
  return client;
}

async function stampTriggerOptions(options: unknown): Promise<unknown> {
  const current = currentCorrelation();
  if (!current || !options || typeof options !== "object") return options;
  const opts = options as WorkflowTriggerOptions;
  const headers = { ...(opts.headers ?? {}) };
  const supplied = Object.keys(headers).find((k) => k.toLowerCase() === CORRELATION_HEADER);
  const id = supplied ? headers[supplied]! : current;
  if (!supplied) headers[CORRELATION_HEADER] = id;
  const token = AGENT_CORRELATION_ID.test(id) ? await actorToken(id) : null;
  if (token && !Object.keys(headers).some((k) => k.toLowerCase() === ACTOR_HEADER)) {
    headers[ACTOR_HEADER] = token;
  }
  const stamped: WorkflowTriggerOptions = { ...opts, headers };
  // The run id is the only value Upstash repeats on every delivery.
  // Only the agent's own id format goes in (the worker side accepts
  // nothing else); a caller-chosen run id is kept.
  if (opts.workflowRunId == null && AGENT_CORRELATION_ID.test(id)) {
    stamped.workflowRunId = `${id}_${randomHex(RUN_ID_SUFFIX_BYTES)}${token ? `_${token}` : ""}`;
  }
  return stamped;
}

/**
 * Patches `publishJSON` and `publish` on the user's QStash client so
 * outbound requests carry the current correlation id forward to the
 * destination handler.
 *
 * Idempotent. Safe to call from a top-level module that may be
 * re-imported during dev hot reload.
 */
export function wrapQStashClient<T extends QStashClientLike>(client: T): T {
  if ((client as unknown as Record<string, unknown>)[WRAPPED_FLAG]) return client;

  for (const method of ["publishJSON", "publish"] as const) {
    if (typeof client[method] !== "function") continue;
    const original = client[method]!.bind(client) as (request: unknown) => Promise<unknown>;
    (client as QStashClientLike)[method] = async (request: QStashPublishRequest) =>
      original(await stampPublishRequest(request));
  }

  Object.defineProperty(client, WRAPPED_FLAG, {
    value: true,
    enumerable: false,
    configurable: false,
  });
  return client;
}

async function stampPublishRequest(
  request: QStashPublishRequest,
): Promise<QStashPublishRequest> {
  const id = currentCorrelation();
  if (!id || !request || typeof request !== "object") return request;

  const headerKey = `${FORWARD_PREFIX}${CORRELATION_HEADER}`;
  const raw = request.headers;
  // A Headers instance or [name, value][] spreads to {}: copy its entries.
  const headers: Record<string, string> =
    raw instanceof Headers || Array.isArray(raw)
      ? Object.fromEntries(new Headers(raw as [string, string][]))
      : { ...((raw as Record<string, string> | undefined) ?? {}) };
  // Caller-supplied id wins.
  if (Object.keys(headers).some((key) => key.toLowerCase() === headerKey)) return request;
  headers[headerKey] = id;
  await maybeExtractSupabaseActor();
  const token = await actorToken(id);
  if (token) headers[`${FORWARD_PREFIX}${ACTOR_HEADER}`] = token;
  return { ...request, headers };
}

let warnedNoHeaders = false;

/**
 * Worker-side capture for a single Upstash Workflow step / QStash
 * delivery. Wraps your handler body so each invocation produces
 * one background_job event.
 *
 * Reads runtime metadata from Upstash's request headers:
 *   - Upstash-Workflow-Runid     -> job_id
 *   - Upstash-Retried            -> retry_count
 *   - x-ezlogs-correlation-id (stamped by wrapWorkflowClient /
 *     wrapQStashClient, agent id format only), else the correlation
 *     id inside a run id minted by wrapWorkflowClient -> correlation_id
 *
 * DB writes inside `work` are tagged with that correlation id and
 * emitted when it finishes, so they join the same action.
 *
 * Returns the result of `work()`. Re-throws on failure so the user's
 * Workflow retry / failure-routing semantics still work.
 */
export async function captureWorkflowRequest<T>(
  meta: {
    /**
     * The workflow's context (`serve(async (context) => …)`), or the
     * delivery Request. With the context, the run id comes from
     * `context.workflowRunId`: Upstash keeps only the triggering
     * request's headers on `context.headers`, without the per-delivery
     * `Upstash-Workflow-RunId`.
     */
    context?: { headers: Headers; workflowRunId?: string };
    request?: Request | { headers: Headers };
    workflowName: string;
    /** Optional explicit step name; defaults to workflowName. */
    stepName?: string;
    /** @internal The step this delivery ran, read when it ends (the plugin's serve()). */
    ranStep?: () => string | undefined;
  },
  work: () => Promise<T>,
): Promise<T> {
  // The SDK's signature probe runs the route function with a disabled
  // context, which runs no step (also on a request that starts a
  // workflow by calling the route directly): nothing to record.
  if ((meta.context as { disabled?: boolean } | undefined)?.disabled === true) return work();
  // The request delivers this step: its job event stands for it.
  markJobDelivery();
  // Already captured (the plugin's automatic capture around a manual one): one event per step.
  if (insideStepCapture.read()) return work();
  const headers = meta.request?.headers ?? meta.context?.headers;
  if (!headers) {
    // Never break the job over a wrong argument.
    if (!warnedNoHeaders) {
      warnedNoHeaders = true;
      logger.warn(
        "captureWorkflowRequest got no headers (pass { context, workflowName }); this step runs without capture",
      );
    }
    return work();
  }
  const runId = readHeader(headers, "upstash-workflow-runid") ?? meta.context?.workflowRunId ?? null;
  const correlationId = readCorrelationFromHeaders(headers) ?? correlationFromRunId(runId);
  const retried = parseRetried(readHeader(headers, "upstash-retried"));
  // The actor that started the run, when its token verifies against
  // this correlation id. Otherwise the step's writes have no actor.
  const actor = correlationId
    ? ((await readActorToken(
        readHeader(headers, ACTOR_HEADER) ?? readHeader(headers, `${FORWARD_PREFIX}${ACTOR_HEADER}`),
        correlationId,
      )) ??
      (await readActorToken(runId ? AGENT_RUN_ID.exec(runId)?.[2] : null, correlationId)))
    : null;

  return insideStepCapture.run(true, () => runJobWithCapture(
    {
      jobClass: meta.workflowName,
      jobId: runId,
      queue: meta.stepName ?? meta.workflowName,
      step: () => meta.ranStep?.() ?? meta.stepName ?? null,
      retryCount: retried,
      correlationId,
      ageChecked: true, // a step id up to 24 hours old (STEP_ID_MAX_AGE_MS): a workflow is one action
      actor,
      // The SDK ends each delivery by throwing: WorkflowAbort after a
      // step ran (and WorkflowCancelAbort on context.cancel()) is a
      // finished step, WorkflowAuthError is its signature probe that
      // runs no step. Only other errors are failures.
      isControlFlow: (error) => errorName(error) === "WorkflowAuthError",
      isSuccessfulExit: (error) => SUCCESSFUL_EXITS.has(errorName(error)),
    },
    work,
  ));
}

const insideStepCapture = createScopedStorage<boolean>(Symbol.for("ezlogs-nextjs:upstash-step-capture"));

interface WorkflowContextLike {
  headers: Headers;
  workflowRunId?: string;
  url?: string;
}

// The workflow's route path ("/api/internal/csv-exports"): what the step is named by.
function workflowNameOf(context: WorkflowContextLike): string {
  try {
    if (typeof context.url === "string") return new URL(context.url).pathname;
  } catch {
    // fall through
  }
  return "upstash-workflow";
}

// The route function, each run of it captured as one step.
function captureRouteFunction(routeFunction: unknown): unknown {
  if (typeof routeFunction !== "function") return routeFunction;
  const run = routeFunction as (context: WorkflowContextLike, ...rest: unknown[]) => Promise<unknown>;
  return function ezlogsWorkflowStep(this: unknown, context: WorkflowContextLike, ...rest: unknown[]) {
    if (!context || typeof context !== "object" || !context.headers) return run.call(this, context, ...rest);
    const ran: { step?: string } = {};
    const watched = watchRunSteps(context, ran);
    return captureWorkflowRequest({ context, workflowName: workflowNameOf(context), ranStep: () => ran.step }, () =>
      run.call(this, watched, ...rest),
    );
  };
}

// The context, with `context.run(name, fn)` noting the step whose fn ran:
// the SDK runs only a delivery's new step and replays earlier ones from
// their stored results, so that is the step this delivery did. Methods
// stay bound to the real context; anything unexpected uses it as is.
function watchRunSteps(context: WorkflowContextLike, ran: { step?: string }): WorkflowContextLike {
  if (typeof (context as { run?: unknown }).run !== "function") return context;
  try {
    return new Proxy(context, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== "function") return value;
        if (key !== "run") return value.bind(target);
        const run = value as (name: unknown, fn: unknown, ...rest: unknown[]) => unknown;
        return (name: unknown, fn: unknown, ...rest: unknown[]) => {
          if (typeof fn !== "function") return run.call(target, name, fn, ...rest);
          const step = fn as (...args: unknown[]) => unknown;
          return run.call(target, name, (...args: unknown[]) => {
            if (typeof name === "string" && ran.step === undefined) ran.step = name;
            return step(...args);
          }, ...rest);
        };
      },
    });
  } catch {
    return context;
  }
}

// `serve(routeFunction, options)` with each step captured, and its
// handlers marking QStash's requests as job deliveries (callbacks such
// as context.call results and failure callbacks reach the route
// without running a step). QStash signs every request it sends; a
// request without the signature (a workflow started by calling the
// route directly) is the app's own and keeps its HTTP event.
function instrumentServe(original: unknown): unknown {
  if (typeof original !== "function") return original;
  const serve = original as (...args: unknown[]) => unknown;
  return function ezlogsServe(this: unknown, routeFunction: unknown, ...rest: unknown[]) {
    const served = serve.call(this, captureRouteFunction(routeFunction), ...rest);
    if (!served || typeof served !== "object") return served;
    const handlers: Record<string, unknown> = { ...(served as Record<string, unknown>) };
    for (const [name, handler] of Object.entries(handlers)) {
      if (typeof handler !== "function") continue;
      const deliver = handler as (...args: unknown[]) => unknown;
      handlers[name] = function ezlogsDelivery(this: unknown, ...args: unknown[]) {
        if (signedByQStash(args[0])) markJobDelivery();
        return deliver.apply(this, args);
      };
    }
    return handlers;
  };
}

// The App Router's Request or the Pages Router's req carries QStash's signature.
function signedByQStash(request: unknown): boolean {
  const headers = (request as { headers?: unknown } | null | undefined)?.headers;
  if (!headers || typeof headers !== "object") return false;
  if (typeof (headers as Headers).get === "function") return Boolean((headers as Headers).get("upstash-signature"));
  return Boolean((headers as Record<string, unknown>)["upstash-signature"]);
}

// `createWorkflow(routeFunction, options)` (served by serveMany): each step captured.
function instrumentCreateWorkflow(original: unknown): unknown {
  if (typeof original !== "function") return original;
  const create = original as (...args: unknown[]) => unknown;
  return function ezlogsCreateWorkflow(this: unknown, routeFunction: unknown, ...rest: unknown[]) {
    return create.call(this, captureRouteFunction(routeFunction), ...rest);
  };
}

/**
 * Replacements for the plugin's instrumented imports (instrument.ts).
 * Internal: called by build-time generated code, not by apps.
 */
export const __ezlogsInstrument = instrumentFrom({
  "@upstash/workflow/nextjs#serve": instrumentServe,
  "@upstash/workflow/nextjs#servePagesRouter": instrumentServe,
  "@upstash/workflow/nextjs#createWorkflow": instrumentCreateWorkflow,
  "@upstash/workflow/nextjs#createWorkflowPagesRouter": instrumentCreateWorkflow,
  // Its workflows come from createWorkflow (captured there); only the handlers are marked.
  "@upstash/workflow/nextjs#serveMany": instrumentServe,
  "@upstash/workflow/nextjs#serveManyPagesRouter": instrumentServe,
  "@upstash/workflow#serve": instrumentServe,
  "@upstash/workflow#Client": (original) => instrumentClass(original, (client) => wrapWorkflowClient(client as WorkflowClientLike)),
  "@upstash/qstash#Client": (original) => instrumentClass(original, (client) => wrapQStashClient(client as QStashClientLike)),
});

/**
 * Standalone capture entry — for users who already have a finished
 * request/response pair and just want an event recorded (e.g.
 * end-of-handler in a custom serve() wrapper).
 */
export function emitUpstashWorkflowEvent(input: {
  workflowName: string;
  request: Request | { headers: Headers };
  outcome: "success" | "failure";
  errorMessage?: string | null;
  durationMs?: number | null;
  startedAt?: Date;
}): void {
  try {
    const headers = input.request.headers;
    emitJobEvent({
      jobClass: input.workflowName,
      jobId: readHeader(headers, "upstash-workflow-runid"),
      queue: input.workflowName,
      retryCount: parseRetried(readHeader(headers, "upstash-retried")),
      correlationId: readCorrelationFromHeaders(headers),
      outcome: input.outcome,
      errorMessage: input.errorMessage ?? null,
      durationMs: input.durationMs ?? null,
      startedAt: input.startedAt ?? new Date(),
    });
  } catch (error) {
    logger.debug(`upstash workflow capture failed: ${describeError(error)}`);
  }
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return toHex(buf);
}

function readHeader(headers: Headers, name: string): string | null {
  try {
    const value = headers.get(name);
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

const SUCCESSFUL_EXITS = new Set(["WorkflowAbort", "WorkflowCancelAbort"]);

function errorName(error: unknown): string {
  return error !== null && typeof error === "object" ? String((error as { name?: unknown }).name ?? "") : "";
}

function correlationFromRunId(runId: string | null): string | null {
  const fromRunId = runId ? AGENT_RUN_ID.exec(runId)?.[1] : undefined;
  return fromRunId && isAcceptableStepId(fromRunId) ? fromRunId : null;
}

function readCorrelationFromHeaders(headers: Headers): string | null {
  // QStash strips the `Upstash-Forward-` prefix on delivery; the
  // prefixed names are read too for safety. Only the agent's own id
  // format is honored (anything else would let a caller pick which
  // action its writes join).
  for (const name of [CORRELATION_HEADER, LEGACY_CORRELATION_HEADER]) {
    const value =
      readHeader(headers, name) ?? readHeader(headers, `${FORWARD_PREFIX}${name}`);
    if (value && isAcceptableStepId(value)) return value;
  }
  // Later step deliveries carry no user headers; a run started by
  // wrapWorkflowClient has the correlation id in its run id.
  return correlationFromRunId(readHeader(headers, "upstash-workflow-runid"));
}

function parseRetried(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
