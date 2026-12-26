/**
 * HTTP source_data extraction.
 *
 * Builds the source_data object the EventBuilder receives. Mirrors the
 * Ruby agent's `extract_source_data` shape (method, path, status_code,
 * controller, action, format, user_agent, remote_ip, request_params)
 * but populates Next.js-specific values for `controller` and `action`
 * (route module path + HTTP method, or "server-action" + function
 * name). See AGENT_PARITY_NOTES.md.
 *
 * Compacts nullish keys before returning, so `source_data` only
 * contains values that were actually known at capture time.
 */

import { currentScope } from "../correlation.js";
import { takenFilteredReads } from "../db/filtered-reads.js";
import { ID_KEY, isSensitiveKey, sanitizeRequestParams, scrubSecretsInText } from "./sanitize.js";

export interface HttpCaptureInput {
  method: string;
  url: URL;
  /** Final HTTP status. Null when the handler threw before responding. */
  statusCode: number | null;
  /** Already-parsed request body (JSON, form, or query). Sanitization is applied here. */
  rawParams: unknown;
  /** Route handler module path, e.g. `app/api/users` or `pages/api/users`. */
  routeModulePath?: string | null;
  /** Server-action function name when invoked via Server Actions; otherwise null. */
  serverActionName?: string | null;
  /** User-Agent header. */
  userAgent: string | null;
  /** Forwarded-for or remote-addr. */
  remoteIp: string | null;
  /** Content-Type header (used to derive `format`). */
  contentType: string | null;
  /** Optional GraphQL metadata if this is a /graphql POST. */
  graphql?: GraphqlMetadata;
  /** User-configured additional sensitive variable key patterns. */
  excludedVariableKeys: readonly string[];
}

export interface GraphqlMetadata {
  graphql_operation: string;
  graphql_type: "query" | "mutation" | "subscription" | null;
  graphql_variables: Record<string, unknown> | null;
  /** The one root field the operation calls (graphql.ts rootFieldOf); absent when not exactly one. */
  graphql_field?: string;
}

export function buildHttpSourceData(
  input: HttpCaptureInput,
): Record<string, unknown> {
  const { controller, action } = resolveControllerAction(input);

  const source: Record<string, unknown> = {
    method: input.method,
    path: pathWithoutSecrets(input.url.pathname, input.rawParams, input.excludedVariableKeys),
    status_code: input.statusCode,
    controller,
    action,
    format: deriveFormat(input.contentType),
    user_agent: input.userAgent,
    remote_ip: input.remoteIp,
  };
  // Supabase Auth confirmed a sign-out inside this request (outbound-capture.ts signOutWatch).
  if (currentScope()?.signedOut) source.signed_out = true;
  // The app's own actor hook named someone only from the session cookies this request set
  // (capture.ts retryActorHookWithNewCookies): the proof the Ruby agent sends from Warden.
  if (currentScope()?.signedIn) source.signed_in = true;

  // For Server Actions, parse the camelCase action name into a verb +
  // entity pair. The dashboard's NLP layer uses these to render
  // human titles ("Updated employee" instead of "Submitted server
  // action updateemployeeaction"). When the parse doesn't yield a
  // confident verb we omit the field rather than guessing — better
  // to render the raw action name than to mislead.
  if (input.serverActionName) {
    const parsed = parseServerActionName(input.serverActionName);
    if (parsed.verb) source.verb = parsed.verb;
    if (parsed.entity) source.entity = parsed.entity;
  }

  if (input.graphql) {
    if (input.graphql.graphql_operation) {
      source.graphql_operation = input.graphql.graphql_operation;
    }
    if (input.graphql.graphql_type) {
      source.graphql_type = input.graphql.graphql_type;
    }
    if (input.graphql.graphql_variables) {
      source.graphql_variables = input.graphql.graphql_variables;
    }
    if (input.graphql.graphql_field) source.graphql_field = input.graphql.graphql_field;
  } else {
    const params = sanitizeRequestParams(input.rawParams, input.excludedVariableKeys);
    if (params !== null) {
      source.request_params = params;
      const reads = takenFilteredReads();
      if (reads) source.filtered_reads = reads;
    }
  }

  return compact(source);
}

/**
 * The path with each segment that carries a secret parameter masked ("/api/reset/[token]",
 * "/rooms/2/[botKey]/messages"): a dynamic segment's value arrives among the params under its name,
 * so a segment is a secret in the path when that parameter is hidden in `request_params`, or when its
 * name ends in the word "key" ("botKey", "bot_key"). A parameter named as an id ("id", "authorId") is a
 * record's id, which titles read, whatever word it contains; a signed id is not. Whole segments only. Same rule as
 * ez_logs_agent (its path parameters).
 */
const KEY_NAME = /[a-z0-9]_key$|[a-z0-9]Key$/;
// A signed id (Rails' `find_signed`, "signedId") is a token, not a record's id.
const SIGNED_NAME = /(?:^|_)signed(?:_|$)|signed[A-Z]/;
// A code in an address grants something: an invite or join code ("/join/[code]"), a share or referral code.
// Masked whatever its word; a harmless one ("countryCode") only loses its value.
const CODE_NAME = /(?:^|_)code$|[a-z0-9]Code$/;

function pathWithoutSecrets(path: string, params: unknown, userPatterns: readonly string[]): string {
  if (!params || typeof params !== "object" || Array.isArray(params)) return path;
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    if (ID_KEY.test(key) && !SIGNED_NAME.test(key)) continue;
    if (!(isSensitiveKey(key, userPatterns) || KEY_NAME.test(key) || SIGNED_NAME.test(key) || CODE_NAME.test(key))) continue;
    for (const v of Array.isArray(value) ? value : [value]) if (typeof v === "string" && v !== "") secrets.add(v);
  }
  if (secrets.size === 0) return path;
  return path
    .split("/")
    .map((seg) => (secrets.has(decodeSegment(seg)) ? "[FILTERED]" : seg))
    .join("/");
}

function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function resolveControllerAction(input: HttpCaptureInput): {
  controller: string | null;
  action: string | null;
} {
  if (input.serverActionName) {
    return { controller: "server-action", action: input.serverActionName };
  }
  return {
    controller: input.routeModulePath ?? null,
    action: input.method,
  };
}

// Verbs we recognize as the leading token of a Server Action name.
// Each maps to the canonical past-tense form the dashboard renders
// ("update" → "Updated"). Conservative list — we only normalize
// names we're sure about; unknown leading tokens leave verb/entity
// unset so the dashboard falls back to the raw action name.
const KNOWN_VERBS = new Map<string, string>([
  ["create", "create"],
  ["add", "create"],
  ["new", "create"],
  ["update", "update"],
  ["edit", "update"],
  ["save", "update"],
  ["modify", "update"],
  ["change", "update"],
  ["set", "update"],
  ["rename", "update"],
  ["delete", "destroy"],
  ["remove", "destroy"],
  ["destroy", "destroy"],
  ["archive", "destroy"],
  ["bulk", null as unknown as string], // handled below
  ["mark", null as unknown as string],
  ["assign", "update"],
  ["unassign", "update"],
  ["report", "update"],
  ["put", "update"],
  ["list", "read"],
  ["get", "read"],
  ["fetch", "read"],
  ["read", "read"],
  ["view", "read"],
  ["search", "read"],
  ["import", "create"],
  ["export", "read"],
  ["upload", "create"],
  ["download", "read"],
  ["send", "create"],
  ["invite", "create"],
  ["accept", "update"],
  ["reject", "update"],
  ["approve", "update"],
  ["enable", "update"],
  ["disable", "update"],
  ["activate", "update"],
  ["deactivate", "update"],
  ["start", "update"],
  ["stop", "update"],
  ["cancel", "update"],
  ["complete", "update"],
  ["sync", "update"],
  ["refresh", "update"],
  ["regenerate", "update"],
  ["resend", "update"],
  ["restore", "update"],
  ["duplicate", "create"],
  ["clone", "create"],
  ["move", "update"],
  ["copy", "create"],
  ["link", "update"],
  ["unlink", "update"],
  ["attach", "update"],
  ["detach", "update"],
  ["confirm", "update"],
  ["dismiss", "update"],
  ["publish", "update"],
  ["unpublish", "update"],
]);

/**
 * Parse a Server Action function name into a verb + entity pair.
 *
 * Conventions we recognize (lifted from the App Router community
 * patterns + large production apps + Vercel templates):
 *
 *   updateHardwareAction          -> { verb: "update", entity: "Hardware" }
 *   createSpaceAction             -> { verb: "create", entity: "Space" }
 *   deleteEmployeeAction          -> { verb: "destroy", entity: "Employee" }
 *   bulkAssignHardwareAction      -> { verb: "update", entity: "Hardware" }
 *   markHardwareAsReceivedAction  -> { verb: "update", entity: "Hardware" }
 *   listCanvasesAction            -> { verb: "read", entity: "Canvas" }
 *
 * The "Action" suffix is stripped if present. The trailing "s" on a
 * pluralized entity is stripped to a singular form ("Canvases"
 * → "Canvase" — we keep this naive on purpose; the dashboard's title
 * pluralization handles the display layer). When we can't confidently
 * extract a verb we return both as null so the caller can fall back.
 */
function parseServerActionName(name: string): {
  verb: string | null;
  entity: string | null;
} {
  // Strip the conventional "Action" suffix.
  const withoutSuffix = name.replace(/Action$/, "");
  if (!withoutSuffix) return { verb: null, entity: null };

  // Tokenize on the camelCase boundaries. `updateHardware` →
  // ["update", "Hardware"]. `markHardwareAsReceived` →
  // ["mark", "Hardware", "As", "Received"].
  const tokens = withoutSuffix
    .split(/(?=[A-Z])/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return { verb: null, entity: null };

  let leading = tokens[0]!.toLowerCase();
  let entityStart = 1;

  // Compound leading verbs we collapse to the dominant action:
  //   "bulkAssign…" → verb=update,    entity starts after "bulk"
  //   "markXAsY…"   → verb=update,    entity is the X token (between
  //                                   "mark" and "As").
  if (leading === "bulk" && tokens.length > 1) {
    leading = tokens[1]!.toLowerCase();
    entityStart = 2;
  }

  if (leading === "mark") {
    const asIdx = tokens.findIndex(
      (t, i) => i > 0 && t.toLowerCase() === "as",
    );
    if (asIdx > 1) {
      const entity = tokens.slice(1, asIdx).join("");
      return { verb: "update", entity: stripTrailingS(entity) || entity };
    }
    return { verb: "update", entity: null };
  }

  const canonical = KNOWN_VERBS.get(leading);
  if (!canonical) return { verb: null, entity: null };

  // The entity is the noun right after the verb, up to the first
  // connector: addMemberToTeam -> Member, updateUserWithRole -> User.
  // A compound name continues with And/Or/Then + a second verb; its
  // object follows that verb: saveAndPublishPost -> Post,
  // createAndSwitchToCompany -> Company (after the last connector).
  let rest = tokens.slice(entityStart);
  const isConnector = (t: string) => CONNECTORS.has(t.toLowerCase());
  if (rest.length > 0 && COMPOUND.has(rest[0]!.toLowerCase())) {
    rest = rest.slice(2);
    if (rest.length > 0 && isConnector(rest[0]!)) {
      rest = rest.slice(rest.map(isConnector).lastIndexOf(true) + 1);
    }
  }
  // A connector-first rest (moveToTrash, deleteFromCart) has no noun we can trust: null.
  const firstConnector = rest.findIndex(isConnector);
  const entityTokens = firstConnector === -1 ? rest : rest.slice(0, firstConnector);
  if (entityTokens.length === 0) return { verb: canonical, entity: null };

  const entity = entityTokens.join("");
  return { verb: canonical, entity: stripTrailingS(entity) || entity };
}

const COMPOUND = new Set(["and", "or", "then"]);
const CONNECTORS = new Set([
  ...COMPOUND,
  "to", "with", "without", "for", "from", "by", "in", "into", "on", "of", "via", "using", "as", "at",
]);

function stripTrailingS(entity: string): string {
  if (entity.length <= 1) return entity;
  if (entity.endsWith("ies")) return `${entity.slice(0, -3)}y`;
  // Status, Bonus, Analysis are singular: skip -ss, -us, -sis (Apis/Kpis still singularize).
  if (entity.endsWith("s") && !/(ss|us|sis)$/i.test(entity)) return entity.slice(0, -1);
  return entity;
}

function deriveFormat(contentType: string | null): string | null {
  if (!contentType) return null;
  if (contentType.includes("json")) return "json";
  if (contentType.includes("xml")) return "xml";
  if (contentType.includes("form-urlencoded") || contentType.includes("multipart"))
    return "form";
  if (contentType.includes("text/html")) return "html";
  return null;
}

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Determines outcome + error_message — port of `determine_outcome` in
 * http_request.rb. Same precedence: exception > 4xx/5xx > graphql
 * errors > success. A 4xx/5xx carries the response body's own error
 * text when the handler returned one (`responseError`), else "HTTP n".
 */
const OWN_CONTEXT_SQL = /set_config\(\s*['"]ezlogs\./i;

/** `Name: message` for an event, or only `Name` when the message holds our own context SQL. */
export function describeEventError(name: string, message: string): string {
  return OWN_CONTEXT_SQL.test(message) ? name : `${name}: ${message}`;
}

export function determineOutcome(
  statusCode: number | null,
  exception: Error | null,
  graphqlResponseErrors: string | null,
  responseError: string | null = null,
): { outcome: "success" | "failure"; error_message: string | null } {
  if (exception) {
    // A thrown ZodError's message is the JSON issue list (it can echo
    // enum input); ValiError's is its first issue. Use the issue text.
    // Never the raw JSON: when every issue is unsafe, a fixed text.
    const issues = (exception as { issues?: unknown }).issues;
    const message = Array.isArray(issues)
      ? capErrorText(specificErrorMessage({ issues }) ?? "Validation failed")
      : exception.message;
    // Our own context-stamping SQL is never the reason an app's call failed.
    if (OWN_CONTEXT_SQL.test(message)) return { outcome: "failure", error_message: exception.name };
    return {
      outcome: "failure",
      error_message: `${exception.name}: ${message}`,
    };
  }
  if (statusCode !== null && statusCode >= 400) {
    return { outcome: "failure", error_message: responseError ?? `HTTP ${statusCode}` };
  }
  if (graphqlResponseErrors) {
    return { outcome: "failure", error_message: graphqlResponseErrors };
  }
  // Below 400 the caller only sets `responseError` for a tRPC error
  // body: a 207 batch with a failed call, or a failed call in a 200
  // streamed batch. Same rule as GraphQL 200 + errors.
  if (responseError) {
    return { outcome: "failure", error_message: responseError };
  }
  return { outcome: "success", error_message: null };
}

const MAX_SPECIFIC_ERROR_LENGTH = 200;

/** Mask secrets and emails in an extracted reason, cap its length. */
export function capErrorText(text: string): string {
  const out = scrubSecretsInText(text, { emails: true });
  return out.length <= MAX_SPECIFIC_ERROR_LENGTH ? out : `${out.slice(0, MAX_SPECIFIC_ERROR_LENGTH - 1)}…`;
}

// Placeholder refusals a validation wrapper answers with while the
// real reason sits beside it (`{ error: "Validation error", details }`).
const GENERIC_ERROR_TEXT =
  /^(?:validation(?: error| failed)?|invalid (?:input|request|data|body|payload|params|parameters|arguments)|bad request|unprocessable(?: entity| content)?|error|failed|request failed)[.!]?$/i;

/** True for a placeholder error text such as "Validation error". */
export function isGenericErrorText(text: string): boolean {
  return GENERIC_ERROR_TEXT.test(text.trim());
}

/**
 * The most specific human-readable reason in an error body, or null:
 * the first zod / valibot issue (`details`, `issues`, `errors`,
 * `error.issues`, `error.details`) or the first `fieldErrors` /
 * `formErrors` entry (zod `flatten()`), as "<field>: <message>".
 * Only `message` texts are read, never input values; an issue on a
 * sensitive-looking field (password, token, …) is skipped, since a
 * custom message there may echo the value. Callers mask and cap it.
 */
export function specificErrorMessage(
  body: unknown,
  userPatterns: readonly string[] = [],
): string | null {
  if (!isRecord(body)) return null;
  const error = isRecord(body.error) ? body.error : {};
  const details = isRecord(body.details) ? body.details : {};
  for (const list of [body.details, body.issues, body.errors, error.issues, error.details]) {
    if (!Array.isArray(list)) continue;
    for (const issue of list) {
      const found = issueMessage(issue, userPatterns);
      if (found) return found;
    }
  }
  for (const flat of [body, details, error]) {
    const fields = isRecord(flat.fieldErrors) ? flat.fieldErrors : null;
    for (const [field, value] of Object.entries(fields ?? {})) {
      const found = fieldMessage([field], firstString(value), userPatterns);
      if (found) return found;
    }
    const form = fieldMessage([], firstString(flat.formErrors), userPatterns);
    if (form) return form;
  }
  return null;
}

/** One zod / valibot issue as "<field>: <message>", or null when unsafe / empty. */
export function issueMessage(issue: unknown, userPatterns: readonly string[] = []): string | null {
  if (!isRecord(issue) || typeof issue.message !== "string") return null;
  const path = Array.isArray(issue.path) ? issue.path.map(pathKey) : [];
  return fieldMessage(path, issue.message, userPatterns);
}

function fieldMessage(
  path: ReadonlyArray<string | null>,
  message: string | null,
  userPatterns: readonly string[],
): string | null {
  const text = message
    ?.replace(/\s+/g, " ")
    .trim()
    // zod: `Invalid enum value. Expected 'a' | 'b', received 'hunter2'`
    .replace(/received\s+("[^"]*"|'[^']*'|`[^`]*`)/gi, "received [FILTERED]");
  if (!text) return null;
  const keys = path.filter((k): k is string => k !== null && k !== "");
  if (keys.some((k) => isSensitiveKey(k, userPatterns))) return null;
  if (keys.length > 0) return `${keys.join(".")}: ${text}`;
  // No field to judge by: skip a message that names a secret ("Password and confirmation differ").
  return text.split(/[^A-Za-z0-9_]+/).some((w) => w !== "" && isSensitiveKey(w, userPatterns)) ? null : text;
}

// zod: "name" / 0; valibot: { key: "name", … }. Array indexes are dropped.
function pathKey(segment: unknown): string | null {
  if (typeof segment === "string") return segment;
  if (isRecord(segment) && typeof segment.key === "string") return segment.key;
  return null;
}

function firstString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
