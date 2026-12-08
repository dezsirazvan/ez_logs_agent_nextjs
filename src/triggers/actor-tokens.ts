// Opaque actor tokens for the statement tag (patch-pg.ts).
//
// The tag a statement carries names its writer by a random token
// (`ezt_` + 16 hex), never by the person's id: a statement's text reaches
// the database's logs, pg_stat_activity and APM spans, and a person's id
// (sometimes an email) must not. Only this process maps a token back to
// the actor, and only while it holds it (bounded, least recently used dropped first).
// A row whose token is unknown here (written before a restart, or by
// another serverless instance, and swept later) keeps its correlation and
// has no actor: unknown, never wrong.
//
// Pinned to globalThis: the Prisma and postgres.js entry points are
// separate bundles with their own copy of this module.

import type { ActorContext } from "../configuration.js";

export const ACTOR_TOKEN = /^ezt_[0-9a-f]{16}$/;
const MAX_TOKENS = 50_000;
const KEY = Symbol.for("ezlogs-nextjs:actor-tokens");
const tokens: Map<string, ActorContext> = ((globalThis as Record<symbol, unknown>)[KEY] ??=
  new Map<string, ActorContext>()) as Map<string, ActorContext>;

interface TokenHolder {
  actorToken?: { actorId: string; token: string };
}

/** The scope's token for this actor: one per scope and actor id, made on first use. */
export function actorTokenFor(scope: TokenHolder, actor: ActorContext | null): string | null {
  if (!actor?.id) return null;
  const held = scope.actorToken;
  if (held && held.actorId === actor.id && tokens.has(held.token)) {
    tokens.delete(held.token); // to the end: the oldest-used token is the one dropped
    tokens.set(held.token, actor); // the newest label / kind for this id
    return held.token;
  }
  const buf = new Uint8Array(8);
  globalThis.crypto.getRandomValues(buf);
  const token = `ezt_${Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  if (tokens.size >= MAX_TOKENS) {
    const oldest = tokens.keys().next().value;
    if (oldest !== undefined) tokens.delete(oldest);
  }
  tokens.set(token, actor);
  scope.actorToken = { actorId: actor.id, token };
  return token;
}

/**
 * The actor a stored row names: a token is resolved here (null when this
 * process does not hold it); a plain id (the set_config path: Prisma,
 * postgres.js) stays as it is. The claimer adds its label / kind only for
 * the same id.
 */
export function storedActor(stored: string | null | undefined, claimer: ActorContext | null): ActorContext | null {
  if (!stored) return null;
  if (ACTOR_TOKEN.test(stored)) return tokens.get(stored) ?? null;
  return claimer?.id === stored ? claimer : { id: stored };
}

/** Test-only. */
export function _resetActorTokensForTests(): void {
  tokens.clear();
}
