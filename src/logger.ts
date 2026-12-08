/**
 * Internal logger for the agent.
 *
 * Mirrors EzLogsAgent::Logger: prefixed messages, `:warn` default level,
 * never throws. The host app must never see an exception from logging.
 */

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

// The agent gets duplicated across Next's app-ssr / app-rsc / edge
// layers — each layer evaluates index.js separately, so a
// module-local `let currentLevel` ends up with one copy per layer.
// `setLogLevel("debug")` from `instrumentation.ts` runs in the node
// layer; the per-Server-Action `logger.debug(...)` runs in app-rsc.
// Without globalThis-pinning, the latter sees the default "warn" and
// silently swallows everything. Same fix we use for correlation
// storage and the global config singleton.
const LEVEL_KEY = Symbol.for("ezlogs-nextjs:log-level");

interface GlobalWithLogLevel {
  [LEVEL_KEY]?: LogLevel;
}

function readLevel(): LogLevel {
  const g = globalThis as unknown as GlobalWithLogLevel;
  return g[LEVEL_KEY] ?? "warn";
}

export function setLogLevel(level: LogLevel): void {
  (globalThis as unknown as GlobalWithLogLevel)[LEVEL_KEY] = level;
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[readLevel()];
}

function safeWrite(level: LogLevel, message: string): void {
  try {
    if (!shouldLog(level)) return;
    const line = `[ezlogs] ${message}`;
    if (level === "error" || level === "warn") {
      // eslint-disable-next-line no-console
      console.error(line);
    } else {
      // eslint-disable-next-line no-console
      console.log(line);
    }
  } catch {
    // logging must never crash
  }
}

// A warning or an error repeated (EZLogs unreachable, a revoked key, one bad row in a
// long loop) is written once a minute with how many like it were left out, never once
// each: the app's logs must never fill with ours. Messages alike once their numbers are
// ignored. Pinned to globalThis like the level (one budget for all bundle copies).
const THROTTLE_KEY = Symbol.for("ezlogs-nextjs:log-throttle");
const THROTTLE_MS = 60_000;
const THROTTLE_KEYS = 200;

function throttledWrite(level: LogLevel, message: string): void {
  try {
    const g = globalThis as unknown as Record<symbol, Map<string, { at: number; left: number }> | undefined>;
    const seen = (g[THROTTLE_KEY] ??= new Map());
    const key = `${level}:${String(message).replace(/\d+/g, "#").slice(0, 160)}`;
    const now = Date.now();
    const entry = seen.get(key);
    if (entry && now - entry.at < THROTTLE_MS) {
      entry.left++;
      return;
    }
    if (seen.size >= THROTTLE_KEYS) seen.clear();
    seen.set(key, { at: now, left: 0 });
    const left = entry?.left ?? 0;
    safeWrite(level, left > 0 ? `${message} (and ${left} more like this in the last minute)` : message);
  } catch {
    // logging never breaks the app
  }
}

/** @internal test-only */
export function _resetLogThrottleForTests(): void {
  (globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>)[THROTTLE_KEY]?.clear();
}

export const logger = {
  debug: (message: string) => safeWrite("debug", message),
  info: (message: string) => safeWrite("info", message),
  /** An info line that also shows at the default `warn` level (startup confirmation). */
  notice: (message: string) => {
    try {
      // eslint-disable-next-line no-console
      if (shouldLog("warn")) console.log(`[ezlogs] ${message}`);
    } catch {
      // logging must never crash
    }
  },
  warn: (message: string) => throttledWrite("warn", message),
  error: (message: string) => throttledWrite("error", message),
};
