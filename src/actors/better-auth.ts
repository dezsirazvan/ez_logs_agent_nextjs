// Better Auth actor extractor.
//
// Usage in a customer's instrumentation.ts (inside the `nodejs` branch, like the others):
//
//   const { auth } = await import("@/lib/auth");
//   ezlogs.init({ actorFromRequest: betterAuthActor({ auth }) });
//
// Asks Better Auth for the session of the request's own headers (`auth.api.getSession({ headers })`), so a
// sign-in's new cookie, which only the request the agent asks about after the handler carries, names the
// person too. Read-only (never refreshes the session); a failed lookup returns null and never crashes the host.

import type { ActorContext, ActorFromRequest } from "../configuration.js";
import { logger } from "../logger.js";

interface BetterAuthSession {
  user?: { id?: unknown; name?: unknown; email?: unknown } | null;
}

export interface BetterAuthActorOptions {
  /** The `auth` your app made with `betterAuth({ … })`. */
  auth: {
    api: {
      getSession: (args: { headers: Headers; query?: { disableRefresh?: boolean } }) =>
        Promise<BetterAuthSession | null> | BetterAuthSession | null;
    };
  };
}

export function betterAuthActor(options: BetterAuthActorOptions): ActorFromRequest {
  return async (request): Promise<ActorContext | null> => {
    try {
      const raw = (request as { headers?: unknown } | null)?.headers;
      if (!raw) return null;
      const headers = raw instanceof Headers ? raw : new Headers(raw as ConstructorParameters<typeof Headers>[0]);
      // Read only: never refresh the session (Better Auth would extend its expiry in the app's database and set a
      // cookie on a request the app may never have asked about).
      const session = await Promise.resolve(options.auth.api.getSession({ headers, query: { disableRefresh: true } }));
      const user = session?.user;
      if (!user) return null;

      // A string id, or a number one (Better Auth's numeric ids).
      const id = (typeof user.id === "string" && user.id.length > 0) || typeof user.id === "number" ? String(user.id) : null;
      if (!id) return null;
      const label = (typeof user.name === "string" && user.name) || (typeof user.email === "string" && user.email) || undefined;
      return label ? { id, label } : { id };
    } catch (error) {
      logger.debug(`betterAuthActor: extraction failed (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
  };
}
