// Which hosts get the x-correlation-id header (outgoing-fetch.ts): only the app's own services, never a
// third party (Stripe, OpenAI, AWS), whose strict APIs may refuse or sign an unknown header. Same rule as
// the Rails agent (lib/ez_logs_agent/own_hosts.rb):
//   - the app's internal network: localhost, private and loopback addresses, a name without a dot (a
//     Docker or Kubernetes service), *.internal, *.local, *.lan, *.svc, *.cluster.local;
//   - the hosts this app answers on and their subdomains: seen on its incoming requests, and named by its
//     settings (VERCEL_URL, VERCEL_PROJECT_PRODUCTION_URL, VERCEL_BRANCH_URL, NEXT_PUBLIC_SITE_URL,
//     NEXT_PUBLIC_APP_URL, APP_URL, SITE_URL), so a worker that never answers a request knows them too;
//   - its own Supabase project and Upstash Redis (outbound-capture.ts): a supabase-js write carries the
//     header to PostgREST, where the database install reads it to join the write to its request;
//   - the hosts in `correlationHosts` ("api.example.com", or "*.example.com" for every subdomain).
// Anything else gets no header: the call is still recorded, it just isn't joined to another service.
import { configuration } from "../configuration.js";
import { isOwnDataStore } from "./outbound-capture.js";

const INTERNAL_SUFFIXES = [".localhost", ".internal", ".local", ".lan", ".svc", ".cluster.local"];
// The app's own hosts, newest last; a few are enough (a request's Host is the client's to choose). On
// globalThis: Next loads this module once per chunk, and the fetch patch (instrumentation) must see the
// hosts noted by a route's chunk.
const SERVED_MAX = 20;
const SERVED_KEY = Symbol.for("ezlogs-nextjs:served-hosts");
const SETTINGS = ["VERCEL_URL", "VERCEL_PROJECT_PRODUCTION_URL", "VERCEL_BRANCH_URL", "NEXT_PUBLIC_SITE_URL", "NEXT_PUBLIC_APP_URL", "APP_URL", "SITE_URL"];
let settingsHosts: string[] | null = null;

function servedList(): string[] {
  const g = globalThis as unknown as Record<symbol, string[] | undefined>;
  return (g[SERVED_KEY] ??= []);
}

// The hosts the app's own settings name ("myapp.vercel.app", "https://myapp.com").
function hostsFromSettings(): string[] {
  if (settingsHosts) return settingsHosts;
  const env = typeof process !== "undefined" ? process.env ?? {} : {};
  settingsHosts = SETTINGS.map((name) => env[name])
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => {
      try {
        return normalize(new URL(v.includes("://") ? v : `https://${v}`).hostname);
      } catch {
        return "";
      }
    })
    .filter((h) => h !== "" && !isInternal(h));
  return settingsHosts;
}

export function isOwnHost(host: string | null | undefined): boolean {
  try {
    const name = normalize(host);
    if (!name) return false;
    return isInternal(name) || isServed(name) || isOwnDataStore(name) || isConfigured(name);
  } catch {
    return false;
  }
}

/**
 * A host this app answered a request on (its Host or X-Forwarded-Host, with or without a port),
 * learned only on Vercel, which routes by Host (a request reaching the app came for one of its
 * own domains). Self-hosted, Host is whatever a client sends: a request with `Host:
 * api.stripe.com` would make the app's calls to Stripe carry the header. The app's own settings
 * (VERCEL_URL, APP_URL, …) and `correlationHosts` name its hosts in any case.
 */
export function noteOwnHost(hostHeader: string | null | undefined): void {
  try {
    if (typeof process === "undefined" || process.env?.VERCEL !== "1") return;
    // The last value of a forwarded list, as Rack 3 reads it (the one the nearest proxy set).
    const values = String(hostHeader ?? "").split(",");
    const name = normalize(stripPort(values[values.length - 1] ?? ""));
    const served = servedList();
    if (!name || isInternal(name) || served[served.length - 1] === name) return;
    const at = served.indexOf(name);
    if (at >= 0) served.splice(at, 1);
    served.push(name);
    if (served.length > SERVED_MAX) served.splice(0, served.length - SERVED_MAX);
  } catch {
    // never disturb a request
  }
}

export function resetOwnHosts(): void {
  servedList().length = 0;
  settingsHosts = null;
}

function normalize(host: string | null | undefined): string {
  return String(host ?? "").trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
}

function stripPort(hostHeader: string): string {
  const value = hostHeader.trim();
  if (value.startsWith("[")) return value.slice(0, value.indexOf("]") + 1); // [::1]:3000
  const colons = value.split(":").length - 1;
  return colons === 1 ? value.slice(0, value.indexOf(":")) : value;
}

function isInternal(host: string): boolean {
  if (host === "localhost" || (!host.includes(".") && !host.includes(":"))) return true;
  if (INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  return isPrivateAddress(host);
}

// Private, loopback, link-local and shared (CGNAT, Tailscale) addresses, also written as IPv4-mapped IPv6.
function isPrivateAddress(host: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ipv4Of(host));
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (!host.includes(":")) return false;
  return host === "::1" || /^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host);
}

// An IPv4-mapped IPv6 address as IPv4: "::ffff:10.0.0.1", or as the URL parser writes it, "::ffff:a00:1".
function ipv4Of(host: string): string {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (dotted) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!hex) return host;
  const [hi, lo] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)];
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function isServed(host: string): boolean {
  return [...servedList(), ...hostsFromSettings()].some((own) => host === own || host.endsWith(`.${own}`));
}

function isConfigured(host: string): boolean {
  return (configuration().correlationHosts ?? []).some((raw) => {
    const pattern = normalize(raw);
    if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
    return pattern !== "" && host === pattern;
  });
}
