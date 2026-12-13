import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type { SecretBox } from "../crypto.js";
import type { Db } from "../db/index.js";
import type { Logger } from "../log.js";
import { assertNpssoShape, type PsnAuthProvider, type PsnTokens } from "./auth.js";
import { PsnError } from "./errors.js";
import { m } from "../metrics.js";

export interface PoolOptions {
  minIntervalMs: number;
  windowCap: number;
  windowMs?: number;
  interactiveMaxWaitMs: number;
}

export type { CallOptions } from "./caller.js";
import type { CallOptions, TokenCaller } from "./caller.js";

const WINDOW_MS = 15 * 60_000;
const FAILURES_BEFORE_COOLDOWN = 5;
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const asPsn = (e: unknown): PsnError =>
  e instanceof PsnError ? e : new PsnError("unknown", (e as Error)?.message ?? String(e), { cause: e });

interface Slot {
  accountId: string;
  waitMs: number;
}

/**
 * The PSN service accounts we own, shared safely by every process (API + workers):
 *  - Rate limiting lives in the DB row (SELECT ... FOR UPDATE), so N processes
 *    can never exceed min-interval / window-cap per account together.
 *  - Token refresh is single-flight across processes via a lease column.
 *  - 429 => that account cools down, call fails over to another account.
 *  - 401 => token dropped and refreshed once.
 *  - npsso rejected => account parked as needs_npsso (admin pastes a new one).
 */
export class ServiceAccountPool implements TokenCaller {
  private memo = new Map<string, { token: string; expiresAt: number }>();
  private killCache?: { value: boolean; at: number };
  readonly holder = `${hostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;

  constructor(
    private db: Db,
    private box: SecretBox,
    private auth: PsnAuthProvider,
    private opts: PoolOptions,
    private log: Logger,
    private sleep: (ms: number) => Promise<void> = defaultSleep,
  ) {}

  private get windowMs() {
    return this.opts.windowMs ?? WINDOW_MS;
  }

  // ---------------------------------------------------------------- calls

  async call<T>(fn: (accessToken: string) => Promise<T>, o: CallOptions = {}): Promise<T> {
    const maxAttempts = o.maxAttempts ?? 3;
    let lastErr: PsnError | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (await this.isDisabled()) throw new PsnError("disabled", "PSN integration is switched off");

      const slot = await this.reserve(!!o.interactive);
      if (slot.waitMs > 0) await this.sleep(slot.waitMs);

      let token: string;
      try {
        token = await this.accessToken(slot.accountId);
      } catch (e) {
        lastErr = asPsn(e);
        await this.recordFailure(slot.accountId, lastErr);
        if (lastErr.kind === "npsso_invalid" || lastErr.retryable) continue; // try another account
        throw lastErr;
      }

      try {
        const out = await fn(token);
        m.psnRequests.inc({ outcome: "ok" });
        await this.recordSuccess(slot.accountId);
        return out;
      } catch (e) {
        const err = asPsn(e);
        lastErr = err;
        m.psnRequests.inc({ outcome: err.kind });
        switch (err.kind) {
          case "auth":
            await this.invalidateAccess(slot.accountId);
            continue;
          case "rate_limited":
            await this.cooldown(slot.accountId, err.details.retryAfterMs ?? this.windowMs, err.message);
            continue;
          case "transient":
            await this.recordFailure(slot.accountId, err);
            await this.sleep(Math.min(250 * 2 ** attempt, 4000) + Math.random() * 250);
            continue;
          case "private":
          case "not_found":
            await this.recordSuccess(slot.accountId); // account works; data is just hidden/missing
            throw err;
          default:
            throw err; // schema / bad_request / unknown: retrying won't help
        }
      }
    }
    throw lastErr ?? new PsnError("unavailable", "PSN call failed");
  }

  /** Reserve the next request slot on the least-busy usable account. Atomic across processes. */
  private async reserve(interactive: boolean): Promise<Slot> {
    for (let spin = 0; spin < 50; spin++) {
      const slot = await this.db.tx(async (q) => {
        const { rows } = await q.query<{
          id: string;
          next_slot_at: Date;
          window_start: Date;
          window_count: number;
          db_now: Date;
        }>(
          `SELECT id, next_slot_at, window_start, window_count, now() AS db_now
             FROM service_accounts
            WHERE state = 'active' AND (cooldown_until IS NULL OR cooldown_until <= now())
            ORDER BY GREATEST(next_slot_at, now()) ASC, window_count ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED`,
        );
        const r = rows[0];
        if (!r) return null;

        const now = r.db_now.getTime();
        let slotAt = Math.max(r.next_slot_at.getTime(), now);
        let ws = r.window_start.getTime();
        let wc = r.window_count;
        if (slotAt >= ws + this.windowMs) {
          ws = slotAt;
          wc = 0;
        }
        if (wc >= this.opts.windowCap) {
          slotAt = Math.max(slotAt, ws + this.windowMs);
          ws = slotAt;
          wc = 0;
        }
        wc += 1;
        const waitMs = slotAt - now;
        if (interactive && waitMs > this.opts.interactiveMaxWaitMs)
          throw new PsnError("busy", "PlayStation lookups are busy right now. Try again in a minute.", {
            retryAfterMs: waitMs,
          });

        await q.query(
          `UPDATE service_accounts
              SET next_slot_at = $2, window_start = $3, window_count = $4, total_requests = total_requests + 1
            WHERE id = $1`,
          [r.id, new Date(slotAt + this.opts.minIntervalMs), new Date(ws), wc],
        );
        return { accountId: r.id, waitMs };
      });
      if (slot) return slot;

      // Nothing selectable: rows locked by another reserver (retry), or nothing usable at all.
      const { rows } = await this.db.query<{ active: number; cooling: number; min_cooldown_ms: number | null }>(
        `SELECT count(*) FILTER (WHERE state = 'active')::int AS active,
                count(*) FILTER (WHERE state = 'active' AND cooldown_until > now())::int AS cooling,
                (EXTRACT(EPOCH FROM min(cooldown_until) FILTER (WHERE state = 'active' AND cooldown_until > now()) - now()) * 1000)::float8 AS min_cooldown_ms
           FROM service_accounts`,
      );
      const s = rows[0]!;
      if (s.active === 0) throw new PsnError("unavailable", "No active PSN service accounts (add one or paste a new npsso)");
      if (s.cooling === s.active)
        throw new PsnError("rate_limited", "All PSN service accounts are cooling down", {
          retryAfterMs: s.min_cooldown_ms ?? this.windowMs,
        });
      await this.sleep(10 + Math.random() * 40);
    }
    throw new PsnError("busy", "Could not reserve a PSN request slot");
  }

  // ---------------------------------------------------------------- tokens

  private async accessToken(id: string): Promise<string> {
    const m = this.memo.get(id);
    if (m && m.expiresAt - Date.now() > 60_000) return m.token;

    for (let i = 0; i < 60; i++) {
      const { rows } = await this.db.query<{
        state: string;
        access_enc: string | null;
        access_ms_left: number | null;
        refresh_enc: string | null;
        refresh_ms_left: number | null;
        npsso_enc: string;
      }>(
        `SELECT state, access_enc, refresh_enc, npsso_enc,
                (EXTRACT(EPOCH FROM access_expires_at - now()) * 1000)::float8 AS access_ms_left,
                (EXTRACT(EPOCH FROM refresh_expires_at - now()) * 1000)::float8 AS refresh_ms_left
           FROM service_accounts WHERE id = $1`,
        [id],
      );
      const r = rows[0];
      if (!r) throw new PsnError("unavailable", "Service account was removed");
      if (r.state !== "active") throw new PsnError("unavailable", `Service account is ${r.state}`);

      const accessLeft = r.access_ms_left === null ? null : Number(r.access_ms_left);
      if (r.access_enc && accessLeft !== null && accessLeft > 60_000) {
        const token = this.box.decrypt(r.access_enc);
        this.memo.set(id, { token, expiresAt: Date.now() + accessLeft });
        return token;
      }

      const lease = await this.db.query(
        `UPDATE service_accounts SET refresh_lease_until = now() + interval '45 seconds'
          WHERE id = $1 AND (refresh_lease_until IS NULL OR refresh_lease_until < now())
          RETURNING id`,
        [id],
      );
      if (lease.rows.length === 0) {
        await this.sleep(500); // another process is refreshing; wait for its result
        continue;
      }

      try {
        const refreshLeft = r.refresh_ms_left === null ? null : Number(r.refresh_ms_left);
        const tokens = await this.obtainTokens(r.refresh_enc, refreshLeft, r.npsso_enc);
        await this.saveTokens(id, tokens);
        this.memo.set(id, { token: tokens.accessToken, expiresAt: Date.now() + tokens.expiresIn * 1000 });
        this.log.info({ serviceAccount: id }, "psn token refreshed");
        return tokens.accessToken;
      } finally {
        await this.db.query("UPDATE service_accounts SET refresh_lease_until = NULL WHERE id = $1", [id]);
      }
    }
    throw new PsnError("transient", "Timed out waiting for PSN token refresh");
  }

  private async obtainTokens(refreshEnc: string | null, refreshLeftMs: number | null, npssoEnc: string): Promise<PsnTokens> {
    if (refreshEnc && refreshLeftMs !== null && refreshLeftMs > 60_000) {
      try {
        return await this.auth.fromRefreshToken(this.box.decrypt(refreshEnc));
      } catch (e) {
        if (e instanceof PsnError && e.kind === "transient") throw e;
        this.log.warn({ err: (e as Error).message }, "psn refresh token rejected, falling back to npsso");
      }
    }
    // Repeated npsso logins get the npsso revoked, so this path is the last resort.
    return this.auth.fromNpsso(this.box.decrypt(npssoEnc));
  }

  private async saveTokens(id: string, t: PsnTokens) {
    await this.db.query(
      `UPDATE service_accounts
          SET access_enc = $2, access_expires_at = now() + make_interval(secs => $3),
              refresh_enc = $4, refresh_expires_at = now() + make_interval(secs => $5),
              updated_at = now()
        WHERE id = $1`,
      [id, this.box.encrypt(t.accessToken), t.expiresIn, this.box.encrypt(t.refreshToken), t.refreshTokenExpiresIn],
    );
  }

  private async invalidateAccess(id: string) {
    this.memo.delete(id);
    await this.db.query("UPDATE service_accounts SET access_enc = NULL, access_expires_at = NULL WHERE id = $1", [id]);
  }

  // ---------------------------------------------------------------- health

  private async recordSuccess(id: string) {
    await this.db.query(
      "UPDATE service_accounts SET consecutive_failures = 0 WHERE id = $1 AND consecutive_failures > 0",
      [id],
    );
  }

  private async recordFailure(id: string, err: PsnError) {
    if (err.kind === "npsso_invalid") {
      this.memo.delete(id);
      this.log.error({ serviceAccount: id }, "PSN service account npsso rejected: paste a new npsso via admin API");
      await this.db.query(
        `UPDATE service_accounts SET state = 'needs_npsso', access_enc = NULL, refresh_enc = NULL,
                last_error = $2, last_error_at = now(), updated_at = now() WHERE id = $1`,
        [id, err.message],
      );
      return;
    }
    const { rows } = await this.db.query<{ consecutive_failures: number }>(
      `UPDATE service_accounts
          SET consecutive_failures = consecutive_failures + 1, last_error = $2, last_error_at = now()
        WHERE id = $1 RETURNING consecutive_failures`,
      [id, `${err.kind}: ${err.message}`.slice(0, 500)],
    );
    const n = rows[0]?.consecutive_failures ?? 0;
    if (n >= FAILURES_BEFORE_COOLDOWN) {
      const ms = Math.min(2 * 60_000 * 2 ** (n - FAILURES_BEFORE_COOLDOWN), 60 * 60_000);
      await this.cooldown(id, ms, `${n} consecutive failures`);
    }
  }

  private async cooldown(id: string, ms: number, reason: string) {
    const capped = Math.min(Math.max(ms, 5_000), 6 * 3600_000);
    this.log.warn({ serviceAccount: id, ms: capped, reason }, "psn service account cooling down");
    await this.db.query(
      `UPDATE service_accounts SET cooldown_until = now() + make_interval(secs => $2),
              last_error = $3, last_error_at = now() WHERE id = $1`,
      [id, capped / 1000, `cooldown: ${reason}`.slice(0, 500)],
    );
  }

  async isDisabled(): Promise<boolean> {
    if (this.killCache && Date.now() - this.killCache.at < 5_000) return this.killCache.value;
    const { rows } = await this.db.query<{ value: unknown }>("SELECT value FROM settings WHERE key = 'psn_disabled'");
    const value = rows[0]?.value === true;
    this.killCache = { value, at: Date.now() };
    return value;
  }

  // ---------------------------------------------------------------- admin

  async setKillSwitch(disabled: boolean) {
    await this.db.query(
      `INSERT INTO settings (key, value) VALUES ('psn_disabled', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify(disabled)],
    );
    this.killCache = { value: disabled, at: Date.now() };
  }

  /** Validates the npsso against Sony before storing it. */
  async addAccount(label: string, npsso: string): Promise<string> {
    assertNpssoShape(npsso);
    const tokens = await this.auth.fromNpsso(npsso);
    const id = `sa_${randomBytes(6).toString("hex")}`;
    await this.db.query(
      `INSERT INTO service_accounts (id, label, npsso_enc, npsso_expires_at) VALUES ($1, $2, $3, now() + interval '60 days')`,
      [id, label.slice(0, 80), this.box.encrypt(npsso)],
    );
    await this.saveTokens(id, tokens);
    this.log.info({ serviceAccount: id, label }, "psn service account added");
    return id;
  }

  async rotateNpsso(id: string, npsso: string) {
    assertNpssoShape(npsso);
    const tokens = await this.auth.fromNpsso(npsso);
    const { rows } = await this.db.query(
      `UPDATE service_accounts SET npsso_enc = $2, npsso_expires_at = now() + interval '60 days', state = 'active', consecutive_failures = 0,
              cooldown_until = NULL, last_error = NULL, updated_at = now() WHERE id = $1 RETURNING id`,
      [id, this.box.encrypt(npsso)],
    );
    if (!rows.length) throw new PsnError("not_found", "No such service account");
    this.memo.delete(id);
    await this.saveTokens(id, tokens);
  }

  async setState(id: string, state: "active" | "disabled") {
    const { rows } = await this.db.query(
      `UPDATE service_accounts SET state = $2, cooldown_until = NULL, consecutive_failures = 0, updated_at = now()
        WHERE id = $1 AND (state <> 'needs_npsso' OR $2 = 'disabled') RETURNING id`,
      [id, state],
    );
    if (!rows.length) throw new PsnError("not_found", "No such service account, or it needs a new npsso first");
    this.memo.delete(id);
  }

  async removeAccount(id: string) {
    await this.db.query("DELETE FROM service_accounts WHERE id = $1", [id]);
    this.memo.delete(id);
  }

  async status() {
    const { rows } = await this.db.query<Record<string, unknown>>(
      `SELECT id, label, state, consecutive_failures, last_error, last_error_at, cooldown_until,
              refresh_expires_at, npsso_expires_at, total_requests::text AS total_requests,
              CASE WHEN window_start + make_interval(secs => $1) > now() THEN window_count ELSE 0 END AS requests_this_window,
              -- refresh tokens only live ~10 days and are renewed from the npsso automatically;
              -- what needs a human is the npsso itself (60 days, verified live)
              (npsso_expires_at IS NOT NULL AND npsso_expires_at < now() + interval '7 days') AS npsso_renewal_due
         FROM service_accounts ORDER BY created_at`,
      [this.windowMs / 1000],
    );
    return {
      disabled: await this.isDisabled(),
      windowCap: this.opts.windowCap,
      minIntervalMs: this.opts.minIntervalMs,
      accounts: rows,
    };
  }
}
