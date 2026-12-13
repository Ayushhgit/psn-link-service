import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import { buildContainer } from "../container.js";
import { createLogger } from "../log.js";
import { HttpPsnClient, trophyServiceOf } from "../psn/client.js";
import { PsnError } from "../psn/errors.js";

/**
 * Live probe for per-game trophies (the PS App's trophy screen).
 *   npm run probe:trophies -- <onlineId> [NPWRxxxxx_00]
 * Without a list ID it uses the player's most recently updated PS5 list and PS4 list.
 * Records raw response SHAPES (keys + one sample trophy) to data/probe-trophies-<onlineId>.json.
 * About 8 PSN requests. Never prints tokens. Stop the dev server first (PGlite).
 */
const [target, listArg] = process.argv.slice(2);
if (!target) {
  console.error("usage: npm run probe:trophies -- <onlineId> [NPWRxxxxx_00]");
  process.exit(2);
}

const cfg = loadConfig();
const c = await buildContainer(cfg, createLogger("warn"));
const psn = c.psn as HttpPsnClient;
const M = "https://m.np.playstation.com/api";
const report: Record<string, unknown> = { target, at: new Date().toISOString() };

const shape = (v: unknown, depth = 3): unknown => {
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth - 1), `…${v.length} items`] : [];
  if (v && typeof v === "object") return depth <= 0 ? "{…}" : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth - 1)]));
  return typeof v;
};

const raw = (url: string) =>
  c.pool.call(async (token) => {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Accept-Language": "en-US" } });
    const text = await res.text();
    let body: unknown = text.slice(0, 300);
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body };
  });

async function step<T>(name: string, fn: () => Promise<T>, summarize: (v: T) => unknown = (v) => v): Promise<T | undefined> {
  const t = Date.now();
  try {
    const v = await fn();
    report[name] = { ok: true, ms: Date.now() - t, result: summarize(v) };
    console.log(`✔ ${name} (${Date.now() - t} ms)`);
    return v;
  } catch (e) {
    const err = e instanceof PsnError ? { kind: e.kind, message: e.message, status: e.details.status, psnCode: e.details.psnCode } : { message: String(e) };
    report[name] = { ok: false, ms: Date.now() - t, error: err };
    console.log(`✖ ${name}: ${JSON.stringify(err)}`);
    return undefined;
  }
}

try {
  const id = await step("resolveOnlineId", () => psn.resolveOnlineId(target));
  if (!id) throw new Error("target not resolvable");
  const acc = id.accountId;

  const titles = await step("trophyTitles", () => psn.getTrophyTitles(acc, 0, 50), (p) => ({
    returned: p.items.length,
    npServiceNames: [...new Set(p.items.map((t) => `${t.platform}=${t.npServiceName}`))],
  }));

  const lists = listArg
    ? [titles?.items.find((t) => t.npCommunicationId === listArg) ?? { npCommunicationId: listArg, platform: null, npServiceName: null, name: listArg }]
    : [titles?.items.find((t) => /PS5/.test(t.platform ?? "")), titles?.items.find((t) => !/PS5/.test(t.platform ?? ""))].filter((t) => !!t);

  for (const l of lists) {
    const np = l!.npCommunicationId;
    const svc = trophyServiceOf(l!);
    const tag = `${np}(${svc})`;
    report[`list ${tag}`] = { name: l!.name, platform: l!.platform };

    const rawUser = await step(`raw user trophies ${tag}`, () => raw(`${M}/trophy/v1/users/${acc}/npCommunicationIds/${np}/trophyGroups/all/trophies?npServiceName=${svc}`), (r) => ({
      status: r.status,
      shape: shape(r.body),
      sampleEarned: (r.body as { trophies?: { earned?: boolean }[] })?.trophies?.find((t) => t.earned),
      sampleUnearned: (r.body as { trophies?: { earned?: boolean }[] })?.trophies?.find((t) => !t.earned),
    }));
    void rawUser;
    await step(`raw defs ${tag}`, () => raw(`${M}/trophy/v1/npCommunicationIds/${np}/trophyGroups/all/trophies?npServiceName=${svc}`), (r) => ({
      status: r.status,
      shape: shape(r.body),
      sampleHidden: (r.body as { trophies?: { trophyHidden?: boolean }[] })?.trophies?.find((t) => t.trophyHidden) ?? null,
    }));
    await step(`raw groups ${tag}`, () => raw(`${M}/trophy/v1/npCommunicationIds/${np}/trophyGroups?npServiceName=${svc}`), (r) => ({ status: r.status, shape: shape(r.body) }));
    // without npServiceName: is it required?
    await step(`raw user trophies NO service ${tag}`, () => raw(`${M}/trophy/v1/users/${acc}/npCommunicationIds/${np}/trophyGroups/all/trophies`), (r) => ({
      status: r.status,
      error: (r.body as { error?: unknown })?.error ?? null,
    }));

    await step(`parsed getUserTrophies ${tag}`, () => psn.getUserTrophies(acc, np, svc), (u) => ({
      trophies: u.trophies.length,
      earned: u.trophies.filter((t) => t.earned).length,
      trophySetVersion: u.trophySetVersion,
      lastUpdated: u.lastUpdated,
      listLastUpdated: (l as { lastUpdated?: string | null }).lastUpdated ?? null,
      first: u.trophies[0],
    }));
    await step(`parsed getTrophyListDefs ${tag}`, () => psn.getTrophyListDefs(np, svc), (d) => ({
      trophies: d.trophies.length,
      groups: d.groups.map((g) => `${g.groupId}:${g.name}`),
      trophySetVersion: d.trophySetVersion,
      hiddenCount: d.trophies.filter((t) => t.hidden).length,
      hiddenHaveNames: d.trophies.filter((t) => t.hidden).every((t) => t.name.length > 0),
      first: d.trophies[0],
    }));
  }

  // Not-played list: what does Sony answer? (decides our 404 vs private mapping)
  const other = "NPWR20188_00";
  if (!titles?.items.some((t) => t.npCommunicationId === other))
    await step("raw user trophies for a list the player doesn't have", () => raw(`${M}/trophy/v1/users/${acc}/npCommunicationIds/${other}/trophyGroups/all/trophies?npServiceName=trophy2`), (r) => ({
      status: r.status,
      body: r.body,
    }));
} finally {
  mkdirSync("data", { recursive: true });
  const file = `data/probe-trophies-${target.replace(/[^A-Za-z0-9_-]/g, "")}.json`;
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`report: ${file}`);
  await c.db.close();
}
