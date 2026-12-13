import { randomBytes } from "node:crypto";
import type { Config } from "../config.js";
import type { Db } from "../db/index.js";
import type { Logger } from "../log.js";
import { PRIORITY, type JobQueue } from "./jobs.js";

/**
 * Periodic housekeeping. Only one process runs it at a time (lease row),
 * so running several workers never doubles the schedule.
 */
/** Retention deletes scan whole tables and nothing waits on them: hourly, not on every 30 s tick. */
const RETENTION_EVERY_MS = 3600_000;

export class Scheduler {
  private timer?: NodeJS.Timeout;
  private lastRetentionAt = 0;
  private readonly holder = randomBytes(6).toString("hex");

  constructor(
    private db: Db,
    private queue: JobQueue,
    private cfg: Pick<Config, "SYNC_FULL_EVERY_HOURS" | "SYNC_PRESENCE_EVERY_SEC" | "SYNC_HOT_WINDOW_MIN" | "SYNC_MAX_BACKLOG">,
    private log: Logger,
    private everyMs = 30_000,
  ) {}

  start() {
    const run = () =>
      this.tick()
        .catch((e) => this.log.error({ err: e }, "scheduler tick failed"))
        .finally(() => {
          this.timer = setTimeout(run, this.everyMs);
        });
    this.timer = setTimeout(run, 1000);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  private async acquireLease(): Promise<boolean> {
    const { rows } = await this.db.query(
      `INSERT INTO leases (name, holder, lease_until) VALUES ('scheduler', $1, now() + make_interval(secs => $2))
       ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, lease_until = EXCLUDED.lease_until
         WHERE leases.holder = EXCLUDED.holder OR leases.lease_until < now()
       RETURNING holder`,
      [this.holder, Math.ceil((this.everyMs * 3) / 1000)],
    );
    return rows.length > 0;
  }

  /** Exposed for tests. */
  async tick() {
    if (!(await this.acquireLease())) return;

    // 1. Presence for accounts people are looking at right now (cheap, 1 request each).
    const hot = await this.db.query<{ account_id: string }>(
      `SELECT a.account_id FROM psn_accounts a JOIN psn_links l ON l.account_id = a.account_id
        WHERE a.last_viewed_at > now() - make_interval(mins => $1)
          AND (a.presence_fetched_at IS NULL OR a.presence_fetched_at < now() - make_interval(secs => $2))
          -- private presence: re-check only hourly
          AND (a.presence_visible IS DISTINCT FROM false OR a.presence_fetched_at < now() - interval '1 hour')
        ORDER BY a.last_viewed_at DESC LIMIT 2000`,
      [this.cfg.SYNC_HOT_WINDOW_MIN, this.cfg.SYNC_PRESENCE_EVERY_SEC],
    );
    await this.queue.enqueueMany(hot.rows.map((r) => r.account_id), "presence", PRIORITY.presenceViewed);

    // 2. Daily full syncs, oldest first, only while the queue is healthy.
    const backlog = await this.queue.backlog();
    let scheduled = 0;
    if (backlog < this.cfg.SYNC_MAX_BACKLOG) {
      const due = await this.db.query<{ account_id: string }>(
        `SELECT a.account_id FROM psn_accounts a JOIN psn_links l ON l.account_id = a.account_id
          WHERE (a.last_full_sync_at IS NULL OR a.last_full_sync_at < now() - make_interval(hours => $1))
            AND a.missing_count < 5
          ORDER BY a.last_full_sync_at ASC NULLS FIRST LIMIT $2`,
        [this.cfg.SYNC_FULL_EVERY_HOURS, Math.min(100, this.cfg.SYNC_MAX_BACKLOG - backlog)],
      );
      await this.queue.enqueueMany(due.rows.map((r) => r.account_id), "full_sync", PRIORITY.scheduled);
      scheduled = due.rows.length;
    }

    // 3. Retention, on this process's first tick as leader and hourly after.
    if (Date.now() - this.lastRetentionAt >= RETENTION_EVERY_MS) {
      await this.db.query(`DELETE FROM link_challenges WHERE expires_at < now() - interval '1 day'`);
      await this.db.query(`DELETE FROM link_events WHERE at < now() - interval '180 days'`);
      await this.db.query(
        `DELETE FROM psn_accounts a WHERE NOT EXISTS (SELECT 1 FROM psn_links l WHERE l.account_id = a.account_id)`,
      );
      await this.db.query(
        `DELETE FROM sync_jobs j WHERE NOT EXISTS (SELECT 1 FROM psn_links l WHERE l.account_id = j.account_id)
           AND (j.locked_until IS NULL OR j.locked_until < now())`,
      );
      await this.db.query(`DELETE FROM sync_jobs WHERE dead AND updated_at < now() - interval '14 days'`);
      this.lastRetentionAt = Date.now();
    }

    if (hot.rows.length || scheduled) this.log.debug({ presence: hot.rows.length, fullSyncs: scheduled, backlog }, "scheduler tick");
  }
}
