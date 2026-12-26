/**
 * How many records a GET narrowed by its own query parameters found. A schedule filtered by style that found
 * no classes is a request that answered fine and showed nothing: without this count it reads as working.
 * For each Prisma read (findMany, findFirst, findUnique) whose `where` compares a field named as one of the
 * request's query parameters (`teacherId` is `teacher_id`), with that parameter's own value among what it
 * compared (?style=Yin and `where: { style: "Yin" }`; a side read on another value is not the filter): the
 * model, those parameter names, and how many records it found. A read that threw, a later page (`skip` above 0,
 * a `cursor`) or an excluded table sends nothing. Never a value, never a record: names the request already sent
 * and a count. Sent as `filtered_reads` (optional), the same as ez_logs_agent.
 *
 * Followed only inside a captured route handler or Pages API route (the request's own scope); an App Router
 * page renders outside it, so its reads are not counted.
 */
import { currentScope } from "../correlation.js";
import { configuration } from "../configuration.js";

export interface FilteredRead {
  model: string;
  by: string[];
  count: number;
}

export interface FollowedReads {
  /** The request's query parameters: key as normalized (lowercase, no "_"), name as sent (lowercase), values. */
  params: Map<string, { name: string; values: string[] }>;
  reads: FilteredRead[];
}

const MAX = 5;
const NAME = /^[a-z][a-z0-9_]{0,40}$/;
const READS: ReadonlySet<string> = new Set(["findMany", "findFirst", "findUnique"]);
// The comparisons that keep what they name; never `not` / `notIn` (a list without "pending" is no filter by it).
const KEEPS = ["equals", "in", "contains", "startsWith", "endsWith", "gt", "gte", "lt", "lte", "has", "hasSome"];

const normalized = (name: string): string => name.toLowerCase().replace(/_/g, "");

/**
 * Called at the start of each captured request, inside its scope: only a GET with query parameters is followed.
 * `url` may be path-relative (a Pages API route's "/api/classes?style=Yin").
 */
export function followFilteredReads(method: string | undefined, url: string | undefined): void {
  const scope = currentScope();
  if (scope) scope.filteredReads = startFilteredReads(method, url);
}

function startFilteredReads(method: string | undefined, url: string | undefined): FollowedReads | undefined {
  try {
    if ((method ?? "GET").toUpperCase() !== "GET" || !url) return undefined;
    const params = new Map<string, { name: string; values: string[] }>();
    for (const [key, value] of new URL(url, "http://internal.localhost").searchParams.entries()) {
      const name = key.toLowerCase();
      if (!NAME.test(name) || value === "") continue; // filter[x]: no field name
      const entry = params.get(normalized(name)) ?? { name, values: [] };
      entry.values.push(value);
      params.set(normalized(name), entry);
    }
    return params.size > 0 ? { params, reads: [] } : undefined;
  } catch {
    return undefined; // never disturb the request
  }
}

/** A finished Prisma read: noted when its `where` compared a followed parameter on its own value. */
export function noteFilteredRead(
  model: string | undefined,
  table: string,
  operation: string,
  args: unknown,
  result: unknown,
): void {
  try {
    const followed = currentScope()?.filteredReads;
    if (!followed || followed.reads.length >= MAX || !model || !READS.has(operation)) return;
    if (!isObject(args) || !isObject(args.where)) return;
    if ((typeof args.skip === "number" && args.skip > 0) || args.cursor != null) return;
    const excluded = configuration().allExcludedTables();
    if (excluded.includes(model) || excluded.includes(table)) return; // by model or by its table (`@@map`)

    const compared = new Map<string, string[]>();
    collect(args.where, compared);
    const by: string[] = [];
    for (const [field, values] of compared) {
      const param = followed.params.get(normalized(field));
      if (param && param.values.some((v) => values.some((c) => c.toLowerCase() === v.toLowerCase()))) {
        by.push(param.name);
      }
    }
    if (by.length === 0) return;
    const count = Array.isArray(result) ? result.length : result == null ? 0 : 1;
    followed.reads.push({ model, by: [...new Set(by)].sort(), count });
  } catch {
    // never disturb a query
  }
}

/** This request's filtered reads, undefined when there were none. */
export function takenFilteredReads(): FilteredRead[] | undefined {
  const reads = currentScope()?.filteredReads?.reads;
  return reads && reads.length > 0 ? reads : undefined;
}

// Each field a `where` compares, with the values it kept: through AND / OR, never NOT.
function collect(where: Record<string, unknown>, into: Map<string, string[]>): void {
  for (const [key, value] of Object.entries(where)) {
    if (key === "NOT") continue;
    if (key === "AND" || key === "OR") {
      for (const part of Array.isArray(value) ? value : [value]) if (isObject(part)) collect(part, into);
      continue;
    }
    const kept = isObject(value) ? KEEPS.flatMap((op) => scalars(value[op])) : scalars(value);
    if (kept.length > 0) into.set(key, [...(into.get(key) ?? []), ...kept]);
  }
}

function scalars(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return list
    .filter((v) => typeof v === "string" || typeof v === "number" || typeof v === "bigint" || typeof v === "boolean")
    .map(String);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
