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

import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { INSTRUMENTED_IMPORT_CONTENT } from "./instrumented-imports.js";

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
  const nextConfig = (userConfig ?? {}) as NextConfig;
  const userWebpack = nextConfig.webpack;
  const loaderPath = resolveLoaderPath();

  return {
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
    // Next loads next.config from the project directory.
    turbopack: mergeTurbopackConfig(nextConfig.turbopack, loaderPath, process.cwd()),
  } as NextConfig as T;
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

    // Server Actions live in user-conventional directories: `actions/`,
    // `app/actions/`, `src/actions/`, `src/app/actions/`. We scope the
    // loader to those paths instead of running on every TS file —
    // running on every file caused Turbopack to double-append `.tsx`
    // to imports of unrelated component files (it normalizes paths
    // through the loader's `as` hint, even when the loader returns
    // source unchanged).
    //
    // Files outside these conventional locations that still use
    // `"use server"` will not be auto-wrapped — users with non-standard
    // layouts can fall back to manual `captureServerAction()` or open
    // an issue.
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
    // queue / workflow client, a serve() wrapper, a Supabase factory).
    // The content condition keeps the rule off every other file (a
    // loader chain on unrelated files triggers Turbopack's
    // path-doubling bug, see above), and no `as`: the rewrite only adds
    // plain JS. Files another rule above owns are excluded: those rules
    // run the same import pass themselves.
    ezlogsRules[`**/*.${ext}`] = {
      condition: {
        all: [
          { not: "browser" },
          { content: INSTRUMENTED_IMPORT_CONTENT },
          { not: { path: /(^|[\\/])node_modules[\\/]/ } },
          { not: { any: ownedByOtherRules(wrapProxy) } },
        ],
      },
      loaders: [
        {
          loader: loaderPath,
          options: { kind: "instrumented-imports" },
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

// Server Actions — scoped to the conventional `actions/` directories. Running on every file broke
// Turbopack import resolution (the `as` hint doubled extensions on component imports). The loader
// still skips any file without a top-level "use server" directive. Installed in the server AND the
// client compilation: Next derives an action's id from its exported function's signature in each, so
// a module rewritten on one side only gave the client an id the server did not know ("Server Action
// … was not found"). In the client compilation Next replaces the module with references, so nothing
// of the agent reaches the browser bundle.
function serverActionRules(projectDir: string, extPattern: string, loaderPath: string): WebpackRule[] {
  const actionDirs = ["actions", "src/actions", "app/actions", "src/app/actions"].map((d) => resolve(projectDir, d));
  return [
    {
      test: new RegExp(`\\.(${extPattern})$`),
      include: actionDirs,
      use: [{ loader: loaderPath, options: { kind: "server-action", projectDir } }],
    },
    // Sibling-style actions: app/<route>/actions.ts, src/app/<route>/actions.ts.
    {
      test: new RegExp(`[/\\\\]actions\\.(${extPattern})$`),
      include: [resolve(projectDir, "app"), resolve(projectDir, "src/app")],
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

/** Major version of the `next` the project resolves; 0 when unknown. */
function nextMajorVersion(projectDir: string): number {
  try {
    const req = createRequire(resolve(projectDir, "package.json"));
    const pkg = JSON.parse(readFileSync(req.resolve("next/package.json"), "utf8")) as { version?: string };
    return Number.parseInt(pkg.version ?? "", 10) || 0;
  } catch {
    return 0;
  }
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
    // Only a "use server" module belongs to the Server Action rule; any other server file there (a queue
    // helper importing bullmq) keeps the import pass of the catch-all.
    { all: [{ path: new RegExp(`(^|${sep})actions${sep}`) }, { content: /"use server"|'use server'/ }] },
    { all: [{ path: new RegExp(`(^|${sep})app${sep}(.*${sep})?actions${ext}`) }, { content: /"use server"|'use server'/ }] },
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
