# Troubleshooting

## No events showing up

1. **Confirm the agent initialized.** Look for this in your dev-server
   logs:

   ```
   [ezlogs] capturing → app.ezlogs.io (key ezlsrv_a1b2c3d4…)
   ```

   `[ezlogs] not capturing: projectToken missing …` means the env
   vars didn't reach `ezlogs.init`. If neither line appears,
   `ezlogs.init` didn't run — check `instrumentation.ts`
   is at the project root (or `src/`) and that `process.env.NEXT_RUNTIME
   === "nodejs"` is true.

2. **Enable debug logging:**

   ```ts
   ezlogs.init({
     // ...
     logLevel: "debug",
   });
   ```

   Restart and watch for `[ezlogs] Transport send succeeded (202)`
   after each request.

3. **Verify network connectivity:**

   ```bash
   curl -I $EZLOGS_SERVER_URL
   ```

## `Module not found: Can't resolve './page.tsx.tsx'`

A Turbopack path-doubling bug. The agent guards against this on its
own rules; if you've customized `next.config.js` with your own
`turbopack.rules`, narrow your rule's content condition or scope.

## Auth events not captured

Sign-in routes (`/api/auth/*`, `*/login*`, `*/sign-in*`, `*/signin*`,
`/session*`) are excluded for **GET / HEAD only** (a sign-out route is
never excluded, whatever its method, and neither are the links that sign
someone in: `GET /api/auth/callback/<provider>`, Better Auth's
`/api/auth/oauth2/callback/<id>` and `/api/auth/magic-link/verify`, and its email
verification link `/api/auth/verify-email`): page
loads and session polls would otherwise flood the dashboard. POSTs (sign-in, sign-up,
sign-out, failed logins) ARE captured, with passwords and tokens
filtered. `/api/auth/session`, `/csrf`, `/providers` and `/_log` are
skipped on every method. If you've added your own exclusion that
covers `POST`, remove it.

## Inline `"use server"` action not captured

The auto-wrap finds an inline action (a function whose body opens with
`"use server"`) in any server file of the app, from 0.4.38 (before, only
in `page`, `layout`, `template`, `loading`, `error`, `default` and
`not-found` files). It needs a name: a named function (`async function
save()`, `const save = async () =>`), or an anonymous one whose first
statement calls something (`await signOut()` reads "signOut"). Next.js
15.0 to 15.2 with Turbopack in development do not wrap inline actions at
all. Otherwise wrap it manually with `captureServerAction`.

## HTTP 401 from the EZLogs server

1. Verify your API key in the EZLogs dashboard under
   **Install & keys**.
2. Check for whitespace in `projectToken`: `"ezl_abc123"` not
   `" ezl_abc123 "`.
3. Confirm the key hasn't been revoked.

## Events appearing late

Normal. Events flush every 3 seconds by default. To reduce latency at
the cost of more network calls, set `sendInterval: 1000`.

## Buffer warnings

```
[ezlogs] Buffer full, dropping oldest event
```

Your app generates events faster than they can be sent. Increase
`bufferSize` or `sendInterval`, or disable a noisy capture type
(`captureDb: false` in a write-heavy app).

## "serverUrl is not HTTPS" warning

The agent warns at init time when `serverUrl` is `http://` against a
non-local host — a typo like `http://app.ezlogs.io` would silently
ship events in cleartext. If you're intentionally pointing at a
non-HTTPS internal endpoint, set `allowInsecureTransport: true` to
suppress.
