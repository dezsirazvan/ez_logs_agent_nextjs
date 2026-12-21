// withEzlogsConfig — Next.js build-time plugin for zero-touch HTTP capture.
//
// Usage (in next.config.js):
//
//   const { withEzlogsConfig } = require("ezlogs-nextjs/plugin")
//   module.exports = withEzlogsConfig({
//     // your existing Next.js config
//   })
//
// Wraps every App Router route handler (app/**/route.{ts,js,tsx,jsx})
// and every Pages Router API route (pages/api/**/*.{ts,js,tsx,jsx})
// at build time. No per-route opt-in.
//
// Job and database clients (Upstash Workflow / QStash, BullMQ, Inngest,
// Supabase) are instrumented where the app's server code imports them:
// the loader rewrites those named imports (INSTRUMENTED_IMPORTS) in any
// server file, so no wrapper is needed in app code. Not a resolve
// alias: aliasing a package fights Turbopack's resolve graph
// (recursion / browser-bundling / CJS interop across Next versions).

import { join, resolve, sep } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { INSTRUMENTED_IMPORT_CONTENT } from "./instrumented-imports.js";
import { FILE_LEVEL_USE_SERVER } from "./use-server.js";

interface NextConfig {
  webpack?: (
    config: WebpackConfig,
    options: WebpackContext,
  ) => WebpackConfig;
  pageExtensions?: string[];
  turbopack?: TurbopackConfig;
  [key: string]: unknown;
}

interface TurbopackConfig {
  root?: string;
  rules?: Record<string, TurbopackRule | TurbopackRule[]>;
  resolveAlias?: Record<string, string | string[] | Record<string, string>>;
  resolveExtensions?: string[];
  debugIds?: boolean;
  [key: string]: unknown;
}

interface TurbopackRule {
  loaders?: Array<string | { loader: string; options?: Record<string, unknown> }>;
  as?: string;
  type?: string;
  condition?: TurbopackCondition;
}

type TurbopackCondition =
  | string
  | { not: TurbopackCondition }
  | { all: TurbopackCondition[] }
  | { any: TurbopackCondition[] }
  | { path: string | RegExp }
  | { content: RegExp }
  | { query: string | RegExp }
  | { contentType: string | RegExp };

interface WebpackConfig {
  module?: { rules?: WebpackRule[] };
  resolve?: { alias?: Record<string, string | string[]> };
  [key: string]: unknown;
}

interface WebpackRule {
  test?: RegExp | ((path: string) => boolean);
  include?: string | RegExp | Array<string | RegExp> | ((path: string) => boolean);
  exclude?: string | RegExp | Array<string | RegExp> | ((path: string) => boolean);
  use?: WebpackUseEntry | WebpackUseEntry[];
  [key: string]: unknown;
}

type WebpackUseEntry =
  | string
  | { loader: string; options?: Record<string, unknown> };

interface WebpackContext {
  dir: string;
  isServer: boolean;
  dev: boolean;
  buildId: string;
  config: NextConfig;
}

// Next.js's closed set of route-filename conventions. Every file
// matching one of these names under `app/` (or `src/app/`) is
// dispatched by Next's runtime — never imported by sibling code —
// so it's safe to apply the inline-action loader without triggering
// Turbopack's path-doubling bug.
const INLINE_ROUTE_FILENAMES = [
  "page",
  "layout",
  "template",
  "loading",
  "error",
  "default",
  "not-found",
] as const;

/**
 * Generic over the caller's own config type, so the result is exactly
 * what Next.js expects back (`import("next").NextConfig` in a typed
 * `next.config.ts`, or a `checkJs` ESM `next.config.js`) — Next's own
 * `webpack` is `NextJsWebpackConfig | null`, which the narrow shape
 * below must not be asked to accept.
 */
export function withEzlogsConfig<T extends object = NextConfig>(userConfig?: T): T {
  // Next also takes a function of the phase (sync or async) returning the config: wrap what it returns,
  // never the function itself (spreading a function keeps none of the app's settings).
  if (typeof userConfig === "function") {
    const configFor = userConfig as unknown as (...args: unknown[]) => object | Promise<object>;
    return ((...args: unknown[]) => {
      const resolved = configFor(...args);
      // Next awaits whatever the function returns: any thenable counts, as it does for Next.
      return typeof (resolved as { then?: unknown } | null)?.then === "function"
        ? (resolved as Promise<object>).then((config) => withEzlogsConfig(config))
        : withEzlogsConfig(resolved as object);
    }) as unknown as T;
  }
  const nextConfig = (userConfig ?? {}) as NextConfig;
  const userWebpack = nextConfig.webpack;
  const loaderPath = resolveLoaderPath();
  // Next loads next.config from the project directory.
  const projectDir = process.cwd();

  const wrapped = {
    ...nextConfig,
    // Mark the agent as a server-external package so Next.js's webpack
    // doesn't try to bundle it through its own pipeline. The agent
    // imports Node built-ins (`node:crypto`, `node:async_hooks`),
    // and Next's bundler can strip the `node:` prefix on some compile
    // paths (notably the Next-15 instrumentation.ts bundle) — turning
    // `import "node:crypto"` into `import "crypto"`, which then fails
    // to resolve. Treating the agent as a regular Node dependency
    // mirrors what Node's resolver does natively at runtime and works
    // across Next 14, 15, and the App Router / Pages Router splits.
    serverExternalPackages: mergeServerExternalPackages(
      (nextConfig as { serverExternalPackages?: string[] }).serverExternalPackages,
    ),
    webpack(config, options): WebpackConfig {
      const merged = userWebpack ? userWebpack(config, options) : config;
      // Server-side only — capturing client bundles would emit events
      // from the browser, which is out of scope. The one exception is the
      // Server Action rewrite, which both sides must see alike.
      if (!options.isServer) return installClientServerActionLoaders(merged, options);
      return installLoaders(merged, options);
    },
    turbopack: mergeTurbopackConfig(nextConfig.turbopack, loaderPath, projectDir),
  } as NextConfig;
  const { major, minor } = nextVersion(projectDir);
  if (major === 14) return forNext14(wrapped, nextConfig) as T;
  if (major === 15 && minor < 3) return forNext15Early(wrapped, nextConfig, loaderPath, projectDir) as T;
  return wrapped as T;
}

/**
 * Next 15.0 to 15.2 read Turbopack's settings from `experimental.turbo` (the top-level `turbopack` came in
 * 15.3 and is refused before), and their rules have no `condition`. create-next-app sets these versions'
 * dev server to Turbopack, so without this nothing is captured in development. Carried over: the rules
 * that need no condition, or only "not in the browser" (route handlers, Pages API routes and middleware
 * never reach a browser bundle; Server Action files are rewritten on both sides anyway). Left out, as they
 * need a content condition these versions lack: inline "use server" functions in page files and the import
 * pass for job and Supabase clients, in development only (the production build uses webpack).
 */
function forNext15Early(
  wrapped: NextConfig,
  user: NextConfig,
  loaderPath: string,
  projectDir: string,
): NextConfig {
  const { turbopack: _turbopack, ...rest } = wrapped;
  const experimental = (user.experimental ?? {}) as Record<string, unknown>;
  const turbo = (experimental.turbo ?? {}) as TurbopackConfig;
  return {
    ...rest,
    experimental: {
      ...experimental,
      turbo: {
        ...turbo,
        rules: { ...(turbo.rules ?? {}), ...unconditionalRules(mergeTurbopackConfig(undefined, loaderPath, projectDir).rules ?? {}) },
      },
    },
  };
}

// The rules a Turbopack without conditions can take, as they are: none, or "not in the browser" only.
function unconditionalRules(
  rules: Record<string, TurbopackRule | TurbopackRule[]>,
): Record<string, TurbopackRule> {
  const kept: Record<string, TurbopackRule> = {};
  for (const [glob, rule] of Object.entries(rules)) {
    if (Array.isArray(rule)) continue;
    const { condition, ...plain } = rule;
    const serverOnly = condition !== undefined && Object.keys(condition).length === 1 && (condition as { not?: unknown }).not === "browser";
    if (condition === undefined) kept[glob] = plain;
    // Without its condition the rule also reaches browser bundles: the loader is told, so a middleware.*
    // that is not the app's own is left as it is. A route file a client component imports a value from
    // (rare; types are erased) is still rewritten in that browser copy, in these versions' dev server only.
    else if (serverOnly) kept[glob] = { ...plain, loaders: (plain.loaders ?? []).map((l) => (typeof l === "string" ? l : { ...l, options: { ...l.options, browserToo: true } })) };
  }
  return kept;
}

/**
 * Next 14 knows these settings under their earlier names, and refuses the later ones ("Unrecognized
 * key(s)"): the external package list is `experimental.serverComponentsExternalPackages`, there is no
 * top-level `turbopack`, and `instrumentation.ts` runs only with `experimental.instrumentationHook`
 * (on by default from Next 15). Without it `register()` never runs and nothing is captured. An app
 * that set `instrumentationHook` itself keeps its value.
 */
function forNext14(wrapped: NextConfig, user: NextConfig): NextConfig {
  const { serverExternalPackages: _external, turbopack: _turbopack, ...rest } = wrapped;
  const experimental = (user.experimental ?? {}) as Record<string, unknown>;
  return {
    ...rest,
    experimental: {
      ...experimental,
      instrumentationHook: experimental.instrumentationHook ?? true,
      serverComponentsExternalPackages: mergeServerExternalPackages(
        experimental.serverComponentsExternalPackages as string[] | undefined,
      ),
    },
  };
}

function mergeServerExternalPackages(
  user: readonly string[] | undefined,
): string[] {
  const ezlogsPkg = "ezlogs-nextjs";
  if (!user) return [ezlogsPkg];
  if (user.includes(ezlogsPkg)) return [...user];
  return [...user, ezlogsPkg];
}

function mergeTurbopackConfig(
  userTurbopack: TurbopackConfig | undefined,
  loaderPath: string,
  projectDir: string,
): TurbopackConfig {
  const wrapProxy = nextMajorVersion(projectDir) >= 16;
  // Per-extension rules. Turbopack's `as` field is the loader-output's
  // file-type assertion — when set to "*.js" it skips TS parsing on
  // the output, which fails on TypeScript route handlers. The fix:
  // emit one rule per source extension and set `as` to the matching
  // extension so the output re-enters the appropriate compilation
  // pipeline (TS/TSX/JS/JSX).
  const ezlogsRules: Record<string, TurbopackRule | TurbopackRule[]> = {};

  for (const ext of ["ts", "tsx", "js", "jsx"] as const) {
    ezlogsRules[`**/{app,src/app}/**/route.${ext}`] = {
      condition: { not: "browser" },
      loaders: [
        {
          loader: loaderPath,
          options: { kind: "app-route-handler" },
        },
      ],
      as: `*.${ext}`,
    };
    ezlogsRules[`**/{pages,src/pages}/api/**/*.${ext}`] = {
      condition: { not: "browser" },
      loaders: [
        {
          loader: loaderPath,
          options: { kind: "pages-api" },
        },
      ],
      as: `*.${ext}`,
    };
    // Root middleware.ts (or src/middleware.ts). Next supports exactly
    // one middleware file per project, located at the project root or
    // under src/. We auto-wrap so a fresh install seeds correlation_id
    // on every request without the user touching their middleware code.
    ezlogsRules[`**/middleware.${ext}`] = {
      condition: { not: "browser" },
      loaders: [
        {
          loader: loaderPath,
          options: { kind: "middleware", projectDir },
        },
      ],
      as: `*.${ext}`,
    };
    ezlogsRules[`**/src/middleware.${ext}`] = {
      condition: { not: "browser" },
      loaders: [
        {
          loader: loaderPath,
          options: { kind: "middleware", projectDir },
        },
      ],
      as: `*.${ext}`,
    };
    // Next 16 renamed middleware.ts to proxy.ts (export `proxy` or a
    // default). `proxy.ts` is a common helper name, so the loader only
    // rewrites the one at the project root or under src/. No `as`: with
    // it Turbopack names the module `proxy.ts.ts`, Next 16.2 then no
    // longer sees it as the proxy and every request 500s ("must export
    // a function named `middleware`"). The rewrite only appends plain
    // JS, so the file keeps its own TS / JS pipeline. Before Next 16
    // `proxy.ts` is an ordinary user module: left alone.
    if (wrapProxy) {
      ezlogsRules[`**/proxy.${ext}`] = {
        condition: { not: "browser" },
        loaders: [
          {
            loader: loaderPath,
            options: { kind: "proxy", projectDir },
          },
        ],
      };
    }

    // Server Actions in the conventional folders (`actions/`, an
    // `actions.ts` beside a route), by path alone: Next 15.0 to 15.2
    // have no content condition and keep only these. Not a rule on
    // every TS file: a loader chain on unrelated files made Turbopack
    // double-append `.tsx` to their imports. A module of Server Actions
    // anywhere else (a feature folder) is matched by its file-level
    // "use server" in the catch-all below.
    const actionGlobs = [
      `**/{actions,src/actions}/**/*.${ext}`,
      `**/{app,src/app}/**/actions.${ext}`,
      `**/{app,src/app}/**/actions/**/*.${ext}`,
    ];
    for (const glob of actionGlobs) {
      // Both sides, like webpack (serverActionRules): Next derives the action's id from its exported
      // function in each, so a module rewritten on the server only gave the client an id the server did
      // not know. No `as`: with it Turbopack names the module `actions.ts.ts` and cannot parse it (the
      // proxy rule's lesson). The rewrite only appends plain JS, so the file keeps its own pipeline.
      ezlogsRules[glob] = {
        loaders: [
          {
            loader: loaderPath,
            options: { kind: "server-action" },
          },
        ],
      };
    }

    // Inline `"use server"` actions inside RSC route files. Scoping
    // to Next's closed set of route filenames (page/layout/template/
    // loading/error/default/not-found) keeps the glob narrow, AND a
    // content condition restricts the rule to files that actually
    // contain `"use server"`. Without the content gate, Turbopack
    // wires this loader chain onto every `page.tsx` in the project —
    // and the mere presence of a loader chain on `page.tsx` triggers
    // the path-doubling bug (`./page.tsx.tsx`), even when the loader
    // returns its input unchanged. Verified live against
    // nextjs-auth-starter on 2026-05-10: narrow glob alone, and
    // narrow glob + dropping `as`, both still hit the bug. The
    // content condition ducks the bug entirely by skipping rule
    // registration on the affected files.
    //
    // We also OMIT `as: "*.${ext}"` here: the inline-action transform
    // only adds existing syntax (function calls, async/await, an
    // import), so the output doesn't need to re-enter TS compilation.
    for (const inlineFilename of INLINE_ROUTE_FILENAMES) {
      ezlogsRules[`**/{app,src/app}/**/${inlineFilename}.${ext}`] = {
        condition: {
          all: [{ not: "browser" }, { content: /"use server"|'use server'/ }],
        },
        loaders: [
          {
            loader: loaderPath,
            options: { kind: "inline-server-action" },
          },
        ],
      };
    }

    // Any other server file that imports an instrumented library (a
    // queue / workflow client, a serve() wrapper, a Supabase factory),
    // and a module of Server Actions wherever it lives (a feature folder),
    // found by its file-level "use server" (both sides, like the actions
    // folders above; one in an actions folder may match both rules, and
    // either gives the same rewrite: no exclusion by path, which would
    // depend on how Turbopack spells the path). One rule with either condition: Next before 16
    // refuses a list of rules under one glob and runs only one of two
    // rules that match the same file. The loader tells the two apart by
    // the same pattern ("server-file"). The content conditions keep the
    // rule off every other file (a loader chain on unrelated files
    // triggers Turbopack's path-doubling bug, see above), and no `as`:
    // the rewrite only adds plain JS. The import half leaves out files
    // another rule above owns: those rules run the same import pass.
    ezlogsRules[`**/*.${ext}`] = {
      condition: {
        all: [
          { not: { path: /(^|[\\/])node_modules[\\/]/ } },
          {
            any: [
              { content: FILE_LEVEL_USE_SERVER },
              { all: [{ not: "browser" }, { content: INSTRUMENTED_IMPORT_CONTENT }, { not: { any: ownedByOtherRules(wrapProxy) } }] },
            ],
          },
        ],
      },
      loaders: [
        {
          loader: loaderPath,
          options: { kind: "server-file" },
        },
      ],
    };
  }

  return {
    ...userTurbopack,
    rules: {
      ...(userTurbopack?.rules ?? {}),
      ...ezlogsRules,
    },
  };
}

function installLoaders(
  config: WebpackConfig,
  context: WebpackContext,
): WebpackConfig {
  const loaderPath = resolveLoaderPath();
  const projectDir = context.dir;
  const pageExtensions = context.config.pageExtensions ?? ["tsx", "ts", "jsx", "js"];
  const extPattern = pageExtensions.join("|");

  const appDir = resolve(projectDir, "app");
  const srcAppDir = resolve(projectDir, "src/app");
  const pagesDir = resolve(projectDir, "pages");
  const srcPagesDir = resolve(projectDir, "src/pages");

  const newRules: WebpackRule[] = [];

  newRules.push({
    test: new RegExp(`[/\\\\]route\\.(${extPattern})$`),
    include: [appDir, srcAppDir],
    use: [
      {
        loader: loaderPath,
        options: { kind: "app-route-handler", projectDir },
      },
    ],
  });

  newRules.push({
    test: new RegExp(`[/\\\\]pages[/\\\\]api[/\\\\].*\\.(${extPattern})$`),
    include: [pagesDir, srcPagesDir],
    use: [
      {
        loader: loaderPath,
        options: { kind: "pages-api", projectDir },
      },
    ],
  });

  // Root middleware.ts — Next allows exactly one of:
  //   <projectDir>/middleware.{ts,tsx,js,jsx}
  //   <projectDir>/src/middleware.{ts,tsx,js,jsx}
  // Anchor on the project root so we never auto-wrap a file named
  // middleware.ts buried inside node_modules or a subdirectory the
  // user didn't intend.
  newRules.push({
    test: new RegExp(`^${escapeRegex(projectDir)}[/\\\\](src[/\\\\])?middleware\\.(${extPattern})$`),
    use: [
      {
        loader: loaderPath,
        options: { kind: "middleware", projectDir },
      },
    ],
  });

  // Root proxy.ts (Next 16's name for middleware.ts), same anchoring.
  // Before Next 16 `proxy.ts` is an ordinary user module: left alone.
  if (nextMajorVersion(projectDir) >= 16) {
    newRules.push({
      test: new RegExp(`^${escapeRegex(projectDir)}[/\\\\](src[/\\\\])?proxy\\.(${extPattern})$`),
      use: [
        {
          loader: loaderPath,
          options: { kind: "proxy", projectDir },
        },
      ],
    });
  }

  newRules.push(...serverActionRules(projectDir, extPattern, loaderPath));

  // Inline `"use server"` actions inside RSC route files. Anchored on
  // Next's closed set of conventional filenames (page/layout/template/
  // loading/error/default/not-found) so the rule never fires on a
  // file that could be imported by a sibling component.
  newRules.push({
    test: new RegExp(
      `[/\\\\](${INLINE_ROUTE_FILENAMES.join("|")})\\.(${extPattern})$`,
    ),
    include: [appDir, srcAppDir],
    use: [
      {
        loader: loaderPath,
        options: { kind: "inline-server-action", projectDir },
      },
    ],
  });

  // Any other server file that imports an instrumented library. The
  // loader returns other files unchanged at once (a substring check);
  // a file another rule above also matches is rewritten once (the
  // import pass is idempotent and the rule order doesn't matter).
  newRules.push({
    test: new RegExp(`\\.(${extPattern})$`),
    exclude: /[\\/]node_modules[\\/]/,
    use: [
      {
        loader: loaderPath,
        options: { kind: "instrumented-imports", projectDir },
      },
    ],
  });

  const updated: WebpackConfig = { ...config };
  if (!updated.module) updated.module = {};
  if (!updated.module.rules) updated.module.rules = [];
  updated.module.rules = [...updated.module.rules, ...newRules];

  return updated;
}

// Server Actions: every module of the project whose first statement is "use server", wherever it lives
// (actions/ folders, beside a route, feature folders). The loader returns any other file unchanged at
// once (a prefix scan), so webpack runs it on every project file. (Turbopack's rules are scoped by a
// content condition instead: a loader chain on unrelated files breaks its import resolution.) Installed
// in the server AND the client compilation: Next derives an action's id from its exported function's
// signature in each, so a module rewritten on one side only gave the client an id the server did not
// know ("Server Action … was not found"). In the client compilation Next replaces the module with
// references, so nothing of the agent reaches the browser bundle.
function serverActionRules(projectDir: string, extPattern: string, loaderPath: string): WebpackRule[] {
  return [
    {
      test: new RegExp(`\\.(${extPattern})$`),
      // The project's own files: a workspace package's module (pnpm) may not resolve the import the wrap adds.
      include: [projectDir],
      exclude: /[\\/]node_modules[\\/]/,
      use: [{ loader: loaderPath, options: { kind: "server-action", projectDir } }],
    },
  ];
}

// The client compilation gets the Server Action rules only (see serverActionRules).
function installClientServerActionLoaders(config: WebpackConfig, context: WebpackContext): WebpackConfig {
  const extPattern = (context.config.pageExtensions ?? ["tsx", "ts", "jsx", "js"]).join("|");
  const updated = { ...config };
  if (!updated.module) updated.module = {};
  if (!updated.module.rules) updated.module.rules = [];
  updated.module.rules = [...updated.module.rules, ...serverActionRules(context.dir, extPattern, resolveLoaderPath())];
  return updated;
}

function resolveLoaderPath(): string {
  const here =
    typeof __dirname === "string"
      ? __dirname
      : dirname(fileURLToPath(import.meta.url));
  return resolve(here, "loader.cjs");
}

/**
 * Major and minor version of the `next` the project resolves; 0 when unknown. From the project
 * directory first; then from where this package is installed (`next` is its peer, so it sits beside it),
 * for a monorepo whose `next` lives only in the app while the command runs from the repository root.
 */
function nextVersion(projectDir: string): { major: number; minor: number } {
  for (const from of [runningNext(), resolve(projectDir, "package.json"), resolve(resolveLoaderPath(), "..", "package.json")]) {
    if (!from) continue;
    try {
      const pkg = JSON.parse(readFileSync(createRequire(from).resolve("next/package.json"), "utf8")) as { version?: string };
      const [major, minor] = (pkg.version ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0);
      if (major) return { major, minor: minor ?? 0 };
    } catch {
      // not resolvable from here; try the next place
    }
  }
  return { major: 0, minor: 0 };
}

// The `next` that is running this config (its CLI or one of its workers): the exact version, even in a
// workspace whose root has another `next`. A path inside that package, to resolve `next` from.
function runningNext(): string | undefined {
  try {
    const script = realpathSync(process.argv[1] ?? "");
    const at = script.lastIndexOf(`${sep}node_modules${sep}next${sep}`);
    return at === -1 ? undefined : join(script.slice(0, at), "package.json");
  } catch {
    return undefined;
  }
}

function nextMajorVersion(projectDir: string): number {
  return nextVersion(projectDir).major;
}

// The files the Turbopack rules above give to another loader kind
// (each of which runs the import pass too), as path conditions that
// mirror those globs.
function ownedByOtherRules(wrapProxy: boolean): TurbopackCondition[] {
  const sep = "[\\\\/]";
  const ext = "\\.(?:ts|tsx|js|jsx)$";
  const owned: TurbopackCondition[] = [
    { path: new RegExp(`(^|${sep})app${sep}(.*${sep})?route${ext}`) },
    { path: new RegExp(`(^|${sep})pages${sep}api${sep}`) },
    { path: new RegExp(`(^|${sep})middleware${ext}`) },
    // A module of Server Actions, wherever it lives, belongs to a Server Action rule; any other server file
    // (a queue helper in actions/ importing bullmq) keeps the import pass of the catch-all.
    { content: FILE_LEVEL_USE_SERVER },
    {
      all: [
        { path: new RegExp(`(^|${sep})app${sep}(.*${sep})?(${INLINE_ROUTE_FILENAMES.join("|")})${ext}`) },
        { content: /"use server"|'use server'/ },
      ],
    },
  ];
  if (wrapProxy) owned.push({ path: new RegExp(`(^|${sep})proxy${ext}`) });
  return owned;
}

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
