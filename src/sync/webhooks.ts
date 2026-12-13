import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/index.js";
import type { Logger } from "../log.js";
import { m } from "../metrics.js";

export interface WebhookConfig {
  url: string;
  secret: string;
  timeoutMs?: number;
}

const MAX_ATTEMPTS = 15; // ~1.5 days of backoff
const BATCH = 20;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Signature header your main app must verify:
 *   X-PSN-Link-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>
 * Reject if |now - t| > 5 min (replay) or the HMAC differs (constant-time compare).
 */
export function signWebhook(secret: string, body: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

/** Reference verifier (copy into your main app). */
export function verifyWebhook(secret: string, body: string, header: string, toleranceSec = 300, now = Date.now()): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > toleranceSec || !parts.v1) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const got = Buffer.from(parts.v1, "hex");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Outbox delivery: at-least-once, ordered per claim batch, signed, exponential backoff.
 * Receivers must be idempotent on the event `id`.
 */
export class WebhookDeliverer {
  private running = false;
  private loopP?: Promise<void>;
  private readonly holder = randomBytes(4).toString("hex");

  constructor(
    private db: Db,
    private cfg: WebhookConfig,
    private log: Logger,
    private fetchImpl: FetchLike = fetch,
  ) {}

  start() {
    if (this.running) return;
    this.running = true;
    this.loopP = (async () => {
      while (this.running) {
        try {
          if ((await this.deliverOnce()) === 0) await sleep(2000);
        } catch (e) {
          this.log.error({ err: e }, "webhook loop error");
          await sleep(5000);
        }
      }
    })();
  }

  async stop() {
    this.running = false;
    await this.loopP;
  }

  /** Deliver one batch. Returns the number of rows claimed. Exposed for tests. */
  async deliverOnce(): Promise<number> {
    const { rows } = await this.db.query<{
      id: string;
      attempts: number;
      activity_id: string;
      kind: string;
      payload: unknown;
      at: Date;
      account_id: string;
      user_id: string | null;
      online_id: string | null;
    }>(
      `WITH claimed AS (
         UPDATE webhook_outbox SET locked_until = now() + interval '60 seconds', attempts = attempts + 1
          WHERE id IN (SELECT id FROM webhook_outbox
                        WHERE delivered_at IS NULL AND next_try_at <= now()
                          AND (locked_until IS NULL OR locked_until < now())
                        ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
         RETURNING id, attempts, activity_id)
       SELECT c.id::text AS id, c.attempts, c.activity_id::text AS activity_id, a.kind, a.payload, a.at, a.account_id,
              l.user_id, l.online_id
         FROM claimed c JOIN psn_activity a ON a.id = c.activity_id
         LEFT JOIN psn_links l ON l.account_id = a.account_id
        ORDER BY c.id`,
      [BATCH],
    );

    for (const r of rows) {
      if (!r.user_id) {
        // Unlinked since: don't leak events about an account the user removed.
        await this.db.query(`DELETE FROM webhook_outbox WHERE id = $1::bigint`, [r.id]);
        continue;
      }
      const body = JSON.stringify({
        id: `psnact_${r.activity_id}`,
        type: `psn.${r.kind}`,
        createdAt: r.at.toISOString(),
        userId: r.user_id,
        psn: { accountId: r.account_id, onlineId: r.online_id },
        data: r.payload,
      });
      let error: string | null = null;
      try {
        const res = await this.fetchImpl(this.cfg.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "psn-link-service/1",
            "x-psn-link-event-id": `psnact_${r.activity_id}`,
            "x-psn-link-signature": signWebhook(this.cfg.secret, body),
          },
          body,
          signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 10_000),
          redirect: "manual",
        });
        if (!res.ok) error = `HTTP ${res.status}`;
        await res.body?.cancel().catch(() => undefined);
      } catch (e) {
        error = (e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message;
      }

      if (!error) {
        m.webhooks.inc({ outcome: "delivered" });
        await this.db.query(`UPDATE webhook_outbox SET delivered_at = now(), locked_until = NULL, last_error = NULL WHERE id = $1::bigint`, [r.id]);
      } else {
        m.webhooks.inc({ outcome: "failed" });
        const giveUp = r.attempts >= MAX_ATTEMPTS;
        const delay = Math.min(15 * 2 ** (r.attempts - 1), 6 * 3600) * (0.8 + Math.random() * 0.4);
        await this.db.query(
          `UPDATE webhook_outbox SET locked_until = NULL, last_error = $2,
                  next_try_at = CASE WHEN $3 THEN 'infinity'::timestamptz ELSE now() + make_interval(secs => $4) END
            WHERE id = $1::bigint`,
          [r.id, error.slice(0, 300), giveUp, delay],
        );
        if (giveUp) this.log.error({ outbox: r.id, error }, "webhook given up after max attempts");
      }
    }
    return rows.length;
  }
}
