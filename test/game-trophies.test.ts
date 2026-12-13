import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { buildGameTrophies, userListFresh } from "../edge/src/trophies.ts";
import type { TrophyListView } from "../edge/src/views.ts";
import { HttpPsnClient, trophyServiceOf, type TrophyListDefs, type UserTrophyList } from "../src/psn/client.js";
import { errorFromResponse, PsnError } from "../src/psn/errors.js";
import type { FetchLike } from "../src/psn/http.js";
import { FakeAuth, NPSSO_A, resetDb, sharedDb, testContainer } from "./helpers.js";

// Shapes recorded live on 13 Dec 2026 (npm run probe:trophies), trimmed.
const USER_REPLY = {
  trophySetVersion: "01.00",
  hasTrophyGroups: false,
  lastUpdatedDateTime: "2026-11-25T23:00:03Z",
  trophies: [
    { trophyId: 0, trophyHidden: false, earned: false, trophyType: "platinum", trophyRare: 0, trophyEarnedRate: "0.1" },
    { trophyId: 1, trophyHidden: true, earned: true, earnedDateTime: "2026-11-20T02:21:44Z", trophyType: "bronze", trophyRare: 3, trophyEarnedRate: "96.3" },
    { trophyId: 2, trophyHidden: true, earned: false, trophyType: "gold", trophyRare: 1, trophyEarnedRate: "8.0" },
    { trophyId: 3, trophyHidden: false, earned: false, trophyType: "silver", trophyRare: 2, trophyEarnedRate: "20.5", progress: "3", progressRate: 30, progressedDateTime: "2026-11-21T10:00:00Z" },
  ],
  rarestTrophies: [],
  totalItemCount: 4,
};
const DEFS_REPLY = {
  trophySetVersion: "01.00",
  hasTrophyGroups: false,
  trophies: [
    { trophyId: 0, trophyHidden: false, trophyType: "platinum", trophyName: "Vice Got a Price!", trophyDetail: "Congratulations!", trophyIconUrl: "https://i/0.png", trophyGroupId: "default" },
    { trophyId: 1, trophyHidden: true, trophyType: "bronze", trophyName: "Just Like Paradise", trophyDetail: "Complete Gone Fishing.", trophyIconUrl: "https://i/1.png", trophyGroupId: "default" },
    { trophyId: 2, trophyHidden: true, trophyType: "gold", trophyName: "Spoiler Boss", trophyDetail: "Beat the secret boss.", trophyIconUrl: "https://i/2.png", trophyGroupId: "001" },
    { trophyId: 3, trophyHidden: false, trophyType: "silver", trophyName: "Ten Fish", trophyDetail: "Catch 10 fish.", trophyIconUrl: "https://i/3.png", trophyGroupId: "default", trophyProgressTargetValue: "10" },
  ],
  totalItemCount: 4,
};
const GROUPS_REPLY = {
  npServiceName: "trophy2",
  npCommunicationId: "NPWR21085_00",
  trophySetVersion: "01.00",
  trophyTitleName: "Grand Theft Auto VI",
  trophyTitleIconUrl: "https://i/title.png",
  trophyTitlePlatform: "PS5",
  definedTrophies: { bronze: 1, silver: 1, gold: 1, platinum: 1 },
  trophyGroups: [
    { trophyGroupId: "default", trophyGroupName: "Grand Theft Auto VI", trophyGroupIconUrl: "https://i/g0.png", definedTrophies: { bronze: 1, silver: 1, gold: 0, platinum: 1 } },
    { trophyGroupId: "001", trophyGroupName: "Expansion", trophyGroupIconUrl: "https://i/g1.png", definedTrophies: { bronze: 0, silver: 0, gold: 1, platinum: 0 } },
  ],
};

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

async function client(handler: (u: URL) => Response | undefined, log: string[] = []) {
  const c = await testContainer({ PSN_MIN_INTERVAL_MS: "250" }, { auth: new FakeAuth(), sleep: async () => undefined });
  await c.pool.addAccount("a", NPSSO_A);
  const f: FetchLike = async (raw) => {
    const u = new URL(raw);
    log.push(`${u.pathname}${u.search}`);
    return handler(u) ?? json({ error: { code: 2240525, message: "Resource not found" } }, 404);
  };
  return new HttpPsnClient(c.pool, 2000, f);
}

describe("PSN per-game trophies: client", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("getUserTrophies parses the live shape (string rates, earnedDateTime only when earned)", async () => {
    const log: string[] = [];
    const c = await client((u) => (u.pathname.endsWith("/users/123/npCommunicationIds/NPWR21085_00/trophyGroups/all/trophies") ? json(USER_REPLY) : undefined), log);
    const r = await c.getUserTrophies("123", "NPWR21085_00", "trophy2");
    assert.equal(log[0], "/api/trophy/v1/users/123/npCommunicationIds/NPWR21085_00/trophyGroups/all/trophies?npServiceName=trophy2");
    assert.equal(r.trophySetVersion, "01.00");
    assert.equal(r.lastUpdated, "2026-11-25T23:00:03Z");
    assert.deepEqual(r.trophies[1], { trophyId: 1, earned: true, earnedAt: "2026-11-20T02:21:44Z", earnedRate: 96.3, rare: 3, progress: null, progressRate: null, progressedAt: null });
    assert.equal(r.trophies[0]!.earnedAt, null);
    assert.equal(r.trophies[3]!.progress, 3);
  });

  test("getTrophyListDefs joins trophies and groups in one round trip", async () => {
    const c = await client((u) =>
      u.pathname.endsWith("/trophyGroups/all/trophies") ? json(DEFS_REPLY) : u.pathname.endsWith("/NPWR21085_00/trophyGroups") ? json(GROUPS_REPLY) : undefined,
    );
    const d = await c.getTrophyListDefs("NPWR21085_00", "trophy2");
    assert.equal(d.name, "Grand Theft Auto VI");
    assert.equal(d.trophies.length, 4);
    assert.deepEqual(d.trophies[3], { trophyId: 3, groupId: "default", type: "silver", hidden: false, name: "Ten Fish", detail: "Catch 10 fish.", iconUrl: "https://i/3.png", progressTarget: 10 });
    assert.deepEqual(d.groups.map((g) => g.groupId), ["default", "001"]);
  });

  test("pages if Sony ever returns less than totalItemCount", async () => {
    const log: string[] = [];
    const c = await client((u) => {
      if (!u.pathname.includes("/users/")) return undefined;
      return u.searchParams.get("offset") === "2"
        ? json({ ...USER_REPLY, trophies: USER_REPLY.trophies.slice(2) })
        : json({ ...USER_REPLY, trophies: USER_REPLY.trophies.slice(0, 2) });
    }, log);
    const r = await c.getUserTrophies("123", "NPWR21085_00", "trophy2");
    assert.equal(r.trophies.length, 4);
    assert.equal(log.length, 2);
  });

  test("rejects bad IDs before calling Sony", async () => {
    const log: string[] = [];
    const c = await client(() => json(USER_REPLY), log);
    await assert.rejects(c.getUserTrophies("123", "CUSA02557_00", "trophy"), (e) => e instanceof PsnError && e.kind === "bad_request");
    await assert.rejects(c.getUserTrophies("123", "NPWR21085_00/../x", "trophy"), (e) => e instanceof PsnError && e.kind === "bad_request");
    await assert.rejects(c.getUserTrophies("123", "NPWR21085_00", "trophy3"), (e) => e instanceof PsnError && e.kind === "bad_request");
    await assert.rejects(c.getTrophyListDefs("NPWR2108_00", "trophy2"), (e) => e instanceof PsnError && e.kind === "bad_request");
    assert.equal(log.length, 0);
  });

  test("2240525 is 'not found', not 'private' (verified live)", () => {
    assert.equal(errorFromResponse(404, { error: { code: 2240525, message: "Resource not found" } }).kind, "not_found");
    assert.equal(errorFromResponse(403, { error: { code: 2240526, message: "Not permitted" } }).kind, "private");
  });

  test("trophyServiceOf: Sony's value first, platform fallback", () => {
    assert.equal(trophyServiceOf({ npServiceName: "trophy", platform: "PS5" }), "trophy");
    assert.equal(trophyServiceOf({ platform: "PS5" }), "trophy2");
    assert.equal(trophyServiceOf({ platform: "PS4,PSVITA" }), "trophy");
    assert.equal(trophyServiceOf({ npServiceName: "evil", platform: null }), "trophy");
  });
});

// ------------------------------------------------------------------ edge shaping

const LIST: TrophyListView = {
  npCommunicationId: "NPWR21085_00",
  npServiceName: "trophy2",
  name: "Grand Theft Auto VI",
  iconUrl: "https://i/title.png",
  platform: "PS5",
  progress: 1,
  earned: { platinum: 0, gold: 0, silver: 0, bronze: 1 },
  defined: { platinum: 1, gold: 1, silver: 1, bronze: 1 },
  lastUpdated: "2026-11-25T23:00:03Z",
  gameId: "c10000730",
};
const DEFS: TrophyListDefs = {
  npCommunicationId: "NPWR21085_00",
  npServiceName: "trophy2",
  trophySetVersion: "01.00",
  name: "Grand Theft Auto VI",
  iconUrl: null,
  platform: "PS5",
  groups: [
    { groupId: "default", name: "Grand Theft Auto VI", iconUrl: null, defined: { platinum: 1, gold: 0, silver: 1, bronze: 1 } },
    { groupId: "001", name: "Expansion", iconUrl: null, defined: { platinum: 0, gold: 1, silver: 0, bronze: 0 } },
  ],
  trophies: [
    { trophyId: 0, groupId: "default", type: "platinum", hidden: false, name: "Vice Got a Price!", detail: "Congratulations!", iconUrl: "https://i/0.png", progressTarget: null },
    { trophyId: 1, groupId: "default", type: "bronze", hidden: true, name: "Just Like Paradise", detail: "Complete Gone Fishing.", iconUrl: "https://i/1.png", progressTarget: null },
    { trophyId: 2, groupId: "001", type: "gold", hidden: true, name: "Spoiler Boss", detail: "Beat the secret boss.", iconUrl: "https://i/2.png", progressTarget: null },
    { trophyId: 3, groupId: "default", type: "silver", hidden: false, name: "Ten Fish", detail: "Catch 10 fish.", iconUrl: "https://i/3.png", progressTarget: 10 },
  ],
};
const USER: UserTrophyList = {
  npCommunicationId: "NPWR21085_00",
  npServiceName: "trophy2",
  trophySetVersion: "01.00",
  lastUpdated: "2026-11-25T23:00:03Z",
  trophies: [
    { trophyId: 3, earned: false, earnedAt: null, earnedRate: 20.5, rare: 2, progress: 3, progressRate: 30, progressedAt: "2026-11-21T10:00:00Z" },
    { trophyId: 0, earned: false, earnedAt: null, earnedRate: 0.1, rare: 0, progress: null, progressRate: null, progressedAt: null },
    { trophyId: 1, earned: true, earnedAt: "2026-11-20T02:21:44Z", earnedRate: 96.3, rare: 3, progress: null, progressRate: null, progressedAt: null },
    { trophyId: 2, earned: false, earnedAt: null, earnedRate: 8, rare: 1, progress: null, progressRate: null, progressedAt: null },
  ],
};

describe("PSN per-game trophies: shaping", () => {
  test("hidden + unearned trophies are masked like the PS App; earned hidden ones are revealed", () => {
    const out = buildGameTrophies(LIST, DEFS, USER, { spoilers: false });
    const t = new Map(out.trophies.map((x) => [x.trophyId, x]));
    assert.deepEqual([t.get(2)!.name, t.get(2)!.detail, t.get(2)!.iconUrl, t.get(2)!.hidden], [null, null, null, true]);
    assert.equal(t.get(2)!.type, "gold", "type and rarity stay visible, as in the app");
    assert.equal(t.get(1)!.name, "Just Like Paradise");
    assert.equal(t.get(0)!.name, "Vice Got a Price!");
    assert.equal(buildGameTrophies(LIST, DEFS, USER, { spoilers: true }).trophies[2]!.name, "Spoiler Boss");
  });

  test("sorted by trophyId, counts per type and per group, rarity grades, progress", () => {
    const out = buildGameTrophies(LIST, DEFS, USER, { spoilers: false });
    assert.deepEqual(out.trophies.map((x) => x.trophyId), [0, 1, 2, 3]);
    assert.deepEqual(out.earned, { platinum: 0, gold: 0, silver: 0, bronze: 1 });
    assert.deepEqual(out.defined, { platinum: 1, gold: 1, silver: 1, bronze: 1 });
    assert.deepEqual(out.groups.map((g) => [g.groupId, g.earned.bronze, g.earned.gold]), [["default", 1, 0], ["001", 0, 0]]);
    assert.deepEqual(out.trophies[0]!.rarity, { earnedRate: 0.1, grade: "ultra_rare" });
    assert.deepEqual(out.trophies[1]!.rarity, { earnedRate: 96.3, grade: "common" });
    assert.deepEqual(out.trophies[3]!.progress, { current: 3, target: 10, rate: 30, updatedAt: "2026-11-21T10:00:00Z" });
    assert.equal(out.trophies[0]!.progress, null);
    assert.equal(out.trophies[1]!.earnedAt, "2026-11-20T02:21:44Z");
  });

  test("trophies missing from the definitions (new DLC) still show up, unnamed", () => {
    const out = buildGameTrophies(LIST, DEFS, { ...USER, trophies: [...USER.trophies, { ...USER.trophies[0]!, trophyId: 9 }] }, { spoilers: false });
    const t9 = out.trophies.find((x) => x.trophyId === 9)!;
    assert.equal(t9.name, null);
    assert.equal(t9.type, null);
  });

  test("cache: reused until the list changes or a day passes", () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    const cached = { value: USER, fetchedAt: now - 3600_000 };
    assert.equal(userListFresh(cached, LIST, now, 86400_000), true);
    assert.equal(userListFresh(cached, { lastUpdated: "2026-12-01T00:00:00Z" }, now, 86400_000), false, "new trophy earned since");
    assert.equal(userListFresh({ ...cached, fetchedAt: now - 2 * 86400_000 }, LIST, now, 86400_000), false, "rarity refresh");
    assert.equal(userListFresh(null, LIST, now, 86400_000), false);
  });
});
