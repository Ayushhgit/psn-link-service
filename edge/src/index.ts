import { env } from "cloudflare:workers";
import { Hono, type Context } from "hono";
import { aboutMeContainsCode, generateCode } from "../../src/link/codes.ts";
import { NP_COMM_ID_RE, ONLINE_ID_RE, trophyServiceOf, type Presence, type TrophyListDefs, type UserTrophyList } from "../../src/psn/client.ts";
import type { PsnErrorKind } from "../../src/psn/errors.ts";
import { db, forgetViews, l1Size, readKey, readView, rememberView, trophyDefsKey, userTrophiesKey, writeKeys, writePresence, type ViewKind } from "./cache.ts";
import { getGame, resolveGameId, safeDecode } from "./catalog.ts";
import type { PsnGateway, Result } from "./gateway.ts";
import { buildGameTrophies, userListFresh } from "./trophies.ts";
import { byName, byRecent, type GameCard, type TrophyListView, type Views } from "./views.ts";
import { Lru } from "./lru.ts";

export { PsnGateway } from "./gateway.ts";

/**
 * psn-stats Worker: auth, caching, response shaping. Never talks to Sony itself;
 * cache misses and refreshes go to the PsnGateway Durable Object.
 *
 * Read path for a player (stale-while-revalidate):
 *   L1 memory (60 s) -> L2 D1 -> age < TTL ............ "hit"
 *                              age < SWR window ...... "stale" + background refresh (user doesn't wait)
 *                              older / missing ....... fetch now via gateway ("miss")
 *                              fetch failed .......... last good copy up to 7 days ("stale"), else error
 */

const VERSION = "2.2.0";
const STALE_MAX_MS = 7 * 86400_000;
const ID_TTL_MS = 24 * 3600_000;
const NOT_FOUND_TTL_MS = 10 * 60_000;
const CHALLENGE_TTL_MS = 30 * 60_000;
const MAX_VERIFY_ATTEMPTS = 10;
const MIN_VERIFY_GAP_MS = 5_000;
const FRESH_MIN_AGE_MS = 60_000;
const BG_DEDUPE_MS = 30_000;
const USER_TROPHIES_MAX_AGE_MS = 24 * 3600_000; // rarity % drifts slowly; earned state is keyed on lastUpdated
// Trophy definitions are written once per game and replaced when its trophySetVersion moves, so
// pruning them with the 7-day player rows made every game cost its Sony calls again each week.
// The row's age is from when it was fetched, not last read: a game is refetched every 90 days at most.
const TROPHY_DEFS_MAX_AGE_MS = 90 * 86400_000;
const MAX_LISTS_PER_GAME = 4;
const ACCOUNT_ID_RE = /^\d{5,24}$/;
const ID_L1_TTL_MS = 60_000;

type AppEnv = { Variables: { keyId: string } };

const gateway = () => {
	const ns = env.PSN as unknown as DurableObjectNamespace<PsnGateway>;
	return ns.get(ns.idFromName("main"));
};
const now = () => Date.now();
const secs = (name: "STATS_TTL_SEC" | "STATS_SWR_SEC" | "PRESENCE_TTL_SEC" | "PRESENCE_SWR_SEC", def: number) => (Number(env[name]) || def) * 1000;

// ---------------------------------------------------------------- errors

class ApiError extends Error {
	constructor(
		public status: 400 | 401 | 403 | 404 | 409 | 410 | 429 | 502 | 503,
		public code: string,
		message: string,
		public extra: Record<string, unknown> = {},
		public retryAfterMs?: number,
	) {
		super(message);
	}
}

const PSN_HTTP: Record<PsnErrorKind, [ApiError["status"], string, string]> = {
	private: [403, "PSN_PRIVATE", "That PSN profile is private."],
	not_found: [404, "PSN_NOT_FOUND", "No PSN account with that ID."],
	bad_request: [400, "PSN_BAD_REQUEST", "Invalid PSN request."],
	busy: [429, "PSN_BUSY", "PlayStation lookups are busy. Retry shortly."],
	rate_limited: [503, "PSN_RATE_LIMITED", "PlayStation is rate limiting us. Retry shortly."],
	transient: [503, "PSN_UNAVAILABLE", "PlayStation Network didn't respond. Retry shortly."],
	auth: [503, "PSN_UNAVAILABLE", "PlayStation connection temporarily unavailable."],
	npsso_invalid: [503, "PSN_UNAVAILABLE", "PlayStation connection temporarily unavailable."],
	unavailable: [503, "PSN_UNAVAILABLE", "PlayStation connection temporarily unavailable."],
	disabled: [503, "PSN_DISABLED", "PlayStation features are switched off."],
	schema: [502, "PSN_CHANGED", "PlayStation changed something on their side."],
	unknown: [502, "PSN_ERROR", "Unexpected PlayStation error."],
};
const RETRYABLE = new Set<PsnErrorKind>(["busy", "rate_limited", "transient", "auth", "unavailable", "npsso_invalid", "schema", "unknown"]);

function unwrap<T>(r: Result<T>): T {
	if (r.ok) return r.data;
	const [status, code, fallback] = PSN_HTTP[r.error.kind] ?? PSN_HTTP.unknown;
	// quota messages are useful to the caller; Sony internals are not
	const message = r.error.kind === "busy" ? r.error.message : fallback;
	throw new ApiError(status, code, message, {}, r.error.retryAfterMs);
}

// ---------------------------------------------------------------- id resolution

/** Online IDs this isolate resolved in the last minute, in front of the `ids` table like L1 is in front of the views. */
const idL1 = new Lru<{ accountId: string; onlineId: string }>(2000);

/** onlineId (or numeric accountId) -> accountId. Cached 24 h; unknown IDs cached 10 min. */
async function resolveId(raw: string): Promise<{ accountId: string; onlineId: string | null }> {
	const id = safeDecode(raw).trim();
	if (ACCOUNT_ID_RE.test(id)) return { accountId: id, onlineId: null };
	if (!ONLINE_ID_RE.test(id)) throw new ApiError(400, "INVALID_ID", "PSN online IDs are 3-16 characters: letters, numbers, - and _, starting with a letter.");
	const lower = id.toLowerCase();
	const known = idL1.get(lower, now());
	if (known) return known;
	const keep = (ident: { accountId: string; onlineId: string }) => {
		idL1.set(lower, ident, ID_L1_TTL_MS, now());
		return ident;
	};
	const d = await db();
	const hit = await d.prepare("SELECT account_id, online_id, fetched_at FROM ids WHERE online_lower = ?").bind(lower).first<{ account_id: string | null; online_id: string; fetched_at: number }>();
	if (hit?.account_id && now() - hit.fetched_at < ID_TTL_MS) return keep({ accountId: hit.account_id, onlineId: hit.online_id });
	if (hit && !hit.account_id && now() - hit.fetched_at < NOT_FOUND_TTL_MS) throw new ApiError(404, "PSN_NOT_FOUND", "No PSN account with that ID.");

	const r = await gateway().resolve(id);
	if (!r.ok && r.error.kind === "not_found")
		await d.prepare("INSERT OR REPLACE INTO ids (online_lower, account_id, online_id, fetched_at) VALUES (?, NULL, ?, ?)").bind(lower, id, now()).run();
	const ident = unwrap(r);
	await d.prepare("INSERT OR REPLACE INTO ids (online_lower, account_id, online_id, fetched_at) VALUES (?, ?, ?, ?)").bind(lower, ident.accountId, ident.onlineId, now()).run();
	return keep(ident);
}

// ---------------------------------------------------------------- read path

interface Meta {
	fetchedAt: string;
	cache: "hit" | "miss" | "stale";
	ageSeconds: number;
	revalidating?: boolean;
}

const bgRecent = new Map<string, number>();

/** Refresh in the background after the response is sent. Deduped per isolate; the gateway dedupes globally. */
function revalidate(c: Context<AppEnv>, accountId: string) {
	const last = bgRecent.get(accountId);
	if (last && now() - last < BG_DEDUPE_MS) return;
	bgRecent.set(accountId, now());
	if (bgRecent.size > 1000) bgRecent.clear();
	c.executionCtx.waitUntil(
		(async () => {
			// The gateway stores what it fetches. This isolate's copies are now the old ones: drop them.
			const r = await gateway().refresh(accountId);
			if (r.ok) forgetViews(accountId);
		})().catch((e) => console.error("background refresh failed", accountId, e)),
	);
}

async function getView<K extends Exclude<ViewKind, "presence">>(c: Context<AppEnv>, kind: K, accountId: string, fresh: boolean): Promise<{ value: Views[K]; meta: Meta }> {
	const cached = await readView<Views[K]>(kind, accountId);
	const age = cached ? now() - cached.fetchedAt : Infinity;
	const meta = (cache: Meta["cache"], fetchedAt: number, extra: Partial<Meta> = {}): Meta => ({
		fetchedAt: new Date(fetchedAt).toISOString(),
		cache,
		ageSeconds: Math.round((now() - fetchedAt) / 1000),
		...extra,
	});

	if (cached && age < (fresh ? FRESH_MIN_AGE_MS : secs("STATS_TTL_SEC", 900))) return { value: cached.value, meta: meta("hit", cached.fetchedAt) };
	if (cached && !fresh && age < secs("STATS_SWR_SEC", 86400)) {
		revalidate(c, accountId);
		return { value: cached.value, meta: meta("stale", cached.fetchedAt, { revalidating: true }) };
	}

	const opts = { lane: "interactive" as const, keyId: c.get("keyId") };
	let r = await gateway().view(accountId, kind, opts);
	if (r.ok && "storedAt" in r.data) {
		// Fetched moments ago for another isolate and already in D1: read that instead of asking Sony again.
		forgetViews(accountId);
		const stored = await readView<Views[K]>(kind, accountId);
		if (stored) return { value: stored.value, meta: meta("hit", stored.fetchedAt) };
		r = await gateway().view(accountId, kind, { ...opts, force: true });
	}
	if (!r.ok) {
		if (cached && age < STALE_MAX_MS && RETRYABLE.has(r.error.kind)) return { value: cached.value, meta: meta("stale", cached.fetchedAt) };
		unwrap(r);
	}
	// The gateway has stored all four views; this isolate keeps the one it was sent and forgets its older copies of the rest.
	const got = (r as { ok: true; data: { value: Views[K]; fetchedAt: number } }).data;
	forgetViews(accountId);
	rememberView(kind, accountId, got.value, got.fetchedAt);
	return { value: got.value, meta: meta("miss", got.fetchedAt) };
}

async function getPresence(c: Context<AppEnv>, accountId: string): Promise<{ value: Views["presence"]; meta: Meta }> {
	const cached = await readView<Views["presence"]>("presence", accountId);
	const age = cached ? now() - cached.fetchedAt : Infinity;
	const m = (cache: Meta["cache"], at: number, extra: Partial<Meta> = {}): Meta => ({ fetchedAt: new Date(at).toISOString(), cache, ageSeconds: Math.round((now() - at) / 1000), ...extra });
	if (cached && age < secs("PRESENCE_TTL_SEC", 60)) return { value: cached.value, meta: m("hit", cached.fetchedAt) };
	if (cached && age < secs("PRESENCE_SWR_SEC", 300)) {
		c.executionCtx.waitUntil(
			gateway()
				.presence(accountId, "background")
				.then((r) => (r.ok ? writePresence(accountId, { hidden: r.data === null, presence: r.data }) : undefined))
				.catch(() => undefined),
		);
		return { value: cached.value, meta: m("stale", cached.fetchedAt, { revalidating: true }) };
	}
	const r = await gateway().presence(accountId, "interactive");
	if (!r.ok) {
		if (cached && RETRYABLE.has(r.error.kind)) return { value: cached.value, meta: m("stale", cached.fetchedAt) };
		unwrap(r);
	}
	const p = (r as { ok: true; data: Presence | null }).data;
	const value = { hidden: p === null, presence: p };
	await writePresence(accountId, value);
	return { value, meta: m("miss", now()) };
}

// ---------------------------------------------------------------- auth

async function sha256(s: string) {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}
async function matchKey(presented: string, allowed: string[]): Promise<string | null> {
	const p = await sha256(presented);
	let match: string | null = null;
	for (const k of allowed) {
		if (!k) continue;
		const q = await sha256(k);
		let diff = 0;
		for (let i = 0; i < p.length; i++) diff |= p[i]! ^ q[i]!;
		if (diff === 0) match = [...q.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
	}
	return match;
}
const bearer = (c: Context) => /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];

// ---------------------------------------------------------------- app

const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
	await next();
	c.header("x-content-type-options", "nosniff");
	c.header("cache-control", "no-store");
});

app.onError((err, c) => {
	if (err instanceof ApiError) {
		if (err.retryAfterMs) c.header("Retry-After", String(Math.ceil(err.retryAfterMs / 1000)));
		return c.json({ error: err.code, message: err.message, ...err.extra }, err.status);
	}
	console.error("unhandled", err);
	return c.json({ error: "INTERNAL", message: "Something went wrong." }, 500);
});
app.notFound((c) => c.json({ error: "NOT_FOUND", message: "No such endpoint. See GET /v1" }, 404));

app.get("/", (c) => c.redirect("/v1"));
app.get("/v1", (c) =>
	c.json({
		service: "psn-stats",
		version: VERSION,
		auth: "Authorization: Bearer <API key>",
		endpoints: [
			"GET  /v1/health",
			"GET  /v1/psn/users/{onlineId|accountId}[?fresh=1]",
			"GET  /v1/psn/users/{id}/games?sort=playtime|recent|name&limit=1-100&offset&include=apps",
			"GET  /v1/psn/users/{id}/trophies?limit=1-100&offset",
			"GET  /v1/psn/users/{id}/presence",
			"GET  /v1/psn/users/{id}/games/{gameId|conceptId|titleId}",
			"GET  /v1/psn/users/{id}/games/{gameId|conceptId|titleId|npCommunicationId}/trophies?spoilers=1&fresh=1",
			"GET  /v1/psn/games/{gameId|conceptId|titleId}",
			"GET  /v1/psn/compare?users=a,b[,...<=10]&game={optional gameId|titleId}",
			"POST /v1/psn/presence {accountIds: string[<=100]}",
			"POST /v1/psn/verify/start {onlineId}",
			"POST /v1/psn/verify/check {challengeId}",
		],
	}),
);
app.get("/v1/health", (c) => c.json({ ok: true, version: VERSION }));

app.use("/v1/psn/*", async (c, next) => {
	const k = bearer(c);
	const keyId = k ? await matchKey(k, env.API_KEYS.split(",").map((s) => s.trim())) : null;
	if (!keyId) throw new ApiError(401, "UNAUTHENTICATED", "Missing or invalid API key");
	c.set("keyId", keyId);
	await next();
});
app.use("/v1/admin/*", async (c, next) => {
	const k = bearer(c);
	if (!k || !(await matchKey(k, [env.ADMIN_TOKEN]))) throw new ApiError(403, "FORBIDDEN", "Admin token required");
	await next();
});

const intParam = (v: string | undefined, def: number, min: number, max: number, name: string) => {
	if (v === undefined || v === "") return def;
	const n = Number(v);
	if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, "INVALID_INPUT", `${name} must be an integer ${min}-${max}`);
	return n;
};
async function body<T>(c: Context): Promise<T> {
	if (Number(c.req.header("content-length") ?? 0) > 16_384) throw new ApiError(400, "BODY_TOO_LARGE", "Body too large");
	try {
		return (await c.req.json()) as T;
	} catch {
		throw new ApiError(400, "INVALID_JSON", "Body must be JSON");
	}
}

app.get("/v1/psn/users/:id", async (c) => {
	const { accountId } = await resolveId(c.req.param("id"));
	const { value, meta } = await getView(c, "card", accountId, c.req.query("fresh") === "1");
	return c.json({ ...value, meta });
});

app.get("/v1/psn/users/:id/games", async (c) => {
	const sort = c.req.query("sort") ?? "playtime";
	if (!["playtime", "recent", "name"].includes(sort)) throw new ApiError(400, "INVALID_INPUT", "sort must be playtime|recent|name");
	const limit = intParam(c.req.query("limit"), 30, 1, 100, "limit");
	const offset = intParam(c.req.query("offset"), 0, 0, 100_000, "offset");
	const includeApps = c.req.query("include") === "apps";
	const { accountId } = await resolveId(c.req.param("id"));
	const { value, meta } = await getView(c, "games", accountId, false);
	if (value.hidden) return c.json({ hidden: true, total: 0, items: [], meta });
	let list = includeApps ? value.items : value.items.filter((g) => g.isGame); // stored pre-sorted by playtime, apps included
	if (sort !== "playtime") list = [...list].sort(sort === "recent" ? byRecent : byName);
	return c.json({ hidden: false, total: list.length, complete: value.complete, limit, offset, items: list.slice(offset, offset + limit), meta });
});

app.get("/v1/psn/users/:id/trophies", async (c) => {
	const limit = intParam(c.req.query("limit"), 30, 1, 100, "limit");
	const offset = intParam(c.req.query("offset"), 0, 0, 100_000, "offset");
	const { accountId } = await resolveId(c.req.param("id"));
	const { value, meta } = await getView(c, "trophies", accountId, false);
	if (value.hidden) return c.json({ hidden: true, summary: null, total: 0, items: [], meta });
	return c.json({ hidden: false, summary: value.summary, total: value.items.length, limit, offset, items: value.items.slice(offset, offset + limit), meta });
});

// ---------------------------------------------------------------- games across regions

const TITLE_ID_RE = /^[A-Z]{4}\d{5}_\d{2}$/i;
/** Anything resolveGameId / NP_COMM_ID_RE could accept; everything else is a 400 before any lookup. */
const GAME_INPUT_RE = /^(C?\d{1,12}|T?[A-Z]{4}\d{5}_\d{2})$/;

/** Find a player's game by gameId, concept ID or any regional/platform title ID. `resolved` is the input's gameId when the caller already looked it up. */
async function findGame(items: GameCard[], input: string, resolved?: string | null): Promise<GameCard | undefined> {
	const raw = safeDecode(input).trim().toUpperCase();
	const gameId = resolved !== undefined ? resolved : await resolveGameId(raw);
	return items.find((g) => g.gameId === gameId) ?? (TITLE_ID_RE.test(raw) ? items.find((g) => g.versions.some((v) => v.titleId === raw)) : undefined);
}

app.get("/v1/psn/games/:game", async (c) => {
	const gameId = await resolveGameId(c.req.param("game"));
	if (!gameId) throw new ApiError(404, "GAME_UNKNOWN", "We haven't seen that game yet. Game IDs look like c201511, a concept ID, or a title ID like CUSA02557_00.");
	const game = await getGame(gameId);
	if (!game) throw new ApiError(404, "GAME_UNKNOWN", "We haven't seen that game yet. It appears here once any player who owns it is looked up.");
	return c.json(game);
});

app.get("/v1/psn/users/:id/games/:game", async (c) => {
	const { accountId } = await resolveId(c.req.param("id"));
	const { value, meta } = await getView(c, "games", accountId, false);
	if (value.hidden) throw new ApiError(403, "PSN_PRIVATE", "This player keeps their game list private.");
	const game = await findGame(value.items, c.req.param("game"));
	if (!game) throw new ApiError(404, "GAME_NOT_PLAYED", "This player hasn't played that game (in any region or on any platform).");
	return c.json({ accountId, ...game, meta });
});

// ---------------------------------------------------------------- per-game trophies

/** One player's trophy state for one list: cached, refetched only when the list changed. */
async function listTrophies(c: Context<AppEnv>, accountId: string, list: TrophyListView, fresh: boolean) {
	const np = list.npCommunicationId;
	const svc = trophyServiceOf(list);
	const [cachedUser, cachedDefs] = await Promise.all([readKey<UserTrophyList>(userTrophiesKey(accountId, np)), readKey<TrophyListDefs>(trophyDefsKey(np))]);
	const maxAge = fresh ? FRESH_MIN_AGE_MS : USER_TROPHIES_MAX_AGE_MS;
	const defsMatch = !!cachedDefs && (!cachedUser?.value.trophySetVersion || cachedDefs.value.trophySetVersion === cachedUser.value.trophySetVersion);
	if (cachedUser && defsMatch && userListFresh(cachedUser, list, now(), maxAge))
		return { user: cachedUser.value, defs: cachedDefs!.value, cache: "hit" as const, fetchedAt: cachedUser.fetchedAt };

	const r = await gateway().gameTrophies(accountId, np, svc, {
		lane: "interactive",
		keyId: c.get("keyId"),
		hasDefs: !!cachedDefs,
		knownDefsVersion: cachedDefs?.value.trophySetVersion ?? null,
	});
	if (!r.ok) {
		// The gateway fetched this game's definitions before learning the player's trophies can't be read: keep them for the next player.
		if (r.defs) c.executionCtx.waitUntil(writeKeys([{ key: trophyDefsKey(np), value: r.defs }]).catch((e) => console.error("storing trophy definitions failed", np, e)));
		if (r.error.kind === "private") throw new ApiError(403, "PSN_PRIVATE", "This player keeps their trophies private.");
		if (cachedUser && cachedDefs && now() - cachedUser.fetchedAt < STALE_MAX_MS && RETRYABLE.has(r.error.kind))
			return { user: cachedUser.value, defs: cachedDefs.value, cache: "stale" as const, fetchedAt: cachedUser.fetchedAt };
		unwrap(r);
	}
	const { user, defs } = (r as { ok: true; data: { user: UserTrophyList; defs: TrophyListDefs | null } }).data;
	const at = now();
	await writeKeys([{ key: userTrophiesKey(accountId, np), value: user }, ...(defs ? [{ key: trophyDefsKey(np), value: defs }] : [])], at);
	return { user, defs: defs ?? cachedDefs?.value ?? null, cache: "miss" as const, fetchedAt: at };
}

/**
 * Remembers that Sony was asked which trophy lists a game's titles have and none of them is one
 * of this player's, in the views table like the other cache rows: nolist:v1:<accountId>:<game as asked>.
 * It holds the titles asked about and which fetch of the player's trophy lists they were matched
 * against. While both are unchanged the answer can't change, so Sony isn't asked again.
 */
const noTrophyListKey = (accountId: string, game: string) => `nolist:v1:${accountId}:${game}`;

/**
 * Which of this player's trophy lists belong to a game given as gameId / concept / title ID / NPWR list ID.
 * `viewAt` says which fetch of the player's trophy lists `items` is (its fetchedAt).
 */
async function listsForGame(c: Context<AppEnv>, accountId: string, items: TrophyListView[], input: string, viewAt: string): Promise<{ gameId: string | null; lists: TrophyListView[] }> {
	const raw = safeDecode(input).trim().toUpperCase();
	if (!GAME_INPUT_RE.test(raw))
		throw new ApiError(400, "INVALID_GAME", "game must be a gameId (c201511), a concept ID, a title ID (CUSA02557_00) or a trophy list ID (NPWR21085_00).");
	if (NP_COMM_ID_RE.test(raw)) {
		const l = items.find((t) => t.npCommunicationId === raw);
		return { gameId: l?.gameId ?? null, lists: l ? [l] : [] };
	}
	const gameId = await resolveGameId(raw);
	const byNp = new Map(items.map((t) => [t.npCommunicationId, t]));
	const catalog = gameId ? await getGame(gameId) : null;
	const fromCatalog = catalog?.titleIds.flatMap((t) => t.trophyLists) ?? [];
	const lists = new Map<string, TrophyListView>();
	for (const t of items) if (gameId && t.gameId === gameId) lists.set(t.npCommunicationId, t);
	for (const np of fromCatalog) if (byNp.has(np)) lists.set(np, byNp.get(np)!);
	if (lists.size) return { gameId, lists: [...lists.values()] };

	// Not linked yet (the background linker hasn't reached this game): ask Sony now, 1 call, saved for everyone.
	const titleIds: string[] = [];
	if (TITLE_ID_RE.test(raw)) titleIds.push(raw);
	const games = await getView(c, "games", accountId, false);
	const card = games.value.hidden ? undefined : await findGame(games.value.items, raw, gameId);
	const owned = card?.versions.map((v) => v.titleId) ?? [];
	titleIds.push(...owned);
	if (!titleIds.length) titleIds.push(...(catalog?.titleIds.map((t) => t.titleId) ?? []));
	if (!titleIds.length) return { gameId, lists: [] };
	const ask = [...new Set(titleIds)].slice(0, 5);
	const resolvedId = gameId ?? card?.gameId ?? null;

	// Asked before, about the same titles, against the same fetch of this player's lists: still none.
	const memoKey = noTrophyListKey(accountId, raw);
	const asked = await readKey<{ viewAt: string; titleIds: string[] }>(memoKey);
	if (asked && asked.value.viewAt === viewAt && asked.value.titleIds.join() === ask.join()) return { gameId: resolvedId, lists: [] };

	const r = await gateway().linkTitlesNow(accountId, ask, c.get("keyId"), owned);
	if (!r.ok && r.error.kind !== "private" && r.error.kind !== "not_found") unwrap(r);
	for (const np of r.ok ? Object.values(r.data).flat() : []) if (byNp.has(np)) lists.set(np, byNp.get(np)!);
	if (r.ok && !lists.size) c.executionCtx.waitUntil(writeKeys([{ key: memoKey, value: { viewAt, titleIds: ask } }]).catch((e) => console.error("storing no-trophy-list note failed", e)));
	return { gameId: resolvedId, lists: [...lists.values()] };
}

app.get("/v1/psn/users/:id/games/:game/trophies", async (c) => {
	const spoilers = c.req.query("spoilers") === "1";
	const fresh = c.req.query("fresh") === "1";
	const { accountId } = await resolveId(c.req.param("id"));
	// fresh=1 only bypasses the per-list cache (1 Sony call), not the whole profile (5+ calls):
	// the per-list reply is the source of truth for earned state anyway.
	const { value, meta } = await getView(c, "trophies", accountId, false);
	if (value.hidden) throw new ApiError(403, "PSN_PRIVATE", "This player keeps their trophies private.");

	const { gameId, lists } = await listsForGame(c, accountId, value.items, c.req.param("game"), meta.fetchedAt);
	if (!lists.length)
		throw new ApiError(404, "NO_TROPHY_LIST", "This player has no trophies for that game: not played, or the game has no trophy list.");

	const picked = [...lists].sort((a, b) => Date.parse(b.lastUpdated ?? "0") - Date.parse(a.lastUpdated ?? "0")).slice(0, MAX_LISTS_PER_GAME);
	const results = await Promise.all(picked.map((l) => listTrophies(c, accountId, l, fresh)));
	const worst = results.some((r) => r.cache === "stale") ? "stale" : results.some((r) => r.cache === "miss") ? "miss" : "hit";
	const oldest = Math.min(...results.map((r) => r.fetchedAt));
	return c.json({
		accountId,
		gameId,
		hidden: false,
		lists: picked.map((l, i) => buildGameTrophies(l, results[i]!.defs, results[i]!.user, { spoilers })),
		meta: { fetchedAt: new Date(oldest).toISOString(), cache: worst, ageSeconds: Math.round((now() - oldest) / 1000), listsCache: meta.cache },
	});
});

const MAX_COMPARE = 10;

app.get("/v1/psn/compare", async (c) => {
	const inputs = [...new Set((c.req.query("users") ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
	if (inputs.length < 2 || inputs.length > MAX_COMPARE) throw new ApiError(400, "INVALID_INPUT", `users must list 2-${MAX_COMPARE} online IDs or account IDs, comma-separated`);
	const gameParam = c.req.query("game");
	let gameFilter: string | null = null;
	if (gameParam) {
		gameFilter = await resolveGameId(gameParam);
		if (!gameFilter) throw new ApiError(404, "GAME_UNKNOWN", "We haven't seen that game yet.");
	}

	const players = await Promise.all(
		inputs.map(async (input) => {
			try {
				const { accountId } = await resolveId(input);
				// Read both views at once: each lands in L1, so the two lookups below don't wait on D1 one after the other.
				await Promise.all([readView("card", accountId), readView("games", accountId)]);
				const card = await getView(c, "card", accountId, false);
				const games = await getView(c, "games", accountId, false);
				return { input, accountId, card: card.value, games: games.value, meta: games.meta };
			} catch (e) {
				if (e instanceof ApiError) return { input, error: e.code, message: e.message };
				throw e;
			}
		}),
	);

	// gameId -> per-player stats
	const table = new Map<string, { card: GameCard; stats: Record<string, unknown> }>();
	for (const p of players) {
		if (!("games" in p) || !p.games || p.games.hidden) continue;
		for (const g of p.games.items) {
			if (!g.isGame || (gameFilter && g.gameId !== gameFilter)) continue;
			const row = table.get(g.gameId) ?? { card: g, stats: {} };
			row.stats[p.accountId] = {
				hours: g.hours,
				playCount: g.playCount,
				lastPlayed: g.lastPlayed,
				platforms: g.platforms,
				titleIds: g.versions.map((v) => v.titleId),
				trophyProgress: g.trophyLists.length ? Math.max(...g.trophyLists.map((t) => t.progress)) : null,
			};
			table.set(g.gameId, row);
		}
	}
	const minPlayers = gameFilter ? 1 : 2;
	const common = [...table.values()]
		.filter((r) => Object.keys(r.stats).length >= minPlayers)
		.map((r) => ({
			gameId: r.card.gameId,
			conceptId: r.card.conceptId,
			name: r.card.name,
			imageUrl: r.card.imageUrl,
			playedBy: Object.keys(r.stats).length,
			totalHours: Math.round(Object.values(r.stats).reduce((s: number, x) => s + (x as { hours: number }).hours, 0) * 10) / 10,
			players: r.stats,
		}))
		.sort((a, b) => b.playedBy - a.playedBy || b.totalHours - a.totalHours)
		.slice(0, 200);

	return c.json({
		players: players.map((p) =>
			"error" in p
				? { input: p.input, error: p.error, message: p.message }
				: {
						input: p.input,
						accountId: p.accountId,
						onlineId: p.card.onlineId,
						avatarUrl: p.card.avatarUrl,
						hidden: p.games.hidden,
						totalGames: p.card.games?.total ?? null,
						totalHours: p.card.games?.totalHours ?? null,
						trophyLevel: p.card.trophies?.level ?? null,
						meta: p.meta,
					},
		),
		common,
		game: gameFilter,
	});
});

app.get("/v1/psn/users/:id/presence", async (c) => {
	const { accountId } = await resolveId(c.req.param("id"));
	const { value, meta } = await getPresence(c, accountId);
	return c.json({ accountId, ...value, meta });
});

app.post("/v1/psn/presence", async (c) => {
	const { accountIds } = await body<{ accountIds?: unknown }>(c);
	if (!Array.isArray(accountIds) || accountIds.length === 0 || accountIds.length > 100 || !accountIds.every((x) => typeof x === "string" && ACCOUNT_ID_RE.test(x)))
		throw new ApiError(400, "INVALID_INPUT", "accountIds must be 1-100 numeric PSN account IDs");
	const map = unwrap(await gateway().presences(accountIds as string[]));
	// feed the per-player presence cache too, so single lookups right after are free
	c.executionCtx.waitUntil(writePresence(Object.entries(map).map(([id, p]) => [id, { hidden: false, presence: p }])).catch((e) => console.error("storing batch presence failed", e)));
	return c.json({ presences: map, missing: (accountIds as string[]).filter((id) => !(id in map)), fetchedAt: new Date().toISOString() });
});

// ---------------------------------------------------------------- ownership verification

app.post("/v1/psn/verify/start", async (c) => {
	const { onlineId } = await body<{ onlineId?: unknown }>(c);
	if (typeof onlineId !== "string" || !ONLINE_ID_RE.test(onlineId.trim())) throw new ApiError(400, "INVALID_ID", "onlineId must be a PSN online ID");
	const ident = await resolveId(onlineId.trim());
	const id = crypto.randomUUID();
	const code = generateCode("GG");
	const expiresAt = now() + CHALLENGE_TTL_MS;
	await (await db()).prepare("INSERT INTO challenges (id, account_id, online_id, code, expires_at) VALUES (?, ?, ?, ?, ?)").bind(id, ident.accountId, ident.onlineId ?? onlineId.trim(), code, expiresAt).run();
	return c.json({
		challengeId: id,
		accountId: ident.accountId,
		onlineId: ident.onlineId,
		code,
		expiresAt: new Date(expiresAt).toISOString(),
		instructions: `Put ${code} anywhere in your PSN "About Me" (PS5: Profile > Edit Profile; PS App: Profile > Edit Profile), save, then verify.`,
	});
});

app.post("/v1/psn/verify/check", async (c) => {
	const { challengeId } = await body<{ challengeId?: unknown }>(c);
	if (typeof challengeId !== "string" || !/^[0-9a-f-]{36}$/.test(challengeId)) throw new ApiError(400, "INVALID_INPUT", "challengeId required");
	const d = await db();
	const ch = await d.prepare("SELECT * FROM challenges WHERE id = ?").bind(challengeId).first<{ account_id: string; online_id: string; code: string; expires_at: number; attempts: number; last_attempt_at: number | null }>();
	if (!ch) throw new ApiError(404, "NO_CHALLENGE", "Unknown or already used challenge. Start again.");
	if (ch.expires_at < now()) {
		await d.prepare("DELETE FROM challenges WHERE id = ?").bind(challengeId).run();
		throw new ApiError(410, "CODE_EXPIRED", "Code expired. Start again.");
	}
	if (ch.attempts >= MAX_VERIFY_ATTEMPTS) {
		await d.prepare("DELETE FROM challenges WHERE id = ?").bind(challengeId).run();
		throw new ApiError(429, "TOO_MANY_ATTEMPTS", "Too many tries. Start again.");
	}
	if (ch.last_attempt_at && now() - ch.last_attempt_at < MIN_VERIFY_GAP_MS) throw new ApiError(429, "SLOW_DOWN", "Wait a few seconds between tries.", {}, MIN_VERIFY_GAP_MS);
	await d.prepare("UPDATE challenges SET attempts = attempts + 1, last_attempt_at = ? WHERE id = ?").bind(now(), challengeId).run();

	const r = await gateway().aboutMe(ch.account_id); // by accountId: a rename mid-flow can't swap accounts
	if (!r.ok && r.error.kind === "private") throw new ApiError(403, "PROFILE_PRIVATE", "Profile not visible. Set PSN profile privacy to Anyone and retry.");
	const p = unwrap(r);
	if (!aboutMeContainsCode(p.aboutMe, ch.code))
		throw new ApiError(400, "CODE_NOT_FOUND", `Code ${ch.code} not found in About Me yet (PSN can take a minute after saving).`, { attemptsLeft: Math.max(0, MAX_VERIFY_ATTEMPTS - ch.attempts - 1) });
	const used = await d.prepare("DELETE FROM challenges WHERE id = ? RETURNING id").bind(challengeId).first();
	if (!used) throw new ApiError(409, "CHALLENGE_USED", "This challenge was already completed.");
	return c.json({ verified: true, accountId: ch.account_id, onlineId: p.onlineId, verifiedAt: new Date().toISOString() });
});

// ---------------------------------------------------------------- admin

app.get("/v1/admin/status", async (c) => {
	const counts = await (await db())
		.prepare(
			"SELECT (SELECT count(*) FROM views) AS view_rows, (SELECT count(*) FROM ids) AS ids, (SELECT count(*) FROM challenges) AS challenges, (SELECT count(*) FROM games) AS catalog_games, (SELECT count(*) FROM title_map) AS catalog_title_ids, (SELECT count(*) FROM title_map WHERE np_communication_id IS NOT NULL) AS titles_with_trophy_list",
		)
		.first();
	return c.json({ version: VERSION, gateway: await gateway().status(), worker: { l1Entries: l1Size() }, d1: counts });
});
app.put("/v1/admin/npsso", async (c) => {
	const { npsso } = await body<{ npsso?: unknown }>(c);
	if (typeof npsso !== "string" || npsso.trim().length < 32 || npsso.trim().length > 128) throw new ApiError(400, "INVALID_INPUT", "npsso required");
	return c.json(unwrap(await gateway().addNpsso(npsso.trim())));
});
app.delete("/v1/admin/accounts/:id", async (c) => c.json(unwrap(await gateway().removeAccount(c.req.param("id")))));

export default {
	fetch: app.fetch,
	async scheduled() {
		const r = await gateway().keepAlive();
		console.log("psn keepAlive", JSON.stringify(r));
		const d = await db();
		await d.batch([
			// rows in `views`: a player's views and trophies (7 days), and trophy definitions (tdefs:…, see trophyDefsKey)
			d.prepare("DELETE FROM views WHERE fetched_at < ? AND key NOT LIKE 'tdefs:%'").bind(now() - STALE_MAX_MS),
			d.prepare("DELETE FROM views WHERE fetched_at < ? AND key LIKE 'tdefs:%'").bind(now() - TROPHY_DEFS_MAX_AGE_MS),
			d.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(now()),
			d.prepare("DELETE FROM ids WHERE fetched_at < ?").bind(now() - 7 * 86400_000),
		]);
	},
} satisfies ExportedHandler<Env>;
