import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { SecretBox } from "../src/crypto.js";
import { PsnError } from "../src/psn/errors.js";
import { ServiceAccountPool, type PoolOptions } from "../src/psn/pool.js";
import { FakeAuth, NPSSO_A, NPSSO_B, resetDb, SECRETS, sharedDb, silentLog, testContainer } from "./helpers.js";

const box = new SecretBox(SECRETS.TOKEN_ENC_KEY);

async function setup(opts: Partial<PoolOptions> = {}, auth = new FakeAuth()) {
  await testContainer(); // runs migrations + wipes tables
  const db = await sharedDb();
  const o: PoolOptions = { minIntervalMs: 100, windowCap: 1000, interactiveMaxWaitMs: 10_000, ...opts };
  const mk = () => new ServiceAccountPool(db, box, auth, o, silentLog);
  return { db, auth, pool: mk(), mk };
}

const ok = (token: string) => Promise.resolve(token);

describe("service-account pool", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("no accounts -> unavailable", async () => {
    const { pool } = await setup();
    await assert.rejects(pool.call(ok), (e: PsnError) => e.kind === "unavailable");
  });

  test("tokens are stored encrypted, never plaintext", async () => {
    const { pool, db } = await setup();
    await pool.addAccount("main", NPSSO_A);
    await pool.call(ok);
    const { rows } = await db.query<Record<string, string>>("SELECT npsso_enc, access_enc, refresh_enc FROM service_accounts");
    const dump = JSON.stringify(rows);
    assert.ok(!dump.includes(NPSSO_A) && !dump.includes("access-") && !dump.includes("refresh-"));
    assert.equal(box.decrypt(rows[0]!.npsso_enc!), NPSSO_A);
  });

  test("rate limit holds across PROCESSES (two pools, one DB)", async () => {
    const { pool, mk } = await setup({ minIntervalMs: 120 });
    await pool.addAccount("main", NPSSO_A);
    const other = mk(); // simulates a second server instance
    await other.call(ok); // warm token so timings are pure limiter
    const stamps: number[] = [];
    const work = async () => (stamps.push(Date.now()), "x");
    await Promise.all([pool.call(work), other.call(work), pool.call(work), other.call(work), pool.call(work)]);
    stamps.sort((a, b) => a - b);
    for (let i = 1; i < stamps.length; i++)
      assert.ok(stamps[i]! - stamps[i - 1]! >= 100, `gap ${stamps[i]! - stamps[i - 1]!}ms < limiter interval`);
  });

  test("window cap defers requests to the next window", async () => {
    const { pool } = await setup({ minIntervalMs: 1, windowCap: 3, windowMs: 400 });
    await pool.addAccount("main", NPSSO_A);
    const t0 = Date.now();
    for (let i = 0; i < 4; i++) await pool.call(ok);
    assert.ok(Date.now() - t0 >= 350, "4th request must wait for a new window");
  });

  test("interactive call fails fast with busy instead of queueing", async () => {
    const { pool, db } = await setup({ minIntervalMs: 100, interactiveMaxWaitMs: 1000 });
    await pool.addAccount("main", NPSSO_A);
    await db.query("UPDATE service_accounts SET next_slot_at = now() + interval '1 hour'");
    await assert.rejects(pool.call(ok, { interactive: true }), (e: PsnError) => e.kind === "busy");
  });

  test("401 drops token, refreshes once, retries and succeeds", async () => {
    const { pool, auth } = await setup();
    await pool.addAccount("main", NPSSO_A);
    let n = 0;
    const res = await pool.call(async (t) => {
      if (n++ === 0) throw new PsnError("auth", "expired");
      return t;
    });
    assert.equal(n, 2);
    assert.equal(auth.refreshCalls, 1, "used refresh token, not a new npsso login");
    assert.notEqual(res, "access-1");
  });

  test("429 cools that account down and fails over to another", async () => {
    const { pool, db } = await setup();
    const a = await pool.addAccount("a", NPSSO_A);
    await pool.addAccount("b", NPSSO_B);
    const used: string[] = [];
    await pool.call(async (t) => {
      used.push(t);
      if (used.length === 1) throw new PsnError("rate_limited", "429", { retryAfterMs: 60_000 });
      return t;
    });
    assert.equal(used.length, 2);
    assert.notEqual(used[0], used[1]);
    const { rows } = await db.query<{ id: string; cooling: boolean }>("SELECT id, cooldown_until > now() AS cooling FROM service_accounts");
    const cooled = rows.filter((r) => r.cooling).map((r) => r.id);
    assert.equal(cooled.length, 1);
    assert.ok(cooled[0] === a || used.length === 2);
  });

  test("all accounts cooling -> rate_limited with retry hint", async () => {
    const { pool, db } = await setup();
    await pool.addAccount("a", NPSSO_A);
    await db.query("UPDATE service_accounts SET cooldown_until = now() + interval '10 minutes'");
    await assert.rejects(pool.call(ok), (e: PsnError) => e.kind === "rate_limited" && (e.details.retryAfterMs ?? 0) > 500_000);
  });

  test("revoked npsso parks the account as needs_npsso and fails over", async () => {
    const auth = new FakeAuth();
    const { pool, db } = await setup({}, auth);
    const a = await pool.addAccount("a", NPSSO_A);
    await pool.addAccount("b", NPSSO_B);
    // Expire a's tokens and revoke its npsso: next use must fall back to npsso and fail.
    await db.query("UPDATE service_accounts SET access_enc = NULL, refresh_enc = NULL, next_slot_at = now() - interval '1 hour' WHERE id = $1", [a]);
    await db.query("UPDATE service_accounts SET next_slot_at = now() + interval '1 second' WHERE id <> $1", [a]);
    auth.revoked.add(NPSSO_A);
    assert.ok(await pool.call(ok));
    const { rows } = await db.query<{ state: string }>("SELECT state FROM service_accounts WHERE id = $1", [a]);
    assert.equal(rows[0]!.state, "needs_npsso");
    // rotating in a fresh npsso brings it back
    await pool.rotateNpsso(a, "C".repeat(64));
    const after = await db.query<{ state: string }>("SELECT state FROM service_accounts WHERE id = $1", [a]);
    assert.equal(after.rows[0]!.state, "active");
  });

  test("addAccount rejects a bad npsso before storing anything", async () => {
    const auth = new FakeAuth();
    const { pool, db } = await setup({}, auth);
    auth.revoked.add(NPSSO_A);
    await assert.rejects(pool.addAccount("a", NPSSO_A), (e: PsnError) => e.kind === "npsso_invalid");
    await assert.rejects(pool.addAccount("a", "short"), (e: PsnError) => e.kind === "npsso_invalid");
    const { rows } = await db.query("SELECT 1 FROM service_accounts");
    assert.equal(rows.length, 0);
  });

  test("token refresh is single-flight across processes", async () => {
    const auth = new FakeAuth(150);
    const { pool, mk, db } = await setup({ minIntervalMs: 1 }, auth);
    await pool.addAccount("a", NPSSO_A);
    await db.query("UPDATE service_accounts SET access_enc = NULL, access_expires_at = NULL");
    const before = auth.refreshCalls + auth.npssoCalls;
    const others = [mk(), mk(), mk()];
    await Promise.all(others.map((p) => p.call(ok)));
    assert.equal(auth.refreshCalls + auth.npssoCalls - before, 1, "only one process should hit Sony auth");
  });

  test("refresh token rejected -> falls back to npsso once", async () => {
    const auth = new FakeAuth();
    const { pool, db } = await setup({}, auth);
    await pool.addAccount("a", NPSSO_A);
    await db.query("UPDATE service_accounts SET access_enc = NULL");
    auth.refreshBroken = true;
    const before = auth.npssoCalls;
    await pool.call(ok);
    assert.equal(auth.npssoCalls - before, 1);
  });

  test("kill switch stops all calls immediately", async () => {
    const { pool } = await setup();
    await pool.addAccount("a", NPSSO_A);
    await pool.setKillSwitch(true);
    await assert.rejects(pool.call(ok), (e: PsnError) => e.kind === "disabled");
    await pool.setKillSwitch(false);
    assert.ok(await pool.call(ok));
  });

  test("privacy errors don't count as account failures", async () => {
    const { pool, db } = await setup();
    await pool.addAccount("a", NPSSO_A);
    for (let i = 0; i < 6; i++)
      await assert.rejects(pool.call(async () => { throw new PsnError("private", "p"); }), (e: PsnError) => e.kind === "private");
    const { rows } = await db.query<{ consecutive_failures: number; cooling: boolean | null }>(
      "SELECT consecutive_failures, cooldown_until > now() AS cooling FROM service_accounts",
    );
    assert.equal(rows[0]!.consecutive_failures, 0);
    assert.notEqual(rows[0]!.cooling, true);
  });

  test("repeated transient failures cool the account down", async () => {
    const { pool, db } = await setup({ minIntervalMs: 1 });
    await pool.addAccount("a", NPSSO_A);
    for (let i = 0; i < 2; i++)
      await pool.call(async () => { throw new PsnError("transient", "boom"); }).catch(() => undefined);
    const { rows } = await db.query<{ cooling: boolean }>("SELECT cooldown_until > now() AS cooling FROM service_accounts");
    assert.equal(rows[0]!.cooling, true);
  });
});
