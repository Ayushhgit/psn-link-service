import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { loadConfig } from "../src/config.js";
import { PsnError } from "../src/psn/errors.js";
import { FakeAuth, FakePsn, game, NPSSO_A, resetDb, SECRETS, sharedDb, testContainer, title, userToken } from "./helpers.js";

async function setup(over: Record<string, string> = {}) {
  const psn = new FakePsn();
  const c = await testContainer(over, { psn, auth: new FakeAuth() });
  const acc = psn.add({ accountId: "3003", onlineId: "Ellie_TLOU", games: [game(1), game(2), game(3)], titles: [title(1)] });
  const req = async (method: string, path: string, opts: { user?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json", ...opts.headers };
    const tok = opts.token ?? (opts.user ? await userToken(opts.user) : undefined);
    if (tok) headers.authorization = `Bearer ${tok}`;
    const res = await c.app.request(path, { method, headers, body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any, headers: res.headers };
  };
  return { c, psn, acc, req };
}

describe("API auth", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("rejects missing, forged, expired, wrong-audience and over-long tokens", async () => {
    const { req } = await setup();
    const cases = [
      undefined,
      await userToken("u1", { secret: "y".repeat(40) }),
      await userToken("u1", { ttlSec: -10 }),
      await userToken("u1", { aud: "other-service" }),
      await userToken("u1", { iss: "evil" }),
      await userToken("u1", { ttlSec: 7 * 86400 }),
      "not.a.jwt",
    ];
    for (const token of cases) assert.equal((await req("GET", "/v1/me/psn", { token })).status, 401, `token ${token}`);
    assert.equal((await req("GET", "/v1/me/psn", { user: "u1" })).status, 200);
  });

  test("dev header is ignored unless explicitly enabled", async () => {
    const { req } = await setup();
    assert.equal((await req("GET", "/v1/me/psn", { headers: { "x-dev-user-id": "u1" } })).status, 401);
    const dev = await setup({ AUTH_DEV_HEADER: "1" });
    assert.equal((await dev.req("GET", "/v1/me/psn", { headers: { "x-dev-user-id": "u1" } })).status, 200);
  });

  test("config refuses unsafe production setups", () => {
    const base = { ...SECRETS, NODE_ENV: "production", DATABASE_URL: "postgres://x" };
    assert.throws(() => loadConfig({ ...base, AUTH_DEV_HEADER: "1" }), /AUTH_DEV_HEADER/);
    assert.throws(() => loadConfig({ ...base, DATABASE_URL: "pglite://memory" }), /Postgres/);
    assert.throws(() => loadConfig({ ...base, JWT_SECRET: "short" }), /JWT_SECRET/);
    assert.throws(() => loadConfig({ ...base, TOKEN_ENC_KEY: "abc" }), /TOKEN_ENC_KEY/);
    assert.ok(loadConfig(base));
  });
});

describe("API end to end", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("link via About Me, sync, view stats as another user", async () => {
    const { c, acc, req } = await setup();
    const start = await req("POST", "/v1/me/psn/link/start", { user: "steam_1", body: { onlineId: "Ellie_TLOU" } });
    assert.equal(start.status, 200);
    assert.match(start.body.code, /^GG-/);

    const early = await req("POST", "/v1/me/psn/link/verify", { user: "steam_1" });
    assert.equal(early.status, 400);
    assert.equal(early.body.error, "CODE_NOT_FOUND");

    acc.aboutMe = start.body.code;
    const ok = await req("POST", "/v1/me/psn/link/verify", { user: "steam_1" });
    assert.equal(ok.status, 200);

    // before the worker runs: served from DB, flagged pending, never an error
    const pending = await req("GET", "/v1/users/steam_1/psn", { user: "steam_2" });
    assert.equal(pending.status, 200);
    assert.equal(pending.body.sync.pending, true);

    while (await c.worker.runOnce());
    const prof = await req("GET", "/v1/users/steam_1/psn", { user: "steam_2" });
    assert.equal(prof.body.onlineId, "Ellie_TLOU");
    assert.equal(prof.body.games.total, 3);
    assert.equal(prof.body.games.totalHours, 6);
    assert.equal(prof.body.games.mostPlayed[0].name, "Game 3");
    assert.equal(prof.body.presence.online, true);

    const games = await req("GET", "/v1/users/steam_1/psn/games?sort=recent&limit=2", { user: "steam_2" });
    assert.equal(games.body.items.length, 2);
    assert.equal(games.body.total, 3);

    const me = await req("GET", "/v1/me/psn", { user: "steam_1" });
    assert.equal(me.body.state, "linked");
  });

  test("private visibility hides stats from others (indistinguishable from not linked)", async () => {
    const { c, acc, req } = await setup();
    acc.aboutMe = (await c.links.start("steam_1", "Ellie_TLOU")).code;
    await c.links.verify("steam_1");
    assert.equal((await req("PATCH", "/v1/me/psn/settings", { user: "steam_1", body: { visibility: "private" } })).status, 200);
    const other = await req("GET", "/v1/users/steam_1/psn", { user: "steam_2" });
    const nobody = await req("GET", "/v1/users/nobody/psn", { user: "steam_2" });
    assert.equal(other.status, 404);
    assert.deepEqual(other.body, nobody.body);
    assert.equal((await req("GET", "/v1/users/me/psn", { user: "steam_1" })).status, 200);
  });

  test("PSN busy maps to 429 + Retry-After; internals never leak", async () => {
    const { psn, req } = await setup();
    psn.failNext.push(new PsnError("busy", "internal detail sa_123", { retryAfterMs: 30_000 }));
    const r = await req("POST", "/v1/me/psn/link/start", { user: "u1", body: { onlineId: "Ellie_TLOU" } });
    assert.equal(r.status, 429);
    assert.equal(r.headers.get("retry-after"), "30");
    assert.ok(!JSON.stringify(r.body).includes("sa_123"));
  });

  test("input hardening: bad JSON, oversized body, bad params", async () => {
    const { req } = await setup();
    assert.equal((await req("POST", "/v1/me/psn/link/start", { user: "u1", body: "{nope" })).status, 400);
    assert.equal((await req("POST", "/v1/me/psn/link/start", { user: "u1", body: { onlineId: "x".repeat(20_000) } })).status, 413);
    assert.equal((await req("GET", "/v1/users/u1/psn/games?limit=100000", { user: "u1" })).status, 400);
    assert.equal((await req("GET", "/v1/users/bad%20id%3B/psn", { user: "u1" })).status, 400);
  });

  test("security headers present", async () => {
    const { req } = await setup();
    const r = await req("GET", "/healthz");
    assert.ok(r.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  });
});

describe("admin API", () => {
  beforeEach(async () => resetDb(await sharedDb()));

  test("requires the admin token", async () => {
    const { req } = await setup();
    assert.equal((await req("GET", "/admin/status")).status, 403);
    assert.equal((await req("GET", "/admin/status", { token: "a".repeat(39) })).status, 403);
    assert.equal((await req("GET", "/admin/status", { user: "u1" })).status, 403, "user JWTs are not admin");
    assert.equal((await req("GET", "/admin/status", { token: SECRETS.ADMIN_TOKEN })).status, 200);
  });

  test("add service account, status never exposes secrets, kill switch", async () => {
    const { req } = await setup();
    const add = await req("POST", "/admin/service-accounts", { token: SECRETS.ADMIN_TOKEN, body: { label: "bot1", npsso: NPSSO_A } });
    assert.equal(add.status, 201);
    const st = await req("GET", "/admin/status", { token: SECRETS.ADMIN_TOKEN });
    assert.equal(st.body.psn.accounts.length, 1);
    const dump = JSON.stringify(st.body);
    assert.ok(!dump.includes(NPSSO_A) && !dump.includes("_enc"));
    const ks = await req("POST", "/admin/kill-switch", { token: SECRETS.ADMIN_TOKEN, body: { disabled: true } });
    assert.equal(ks.body.disabled, true);
  });
});
