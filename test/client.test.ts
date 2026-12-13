import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { HttpPsnClient } from "../src/psn/client.js";
import { PsnError } from "../src/psn/errors.js";
import type { FetchLike } from "../src/psn/http.js";
import { FakeAuth, NPSSO_A, resetDb, sharedDb, testContainer } from "./helpers.js";

type Route = (url: URL, init: RequestInit) => Response | undefined;

function fakeFetch(routes: Route[], log: string[] = []): FetchLike {
  return async (u, init) => {
    const url = new URL(u);
    log.push(`${init.method ?? "GET"} ${url.pathname}${url.search}`);
    for (const r of routes) {
      const res = r(url, init);
      if (res) return res;
    }
    return new Response('{"error":{"message":"no route"}}', { status: 404 });
  };
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

async function client(routes: Route[], log: string[] = []) {
  const c = await testContainer({ PSN_MIN_INTERVAL_MS: "250" }, { auth: new FakeAuth(), sleep: async () => undefined });
  await c.pool.addAccount("a", NPSSO_A);
  return new HttpPsnClient(c.pool, 2000, fakeFetch(routes, log));
}

describe("HttpPsnClient", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("resolveOnlineId: exact lookup via profile2", async () => {
    const c = await client([
      (u) => (u.pathname.toLowerCase().endsWith("/hakoom/profile2") ? json({ profile: { accountId: "962157895908076652", onlineId: "Hakoom" } }) : undefined),
    ]);
    assert.deepEqual(await c.resolveOnlineId("hakoom"), { accountId: "962157895908076652", onlineId: "Hakoom" });
  });

  test("resolveOnlineId: falls back to universal search, exact match only", async () => {
    const log: string[] = [];
    const c = await client(
      [
        (u) => (u.pathname.includes("profile2") ? json({ error: { code: 2105356, message: "User not found" } }, 404) : undefined),
        (u, init) =>
          u.pathname.endsWith("/universalSearch") && init.method === "POST"
            ? json({
                domainResponses: [
                  { results: [{ socialMetadata: { accountId: "1", onlineId: "Hakoom_fan" } }, { socialMetadata: { accountId: "2", onlineId: "HAKOOM" } }] },
                ],
              })
            : undefined,
      ],
      log,
    );
    assert.deepEqual(await c.resolveOnlineId("Hakoom"), { accountId: "2", onlineId: "HAKOOM" });
    assert.equal(log.length, 2);
  });

  test("resolveOnlineId: near-miss search results are NOT accepted", async () => {
    const c = await client([
      (u) => (u.pathname.includes("profile2") ? json({}, 404) : undefined),
      (u) => (u.pathname.endsWith("/universalSearch") ? json({ domainResponses: [{ results: [{ socialMetadata: { accountId: "1", onlineId: "Hakoom1" } }] }] }) : undefined),
    ]);
    await assert.rejects(c.resolveOnlineId("Hakoom"), (e: PsnError) => e.kind === "not_found");
  });

  test("invalid input never reaches PSN", async () => {
    const log: string[] = [];
    const c = await client([], log);
    await assert.rejects(c.resolveOnlineId("../../etc"), (e: PsnError) => e.kind === "bad_request");
    await assert.rejects(c.getProfile("1/../../x"), (e: PsnError) => e.kind === "bad_request");
    assert.equal(log.length, 0);
  });

  test("played games: parses playDuration, platform, pagination", async () => {
    const c = await client([
      (u) =>
        u.pathname.endsWith("/titles")
          ? json({
              titles: [
                { titleId: "PPSA1_00", name: "Astro", category: "ps5_native_game", playCount: 3, playDuration: "PT228H56M33S", firstPlayedDateTime: "2024-01-01T00:00:00Z", lastPlayedDateTime: "2024-02-01T00:00:00Z", imageUrl: "x" },
                { titleId: "CUSA1_00", name: "Old", category: "ps4_game", playCount: 1, playDuration: "PT45M", firstPlayedDateTime: null, lastPlayedDateTime: null },
              ],
              totalItemCount: 5,
              nextOffset: 2,
            })
          : undefined,
    ]);
    const p = await c.getPlayedGames("123", 0, 2);
    assert.equal(p.items[0]!.playSeconds, 228 * 3600 + 56 * 60 + 33);
    assert.equal(p.items[0]!.platform, "PS5");
    assert.equal(p.items[1]!.platform, "PS4");
    assert.equal(p.items[1]!.playSeconds, 2700);
    assert.equal(p.nextOffset, 2);
  });

  test("Sony changing a response shape is detected as 'schema', not silently stored", async () => {
    const c = await client([(u) => (u.pathname.endsWith("/trophySummary") ? json({ somethingNew: true }) : undefined)]);
    await assert.rejects(c.getTrophySummary("123"), (e: PsnError) => e.kind === "schema");
  });

  test("trophy summary returned as {error} (psn-api would return it as data) -> private", async () => {
    const c = await client([
      (u) => (u.pathname.endsWith("/trophySummary") ? json({ error: { code: 2240526, message: "Not permitted by access control" } }, 403) : undefined),
    ]);
    await assert.rejects(c.getTrophySummary("123"), (e: PsnError) => e.kind === "private");
  });

  test("presence normalisation", async () => {
    const c = await client([
      (u) =>
        u.pathname.endsWith("/basicPresences")
          ? json({
              basicPresence: {
                availability: "availableToPlay",
                primaryPlatformInfo: { onlineStatus: "online", platform: "PS5", lastOnlineDate: "2024-01-01T00:00:00Z" },
                gameTitleInfoList: [{ npTitleId: "PPSA1", titleName: "Astro Bot", launchPlatform: "PS5", conceptIconUrl: "i" }],
              },
            })
          : undefined,
    ]);
    const p = await c.getPresence("123");
    assert.equal(p.online, true);
    assert.equal(p.nowPlaying[0]!.name, "Astro Bot");
  });
});
