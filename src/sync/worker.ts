import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type { Logger } from "../log.js";
import { PRESENCE_BATCH_SIZE } from "../psn/client.js";
import { PsnError } from "../psn/errors.js";
import { m } from "../metrics.js";
import type { Job, JobQueue } from "./jobs.js";
import { SyncAborted, type Syncer } from "./syncer.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Pulls jobs and runs them. Each loop handles one job at a time; run
 * `concurrency` loops (≈ number of service accounts is plenty: PSN pacing is the bottleneck).
 */
export class Worker {
  readonly id = `${hostname()}:${process.pid}:${randomBytes(3).toString("hex")}`;
  private running = false;
  private stopping = false;
  private loops: Promise<void>[] = [];

  constructor(
    private queue: JobQueue,
    private syncer: Syncer,
    private log: Logger,
    private concurrency: number,
    private idleMs = 1000,
  ) {}

  start() {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    for (let i = 0; i < this.concurrency; i++) this.loops.push(this.loop(i));
    this.log.info({ worker: this.id, concurrency: this.concurrency }, "worker started");
  }

  /** Stop claiming; let in-flight jobs finish (they abort at the next heartbeat if it takes too long). */
  async stop(graceMs = 30_000) {
    this.running = false;
    this.stopping = true;
    await Promise.race([Promise.allSettled(this.loops), sleep(graceMs)]);
    this.log.info({ worker: this.id }, "worker stopped");
  }

  /** Process at most one job. Exposed for tests. Returns false if the queue was empty. */
  async runOnce(): Promise<boolean> {
    const job = await this.queue.claim(this.id);
    if (!job) return false;
    await this.handle(job);
    return true;
  }

  private async loop(n: number) {
    while (this.running) {
      try {
        if (!(await this.runOnce())) await sleep(this.idleMs + Math.random() * this.idleMs);
      } catch (e) {
        // DB hiccup etc. Never let the loop die.
        this.log.error({ err: e, loop: n }, "worker loop error");
        await sleep(5000);
      }
    }
  }

  private async handle(job: Job) {
    if (job.kind === "presence") return this.handlePresenceBatch(job);
    const started = Date.now();
    // Abort only on shutdown or a lost lock (another worker took over).
    const ctx = { heartbeat: async () => !this.stopping && (await this.queue.heartbeat(job, this.id)) };
    try {
      if (job.kind === "full_sync") await this.syncer.fullSync(job.account_id, ctx);
      else await this.syncer.presenceSync(job.account_id);
      await this.queue.complete(job, this.id);
      m.jobs.inc({ kind: job.kind, outcome: "done" });
      this.log.debug({ job: job.id, kind: job.kind, ms: Date.now() - started }, "job done");
    } catch (e) {
      await this.onError(job, e);
    }
  }

  /** Grab other ready presence jobs and answer them all with one batch request. */
  private async handlePresenceBatch(first: Job) {
    const jobs = [first, ...(await this.queue.claimMore(this.id, "presence", PRESENCE_BATCH_SIZE - 1))];
    try {
      await this.syncer.presenceSyncMany(jobs.map((j) => j.account_id));
      for (const j of jobs) await this.queue.complete(j, this.id);
      m.jobs.inc({ kind: "presence", outcome: "done" }, jobs.length);
    } catch (e) {
      for (const j of jobs) await this.onError(j, e);
    }
  }

  private async onError(job: Job, e: unknown) {
    m.jobs.inc({ kind: job.kind, outcome: e instanceof PsnError ? e.kind : "crash" });
    if (e instanceof SyncAborted) {
      // Shutting down or lost lock: release without penalty.
      await this.queue.fail(job, this.id, "aborted", { countAttempt: false, delaySec: 5 });
      return;
    }
    if (e instanceof PsnError) {
      switch (e.kind) {
        case "disabled":
          return this.queue.fail(job, this.id, e.message, { countAttempt: false, delaySec: 300 });
        case "rate_limited":
        case "busy":
        case "unavailable":
          return this.queue.fail(job, this.id, e.message, {
            countAttempt: false,
            delaySec: Math.max(30, (e.details.retryAfterMs ?? 120_000) / 1000),
          });
        case "bad_request":
          this.log.error({ job: job.id, err: e.message }, "job failed permanently");
          return this.queue.fail(job, this.id, e.message, { permanent: true });
        case "schema":
          // Sony changed something. Loud log; keep retrying slowly so it self-heals after a fix deploy.
          this.log.error({ job: job.id, kind: job.kind, err: e.message }, "PSN SCHEMA CHANGE detected");
          return this.queue.fail(job, this.id, e.message, { delaySec: 3600 });
      }
      this.log.warn({ job: job.id, kind: job.kind, err: e.message, psn: e.kind }, "job failed, will retry");
      return this.queue.fail(job, this.id, `${e.kind}: ${e.message}`);
    }
    this.log.error({ job: job.id, err: e }, "job crashed");
    return this.queue.fail(job, this.id, (e as Error)?.message ?? String(e));
  }
}
