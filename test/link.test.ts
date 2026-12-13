import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { aboutMeContainsCode, generateCode, LinkError } from "../src/link/service.js";
import { PsnError } from "../src/psn/errors.js";
import { FakePsn, game, resetDb, sharedDb, testContainer } from "./helpers.js";

const isLinkErr = (code: string) => (e: unknown) => e instanceof LinkError && e.code === code;

async function setup(over: Record<string, string> = {}) {
  const psn = new FakePsn();
  const c = await testContainer(over, { psn });
  const acc = psn.add({ accountId: "1001", onlineId: "Kratos_99", games: [game(1), game(2)] });
  return { c, psn, acc, links: c.links, db: c.db };
}

describe("code helpers", () => {
  test("codes: prefix, unambiguous alphabet, high entropy", () => {
    for (let i = 0; i < 100; i++) assert.match(generateCode("GG"), /^GG-[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(new Set(Array.from({ length: 5000 }, () => generateCode("GG"))).size, 5000);
  });
  test("About Me matching tolerates formatting, rejects partials", () => {
    assert.ok(aboutMeContainsCode("hi GG-AB23CD45 :)", "GG-AB23CD45"));
    assert.ok(aboutMeContainsCode("gg ab23 cd45", "GG-AB23CD45"));
    assert.ok(aboutMeContainsCode("GG_AB23CD45", "GG-AB23CD45"));
    assert.ok(aboutMeContainsCode("ＧＧ-ＡＢ23CD45", "GG-AB23CD45"), "full-width chars from console keyboards");
    assert.ok(!aboutMeContainsCode("GG-AB23CD4", "GG-AB23CD45"));
    assert.ok(!aboutMeContainsCode("", "GG-AB23CD45"));
  });
});

describe("linking", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("happy path: start -> paste -> verify -> linked + sync queued", async () => {
    const { links, acc, db } = await setup();
    const s = await links.start("user1", "kratos_99");
    assert.equal(s.onlineId, "Kratos_99");
    acc.aboutMe = `Hello ${s.code}`;
    const r = await links.verify("user1");
    assert.deepEqual(r, { accountId: "1001", onlineId: "Kratos_99", transferred: false });
    const jobs = await db.query<{ kind: string }>("SELECT kind FROM sync_jobs WHERE account_id = '1001' ORDER BY kind");
    assert.deepEqual(jobs.rows.map((j) => j.kind), ["full_sync", "presence"]);
    assert.equal((await links.status("user1")).state, "linked");
  });

  test("wrong / missing code is rejected and counts attempts", async () => {
    const { links, acc } = await setup();
    await links.start("user1", "Kratos_99");
    acc.aboutMe = "GG-WRONGCDE";
    await assert.rejects(links.verify("user1"), (e) => e instanceof LinkError && e.code === "CODE_NOT_FOUND" && e.extra.attemptsLeft === 9);
  });

  test("someone else's About Me code can't link YOUR app account to THEIR PSN", async () => {
    // attacker starts a link for victim's PSN; victim never pastes attacker's code
    const { links, acc } = await setup();
    const atk = await links.start("attacker", "Kratos_99");
    const victim = await links.start("victim", "Kratos_99");
    assert.notEqual(atk.code, victim.code);
    acc.aboutMe = victim.code;
    await assert.rejects(links.verify("attacker"), isLinkErr("CODE_NOT_FOUND"));
    await links.verify("victim");
  });

  test("attempts are capped, then the challenge is destroyed", async () => {
    const { links } = await setup({ LINK_MAX_VERIFY_ATTEMPTS: "3" });
    await links.start("user1", "Kratos_99");
    for (let i = 0; i < 3; i++) await assert.rejects(links.verify("user1"), isLinkErr("CODE_NOT_FOUND"));
    await assert.rejects(links.verify("user1"), isLinkErr("TOO_MANY_ATTEMPTS"));
    await assert.rejects(links.verify("user1"), isLinkErr("NO_CHALLENGE"));
  });

  test("verify spam is throttled", async () => {
    const { links } = await setup({ LINK_MIN_VERIFY_GAP_SEC: "30" });
    await links.start("user1", "Kratos_99");
    await assert.rejects(links.verify("user1"), isLinkErr("CODE_NOT_FOUND"));
    await assert.rejects(links.verify("user1"), isLinkErr("SLOW_DOWN"));
  });

  test("expired code", async () => {
    const { links, acc, db } = await setup();
    const s = await links.start("user1", "Kratos_99");
    acc.aboutMe = s.code;
    await db.query("UPDATE link_challenges SET expires_at = now() - interval '1 second'");
    await assert.rejects(links.verify("user1"), isLinkErr("CODE_EXPIRED"));
    await assert.rejects(links.verify("user1"), isLinkErr("NO_CHALLENGE"), "expired challenge must really be deleted");
  });

  test("restarting for the same account keeps the same code (refresh-safe)", async () => {
    const { links } = await setup();
    const a = await links.start("user1", "Kratos_99");
    const b = await links.start("user1", "Kratos_99");
    assert.equal(a.code, b.code);
  });

  test("PSN rename between start and verify: still binds by accountId, stores new name", async () => {
    const { links, acc } = await setup();
    const s = await links.start("user1", "Kratos_99");
    acc.onlineId = "Kratos_Renamed";
    acc.aboutMe = s.code;
    const r = await links.verify("user1");
    assert.equal(r.accountId, "1001");
    assert.equal(r.onlineId, "Kratos_Renamed");
  });

  test("ownership transfer: fresh proof moves the account (sold/recovered accounts)", async () => {
    const { links, acc, db } = await setup();
    acc.aboutMe = (await links.start("oldOwner", "Kratos_99")).code;
    await links.verify("oldOwner");
    const s = await links.start("newOwner", "Kratos_99");
    assert.equal(s.linkedElsewhere, true);
    acc.aboutMe = s.code;
    const r = await links.verify("newOwner");
    assert.equal(r.transferred, true);
    assert.equal((await links.status("oldOwner")).state, "unlinked");
    assert.equal((await links.status("newOwner")).state, "linked");
    const ev = await db.query("SELECT 1 FROM link_events WHERE user_id = 'oldOwner' AND event = 'link_transferred_away'");
    assert.equal(ev.rows.length, 1);
  });

  test("concurrent verifies for the same user: exactly one link, no duplicates", async () => {
    const { links, acc, db } = await setup();
    acc.aboutMe = (await links.start("user1", "Kratos_99")).code;
    const results = await Promise.allSettled([links.verify("user1"), links.verify("user1"), links.verify("user1")]);
    assert.ok(results.filter((r) => r.status === "fulfilled").length >= 1);
    const n = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM psn_links");
    assert.equal(n.rows[0]!.n, 1);
  });

  test("one PSN account can never be linked to two users at once", async () => {
    const { links, acc, db } = await setup();
    const a = await links.start("u1", "Kratos_99");
    const b = await links.start("u2", "Kratos_99");
    acc.aboutMe = `${a.code} ${b.code}`;
    await Promise.allSettled([links.verify("u1"), links.verify("u2")]);
    const n = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM psn_links WHERE account_id = '1001'");
    assert.equal(n.rows[0]!.n, 1);
  });

  test("already linked -> must unlink before switching", async () => {
    const { links, acc } = await setup();
    acc.aboutMe = (await links.start("user1", "Kratos_99")).code;
    await links.verify("user1");
    await assert.rejects(links.start("user1", "Kratos_99"), isLinkErr("ALREADY_LINKED"));
  });

  test("start rate limit per user", async () => {
    const { links } = await setup({ LINK_MAX_STARTS_PER_HOUR: "2" });
    await links.start("user1", "Kratos_99");
    await links.start("user1", "Kratos_99");
    await assert.rejects(links.start("user1", "Kratos_99"), isLinkErr("TOO_MANY_STARTS"));
  });

  test("bad / unknown online IDs", async () => {
    const { links, psn } = await setup();
    await assert.rejects(links.start("user1", "x"), isLinkErr("INVALID_ONLINE_ID"));
    await assert.rejects(links.start("user1", "'; DROP TABLE--"), isLinkErr("INVALID_ONLINE_ID"));
    await assert.rejects(links.start("user1", "NoSuchUser"), isLinkErr("PSN_NOT_FOUND"));
    assert.equal(psn.count("resolve"), 1, "invalid IDs never reach PSN");
  });

  test("private profile at verify gives an actionable error", async () => {
    const { links, acc } = await setup();
    await links.start("user1", "Kratos_99");
    acc.profilePrivate = true;
    await assert.rejects(links.verify("user1"), isLinkErr("PROFILE_PRIVATE"));
  });

  test("PSN outage during verify surfaces as PsnError and doesn't corrupt state", async () => {
    const { links, acc, psn } = await setup();
    acc.aboutMe = (await links.start("user1", "Kratos_99")).code;
    psn.failNext.push(new PsnError("transient", "down"));
    await assert.rejects(links.verify("user1"), (e: PsnError) => e.kind === "transient");
    const r = await links.verify("user1"); // retry works
    assert.equal(r.accountId, "1001");
  });

  test("unlink erases all stored PSN data", async () => {
    const { c, links, acc, db } = await setup();
    acc.aboutMe = (await links.start("user1", "Kratos_99")).code;
    await links.verify("user1");
    await c.syncer.fullSync("1001", { heartbeat: async () => true });
    assert.ok((await db.query("SELECT 1 FROM psn_games")).rows.length > 0);
    await links.unlink("user1");
    for (const t of ["psn_links", "psn_accounts", "psn_games", "psn_trophy_titles", "sync_jobs", "link_challenges"])
      assert.equal((await db.query(`SELECT 1 FROM ${t}`)).rows.length, 0, `${t} not empty`);
  });

  test("manual refresh limited to once per 5 minutes", async () => {
    const { links, acc } = await setup();
    acc.aboutMe = (await links.start("user1", "Kratos_99")).code;
    await links.verify("user1");
    await links.requestRefresh("user1");
    await assert.rejects(links.requestRefresh("user1"), isLinkErr("SLOW_DOWN"));
  });
});
