import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { isGameCategory, platformOf } from "../src/psn/client.js";
import { FakeAuth, FakePsn, game, NPSSO_A, resetDb, sharedDb, testContainer } from "./helpers.js";

// Regression tests for behaviour observed against real PSN on 2026-12-02 (see docs/psn-reverse-engineering.md).

describe("game categories seen live", () => {
  test("media / non-game apps are not games", () => {
    for (const c of ["ps5_native_media_app", "ps5_web_based_media_app", "ps4_videoservice_web_app", "ps4_nongame_mini_app"])
      assert.equal(isGameCategory(c), false, c);
    for (const c of ["ps4_game", "ps5_native_game", "pspc_game", "unknown", "not_found", null])
      assert.equal(isGameCategory(c), true, String(c));
  });
  test("platform from title ID when the category is unknown/not_found", () => {
    assert.equal(platformOf("unknown", "PPSA01234_00"), "PS5");
    assert.equal(platformOf("not_found", "CUSA05678_00"), "PS4");
    assert.equal(platformOf("not_found", "NPUB31234_00"), "other");
    assert.equal(platformOf("ps4_game", "PPSA1"), "PS4", "explicit category wins");
  });
});

describe("Netflix hours never count as gaming hours", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("apps excluded from totals, top lists and new_game events; listable on request", async () => {
    const psn = new FakePsn();
    const c = await testContainer({}, { psn });
    const acc = psn.add({
      accountId: "6006",
      onlineId: "Gamer_1",
      games: [game(1), game(2), game(900, { name: "Netflix", isGame: false, category: "ps4_videoservice_web_app", playSeconds: 999 * 3600 })],
    });
    acc.aboutMe = (await c.links.start("u1", "Gamer_1")).code;
    await c.links.verify("u1");
    await c.syncer.fullSync("6006", { heartbeat: async () => true });
    const p = await c.stats.profile("u1", "u1");
    assert.equal(p.games!.total, 2);
    assert.equal(p.games!.totalHours, 3);
    assert.ok(!(p.games!.mostPlayed as Record<string, unknown>[]).some((g) => g.name === "Netflix"));
    assert.equal((await c.stats.games("u1", "u1", "playtime", 10, 0)).total, 2);
    const withApps = await c.stats.games("u1", "u1", "playtime", 10, 0, true);
    assert.equal(withApps.total, 3);
    assert.equal((withApps.items[0] as { isGame?: boolean }).isGame, false);

    acc.games.push(game(901, { name: "YouTube", isGame: false, category: "ps5_native_media_app", lastPlayed: new Date().toISOString() }));
    await c.syncer.fullSync("6006", { heartbeat: async () => true });
    assert.equal((await c.stats.activity("u1", "u1", 10)).items.length, 0, "opening YouTube is not a 'new game'");
  });
});

describe("npsso renewal warning", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("tracks the 60-day npsso, not the ~10-day refresh token", async () => {
    const c = await testContainer({}, { auth: new FakeAuth() });
    const id = await c.pool.addAccount("a", NPSSO_A);
    await c.db.query("UPDATE service_accounts SET refresh_expires_at = now() + interval '2 days'");
    let a = (await c.pool.status()).accounts[0] as { npsso_renewal_due: boolean };
    assert.equal(a.npsso_renewal_due, false, "short refresh token alone is fine: it renews from the npsso");
    await c.db.query("UPDATE service_accounts SET npsso_expires_at = now() + interval '3 days' WHERE id = $1", [id]);
    a = (await c.pool.status()).accounts[0] as { npsso_renewal_due: boolean };
    assert.equal(a.npsso_renewal_due, true);
  });
});
