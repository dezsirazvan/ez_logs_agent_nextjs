/**
 * Transport — port of transport.rb.
 *
 * Single HTTP POST. No retries (RetrySender owns that), no buffer
 * interaction, never raises to caller. Returns "success" or "failure".
 *
 * Body: { app_version?, batch_id?, events: Event[] }. Header: Authorization: Bearer <token>.
 * Endpoint: POST <serverUrl>/api/events. Connect/read timeout enforced
 * via AbortController (10s — matches Ruby's read_timeout).
 */

import { noteSendResult } from "./serverless.js";
import { configuration } from "../configuration.js";
import { logger } from "../logger.js";
import type { Event } from "../event-builder.js";

/** "rejected": a refusal sending the same post again can't change (4xx other than 408, 429). */
export type TransportResult = "success" | "failure" | "rejected";

const MAX_BATCH_BYTES = 1_000_000;

/**
 * Events split into posts of at most about 1 MB: the server refuses a post over 5 MB, and with it
 * every event inside, so a busy moment sends several posts, never one refused whole.
 */
export function batches(events: Event[]): Event[][] {
  const result: Event[][] = [[]];
  let size = 0;
  for (const event of events) {
    let bytes = 0;
    try {
      bytes = JSON.stringify(event).length;
    } catch {
      continue; // an event JSON can't encode is dropped alone, never the post with it
    }
    if (size + bytes > MAX_BATCH_BYTES && result[result.length - 1]!.length > 0) {
      result.push([]);
      size = 0;
    }
    result[result.length - 1]!.push(event);
    size += bytes + 1;
  }
  return result.filter((b) => b.length > 0);
}

const REQUEST_TIMEOUT_MS = 10_000;

export const transport = {
  /** batchId: the post's id, the same every time it is sent (RetrySender): a copy the server saved is skipped. */
  async send(events: Event[], batchId?: string): Promise<TransportResult> {
    if (!events || events.length === 0) return "success";

    const config = configuration();
    const serverUrl = config.serverUrl;
    if (!serverUrl) {
      logger.error("Transport: serverUrl not configured");
      return "failure";
    }

    // No key, no post (0.4.35): the startup line said "not capturing", and nothing leaves the app. Dropped at
    // once, as a refusal would be (EZLogs keeps nothing sent without a key).
    if (!config.projectToken) return "rejected";

    const url = `${stripTrailingSlash(serverUrl)}/api/events`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.projectToken}`,
      };

      const response = await fetch(url, {
        method: "POST",
        headers,
        // The app's version (detectAppVersion), when known: EZLogs sees a deploy when a new one first arrives.
        // Keys absent when unknown (JSON.stringify drops undefined), in the Ruby agent's order.
        body: JSON.stringify({ app_version: config.appVersion || undefined, batch_id: batchId, events }),
        signal: controller.signal,
      });

      if (response.status >= 200 && response.status < 300) {
        logger.debug(`Transport send succeeded (${response.status})`);
        if (response.status === 207) await reportRefusedEvents(response);
        noteSendResult(true);
        return "success";
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        logger.error(`Transport send refused (${response.status}), not retried`);
        noteSendResult(false);
        return "rejected";
      }
      logger.error(`Transport send failed (${response.status})`);
      noteSendResult(false);
      return "failure";
    } catch (error) {
      const desc = describeError(error);
      logger.error(`Transport send failed: ${desc}`);
      noteSendResult(false);
      return "failure";
    } finally {
      clearTimeout(timer);
    }
  },
};

// A 207 is a post EZLogs answered but kept only part of (or none): its events are not sent again (they
// would be refused again), so the first refusal is written to the app's log, at the first one in a process
// and then at most once an hour. The server's words name a rule, never a value from the event. Pinned to
// globalThis like the logger's state (one clock for every bundle copy).
const REFUSED_LOGGED_KEY = Symbol.for("ezlogs-nextjs:refused-logged-at");
export const REFUSED_LOG_MS = 3_600_000;

async function reportRefusedEvents(response: Response): Promise<void> {
  try {
    const g = globalThis as unknown as Record<symbol, number | undefined>;
    const now = Date.now();
    const last = g[REFUSED_LOGGED_KEY];
    if (last !== undefined && now - last < REFUSED_LOG_MS) return;
    g[REFUSED_LOGGED_KEY] = now;

    const body = (await response.json()) as { created?: unknown; errors?: unknown };
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    const firstEntry = errors[0] as { messages?: unknown } | undefined;
    const first = Array.isArray(firstEntry?.messages) ? firstEntry.messages[0] : undefined;
    const created = Number(body?.created) || 0;
    logger.error(
      `Transport: EZLogs kept ${created} event(s) of a post and refused ${errors.length}` +
        (first !== undefined ? `, the first because: ${String(first).slice(0, 300)}` : "") +
        ". Update ezlogs-nextjs; if it stays, write to hello@ezlogs.io (written once an hour at most)",
    );
  } catch {
    // a body we can't read never fails the send
  }
}

/** Test-only: forget when a refusal was last logged. */
export function resetRefusedLog(): void {
  delete (globalThis as unknown as Record<symbol, number | undefined>)[REFUSED_LOGGED_KEY];
}

function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "request timed out";
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}
