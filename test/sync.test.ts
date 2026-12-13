import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { PsnError } from "../src/psn/errors.js";
import { PRIORITY } from "../src/sync/jobs.js";
import { FakePsn, game, resetDb, sharedDb, testContainer, title } from "./helpers.js";

const hb = { heartbeat: async () => true };

async function linked(nGames = 3, nTitles = 3) {
  const psn = new FakePsn();
  const c = await testContainer({}, { psn });
  const acc = psn.add({
    accountId: "2002",
    onlineId: "Aloy",
    games: Array.from({ length: nGames }, (_, i) => game(i + 1)),
    titles: Array.from({ length: nTitles }, (_, i) => title(i + 1)),
  });
  acc.aboutMe = (await c.links.start("u1", "Aloy")).code;
  await c.links.verify("u1");
  await c.db.query("DELETE FROM sync_jobs");
  psn.calls = [];
  return { c, psn, acc, db: c.db };
}

describe("syncer", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("full sync stores games, playtime, trophies", async () => {
    const { c, db } = await linked(3, 2);
    assert.equal(await c.syncer.fullSync("2002", hb), "done");
    const g = await db.query<{ n: number; s: string }>("SELECT count(*)::int AS n, sum(play_seconds)::text AS s FROM psn_games");
    assert.equal(g.rows[0]!.n, 3);
    assert.equal(Number(g.rows[0]!.s), (1 + 2 + 3) * 3600);
    const t = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM psn_trophy_titles");
    assert.equal(t.rows[0]!.n, 2);
    const p = await c.stats.profile("u1", "u1");
    assert.equal(p.games!.totalHours, 6);
    assert.equal(p.trophies!.level, 300);
  });

  test("privacy: hidden games are recorded as hidden and old rows erased", async () => {
    const { c, acc, db } = await linked();
    await c.syncer.fullSync("2002", hb);
    acc.gamesPrivate = true;
    await db.query("UPDATE psn_accounts SET last_deep_sync_at = NULL");
    await c.syncer.fullSync("2002", hb);
    const a = await db.query<{ games_visible: boolean }>("SELECT games_visible FROM psn_accounts");
    assert.equal(a.rows[0]!.games_visible, false);
    assert.equal((await db.query("SELECT 1 FROM psn_games")).rows.length, 0);
    const st = await c.links.status("u1");
    assert.ok(st.state === "linked" && st.privacy.fixes.length === 1);
  });

  test("incremental sync stops paging at the cutoff (saves PSN budget)", async () => {
    const { c, psn, db } = await linked(450, 1);
    await c.syncer.fullSync("2002", hb); // deep: reads all 3 pages
    assert.equal(psn.count("games"), 3);
    psn.calls = [];
    // pretend last sync was recent: everything older than ~2 days before it is unchanged
    // newest page spans ~2024-09..2025-03, so a cutoff of 2024-12-30 lands inside it
    await db.query("UPDATE psn_accounts SET last_full_sync_at = '2025-01-01', last_deep_sync_at = now()");
    await c.syncer.fullSync("2002", hb);
    assert.equal(psn.count("games"), 1, "newest page reached the cutoff; no further pages");
  });

  test("deep sync removes games that vanished; incremental never deletes", async () => {
    const { c, acc, db } = await linked(3);
    await c.syncer.fullSync("2002", hb);
    acc.games = acc.games.slice(0, 2);
    await db.query("UPDATE psn_accounts SET last_deep_sync_at = now()");
    await c.syncer.fullSync("2002", hb);
    assert.equal((await db.query("SELECT 1 FROM psn_games")).rows.length, 3, "incremental keeps rows");
    await db.query("UPDATE psn_accounts SET last_deep_sync_at = now() - interval '8 days'");
    await c.syncer.fullSync("2002", hb);
    assert.equal((await db.query("SELECT 1 FROM psn_games")).rows.length, 2, "deep pass removes the hidden game");
  });

  test("user unlinks mid-sync: nothing gets written back", async () => {
    const { c, db } = await linked();
    let n = 0;
    await c.syncer.fullSync("2002", {
      heartbeat: async () => {
        if (++n === 2) await c.links.unlink("u1");
        return true;
      },
    });
    assert.equal((await db.query("SELECT 1 FROM psn_games")).rows.length, 0);
    assert.equal((await db.query("SELECT 1 FROM psn_accounts")).rows.length, 0);
  });

  test("presence sync, including private presence", async () => {
    const { c, acc, db } = await linked();
    await c.syncer.presenceSync("2002");
    let p = await c.stats.presence("u1", "u1");
    assert.equal((p as { online?: boolean }).online, true);
    acc.presencePrivate = true;
    await c.syncer.presenceSync("2002");
    p = await c.stats.presence("u1", "u1");
    assert.deepEqual(p, { hidden: true });
    const r = await db.query<{ presence: unknown }>("SELECT presence FROM psn_accounts");
    assert.equal(r.rows[0]!.presence, null, "stale presence erased");
  });
});

describe("worker + queue", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("transient PSN failure: retried with backoff, attempt counted", async () => {
    const { c, psn, db } = await linked();
    await c.queue.enqueue("2002", "full_sync", PRIORITY.scheduled);
    psn.failNext.push(new PsnError("transient", "down"));
    await c.worker.runOnce();
    const j = await db.query<{ attempts: number; future: boolean; last_error: string }>(
      "SELECT attempts, run_after > now() AS future, last_error FROM sync_jobs",
    );
    assert.equal(j.rows[0]!.attempts, 1);
    assert.equal(j.rows[0]!.future, true);
    await db.query("UPDATE sync_jobs SET run_after = now()");
    await c.worker.runOnce();
    assert.equal((await db.query("SELECT 1 FROM sync_jobs")).rows.length, 0, "succeeded and removed");
  });

  test("rate limiting doesn't burn retries", async () => {
    const { c, psn, db } = await linked();
    await c.queue.enqueue("2002", "full_sync", PRIORITY.scheduled);
    psn.failNext.push(new PsnError("rate_limited", "429", { retryAfterMs: 600_000 }));
    await c.worker.runOnce();
    const j = await db.query<{ attempts: number; secs: number }>(
      "SELECT attempts, EXTRACT(EPOCH FROM run_after - now())::float8 AS secs FROM sync_jobs",
    );
    assert.equal(j.rows[0]!.attempts, 0);
    assert.ok(j.rows[0]!.secs > 500);
  });

  test("jobs die after max attempts instead of looping forever", async () => {
    const { c, psn, db } = await linked();
    await c.queue.enqueue("2002", "full_sync", PRIORITY.scheduled);
    await db.query("UPDATE sync_jobs SET max_attempts = 2");
    for (let i = 0; i < 2; i++) {
      psn.failNext.push(new PsnError("unknown", "weird"));
      await db.query("UPDATE sync_jobs SET run_after = now()");
      await c.worker.runOnce();
    }
    const j = await db.query<{ dead: boolean }>("SELECT dead FROM sync_jobs");
    assert.equal(j.rows[0]!.dead, true);
    assert.equal(await c.worker.runOnce(), false, "dead jobs are not picked up");
    assert.equal(await c.queue.retryDead(), 1);
  });

  test("enqueue is idempotent and a request during a run triggers a rerun", async () => {
    const { c, db } = await linked();
    await c.queue.enqueue("2002", "full_sync", PRIORITY.scheduled);
    await c.queue.enqueue("2002", "full_sync", PRIORITY.userWaiting);
    const j = await db.query<{ priority: number }>("SELECT priority FROM sync_jobs");
    assert.equal(j.rows.length, 1);
    assert.equal(j.rows[0]!.priority, PRIORITY.userWaiting);

    const job = (await c.queue.claim("w1"))!;
    await c.queue.enqueue("2002", "full_sync", PRIORITY.manualRefresh); // arrives mid-run
    await c.queue.complete(job, "w1");
    const after = await db.query("SELECT 1 FROM sync_jobs WHERE run_after <= now() AND locked_by IS NULL");
    assert.equal(after.rows.length, 1, "kept for a rerun instead of being lost");
  });

  test("two workers never process the same job", async () => {
    const { c } = await linked();
    await c.queue.enqueue("2002", "full_sync", PRIORITY.scheduled);
    const [a, b] = await Promise.all([c.queue.claim("w1"), c.queue.claim("w2")]);
    assert.equal([a, b].filter(Boolean).length, 1);
  });

  test("crashed worker's job is picked up after its lock expires", async () => {
    const { c, db } = await linked();
    await c.queue.enqueue("2002", "full_sync", PRIORITY.scheduled);
    assert.ok(await c.queue.claim("dead-worker"));
    assert.equal(await c.queue.claim("w2"), null);
    await db.query("UPDATE sync_jobs SET locked_until = now() - interval '1 second'");
    assert.ok(await c.queue.claim("w2"));
  });

  test("viewing a profile queues refreshes; viewing again doesn't duplicate", async () => {
    const { c, db } = await linked();
    await c.stats.profile("someone", "u1");
    await c.stats.profile("someone", "u1");
    const j = await db.query<{ kind: string }>("SELECT kind FROM sync_jobs ORDER BY kind");
    assert.deepEqual(j.rows.map((r) => r.kind), ["full_sync", "presence"]);
  });
});

describe("scheduler", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("schedules presence for hot accounts and full syncs for stale ones; cleans orphans", async () => {
    const { c, db } = await linked();
    await db.query("UPDATE psn_accounts SET last_viewed_at = now(), last_full_sync_at = now() - interval '2 days'");
    await db.query("INSERT INTO psn_accounts (account_id, online_id) VALUES ('999', 'Orphan')");
    await c.scheduler.tick();
    const j = await db.query<{ kind: string }>("SELECT kind FROM sync_jobs ORDER BY kind");
    assert.deepEqual(j.rows.map((r) => r.kind), ["full_sync", "presence"]);
    assert.equal((await db.query("SELECT 1 FROM psn_accounts WHERE account_id = '999'")).rows.length, 0);
  });

  test("only one scheduler is leader at a time", async () => {
    const { c, db } = await linked();
    const { Scheduler } = await import("../src/sync/scheduler.js");
    const other = new Scheduler(db, c.queue, c.cfg, c.log);
    await c.scheduler.tick();
    await db.query("DELETE FROM sync_jobs");
    await db.query("UPDATE psn_accounts SET last_full_sync_at = NULL");
    await other.tick(); // lease held by the first
    assert.equal((await db.query("SELECT 1 FROM sync_jobs")).rows.length, 0);
  });
});
