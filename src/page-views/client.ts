// startPageViews(), called once in the browser from the app's own client component:
//
//   "use client";
//   import { useEffect } from "react";
//   import { startPageViews } from "ezlogs-nextjs/page-views/client";
//   export function EzlogsPageViews() { useEffect(() => startPageViews(), []); return null; }
//
// It tells the app's own server (pageViewRoute, at /api/ezlogs/page-view) which page the person
// opened inside the app, by `<Link>`, `router.push` or Back. Only the path, never a query, a
// fragment or anything on the page; the server decides who it was, from the person's own session.
// The component is the app's (its React, its "use client" boundary: Next keeps this package
// external on the server). Self-contained: nothing of the agent's server code reaches the browser.

const ENDPOINT = "/api/ezlogs/page-view";
const PAGE_LOAD_TIMING = "ezlogs-view"; // the middleware recorded this page load already
const PER_MINUTE = 30;
const STARTED = Symbol.for("ezlogs.pageViews");

// What it uses of the browser (the agent builds without the DOM library).
type HistoryMethod = (data: unknown, unused: string, url?: string | URL | null) => void;
interface BrowserWindow {
  [STARTED]?: boolean;
  location: { pathname: string };
  history: { pushState: HistoryMethod; replaceState: HistoryMethod };
  navigator: { sendBeacon?: (url: string, data: string) => boolean };
  fetch: (url: string, init: Record<string, unknown>) => Promise<unknown>;
  addEventListener: (type: string, listener: () => void) => void;
  performance?: { getEntriesByType?: (type: string) => ReadonlyArray<{ serverTiming?: ReadonlyArray<{ name: string }> }> };
}
declare const window: BrowserWindow;

export interface PageViewsOptions {
  /** The route's path, when the app is served under a `basePath` (`"/app/api/ezlogs/page-view"`). */
  endpoint?: string;
}

export function startPageViews(options: PageViewsOptions = {}): void {
  try {
    if (typeof window !== "undefined") start(window, options.endpoint || ENDPOINT);
  } catch {
    // never break the app
  }
}

function start(w: BrowserWindow, endpoint: string): void {
  if (w[STARTED]) return;
  w[STARTED] = true;
  let last: string | null = null;
  let sent = 0;
  let minute = Date.now();

  const report = (path: string) => {
    const now = Date.now();
    if (now - minute > 60_000) {
      minute = now;
      sent = 0;
    }
    if (sent >= PER_MINUTE) return;
    sent += 1;
    const body = JSON.stringify({ path });
    if (!w.navigator.sendBeacon?.(endpoint, body)) {
      void w.fetch(endpoint, { method: "POST", body, keepalive: true, credentials: "same-origin" }).catch(() => undefined);
    }
  };
  // A new page: a path change (a query or hash change, or Next's own replaceState, is the same page).
  const check = () => {
    const path = w.location.pathname;
    if (path === last) return;
    last = path;
    report(path);
  };

  const first = w.location.pathname;
  last = first;
  if (!recordedByServer(w)) report(first);
  for (const name of ["pushState", "replaceState"] as const) {
    const original = w.history[name];
    w.history[name] = function (this: unknown, ...args: Parameters<HistoryMethod>) {
      const result = original.apply(this, args);
      try {
        check();
      } catch {
        // fine
      }
      return result;
    };
  }
  w.addEventListener("popstate", () => {
    try {
      check();
    } catch {
      // fine
    }
  });
}

// The page load the browser made itself was recorded by the app's middleware (Server-Timing). A
// browser that cannot tell (no serverTiming) leaves the first page out: missing beats counted twice.
function recordedByServer(w: BrowserWindow): boolean {
  const entry = w.performance?.getEntriesByType?.("navigation")?.[0];
  if (!entry || !Array.isArray(entry.serverTiming)) return true;
  return entry.serverTiming.some((t) => t.name === PAGE_LOAD_TIMING);
}
