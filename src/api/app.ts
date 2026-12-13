import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { requestId } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import type { Config } from "../config.js";
import type { Db } from "../db/index.js";
import { LinkError, type LinkService } from "../link/service.js";
import type { Logger } from "../log.js";
import { PsnError } from "../psn/errors.js";
import type { ServiceAccountPool } from "../psn/pool.js";
import type { StatsService } from "../stats/service.js";
import type { JobQueue } from "../sync/jobs.js";
import { renderMetrics } from "../metrics.js";
import { adminAuth, userAuth, userIdOf, type AppEnv } from "./auth.js";

export interface AppDeps {
  cfg: Config;
  db: Db;
  log: Logger;
  links: LinkService;
  stats: StatsService;
  pool: ServiceAccountPool;
  queue: JobQueue;
}

/** What each PSN failure means for an API caller. Internal details never leak. */
const PSN_HTTP: Record<PsnError["kind"], { status: 400 | 403 | 404 | 429 | 502 | 503; code: string; message: string }> = {
  private: { status: 403, code: "PSN_PRIVATE", message: "That PSN profile is private." },
  not_found: { status: 404, code: "PSN_NOT_FOUND", message: "PSN account not found." },
  bad_request: { status: 400, code: "PSN_BAD_REQUEST", message: "Invalid PSN request." },
  busy: { status: 429, code: "PSN_BUSY", message: "PlayStation lookups are busy. Try again in a minute." },
  rate_limited: { status: 503, code: "PSN_RATE_LIMITED", message: "PlayStation is rate limiting us. Try again shortly." },
  transient: { status: 503, code: "PSN_UNAVAILABLE", message: "PlayStation Network didn't respond. Try again shortly." },
  auth: { status: 503, code: "PSN_UNAVAILABLE", message: "PlayStation connection is temporarily unavailable." },
  npsso_invalid: { status: 503, code: "PSN_UNAVAILABLE", message: "PlayStation connection is temporarily unavailable." },
  unavailable: { status: 503, code: "PSN_UNAVAILABLE", message: "PlayStation connection is temporarily unavailable." },
  disabled: { status: 503, code: "PSN_DISABLED", message: "PlayStation features are temporarily switched off." },
  schema: { status: 502, code: "PSN_CHANGED", message: "PlayStation changed something on their side. We're on it." },
  unknown: { status: 502, code: "PSN_ERROR", message: "Unexpected PlayStation error." },
};

const startSchema = z.object({ onlineId: z.string().min(1).max(32) });
const settingsSchema = z.object({ visibility: z.enum(["public", "private"]) });
const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  sort: z.enum(["playtime", "recent", "name"]).default("playtime"),
  /** "apps" also lists Netflix/YouTube-style media apps PSN reports alongside games. */
  include: z.enum(["apps"]).optional(),
});
const npssoSchema = z.object({ npsso: z.string().min(16).max(256), label: z.string().min(1).max(80).optional() });
const userIdParam = z.string().regex(/^[A-Za-z0-9_.:@-]{1,128}$/);

export function createApp(d: AppDeps) {
  const app = new Hono<AppEnv>();
  const origins = d.cfg.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);

  app.use("*", requestId());
  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", "https:", "data:"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
  );
  if (origins.length)
    app.use("/v1/*", cors({ origin: origins, allowHeaders: ["Authorization", "Content-Type"], allowMethods: ["GET", "POST", "PATCH", "DELETE"], maxAge: 600 }));
  app.use("*", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: "BODY_TOO_LARGE" }, 413) }));

  app.onError((err, c) => {
    const rid = c.get("requestId" as never);
    if (err instanceof LinkError) return c.json({ error: err.code, message: err.message, ...err.extra }, err.status);
    if (err instanceof PsnError) {
      const m = PSN_HTTP[err.kind];
      if (m.status >= 500) d.log.warn({ rid, psn: err.kind, err: err.message }, "psn error in request");
      const retry = err.details.retryAfterMs;
      if (retry) c.header("Retry-After", String(Math.ceil(retry / 1000)));
      return c.json({ error: m.code, message: m.message }, m.status);
    }
    if (err instanceof z.ZodError)
      return c.json({ error: "INVALID_INPUT", message: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
    d.log.error({ rid, err }, "unhandled error");
    return c.json({ error: "INTERNAL", message: "Something went wrong.", requestId: rid }, 500);
  });
  app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));

  const json = async (c: { req: { json: () => Promise<unknown> } }) => {
    try {
      return await c.req.json();
    } catch {
      throw new LinkError(400, "INVALID_JSON", "Body must be JSON");
    }
  };

  // ---------------- health
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", async (c) => {
    try {
      await d.db.query("SELECT 1");
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  // ---------------- me
  const me = new Hono<AppEnv>();
  me.use("*", userAuth(d.cfg));
  me.get("/psn", async (c) => c.json(await d.links.status(userIdOf(c))));
  me.post("/psn/link/start", async (c) => {
    const body = startSchema.parse(await json(c));
    return c.json(await d.links.start(userIdOf(c), body.onlineId));
  });
  me.post("/psn/link/verify", async (c) => c.json(await d.links.verify(userIdOf(c))));
  me.delete("/psn/link", async (c) => c.json(await d.links.unlink(userIdOf(c))));
  me.patch("/psn/settings", async (c) => {
    const body = settingsSchema.parse(await json(c));
    await d.links.setVisibility(userIdOf(c), body.visibility);
    return c.json({ ok: true });
  });
  me.post("/psn/refresh", async (c) => c.json(await d.links.requestRefresh(userIdOf(c))));
  app.route("/v1/me", me);

  // ---------------- public stats (any signed-in user can view others)
  const users = new Hono<AppEnv>();
  users.use("*", userAuth(d.cfg));
  const target = (c: { req: { param: (k: string) => string } }, viewer: string) => {
    const raw = c.req.param("userId");
    return raw === "me" ? viewer : userIdParam.parse(raw);
  };
  users.get("/:userId/psn", async (c) => c.json(await d.stats.profile(userIdOf(c), target(c, userIdOf(c)))));
  users.get("/:userId/psn/games", async (c) => {
    const q = pageSchema.parse(c.req.query());
    return c.json(await d.stats.games(userIdOf(c), target(c, userIdOf(c)), q.sort, q.limit, q.offset, q.include === "apps"));
  });
  users.get("/:userId/psn/trophies", async (c) => {
    const q = pageSchema.parse(c.req.query());
    return c.json(await d.stats.trophies(userIdOf(c), target(c, userIdOf(c)), q.limit, q.offset));
  });
  users.get("/:userId/psn/activity", async (c) => {
    const q = z
      .object({ limit: z.coerce.number().int().min(1).max(100).default(30), before: z.string().regex(/^\d{1,19}$/).optional() })
      .parse(c.req.query());
    return c.json(await d.stats.activity(userIdOf(c), target(c, userIdOf(c)), q.limit, q.before));
  });
  users.get("/:userId/psn/presence", async (c) => c.json(await d.stats.presence(userIdOf(c), target(c, userIdOf(c)))));
  app.route("/v1/users", users);

  // ---------------- admin
  const admin = new Hono();
  admin.use("*", adminAuth(d.cfg.ADMIN_TOKEN));
  admin.get("/status", async (c) => c.json({ psn: await d.pool.status(), jobs: await d.queue.stats() }));
  admin.post("/service-accounts", async (c) => {
    const b = npssoSchema.parse(await json(c));
    const id = await d.pool.addAccount(b.label ?? "service account", b.npsso);
    return c.json({ id }, 201);
  });
  admin.put("/service-accounts/:id/npsso", async (c) => {
    const b = npssoSchema.parse(await json(c));
    await d.pool.rotateNpsso(c.req.param("id"), b.npsso);
    return c.json({ ok: true });
  });
  admin.post("/service-accounts/:id/enable", async (c) => (await d.pool.setState(c.req.param("id"), "active"), c.json({ ok: true })));
  admin.post("/service-accounts/:id/disable", async (c) => (await d.pool.setState(c.req.param("id"), "disabled"), c.json({ ok: true })));
  admin.delete("/service-accounts/:id", async (c) => (await d.pool.removeAccount(c.req.param("id")), c.json({ ok: true })));
  admin.post("/kill-switch", async (c) => {
    const b = z.object({ disabled: z.boolean() }).parse(await json(c));
    await d.pool.setKillSwitch(b.disabled);
    d.log.warn({ disabled: b.disabled }, "psn kill switch changed");
    return c.json({ ok: true, disabled: b.disabled });
  });
  admin.get("/metrics", async (c) => {
    const [jobs, psn, outbox] = await Promise.all([
      d.queue.stats(),
      d.pool.status(),
      d.db.query<{ pending: number; failing: number }>(
        `SELECT count(*) FILTER (WHERE delivered_at IS NULL AND next_try_at < 'infinity')::int AS pending,
                count(*) FILTER (WHERE delivered_at IS NULL AND next_try_at = 'infinity')::int AS failing FROM webhook_outbox`,
      ),
    ]);
    const accounts = psn.accounts as { state: string; requests_this_window: number; label: string; npsso_renewal_due: boolean }[];
    const gauges = [
      ...Object.entries(jobs).map(([state, value]) => ({ name: "psn_sync_jobs", help: "Sync jobs by state", value, labels: { state } })),
      ...["active", "needs_npsso", "disabled"].map((state) => ({
        name: "psn_service_accounts",
        help: "Service accounts by state",
        value: accounts.filter((a) => a.state === state).length,
        labels: { state },
      })),
      { name: "psn_service_accounts_renewal_due", help: "Service accounts whose npsso expires within 7 days", value: accounts.filter((a) => a.npsso_renewal_due).length },
      { name: "psn_kill_switch", help: "1 when PSN calls are switched off", value: psn.disabled ? 1 : 0 },
      { name: "psn_webhook_outbox", help: "Undelivered webhook events", value: outbox.rows[0]?.pending ?? 0, labels: { state: "pending" } },
      { name: "psn_webhook_outbox", help: "Undelivered webhook events", value: outbox.rows[0]?.failing ?? 0, labels: { state: "given_up" } },
    ];
    return c.text(renderMetrics(gauges), 200, { "content-type": "text/plain; version=0.0.4" });
  });
  admin.post("/jobs/retry-dead", async (c) => c.json({ retried: await d.queue.retryDead() }));
  app.route("/admin", admin);

  return app;
}
