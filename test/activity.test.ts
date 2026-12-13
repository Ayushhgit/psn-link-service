import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { diffGames, diffPresence, diffTrophyLevel, diffTrophyTitles } from "../src/sync/activity.js";
import { signWebhook, verifyWebhook } from "../src/sync/webhooks.js";
import { FakePsn, game, resetDb, sharedDb, testContainer, title } from "./helpers.js";

const hb = { heartbeat: async () => true };
const WEBHOOK = { WEBHOOK_URL: "https://hooks.example.test/psn", WEBHOOK_SECRET: "s".repeat(40) };

async function linked(over: Record<string, string> = {}, posts: { body: string; headers: Record<string, string> }[] = [], status = 200) {
  const psn = new FakePsn();
  const c = await testContainer(over, {
    psn,
    webhookFetch: async (_u, init) => {
      posts.push({ body: String(init.body), headers: init.headers as Record<string, string> });
      return new Response("", { status });
    },
  });
  const acc = psn.add({ accountId: "4004", onlineId: "Kratos", games: [game(1)], titles: [title(1, { earned: { platinum: 0, gold: 0, silver: 1, bronze: 2 } })] });
  acc.aboutMe = (await c.links.start("u1", "Kratos")).code;
  await c.links.verify("u1");
  await c.syncer.fullSync("4004", hb); // baseline
  return { c, psn, acc, db: c.db, posts };
}

describe("activity diffing (pure)", () => {
  test("trophies + platinum", () => {
    const prev = new Map([["NP1", { platinum: 0, gold: 1, silver: 0, bronze: 3 }]]);
    const ev = diffTrophyTitles(prev, [title(1, { npCommunicationId: "NP1", earned: { platinum: 1, gold: 2, silver: 0, bronze: 3 } })]);
    assert.deepEqual(ev.map((e) => e.kind), ["platinum", "trophies_earned"]);
    assert.deepEqual(ev[1]!.payload.gained, { platinum: 1, gold: 1, silver: 0, bronze: 0 });
  });
  test("no change, no event", () => {
    const c = { platinum: 0, gold: 1, silver: 0, bronze: 3 };
    assert.equal(diffTrophyTitles(new Map([["NP1", c]]), [title(1, { npCommunicationId: "NP1", earned: c })]).length, 0);
  });
  test("new games, level up, presence transitions", () => {
    assert.equal(diffGames(new Set(["A"]), [game(1, { titleId: "A" }), game(2, { titleId: "B" })]).length, 1);
    assert.equal(diffTrophyLevel({ level: 5, progress: 0, tier: 1, earned: { platinum: 0, gold: 0, silver: 0, bronze: 0 } }, { level: 6, progress: 0, tier: 1, earned: { platinum: 0, gold: 0, silver: 0, bronze: 0 } }).length, 1);
    const playing = { online: true, platform: "PS5", lastOnline: null, nowPlaying: [{ titleId: "T1", name: "Astro", iconUrl: null, platform: "PS5" }] };
    const offline = { online: false, platform: "PS5", lastOnline: null, nowPlaying: [] };
    assert.equal(diffPresence(offline, playing).length, 1);
    assert.equal(diffPresence(playing, playing).length, 0, "still playing the same game");
    assert.equal(diffPresence(playing, offline).length, 0);
    assert.equal(diffPresence(null, playing).length, 1);
  });
});

describe("activity feed", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("first sync is a silent baseline", async () => {
    const { db } = await linked();
    assert.equal((await db.query("SELECT 1 FROM psn_activity")).rows.length, 0);
  });

  test("earning a platinum + starting a new game produce events, once", async () => {
    const { c, acc, db } = await linked();
    acc.titles = [title(1, { earned: { platinum: 1, gold: 3, silver: 1, bronze: 2 }, lastUpdated: new Date().toISOString() })];
    acc.games = [...acc.games, game(9, { lastPlayed: new Date().toISOString() })];
    await c.syncer.fullSync("4004", hb);
    await c.syncer.fullSync("4004", hb); // re-run must not duplicate
    const kinds = (await db.query<{ kind: string }>("SELECT kind FROM psn_activity ORDER BY kind")).rows.map((r) => r.kind);
    assert.deepEqual(kinds, ["new_game", "platinum", "trophies_earned"]);
    const feed = await c.stats.activity("u2", "u1", 10);
    assert.equal(feed.items.length, 3);
    assert.match(feed.items[0]!.id, /^psnact_\d+$/);
  });

  test("now playing from presence", async () => {
    const { c, acc } = await linked();
    acc.presence = { online: false, platform: "PS5", lastOnline: null, nowPlaying: [] };
    await c.syncer.presenceSync("4004");
    acc.presence = { online: true, platform: "PS5", lastOnline: null, nowPlaying: [{ titleId: "PPSA9", name: "Ghost of Yotei", iconUrl: null, platform: "PS5" }] };
    await c.syncer.presenceSync("4004");
    await c.syncer.presenceSync("4004");
    const feed = await c.stats.activity("u1", "u1", 10);
    assert.deepEqual(feed.items.map((i) => i.type), ["now_playing"]);
  });

  test("feed hides kinds the user made private on PSN, and the whole feed when private in-app", async () => {
    const { c, acc } = await linked();
    acc.titles = [title(1, { earned: { platinum: 0, gold: 5, silver: 1, bronze: 2 }, lastUpdated: new Date().toISOString() })];
    await c.syncer.fullSync("4004", hb);
    assert.equal((await c.stats.activity("u2", "u1", 10)).items.length, 1);
    acc.trophiesPrivate = true;
    await c.syncer.fullSync("4004", hb);
    assert.equal((await c.stats.activity("u2", "u1", 10)).items.length, 0);
    await c.links.setVisibility("u1", "private");
    await assert.rejects(c.stats.activity("u2", "u1", 10));
  });

  test("unlink erases the activity history", async () => {
    const { c, acc, db } = await linked();
    acc.titles = [title(1, { earned: { platinum: 0, gold: 5, silver: 1, bronze: 2 }, lastUpdated: new Date().toISOString() })];
    await c.syncer.fullSync("4004", hb);
    await c.links.unlink("u1");
    assert.equal((await db.query("SELECT 1 FROM psn_activity")).rows.length, 0);
  });
});

describe("webhooks", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("events are delivered signed; receiver can verify; tampering is detected", async () => {
    const posts: { body: string; headers: Record<string, string> }[] = [];
    const { c, acc, db } = await linked(WEBHOOK, posts);
    acc.titles = [title(1, { earned: { platinum: 1, gold: 3, silver: 1, bronze: 2 }, lastUpdated: new Date().toISOString() })];
    await c.syncer.fullSync("4004", hb);
    assert.equal(await c.webhooks!.deliverOnce(), 2);
    assert.equal(posts.length, 2);
    const p = posts[0]!;
    const body = JSON.parse(p.body);
    assert.equal(body.userId, "u1");
    assert.match(body.type, /^psn\./);
    assert.ok(verifyWebhook(WEBHOOK.WEBHOOK_SECRET, p.body, p.headers["x-psn-link-signature"]!));
    assert.ok(!verifyWebhook(WEBHOOK.WEBHOOK_SECRET, p.body.replace("u1", "u2"), p.headers["x-psn-link-signature"]!));
    assert.ok(!verifyWebhook("wrong".repeat(10), p.body, p.headers["x-psn-link-signature"]!));
    const old = signWebhook(WEBHOOK.WEBHOOK_SECRET, p.body, Math.floor(Date.now() / 1000) - 3600);
    assert.ok(!verifyWebhook(WEBHOOK.WEBHOOK_SECRET, p.body, old), "replays outside tolerance rejected");
    const pending = await db.query("SELECT 1 FROM webhook_outbox WHERE delivered_at IS NULL");
    assert.equal(pending.rows.length, 0);
  });

  test("receiver down: retried later, not lost", async () => {
    const posts: { body: string; headers: Record<string, string> }[] = [];
    const { c, acc, db } = await linked(WEBHOOK, posts, 503);
    acc.titles = [title(1, { earned: { platinum: 0, gold: 3, silver: 1, bronze: 2 }, lastUpdated: new Date().toISOString() })];
    await c.syncer.fullSync("4004", hb);
    await c.webhooks!.deliverOnce();
    const r = await db.query<{ attempts: number; later: boolean; last_error: string }>(
      "SELECT attempts, next_try_at > now() AS later, last_error FROM webhook_outbox",
    );
    assert.equal(r.rows[0]!.attempts, 1);
    assert.equal(r.rows[0]!.later, true);
    assert.equal(r.rows[0]!.last_error, "HTTP 503");
    assert.equal(await c.webhooks!.deliverOnce(), 0, "not retried before backoff");
  });

  test("no webhooks configured: nothing queued", async () => {
    const { c, acc, db } = await linked();
    acc.titles = [title(1, { earned: { platinum: 1, gold: 3, silver: 1, bronze: 2 }, lastUpdated: new Date().toISOString() })];
    await c.syncer.fullSync("4004", hb);
    assert.equal(c.webhooks, null);
    assert.equal((await db.query("SELECT 1 FROM webhook_outbox")).rows.length, 0);
  });
});
