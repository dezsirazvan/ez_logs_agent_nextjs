# Changelog

All notable changes to `ezlogs-nextjs` are documented here.
Earlier releases (0.1.x) were not tracked in a changelog.


## [0.4.42] — 2026-12-26

### Added
- **A filter that found nothing says so.** On a GET with query parameters, inside a route handler or a Pages API
  route, each Prisma `findMany` / `findFirst` / `findUnique` whose `where` compares a field named as one of them
  (`teacherId` is `teacher_id`), with that parameter's own value among what it compared (`?style=Yin` and
  `where: { style: "Yin" }`), is sent as `filtered_reads`: the model, the parameter names and how many records it
  found, never a value, at most 5. A later page (`skip` above 0, a `cursor`), a read that threw, an excluded table,
  `not` / `notIn` / `NOT` send nothing. EZLogs then reads "filtered by style: no yoga classes found" instead of a
  page that worked. App Router pages are not followed (they render outside the request's scope). Same field as
  ez_logs_agent 0.2.51.

## [0.4.41] — 2026-12-24

### Fixed
- **A code in the URL path is masked.** A dynamic segment named `code` or ending in `Code`/`_code`
  (`/join/[code]`, `/i/[inviteCode]`) holds an invite, join, share or referral code; it was sent in the request's
  `path`. It is now `[FILTERED]` there, whatever its word. A harmless one (`countryCode`) only loses its value.

## [0.4.40] — 2026-12-24

### Fixed
- **A secret in the URL path is masked.** A dynamic segment that carries a key or a token
  (`/api/reset/[token]`) was hidden in `request_params` but sent as is in the request's `path`. A route handler's or
  Server Action's path segment is now `[FILTERED]` when a parameter with a secret's name (the built-in list and
  `excludedVariableKeys`) or a name ending in "key" (`botKey`) holds exactly that value; a parameter named as an id
  (`id`, `authorId`) is kept (a signed id, `signedId`, is masked), and so is every other segment. Not yet for pages and page views (no parameter
  names there). Same rule as ez_logs_agent 0.2.47.
- **A Supabase sign-in is proven.** A `signInWithPassword` in a Server Action, or a callback route's
  `exchangeCodeForSession`, named the person through the late Supabase lookup, so the actor hook was never asked
  again and the request carried no `signed_in`: the server could not tell it from someone already signed in. When the
  request came with no Supabase session cookie (`sb-<ref>-auth-token`, chunks too), set one (its response's
  Set-Cookie, or `cookies()`), and the Supabase lookup names a signed-in person, the request is sent as
  `signed_in: true` (route handlers, Pages API routes and Server Actions alike). The session it set is asked about even
  after an earlier lookup in the request found nobody, and proves the sign-in even when an earlier lookup (a job
  enqueued in the action) named the person. A refreshed session came with its cookie, an anonymous sign-in names a
  guest (`is_anonymous`), and an app that names its cookie otherwise never shows one: none counts. Nothing from the
  cookie is sent. The `cookies()` store is read only when the request could be a Supabase sign-in (Supabase capture on, a
  Supabase client made in the request, no session cookie it came with), never on every route.

## [0.4.39] — 2026-12-24

### Fixed
- **Better Auth's email verification link is captured.** `GET /api/auth/verify-email` was skipped with the other
  auth plumbing, the account's row change with it, so a person confirming their email left no trace (a Rails app's
  Devise confirmation and a Supabase app's read "Confirmed email"). It is captured now, its `token` filtered like any
  auth route's; with the server of 2026-12-24 it reads "Confirmed email" when the account's row was saved,
  "Opened email confirmation link" when nothing shows it, and "Email confirmation link didn't work" when refused.
- **A route built in a container keeps its own name.** The route's module was read from the first `/app/` in its
  file's path, so a build in a container's `/app` (`WORKDIR /app`) named every route "app/app/api/…", and the server
  could not match it to its address (a sign-in link read "Viewed auth"). It is read below the project's root now.
  Such an app's titles and record ids now read from its routes, so a kind of action keyed by a route may get a new key.

## [0.4.38] — 2026-12-22

### Fixed
- **Signing in with a provider or a magic link is captured.** Every GET under `/api/auth/*` was skipped as plumbing,
  the links that sign someone in too, so a person signing in with Google or GitHub on Auth.js or Better Auth left no
  trace. Captured now: a provider's link back (`/api/auth/callback/<provider>`, Auth.js's email link included),
  Better Auth's generic OAuth one (`/api/auth/oauth2/callback/<id>`) and its magic link (`/api/auth/magic-link/verify`);
  their `code`, `state` and `token` are filtered like any auth route's. Session polls, CSRF, provider lists, the
  sign-in page and Better Auth's `verify-email` stay skipped.
- **A sign-in by link names who signed in.** An OAuth callback, a magic link or an email link that signs someone in
  is a GET: the agent asked the app's `actorFromRequest` again with the cookies the response set only on a POST, so
  such a link named no one. With the server of 2026-12-23 it reads "Signed in", named (or "Submitted sign-in" when
  nothing shows it worked, as a Rails app's OmniAuth callback does). A GET is now asked again too when it set a cookie named like a session's (`session`,
  `auth`, `token` in its name); a page that sets a locale or a consent cookie costs nothing more, and a HEAD never
  asks again. Same as ez_logs_agent 0.2.46 naming the account a Devise link confirms or unlocks.
- **A post EZLogs kept only part of is written to the app's log.** A 207 (some or all events refused) counted as
  sent with no word anywhere. The first refusal's reason (a rule of EZLogs', never a value from the event) is now
  logged at the first one in a process, then at most once an hour. Refusals with another status were already
  logged. Wire format unchanged. Same as ez_logs_agent 0.2.45.
- **An inline Server Action is captured wherever its component lives.** A server component's
  `<form action={async () => { "use server"; await signOut() }}>` was wrapped only in a route file (`page`,
  `layout`, …); the same action in a component of its own (the Next.js course's `app/ui/dashboard/sidenav.tsx`)
  ran unseen, so a sign-out never reached the activity log. Found by the file's content now, in any of the
  project's server files (Webpack and Turbopack); a file whose functions never open with the directive is left
  as it is, and a workspace package's file is left alone as before.
- **A page that crashed names who opened it.** `onRequestError` runs the app's `actorFromRequest` on the
  request's own cookies, as the middleware's record of the same page load does, so the failed page is that
  person's, not "Nobody named".

## [0.4.37] — 2026-12-21

### Security
- **A one-time code never leaves the app.** A table of one-time codes and links, by a word of its name
  (Better Auth's `verification`, `verification_tokens`, `email_verifications`, `otp_codes`, `magic_links`) or a
  table of codes named for signing in (`login_codes`, `sms_codes`, `two_factor_codes`), is captured without
  its `value`, `code` or `identifier` column, whatever it is called there, by ORM capture (judged by the
  table and the model's name) and by the database triggers (rules version p4: `install-triggers`
  re-attaches every table once). Column names alone missed it: Better Auth keeps the emailed code in `value`
  and a reset token in `identifier`. A business table of codes (`discount_codes`) keeps its `code`.

### Fixed
- **Server Actions kept outside an `actions/` folder were not captured.** A module of Server Actions was
  wrapped only under an `actions/` folder or as an `actions.ts` beside a route, so an app that keeps them in
  feature folders (`src/features/poll/actions.ts`, as an open-source scheduling app does) sent its form
  submissions only as row changes: no request, no person, each in an action of its own. Any file of the app
  whose first statement is `"use server"` is now wrapped, wherever it lives: with webpack on every version,
  and with Turbopack (Next 16's build and dev, Next 15's dev) from Next 15.3 (a content condition). Next 15.0
  to 15.2 on Turbopack, whose rules have no content condition, still wrap only the `actions/` folders in
  development; their production build (webpack) wraps every one. Not wrapped: a module in another package
  of a monorepo (the import the wrap adds may not resolve from there), one whose `"use server"` follows
  another directive. The Node × Next.js test app now submits a form whose action lives in `features/` and
  one whose action lives in `actions/`.

## [0.4.36] — 2026-12-16

### Fixed
- **`install-triggers --print` and `uninstall-triggers --print` printed a line that was not SQL.** Run from
  an app's folder with a `.env` or `.env.local`, their output began with `[ezlogs] Loaded env from .env`,
  and pasting it into an SQL editor (the Supabase one included) failed at `[`. That line now goes to stderr:
  stdout carries only the SQL.

## [0.4.35] — 2026-12-15

### Fixed
- **Next.js 14: captured nothing.** `instrumentation.ts` only runs on Next 14 with
  `experimental.instrumentationHook`, which nothing turned on, so `register()` never ran; and
  `withEzlogsConfig` set Next 15's names for its settings, which Next 14 ignores with a warning
  ("Unrecognized key(s): 'serverExternalPackages', 'turbopack'"). On Next 14 the
  wrapper now sets `experimental.instrumentationHook: true` (an app that set it keeps its value) and lists the
  agent in `experimental.serverComponentsExternalPackages`, keeping the app's own entries. Found by a new test
  that installs the package in a fresh app on each Node and Next.js version and checks what arrives from the
  production build.
- **`next build` no longer fails to find the package's types** in an app whose `tsconfig.json` has
  `"moduleResolution": "node"` (what Next writes when an app has none, and what older apps keep): that setting
  ignores `exports`, so `import { ezlogs } from "ezlogs-nextjs"` failed the type check. The package now also
  names its types at the top level and for every subpath (`typesVersions`).
- **Next.js 15.0 to 15.2: nothing captured with the dev server on Turbopack** (create-next-app's default
  there). Those versions read Turbopack's settings from `experimental.turbo`, refused the top-level
  `turbopack` key, and take no rule conditions. The wrapper now gives them the rules that need no condition
  (route handlers, Pages API routes, middleware, Server Action files) under `experimental.turbo`. Inline
  `"use server"` functions in page files and job or Supabase clients stay uninstrumented in that dev server
  only (they need a content condition); the production build captures them. Also in that dev server only: a
  route file a client component imports a value from is rewritten in the browser copy too.
- **Without a key, nothing is captured or sent.** With `EZLOGS_PROJECT_TOKEN` unset the agent said "not capturing"
  but still captured and posted its events without a key (EZLogs refused and kept none of them). Now, like
  `ez_logs_agent`, it starts nothing: no timer, no patched `fetch`, no trigger reader. Every wrapper (routes,
  Pages API, Server Actions, middleware, render errors, jobs, Inngest) runs the app's code as it is: no actor or
  Supabase session lookup, no extra read before a Supabase update or delete, no correlation (so nothing enqueued
  is stamped), no header added once init ran without a key, nothing kept (the
  buffer no longer fills to its limit and warns every minute). `pageViewRoute` answers 204 without reading the
  body or the session, no audit rows are read or deleted, and the Prisma / postgres.js wrappers add nothing to
  the app's queries. The startup line says the install-triggers triggers, if any, keep writing until removed.
  Removing the key and restarting turns EZLogs off. One exception: middleware on the Edge runtime (Next 14, and
  15 before 15.5) never runs `init`, so it cannot tell a missing key from a present one; it still adds its
  correlation header and may look up the Supabase session on page navigations, as before. Nothing it makes is
  sent.

- **A `next.config` written as a function of the phase** (`(phase) => ({ ... })`, or async) kept none of the
  app's settings once wrapped: `withEzlogsConfig` spread the function as if it were the config. It now wraps
  what the function returns.
- **A file named `middleware.*` that is not the app's middleware** (`lib/api/middleware.ts`) is no longer
  rewritten as Next's middleware (with Turbopack its exported `middleware` function was wrapped); its job and
  Supabase clients are still instrumented. On Next 15.0 to 15.2 with Turbopack, where that rule also reaches
  browser bundles, such a file is left exactly as it is.
- **Monorepos:** with the command run from the repository root (`next dev apps/web`), the app's own
  middleware is recognised by the `next.config` beside it, and the Next.js version is read from the `next`
  that is running (then the project, then beside this package), so a workspace whose root has another
  `next` gets the right settings.

### Documented
- **Next.js 14 with `next dev --turbo`** is not supported: Next 14's Turbopack beta also builds
  `instrumentation.ts` for Edge and fails there on `pg`. `next dev` (webpack, Next 14's default) and the
  production build work.

### Added
- **`npx ezlogs-nextjs uninstall-triggers`** removes what `install-triggers` added: the `ezlogs_audit` triggers
  on every table (a partitioned table's with its partitions' copies), the `ezlogs_audit_log` table and the
  `ezlogs_*` functions. Your tables and rows are untouched, and the schema reads as before the install
  (checked with a schema dump). It runs as one transaction, so it waits at most 100 ms for each table and
  stops at the first one the app keeps busy (the app's queries wait on it only briefly): that table and those
  not reached yet are left as they were (still recording, with the log table and functions), the busy one is
  named, the command exits 1 and running it again carries on. Only triggers that call the install's own functions are dropped. Safe to run again; `--print` shows the SQL. Runs from any copy (`npx ezlogs-nextjs@latest`), since
  it removes every version's objects.
- README: **Turn it off**, now and for good.

## [0.4.34] — 2026-12-14

### Fixed
- **A post is never saved twice.** When EZLogs saved a post but its reply arrived after the agent's 10-second
  timeout (a slow moment on the server), the agent sent the post again and EZLogs kept both copies: the same
  request, job and row changes twice. Each post now carries an id (`batch_id`, a random UUID made with the post),
  the same on every attempt, and EZLogs saves nothing from a copy it already has. Nothing about your app is in it.
  An optional field, the same as `ez_logs_agent` 0.2.40 sends: older servers ignore it.

## [0.4.33] — 2026-12-11

### Added
- **EZLogs sees your deploys.** Each batch carries the running app's version, read once at `init`: the
  `appVersion` option, else `EZLOGS_APP_VERSION`, else the commit your host sets (Vercel production, Render,
  Railway, Heroku, Kamal, Fly, Coolify; never in a preview the host marks). When a new version first arrives, EZLogs knows the app
  was deployed: your AI can ask "what changed since the last deploy?" without giving a time. Nothing personal is
  sent; an app with no version sends none. Same rule as the Rails agent (0.2.39).
## [0.4.32] — 2026-12-08

**After upgrading, run `npx ezlogs-nextjs install-triggers` again** (idempotent, no table lock): the audit
trigger changed. Until you do, it records rows as 0.4.31 did.

### Fixed
- **`betterAuthActor({ auth })`** (`ezlogs-nextjs/actors`): Better Auth apps name the person in one line, a sign-in's new
  session included (it asks `auth.api.getSession` with the request's own headers, `disableRefresh`: reading never
  extends a session in the app's database). Numeric user ids read as text.
- **An anonymous inline Server Action is captured.** `<form action={async () => { "use server"; await signOut() }}>`
  (Auth.js's documented sign-out) was left out: only named inline actions were wrapped. It is now named by the
  function its body calls first ("signOut" reads "Signed out"); one that calls nothing nameable stays as before.
- **NextAuth v4 sign-ins name the person.** `nextAuthActor` read only the cookies Next received, so a sign-in
  (whose session exists only in its response) read "Submitted sign-in" with nobody. When there is no session
  and the request the agent asks about after the handler carries a session cookie, NextAuth's own
  `getServerSession(req, res, options)` form reads it, as `authJsActor` already did for Auth.js v5. Another
  cookie with a malformed escape never costs the person (each cookie is decoded on its own).
- **A job retried by BullMQ keeps one action** across its retries when it carries none of our ids (an id from
  the job's own id and creation time, within the hour); Upstash Workflow and Trigger.dev keep theirs.

### Changed
- **A large value is stored as its size, never copied.** The audit trigger copied every row whole into
  `ezlogs_audit_log` (a 1 MB document twice per update). Now a value over 8 KB is stored as its size
  (`[N bytes, not recorded]`), a row over 16 KB keeps its values under 1 KB (under 128 bytes past 24 KB),
  and one still over 40 KB is a note: the Supabase install's limits. Measured by size, never converted to
  text. A large value that didn't change reads the same on both sides; one changed to the same size says
  `changed`. A transaction records 10 MB of rows one by one (at most 10,000), then counts the rest.
- **The rows waiting in `ezlogs_audit_log` are bounded by size too**, not only by count (500,000): at most
  5% of the database, between 10 and 50 MB, the Supabase install's cap. Past it, the oldest are dropped
  until half of it is left, with one warning. Measured on the rows waiting, never on the table's size on
  disk (a drained backlog leaves that high).
- **postgres.js: a dropped connection can no longer end your process.** A tagged write ran inside
  postgres.js's `sql.begin`, which, when its connection closes under it (a failover, a killed backend),
  throws an uncaught error that ends the Node process and leaves the pool stuck. With postgres.js 3.4+ the
  write now runs on a reserved idle connection: BEGIN, the request's setting and your write sent together,
  then COMMIT, 2 round trips instead of 4; after a lost connection nothing more is sent on it, and your
  query gets postgres.js's own error. When no connection is idle within 50 ms (a busy pool) the write runs
  at once as it would without the agent, recorded without its request (never another's). Results, errors
  and cancellation are as before (a write cancelled before it started is rolled back after it).
- **The test environment sends nothing.** Under `NODE_ENV=test`, `ezlogs.init()` does nothing: a test
  run's records are not the app's activity, and a token present there mixed them with production's. Opt
  in with `captureInTest: true` or `EZLOGS_CAPTURE_IN_TEST=1` (the Rails agent does the same).

## [0.4.31] — 2026-12-07

Safe in any app, of any size: a load test and a full audit of the agent (docs/audits/agent_safety_2026-12.md
in the EZLogs repository). **After upgrading, run `npx ezlogs-nextjs install-triggers` again** (idempotent):
the database part changed. Until you do, database changes are still recorded but not linked to the
request that made them, and the agent says so once at startup.

### Fixed
- **More tables of people keep their names at home.** `install-triggers` sends once the names of rows
  other tables point at, leaving out tables named like people or the accounts they belong to. That list
  now also has the roles a person plays (recipients, invitees, inviters, senders, approvers, reviewers,
  requesters, actors) and parents, the same list as the Supabase install and the EZLogs server.
- **Memory no longer grows under load.** With the database path on, each request read its rows back with
  its own query on the agent's 4-connection pool, even a request that wrote nothing; under steady traffic
  those queries queued without limit and held every request in memory (about 2 GB in three minutes in a
  load test; "JavaScript heap out of memory" within 15 seconds on a 256 MB heap). Now only a request that
  wrote asks for its rows, one query serves many requests (at most 1,000 rows each, bounded in count and
  time, outside any request), and the same load holds steady at about 270 MB.
- **No transaction of ours around your writes.** The `pg` patch used to wrap each statement in a
  transaction of its own (BEGIN, set_config, COMMIT: up to four extra round trips, also on reads) and to
  track your transactions by their SQL, which a `ROLLBACK TO SAVEPOINT` could mislead into committing your
  open transaction early. Now it only appends a comment to the statement
  (`/*ezlogs:<id>:<token>*/`), which the trigger reads once per statement: no extra round trip, your
  transactions and savepoints untouched, writes made by a function (`select my_fn()`) linked too (through
  the sweep, about 5 minutes later, when the function is called from a `SELECT`), and a write of one request
  inside another's transaction on a shared client linked to its own request. The token is random: no
  person's id is in your statements, your database logs or APM spans; only the agent maps it back.
  Left unlinked, as before (recorded as their own action): named prepared statements, cursors and streams,
  `EXECUTE` of a statement prepared in SQL, and an incoming `x-correlation-id` not in the agent's format.
- **The trigger never slows your database.** It no longer takes a subtransaction id per row (more than 64 in
  one transaction slow every session of a Postgres database); a transaction's first 10,000 rows are recorded
  one by one and the rest as one bulk change with its exact count. While `ezlogs_audit_log` is locked
  (VACUUM FULL, an index build) a row is skipped instead of making your write wait (or fail, under a
  `lock_timeout`), with one warning per transaction; autovacuum never truncates the table (that would
  hold its lock).
- **A database restart never stops your app.** The agent's own pool had no `error` listener, so an idle
  connection's error (a restart, a failover) was an uncaught exception.
- **Nothing of ours can fail your app**: `ezlogs.init()` never throws; tagging never fails a query.
- **Bounded everywhere**: request bodies read up to 64 KB, GraphQL answers up to 32 KB (and only JSON ones,
  so a subscription stream is never held), error bodies up to 16 KB; `ezlogs_audit_log` never holds more than
  500,000 waiting rows and is swept in batches; Drizzle holds at most 1,000 writes of a transaction one by
  one (the rest counted); the Supabase sign-in lookup waits at most 1.5 s.
- **Serverless**: while EZLogs is failing, a request never waits for a send; every send site is capped.
- **The build never breaks on a commented-out handler** (`// export async function GET` above the real one),
  and a quote or backtick inside a regex literal (`/'/g`) above the handler no longer hides it from capture.
- **`install-triggers`** waits at most 1 s on a busy table, retries it, and tracks the others.
- **Logs**: a repeated warning or error is written once a minute with a count (about 97,000 lines a minute
  while EZLogs was unreachable, before).
- **Hosts**: on self-hosted apps the hosts that get `x-correlation-id` come only from your settings
  (`VERCEL_URL`, `APP_URL`, …, `correlationHosts`), never from a request's Host header.
- **Any value, any size**: a BigInt column no longer makes `JSON.stringify` throw and lose a whole post (sent
  as text, as NaN and Infinity are); an event that can't be encoded is dropped alone; objects of a class (a
  client, a Buffer) are never serialized as they are; at most 500 keys per object, and thousands of keys
  masked alike cost linear time.
- Capture warnings never carry an error's message (it can quote your data).

- **Prisma on a driver adapter** (`@prisma/adapter-pg`, every Prisma 7 client): writes no longer run inside a
  transaction of ours. The extension sees that the client's statements go through the patched `pg` (which
  tags them) after its first write, and stops wrapping them (three round trips fewer per write). Prisma's
  own engine (no adapter) keeps the transaction it needs.
- **supabase-js writes** (and database functions, Edge Functions) made inside a request are claimed with
  that request, like `pg` writes.
- **Serverless**: rows the sweep took from `ezlogs_audit_log` are sent before the function freezes (the
  sweep is part of what `waitUntil` and the send wait for, bounded).

### Changed
- Jobs (BullMQ, Inngest, Supabase queues) claim their rows through the same batched claim as requests.
- A request's rows are claimed by the request or job scope that wrote them; scopes sharing an id are
  never mixed.

## [0.4.30] — 2026-12-07

### Changed
- **x-correlation-id goes only to your own services.** It was added to every outgoing `fetch` made during a request or job, third parties included (Stripe, OpenAI, AWS). It was an opaque id and carried no data, but a strict API that refuses or signs unknown headers could reject the call. Now it goes only to your internal network (localhost, private addresses, Docker and Kubernetes service names, `*.internal`, `*.local`), the hosts your app answers on and their subdomains (seen on its requests, and named by `VERCEL_URL` and the other URL settings below, so a worker knows them too), your own Supabase project and Upstash Redis (a supabase-js write still joins its request), and the hosts you list in the new `correlationHosts` option (`"api.example.com"`, `"*.example.com"`). Calls to anyone else are still recorded as steps, without the header. `patchGlobalFetch: false` still turns it off. Same rule as ez_logs_agent 0.2.34.
- **Action needed only if** one of your services calls another of yours on a domain that is neither internal, nor a host this app answers on (or its subdomain), nor named by `VERCEL_URL`, `VERCEL_PROJECT_PRODUCTION_URL`, `VERCEL_BRANCH_URL`, `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_APP_URL`, `APP_URL` or `SITE_URL`: list it in `correlationHosts`, or those calls start a new action instead of joining the one that made them.

## [0.4.29] — 2026-12-03

### Changed
- **The startup line shows a server key the way it shows any EZLogs key.** New installs use a server key (`ezlsrv_…`): it can only send to EZLogs, never read. The line now reads `[ezlogs] capturing → app.ezlogs.io (key ezlsrv_abcdefgh…)`, the key's kind prefix and its first 8 characters, as for an `ezl_` key; before, a server key showed no hint. Nothing else changes; any key keeps working.

## [0.4.28] — 2026-12-01

### Added
- **An Auth.js sign-in names who signed in and reads "Signed in".** A credentials sign-in (`signIn("credentials", …)`) set the session cookie in its response, after the actor hook had run, and `authJsActor`'s `auth()` reads only the cookies Next received: the request read "Submitted sign-in" with no person. When the hook finds nobody before the handler and the request carries an Auth.js session cookie afterwards (`authjs.session-token`, `next-auth.session-token`, any prefix or chunk), `authJsActor` now asks `auth({ req, res })` with that request's own cookies, Auth.js's API-route form. A request on which the app's own hook names someone only from the cookies the handler set is sent as `signed_in: true`, the proof the Rails gem sends from Warden; nothing from the cookie is sent.
- **The GraphQL field an operation calls (`graphql_field`).** Beside the operation name the client chose (`AssignToMe`), the one root field of the selected operation (`assignTicket`): the API's own name for what was done. Sent only when the operation is the only or the named one and calls exactly one field; aliases name the field they stand for, `__typename` is not one. A small tokenizer reads the query text (strings, comments and block strings are skipped); same rule and shared test vectors as the Rails gem 0.2.32. Optional field; nothing to configure.

### Fixed
- **A refused client-side Auth.js sign-in is a failure.** `signIn(..., { redirect: false })` gets its refusal as `200 { "url": "/login?error=CredentialsSignin" }` (header `X-Auth-Return-Redirect`); it was recorded as a success. It now reads like the redirect it stands for: a failure with the reason the URL names, same-origin URLs only.

## [0.4.27] — 2026-12-01

### Fixed
- **Server Actions imported by a client component work again.** With `withEzlogsConfig`, a `"use server"` module (`app/actions.ts`, `src/app/actions.ts`, `actions/…`) that a client component imports broke: with webpack the server answered "Server Action … was not found" (404); with Turbopack (`next dev --turbo`, the default of create-t3-app and of Next 16) the page did not build ("Could not parse module 'actions.ts.ts'"). Forms posted from a server component were not affected. Two causes: the module was rewritten for the server only, and Next derives an action's id from its exported function on each side, so the browser sent an id the server never registered; and Turbopack's `as` hint renamed the file `actions.ts.ts`. The rewrite now runs in both builds (in the browser build Next replaces the module with references, so no agent code reaches the bundle, and any other file under `actions/` is left alone there; on the server such a file keeps its instrumented imports), each action stays an exported async function, and the Turbopack rule has no `as`. Found by installing the agent into a create-t3-app clinic app.

### Security
- **A generated token sent under a plain name is hidden.** Request bodies, query params and GraphQL variables now hide any value shaped like a generated token (16+ characters with lower case, upper case and a digit, or 32+ hex digits, such as an invitation link's token posted as `invitation`), whatever its name. Before, only names that say "token" were hidden there; the shape rule covered job arguments only. A value under an id key (`invitation_id`, `userId`) and a Server Action's positional argument (`arg0`, which keeps its id-shaped values) stay. The same rule as the Rails gem 0.2.31 and the server.

## [0.4.26] — 2026-11-30

### Fixed
- **A refused Server Action says which field was wrong.** An app that answers `{ success: false, error, fieldErrors }` with a summary as `error` ("Fix the fields marked below and try again") and the real reason in `fieldErrors` read only the summary. The field's own reason now wins whenever the result has one ("vat_number: Add a VAT number to the company profile first."), as it already did for `{ errors, message }`. A one-word field message ("Invalid", "Required") keeps `error`, which says more. A field that looks sensitive (password, token, …) is still skipped, and with no field reason `error` is kept.

## [0.4.25] — 2026-11-30

### Added
- **An outside call says which job run made it.** Each job run gets a random id (`run_id`, 16 hex characters, no meaning): BullMQ, Trigger.dev, Supabase Queues, each Upstash Workflow step delivery, each Inngest execution. The id is sent on that run's job event and on every outside call made inside it, so EZLogs shows each call under the job step that made it: "ran 'Subscription order' · submit to provider: sent data to telcopartner.se". The link comes from the run's own async scope, not from timing, so two runs at the same moment stay apart. A call made by a request carries none. On Inngest v3 the id is set only around a function body wrapped in `runInsideInngestCorrelation`.
- **Rows that existed before the install read by their name.** `install-triggers` now sends, once, the names of rows that already exist, to `POST /api/record_names` with `EZLOGS_PROJECT_TOKEN`. That covers up to 1,000 rows per table and 10,000 in all, taken from the tables other tables point at by a foreign key. A row nobody changes after the install ("Created service integration #7652…") then reads by its name. Only tables the install tracks are read, so `--tables=none` sends nothing. The rules are the Supabase install's: never a table of people or accounts, never one with an email, phone or person's name column, never a table with exactly one row per person or sign-in account (a unique foreign key to `users` or `auth.users`, as an `instructors` table has), never a list of phones or addresses, never a table of secrets or sessions. The name column is `name`, `title`, `number`, `label` or `<record>number`. Reads stop after 5 s per statement and the send after 30 s; without `EZLOGS_PROJECT_TOKEN` nothing is read. The server again drops lists of phones and addresses, bare ids and secrets. A name counts only for actions after it was sent, so history never changes. If the names cannot be sent, the install still succeeds. `--no-names` turns this off.
- **A call to a private host says what it is, never its name.** A call to `localhost:4318`, `10.0.3.7`, `billing` or `jsmith.local` read "a service". The host is still never sent; the call now carries `host_kind: "internal"` and the port, and reads "an internal service". A public IP address is sent as `host_kind: "address"`, with no port. The rule is the same as in the Rails gem 0.2.30. Optional fields; nothing to configure.

## [0.4.24] — 2026-11-29

### Security
- **A generated token handed to a job by position is masked** (BullMQ, QStash, Inngest payloads): a string of 16+ characters of `A-Za-z0-9_-` with a lowercase letter, an uppercase letter and a digit becomes `[FILTERED]` at any depth, except under an id key (`id`, `*_id`, `*Id`, `*_ids`: a Clerk `user_…` id stays), as in the Rails gem 0.2.29 and at the server's ingest. GlobalIDs, times, event names, UUIDs, hex ids and numbers never match.

### Fixed
- **The app's own telemetry exports are no longer steps.** An OpenTelemetry exporter (`@vercel/otel`, the OTLP exporters: `POST /v1/traces`, `/v1/metrics`, `/v1/logs`), Sentry (`/api/<project>/envelope/`, `/store/`) and a Datadog trace agent (`/v0.N/traces`) send from inside requests. They were recorded as outside calls, and with no collector running (the `@vercel/otel` default is `localhost:4318`) every page read "the call to a service failed: no answer". They are left out by their path when sent (POST or PUT; a GET of a vendor's `/v1/logs` stays a step); the app's own calls are unchanged.

## [0.4.23] — 2026-11-28

### Fixed
- **Prisma `updateMany`, `deleteMany` and `createMany` say how many rows they wrote** (`row_count`, an optional field the Rails gem already sends for `update_all`). EZLogs reads them as one bulk step, "Marked 12 orders as cancelled" or "Deleted 50 notifications", instead of "Updated order" as if it were one row. Trigger capture (Postgres) already sends each row and is unchanged.

## [0.4.22] — 2026-11-28

### Added
- **Pages opened inside the app are recorded** (`ezlogs-nextjs/page-views`, App Router). A page opened with `<Link>`, `router.push` or Back never reached the server as a visit: Next strips what tells a click from a `<Link>` prefetch before middleware runs (measured on Next 15.5 and 16), and shows a static or cached page without asking the server at all. Now a small client component the app renders (`startPageViews()`) sends the path of each page the person opens to the app's own route (`pageViewRoute()` at `/api/ezlogs/page-view`), which names the person from their own session (`actorFromRequest`, or Supabase through `pageViewRoute({ supabase: createClient })`) and records "Viewed …". Only the path, never a query string or anything on the page; nothing for someone not signed in; a link only prefetched sends nothing; a page load the middleware already recorded is not sent twice (`Server-Timing: ezlogs-view`). Works without a middleware too. See the README, "Pages people open".

## [0.4.21] — 2026-11-28

### Fixed
- **`next build` no longer fails for an app with a middleware on the Edge runtime.** The middleware ezlogs-nextjs wraps imports the agent, and the agent hid its optional `pg` import behind `new Function`, which Next refuses in an Edge bundle ("Dynamic Code Evaluation not allowed in Edge Runtime"). The import is now a plain `import()` the bundlers are told to leave alone; nothing changes at runtime. Page views are recorded from a middleware (or `proxy.ts`) on the Node.js runtime, where `ezlogs.init` runs.

## [0.4.20] — 2026-11-27

### Added
- **Supabase sign-outs read "Signed out".** When `supabase.auth.signOut()` runs inside a request (Supabase Auth's `POST /auth/v1/logout`, answered 2xx), the request is sent with `signed_out: true`, the evidence field the Rails gem sends from Warden, whatever the route is called or its method (a `GET /logout` route handler included). Before, such a route read "Viewed logout". A refused or unrelated auth call marks nothing, nor does `signOut({ scope: "others" })` (it keeps the current session).

### Changed
- **A password change is shown, never its hash.** A changed password hash column (`encrypted_password`, `password_digest`, `passwordHash`, `hashed_password`, ...) is sent as one change, `password`, with both values `[FILTERED]` ("changed the password"), when the value before the write is known (trigger mode, and any adapter that reads it); a write that only carries the hash with no before-value (a Prisma `data: { ...user }`, an upsert) is not claimed as a change. In trigger mode the audit row keeps two fixed markers for that column, never anything read from the hash: rerun `npx install-triggers` to update the trigger function. Same rule as the Rails gem 0.2.26.
- **A GraphQL endpoint reads as `/graphql`** in an outbound call's path pattern, instead of `/:id`.

## [0.4.19] — 2026-11-27

### Fixed
- **An excluded job sends nothing, its database writes included.** A job in `excludedJobClasses` (BullMQ, Trigger.dev, Supabase Queues, Upstash Workflow steps, Inngest 4 functions) used to drop only its own job event: what it wrote still went out, as an action with no job behind it. It now runs under its own id and nothing carrying that id is sent: its row changes (trigger mode included: the rows are still tagged and claimed when the job ends, never left for the sweeper), its outside calls and its job event, the same rule as the Rails gem. A job it starts is captured as usual, and jobs that are not excluded are captured exactly as before. Not covered: an Inngest 3 function (the middleware cannot wrap its body) and BullMQ's listener-only fallback (no `processFn`): their writes are sent as before.

## [0.4.18] — 2026-11-26

### Privacy
- **Phone numbers, addresses, birth dates, IP addresses and identity-document numbers never leave your app.** (The IP address of each request still reaches the EZLogs server, which drops it on arrival: it is never stored.) A change to one is still sent, without its values, so EZLogs reads "Ana changed her phone" (or "set", "removed"), never the number. The same rule runs on the EZLogs server (which now masks these on arrival from every agent version), in the Rails gem 0.2.24 and in the Supabase install, checked against one shared list of column names (`tests/fixtures/personal_key_vectors.json`). `src/personal-fields.ts` decides:
  - **By name:** a key with the word `phone`, `telephone`, `mobile` (alone or as a number), `fax`, `msisdn`, `address` (not `email_address`), `addr`, `street`, `line1`…, `house_number`, `postcode` / `postal_code` / `zip` / `zip_code`, `birth` / `birthday` / `born` / `dob`, `passport`, `ip` / `ips` / `ipv4` / `ipv6` / `remote_addr` / `forwarded_for`, `latitude` / `longitude` / `lat` / `lng`, or a tax, VAT, national, ID-card, document, fiscal or driver's licence number. Not a key that ends in `id`, `ids`, `uuid`, `type`, `kind`, `count`, `at`, `status`, `state`, `verified` or `confirmed` (`address_id`, `phone_confirmed_at`, `phone_status` stay), nor one naming an email (unless a phone shares it: `email_or_phone`).
  - **By model:** a model or table that is a list of phones, addresses or IPs (`PhoneNumber`, `user_addresses`) has its value columns treated the same way (its `number` is the phone), and its rows are never named by their values.
  - **Where:** row changes (Prisma, Drizzle, Supabase client and the trigger reader, masked after the diff so a change is never lost) and new rows, json leaves (`profile.phone`), request params and GraphQL variables at any depth, and job arguments; a phone written with its country code (`+40 721 000 333`) or an IP address passed to a job by position is masked too. A `displayNameFor` column that is personal is never used.
  - **Inside values:** a personal key inside any other value (a json array, a job payload) is masked too, at every depth.
  - **Values:** replaced by `[FILTERED]`; `null`, blank strings and booleans are kept (`phone_verified: true`, "removed the phone").
  The trigger install (`sql/postgres/00_install.sql`) is unchanged: its audit table lives in your own database, and values are masked before they are sent. What this costs, on purpose: a business's own address or phone (a venue's street) is hidden too, since the rule reads names, not intent; searching EZLogs for a phone number finds nothing.

## [0.4.17] — 2026-11-25

### Security
- **More credential names are never sent.** Request params, Server Action arguments and database columns (the Prisma/Drizzle filter and the `ezlogs_is_sensitive_key` SQL trigger) now also treat as secret any key containing `jwt`, `webhook_url` (a Slack or Discord webhook), `connection_string`, `database_url`, `access_key`, `auth_key`, `session_key`, `license_key`, `encryption_key`, `ssh_key`, `master_key`, `mnemonic`, `seed_phrase`, `auth_code`, `reset_code`, `invite_code`, `magic_link`, and `dsn` as a whole word. Same list in every layer (the Rails agent 0.2.23, `ez_logs_supabase` 1.5.5 and the EZLogs server). `ezlogs_patterns_version()` is `p3`: triggers attached under `p2` re-attach on the next `ezlogs_track`.

## [0.4.16] — 2026-11-23

### Security
- **Secrets written inside values are masked by their shape before they are sent.** The value-shape masker (`scrubSecretsInText`) ran only on row values and some error text; a job payload, a request param or a Server Action argument carrying a link such as `https://app.example/reset?token=…` was sent as is. It now runs on every string and key of every event (request params, job payloads for BullMQ, Inngest, QStash and the rest, row changes, display names, error messages), with the same rules as the Rails agent 0.2.22 and the EZLogs server, checked against one shared table of test cases; every rule is linear (1 MB adversarial inputs in the tests):
  - **URLs:** a URL (`scheme://…`, alone or inside a text, also URL-encoded as `https%3A%2F%2F…`) keeps its scheme, host and path; its `user:pass@` and everything from `?` or `#` (or `%3F`, `%23`) are removed. A value that is a path on its own (`/first_password/edit?reset_password_token=…`, `//cdn/x.png?sig=…`) loses its query and fragment too. Inside such a URL or path, a segment that looks generated (16+ characters with a lowercase letter, an uppercase letter and a digit, never a file name with a `.`: Slack and Discord webhook tokens, `/reset/<token>`) and a Telegram `bot<digits>:<token>` segment become `[FILTERED]`. The event's own request or outbound `path` keeps its segments (its query and card numbers still go): titles read the ids there.
  - **Known shapes:** JWTs, private keys, Stripe / Stripe webhook / OpenAI-style (`sk-` with a digit) / GitHub / Slack / AWS keys, and any 15-16 digit number that passes the Luhn check (card numbers, wherever they sit) become `[FILTERED]`.
  - **Bearer / Basic:** the word after `Bearer` is masked when it has a digit or symbol, a lowercase-then-uppercase pair (base64) or 16+ characters; after `Basic`, the same with 8+ characters.
  - **Mailer jobs:** in an ActionMailer job (mailer class, method, then `deliver_now` / `deliver_later`) whose method has a secret word (`reset_password_instructions`, `confirmation_instructions`, `unlock_instructions`, `invitation_instructions`, …), every positional string is masked except method names, GlobalIDs, numbers and UUIDs, so the token Devise passes is never sent. Any other job's arguments are left to the rules above (`["card_declined", "Order 42 for Alice"]` stays).
  - Keys are checked the same way (two keys masked alike both stay: `[FILTERED]`, `[FILTERED] 2`), and anything nested deeper than 8 levels is sent as `[Object]`. Error messages are cut to 4 KB like every other string.
  What this costs, on purpose: a URL's query and fragment are dropped even when they are ordinary data (`youtube.com/watch?v=…` reads as `youtube.com/watch`); any 15-16 digit number that passes Luhn is masked, so are some order ids and IMEIs; a slug, username or random id of 16+ characters with mixed case and digits inside a link in a value (a nanoid, `github.com/JohnDoe2024Developer`) is masked; file names are not. Not masked: a token in the request's own route path (`GET /reset/<token>`), a known limit until the agents send the route pattern; a link without `scheme://` inside a sentence (`see /reset?token=…`), a text that is not a URL (`reset_password_token=abc`; its key is still filtered by name), and a short lowercase or letters-only word after `Bearer` / `Basic` (`Bearer of bad news`, `Basic Monthly`, `Basic 2`; this also lets through a real but unusual credential such as `Bearer abcdef`).
  A redirect param such as `callbackUrl` now arrives as `https://app.example.com/reset` (or `/invite`) instead of with a masked query.

### Changed
- **Stricter in most places, looser in one.** New: URL-encoded links, token-like path segments, Stripe webhook secrets, JWTs after `_`, card numbers glued to letters (`café4242…`), mailer job tokens, keys, error messages capped before masking. Looser than 0.4.15: before, every word after `Bearer` / `Basic` was masked; now a short letters-only word is kept (`Basic Monthly`, `Bearer of bad news`), and `sk-` needs a digit (`/docs/sk-openai-agent-setup-guide` is kept). A real credential that is short and all lowercase letters (`Bearer abcdef`) is no longer masked.

### Fixed
- **A sign-out done with GET is recorded.** `GET /logout`, `/sign-out` and `/signout` (a sign-out link) were dropped with the sign-in pages. Only loading a sign-in page (GET, HEAD on `*/login*`, `*/sign-in*`, `*/signin*`, `/session*`, `/api/auth/*`) is left out now; a sign-out route is recorded whatever its method.

### Changed
- **An outside call's path keeps `api` and a version wherever they sit.** `/api/v2/models` arrived as `/:id/:id/:id` (a version was kept only as the first segment); now `/api/v2/models`. Unknown words are still hidden (`/api/v2/retail/models` → `/api/v2/:id/:id`). Same rule and the same test table (`tests/parity/fixtures/outbound_path_patterns.json`) as the EZLogs server and ez_logs_agent.

## [0.4.15] — 2026-11-22

### Changed
- **An outside call's path says what it did, still never a name.** The path is kept by REST structure, deny by default: an API version; a common collection name or a generic API noun (`token`, `link`, `item`, `checkout`, …) only where a collection sits (first, after an id, after a kept noun); a generic API verb (`create`, `exchange`, `refund`, …) only as the last segment and only after an id that follows a collection or after an API noun. Right after a collection, or after a hidden segment, comes an id's or a name's place, so a name never passes (`/users/james/orders` → `/users/:id/orders`, `/users/chat` → `/users/:id`, `/transactions/sync` → `/transactions/:id`). `/link/token/create` and `/v1/checkout/sessions` now arrive as they are and `/v1/charges/ch_1/refund` as `/v1/charges/:id/refund`, so EZLogs reads "Created a link token at plaid.com" instead of "Called plaid.com". Same rule as the EZLogs server and the other agent.

## [0.4.14] — 2026-11-22

### Fixed
- **A refused Server Action that redirects with an error is a failure.** `redirect("/login?error=CredentialsSignin")` or `redirect("/?error=seats")` was recorded as a success. A same-origin redirect (Server Action, route handler or Pages API route, on any path; a bounce to another site such as an OAuth provider is left alone) whose target carries the query key `error` is now a failure with status 302; the value is sent only when it is a short code word or plain phrase (letters, digits, spaces, `_`, `-`, up to 40: "CredentialsSignin", "Invalid credentials"), otherwise a fixed text ("Redirected with an error"). `redirect_to` stays the bare path; no other query parameter is sent.
- **Our own context SQL is never the failure reason.** An error message (request, Server Action or job failure) that contains our `set_config('ezlogs.…')` call is reduced to the error class name. What the app sees is unchanged.

## [0.4.13] — 2026-11-21

### Added
- **`onRequestError` for `instrumentation.ts`** (`export { onRequestError } from "ezlogs-nextjs";`): a server component (page or layout) that crashes while rendering reads as a failure, on the request's own action. A client component failing during server rendering is left out: the browser renders it again.

### Fixed
- **The middleware's correlation id reaches the page.** It was set only on the middleware's request object, which Next.js doesn't forward; for a page load it now goes through Next's request-header overrides (what `NextResponse.next({ request: { headers } })` sets), keeping every other header and any override the app set. Client-side router requests are left untouched. A page view, the page's writes and a crash share one action.
- **Drizzle: only committed writes are sent.** A transaction's writes wait for its commit (or its savepoint's release) and are dropped on rollback. While two transactions of one request overlap (the logger can't tell them apart), writes are sent at once, never dropped. A write made with `db` (not `tx`) while a transaction is open in the same request is treated as part of it.
- **A Server Action called from another action or route is part of that action**, not a second one.
- **A busy moment is never lost whole:** posts of at most about 1 MB, strings over 4 KB cut with a note of their length, and a post the server refuses (4xx other than 408 and 429) is not sent again.
- **One secret-name list everywhere:** one-time and recovery codes (`verification_code`, `recovery_code`, `backup_code`, `one_time_code`, `login_code`) and the word `jti` are masked; the database triggers' rules version is now `p2` (re-attach with `install-triggers`).

## [0.4.12] — 2026-11-21

### Changed
- **Outside calls keep less of the path.** The first path segment is kept only when it is on a fixed list of about 100 common API collection names (`charges`, `customers`, `messages`, `payment_intents`, …). Before, any lowercase word that looked plural passed, so a name ending in "s" (`/charles`) could leave the app. Anything else is now `:id`, and the action page reads "Called example.com".

## [0.4.11] — 2026-11-21

### Added
- **Calls to outside services show up.** A call your app makes to another service (`fetch`, and on Node the `http`/`https` modules that stripe-node, axios and many SDKs use) is recorded as a step of the action that made it, read by EZLogs as "Created a charge at stripe.com" or "Called slack.com". A failed one ("…, but the call to slack.com failed") makes the action partly failed and gives its reason.
  - Sent: the host's domain, method, the path as a pattern (API versions and the first segment when it names a collection; everything else `:id`), status and time. Never a body, a query string, a header, an IP address or an internal host name.
  - Not recorded: calls outside an action, to EZLogs itself, the agent's own calls, your app's own Supabase project (`SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_URL`, or any client the agent wraps) and Upstash Redis (`UPSTASH_REDIS_REST_URL` / `KV_REST_API_URL`), whose writes already show as data changes. At most 50 calls per action.
  - New options: `captureOutbound` (default `true`) and `excludedHosts` (default `[]`).
  - Never slows or changes the call: on Node it listens on Node's own diagnostics channels (nothing is wrapped or awaited; the event is built later, when the buffer drains). On Edge the existing `fetch` wrapper measures around the promise the app already awaits. On Node 20 an `http`/`https` call that got no answer is not recorded (Node 20 has no channel for it; `fetch` is).
- Needs the EZLogs server from 2026-11-21, which accepts `outbound_call` events.

### Fixed
- The agent's own posts to EZLogs no longer carry `x-correlation-id`: on serverless the flush runs inside the request.
- The `fetch` wrapper calls the original `fetch` once, even when it throws synchronously (it used to retry it unstamped).

## [0.4.10] — 2026-11-20

### Changed
- **npm search keywords.** `package.json` now lists keywords (activity-log,
  audit-log, nextjs, prisma, bullmq, ai-agents, mcp, …) so the package shows up
  when people search npm for them. No code change.

## [0.4.9] — 2026-11-19

### Added
- **A sign-in names who signed in.** `actorFromRequest` runs before the
  handler, when the session cookie does not exist yet, so a sign-in read
  "Signed in" by nobody. When the hook found nobody, the request changes
  something (not GET/HEAD) and the handler set cookies, the agent now runs the
  hook once more with the request's cookies plus those (route handlers: the
  response's `Set-Cookie`; Pages API routes: `res.setHeader("set-cookie")`;
  Server Actions: Next's `cookies()` store). A cleared cookie counts as gone,
  so a sign-out still reads nobody. It never replaces an actor already found,
  and a hook that answers nothing (or throws) leaves the request as it was.
  A hand-written hook that reads `request.headers.get("cookie")` gets this on
  every path; the Auth.js / NextAuth / Clerk presets read Next's own cookies, so
  they get it for a sign-in done in a Server Action. Rails needed no change: the
  gem asks for the actor after the request.

## [0.4.8] — 2026-11-18

### Fixed
- **Excluded paths drop the orphan DB writes made inside them.** A request
  on an `excludedPaths` path (or a built-in one) was not captured, but the
  DB writes its handler made still were, with no correlation id. They could
  never join an action, so they never showed anywhere and still took up
  storage. Now, with HTTP capture on, the DB events with no correlation id
  that an App Router route handler or Pages Router API route emits while it
  runs on an excluded path are not sent, as in the Ruby agent. A job run
  there (an excluded Inngest serve route) keeps its events: on Inngest v4
  its body has its own correlation; on v3 only with
  `runInsideInngestCorrelation` (without it those writes were already sent
  with no correlation and never shown). The exclusion ends when the handler settles, so work it
  leaves behind is not affected. Not covered, sent as before: Server
  Actions and RSC renders on an excluded page, writes made while a streamed
  response body is sent, a Pages handler that ends the response from a
  callback after returning, rows the Postgres trigger reader finds, and
  Edge setups without AsyncLocalStorage (there it ends at the first
  `await`).

## [0.4.7] — 2026-11-18

### Added
- **Inngest v4.** `ezlogsInngestMiddleware()` (added automatically by
  the Next config wrapper) now works on Inngest v4 as on v3: each run
  request is one job event, the serve route's POST is no longer an HTTP
  card, `inngest.send` / `step.sendEvent` carry the correlation id and
  signed actor, and the function body and its steps run inside the
  event's correlation, so their DB writes join the action that sent
  the event without `runInsideInngestCorrelation` (still harmless).
  The correlation keys are removed from the event before the function
  sees it, so a strict event schema never rejects a run. A run request is
  recorded only after Inngest accepted its signature.

### Fixed
- **Actions across services.** An incoming request also adopts `x-correlation-id` (what this agent and the Rails agent stamp on outgoing calls), in the agents' own format and recent only. A Next.js or Rails app calling this one now joins its action.
- **A route file with `export const GET = a, POST = b`** no longer loses
  its other exports at build time (the app answered 405 for them). The
  build loader now leaves a statement that declares several exports
  untouched.
- **Inngest's own calls to the serve route** (the function sync `PUT`
  the dev server repeats every few seconds, the `GET` inspection) no
  longer show as actions. Skipped only for a GET or PUT that carries
  `x-inngest-server-kind` and that the Inngest serve handler answered
  (`x-inngest-sdk` response header, which a caller can't set); its DB
  writes, if any, are still recorded.

### Docs
- Import your `auth` / `authOptions` with `await import` inside the
  `nodejs` branch of `instrumentation.ts`: a top-level import of an auth
  module that loads the database client broke the Edge build.
- npm on a Next.js canary / rc needs `--legacy-peer-deps`.

## [0.4.6] — 2026-11-18

### Added
- **Job runners need no code.** The Next config wrapper now instruments
  the job and database clients where the app's server code imports them,
  in any file (aliases included): Upstash Workflow `serve` /
  `servePagesRouter` / `createWorkflow` / `serveMany` and `Client`,
  QStash `Client`, BullMQ `Queue` / `Worker`, the Inngest client (gets
  `ezlogsInngestMiddleware()`), and Supabase `createClient` /
  `createServerClient`. One table drives it (`INSTRUMENTED_IMPORTS`);
  each replacement keeps the original's behavior and falls back to it on
  anything unexpected. Manual wrappers still work and don't double.
  Only real import statements are rewritten (not text in comments or
  strings), and only names the file uses as values: a type-only import
  stays type-only, so no library is added to a bundle that didn't load
  it. The root `middleware` / `proxy` file is left alone.

### Changed
- **A job delivered over HTTP is one event.** A workflow step or QStash
  delivery records its job event and no HTTP event for the POST that
  carried it, including QStash callbacks that run no step (context.call
  results, failure callbacks). Only requests QStash signed count: a
  workflow started by calling its route directly keeps its HTTP event.
  The same holds for Inngest function runs. Routes that serve a workflow
  are wrapped like any other route; the skip for `serve()` route files
  is gone.
- **Every multi-step job names the step it ran.** A new optional
  `source_data.step` on background_job events: the Upstash Workflow
  `context.run` step a delivery ran (an instrumented `serve()` records it
  under its route path, `/api/workflows/export`), and the Inngest
  `step.run` step an execution ran. Absent on the call that ends a run
  and for runners without steps; nothing else in the event changes. A manual
  `captureWorkflowRequest({ workflowName })` inside it no longer adds a
  second capture, so its name is not used; drop the manual call.
- **What every client now carries.** Each BullMQ job's data gets
  `ezlogs_correlation_id` (and a signed actor token when a person started
  it), as with `wrapBullQueue`. An instrumented `Worker` hands your
  processor the data you enqueued, without them (a strict schema keeps
  passing), and puts them back in data the job saves (`job.updateData`),
  so a step job's later runs keep their action. A worker in another
  service sees the keys. Each QStash publish forwards the
  `x-ezlogs-correlation-id` / `x-ezlogs-actor` headers, as with
  `wrapQStashClient`.
- The instrumented binding is a `const` defined on the import's line.
  Code that runs before that line (an import cycle that calls into the
  file at load time) sees it uninitialized; wrap that client manually
  with the `wrap*` function instead.
- **Faster actor, same safety.** The Supabase actor comes from
  `auth.getClaims()` when supabase-js has it (the token verified locally,
  no auth round trip), else (or when it gives no user) `getUser()`. Every client the request created
  is asked, oldest first, so a service-role client made after the user's
  no longer hides the user. The lookup stays before the response (a
  session refresh's cookies must reach it); the event is sent after it
  for Server Actions, bodyless route responses and middleware page views.
- Helpers named `middleware.ts` / `proxy.ts` outside the project root
  (Supabase's `utils/supabase/middleware.ts`) are instrumented like any
  server file, so page views get their actor; the root file is not.
- Supabase factories are instrumented in every server file, not only
  under `lib/supabase` / `utils/supabase`, aliased imports included, and
  the replacement is defined right after the import (it used to be
  appended at the end of the file, too late for a client created at
  module level).

## [0.4.5] — 2026-11-18

Found by installing the agent into a large real Next.js 16 app (App
Router, Server Actions, supabase-js, Upstash Workflow, partitioned
Postgres tables) and using it.

### Fixed
- **Database changes joined their request again in `next dev`.** Next
  restores its original `fetch` on every recompile, which silently
  removed the wrapper that adds the request's correlation id to outgoing
  calls. supabase-js / PostgREST writes then arrived as separate actions
  with no actor. The header is now also added from Node's own fetch
  (`undici:request:create`), whoever wrapped `globalThis.fetch`.
- **No database round trip on your response.** Every captured request
  and Server Action waited for the trigger audit-log read before
  returning (one or two queries; 10-50 ms on a remote database). The
  read now runs after the response (kept alive with `waitUntil` on
  serverless).
- **Upstash Workflow: every step joins the request that started the
  run, and the SDK's own control flow is not a failure.** Capture inside
  `serve()` with `captureWorkflowRequest({ context, workflowName }, …)`:
  the run id now comes from `context.workflowRunId` (`context.headers`
  only holds the triggering request's headers). `WorkflowAbort` (a step
  ran) records a success, `WorkflowAuthError` (signature probe) records
  nothing. The previously documented `context.request` does not exist
  on the context and broke every step; `captureWorkflowRequest` now
  runs the step uncaptured (and warns once) instead of throwing when it
  gets no headers.
- **Partitioned tables show under the parent's name**
  (`analytics_events`, not `analytics_events_2026_11`). Re-run
  `npx ezlogs-nextjs install-triggers` once to update existing triggers.
- **A failed Auth.js / NextAuth sign-in is a failure.** They answer it
  with a redirect to `…?error=CredentialsSignin`; on an auth route
  (App Router route handler or Pages Router API route) that redirect now
  records a failed action with that reason (it read as a success).
- **Server Action names with connector words:** `createAndSwitchToCompany`
  is about a Company, `addMemberToTeam` about a Member (it read
  "And switch to company creation failed").

## [0.4.4] — 2026-11-17

No code changes.

### Fixed
- The package now ships `THIRD_PARTY_LICENSES.md` with the MIT notice of
  sucrase, whose parser is bundled into the Next.js plugin loader.

### Docs
- README: install with your coding AI (one prompt) or by hand in short
  steps; database changes and background jobs are part of the main setup.

## [0.4.3] — 2026-11-17

### Fixed
- **Serverless: a slow or down EZLogs server no longer slows your
  responses.** On Vercel, AWS Lambda, Netlify and Cloudflare Pages,
  captured routes, Pages API routes and Server Actions used to await
  the full send (with retries, up to ~40s) before returning. The send
  is now handed to the platform's `waitUntil` when the request has one
  (Vercel, and Next.js runtimes that provide it) and runs after the response. Without
  `waitUntil` the request waits at most 2 seconds; events not sent by
  then are best-effort. Long-running servers are unchanged (background
  flush). Wire format unchanged.
- Overlapping requests on one instance (e.g. Vercel Fluid compute) no longer leave events unsent: a flush that arrives while another send is running queues one more drain behind it, shared by every caller meanwhile.

## [0.4.2] — 2026-11-17

### Changed
- **`serverUrl` is optional in `ezlogs.init()`.** It defaults to
  `process.env.EZLOGS_SERVER_URL` if set, otherwise
  `https://app.ezlogs.io`, so `projectToken` is the only required
  option. An explicit `serverUrl` still wins, and the "not HTTPS"
  warning still applies. The "not capturing" startup warning now only
  reports a missing `projectToken`. Existing `init()` calls that pass
  `serverUrl` keep working unchanged.

## [0.4.1] — 2026-11-17

0.4.0 was tagged but never published to npm; 0.4.1 is the first release of
this line. Everything below (0.4.0 notes) applies, plus the late fixes merged
before publishing: the Upstash Workflow `serve` route is no longer
auto-wrapped, audit rows keep the actor stored at write time,
`actorFromRequest` / `wrapBullWorker` typings, and entity names ending in
-us/-ss/-sis.

## [0.4.0] — 2026-11-16 (not published)

Wire format unchanged; one new optional `source_data` field
(`redirect_to`). **Behavior change:** on the Pages Router,
`actorFromRequest` now receives `{ headers }` (Web `Headers`) instead of
the raw Node `req`; a custom hook that read `req.cookies` /
`req.headers.cookie` must switch to `request.headers.get("cookie")`.
**Upgrade steps:** none from 0.2.x / 0.3.x beyond that. From
0.1.x, run `npx ezlogs-nextjs install-triggers --tables=none`
**before** deploying the new agent, deploy right after, and later
re-run `npx ezlogs-nextjs install-triggers` at a quiet moment (details
under 0.2.0 below). postgres.js /
Drizzle-on-postgres-js apps: wrap the `sql` instance (`wrapPostgresJs`,
below) so DB writes join their request. Optional: re-run
`npx ezlogs-nextjs install-triggers` to start tracking session-named
business tables the old name rule skipped. Behavior change: auth POSTs
(sign-in, sign-up, sign-out, login, logout) are now captured; add them
to `excludedPaths` if you don't want them. Behavior change:
`stampPayloadForTrigger` and `stampPgmqPayload` return a stamped copy
and no longer modify their argument; send the returned value.

### Added
- **`wrapPostgresJs` (`ezlogs-nextjs/postgres`).** postgres.js writes
  reached the audit log untagged, so each one became its own
  actor-less action (0 of 56 linked in `nextjs/saas-starter`).
  `wrapPostgresJs(postgres(url))`, also passed to Drizzle's
  postgres-js driver, runs each write made inside a captured request
  as BEGIN; set_config (correlation id, actor); write; COMMIT, and
  applies the setting at the start of your own `sql.begin` /
  `db.transaction`. The caller's query resolves after COMMIT (a COMMIT
  error rejects it). Reads, cursors, COPY, `sql.file` and
  `sql.reserve()` connections are left untagged (own actions, never on
  another request). `query.cancel()` reaches the running statement.
  Each tagged write is a transaction (BEGIN, set_config, write,
  COMMIT): write latency grows with the database round trip.
- **Next 16 `proxy.ts` is auto-wrapped** like `middleware.ts` (root or
  `src/`, named `proxy` or default export), so page views and the
  correlation seed work on Next 16. Only when the project's `next` is
  16 or newer (before that `proxy.ts` is an ordinary module); other
  files named `proxy.ts` are left alone.
- **Startup line** at the default log level, once per process:
  `[ezlogs] capturing → <host> (key ezl_<first 8>…)`, matching the
  dashboard (Settings → API Keys); tokens not shaped like `ezl_…` get
  no hint. Or `[ezlogs] not capturing: … missing`. The README verify
  step uses it.
- **`redirect_to`** on Server Action events: the same-origin path a
  `redirect()` sent the user to (no query; token-like segments,
  emails and secrets masked). External redirects are not recorded.
  Not used to reclassify.
- **"Name your records"** README step: person names come only from
  `displayNameFor` (e.g. `users: (row) => row.full_name ?? row.username`);
  its function form may now return any value (stringified). The
  installer points at it.

### Fixed
- **Upstash Workflow steps became separate actions.** The new
  destructured-export auto-wrap also wrapped
  `export const { POST } = serve(...)`, so each step delivery after the
  first was recorded as its own actor-less request (the correlation
  header reaches the first delivery only). The loader now leaves a
  destructured export alone when its initializer is `serve` imported
  from `@upstash/workflow` (any subpath); `captureWorkflowRequest`
  records each delivery as a job event on the run's action, as in 0.3.x.
- **DB rows took the actor of whichever scope claimed them.** Several
  scopes can share one correlation id (a job and its request, workflow
  steps, an inbound `x-ezlogs-correlation-id`), and a flush claims every
  row with that id, so a row written by one user could ship with
  another user's actor. Each row now carries the actor id its writer
  stored (`ezlogs.actor_id`, set by the patched `pg`, `wrapPostgresJs`
  and now also `ezlogsPrisma()`); the claimer only adds its label /
  kind when it is the same id. A row with no stored actor ships with
  none. Behavior change: supabase-js writes (PostgREST can't set
  `ezlogs.actor_id`) and writes made before the request's actor was
  known no longer get a per-row actor; the request's own event still
  has it.
- **Streamed responses lost their DB changes.** tRPC's default
  `httpBatchStreamLink`, AI SDK and SSE routes do their work after the
  handler returns; the agent drained audit rows at return, so the card
  said "no data change" and the rows arrived 5+ minutes later without
  an actor. A route's body is now passed through unchanged (chunk by
  chunk, no buffering) and the request is recorded when the body ends,
  errors (failure) or is cancelled, with the writes made while it
  streamed and the actor. `duration_ms` stays the handler's time.
  On serverless this needs the platform's
  `waitUntil` (Vercel); without it the event ships before the
  response, as before.
- **`<Link>` prefetches were recorded as page views** (123 of 136
  actions in one production app). Next strips its prefetch / RSC
  markers before middleware runs; the agent now counts only page
  loads (`Sec-Fetch-Mode: navigate`, or no Fetch Metadata), and drops
  requests with `Next-Url`, `Sec-Purpose: prefetch`, or the router
  headers. Client-side navigations are no longer page views either:
  in middleware they can't be told apart from prefetches.
- **Leftover audit rows waited for the next request.** The throttled
  sweep (untagged rows, tagged rows older than 5 minutes) now also
  runs on the flush timer for about 5 minutes after the last request,
  so they ship within seconds; an idle app stops querying its database.
- **Server Action failures recorded as success.** A returned
  `{ error: "Invalid email or password" }` (no truthy `success` / `ok`,
  no `data`) and the Next.js docs' form state `{ errors: { field: [...] },
  message }` / `{ errors: [...] }` are now failures. The message is the
  first safe field error, else the state's `message`, with the 0.3.3
  masking (emails and secrets masked, sensitive fields skipped).
  `{ message: "Saved" }`, empty `errors`, `error` beside
  `success: true` / `ok: true` / `data`, a database row (an `id` /
  `created_at` / `updatedAt` key) with an `error` column, and a
  partial success (`{ imported: 97, errors: [...] }`: `errors` counts
  only in a pure form state) stay successes. A returned
  `{ success: false, error }` message is now masked the same way.
- **`next build` failed with the documented install on strict
  TypeScript** (create-t3-app). `ezlogsPrisma()` returned `unknown`
  (TS2345 at `$extends`); it now returns a Prisma extension type that
  works on Prisma 5, 6 and 7 without importing `@prisma/client` types,
  and the extended client keeps its model types. `withEzlogsConfig` is
  generic over the config you pass and returns the same type, so a
  `checkJs` ESM `next.config.js` (`webpack: null` in Next's type) and
  other config wrappers type-check. Type-level regression fixtures run
  in CI (`strict`, `checkJs`; Prisma per major).
- **tRPC errors said only "HTTP 400".** Batch and single tRPC error
  bodies (superjson or plain) now give the zod field error
  (`name: String must contain at least 1 character(s)`) or the error
  message, never the raw zod JSON. "What was sent" no longer shows the
  superjson envelope (`Json name: …`): the input is unwrapped from
  `{ json, meta }`, `{"0":{json}}` and `?input=` (on tRPC routes
  only; a plain JSON `?input=` is parsed too, so its `password` is
  filtered); the `trpc` procedure param is kept. The reason names the
  failing procedure (`post.delete: Not allowed`), and a batch where
  some calls failed (HTTP 207 with a tRPC body) is now a failure; any
  other 207 stays a success. A tRPC error body sent as `text/plain`
  (a batch mixing queries and mutations) keeps its reason instead of
  `HTTP 400`.
- **`install-triggers` ignored `.env`.** It now loads `.env`,
  `.env.local` and `.env.[mode]` like Next.js: the app's `@next/env`
  when present, else dotenv's grammar (quoted values with trailing
  comments, multiline quoted values) with dotenv-expand style
  `${VAR}` expansion. Variables already set win. The connection error
  no longer prints the database password.
- **Sign-in, sign-out and failed logins were invisible.** Login /
  logout / sign-in / sign-out / `/session*` paths are now excluded for
  GET / HEAD only, so the POSTs are captured with params sanitized;
  `/api/auth/session`, `/csrf`, `/providers`, `/_log` stay excluded.
  On auth routes and auth Server Actions, `code`, `state`,
  `verification_code`, `otp*`, `pin`, `token*` are filtered (`code` is
  not globally sensitive); secret query params inside `callbackUrl` /
  `redirect` / `from_page` values are masked everywhere. The Auth.js
  v5 route shape `export const { GET, POST } = handlers` is now
  auto-wrapped, also several such statements or one beside
  `export async function POST`.
- **The installer skipped business tables by name.** A `session(s)`-
  style table is skipped only when it also has a session-store column
  (token, expiry, `sess`, `data`, `payload`, `last_activity`: Auth.js,
  Lucia, Rails, Laravel, connect-pg-simple); verification-token tables
  are always skipped. Every skipped table is printed with the reason.
  At runtime, trigger rows from a session-named table ship only when
  the row has none of those columns, so session stores tracked by an
  older install stay dropped.
- **Failed calls in a tRPC `httpBatchStreamLink` batch were recorded
  as success.** create-t3-app's default link answers 200 with a JSON
  Lines stream; a failed call's error arrives in a later line. On tRPC
  routes (a `trpc` param or a `[trpc]` route path) the agent now reads
  the lines as they pass through (no buffering, no delay, one line of
  at most 16 KB kept) and records the first failed call as a failure
  (a call's own chunk, from the head line's chunk ids, or a rejected
  promise / failed iterable; error-shaped data stays a success),
  named after its procedure (`post.create: UNAUTHORIZED`). Needs the
  body to be followed (see above); otherwise it stays a success.
- **Audit rows older than 24 hours were deleted unsent.** The agent
  pruned rows older than 24 hours, and the sweep skipped them, so rows
  written while no request ran for a day (a cron, another process)
  were lost. The cutoff is now 7 days for both: the sweep sends rows
  up to 7 days old (100 per sweep, oldest first, timestamped with when
  the write happened); older rows are still pruned unsent (2k rows
  every 10 minutes per process), so the table stays bounded. A prune
  that deletes a full batch logs one warning.
- **Wrong request or actor on DB writes and jobs (correlation audit).**
  Four cases put a write or a job on another request, or gave it
  another actor. Each now links correctly or stays unlinked (its own
  action, no actor):
  - *One `pg.Client` shared by concurrent requests.* A tagged write is
    BEGIN, set_config, the write and COMMIT; on a shared client
    another request's queries ran in between, inside that
    transaction, with its id and actor. A query issued on a client
    while the agent's BEGIN..COMMIT runs there now waits for it, as pg
    queues behind any single query (same order). Pools were not
    affected.
  - *A job with no carried actor got its worker's actor.* A BullMQ
    `Worker` created inside a request gave every later job that
    request's actor, and `setActor` in such a job changed the
    request's actor. Every job runner (BullMQ, Inngest, Trigger.dev,
    pgmq, Upstash Workflow) now runs the body in a fresh actor scope:
    only the actor the job carried, or none.
  - *A reused job payload kept the first request's id and actor.* The
    agent wrote the correlation id and signed actor into the caller's
    payload object, so a module-level constant enqueued from later
    requests ran on the first one. BullMQ, Inngest, pgmq and the
    Trigger.dev helper now stamp a copy; the caller's object is never
    written. A correlation id the caller set is still kept.
  - *Async work a request started kept its id forever.* A
    `setInterval` or long-lived object started inside a request tagged
    its writes (and enqueued jobs, outgoing fetches) with that request
    long after it ended. A request's scope now links work for 60 s
    after the request's events are flushed (`after()` / `waitUntil`
    work stays linked); later work runs unlinked.
- **pg cursors and streams broke inside a request.** With
  `patchPgClient`, `client.query(new Cursor(...))` /
  `new QueryStream(...)` / COPY streams / `new pg.Query(...)` on an
  idle client inside a request returned a Promise instead of the
  object, so `.read`, `.pipe` and `.on` failed (since the patch
  shipped, 0.1.x). Submittables are now passed to pg untouched and
  returned, in every state; a write made through one is untagged.
- **`inngest.send` threw "Cls is not a constructor" on Inngest v4.**
  Inngest v3 is supported; the peer range stays `>=3` so v4 apps can still install. On v4,
  `ezlogsInngestMiddleware()` does nothing and logs one warning
  (Inngest jobs aren't captured) instead of crashing the app.
- **Job scopes never ended.** A timer or long-lived object started
  inside a job stayed linked to that job forever. A job's scope now
  ends like a request's: 60 s after the job body finishes.
- **A new correlation scope could read an outer scope's actor.** A
  correlation scope opened inside an expired request now always starts
  with no actor (callers that carry one, like job runners, set it
  inside). Every agent entry point already did this; the guard is now
  in `runWithCorrelation` itself.
- **The documented `actorFromRequest` hook did not compile.** The
  hook's argument was typed `unknown`, so `request.headers.get(...)`
  (docs/auth.md) failed under `strict`. It is now `{ headers: Headers }`,
  which `Request` and `NextRequest` satisfy. On Pages Router API
  routes the hook now gets `{ headers }` as Web `Headers` built from
  `req.headers` (it got the Node `req`, where `headers.get` threw):
  a Pages hook that read `req.headers.cookie` or `req.cookies` must
  read `request.headers.get("cookie")`. `label` may be `undefined`
  (`exactOptionalPropertyTypes`).
- **`wrapBullWorker(new Worker(...))` did not compile with BullMQ 5**
  (`processFn` is protected on its `Worker`). It compiles with BullMQ
  5 and 6 and returns the caller's `Worker` type.
- **Server Action entity names lost a final "s" from singular words.**
  `bulkUpdateEmployeeStatusAction` named the entity `EmployeeStatu`.
  Words ending in `-us` and `-is` (like `-ss`) are kept.

### Docs
- Don't share one `pg.Client` across concurrent requests (use a
  `pg.Pool`): while one request has its own transaction open on it,
  another request's write runs inside that transaction and is
  recorded under the first request. Not fixable in the agent.
- `$extends(ezlogsPrisma())` is the recommended Prisma path, with or
  without a driver adapter; `patchPrismaPgAdapter` is marked legacy.
- `next.config` type fixture: CI checks a typedef mirroring Next's
  `NextConfig` (`next` is not a devDependency); the real-type fixture
  runs where `next` is installed (checked locally against Next 15.5).
- Custom JWT / bearer actor hook recipe (what `id` and `label` mean).
- Merging into an existing `instrumentation.ts` and an already-wrapped
  `next.config` (next-intl, Sentry).
- Supabase `auth.*` / `storage.*` are not tracked; browser-side
  Supabase writes can't be linked to a server request.
- A sign-in has no actor: `actorFromRequest` runs before the handler,
  and the new session cookie exists only in the response (Rails reads
  the actor after the request).

## [0.3.4] — 2026-11-16

Wire format unchanged. **Upgrade steps:** none.

### Fixed
- **Plain Node ESM processes had no request scope.** The ESM build
  loaded `node:async_hooks` through `require`, which does not exist
  there, so a `"type": "module"` process (a BullMQ worker, a script)
  fell back to one shared variable: jobs and requests running at the
  same time could lose or swap their correlation id and actor. The
  agent now gets `AsyncLocalStorage` from `process.getBuiltinModule`
  first (Node >= 20.16 / 22.3), then `require`. Inside Next.js and in
  CommonJS nothing changes. If neither works on Node, it warns once
  instead of silently sharing; Edge stays quiet as before.

## [0.3.3] — 2026-11-16

Wire format unchanged. **Upgrade steps:** none (no SQL changed, no
usage change). BullMQ / Inngest workers need the same
`EZLOGS_PROJECT_TOKEN` as the app to verify the actor.

### Added
- **Actor for BullMQ jobs and Inngest functions.** The signed actor
  token Upstash Workflow uses since 0.3.2 now also travels in BullMQ
  `job.data` and Inngest `event.data` (`ezlogs_actor`), after the late
  Supabase actor fallback, and the worker runs the body as that person
  only when it verifies. Human actors only; stripped from the job's
  `arguments`. BullMQ adds on a queue keep their call order.

### Fixed
- **Pooled `pg` writes could carry another request's correlation.**
  With every pool client busy, pg-pool ran a queued `pool.query` from
  the request that released a client, so the write was tagged with
  that request's correlation id and actor (Drizzle node-postgres,
  `@prisma/adapter-pg`). `Pool.connect` callbacks now run in their
  caller's async context.
- **"Validation error" hid the real reason.** A 4xx body or a Server
  Action result like `{ error: "Validation error", details: [...] }`
  now reports the first specific message (zod / valibot issues,
  `fieldErrors`, `formErrors`) as `"name: Name is required"`. A thrown
  ZodError reports its first issue, or "Validation failed", never the
  raw JSON issue list. Messages only, never input values: quoted
  `received` values are masked, issues on sensitive-looking fields and
  field-less messages naming a secret are skipped; masked and capped at
  200 characters.

## [0.3.2] — 2026-11-16

Wire format unchanged. **Upgrade steps:** none (no SQL changed, no
usage change).

### Fixed
- **`next build` fails with the documented `wrapQStashClient`.** Its
  parameter type rejected `@upstash/qstash` 2.12's generic
  `publishJSON<TBody, TRequest>` (TS2345 / TS2740), so any app with a
  typed QStash getter failed the build's type check (`next dev` skips
  it). The wrapper now accepts any client and returns the caller's own
  client type. A `tsc --noEmit` fixture against the real
  `@upstash/qstash` and `@upstash/workflow` types runs in the test suite.
  The wrapper also keeps headers passed as a `Headers` instance or an
  entry list (they were dropped when the correlation id was added).
- **Upstash Workflow steps lose the actor.** Writes made in workflow
  steps after the response (production, where QStash delivers the
  steps) had the right correlation but no actor: only the correlation
  id travelled with the run, and job scopes never had an actor. The
  wrappers now carry the actor id next to the correlation id (header +
  run id, signed with the project token and bound to the correlation
  id). `captureWorkflowRequest` runs the step as that actor only when
  the signature verifies. The late Supabase actor fallback runs before
  the run starts, so it is known in time. With no verified actor the
  writes keep an empty actor, as before. Only the id travels, so an
  agent / hybrid actor or one with a `principal` is not carried (it
  would arrive looking human); those steps keep an empty actor.
- **Supabase actor fallback could read another request's user.** The
  "current Supabase client" used for `actorFromSupabase` was one
  process-wide slot, so under concurrency request A could resolve
  request B's user. A client created inside a request is now kept in
  that request's scope and only that scope reads it (the process-wide
  slot is used only outside any scope). A "no user" answer is
  remembered per request until a new client is created, so `getUser()`
  is not called again on every publish / trigger.
- **Inngest job events had no `job_class`.** In inngest v3 `fn.id` is a
  method, so a function was sent and dropped by JSON. The middleware
  now calls it, falls back to `fn.opts.id`, and still reads the older
  string shape.

## [0.3.1] — 2026-11-16

Wire format unchanged. **Upgrade steps:** none (no SQL changed).

### Fixed
- **jsonb bookkeeping no longer buries the real change.** Nested
  leaves whose key only records a write (`created_at` / `updated_at`
  style keys, `synced_at` / `last_updated_at` / `modified_at` stamps,
  numeric `version` / `lock_version` / `__v` counters) are
  dropped, so `field_sources.job_title.updated_at` is never sent and a
  touch-only jsonb update sends no event. Within a column, value
  changes rank before keys that were added or removed (the 20-leaf cap
  applies after ranking), and the record's own columns come before any
  dotted leaf. Soft-delete style names (`deleted_at`, `archived_at`),
  nested `id`s and other business keys (`subscription.expires`) are
  kept.
- **Upstash Workflow: every step delivery joins the request.**
  `@upstash/workflow` (1.3.x) sends the trigger's headers with the
  first delivery only; later steps, `context.call` results and parallel
  steps arrive without them, so each run's last delivery became its own
  action. `wrapWorkflowClient` now also mints the run id as
  `wfr_<correlation id>_<24 hex>` (only when you don't pass a
  `workflowRunId`; 96 random bits, because Upstash silently starts no
  run for a reused run id), and `captureWorkflowRequest` reads the correlation
  from `Upstash-Workflow-RunId` when the header is missing. Same rules
  as the header: agent id format only, at most 24 hours old, inside
  `serve()` after the signature check. Tested against the real SDK and
  a fake QStash server delivering every step.

### Added
- **Self-check for untagged database writes.** With the trigger path,
  a client the agent can't tag (a plain `new PrismaClient()` without
  `$extends(ezlogsPrisma())`, a worker process that never called
  `ezlogs.init`, a second copy of `pg`) splits each action in two: the
  request without record names, and its DB rows as an actor-less
  action. When a request or job claims none of its own rows while
  untagged rows were written during it, five times over at least two
  minutes, and the process has never claimed a tagged row, the agent
  logs one warning naming the likely fix (worded for jobs in a worker;
  another process writing at the same time can also cause it). At most
  one check per 10 seconds and 50 per process. Rows are still never attributed to a request by guessing.
  (`pg` used directly was already auto-tagged when `DATABASE_URL` is
  set; the warning also covers an app that loads its own `pg` copy.)

### Install
- When `npx` / `bunx` run a downloaded copy although the project has
  `ezlogs-nextjs` installed (lockfile bin entries older than 0.3.0,
  seen with bun and a `file:` dependency), the CLI says so and prints
  the command that runs the project's copy
  (`node node_modules/ezlogs-nextjs/bin/install-triggers.cjs install-triggers`),
  also when it then fails for a missing `pg`.

### Package
- tsup now splits shared code into chunks instead of copying it into
  every subpath bundle: 2.09 MB -> 1.3 MB unpacked. Every subpath was
  checked with `require` and `import` from the packed tarball.

## [0.3.0] — 2026-11-16

Wire format unchanged: new information rides on existing optional
fields (`arguments`, `display_name`, `error_message`, `resource_ids`,
dotted attribute names).

**Upgrade steps:** none from 0.2.x — no SQL changed, so
`install-triggers` does not need a re-run. From 0.1.x follow the 0.2.0
steps below. Three behavior changes to know about:
- Soft-delete columns (`deleted_at`, `deletedAt`, `archived_at`, …) are
  now sent as changes.
- Upstash: `wrapQStashClient` now forwards `x-ezlogs-correlation-id`
  (was `x-correlation-id`); the worker side reads both, so messages
  queued by 0.2.x still link.
- A Server Action that returns a failure (`{ success: false, error }`)
  no longer reports `status_code: 500`; it has no status code, the
  failure is in `outcome` + `error_message`.

### Fixed — capture gaps
- **DB writes inside background jobs are captured under the job's
  action** (the request that enqueued it). `wrapBullWorker` now wraps
  the Worker's processor (BullMQ 4/5 `processFn`) instead of only
  listening to `completed` / `failed`; Trigger.dev, Supabase Queues and
  Upstash Workflow already ran the body in scope. Every job runner now
  sends the job's audit rows when the job finishes (before, nothing in
  a job process ever read them), claiming only rows written since the
  job started, so the enqueuing request keeps its own rows and nothing
  is sent twice when the reader can't DELETE. Inngest middleware can't
  wrap the body: `runInsideInngestCorrelation(event, fn)` now does, and
  flushes. BullMQ control flow (`DelayedError`, `WaitingError`,
  `WaitingChildrenError`, rate limiting) is re-thrown without a failure
  event; failures where the processor never ran (`maxStartedAttempts`)
  are still reported via the `failed` event, once. Verified against
  real Redis on BullMQ 5.76 and 6.7 (CI runs both): processor swap,
  abort-signal passing, control-flow errors, rate limiting, sandboxed
  processors, concurrency isolation. A Worker without BullMQ's
  `processFn` / `callProcessJob` internals falls back to the 0.2.x
  `completed` / `failed` listeners (job events only), with one debug
  log.
- **Upstash Workflow runs started with `Client.trigger()`** join the
  request that started them: new `wrapWorkflowClient(client)` sends
  the correlation id as a user header, which Upstash re-sends on every
  step. Before, each step delivery became its own URL-titled action.
  `captureWorkflowRequest` accepts only the agent's id format, at most
  24 hours old (it runs inside `serve()`, after the QStash signature
  check; other inbound ids keep the 1-hour limit).
- **json/jsonb changes** are sent per changed leaf as dotted keys
  (`settings.integration_testing_mode: false → true`, depth ≤ 3, ≤ 20
  leaves per column, ≤ 5 when the old value is unknown) instead of
  being dropped. Sensitive nested keys are dropped; secret-shaped
  string values (JWTs, API keys, private keys, card numbers) are
  masked.
- **Record names on DB events.** `display_name` falls back from `name`
  / `title` / `number` to `label` and the record's own number column
  (`invoice_number` on `invoices`), so updates and deletes can name the
  record. Person columns (email, first / last / full name) are never
  used: `display_name` becomes the record name on default (redacted)
  shares and embeds, which mask people. Use `displayNameFor` to opt a
  model in. Never a sensitive column.
- **Prisma extension without triggers:** updates no longer send
  `from: null` (rendered as "changed from empty"); `from` is omitted
  when unknown. Creates send the returned row (DB defaults such as
  `status: "draft"`) over `args.data` (columns a `select` left out),
  deletes the deleted row.
- **Prisma `@@map` duplicates:** with the trigger path wired, the
  extension compared the model name (`Project`) with tracked table
  names (`projects`) and emitted a second, thinner event. It now uses
  the model's table name from Prisma's runtime data model.
- **Soft deletes** were ignored, so a soft delete produced no DB event.
- **Trigger timestamps** from `timestamp without time zone` columns
  (read from the catalog once per table; `*_at` / `*At` names if the
  catalog can't be read) are sent as UTC (`…Z`); they were read as
  local time. Assumes the database session time zone is UTC for values
  Postgres fills in itself (`DEFAULT now()`), the hosted default.
- **Join tables** with a composite primary key get one resource id per
  single-column foreign key (looked up once per table), so the event
  says which records were linked. Such events carry no `display_name`
  (a join row's name must not label the linked record). The catalog
  lookup is retried after a minute if it fails.
- **HTTP:** a thrown route error reports `status_code: 500` (was
  missing); `redirect()` / `notFound()` / `forbidden()` thrown from a
  route or Server Action keep Next's status (307 / 308 / 404 / 403)
  and are not exceptions; a 4xx/5xx JSON response's `error` /
  `message` becomes `error_message` (≤ 200 chars; emails, card
  numbers, JWTs, bearer tokens, private keys and common API key
  prefixes masked) instead of "HTTP 403"; route params (`[id]`) are
  merged into `request_params`; Server Actions report `remote_ip`.
- **Background job `arguments`** (Rails gem parity): the job payload,
  sanitized with the Rails gem's rules, minus the agent's correlation
  key.

### Install
- `npx ezlogs-nextjs install-triggers` / `bunx ezlogs-nextjs …` now run
  the locally installed package (new `ezlogs-nextjs` bin; the old
  `install-triggers` bin still works). Before, npx / bunx found no
  `ezlogs-nextjs` bin locally and downloaded the published package.
  The CLI warns when it runs from outside your project's
  `node_modules`, resolves `pg` from your project, and explains how to
  install it when it is missing.
- README: "which database setup?" table (Supabase, Prisma, Drizzle,
  others), `allowInsecureTransport` for `http://` dev servers, dropped
  vs `"[FILTERED]"` wording.

### Not changed
- RSC / prefetch / `_next` requests stay excluded. Telemetry routes
  (analytics, beacon, vitals, heartbeat…) are still captured and left
  to the server's significance classifier, which already treats them as
  background.

## [0.2.0] — 2026-11-16

Wire format unchanged.

**Upgrade steps (Postgres trigger path), in this order:**
1. `npx ezlogs-nextjs install-triggers --tables=none` **before** deploying
   the new agent. Functions + `ezlogs_audit_log` only: it takes a brief
   lock on `ezlogs_audit_log` alone (writes to tracked tables wait for
   it for that moment), never on your own tables. It empties
   `ezlogs_audit_log` once (0.1.x never deleted rows; they were already
   sent) so the new agent doesn't re-send them — a table comment
   (`ezlogs:0.2`) marks it so later runs never empty it again — and
   locks the table down (RLS, revokes). Behavior is fully 0.2.0 from
   here.
2. Deploy the new agent right after. Rows the old agent already sent in
   between can appear twice.
3. Later, at a quiet moment: `npx ezlogs-nextjs install-triggers`
   (default) re-attaches each pre-0.2.0 trigger once, one table at a
   time (5s lock timeout), to get the fast sensitive-column path. Until
   then those triggers use the slower per-key check.

### Security
- **`ezlogs_audit_log` locked down.** Row-level security on, all
  privileges revoked from `PUBLIC` and Supabase's `anon` /
  `authenticated` (it was readable, writable and deletable through
  PostgREST with the anon key). `ezlogs_track` / `ezlogs_untrack` and
  the trigger function itself are no longer executable by them or
  `PUBLIC` (so no role can attach it to its own table and forge rows;
  already-tracked tables keep auditing). The trigger still writes
  (SECURITY DEFINER, owner bypasses RLS). A reader connecting as a
  different role than the installer needs `GRANT SELECT, DELETE` plus a
  policy; the agent logs one warning with the exact statements when it
  detects that case.
- **Inbound correlation ids are validated.** `x-ezlogs-correlation-id`
  from a request is honored only in the agent's own format
  (`ezl_<13-digit ms>_<8 hex>`) and only if under an hour old; anything
  else gets a fresh id.
- **Card numbers and PINs in positional args.** Luhn-valid 15-16 digit
  values are always masked, other card lengths (13-19) only for
  payment-named actions (`chargeCard`, `checkout`…), so 13-digit
  timestamps and long snowflake ids elsewhere stay visible; 4-8 digit
  values are masked when the action name has a secret word (`setPin`,
  `verifyOtp`, `verify2FA`, `addCard`).
- **Server Action positional arguments are masked.** Unnamed string
  arguments (`signIn(email, password)`) were sent as plaintext `arg0..n`.
  They are now `"[FILTERED]"` unless they have a strict id shape
  (integer, UUID, cuid, cuid2, ULID, nanoid-21).
  Numbers and booleans are kept. Object and FormData arguments keep
  their field names and go through key-based redaction.
- **More sensitive names.** New substring patterns: `passcode`,
  `cardnumber` (HTTP), and `credential`, `passwd`, `passcode`, `apikey`,
  `card_number`, `cardnumber`, `cvv`, `cvc` (DB). New whole-word
  patterns for both: `pin`, `otp`, `totp`, `iban`, `mfa`, `passphrase`.
  camelCase keys are now matched (`apiKey`, `mdmUnlockPin`).
- **Secret columns never reach `ezlogs_audit_log`.** The trigger drops
  sensitive columns before storing a row, and skips updates that only
  touch them.

### Fixed
- **Wrong actor / duplicated DB events under concurrency.** The
  snapshot fallback attributed untagged audit rows to whichever request
  was open (8 concurrent requests produced 35 DB events, each with the
  wrong user). Removed. A request now only emits rows tagged with its
  own correlation id; untagged rows are sent as their own actions, one
  per database transaction, without an actor.
- **Exact correlation for supabase-js / PostgREST writes.** The trigger
  reads the agent's `x-correlation-id` from PostgREST's
  `request.headers`, so `.from()` and `.rpc()` writes join the right
  request. Only the agent's own id format is accepted.
- **`ezlogs_audit_log` no longer grows forever.** Rows are deleted when
  sent; untagged / stale rows (under 24 hours old) are drained by a
  throttled sweep, as their own actions, timestamped with when the write
  happened (`captured_at`); rows older than 24 hours are deleted unsent
  (2k rows every 10 minutes, before the sweep), never re-sent.
- **Startup self-check.** If a Postgres URL is configured but `pg` is
  not installed, or `ezlogs_audit_log` does not exist, the agent logs
  one warning at init and does not run audit-log queries per request.
- **install-triggers no longer locks every table at once.** Each table
  is attached in its own transaction with a 5s lock timeout, and tables
  whose trigger is already current are skipped (no DROP TRIGGER).
- **Trigger cost.** Sensitive column names, the full column-name set
  and a pattern version are precomputed per table at attach time; the
  trigger uses them only while the row's column names still match
  exactly (else it checks every key by name, so renamed or added secret
  columns are still dropped). A 100k-row UPDATE takes ~3.3s with the
  trigger vs ~3.9s on 0.1.x (0.6s with no trigger), instead of ~19s
  with the per-key check.
- **Plain `PrismaClient` writes join the right request.** With
  `new PrismaClient().$extends(ezlogsPrisma())` + triggers, each write
  inside a captured request runs as
  `$transaction([set_config('ezlogs.correlation_id', …), query])`
  (Prisma's RLS-extension pattern), so trigger rows carry the request's
  correlation id. Reads are untouched. Only when the trigger reader is
  wired and the client is Postgres: MySQL / SQLite / SQL Server /
  MongoDB clients and setups without triggers are untouched (no extra
  round trip). An adapter without transactions (e.g. Neon HTTP) is
  detected on the first write, which still succeeds untagged; tagging
  then stays off with one warning. Writes inside a user
  `$transaction` are not tagged (shown as their own actions).
  `ezlogsPrisma()` now returns Prisma's callback-form extension;
  `prisma.$extends(ezlogsPrisma())` usage is unchanged. Verified on
  Prisma 5.22, 6.19 and 7.10 (7 with `@prisma/adapter-pg`).
- **Server Action ids kept.** Positional cuid / cuid2 / ULID / nanoid
  ids (strict shapes, with digit and case checks) are no longer masked.

### Removed
- `databaseSnapshotMode` is ignored (kept in the types, deprecated).
- `takeAuditSnapshot`, `runWithAuditSnapshotScope`,
  `currentAuditSnapshot` exports from `ezlogs-nextjs/triggers`.
  `readAuditRows` no longer takes a snapshot argument and now claims
  (deletes) the rows it returns.

### Added
- `sweepAuditLog`, `pruneAuditLog` exports from `ezlogs-nextjs/triggers`.
