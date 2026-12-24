// Webpack/Turbopack loader for auto-wrapping Next.js route handlers.
//
// Earlier versions of this loader used a "?ezlogs-original" query-string
// bypass + re-import trick. That works on Webpack but breaks on
// Turbopack: Turbopack treats the query as part of the resolved path,
// so the re-import points at a non-existent file and the build fails.
//
// New strategy: rename the user's exported handlers in-place by string
// rewriting, then append wrapper exports that re-export wrapped
// versions. The original source still runs through the rest of the
// loader chain (TypeScript, JSX, etc.) — we only mutate the export
// declarations.
//
// Supported shapes (the only shapes Next.js actually accepts for
// route handlers):
//   export async function GET(req: Request) { ... }
//   export function GET(req: Request) { ... }
//   export const GET = async (req: Request) => { ... }
//   export const GET: SomeType = async (req: Request) => { ... }
//
// Re-exports like `export { GET } from "./shared"` are NOT rewritten —
// they pass through unchanged. Routes that use that pattern won't be
// auto-instrumented; users wrap manually with captureRoute() if they
// need it.

import { INSTRUMENTED_IMPORTS } from "./instrumented-imports.js";
import { FILE_LEVEL_USE_SERVER, MAY_HOLD_USE_SERVER } from "./use-server.js";
import { existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

// Sucrase's deep parser entry point has no published types and lives
// at an internal path that could move in a future sucrase release.
// To keep a sucrase upgrade from breaking customer builds at module-
// load time, we lazy-resolve the parser the first time we need it
// and memoize the result. On resolution failure we cache the failure
// (warn-once) and return null; callers fall open by returning the
// source unchanged. The customer's build still succeeds; that one
// inline server action just isn't auto-captured (they can still wrap
// manually with `captureServerAction`).
type SucraseParseFn = (
  source: string,
  isJSX: boolean,
  isTS: boolean,
  isFlow: boolean,
) => SucraseParseResult;

let cachedSucraseParse: SucraseParseFn | null | undefined;

function getSucraseParse(): SucraseParseFn | null {
  if (cachedSucraseParse !== undefined) return cachedSucraseParse;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require("sucrase/dist/parser/index.js") as {
      parse?: SucraseParseFn;
    };
    if (typeof mod.parse !== "function") {
      throw new Error("sucrase parser module has no `parse` export");
    }
    cachedSucraseParse = mod.parse;
    return cachedSucraseParse;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // eslint-disable-next-line no-console
    console.warn(
      `[ezlogs] sucrase parser unavailable; inline Server Actions won't be auto-captured. Wrap them manually with captureServerAction(). Reason: ${message}`,
    );
    cachedSucraseParse = null;
    return null;
  }
}

interface PitchContext {
  query: string | { [key: string]: unknown };
  resourcePath: string;
  resource: string;
  request: string;
  remainingRequest: string;
  callback?: (
    error: Error | null,
    content?: string,
    sourceMap?: unknown,
  ) => void;
  async?: () => (
    error: Error | null,
    content?: string,
    sourceMap?: unknown,
  ) => void;
  data?: Record<string, unknown>;
  emitWarning?: (warning: Error | string) => void;
  getOptions?: () => Record<string, unknown>;
  rootContext?: string;
}

const HTTP_METHOD_NAMES = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

type HttpMethodName = (typeof HTTP_METHOD_NAMES)[number];

const ALREADY_WRAPPED_MARKER = "__ezlogs_orig_";
// The npm package name. Single source of truth for every `import …
// from "<package>"` that the loader injects into customer code, AND
// for the in-file sentinel strings the loader's re-export transform
// uses to detect already-wrapped files. The runtime package is
// unscoped (`ezlogs-nextjs` on npm); the loader used to emit a
// scoped `@ezlogs/nextjs` import which broke every customer's
// `next build`.
const PACKAGE_NAME = "ezlogs-nextjs";

// Idempotency marker emitted by transforms that don't rename a local
// declaration (so `__ezlogs_orig_` never appears). The re-export
// route handler uses this — its output contains `export const GET =
// __ezlogs_capture(handler, ...)` with no rename, so we need a
// separate sentinel to detect already-wrapped files on second pass.
const REEXPORT_WRAP_MARKER = `${PACKAGE_NAME} auto-wrap re-export`;

/**
 * Loader entry point. Receives the user's source file as a string,
 * returns transformed source. Both Webpack and Turbopack call this
 * the same way (Turbopack uses loader-runner under the hood).
 *
 * Outer fail-open guard: this loader runs at the customer's `next
 * build` time on every file Next.js routes through it. A throw in
 * ANY of the rewrite helpers (regex catastrophe, malformed source,
 * future sucrase incompatibility) would break the customer's build.
 * EZLogs must never break the host. On any exception we log a warn
 * with the file path + error, and return the source unchanged so
 * the build continues — that one file just isn't auto-instrumented.
 * The customer can still wrap manually via `captureRoute()` /
 * `captureServerAction()`.
 */
export default function loader(this: PitchContext, source: string): string {
  try {
    return loaderImpl.call(this, source);
  } catch (loaderError) {
    const path = this.resourcePath ?? "<unknown>";
    const message =
      loaderError instanceof Error
        ? `${loaderError.name}: ${loaderError.message}`
        : String(loaderError);
    // eslint-disable-next-line no-console
    console.warn(
      `[ezlogs] loader failed for ${path}; leaving source unchanged so the build succeeds. ${message}`,
    );
    return source;
  }
}

function loaderImpl(this: PitchContext, source: string): string {
  // Idempotent: if the file already contains our marker, it's been
  // wrapped (e.g. by a re-evaluation during dev hot reload). Don't
  // wrap again.
  if (
    source.includes(ALREADY_WRAPPED_MARKER) ||
    source.includes(REEXPORT_WRAP_MARKER)
  ) {
    return source;
  }

  const options = readOptions(this);
  let kind = (options.kind as string | undefined) ?? "app-route-handler";
  // The Turbopack catch-all (Next 15.3+): a module of Server Actions by the very pattern its rule matched, else a
  // server file that imports an instrumented library (that half of the rule never runs in the browser).
  if (kind === "server-file") {
    const useServer = FILE_LEVEL_USE_SERVER.test(source);
    // A module of Server Actions outside the app (a workspace package) is left alone on both sides: the
    // import the wrap adds may not resolve from there (pnpm), as webpack's rule keeps to the project too.
    if (useServer && !insideAnApp(this.resourcePath)) return source;
    // A server file that may hold an inline action (the rule's other server-only half): the import pass and the
    // inline rewrite, which leaves a file whose functions never open with "use server" as it is. In the app only,
    // as above.
    const inline = !useServer && MAY_HOLD_USE_SERVER.test(source) && insideAnApp(this.resourcePath);
    kind = useServer ? "server-action" : inline ? "inline-server-action" : "instrumented-imports";
  }
  // Every server file gets its library imports instrumented, whichever
  // rule matched it. Idempotent, so a file two rules match is rewritten
  // once. The root middleware / proxy is the exception: Next runs it
  // before every request (on the edge runtime for middleware), and it
  // starts no jobs.
  const root = (options.projectDir as string | undefined) ?? this.rootContext ?? process.cwd();
  const routeModulePath = computeRouteModulePath(this.resourcePath, kind, root);
  const rootEntry =
    isRootEntryFile(this.resourcePath, root, "middleware") || isRootEntryFile(this.resourcePath, root, "proxy");
  // A Server Action rule also runs in the browser build (the action ids must match): there it may only
  // rewrite a "use server" module, which Next then replaces with references. Any other file under
  // actions/ is left alone, so no server import reaches a client bundle.
  if (kind === "server-action" && !hasFileLevelUseServer(source)) return source;
  // The middleware rule matches any file named middleware.* (Turbopack's globs are not anchored); only
  // the project's own one is Next's middleware. Any other (lib/api/middleware.ts) only gets the import
  // pass, which the Turbopack catch-all leaves to this rule. On Next 15.0 to 15.2 the rule has no
  // browser condition (`browserToo`), so there such a file is left exactly as it is.
  if (kind === "middleware" && !rootEntry) {
    return options.browserToo ? source : rewriteInstrumentedImports(source, this.resourcePath);
  }
  if (!rootEntry) source = rewriteInstrumentedImports(source, this.resourcePath);
  if (kind === "instrumented-imports") return source;

  if (kind === "pages-api") {
    return rewritePagesApi(source, routeModulePath);
  }
  if (kind === "middleware") {
    return rewriteMiddleware(source);
  }
  if (kind === "proxy") {
    return rootEntry ? rewriteMiddleware(source, "proxy") : source;
  }
  if (kind === "server-action") {
    return rewriteServerActionFile(source);
  }
  if (kind === "inline-server-action") {
    // A module of Server Actions is the server-action rule's (Webpack runs both rules on it): an import added
    // above its "use server" would end the directive there, and the two builds' action ids would differ.
    if (FILE_LEVEL_USE_SERVER.test(source)) return source;
    return rewriteInlineServerActions(source, this.resourcePath);
  }
  return rewriteAppRoute(source, routeModulePath);
}

/**
 * Pitch is intentionally a no-op. We don't use the pitch bypass
 * pattern any more — both Webpack and Turbopack send the source
 * through the main loader function, which we transform inline.
 */
export function pitch(this: PitchContext, _remainingRequest: string): undefined {
  return undefined;
}

/**
 * App Router route handler rewrite. Looks for any of the known
 * HTTP-method exports (GET, POST, ...) in any of the supported
 * declaration shapes, renames the local declarations, and appends
 * wrapped re-exports.
 */
function rewriteAppRoute(source: string, routeModulePath: string): string {
  const detected = new Set<HttpMethodName>();
  let rewritten = source;

  for (const method of HTTP_METHOD_NAMES) {
    const renamed = renameExport(rewritten, method);
    if (renamed.changed) {
      detected.add(method);
      rewritten = renamed.source;
    }
  }
  // `export const { GET, POST } = handlers` (Auth.js v5), possibly
  // several statements, possibly beside `export async function PUT`.
  const destructured = renameDestructuredExports(rewritten);
  rewritten = destructured.source;
  for (const method of destructured.methods) detected.add(method);

  if (detected.size === 0) {
    // No top-level `export async function NAME` / `export const NAME =`
    // shapes found. Try the local-aliased re-export pattern next, used
    // notably by NextAuth catch-all routes:
    //
    //   const handler = NextAuth(authOptions)
    //   export { handler as GET, handler as POST }
    //
    // The transform replaces just the export statement with wrapped
    // exports. The local declaration (and anything else in the file)
    // is preserved verbatim.
    return rewriteLocalAliasedRouteExports(source, routeModulePath);
  }

  const meta = JSON.stringify({ routeModulePath });
  const wrapperBlock = [
    "",
    "// --- ezlogs-nextjs auto-wrap (build-time) ---",
    `import { captureRoute as __ezlogs_capture } from "${PACKAGE_NAME}";`,
    `const __ezlogs_meta = ${meta};`,
    ...Array.from(detected).map(
      (method) =>
        `export const ${method} = __ezlogs_capture(${ALREADY_WRAPPED_MARKER}${method}, __ezlogs_meta);`,
    ),
    "// --- end ezlogs-nextjs auto-wrap ---",
    "",
  ].join("\n");

  return rewritten + wrapperBlock;
}

/**
 * Handle the local-aliased re-export shape NextAuth (and similar auth
 * libraries) use:
 *
 *   const handler = NextAuth(authOptions)
 *   export { handler as GET, handler as POST }
 *
 * The pattern is narrow:
 *   - Single `export { ... }` statement
 *   - Every entry is `<localName> as <HTTP_METHOD>` (no bare names,
 *     no aliased-to-non-method names)
 *   - NO `from "..."` clause (cross-file re-exports can't be safely
 *     wrapped — the target file may export non-functions or values
 *     that change shape across versions)
 *
 * Transform: leave the local declaration in place, REPLACE the
 * export statement with one `export const METHOD = capture(local, meta)`
 * per matched method.
 *
 * Returns `source` unchanged when the pattern doesn't match.
 */
function rewriteLocalAliasedRouteExports(
  source: string,
  routeModulePath: string,
): string {
  // Match `export { ... }` with NO `from` clause. Anchored on `export`
  // at line start (or after whitespace) and a `}` followed by an
  // optional semicolon — but NOT followed by `from`.
  const exportBlockRegex =
    /(^|\n)(\s*)export\s*\{\s*([^}]+)\s*\}\s*;?(?!\s*from)/g;

  const methodSet = new Set<string>(HTTP_METHOD_NAMES);
  let match: RegExpExecArray | null;
  let matchedBlock: { full: string; entries: string; start: number; end: number } | null = null;

  while ((match = exportBlockRegex.exec(source)) !== null) {
    const entriesStr = match[3]!;
    // Each entry must be `<ident> as <HTTP_METHOD>`. We require ALL
    // entries to fit this shape — a mix (e.g. `{ handler as GET, foo }`)
    // bails out, since handling partial rewrites would change semantics
    // in surprising ways.
    const parts = entriesStr
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parts.length === 0) continue;

    const parsed = parts.map((part) => {
      const m = part.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      if (!m) return null;
      return { local: m[1]!, exported: m[2]! };
    });

    if (parsed.some((p) => p === null)) continue;
    if (!parsed.every((p) => methodSet.has(p!.exported))) continue;

    matchedBlock = {
      full: match[0]!,
      entries: entriesStr,
      start: match.index + match[1]!.length, // exclude the leading newline
      end: match.index + match[0]!.length,
    };
    break; // only handle the first such block per file
  }

  if (!matchedBlock) return source;

  // Re-parse entries from the matched block (already validated above).
  const entries = matchedBlock.entries
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((part) => {
      const m = part.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/)!;
      return { local: m[1]!, exported: m[2]! as HttpMethodName };
    });

  const meta = JSON.stringify({ routeModulePath });
  const wrapperLines = [
    "// --- ezlogs-nextjs auto-wrap re-export (build-time) ---",
    `import { captureRoute as __ezlogs_capture } from "${PACKAGE_NAME}";`,
    `const __ezlogs_meta = ${meta};`,
    ...entries.map(
      (e) => `export const ${e.exported} = __ezlogs_capture(${e.local}, __ezlogs_meta);`,
    ),
    "// --- end ezlogs-nextjs auto-wrap re-export ---",
  ];

  const before = source.slice(0, matchedBlock.start);
  const after = source.slice(matchedBlock.end);
  return `${before}${wrapperLines.join("\n")}${after}`;
}

/**
 * Rename the destructured export Auth.js v5 documents (and
 * create-t3-app ships):
 *
 *   export const { GET, POST } = handlers
 *
 * to `const { GET: __ezlogs_orig_GET, POST: __ezlogs_orig_POST } = handlers`
 * so `rewriteAppRoute` can append the wrapped exports. Every statement
 * in the file is handled; one with a non-method name (`{ GET, auth }`)
 * is left alone.
 */
function renameDestructuredExports(source: string): { source: string; methods: HttpMethodName[] } {
  const methodSet = new Set<string>(HTTP_METHOD_NAMES);
  const methods: HttpMethodName[] = [];
  const out = source.replace(
    /(^|\n)([ \t]*)export\s+const\s*\{([^}]+)\}\s*=/g,
    (full, lead: string, indent: string, list: string, offset: number) => {
      const names = list.split(",").map((n) => n.trim()).filter(Boolean);
      if (names.length === 0 || !names.every((n) => methodSet.has(n))) return full;
      methods.push(...(names as HttpMethodName[]));
      return `${lead}${indent}const { ${names.map((n) => `${n}: ${ALREADY_WRAPPED_MARKER}${n}`).join(", ")} } =`;
    },
  );
  return { source: out, methods };
}

/**
 * Pages Router rewrite. Pages Router routes export a single default
 * function (sometimes with a `config` named export). Wrap the default.
 */
// Identifiers that look like exports but should NEVER be wrapped:
//   - `config` is the well-known Next.js metadata export.
//   - `metadata` / `generateMetadata` are Next App Router metadata APIs.
// Everything else is treated as a candidate Server Action target. The
// captureServerActionExport helper guards at runtime so non-function
// values (constants, schemas, etc.) pass through untouched.
const NEVER_WRAP_EXPORTS = new Set(["config", "metadata", "generateMetadata"]);

// Renamed import bindings. Distinct from ALREADY_WRAPPED_MARKER: this
// pass runs before (and beside) the route / action rewrites, whose
// idempotency check must not see it.
const IMPORT_MARKER = "__ezlogs_import_";

// `import [Default,] { a, b as c } from "module";` at the start of a line
// (the file's first line may start with a byte-order mark).
// `import type { … }` is skipped (types only).
const NAMED_IMPORT = /^(\uFEFF?[ \t]*)import\s+(?!type\b)((?:[A-Za-z_$][\w$]*\s*,\s*)?)\{([^}]*)\}(\s*from\s*)(["'])([^"'\n]+)\5([ \t]*;?)/gm;

/**
 * Rewrites `import { X } from "<library>"` (aliases included) so the
 * file's `X` is the agent's instrumented replacement:
 *
 *   import { Queue as __ezlogs_import_Queue } from "bullmq"; import { __ezlogsInstrument as __ezlogs_instrument_bullmq } from "ezlogs-nextjs/bullmq"; const Queue = __ezlogs_instrument_bullmq("bullmq#Queue", __ezlogs_import_Queue);
 *
 * The added code stays on the import's own line (line numbers in stack
 * traces are unchanged) and right after it (the binding exists before
 * any top-level code uses it). Only real import statements are touched
 * (the tokenizer tells them from text in comments and strings), and
 * only bindings the file uses as values: a type-only import stays one,
 * so TypeScript still drops it and the library is not pulled into a
 * bundle that never needed it. Client components are left alone: they
 * also render on the server, but their imports are browser code.
 * Idempotent: renamed bindings are not renamed again.
 */
export function rewriteInstrumentedImports(source: string, filename = "file.ts"): string {
  if (!INSTRUMENTED_IMPORTS.some((entry) => source.includes(entry.module))) return source;
  if (hasFileLevelDirective(source, "use client")) return source;
  const tokens = tokenize(source, filename);
  if (!tokens) return source;
  const importStarts = new Set(tokens.filter((t) => t.type === TT_IMPORT).map((t) => t.start));
  // A binding is used as a value when a non-type name token outside its import names it.
  const valueUses = (local: string, from: number, to: number) =>
    tokens.some(
      (t) => t.type === TT_NAME && !t.isType && (t.start < from || t.start >= to) && source.slice(t.start, t.end) === local,
    );

  const imported = new Set<string>();
  return source.replace(
    NAMED_IMPORT,
    (full, indent: string, defaultPart: string, list: string, from: string, quote: string, module: string, end: string, offset: number) => {
      const entry = INSTRUMENTED_IMPORTS.find((e) => e.module === module);
      if (!entry || !importStarts.has(offset + indent.length)) return full;
      // `… from "x" with { type: "…" }`: the added code can't go between them.
      if (/^\s*(?:with|assert)\s*\{/.test(source.slice(offset + full.length))) return full;
      const replaced: Array<{ local: string; name: string }> = [];
      const specifiers = list.split(",").map((piece) => {
        const spec = piece.trim();
        const match = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(spec);
        if (!match) return piece; // `type X`, empty, or a shape we don't know
        const name = match[1]!;
        const local = match[2] ?? name;
        if (!entry.names.includes(name) || local.startsWith(IMPORT_MARKER)) return piece;
        if (!valueUses(local, offset, offset + full.length)) return piece;
        replaced.push({ local, name });
        return piece.replace(spec, `${name} as ${IMPORT_MARKER}${local}`);
      });
      if (replaced.length === 0) return full;

      const instrument = `__ezlogs_instrument_${entry.via.replace(/[^A-Za-z0-9]/g, "_")}`;
      const added: string[] = [];
      if (!imported.has(instrument)) {
        imported.add(instrument);
        added.push(`import { __ezlogsInstrument as ${instrument} } from "${PACKAGE_NAME}/${entry.via}";`);
      }
      for (const { local, name } of replaced) {
        added.push(`const ${local} = ${instrument}("${module}#${name}", ${IMPORT_MARKER}${local});`);
      }
      const statement = `${indent}import ${defaultPart}{${specifiers.join(",")}}${from}${quote}${module}${quote}${end}`;
      return `${statement}${end.trim().endsWith(";") ? "" : ";"} ${added.join(" ")}`;
    },
  );
}

// The file's tokens, or null (the file is then left as it is) when the
// tokenizer is unavailable or can't read it.
function tokenize(source: string, filename: string): SucraseToken[] | null {
  const sucraseParse = getSucraseParse();
  if (sucraseParse === null) return null;
  try {
    return sucraseParse(source, /\.(jsx|tsx|js|mjs|cjs)$/i.test(filename), /\.([cm]?ts|tsx)$/i.test(filename), false).tokens;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn(
      `[ezlogs] sucrase parse failed for ${filename}; its library imports are not instrumented. ${e instanceof Error ? e.message : String(e)}`,
    );
    return null;
  }
}

/**
 * "use server" file rewrite. Auto-wraps every exported function-valued
 * symbol from a file-level `"use server"` directive through
 * `captureServerActionExport`, which is a runtime-conditional wrap:
 * functions get instrumented, non-functions pass through.
 *
 * Recognized export shapes (matching the rest of the loader):
 *   export async function NAME(...) { ... }
 *   export function NAME(...) { ... }
 *   export const NAME = <expr>
 *   export let NAME = <expr>
 *   export var NAME = <expr>
 *
 * Re-exports (`export { foo } from "./bar"`) are NOT rewritten — they
 * pass through unchanged. Function-level "use server" directives
 * (where individual functions inside a non-directive file are marked)
 * are also out of scope for v0.1; the file-level directive is the
 * dominant pattern.
 */
function rewriteServerActionFile(source: string): string {
  // Only act on files whose FIRST real statement is a "use server"
  // directive. We do a light prefix scan so files where "use server"
  // appears later (e.g. inside a function body) don't get wrapped.
  if (!hasFileLevelUseServer(source)) return source;

  const detected: string[] = [];
  let rewritten = source;

  // Find all top-level export names. This regex is anchored on the
  // export keyword and only matches the three shapes we know how to
  // rename. Type-only exports (`export type X = ...`, `export interface`)
  // are skipped because the regex requires `function` / `const|let|var`
  // keywords.
  const pattern =
    /(^|\n)\s*export\s+(?:async\s+)?(?:function\s+|const\s+|let\s+|var\s+)([A-Za-z_$][A-Za-z0-9_$]*)/g;
  const names = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const name = match[2]!;
    if (NEVER_WRAP_EXPORTS.has(name)) continue;
    names.add(name);
  }

  if (names.size === 0) return source;

  for (const name of names) {
    const renamed = renameExport(rewritten, name);
    if (renamed.changed) {
      detected.push(name);
      rewritten = renamed.source;
    }
  }

  if (detected.length === 0) return source;

  const wrapperBlock = [
    "",
    "// --- ezlogs-nextjs auto-wrap server action (build-time) ---",
    `import { captureServerActionExport as __ezlogs_capture_sa } from "${PACKAGE_NAME}";`,
    // Each export stays an exported async function: Next's Server Actions transform makes a client
    // reference only for exported functions, so `export const x = wrap(...)` left a component that
    // imports the action with "x is not a function" (or an id the server could not find).
    ...detected.flatMap((name) => [
      `const __ezlogs_sa_${name} = __ezlogs_capture_sa(${ALREADY_WRAPPED_MARKER}${name}, ${JSON.stringify(name)});`,
      `export async function ${name}(...args) { return __ezlogs_sa_${name}(...args); }`,
    ]),
    "// --- end ezlogs-nextjs auto-wrap server action ---",
    "",
  ].join("\n");

  return rewritten + wrapperBlock;
}

// Sucrase token type constants we rely on. Sourced directly from
// sucrase/dist/parser/tokenizer/types.js — kept here as named
// constants so the transform reads cleanly. If sucrase renumbers
// these in a future release the build catches it (the parser tests
// would fail).
const TT_NAME = 5632;
const TT_STRING = 4608;
const TT_FUNCTION = 73232;
const TT_BRACE_L = 9728;
const TT_BRACE_R = 11264;
const TT_PAREN_L = 13824;
const TT_PAREN_R = 14336;
const TT_SEMI = 16384;
const TT_EQ = 29728;
const TT_ARROW = 22528;
const TT_CONST = 80912;
const TT_LET = 79888;
const TT_VAR = 78864;
const TT_IMPORT = 90640;

const INLINE_HELPER_NAME = "__ezlogs_run_inline_server_action";

interface SucraseToken {
  type: number;
  start: number;
  end: number;
  scopeDepth: number;
  /** True for tokens in type positions (annotations, `import type`, generics). */
  isType?: boolean;
}

interface SucraseScope {
  startTokenIndex: number;
  endTokenIndex: number;
  isFunctionScope: boolean;
}

interface SucraseParseResult {
  tokens: SucraseToken[];
  scopes: SucraseScope[];
}

/**
 * Rewrite inline `"use server"` actions inside RSC components
 * (page/layout/etc.) so each one runs through
 * `__ezlogs_run_inline_server_action`. We KEEP the original function
 * declaration AND the literal `"use server"` directive as the first
 * inner statement — both are required for SWC's Server Reference
 * registration to pick up the symbol. Only the statements AFTER the
 * directive are wrapped:
 *
 *   async function deletePost(formData) {
 *     "use server"
 *     ...body...
 *   }
 *     ↓
 *   async function deletePost(formData) {
 *     "use server"
 *     return await __ezlogs_run_inline_server_action(deletePost, async () => {
 *       ...body...
 *     })
 *   }
 *
 * Three function shapes are recognized — the only shapes inline
 * actions actually take in the wild:
 *
 *   async function NAME(args)            { "use server"; ... }
 *   const NAME = async (args)            => { "use server"; ... }
 *   const NAME = async function NAME?(args) { "use server"; ... }
 *
 * Files with no `"use server"` substring fast-path out unchanged.
 * Any sucrase parse error returns the source unchanged with a
 * `console.warn` — never break the user's build.
 */
export function rewriteInlineServerActions(
  source: string,
  filename: string,
): string {
  // Fast path 1: no directive substring anywhere → nothing to do.
  if (!source.includes("use server")) return source;

  // Fast path 2: already transformed (e.g. a re-evaluation in dev).
  if (source.includes(INLINE_HELPER_NAME)) return source;

  // Fast path 3: sucrase parser unavailable (deep-import path moved,
  // package not installed). `getSucraseParse` warns once on first
  // failed resolution; we just return source unchanged here.
  const sucraseParse = getSucraseParse();
  if (sucraseParse === null) return source;

  let parsed: SucraseParseResult;
  try {
    const isJSX = /\.(jsx|tsx)$/i.test(filename);
    const isTS = /\.(ts|tsx)$/i.test(filename);
    parsed = sucraseParse(source, isJSX, isTS, false) as SucraseParseResult;
  } catch (e) {
    // Fail-open: parse error means we leave the source untouched.
    // The user's build still works; that one inline action just
    // isn't captured. Same fallback as today.
    const message = e instanceof Error ? e.message : String(e);
    // eslint-disable-next-line no-console
    console.warn(
      `[ezlogs] sucrase parse failed for ${filename}; leaving source unchanged. ${message}`,
    );
    return source;
  }

  const { tokens, scopes } = parsed;
  const patches: Array<{
    bodyContentStart: number;
    bodyContentEnd: number;
    name: string;
    bodyText: string;
  }> = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.type !== TT_STRING) continue;

    const slice = source.slice(tok.start, tok.end);
    if (slice !== '"use server"' && slice !== "'use server'") continue;

    // The directive must be the first statement in a function body —
    // i.e. the previous token is `{` and that brace opens a scope.
    const prev = tokens[i - 1];
    if (!prev || prev.type !== TT_BRACE_L) continue;
    const braceLIdx = i - 1;

    // Find the scope whose startTokenIndex == braceLIdx. That scope's
    // endTokenIndex - 1 is the matching `}` (sucrase's endTokenIndex
    // is exclusive).
    const scope = scopes.find((s) => s.startTokenIndex === braceLIdx);
    if (!scope) continue;
    const braceRIdx = scope.endTokenIndex - 1;
    const braceR = tokens[braceRIdx];
    if (!braceR || braceR.type !== TT_BRACE_R) continue;

    // Walk back from `{` to identify the function shape and capture
    // the action's name (used as the runtime identifier).
    const shape = identifyFunctionShape(tokens, braceLIdx, source);
    if (!shape) continue;

    // The directive's tail end: prefer the trailing semi if present,
    // otherwise the directive token's `end`.
    const next = tokens[i + 1];
    const directiveEnd =
      next && next.type === TT_SEMI ? next.end : tok.end;

    // Capture the body text AFTER the directive and BEFORE the
    // closing brace. We preserve it verbatim — it goes inside the
    // wrap's arrow callback unchanged.
    const bodyContentStart = directiveEnd;
    const bodyContentEnd = braceR.start;
    const bodyText = source.slice(bodyContentStart, bodyContentEnd);

    // Skip empty bodies — nothing to wrap.
    if (bodyText.trim().length === 0) continue;

    // An anonymous action is named by the function its body calls first (`await signOut(…)` → "signOut"); one
    // that calls nothing nameable stays as it is (not captured, as before), never a made-up name.
    const name = shape.anonymous ? calledName(bodyText) : shape.name;
    if (!name) continue;

    patches.push({
      bodyContentStart,
      bodyContentEnd,
      name,
      bodyText,
    });
  }

  if (patches.length === 0) return source;

  // Apply patches RIGHT-TO-LEFT so earlier offsets stay valid.
  patches.sort((a, b) => b.bodyContentStart - a.bodyContentStart);

  let out = source;
  for (const patch of patches) {
    // Embed the action name as a string literal at build time. We
    // can't rely on `patch.name`'s `.name` property at runtime —
    // SWC's Server Reference registration replaces the function
    // value with a wrapped reference whose `.name` is `""` or an
    // internal `$$ACTION_*` identifier. The literal string captured
    // from the AST is the only stable source of the original name.
    const nameLiteral = JSON.stringify(patch.name);
    const replacement = `\nreturn await ${INLINE_HELPER_NAME}(${nameLiteral}, async () => {${patch.bodyText}});\n`;
    out =
      out.slice(0, patch.bodyContentStart) +
      replacement +
      out.slice(patch.bodyContentEnd);
  }

  // Prepend the import. Idempotency check at the top of the function
  // already guarded against double-prepending.
  return `import { ${INLINE_HELPER_NAME} } from "${PACKAGE_NAME}";\n${out}`;
}

/**
 * The function an anonymous inline action's body calls first, as its name: `await signOut({ … })` → "signOut",
 * `return db.post.delete(…)` → "delete", `await deletePost(id)` → "deletePost". null when the first statement is no
 * call. Exported for tests.
 */
export function calledName(body: string): string | null {
  const m = body
    .replace(/^\s*;?\s*/, "")
    .match(/^(?:return\s+)?(?:await\s+)?((?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*)\s*\(/);
  if (!m) return null;
  const last = m[1]!.split(".").pop()!.trim();
  return /^[A-Za-z_$][\w$]{0,63}$/.test(last) ? last : null;
}

/**
 * Walk backward from the function body's `{` token to identify the
 * function shape and extract the action name. Recognized shapes:
 *
 *   async function NAME(...) { ... }            -> name: NAME
 *   const NAME = async (...) => { ... }         -> name: NAME
 *   const NAME = async function NAME?(...) { ... } -> name: NAME (LHS)
 *
 * Returns null when none of the three shapes match. Defensive — any
 * unexpected token sequence falls through to "skip this candidate".
 */
function identifyFunctionShape(
  tokens: SucraseToken[],
  braceLIdx: number,
  source: string,
): { name: string; anonymous?: boolean } | null {
  // The token immediately before `{` is either `=>` (arrow) or `)`
  // (named function or function expression).
  const beforeBrace = tokens[braceLIdx - 1];
  if (!beforeBrace) return null;

  if (beforeBrace.type === TT_ARROW) {
    // Arrow form: walk back past TS return type annotation (if any),
    // past the matching `(...args)`, past optional `async`, then past
    // `=` to the `const NAME` LHS.
    let cursor = braceLIdx - 2; // skip the `=>`
    cursor = skipReturnTypeAnnotation(tokens, cursor);
    cursor = skipMatchingParens(tokens, cursor);
    if (cursor < 0) return null;
    // Optional `async` keyword.
    const maybeAsync = tokens[cursor];
    if (maybeAsync && maybeAsync.type === TT_NAME) {
      const asyncSlice = source.slice(maybeAsync.start, maybeAsync.end);
      if (asyncSlice === "async") cursor -= 1;
    }
    // No `=`: an anonymous arrow (`<form action={async () => { "use server"; … }}>`), named by the caller from what
    // its body calls (calledName), or left alone.
    if (!tokens[cursor] || tokens[cursor]!.type !== TT_EQ) return { name: "", anonymous: true };
    cursor -= 1;
    // Expect identifier (the const name).
    const nameTok = tokens[cursor];
    if (!nameTok || nameTok.type !== TT_NAME) return null;
    cursor -= 1;
    // Expect `const` / `let` / `var`.
    const declTok = tokens[cursor];
    if (
      !declTok ||
      (declTok.type !== TT_CONST &&
        declTok.type !== TT_LET &&
        declTok.type !== TT_VAR)
    ) {
      return null;
    }
    return { name: source.slice(nameTok.start, nameTok.end) };
  }

  // Otherwise the token before `{` is either `)` (no return type) or
  // the last token of a TS return-type annotation (`...> {`,
  // `string {`, etc.). Walk back to the matching `)`.
  let parenRIdx = braceLIdx - 1;
  while (parenRIdx >= 0 && tokens[parenRIdx]!.type !== TT_PAREN_R) {
    // Conservative bound: if we cross another brace we're not in a
    // function-shaped sequence, bail.
    if (
      tokens[parenRIdx]!.type === TT_BRACE_L ||
      tokens[parenRIdx]!.type === TT_BRACE_R ||
      tokens[parenRIdx]!.type === TT_ARROW
    ) {
      return null;
    }
    parenRIdx -= 1;
  }
  if (parenRIdx < 0) return null;

  if (tokens[parenRIdx]!.type === TT_PAREN_R) {
    // Named function or function expression. Walk back through
    // (params), optional name, `function`, then check what's before.
    let cursor = skipMatchingParens(tokens, parenRIdx);
    if (cursor < 0) return null;
    // Optional function name (identifier).
    let nameTok: SucraseToken | undefined;
    const maybeName = tokens[cursor];
    if (maybeName && maybeName.type === TT_NAME) {
      // Could be the function name or the `async` keyword followed
      // by `function`. Distinguish by what's before.
      const slice = source.slice(maybeName.start, maybeName.end);
      if (slice !== "async") {
        nameTok = maybeName;
        cursor -= 1;
      }
    }
    // Expect `function`.
    if (!tokens[cursor] || tokens[cursor]!.type !== TT_FUNCTION) return null;
    cursor -= 1;
    // Optional `async` (which tokenizes as a name).
    const beforeFn = tokens[cursor];
    if (beforeFn && beforeFn.type === TT_NAME) {
      const slice = source.slice(beforeFn.start, beforeFn.end);
      if (slice === "async") cursor -= 1;
    }
    // Two cases:
    //   1. Named function declaration: prior token is `export` or
    //      whatever — the function has its own name, use it.
    //   2. Function expression assigned to a const: prior chain is
    //      `... = async function ...`. Walk back further to find
    //      `const NAME =`.
    if (nameTok && tokens[cursor] && tokens[cursor]!.type !== TT_EQ) {
      return { name: source.slice(nameTok.start, nameTok.end) };
    }
    // Function expression: expect `=`.
    if (!tokens[cursor] || tokens[cursor]!.type !== TT_EQ) {
      // A function expression with no LHS: its own name, else anonymous (named from what it calls).
      return nameTok
        ? { name: source.slice(nameTok.start, nameTok.end) }
        : { name: "", anonymous: true };
    }
    cursor -= 1;
    const constNameTok = tokens[cursor];
    if (!constNameTok || constNameTok.type !== TT_NAME) return null;
    return { name: source.slice(constNameTok.start, constNameTok.end) };
  }

  return null;
}

/**
 * If the token at `idx` ends a TypeScript return-type annotation
 * (`: SomeType`), walk back over it and return the index of the token
 * right before the `:`. Otherwise returns `idx` unchanged.
 *
 * The annotation starts with `:` and runs until we hit the function
 * params' closing `)` (ascending paren-depth back to zero from where
 * we are). Conservative — we don't try to parse the type, just skip
 * tokens until we balance back to where a return type couldn't be.
 */
function skipReturnTypeAnnotation(
  tokens: SucraseToken[],
  idx: number,
): number {
  // We're looking for `): RetType {` shape — when called from arrow
  // form, idx points at the token before `=>`. The token at idx is
  // either `)` (no return type) or the last token of the return type.
  // If the next-following sequence is `<TYPE>: ... )` we need to skip.
  // Simplest robust heuristic: scan back collecting tokens until we
  // hit a `)` that closes the params. If we encounter a `:` along the
  // way at the right depth, treat everything from `:` up to (but not
  // including) the original idx as the return type.
  if (idx < 0) return idx;
  // Quick path: if tokens[idx] is `)`, there's no annotation.
  if (tokens[idx] && tokens[idx]!.type === TT_PAREN_R) return idx;

  let depth = 0;
  for (let j = idx; j >= 0; j--) {
    const t = tokens[j]!;
    if (t.type === TT_PAREN_R) depth += 1;
    else if (t.type === TT_PAREN_L) {
      depth -= 1;
      if (depth < 0) return idx; // unbalanced — bail
    } else if (
      t.type === 17408 /* colon */ &&
      depth === 0
    ) {
      // Found the return-type colon. Step before it.
      return j - 1;
    }
  }
  return idx;
}

/**
 * Walk back from `idx` (which must point at a `)`) to the matching
 * `(`, returning the index of the token BEFORE the `(`. Returns -1
 * when unbalanced.
 */
function skipMatchingParens(tokens: SucraseToken[], idx: number): number {
  if (idx < 0 || !tokens[idx] || tokens[idx]!.type !== TT_PAREN_R) return -1;
  let depth = 0;
  for (let j = idx; j >= 0; j--) {
    const t = tokens[j]!;
    if (t.type === TT_PAREN_R) depth += 1;
    else if (t.type === TT_PAREN_L) {
      depth -= 1;
      if (depth === 0) return j - 1;
    }
  }
  return -1;
}

/**
 * Detect a file-level "use server" directive: the first non-comment,
 * non-whitespace statement of the file must be the literal string
 * "use server" (single or double quotes), terminated by a semicolon
 * or newline. Cheap to compute — we don't need a full parser, just to
 * peek at the file head.
 */
function hasFileLevelUseServer(source: string): boolean {
  return hasFileLevelDirective(source, "use server");
}

function hasFileLevelDirective(source: string, directive: "use server" | "use client"): boolean {
  // Strip leading whitespace + line/block comments greedily.
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source.charCodeAt(i);
    // whitespace (and a byte-order mark)
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d || ch === 0xfeff) {
      i += 1;
      continue;
    }
    // // line comment
    if (ch === 0x2f && source.charCodeAt(i + 1) === 0x2f) {
      const eol = source.indexOf("\n", i);
      if (eol === -1) return false;
      i = eol + 1;
      continue;
    }
    // /* block comment */
    if (ch === 0x2f && source.charCodeAt(i + 1) === 0x2a) {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    break;
  }
  // We're at the first real character. Must be a quote starting a
  // directive prologue.
  const head = source.slice(i, i + directive.length + 2);
  return head === `"${directive}"` || head === `'${directive}'`;
}

/**
 * Root middleware rewrite. Handles every shape Next.js accepts for the
 * top-level `middleware.ts` export:
 *
 *   export default function middleware(req) { ... }
 *   export default async function middleware(req) { ... }
 *   export default (req) => { ... }
 *   export function middleware(req) { ... }
 *   export async function middleware(req) { ... }
 *   export const middleware = (req) => { ... }
 *
 * The `export const config = { matcher: ... }` named export is left
 * untouched so Next still picks up the matcher metadata.
 */
function rewriteMiddleware(source: string, name: "middleware" | "proxy" = "middleware"): string {
  const namedRenamed = renameExport(source, name);
  if (namedRenamed.changed) {
    const wrapperBlock = [
      "",
      "// --- ezlogs-nextjs auto-wrap middleware (build-time) ---",
      `import { withMiddlewareCapture as __ezlogs_with_mw } from "${PACKAGE_NAME}";`,
      `export const ${name} = __ezlogs_with_mw(${ALREADY_WRAPPED_MARKER}${name});`,
      "// --- end ezlogs-nextjs auto-wrap middleware ---",
      "",
    ].join("\n");
    return namedRenamed.source + wrapperBlock;
  }

  const defaultRenamed = renameDefaultExport(source);
  if (defaultRenamed.changed) {
    const wrapperBlock = [
      "",
      "// --- ezlogs-nextjs auto-wrap middleware (build-time) ---",
      `import { withMiddlewareCapture as __ezlogs_with_mw } from "${PACKAGE_NAME}";`,
      `export default __ezlogs_with_mw(${ALREADY_WRAPPED_MARKER}default);`,
      "// --- end ezlogs-nextjs auto-wrap middleware ---",
      "",
    ].join("\n");
    return defaultRenamed.source + wrapperBlock;
  }

  return source;
}

// A file of a Next.js app: a folder above it holds a next.config. Not the working directory, which is the
// monorepo's root when the command ran from there (`next dev apps/web`).
// shortcut: a sibling Next.js app's file counts as inside; refine when a monorepo reports one.
function insideAnApp(resourcePath: string): boolean {
  for (let dir = dirname(resourcePath); ; dir = dirname(dir)) {
    if (hasNextConfig(dir)) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** `<root>/<name>.<ext>` or `<root>/src/<name>.<ext>` (Next's only middleware / proxy locations). */
// Next's own middleware / proxy: at the project root or under src/. The root is the one given, or,
// when the command ran from elsewhere (`next dev apps/web` from a monorepo's root), the directory that
// holds the app's next.config.
function isRootEntryFile(resourcePath: string, root: string, name: "middleware" | "proxy"): boolean {
  if (!new RegExp(`^${name}\\.[cm]?[jt]sx?$`).test(basename(resourcePath))) return false;
  const rel = relative(root, resourcePath).split(sep).join("/");
  if (new RegExp(`^(?:src/)?${name}\\.[cm]?[jt]sx?$`).test(rel)) return true;
  const dir = dirname(resourcePath);
  return hasNextConfig(dir) || (basename(dir) === "src" && hasNextConfig(dirname(dir)));
}

const NEXT_CONFIG_FILES = ["next.config.js", "next.config.mjs", "next.config.cjs", "next.config.ts", "next.config.mts"];
const nextConfigDirs = new Map<string, boolean>();
function hasNextConfig(dir: string): boolean {
  let found = nextConfigDirs.get(dir);
  if (found === undefined) {
    found = NEXT_CONFIG_FILES.some((file) => existsSync(join(dir, file)));
    nextConfigDirs.set(dir, found);
  }
  return found;
}

function rewritePagesApi(source: string, routeModulePath: string): string {
  // We rewrite `export default <expr>` so the original default is
  // accessible as a renamed local variable. Then append the wrapped
  // default export.
  const renamed = renameDefaultExport(source);
  if (!renamed.changed) {
    // Pages Router file without a recognized default export shape —
    // pass through.
    return source;
  }

  const meta = JSON.stringify({ routeModulePath });
  const wrapperBlock = [
    "",
    "// --- ezlogs-nextjs auto-wrap (build-time) ---",
    `import { capturePagesApi as __ezlogs_capture_pages } from "${PACKAGE_NAME}";`,
    `const __ezlogs_meta = ${meta};`,
    `export default typeof ${ALREADY_WRAPPED_MARKER}default === "function"`,
    `  ? __ezlogs_capture_pages(${ALREADY_WRAPPED_MARKER}default, __ezlogs_meta)`,
    `  : ${ALREADY_WRAPPED_MARKER}default;`,
    "// --- end ezlogs-nextjs auto-wrap ---",
    "",
  ].join("\n");

  return renamed.source + wrapperBlock;
}

interface RenameResult {
  source: string;
  changed: boolean;
}

/**
 * Rename a top-level named export so the original declaration is
 * accessible as `__ezlogs_orig_<NAME>`. Handles three shapes:
 *
 *   export async function NAME(...)  -> async function __ezlogs_orig_NAME(...)
 *   export function NAME(...)        -> function __ezlogs_orig_NAME(...)
 *   export const NAME = ...           -> const __ezlogs_orig_NAME = ...
 *
 * Multi-shape support means TypeScript files with type annotations
 * (`export const POST: RouteHandler = ...`) work too, since the regex
 * only touches the keyword + name and leaves the rest alone.
 */
function renameExport(source: string, name: string): RenameResult {
  // Word-boundary anchored — we don't want `GET` matching inside
  // `GETTER` or some other identifier.
  // The name ends where no identifier character follows (`\\b` also stops before `$` or `é`: `GET$`).
  const end = "(?![\\p{L}\\p{N}_$\\u200C\\u200D])";
  const patterns: Array<RegExp> = [
    // `export async function NAME(` / `export async function* NAME(`
    new RegExp(`(^|\\s)export\\s+async\\s+function\\s*\\*?\\s*${name}${end}`, "mu"),
    // `export function NAME(`
    new RegExp(`(^|\\s)export\\s+function\\s*\\*?\\s*${name}${end}`, "mu"),
    // `export const NAME =` / `export let NAME =` / `export var NAME =`
    new RegExp(`(^|\\s)export\\s+(const|let|var)\\s+${name}${end}`, "mu"),
  ];

  // Only a real declaration counts, never one inside a comment or a string
  // (`// export async function GET(...)` above the real one, a JSDoc example):
  // rewriting that would leave the real export in place next to ours and break
  // the build. More than one real match: leave the file as is (not captured,
  // never broken).
  const skipped = nonCodeRanges(source);
  for (const pattern of patterns) {
    const global = new RegExp(pattern.source, `${pattern.flags}g`);
    const real = [...source.matchAll(global)].filter((m) => {
      const at = m.index! + (m[1] ?? "").length; // where `export` starts
      return !skipped.some(([from, to]) => at >= from && at < to);
    });
    if (real.length === 0) continue;
    if (real.length > 1) return { source, changed: false };
    const match = real[0]!;
    // `export const GET = a, POST = b`: dropping `export` would unexport POST too. Leave the file as is.
    if (pattern === patterns[2] && declaresMoreThanOne(source, match.index! + match[0].length)) {
      return { source, changed: false };
    }
    const lead = match[1] ?? "";
    // Strip the leading `export` keyword and rename the identifier.
    // Preserves leading whitespace so source positions are stable.
    const rest = match[0]
      .slice(lead.length)
      .replace(/^\s*export\s+/, "")
      .replace(new RegExp(`(?<![\\p{L}\\p{N}_$])${name}${end}`, "u"), `${ALREADY_WRAPPED_MARKER}${name}`);
    const at = match.index!;
    return { source: `${source.slice(0, at)}${lead}${rest}${source.slice(at + match[0].length)}`, changed: true };
  }

  return { source, changed: false };
}

/**
 * [start, end) ranges of `source` that are comments, string / template text or
 * regex literals, where a keyword (or a quote) is not code. A small scanner:
 * `//` and block comments, quotes, template literals with `${…}` code inside
 * (nested braces counted), and a `/` where an expression starts (after an
 * operator, `(`, `,`, `return`, …) read as a regex literal up to its closing `/`
 * on the same line, so a quote or backtick in a regex (`/'/`, `` /`/ ``) never
 * hides the code after it.
 */
function nonCodeRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const templateDepths: number[] = []; // brace depth at which each open `${` resumes its template
  let depth = 0;
  let i = 0;
  const n = source.length;
  const readTemplate = (from: number): number => {
    // from: just after the opening backtick or a closing `}` of `${…}`
    let j = from;
    while (j < n) {
      const c = source[j]!;
      if (c === "\\") { j += 2; continue; }
      if (c === "`") { ranges.push([from, j + 1]); return j + 1; }
      if (c === "$" && source[j + 1] === "{") { ranges.push([from, j]); templateDepths.push(depth); depth++; return j + 2; }
      j++;
    }
    ranges.push([from, n]);
    return n;
  };
  while (i < n) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const to = end === -1 ? n : end;
      ranges.push([i, to]);
      i = to;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const to = end === -1 ? n : end + 2;
      ranges.push([i, to]);
      i = to;
    } else if (c === "/" && regexMayStart(source, i)) {
      const end = regexEnd(source, i);
      if (end === -1) {
        i++; // no closing `/` on the line: a division after all
      } else {
        ranges.push([i, end]);
        i = end;
      }
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && source[j] !== c && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
      ranges.push([i, Math.min(j + 1, n)]);
      i = j + 1;
    } else if (c === "`") {
      i = readTemplate(i + 1);
    } else if (c === "{") {
      depth++;
      i++;
    } else if (c === "}") {
      depth--;
      if (templateDepths.length > 0 && depth === templateDepths[templateDepths.length - 1]) {
        templateDepths.pop();
        i = readTemplate(i + 1);
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  return ranges;
}

// Not `<` / `>` (a JSX tag's `</p>`), and `+` / `-` only when not doubled (`i++ / 2` divides).
const REGEX_AFTER_CHARS = new Set([..."(,=:[!&|?{};+-*%~^"]);
const REGEX_AFTER_WORDS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await"]);

/** True when a `/` at `at` (not `//` or a block comment) starts a regex literal rather than a division. */
function regexMayStart(source: string, at: number): boolean {
  let j = at - 1;
  while (j >= 0 && /\s/.test(source[j]!)) j--;
  if (j < 0) return true;
  const p = source[j]!;
  if ((p === "+" || p === "-") && source[j - 1] === p) return false;
  if (REGEX_AFTER_CHARS.has(p)) return true;
  if (!/[A-Za-z_$]/.test(p)) return false;
  let k = j;
  while (k >= 0 && /[A-Za-z0-9_$]/.test(source[k]!)) k--;
  return REGEX_AFTER_WORDS.has(source.slice(k + 1, j + 1));
}

/** End (exclusive) of the regex literal starting at `at`, or -1 when no closing `/` on its line. */
function regexEnd(source: string, at: number): number {
  let inClass = false;
  for (let j = at + 1; j < source.length; j++) {
    const c = source[j]!;
    if (c === "\n") return -1;
    if (c === "\\") { j++; continue; }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return j + 1;
  }
  return -1;
}

/**
 * True when the `const|let|var` declaration starting at `from` has a
 * second declarator (`= a, POST = b`): a comma outside any bracket,
 * string or comment, followed by `NAME =` or `NAME:`, before the
 * statement ends. The statement ends at a
 * top-level `;` or at a line break followed by another top-level
 * statement keyword. Errs toward true (the caller then leaves the file
 * untouched: not captured, never broken).
 */
const TT_JSX_TEXT = 56320; // sucrase TokenType.jsxText

/**
 * True when the `const|let|var` declaration whose name ends at `from`
 * may declare a second name (`= a, POST = b`, `= a, { POST } = b`,
 * `= x, y`): a comma outside every bracket, read from the file's tokens
 * (strings, regex literals, comments, JSX text and type-only syntax
 * such as `Handler<A, B>` never count), before the next top-level `;`.
 * Without semicolons that scan runs on to the end of the file, so a
 * later top-level `const a = 1, b = 2` also answers true. True also when
 * the file can't be tokenized. The caller then leaves the file untouched:
 * not captured, never an export lost.
 */
function declaresMoreThanOne(source: string, from: number): boolean {
  const sucraseParse = getSucraseParse();
  if (sucraseParse === null) return true;
  let tokens: SucraseToken[];
  try {
    tokens = sucraseParse(source, false, true, false).tokens;
  } catch {
    try {
      tokens = sucraseParse(source, true, true, false).tokens;
    } catch {
      return true;
    }
  }
  let depth = 0;
  for (const t of tokens) {
    if (t.start < from || t.isType || t.type === TT_JSX_TEXT) continue;
    const text = source.slice(t.start, t.end);
    if (text === "(" || text === "[" || text === "{" || text === "${") depth++;
    else if (text === ")" || text === "]" || text === "}") depth--;
    else if (depth === 0 && text === ",") return true;
    else if (depth === 0 && text === ";") return false;
  }
  return false;
}

/**
 * Rename `export default <expr>` so the original is accessible as
 * `__ezlogs_orig_default`. Handles three shapes:
 *
 *   export default async function NAME(...) ...
 *   export default function NAME(...) ...
 *   export default <expression>
 */
function renameDefaultExport(source: string): RenameResult {
  // Shape 1+2: `export default [async] function [NAME](`
  // Convert to a const so the wrapped reference at the bottom of the
  // file resolves cleanly regardless of whether NAME exists.
  const fnDefault = source.match(
    /(^|\n)\s*export\s+default\s+(async\s+)?function\s*([A-Za-z_$][A-Za-z0-9_$]*)?\s*\(/,
  );
  if (fnDefault) {
    const replaced = source.replace(
      /(^|\n)(\s*)export\s+default\s+(async\s+)?function\s*([A-Za-z_$][A-Za-z0-9_$]*)?\s*/,
      (_full, lead, ws, asyncKw = "", _name) => {
        return `${lead}${ws}const ${ALREADY_WRAPPED_MARKER}default = ${asyncKw}function `;
      },
    );
    return { source: replaced, changed: true };
  }

  // Shape 3: `export default <expression>`. The expression can be a
  // call, identifier, arrow function, etc. We rewrite to a const.
  const exprDefault = source.match(/(^|\n)\s*export\s+default\s+/);
  if (exprDefault) {
    const replaced = source.replace(
      /(^|\n)(\s*)export\s+default\s+/,
      (_full, lead, ws) => `${lead}${ws}const ${ALREADY_WRAPPED_MARKER}default = `,
    );
    return { source: replaced, changed: true };
  }

  return { source, changed: false };
}

function readOptions(ctx: PitchContext): Record<string, unknown> {
  if (typeof ctx.getOptions === "function") return ctx.getOptions();
  if (typeof ctx.query === "string") {
    if (!ctx.query.startsWith("?")) return {};
    try {
      const parsed = new URLSearchParams(ctx.query.slice(1));
      const out: Record<string, unknown> = {};
      parsed.forEach((value, key) => {
        out[key] = value;
      });
      return out;
    } catch {
      return {};
    }
  }
  if (typeof ctx.query === "object" && ctx.query !== null)
    return ctx.query as Record<string, unknown>;
  return {};
}

function computeRouteModulePath(resourcePath: string, kind: string, root: string): string {
  // The route's place in the project, read below its root (and its src/): a build in a container's /app
  // ("/app/app/api/users/route.ts") would otherwise read the container's folder as the route's "app/".
  const rel = relative(root, resourcePath).split(sep).join("/");
  const normalized = rel && !rel.startsWith("../") && rel !== ".." ? `/${rel.replace(/^src\//, "")}` : resourcePath.split(sep).join("/");

  if (kind === "pages-api") {
    const match = normalized.match(/\/pages\/api\/(.+)$/);
    if (match) return stripExt(`pages/api/${match[1]!}`);
    return `pages/api/${stripExt(basename(resourcePath))}`;
  }

  const match = normalized.match(/\/app\/(.+)$/);
  if (match) {
    const trailing = match[1]!.replace(/\/route\.[^/]+$/, "");
    return `app/${trailing}`;
  }
  return "app/route";
}

function stripExt(p: string): string {
  return p.replace(/\.[^/.]+$/, "");
}

function basename(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx >= 0 ? p.slice(idx + 1) : p;
}
