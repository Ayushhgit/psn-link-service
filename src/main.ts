import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { loadConfig } from "./config.js";
import { buildContainer } from "./container.js";
import { createLogger } from "./log.js";

/**
 * One binary, three roles:
 *   node main.js api      -> HTTP API only
 *   node main.js worker   -> sync worker + scheduler only
 *   node main.js all      -> both (local dev / small deployments; required for PGlite)
 */
const role = (process.argv[2] ?? "all") as "api" | "worker" | "all";
if (!["api", "worker", "all"].includes(role)) {
  console.error(`Unknown role "${role}". Use api | worker | all`);
  process.exit(2);
}

const cfg = loadConfig();
const log = createLogger(cfg.LOG_LEVEL).child({ role });

if (cfg.DATABASE_URL.startsWith("pglite:") && role !== "all") {
  log.fatal("PGlite is single-process: run role 'all' or use Postgres");
  process.exit(2);
}

const c = await buildContainer(cfg, log);
let server: ReturnType<typeof serve> | undefined;

if (role !== "worker") {
  if (cfg.AUTH_DEV_HEADER) {
    // Dev-only test page at /demo
    c.app.get("/", (ctx) => ctx.redirect("/demo/"));
    c.app.use("/demo/*", serveStatic({ root: "./public" }));
    log.warn("AUTH_DEV_HEADER on: X-Dev-User-Id accepted, demo page at /demo/. Never enable in production.");
  }
  server = serve({ fetch: c.app.fetch, port: cfg.PORT }, (i) => log.info(`API listening on http://localhost:${i.port}`));
}
if (role !== "api") {
  c.worker.start();
  c.scheduler.start();
  c.webhooks?.start();
  if (c.webhooks) log.info({ url: new URL(cfg.WEBHOOK_URL!).origin }, "webhook delivery on");
}

const status = await c.pool.status();
if (!status.accounts.length)
  log.warn("No PSN service accounts yet. Add one: npm run sa:add (or POST /admin/service-accounts)");

let stopping = false;
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  log.info({ sig }, "shutting down");
  const force = setTimeout(() => process.exit(1), 40_000);
  force.unref();
  server?.close();
  c.scheduler.stop();
  await Promise.all([c.worker.stop(30_000), c.webhooks?.stop()]);
  await c.db.close().catch(() => undefined);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (e) => log.error({ err: e }, "unhandled rejection"));
