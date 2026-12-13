import type { Db } from "../db/index.js";

export type JobKind = "full_sync" | "presence";

export interface Job {
  id: string;
  account_id: string;
  kind: JobKind;
  priority: number;
  attempts: number;
  max_attempts: number;
}

/** Lower number = runs first. */
export const PRIORITY = {
  verifyFollowUp: 0, // first sync right after a user links
  userWaiting: 10, // someone is looking at a profile with no/old data
  presenceViewed: 20,
  manualRefresh: 30,
  scheduled: 100,
} as const;

const LOCK_SECONDS = 120;

/** What enqueueing a job that already exists does to it. */
const ON_REQUEUE = `ON CONFLICT (account_id, kind) DO UPDATE SET
         priority  = LEAST(sync_jobs.priority, EXCLUDED.priority),
         run_after = CASE WHEN sync_jobs.dead THEN EXCLUDED.run_after ELSE LEAST(sync_jobs.run_after, EXCLUDED.run_after) END,
         rerun     = sync_jobs.rerun OR (sync_jobs.locked_until IS NOT NULL AND sync_jobs.locked_until > now()),
         dead      = false,
         attempts  = CASE WHEN sync_jobs.dead THEN 0 ELSE sync_jobs.attempts END,
         updated_at = now()`;

/**
 * Postgres-backed queue.
 *  - (account_id, kind) is unique: enqueueing twice just bumps priority/run_after.
 *  - Enqueue while running sets `rerun`, so a fresh request is never lost.
 *  - Claim uses FOR UPDATE SKIP LOCKED: many workers, no double processing.
 *  - A crashed worker's lock expires and another worker picks the job up.
 */
export class JobQueue {
  constructor(private db: Db) {}

  async enqueue(accountId: string, kind: JobKind, priority: number, delaySec = 0) {
    await this.db.query(
      `INSERT INTO sync_jobs (account_id, kind, priority, run_after)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4))
       ${ON_REQUEUE}`,
      [accountId, kind, priority, delaySec],
    );
  }

  /** enqueue() for many accounts in one statement: the scheduler's sweeps queue up to 2,000 at a time. */
  async enqueueMany(accountIds: string[], kind: JobKind, priority: number) {
    const ids = [...new Set(accountIds)];
    if (ids.length === 0) return;
    await this.db.query(
      `INSERT INTO sync_jobs (account_id, kind, priority, run_after)
       SELECT account_id, $2::text, $3::int, now() FROM unnest($1::text[]) AS account_id
       ${ON_REQUEUE}`,
      [ids, kind, priority],
    );
  }

  async claim(workerId: string): Promise<Job | null> {
    const { rows } = await this.db.query<Job>(
      `UPDATE sync_jobs SET locked_by = $1, locked_until = now() + make_interval(secs => $2),
              attempts = attempts + 1, updated_at = now()
        WHERE id = (
          SELECT id FROM sync_jobs
           WHERE NOT dead AND run_after <= now() AND (locked_until IS NULL OR locked_until < now())
           ORDER BY priority ASC, run_after ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED)
        RETURNING id::text AS id, account_id, kind, priority, attempts, max_attempts`,
      [workerId, LOCK_SECONDS],
    );
    return rows[0] ?? null;
  }

  /** Claim up to `limit` more ready jobs of one kind (used to batch presence lookups). */
  async claimMore(workerId: string, kind: JobKind, limit: number): Promise<Job[]> {
    if (limit <= 0) return [];
    const { rows } = await this.db.query<Job>(
      `UPDATE sync_jobs SET locked_by = $1, locked_until = now() + make_interval(secs => $2),
              attempts = attempts + 1, updated_at = now()
        WHERE id IN (
          SELECT id FROM sync_jobs
           WHERE kind = $3 AND NOT dead AND run_after <= now() AND (locked_until IS NULL OR locked_until < now())
           ORDER BY priority ASC, run_after ASC
           LIMIT $4
           FOR UPDATE SKIP LOCKED)
        RETURNING id::text AS id, account_id, kind, priority, attempts, max_attempts`,
      [workerId, LOCK_SECONDS, kind, limit],
    );
    return rows;
  }

  /** Extend the lock during long jobs. Returns false if we lost the lock. */
  async heartbeat(job: Job, workerId: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE sync_jobs SET locked_until = now() + make_interval(secs => $3)
        WHERE id = $1::bigint AND locked_by = $2 RETURNING id`,
      [job.id, workerId, LOCK_SECONDS],
    );
    return rows.length > 0;
  }

  async complete(job: Job, workerId: string) {
    // If someone asked for a rerun while we were running, keep the row and run again now.
    await this.db.tx(async (q) => {
      const { rows } = await q.query<{ rerun: boolean }>(
        `SELECT rerun FROM sync_jobs WHERE id = $1::bigint AND locked_by = $2 FOR UPDATE`,
        [job.id, workerId],
      );
      if (!rows[0]) return; // lock lost; the new holder owns it
      if (rows[0].rerun)
        await q.query(
          `UPDATE sync_jobs SET rerun = false, attempts = 0, locked_by = NULL, locked_until = NULL,
                  run_after = now(), last_error = NULL, updated_at = now() WHERE id = $1::bigint`,
          [job.id],
        );
      else await q.query(`DELETE FROM sync_jobs WHERE id = $1::bigint`, [job.id]);
    });
  }

  /**
   * complete() for a batch of jobs in one transaction: a presence batch finishes up to 100 at once.
   * As with complete(), a job that was asked for again while it ran is kept and released to run
   * now, and a job this worker no longer holds is left to whoever does.
   */
  async completeMany(jobs: Job[], workerId: string) {
    if (jobs.length === 0) return;
    const ids = jobs.map((j) => j.id);
    await this.db.tx(async (q) => {
      await q.query(`DELETE FROM sync_jobs WHERE id = ANY($1::bigint[]) AND locked_by = $2 AND NOT rerun`, [ids, workerId]);
      await q.query(
        `UPDATE sync_jobs SET rerun = false, attempts = 0, locked_by = NULL, locked_until = NULL,
                run_after = now(), last_error = NULL, updated_at = now()
          WHERE id = ANY($1::bigint[]) AND locked_by = $2 AND rerun`,
        [ids, workerId],
      );
    });
  }

  /**
   * @param countAttempt false for "not our fault" failures (PSN busy/rate limited) so they don't burn retries
   * @param delaySec override backoff (e.g. Retry-After)
   */
  async fail(job: Job, workerId: string, error: string, opts: { countAttempt?: boolean; delaySec?: number; permanent?: boolean } = {}) {
    const attempts = opts.countAttempt === false ? Math.max(0, job.attempts - 1) : job.attempts;
    const dead = opts.permanent || attempts >= job.max_attempts;
    // exponential backoff with jitter: 30s, 1m, 2m, 4m ... capped at 6h
    const backoff = Math.min(30 * 2 ** Math.max(0, attempts - 1), 6 * 3600) * (0.8 + Math.random() * 0.4);
    await this.db.query(
      `UPDATE sync_jobs SET locked_by = NULL, locked_until = NULL, attempts = $3, dead = $4,
              run_after = now() + make_interval(secs => $5), last_error = $6, updated_at = now()
        WHERE id = $1::bigint AND locked_by = $2`,
      [job.id, workerId, attempts, dead, opts.delaySec ?? backoff, error.slice(0, 1000)],
    );
  }

  async stats() {
    const { rows } = await this.db.query<Record<string, number>>(
      `SELECT count(*) FILTER (WHERE NOT dead AND run_after <= now() AND (locked_until IS NULL OR locked_until < now()))::int AS ready,
              count(*) FILTER (WHERE NOT dead AND locked_until > now())::int AS running,
              count(*) FILTER (WHERE NOT dead AND run_after > now())::int AS scheduled,
              count(*) FILTER (WHERE dead)::int AS dead
         FROM sync_jobs`,
    );
    return rows[0]!;
  }

  async backlog(): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sync_jobs WHERE NOT dead AND run_after <= now()`,
    );
    return rows[0]?.n ?? 0;
  }

  async retryDead() {
    const { rows } = await this.db.query(
      `UPDATE sync_jobs SET dead = false, attempts = 0, run_after = now(), updated_at = now() WHERE dead RETURNING id`,
    );
    return rows.length;
  }

  async deleteForAccount(accountId: string) {
    await this.db.query(`DELETE FROM sync_jobs WHERE account_id = $1`, [accountId]);
  }
}
