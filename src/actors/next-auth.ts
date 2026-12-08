// NextAuth.js (v4) actor extractor.
//
// Usage in a customer's instrumentation.ts:
//
//   import { ezlogs } from "ezlogs-nextjs";
//   import { nextAuthActor } from "ezlogs-nextjs/actors";
//   import { authOptions } from "@/lib/auth";  // user's NextAuth config
//
//   ezlogs.init({
//     // ...
//     actorFromRequest: nextAuthActor({ authOptions }),
//   });
//
// Lazy-imports `next-auth/next` so apps that don't use NextAuth pay
// nothing. For Auth.js v5+ apps that colocate `auth.ts` with the app,
// use `authJsActor` instead.

import type { ActorContext, ActorFromRequest } from "../configuration.js";
import { logger } from "../logger.js";
import { SESSION_COOKIE } from "./auth-js.js";

interface NextAuthSessionUser {
  id?: string | null;
  email?: string | null;
  name?: string | null;
}

interface NextAuthSession {
  user?: NextAuthSessionUser | null;
}

export interface NextAuthActorOptions {
  /**
   * The same NextAuth config the customer passes to the auth handler
   * (`/api/auth/[...nextauth]/route.ts`). We pass it straight through
   * to `getServerSession`.
   */
  authOptions: unknown;
}

/**
 * Returns an `ActorFromRequest` that resolves the current user via
 * `getServerSession(authOptions)`. Returns null on no session, on any
 * thrown error, or when `next-auth` isn't installed.
 */
export function nextAuthActor(
  options: NextAuthActorOptions,
): ActorFromRequest {
  return async (request): Promise<ActorContext | null> => {
    try {
      // `next-auth/next` is the v4 server-side entry point. Dynamic
      // import dodges bundler resolution since `next-auth` is an
      // optional peer dep.
      const specifier = "next-auth" + "/next";
      const mod = (await (Function(
        "s",
        "return import(s)",
      ) as (s: string) => Promise<unknown>)(specifier)) as {
        getServerSession: (...args: unknown[]) => Promise<NextAuthSession | null>;
      };
      if (typeof mod?.getServerSession !== "function") return null;

      let session = await mod.getServerSession(options.authOptions);
      // `getServerSession(authOptions)` reads the cookies Next received. A sign-in's session cookie exists only in
      // the request the agent asks about after the handler (capture.ts retryActorHookWithNewCookies): read that
      // request's own cookies with NextAuth's own (req, res, options) form, as an API route does.
      const headers = (request as { headers?: Headers } | null)?.headers;
      const cookie = typeof headers?.get === "function" ? headers.get("cookie") ?? "" : "";
      if (!session?.user && SESSION_COOKIE.test(cookie)) {
        const cookies = Object.fromEntries(
          cookie.split(";").map((part) => part.trim()).filter((part) => part.includes("=")).map((part) => {
            const at = part.indexOf("=");
            const raw = part.slice(at + 1);
            // Another cookie's malformed escape never costs the person: kept as it came.
            let value = raw;
            try {
              value = decodeURIComponent(raw);
            } catch {
              value = raw;
            }
            return [part.slice(0, at), value];
          }),
        );
        const req = { headers: Object.fromEntries(headers as unknown as Iterable<[string, string]>), cookies };
        // Read-only: whatever NextAuth would set on a response here goes nowhere.
        const res = { getHeader: () => undefined, setHeader: () => undefined };
        session = await mod.getServerSession(req, res, options.authOptions);
      }
      const user = session?.user;
      if (!user) return null;

      const id = (user.id ?? user.email) || null;
      if (typeof id !== "string" || id.length === 0) return null;

      const label =
        (typeof user.name === "string" && user.name) ||
        (typeof user.email === "string" && user.email) ||
        undefined;

      return label ? { id, label } : { id };
    } catch (error) {
      logger.debug(
        `nextAuthActor: extraction failed (${error instanceof Error ? error.message : String(error)})`,
      );
      return null;
    }
  };
}
