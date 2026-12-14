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

  test("enqueueing many at once does to each what enqueueing one does", async () => {
    const { c, db } = await linked();
    await c.queue.enqueue("a", "presence", PRIORITY.scheduled);
    await c.queue.enqueue("b", "presence", PRIORITY.verifyFollowUp);
    await c.queue.enqueue("c", "presence", PRIORITY.scheduled);
    await db.query("UPDATE sync_jobs SET dead = true, attempts = 8 WHERE account_id = 'c'");
    const running = (await c.queue.claim("w1"))!; // b: the most urgent
    assert.equal(running.account_id, "b");

    await c.queue.enqueueMany(["a", "b", "c", "d", "d"], "presence", PRIORITY.presenceViewed);
    await c.queue.enqueueMany([], "presence", PRIORITY.presenceViewed);
    const j = await db.query<{ account_id: string; priority: number; rerun: boolean; dead: boolean; attempts: number }>(
      "SELECT account_id, priority, rerun, dead, attempts FROM sync_jobs WHERE kind = 'presence' ORDER BY account_id",
    );
    assert.deepEqual(j.rows, [
      { account_id: "a", priority: PRIORITY.presenceViewed, rerun: false, dead: false, attempts: 0 }, // more urgent now
      { account_id: "b", priority: PRIORITY.verifyFollowUp, rerun: true, dead: false, attempts: 1 }, // running: runs again after
      { account_id: "c", priority: PRIORITY.presenceViewed, rerun: false, dead: false, attempts: 0 }, // revived
      { account_id: "d", priority: PRIORITY.presenceViewed, rerun: false, dead: false, attempts: 0 }, // new, once
    ]);
    assert.equal((await db.query("SELECT 1 FROM sync_jobs WHERE kind = 'full_sync'")).rows.length, 0, "only the kind asked for");
  });

  test("completing a batch removes the done, keeps reruns, and leaves jobs another worker took over", async () => {
    const { c, db } = await linked();
    for (const id of ["a", "b", "c", "d"]) await c.queue.enqueue(id, "presence", PRIORITY.presenceViewed);
    const first = (await c.queue.claim("w1"))!;
    const jobs = [first, ...(await c.queue.claimMore("w1", "presence", 2))];
    assert.equal(jobs.length, 3);
    const [done, again, lost] = jobs as [typeof first, typeof first, typeof first];
    await c.queue.enqueue(again.account_id, "presence", PRIORITY.manualRefresh); // asked for again mid-run
    await db.query("UPDATE sync_jobs SET locked_by = 'w2' WHERE id = $1::bigint", [lost.id]); // lock expired, w2 has it

    await c.queue.completeMany(jobs, "w1");
    await c.queue.completeMany([], "w1");
    const left = await db.query<{ account_id: string; locked_by: string | null; rerun: boolean; attempts: number; ready: boolean }>(
      "SELECT account_id, locked_by, rerun, attempts, run_after <= now() AS ready FROM sync_jobs ORDER BY account_id",
    );
    const by = new Map(left.rows.map((r) => [r.account_id, r]));
    assert.equal(by.has(done.account_id), false, "done: gone");
    assert.deepEqual(by.get(again.account_id), { account_id: again.account_id, locked_by: null, rerun: false, attempts: 0, ready: true }, "rerun: released to run now");
    assert.equal(by.get(lost.account_id)!.locked_by, "w2", "another worker's: untouched");
    assert.equal(left.rows.length, 3, "and the job that was never claimed is still queued");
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

  test("queues every due account in one sweep, and cleans up hourly rather than on every tick", async () => {
    const { c, db } = await linked();
    for (let i = 0; i < 30; i++) {
      await db.query("INSERT INTO psn_accounts (account_id, online_id, last_viewed_at) VALUES ($1, $2, now())", [`50${i}`, `Hot${i}`]);
      await db.query("INSERT INTO psn_links (user_id, account_id, online_id) VALUES ($1, $2, $3)", [`hot${i}`, `50${i}`, `Hot${i}`]);
    }
    await db.query("UPDATE psn_accounts SET last_viewed_at = now()");
    await c.scheduler.tick();
    const n = await db.query<{ kind: string; n: number }>("SELECT kind, count(*)::int AS n FROM sync_jobs GROUP BY kind ORDER BY kind");
    assert.deepEqual(n.rows, [{ kind: "full_sync", n: 31 }, { kind: "presence", n: 31 }]);

    await db.query("INSERT INTO psn_accounts (account_id, online_id) VALUES ('999', 'Orphan')");
    await c.scheduler.tick();
    assert.equal((await db.query("SELECT 1 FROM psn_accounts WHERE account_id = '999'")).rows.length, 1, "retention ran on the first tick; not again within the hour");
    (c.scheduler as unknown as { lastRetentionAt: number }).lastRetentionAt = Date.now() - 3600_001;
    await c.scheduler.tick();
    assert.equal((await db.query("SELECT 1 FROM psn_accounts WHERE account_id = '999'")).rows.length, 0, "an hour on, it runs again");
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
