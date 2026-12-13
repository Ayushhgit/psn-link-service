import { createApp } from "./api/app.js";
import type { Config } from "./config.js";
import { SecretBox } from "./crypto.js";
import { connect, type Db } from "./db/index.js";
import { migrate } from "./db/migrate.js";
import { LinkService } from "./link/service.js";
import type { Logger } from "./log.js";
import { createPsnApiAuthProvider, type PsnAuthProvider } from "./psn/auth.js";
import { HttpPsnClient, type PsnClient } from "./psn/client.js";
import type { FetchLike } from "./psn/http.js";
import { ServiceAccountPool } from "./psn/pool.js";
import { StatsService } from "./stats/service.js";
import { JobQueue } from "./sync/jobs.js";
import { Scheduler } from "./sync/scheduler.js";
import { Syncer } from "./sync/syncer.js";
import { WebhookDeliverer } from "./sync/webhooks.js";
import { Worker } from "./sync/worker.js";

export interface Overrides {
  db?: Db;
  auth?: PsnAuthProvider;
  fetch?: FetchLike;
  psn?: PsnClient;
  sleep?: (ms: number) => Promise<void>;
  webhookFetch?: (url: string, init: RequestInit) => Promise<Response>;
}

/** Builds the whole object graph. Tests pass overrides (in-memory DB, fake PSN). */
export async function buildContainer(cfg: Config, log: Logger, o: Overrides = {}) {
  const db = o.db ?? (await connect(cfg.DATABASE_URL));
  const applied = await migrate(db);
  if (applied.length) log.info({ applied }, "migrations applied");

  const box = new SecretBox(cfg.TOKEN_ENC_KEY);
  const pool = new ServiceAccountPool(
    db,
    box,
    o.auth ?? createPsnApiAuthProvider(cfg.PSN_REQUEST_TIMEOUT_MS),
    {
      minIntervalMs: cfg.PSN_MIN_INTERVAL_MS,
      windowCap: cfg.PSN_WINDOW_CAP,
      interactiveMaxWaitMs: cfg.PSN_INTERACTIVE_MAX_WAIT_MS,
    },
    log,
    o.sleep,
  );
  const psn = o.psn ?? new HttpPsnClient(pool, cfg.PSN_REQUEST_TIMEOUT_MS, o.fetch);
  const queue = new JobQueue(db);
  const webhooks = cfg.WEBHOOK_URL ? new WebhookDeliverer(db, { url: cfg.WEBHOOK_URL, secret: cfg.WEBHOOK_SECRET! }, log, o.webhookFetch) : null;
  const syncer = new Syncer(db, psn, log, { webhooks: !!webhooks });
  const links = new LinkService(db, psn, queue, cfg, log);
  const stats = new StatsService(db, queue, cfg);
  const app = createApp({ cfg, db, log, links, stats, pool, queue });
  const worker = new Worker(queue, syncer, log, cfg.WORKER_CONCURRENCY);
  const scheduler = new Scheduler(db, queue, cfg, log);

  return { cfg, db, log, box, pool, psn, queue, syncer, links, stats, app, worker, scheduler, webhooks };
}

export type Container = Awaited<ReturnType<typeof buildContainer>>;
