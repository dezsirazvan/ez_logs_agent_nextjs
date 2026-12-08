// Which Prisma clients send their statements through the patched `pg` (a driver adapter,
// `@prisma/adapter-pg`, or any Prisma 7 client on it). Those statements already carry the
// request's tag (patch-pg.ts), so the Prisma extension need not wrap their writes in a
// transaction of its own (prisma.ts). Learned from evidence only: the extension's
// set_config query carries a random probe id per client as its third value; when the pg
// patch sends that query, it records the id here. A client whose probe never reaches the
// patched `pg` (Prisma's own engine) keeps the transaction.
//
// Pinned to globalThis: "ezlogs-nextjs/prisma" is a separate bundle from the pg patch.

export const PROBE_ID = /^ezp_[0-9a-f]{16}$/;
const MAX_PROBES = 1_000;
const KEY = Symbol.for("ezlogs-nextjs:pg-seen-probes");
const seen: Set<string> = ((globalThis as Record<symbol, unknown>)[KEY] ??= new Set<string>()) as Set<string>;

/** The pg patch sent a statement carrying this probe id. */
export function notePgProbe(id: unknown): void {
  if (typeof id !== "string" || !PROBE_ID.test(id) || seen.has(id)) return;
  if (seen.size >= MAX_PROBES) return; // a few clients per process; never grows past this
  seen.add(id);
}

export function pgProbeSeen(id: string): boolean {
  return seen.has(id);
}

export function newPgProbeId(): string {
  const buf = new Uint8Array(8);
  globalThis.crypto.getRandomValues(buf);
  return `ezp_${Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Test-only. */
export function _resetPgProbesForTests(): void {
  seen.clear();
}
