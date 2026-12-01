// GraphQL helpers — minimal Node port of the GraphQL detection +
// sanitization paths in http_request.rb.
//
// The Ruby agent has a paranoid response-body reader (preserves Rack
// BodyProxy memory access) because Rack response bodies can be
// streaming, lazy, or wrapped. Next.js Response objects are the WHATWG
// fetch Response — well-behaved and cloneable — so we just .clone()
// before reading. That's the entire deviation.

import { pathMatches } from "./path-matcher.js";
import { sanitizeRequestParams } from "./sanitize.js";
import type { GraphqlMetadata } from "./source-data.js";

const QUERY_PREFIXES = ["Get", "Fetch", "List", "Find", "Load", "Search", "Query"];
const MUTATION_PREFIXES = ["Create", "Update", "Delete", "Remove", "Add", "Set", "Upsert"];

export function isGraphqlPath(path: string): boolean {
  return path === "/graphql" || path.startsWith("/graphql/");
}

export interface ParseGraphqlBodyResult {
  /** Either the metadata to merge into source_data, or `"skip"` to drop the event entirely (introspection queries). */
  metadata: GraphqlMetadata | "skip" | null;
}

export function parseGraphqlBody(
  body: unknown,
  excludedOperations: readonly string[],
  excludedVariableKeys: readonly string[],
): ParseGraphqlBodyResult {
  if (!isPlainObject(body)) return { metadata: null };
  const obj = body as Record<string, unknown>;

  const queryString = typeof obj.query === "string" ? obj.query : null;
  let operationName: string | null =
    typeof obj.operationName === "string" ? obj.operationName : null;
  if (!operationName && queryString) {
    operationName = extractOperationNameFromQuery(queryString);
  }

  if (operationName && isExcludedOperation(operationName, excludedOperations)) {
    return { metadata: "skip" };
  }

  const operationType =
    inferOperationTypeFromQuery(queryString) ??
    inferOperationTypeFromName(operationName);

  const sanitizedVariables = sanitizeRequestParams(obj.variables, excludedVariableKeys);
  const field = rootFieldOf(queryString, obj.operationName);

  return {
    metadata: {
      graphql_operation: operationName ?? "anonymous",
      graphql_type: operationType,
      graphql_variables: sanitizedVariables,
      ...(field ? { graphql_field: field } : {}),
    },
  };
}

export function inferOperationTypeFromQuery(
  query: string | null,
): "query" | "mutation" | "subscription" | null {
  if (!query) return null;
  const trimmed = query.trimStart();
  if (/^mutation/i.test(trimmed)) return "mutation";
  if (/^subscription/i.test(trimmed)) return "subscription";
  if (/^query/i.test(trimmed) || trimmed.startsWith("{")) return "query";
  return null;
}

export function inferOperationTypeFromName(
  name: string | null,
): "query" | "mutation" | null {
  if (!name) return null;
  if (QUERY_PREFIXES.some((p) => name.startsWith(p))) return "query";
  if (MUTATION_PREFIXES.some((p) => name.startsWith(p))) return "mutation";
  return null;
}

export function extractOperationNameFromQuery(query: string): string | null {
  const match = query.match(
    /^\s*(?:query|mutation|subscription)\s+([_A-Za-z][_0-9A-Za-z]*)/i,
  );
  return match ? match[1]! : null;
}

function isExcludedOperation(
  name: string,
  patterns: readonly string[],
): boolean {
  return patterns.some((pattern) => {
    if (pattern.endsWith("*")) return name.startsWith(pattern.slice(0, -1));
    return name === pattern;
  });
}

/**
 * Read GraphQL errors from a JSON response payload (already-parsed).
 * Returns the joined error messages or null. Used by the HTTP capture
 * for 200-OK GraphQL responses that nevertheless contain errors.
 */
export function extractGraphqlErrorsFromBody(parsed: unknown): string | null {
  if (!isPlainObject(parsed)) return null;
  const errors = (parsed as Record<string, unknown>).errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const messages = errors
    .map((err) => (isPlainObject(err) ? (err as Record<string, unknown>).message : null))
    .filter((m): m is string => typeof m === "string" && m.length > 0);
  if (messages.length === 0) return null;
  return messages.length === 1 ? messages[0]! : messages.join("; ");
}

function isPlainObject(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Re-export so call sites in instrumentation can match excluded paths. */
export { pathMatches };

// One GraphQL token: a punctuator or a name. Strings, numbers, comments, commas and spaces are
// skipped (a brace inside them is text, never structure).
const TOKEN = /"""(?:\\"""|[^])*?"""|"(?:\\[^]|[^"\\\n])*"|#[^\n\r]*|\.\.\.|[{}()[\]:@$!=|&]|[_A-Za-z][_0-9A-Za-z]*|-?\d[\w.+-]*|[ \t\n\r,\uFEFF]+|[^]/g;

function graphqlTokens(query: string): string[] | null {
  const out: string[] = [];
  for (const [t] of query.matchAll(TOKEN)) {
    if (t.startsWith('"') || t.startsWith("#") || /^[ \t\n\r,\uFEFF]/.test(t) || /^-?\d/.test(t)) continue;
    if (t.length === 1 && !/[{}()[\]:@$!=|&_A-Za-z]/.test(t)) return null; // not GraphQL
    out.push(t);
  }
  return out;
}

/**
 * The one root field the request's operation calls (`addComment` in `mutation Reply { addComment(...) }`):
 * the API's own name for what was done, where the operation name is whatever the client chose. An
 * alias names the field it stands for; `__typename` is not one. Null when the operation is not the
 * only one or the named one, calls several fields, spreads a fragment at its root, or does not parse.
 */
export function rootFieldOf(query: unknown, operationName: unknown): string | null {
  if (typeof query !== "string" || query.length === 0 || query.length > 100_000) return null;
  const tokens = graphqlTokens(query);
  if (!tokens) return null;

  // Each operation: its name and the index of its selection set's "{".
  const operations: Array<{ name: string | null; start: number }> = [];
  let i = 0;
  const skipGroup = (open: string, close: string): boolean => {
    let depth = 0;
    for (; i < tokens.length; i++) {
      if (tokens[i] === open) depth++;
      else if (tokens[i] === close && --depth === 0) {
        i++;
        return true;
      }
    }
    return false;
  };
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (t === "{") {
      operations.push({ name: null, start: i });
      if (!skipGroup("{", "}")) return null;
    } else if (t === "query" || t === "mutation" || t === "subscription" || t === "fragment") {
      i++;
      const name = /^[_A-Za-z]/.test(tokens[i] ?? "") ? tokens[i]! : null;
      // Variables, directives and a fragment's type condition, up to the selection set.
      while (i < tokens.length && tokens[i] !== "{") {
        if (tokens[i] === "(") {
          if (!skipGroup("(", ")")) return null;
        } else i++;
      }
      if (i >= tokens.length) return null;
      if (t !== "fragment") operations.push({ name, start: i });
      if (!skipGroup("{", "}")) return null;
    } else return null;
  }

  const wanted = typeof operationName === "string" && operationName ? operationName : null;
  const picked = wanted ? operations.filter((op) => op.name === wanted) : operations;
  if (picked.length !== 1) return null;

  const fields: string[] = [];
  let depth = 0;
  let parens = 0;
  for (let j = picked[0]!.start; j < tokens.length; j++) {
    const t = tokens[j]!;
    if (t === "{") depth++;
    else if (t === "}") {
      if (--depth === 0) break;
    } else if (t === "(") parens++;
    else if (t === ")") parens--;
    else if (depth === 1 && parens === 0) {
      if (t === "...") return null;
      if (!/^[_A-Za-z]/.test(t) || tokens[j - 1] === "@" || tokens[j - 1] === ":") continue;
      const field = tokens[j + 1] === ":" ? tokens[j + 2] : t;
      if (!field || !/^[_A-Za-z]/.test(field)) return null;
      if (field !== "__typename") fields.push(field);
    }
  }
  return fields.length === 1 ? fields[0]! : null;
}
