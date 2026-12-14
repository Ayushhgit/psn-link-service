import type { PlayedGame } from "../../src/psn/client.ts";
import { cleanGameName } from "../../src/psn/client.ts";
import { db } from "./cache.ts";
import { gameIdOf, type TrophyLinks } from "./views.ts";

/**
 * Global game catalog, learned from every player fetch and shared by everyone.
 *
 *  games      one row per game (concept): name, image
 *  title_map  every known title ID (all regions, PS4 + PS5) -> game, and -> trophy list once linked
 *
 * Writes are INSERT OR IGNORE, so a fetch only costs D1 writes for titles nobody has seen before
 * (D1 free tier: 100k writes/day). D1 allows at most 100 bound parameters per statement, and a
 * library has more title IDs than that, so a list of them goes in as one JSON parameter and is
 * read with json_each: one statement, one round trip, however long the list.
 */

const TITLE_ID_RE = /^[A-Z]{4}\d{5}_\d{2}$/;
/** Rows per INSERT, to keep each JSON parameter far below D1's size limits. */
const INSERT_ROWS = 500;
const now = () => Date.now();

/** Hono already decodes path params; a second decode of a literal "%" would throw (-> 500). */
export function safeDecode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

function chunk<T>(list: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
	return out;
}

/** Remember every game and every title ID Sony told us about (incl. regions this player doesn't own). */
export async function recordCatalog(games: PlayedGame[]) {
	if (!games.length) return;
	const d = await db();
	const t = now();
	const gameRows = new Map<string, [string, number | null, string, string | null, number]>();
	const titleRows = new Map<string, [string, string]>();
	for (const g of games) {
		const id = gameIdOf(g);
		if (!gameRows.has(id)) gameRows.set(id, [id, g.conceptId, cleanGameName(g.conceptName || g.name), g.imageUrl, t]);
		for (const tid of new Set([g.titleId, ...g.conceptTitleIds])) if (TITLE_ID_RE.test(tid)) titleRows.set(tid, [tid, id]);
	}
	const col = (i: number) => `json_extract(value, '$[${i}]')`;
	const stmts: D1PreparedStatement[] = [];
	for (const rows of chunk([...gameRows.values()], INSERT_ROWS))
		stmts.push(
			d.prepare(`INSERT OR IGNORE INTO games (game_id, concept_id, name, image_url, first_seen) SELECT ${[0, 1, 2, 3, 4].map(col).join(", ")} FROM json_each(?)`).bind(JSON.stringify(rows)),
		);
	for (const rows of chunk([...titleRows.values()], INSERT_ROWS))
		stmts.push(d.prepare(`INSERT OR IGNORE INTO title_map (title_id, game_id) SELECT ${col(0)}, ${col(1)} FROM json_each(?)`).bind(JSON.stringify(rows)));
	await d.batch(stmts);
}

/** title ID -> linked trophy list IDs, for the given titles. */
export async function loadLinks(titleIds: string[]): Promise<TrophyLinks> {
	const links: TrophyLinks = new Map();
	if (!titleIds.length) return links;
	const d = await db();
	const { results } = await d
		.prepare("SELECT title_id, np_communication_id FROM title_map WHERE np_communication_id IS NOT NULL AND title_id IN (SELECT value FROM json_each(?))")
		.bind(JSON.stringify([...new Set(titleIds)]))
		.all<{ title_id: string; np_communication_id: string }>();
	for (const r of results) links.set(r.title_id, r.np_communication_id.split(","));
	return links;
}

/** Of these titles, which have never been checked for a trophy list. */
export async function uncheckedTitles(titleIds: string[]): Promise<string[]> {
	if (!titleIds.length) return [];
	const d = await db();
	const { results } = await d
		.prepare("SELECT title_id FROM title_map WHERE trophy_checked_at IS NULL AND title_id IN (SELECT value FROM json_each(?))")
		.bind(JSON.stringify([...new Set(titleIds)]))
		.all<{ title_id: string }>();
	const order = new Map(titleIds.map((id, i) => [id, i]));
	return results.map((r) => r.title_id).sort((a, b) => order.get(a)! - order.get(b)!);
}

/** Store lookup results. Titles with no trophy list are marked checked so we never ask again. */
export async function saveLinks(checked: string[], found: Map<string, string[]>) {
	if (!checked.length) return;
	const d = await db();
	const t = now();
	// COALESCE: a lookup that found nothing never erases a link an earlier lookup did find. The
	// lookup is per player, so "nothing" can also mean this player has no trophies in the title.
	await d.batch(
		checked.map((tid) =>
			d.prepare("UPDATE title_map SET np_communication_id = COALESCE(?, np_communication_id), trophy_checked_at = ? WHERE title_id = ?").bind(found.get(tid)?.join(",") ?? null, t, tid),
		),
	);
}

/** Accepts "c201511", "201511", "t<titleId>" or any title ID like "CUSA02557_00". */
export async function resolveGameId(input: string): Promise<string | null> {
	const s = safeDecode(input).trim().toUpperCase();
	if (/^C\d{1,12}$/.test(s)) return `c${s.slice(1)}`;
	if (/^\d{1,12}$/.test(s)) return `c${s}`;
	if (/^T[A-Z]{4}\d{5}_\d{2}$/.test(s)) return `t${s.slice(1)}`;
	if (TITLE_ID_RE.test(s)) {
		const row = await (await db()).prepare("SELECT game_id FROM title_map WHERE title_id = ?").bind(s).first<{ game_id: string }>();
		return row?.game_id ?? null;
	}
	return null;
}

const platformOfTitle = (id: string) => (id.startsWith("PPSA") ? "PS5" : id.startsWith("CUSA") ? "PS4" : "other");

export async function getGame(gameId: string) {
	const d = await db();
	// both reads in one round trip
	const [game, titles] = await d.batch([
		d.prepare("SELECT game_id, concept_id, name, image_url, first_seen FROM games WHERE game_id = ?").bind(gameId),
		d.prepare("SELECT title_id, np_communication_id FROM title_map WHERE game_id = ? ORDER BY title_id").bind(gameId),
	]);
	const g = (game!.results as { game_id: string; concept_id: number | null; name: string; image_url: string | null; first_seen: number }[])[0];
	if (!g) return null;
	const results = titles!.results as { title_id: string; np_communication_id: string | null }[];
	return {
		gameId: g.game_id,
		conceptId: g.concept_id,
		name: g.name,
		imageUrl: g.image_url,
		platforms: [...new Set(results.map((r) => platformOfTitle(r.title_id)))].sort(),
		titleIds: results.map((r) => ({ titleId: r.title_id, platform: platformOfTitle(r.title_id), trophyLists: r.np_communication_id?.split(",") ?? [] })),
		firstSeen: new Date(g.first_seen).toISOString(),
	};
}
