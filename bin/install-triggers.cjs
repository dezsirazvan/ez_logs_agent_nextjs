#!/usr/bin/env node
// CLI for `npx ezlogs-nextjs install-triggers` (also installed as the
// `install-triggers` bin) and `npx ezlogs-nextjs uninstall-triggers`.
//
// Lazy-imports the dist CJS bundle + `pg` so we don't load either when
// the customer is just installing the package. `pg` is resolved from
// the customer's project first (the directory the command runs in),
// so it works with npm, pnpm and bun layouts where `pg` isn't hoisted
// next to this package. We don't list it as a peer because only this
// CLI and the trigger reader need it.
//
// Exits non-zero on any failure so CI scripts can catch it.

const fs = require("node:fs");
const path = require("node:path");

// The ezlogs-nextjs this project would load (nearest node_modules up
// from the working directory, so monorepo hoisting counts), or null.
function installedFromProject() {
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", "ezlogs-nextjs");
    if (fs.existsSync(candidate)) return fs.realpathSync(candidate);
    if (path.dirname(dir) === dir) return null;
  }
}

let commandName = "install-triggers";

(async () => {
  const { runInstall, runUninstall, parseArgs, loadEnvFiles, sendRecordNames } = require("../dist/triggers/index.cjs");
  const { version } = require("../package.json");

  // DATABASE_URL usually lives in .env / .env.local: load them the way
  // Next.js does (already-set variables win).
  const envFiles = loadEnvFiles(process.cwd());
  // On stderr: with --print, stdout carries only the SQL, to paste into an SQL editor as it is.
  if (envFiles.length > 0) console.error(`[ezlogs] Loaded env from ${envFiles.join(", ")}`);

  const argv = process.argv.slice(2);
  const command = argv.find((a) => !a.startsWith("-"));
  if (command !== undefined && command !== "install-triggers" && command !== "uninstall-triggers") {
    console.error(
      `[ezlogs] Unknown command "${command}". Usage: npx ezlogs-nextjs install-triggers | uninstall-triggers [--help]`,
    );
    process.exit(1);
  }
  // 0.4.35: uninstall-triggers removes what install-triggers added (sql/postgres/uninstall.sql).
  const uninstall = command === "uninstall-triggers";
  if (uninstall) commandName = "uninstall-triggers";
  const args = parseArgs(argv);

  // `npx` / `bunx` download the package to a temp dir when it isn't
  // installed in this project — a version that may differ from the one
  // your app runs, and a place `pg` can't be found from. They also do
  // it when it IS installed but the lockfile's bin metadata predates
  // the `ezlogs-nextjs` bin (seen with bun and a `file:` dependency):
  // then point at the project's own copy.
  // Only the install must match the version the app runs; the uninstall removes
  // every version's objects, so any copy (`npx ezlogs-nextjs@latest`) does.
  const local = uninstall ? null : installedFromProject();
  let runLocal = null;
  if (!uninstall && local !== fs.realpathSync(path.join(__dirname, ".."))) {
    let hint;
    if (local) {
      let localVersion = "?";
      try {
        localVersion = JSON.parse(fs.readFileSync(path.join(local, "package.json"), "utf8")).version;
      } catch {
        /* keep "?" */
      }
      const localBin = path.join(local, "bin", "install-triggers.cjs");
      if (fs.existsSync(localBin)) {
        runLocal = `node ${JSON.stringify(path.relative(process.cwd(), localBin))} install-triggers`;
      }
      hint =
        `This project has ezlogs-nextjs ${localVersion} installed, but npx / bunx did not use it ` +
        "(usually a lockfile whose bin entries predate 0.3.0, e.g. bun with a `file:` dependency). " +
        "Run your project's copy instead:\n" +
        (runLocal ? `    ${runLocal}\n  or ` : "    ") +
        "./node_modules/.bin/ezlogs-nextjs install-triggers (./node_modules/.bin/install-triggers on older installs).";
    } else {
      hint =
        "Run it from your app's directory after `npm install ezlogs-nextjs` " +
        "(or `./node_modules/.bin/ezlogs-nextjs install-triggers`).";
    }
    console.warn(
      `[ezlogs] Running ezlogs-nextjs ${version} from ${path.dirname(__dirname)}, not from ` +
        `this project's node_modules. ${hint}`,
    );
  }

  // For --help / --print / unknown-engine paths the programmatic entry
  // doesn't need a real exec. Forward without a connection.
  if (args.help || args.print) {
    const code = await (uninstall ? runUninstall : runInstall)(args, { out: (l) => console.log(l) });
    process.exit(code);
  }

  let pg;
  try {
    pg = require(require.resolve("pg", { paths: [process.cwd(), __dirname] }));
  } catch {
    console.error(
      `[ezlogs] ${commandName} needs the \`pg\` package, and it was not found from ${process.cwd()}.\n` +
        (uninstall
          ? "  Install it in your app:\n"
          : "  Install it in your app (the agent also needs it at runtime to read the audit log):\n") +
        "    npm install pg      (or: pnpm add pg / yarn add pg / bun add pg)\n" +
        "  then run this command again from your app's directory.\n" +
        `  Or print the SQL and run it with your own tool: npx ezlogs-nextjs ${commandName} --print` +
        (runLocal ? `\n  This copy was not run from your project; try: ${runLocal}` : ""),
    );
    process.exit(1);
  }

  if (!args.connection) {
    console.error(
      "[ezlogs] No connection string. Pass --connection=<url> or set " +
        "DATABASE_URL / POSTGRES_URL.",
    );
    process.exit(1);
  }

  const client = new pg.Client({ connectionString: args.connection });
  try {
    await client.connect();
  } catch (err) {
    console.error(
      `[ezlogs] Could not connect to ${args.connection.replace(/\/\/([^:/@]*):[^@]*@/, "//$1:***@")}: ${err.message}`,
    );
    process.exit(1);
  }

  let exitCode = 1;
  try {
    // A statement stuck behind a long transaction makes the app's writes on
    // that table queue behind it: wait at most 1 s, retry a busy table, and
    // report the ones still busy (re-running the idempotent install finishes).
    await client.query("SET lock_timeout = '1s'");
    if (uninstall) {
      // The SQL names the tables it left busy in a WARNING: show it.
      client.on("notice", (msg) => {
        if (msg && /^ezlogs: /.test(msg.message)) { // severity is localized: match our own prefix
          console.log(`[ezlogs] ${msg.message.slice("ezlogs: ".length)}`);
        }
      });
      exitCode = await runUninstall(args, { out: (l) => console.log(l), exec: (sql) => client.query(sql) });
    } else {
      exitCode = await runInstall(args, {
        out: (l) => console.log(l),
        exec: (sql) => client.query(sql),
        query: (sql) => client.query(sql),
        // The names of rows that existed before the install, sent once with the app's project token
        // (none read without it).
        sendNames: process.env.EZLOGS_PROJECT_TOKEN
          ? (names) => sendRecordNames(names, { serverUrl: process.env.EZLOGS_SERVER_URL || "https://app.ezlogs.io", token: process.env.EZLOGS_PROJECT_TOKEN })
          : undefined,
      });
      if (exitCode === 0 && args.names && !process.env.EZLOGS_PROJECT_TOKEN) {
        console.log("[ezlogs] Set EZLOGS_PROJECT_TOKEN and run this again to send the names of existing records (so they read by name, not by id).");
      }
    }
  } finally {
    try {
      await client.end();
    } catch {
      /* ignore */
    }
  }
  process.exit(exitCode);
})().catch((err) => {
  console.error(`[ezlogs] ${commandName} failed: ${err && err.message}`);
  process.exit(1);
});
