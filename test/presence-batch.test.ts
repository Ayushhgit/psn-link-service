import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { HttpPsnClient } from "../src/psn/client.js";
import { PsnError } from "../src/psn/errors.js";
import type { FetchLike } from "../src/psn/http.js";
import { PRIORITY } from "../src/sync/jobs.js";
import { FakeAuth, FakePsn, NPSSO_A, resetDb, sharedDb, testContainer } from "./helpers.js";

/** Link N accounts directly in the DB and queue a presence job for each. */
async function many(n: number) {
  const psn = new FakePsn();
  const c = await testContainer({}, { psn });
  for (let i = 0; i < n; i++) {
    const id = String(5000 + i);
    psn.add({ accountId: id, onlineId: `Player_${i}` });
    await c.db.query("INSERT INTO psn_links (user_id, account_id, online_id) VALUES ($1, $2, $3)", [`u${i}`, id, `Player_${i}`]);
    await c.db.query("INSERT INTO psn_accounts (account_id, online_id) VALUES ($1, $2)", [id, `Player_${i}`]);
    await c.queue.enqueue(id, "presence", PRIORITY.presenceViewed);
  }
  return { c, psn };
}

const drain = async (c: Awaited<ReturnType<typeof many>>["c"]) => {
  let n = 0;
  while (await c.worker.runOnce()) n++;
  return n;
};

describe("batch presence (userProfile/v2 basicPresences, 100 per call)", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("150 accounts cost 2 PSN requests instead of 150", async () => {
    const { c, psn } = await many(150);
    await drain(c);
    assert.equal(psn.count("presences"), 2);
    assert.equal(psn.count("presence"), 0);
    const r = await c.db.query<{ n: number }>("SELECT count(*)::int AS n FROM psn_accounts WHERE presence_visible AND presence IS NOT NULL");
    assert.equal(r.rows[0]!.n, 150);
    assert.equal((await c.db.query("SELECT 1 FROM sync_jobs")).rows.length, 0);
  });

  test("accounts PSN leaves out of the batch get checked individually (private != offline)", async () => {
    const { c, psn } = await many(5);
    psn.accounts.get("5002")!.presencePrivate = true;
    await drain(c);
    assert.equal(psn.count("presences"), 1);
    assert.equal(psn.count("presence"), 1, "only the missing account costs an extra request");
    const r = await c.db.query<{ presence_visible: boolean }>("SELECT presence_visible FROM psn_accounts WHERE account_id = '5002'");
    assert.equal(r.rows[0]!.presence_visible, false);
  });

  test("if Sony changes the batch endpoint, we fall back to single lookups and stop trying for an hour", async () => {
    const { c, psn } = await many(4);
    psn.batchMode = "broken";
    await drain(c);
    assert.equal(psn.count("presences"), 1);
    assert.equal(psn.count("presence"), 4);
    for (const id of ["5000", "5001"]) await c.queue.enqueue(id, "presence", PRIORITY.presenceViewed);
    await drain(c);
    assert.equal(psn.count("presences"), 1, "batch disabled after failure");
    assert.equal(psn.count("presence"), 6);
  });

  test("PSN outage during a batch retries every job later, none lost", async () => {
    const { c, psn } = await many(3);
    psn.failNext.push(new PsnError("transient", "down"));
    await c.worker.runOnce();
    const r = await c.db.query<{ n: number }>("SELECT count(*)::int AS n FROM sync_jobs WHERE run_after > now() AND attempts = 1");
    assert.equal(r.rows[0]!.n, 3);
  });
});

describe("HttpPsnClient.getPresences", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  async function client(f: FetchLike) {
    const c = await testContainer({}, { auth: new FakeAuth(), sleep: async () => undefined });
    await c.pool.addAccount("a", NPSSO_A);
    return new HttpPsnClient(c.pool, 2000, f);
  }

  test("builds the v2 batch URL and maps results by accountId", async () => {
    let seen = "";
    const cl = await client(async (u) => {
      seen = u;
      return new Response(
        JSON.stringify({
          basicPresences: [
            { accountId: "11", primaryPlatformInfo: { onlineStatus: "online", platform: "PS5" }, gameTitleInfoList: [{ titleName: "Astro Bot", npTitleId: "PPSA1" }] },
            { accountId: "22", primaryPlatformInfo: { onlineStatus: "offline", platform: "PS4", lastOnlineDate: "2026-01-01T00:00:00Z" } },
            { accountId: "99", primaryPlatformInfo: { onlineStatus: "online" } },
          ],
        }),
      );
    });
    const m = await cl.getPresences(["11", "22", "11"]);
    const url = new URL(seen);
    assert.equal(url.pathname, "/api/userProfile/v2/internal/users/basicPresences");
    assert.equal(url.searchParams.get("accountIds"), "11,22");
    assert.equal(m.get("11")!.nowPlaying[0]!.name, "Astro Bot");
    assert.equal(m.get("22")!.online, false);
    assert.ok(!m.has("99"), "never trust accounts we didn't ask for");
  });

  test("unexpected shape -> schema error (triggers fallback)", async () => {
    const cl = await client(async () => new Response(JSON.stringify({ somethingElse: [] })));
    await assert.rejects(cl.getPresences(["11"]), (e: PsnError) => e.kind === "schema");
  });

  test("over-size batches and bad IDs are rejected before any request", async () => {
    let calls = 0;
    const cl = await client(async () => (calls++, new Response("{}")));
    await assert.rejects(cl.getPresences(Array.from({ length: 101 }, (_, i) => String(i))), (e: PsnError) => e.kind === "bad_request");
    await assert.rejects(cl.getPresences(["1,2"]), (e: PsnError) => e.kind === "bad_request");
    assert.equal(calls, 0);
  });
});
