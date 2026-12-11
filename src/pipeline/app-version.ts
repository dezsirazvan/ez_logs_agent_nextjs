/**
 * The version of the app that is running (its deployed git commit), sent with every batch so EZLogs sees when a
 * new one first appears: a deploy. Read once, at init: `appVersion`, else EZLOGS_APP_VERSION, else the commit the
 * host puts in the environment (not in a preview the host marks). Nothing else is read, nothing personal is sent; an app with none sends no version.
 * The same rule as the Rails agent's EzLogsAgent::AppVersion.
 */
/** Host variables that hold the deployed commit at run time (or, for Kamal, the deploy's own version). */
export const HOST_VARIABLES = [
  "KAMAL_VERSION",
  "RENDER_GIT_COMMIT",
  "HEROKU_BUILD_COMMIT",
  "HEROKU_SLUG_COMMIT",
  "RAILWAY_GIT_COMMIT_SHA",
  "VERCEL_GIT_COMMIT_SHA",
  "SOURCE_COMMIT",
] as const;

/** A commit, a tag, a host's deployment id ("<sha>_uncommitted_<hex>" from Kamal on a dirty tree). */
const FORMAT = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,99}$/;
/** Not a version: a host's placeholder. */
const PLACEHOLDERS = new Set(["unknown", "none", "null", "undefined"]);

/**
 * A preview the host marks (a Vercel preview, a pull request's app on Render or Heroku): its commit never reached
 * production, so the host's variables are not read there (an explicit version still is). A preview sharing the
 * production key that the host does not mark reads as a deploy: give previews their own key.
 */
function preview(env: Record<string, string | undefined>): boolean {
  return (!!env.VERCEL_ENV && env.VERCEL_ENV !== "production") || env.IS_PULL_REQUEST === "true" || !!env.HEROKU_PR_NUMBER;
}

export function detectAppVersion(explicit?: string | null): string | null {
  try {
    const env: Record<string, string | undefined> =
      typeof process !== "undefined" && process.env ? (process.env as Record<string, string | undefined>) : {};
    const candidates: Array<string | null | undefined> = [explicit, env.EZLOGS_APP_VERSION];
    if (!preview(env)) {
      candidates.push(...HOST_VARIABLES.map((name) => env[name]));
      // Fly: "registry.fly.io/app:deployment-01H..." names the deploy.
      const fly = env.FLY_IMAGE_REF;
      if (fly && fly.includes(":")) candidates.push(fly.split(":").pop());
    }
    for (const value of candidates) {
      const v = String(value ?? "").trim();
      if (FORMAT.test(v) && !PLACEHOLDERS.has(v.toLowerCase())) return v;
    }
  } catch {
    // never break the app
  }
  return null;
}
