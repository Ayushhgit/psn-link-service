import { env } from "cloudflare:workers";
import { Lru } from "./lru.ts";
import type { Views } from "./views.ts";

/**
 * Two-level cache for precomputed views.
 *
 *  L1  in-memory LRU per Worker isolate (60 s): no I/O at all for hot players.
 *  L2  D1 table (durable, survives deploys): source of truth for "last good copy".
 *
 * Each player has 4 rows: card / games / trophies / presence, written together
 * after a Sony fetch, so every endpoint reads only the few KB it needs. The gateway
 * writes them (writeViews); a Worker isolate only reads, and keeps what it read in L1.
 */

export type ViewKind = "card" | "games" | "trophies" | "presence";
export interface Cached<T> {
	value: T;
	fetchedAt: number;
}

const L1_TTL_MS = 60_000;
const l1 = new Lru<Cached<unknown>>(500);
const now = () => Date.now();

let schemaReady: Promise<unknown> | undefined;
export function db() {
	schemaReady ??= env.DB.batch([
		env.DB.prepare("CREATE TABLE IF NOT EXISTS views (key TEXT PRIMARY KEY, value TEXT NOT NULL, fetched_at INTEGER NOT NULL)"),
		env.DB.prepare("CREATE TABLE IF NOT EXISTS ids (online_lower TEXT PRIMARY KEY, account_id TEXT, online_id TEXT, fetched_at INTEGER NOT NULL)"),
		env.DB.prepare(
			"CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, online_id TEXT NOT NULL, code TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_attempt_at INTEGER)",
		),
		env.DB.prepare("DROP TABLE IF EXISTS cache"), // v1 single-blob cache, superseded by views
		// global game catalog (see catalog.ts)
		env.DB.prepare("CREATE TABLE IF NOT EXISTS games (game_id TEXT PRIMARY KEY, concept_id INTEGER, name TEXT NOT NULL, image_url TEXT, first_seen INTEGER NOT NULL)"),
		env.DB.prepare(
			"CREATE TABLE IF NOT EXISTS title_map (title_id TEXT PRIMARY KEY, game_id TEXT NOT NULL, np_communication_id TEXT, trophy_checked_at INTEGER)",
		),
		env.DB.prepare("CREATE INDEX IF NOT EXISTS title_map_game_idx ON title_map (game_id)"),
	]).catch((e) => {
		schemaReady = undefined;
		throw e;
	});
	return schemaReady.then(() => env.DB);
}

/** Bump when the shape of a view changes: old rows are then ignored instead of served. */
export const VIEW_SCHEMA = "v3";
const key = (kind: ViewKind, accountId: string) => `${kind}:${VIEW_SCHEMA}:${accountId}`;

export async function readView<T>(kind: ViewKind, accountId: string): Promise<Cached<T> | null> {
	const k = key(kind, accountId);
	const hit = l1.get(k, now()) as Cached<T> | undefined;
	if (hit) return hit;
	const row = await (await db()).prepare("SELECT value, fetched_at FROM views WHERE key = ?").bind(k).first<{ value: string; fetched_at: number }>();
	if (!row) return null;
	const c = { value: JSON.parse(row.value) as T, fetchedAt: row.fetched_at };
	l1.set(k, c, L1_TTL_MS, now());
	return c;
}

const UPSERT = "INSERT INTO views (key, value, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at";

const VIEW_KINDS: ViewKind[] = ["card", "games", "trophies", "presence"];

/**
 * Store a player's four views in D1. Called by the gateway, which has no L1 of its own to
 * fill: a Worker isolate picks the new rows up on its next read (see forgetViews).
 */
export async function writeViews(accountId: string, v: Views) {
	const at = Date.parse(v.fetchedAt) || now();
	const d = await db();
	await d.batch(VIEW_KINDS.map((kind) => d.prepare(UPSERT).bind(key(kind, accountId), JSON.stringify(v[kind]), at)));
}

/** Keep one view this isolate was just handed, so the next request for it does no I/O. */
export function rememberView(kind: ViewKind, accountId: string, value: unknown, fetchedAt: number) {
	l1.set(key(kind, accountId), { value, fetchedAt }, L1_TTL_MS, now());
}

/** Drop this isolate's copies of a player's views: they were just rewritten in D1. */
export function forgetViews(accountId: string) {
	for (const kind of VIEW_KINDS) l1.delete(key(kind, accountId));
}

export async function writePresence(accountId: string, value: unknown): Promise<void>;
/** Many players at once (the batch endpoint): one statement and one round trip, not one per player. */
export async function writePresence(players: [accountId: string, value: unknown][]): Promise<void>;
export async function writePresence(who: string | [string, unknown][], value?: unknown) {
	const players: [string, unknown][] = typeof who === "string" ? [[who, value]] : who;
	if (!players.length) return;
	const at = now();
	const d = await db();
	if (players.length === 1) await d.prepare(UPSERT).bind(key("presence", players[0]![0]), JSON.stringify(players[0]![1]), at).run();
	else
		await d
			.prepare(
				// The WHERE is required: without one, SQLite reads the ON of ON CONFLICT as a join condition of the SELECT.
				"INSERT INTO views (key, value, fetched_at) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ? FROM json_each(?) WHERE true ON CONFLICT(key) DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at",
			)
			.bind(at, JSON.stringify(players.map(([accountId, v]) => [key("presence", accountId), JSON.stringify(v)])))
			.run();
	for (const [accountId, v] of players) l1.set(key("presence", accountId), { value: v, fetchedAt: at }, L1_TTL_MS, now());
}

/**
 * Free-form cache rows in the same views table:
 *   tdefs:v1:<npCommunicationId>             trophy definitions, global (pruned by the cron after 90 days)
 *   gtro:v1:<accountId>:<npCommunicationId>  one player's trophies for one list (pruned after 7 days)
 */
export const trophyDefsKey = (np: string) => `tdefs:v1:${np}`;
export const userTrophiesKey = (accountId: string, np: string) => `gtro:v1:${accountId}:${np}`;

export async function readKey<T>(k: string): Promise<Cached<T> | null> {
	const hit = l1.get(k, now()) as Cached<T> | undefined;
	if (hit) return hit;
	const row = await (await db()).prepare("SELECT value, fetched_at FROM views WHERE key = ?").bind(k).first<{ value: string; fetched_at: number }>();
	if (!row) return null;
	const c = { value: JSON.parse(row.value) as T, fetchedAt: row.fetched_at };
	l1.set(k, c, L1_TTL_MS, now());
	return c;
}

export async function writeKeys(rows: { key: string; value: unknown }[], at = now()) {
	if (!rows.length) return;
	const d = await db();
	await d.batch(rows.map((r) => d.prepare(UPSERT).bind(r.key, JSON.stringify(r.value), at)));
	for (const r of rows) l1.set(r.key, { value: r.value, fetchedAt: at }, L1_TTL_MS, now());
}

export const l1Size = () => l1.size;
