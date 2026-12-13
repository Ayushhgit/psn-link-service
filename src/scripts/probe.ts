import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import { buildContainer } from "../container.js";
import { createLogger } from "../log.js";
import { HttpPsnClient } from "../psn/client.js";
import { PsnError } from "../psn/errors.js";
import { secondsToHours } from "../psn/duration.js";

/**
 * Live probe against real PSN with the configured service account(s).
 *   npm run probe -- <onlineId>
 * Pulls profile, games + playtime, trophies, presence (single + batch) and records
 * the raw SHAPE (keys, headers) of responses we haven't verified yet. Writes a
 * report to data/probe-<onlineId>.json. Never prints tokens. Stop the dev server first (PGlite).
 */
const target = process.argv[2];
if (!target) {
  console.error("usage: npm run probe -- <onlineId>");
  process.exit(2);
}

const cfg = loadConfig();
const c = await buildContainer(cfg, createLogger("warn"));
const psn = c.psn as HttpPsnClient;
const report: Record<string, unknown> = { target, at: new Date().toISOString() };
const M = "https://m.np.playstation.com/api";

const shape = (v: unknown, depth = 2): unknown => {
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth - 1), `…${v.length} items`] : [];
  if (v && typeof v === "object")
    return depth <= 0 ? "{…}" : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth - 1)]));
  return typeof v;
};

async function step<T>(name: string, fn: () => Promise<T>, summarize: (v: T) => unknown = (v) => v): Promise<T | undefined> {
  const t = Date.now();
  try {
    const v = await fn();
    report[name] = { ok: true, ms: Date.now() - t, result: summarize(v) };
    console.log(`✔ ${name} (${Date.now() - t} ms)`);
    return v;
  } catch (e) {
    const err = e instanceof PsnError ? { kind: e.kind, message: e.message, ...e.details, cause: undefined } : { message: String(e) };
    report[name] = { ok: false, ms: Date.now() - t, error: err };
    console.log(`✖ ${name}: ${JSON.stringify(err)}`);
    return undefined;
  }
}

/** Raw call through the pool (rate limited) that keeps status + headers for inspection. */
const raw = (url: string) =>
  c.pool.call(async (token) => {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Accept-Language": "en-US" } });
    const headers = Object.fromEntries([...res.headers].filter(([k]) => /ratelimit|retry|x-psn|cache|content-type/i.test(k)));
    const text = await res.text();
    let body: unknown = text.slice(0, 200);
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, headers, body };
  });

try {
  const st = await c.pool.status();
  report.serviceAccounts = st.accounts.map((a) => ({ id: a.id, state: a.state }));
  if (!st.accounts.length) throw new Error("No service account. Run: npm run sa:add -- \"bot 1\"");

  const me = await step("serviceAccountIdentity", () => raw(`https://dms.api.playstation.com/api/v1/devices/accounts/me?includeFields=device,systemData&platform=PS5,PS4,PS3,PSVita`), (r) => ({ status: r.status, keys: shape(r.body, 1) }));
  void me;

  const id = await step("resolveOnlineId", () => psn.resolveOnlineId(target));
  if (!id) throw new Error("target not resolvable");
  const acc = id.accountId;

  await step("profile", () => psn.getProfile(acc), (p) => ({ onlineId: p.onlineId, aboutMeLength: p.aboutMe.length, hasAvatar: !!p.avatarUrl, isPlus: p.isPlus }));
  await step("trophySummary", () => psn.getTrophySummary(acc));
  await step("trophyTitles", () => psn.getTrophyTitles(acc, 0, 800), (p) => ({ returned: p.items.length, total: p.total, nextOffset: p.nextOffset, newest: p.items.slice(0, 3).map((t) => ({ name: t.name, platform: t.platform, progress: t.progress, earned: t.earned })) }));

  const games: { name: string; platform: string; playSeconds: number; lastPlayed: string | null }[] = [];
  await step("playedGames", async () => {
    let off: number | null = 0;
    let pages = 0;
    while (off !== null && pages < 25) {
      const p = await psn.getPlayedGames(acc, off, 200);
      games.push(...p.items);
      off = p.nextOffset;
      pages++;
    }
    return pages;
  }, (pages) => ({
    pages,
    games: games.length,
    totalHours: secondsToHours(games.reduce((s, g) => s + g.playSeconds, 0)),
    byPlatform: games.reduce<Record<string, number>>((m, g) => ((m[g.platform] = (m[g.platform] ?? 0) + 1), m), {}),
    mostPlayed: [...games].sort((a, b) => b.playSeconds - a.playSeconds).slice(0, 5).map((g) => ({ name: g.name, platform: g.platform, hours: secondsToHours(g.playSeconds) })),
    recent: games.slice(0, 3).map((g) => ({ name: g.name, lastPlayed: g.lastPlayed })),
  }));

  await step("presenceSingle", () => psn.getPresence(acc));

  // Unverified assumption #1/#3: batch presence reply shape, incl. for a non-friend account.
  const ids = [acc, "1802043923080044300"]; // second: PSNAWP's documented example accountId
  await step("presenceBatchRaw", () => raw(`${M}/userProfile/v2/internal/users/basicPresences?${new URLSearchParams({ type: "primary", accountIds: ids.join(","), platforms: "PS4,PS5,MOBILE_APP,PSPC", withOwnGameTitleInfo: "true" })}`), (r) => ({ status: r.status, headers: r.headers, shape: shape(r.body, 3) }));
  await step("presenceBatchParsed", () => psn.getPresences(ids), (m) => ({ returnedFor: [...m.keys()], requested: ids }));

  // Rate-limit headers on a normal call.
  await step("headersOnNormalCall", () => raw(`${M}/trophy/v1/users/${acc}/trophySummary`), (r) => ({ status: r.status, headers: r.headers }));

  // Not used in production, recorded for the docs: batch profiles (positional).
  await step("profilesBatchRaw", () => raw(`${M}/userProfile/v1/internal/users/profiles?accountIds=${ids.join(",")}`), (r) => ({ status: r.status, shape: shape(r.body, 3) }));
} catch (e) {
  report.fatal = (e as Error).message;
  console.error("FATAL:", (e as Error).message);
} finally {
  report.serviceAccountsAfter = (await c.pool.status()).accounts.map((a) => ({ id: a.id, state: a.state, requestsThisWindow: a.requests_this_window, lastError: a.last_error }));
  mkdirSync("data", { recursive: true });
  const out = `data/probe-${target.replace(/[^A-Za-z0-9_-]/g, "")}.json`;
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`report: ${out}`);
  await c.db.close();
}
