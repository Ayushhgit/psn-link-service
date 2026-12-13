#!/usr/bin/env node
/**
 * Contract smoke test for a running psn-stats deploy (real Sony data).
 *
 *   PSN_STATS_API_KEY=... node scripts/smoke.mjs [baseUrl]
 *   baseUrl default: https://psn-stats.psnlink.workers.dev
 *   SMOKE_PLAYER (default jeranther): a public player with at least one trophy list
 *
 * Costs about 3 Sony calls on a cold cache, 0 when warm. Exit code 1 on any failure.
 */
const base = (process.argv[2] ?? "https://psn-stats.psnlink.workers.dev").replace(/\/$/, "");
const key = process.env.PSN_STATS_API_KEY;
const player = process.env.SMOKE_PLAYER ?? "jeranther";
if (!key) {
	console.error("set PSN_STATS_API_KEY");
	process.exit(2);
}

let failed = 0;
const check = (name, ok, detail = "") => {
	console.log(`${ok ? "✔" : "✖"} ${name}${ok || !detail ? "" : `  -> ${detail}`}`);
	if (!ok) failed++;
};
async function get(path, auth = true) {
	const t = Date.now();
	const res = await fetch(base + path, { headers: auth ? { Authorization: `Bearer ${key}` } : {} });
	let body = null;
	try {
		body = await res.json();
	} catch {}
	return { status: res.status, body, ms: Date.now() - t };
}
const TYPES = ["platinum", "gold", "silver", "bronze"];

const health = await get("/v1/health", false);
check("health ok", health.status === 200 && health.body?.ok, JSON.stringify(health.body));
console.log(`  version ${health.body?.version}`);

const noKey = await get(`/v1/psn/users/${player}/games/c1/trophies`, false);
check("401 without API key", noKey.status === 401, `${noKey.status}`);

for (const bad of ["%25", "abc!", "c" + "1".repeat(20)]) {
	const r = await get(`/v1/psn/users/${player}/games/${bad}/trophies`);
	check(`400 INVALID_GAME for ${JSON.stringify(bad)}`, r.status === 400 && r.body?.error === "INVALID_GAME", `${r.status} ${JSON.stringify(r.body)}`);
}
const badUser = await get(`/v1/psn/users/%25/games/c1/trophies`);
check("400 for malformed player ID (no 500)", badUser.status === 400, `${badUser.status} ${JSON.stringify(badUser.body)}`);

const notFound = await get(`/v1/psn/users/zz_nosuch_q9x/games/c1/trophies`);
check("404 PSN_NOT_FOUND for unknown player", notFound.status === 404 && notFound.body?.error === "PSN_NOT_FOUND", `${notFound.status} ${JSON.stringify(notFound.body)}`);

const noList = await get(`/v1/psn/users/${player}/games/NPWR99999_00/trophies`);
check("404 NO_TROPHY_LIST for a list the player doesn't have", noList.status === 404 && noList.body?.error === "NO_TROPHY_LIST", `${noList.status} ${JSON.stringify(noList.body)}`);

// pick the player's most recently updated trophy list that is linked to a game
const lists = await get(`/v1/psn/users/${player}/trophies?limit=20`);
check("player trophy lists readable", lists.status === 200 && Array.isArray(lists.body?.items), `${lists.status}`);
const target = lists.body?.items?.find((t) => t.gameId) ?? lists.body?.items?.[0];
if (!target) {
	console.error("player has no trophy lists; pick another SMOKE_PLAYER");
	process.exit(1);
}
const game = target.gameId ?? target.npCommunicationId;
console.log(`  using ${game} (${target.name})`);

const first = await get(`/v1/psn/users/${player}/games/${game}/trophies`);
check("200 per-game trophies", first.status === 200, `${first.status} ${JSON.stringify(first.body)}`);
const body = first.body ?? {};
const list = body.lists?.find((l) => l.npCommunicationId === target.npCommunicationId) ?? body.lists?.[0];
check("shape: accountId, lists[], meta", typeof body.accountId === "string" && Array.isArray(body.lists) && body.lists.length >= 1 && typeof body.meta?.cache === "string");
if (list) {
	const tr = list.trophies;
	check("shape: list fields", /^NPWR\d{5}_\d{2}$/.test(list.npCommunicationId) && ["trophy", "trophy2"].includes(list.npServiceName) && Array.isArray(list.groups) && Array.isArray(tr) && tr.length > 0);
	check(
		"shape: every trophy has id, type, earned, rarity",
		tr.every((t) => Number.isInteger(t.trophyId) && (t.type === null || TYPES.includes(t.type)) && typeof t.earned === "boolean" && "earnedRate" in t.rarity),
	);
	check("sorted by trophyId", tr.every((t, i) => i === 0 || tr[i - 1].trophyId < t.trophyId));
	check("earnedAt set iff earned", tr.every((t) => (t.earned ? typeof t.earnedAt === "string" : t.earnedAt === null)));
	check("unearned hidden trophies are masked", tr.filter((t) => t.hidden && !t.earned).every((t) => t.name === null && t.detail === null && t.iconUrl === null));
	check("visible trophies have names", tr.filter((t) => !t.hidden || t.earned).every((t) => typeof t.name === "string" && t.name.length > 0));
	check("earned counts match trophies", TYPES.every((k) => list.earned[k] === tr.filter((t) => t.earned && t.type === k).length));
	check("group counts add up", TYPES.every((k) => list.groups.reduce((s, g) => s + g.earned[k], 0) === list.earned[k]));
	check("earned count matches the list summary", TYPES.every((k) => list.earned[k] >= (target.earned?.[k] ?? 0)), JSON.stringify({ perTrophy: list.earned, summary: target.earned }));

	const masked = tr.filter((t) => t.hidden && !t.earned).length;
	if (masked) {
		const sp = await get(`/v1/psn/users/${player}/games/${game}/trophies?spoilers=1`);
		const spl = sp.body?.lists?.find((l) => l.npCommunicationId === list.npCommunicationId);
		check("spoilers=1 reveals hidden trophies", !!spl && spl.trophies.every((t) => typeof t.name === "string" && t.name.length > 0));
	} else console.log("  (no unearned hidden trophies in this list; spoilers check skipped)");
}

const second = await get(`/v1/psn/users/${player}/games/${game}/trophies`);
check("second call served from cache", second.status === 200 && second.body?.meta?.cache === "hit", `${second.body?.meta?.cache}`);
console.log(`  cold ${first.ms} ms (${body.meta?.cache}), warm ${second.ms} ms`);

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
