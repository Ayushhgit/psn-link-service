import { cleanGameName, type PlayedGame, type Presence, type TrophyCounts, type TrophySummary, type TrophyTitle } from "../../src/psn/client.ts";

/**
 * Precomputed read models. Built once per Sony fetch (inside the Durable Object),
 * stored separately, so a profile request reads a few KB instead of a 100 KB blob
 * and does no sorting.
 *
 * Game identity: Sony gives every regional and platform version of a game its own
 * title ID (CUSA… / PPSA…), but groups them under one "concept". Verified live: all
 * regional IDs and the PS4 + PS5 versions share a concept. So a game's stable ID is
 * `c<conceptId>` (fallback `t<titleId>` if Sony ever omits the concept), and a
 * player's versions of one game are merged into a single card.
 */

export interface StatsBundle {
	accountId: string;
	onlineId: string;
	avatarUrl: string | null;
	isPlus: boolean;
	trophies: TrophySummary | null;
	trophyTitles: TrophyTitle[] | null;
	games: PlayedGame[] | null;
	gamesComplete: boolean;
	presence: Presence | null;
	hidden: { games: boolean; trophies: boolean; presence: boolean };
	fetchedAt: string;
}

/** title ID -> trophy list IDs (npCommunicationId), learned from Sony and stored globally */
export type TrophyLinks = Map<string, string[]>;

export interface GameVersion {
	titleId: string;
	platform: string;
	isGame: boolean;
	hours: number;
	playCount: number;
	lastPlayed: string | null;
}

export interface GameTrophyList {
	npCommunicationId: string;
	name: string;
	platform: string | null;
	progress: number;
	earned: TrophyCounts;
	defined: TrophyCounts | null;
}

export interface GameCard {
	/** stable across regions and PS4/PS5: "c<conceptId>", or "t<titleId>" if Sony gave no concept */
	gameId: string;
	conceptId: number | null;
	/** the version this player played most */
	titleId: string;
	name: string;
	imageUrl: string | null;
	/** platform of the most-played version */
	platform: string;
	/** every platform this player played the game on */
	platforms: string[];
	isGame: boolean;
	/** summed over all versions */
	hours: number;
	playCount: number;
	firstPlayed: string | null;
	lastPlayed: string | null;
	/** one entry per title ID played, most played first */
	versions: GameVersion[];
	/** linked trophy lists (empty until linked; linking runs in the background) */
	trophyLists: GameTrophyList[];
}

export type TrophyListView = TrophyTitle & { gameId: string | null };

export interface Views {
	card: ReturnType<typeof profileCard>;
	/** every game incl. apps, merged per gameId, pre-sorted by playtime */
	games: { hidden: boolean; complete: boolean; items: GameCard[] };
	trophies: { hidden: boolean; summary: ReturnType<typeof trophySummary>; items: TrophyListView[] };
	presence: { hidden: boolean; presence: Presence | null };
	fetchedAt: string;
}

export const hours = (s: number) => Math.round((s / 3600) * 10) / 10;
export const gameIdOf = (g: Pick<PlayedGame, "conceptId" | "titleId">) => (g.conceptId ? `c${g.conceptId}` : `t${g.titleId}`);

const ts = (s: string | null) => (s ? Date.parse(s) || 0 : 0);
export const byPlaytime = (a: GameCard, b: GameCard) => b.hours - a.hours || a.name.localeCompare(b.name);
export const byRecent = (a: GameCard, b: GameCard) => ts(b.lastPlayed) - ts(a.lastPlayed);
export const byName = (a: GameCard, b: GameCard) => a.name.localeCompare(b.name);

const PLATFORM_ORDER = ["PS5", "PS4", "PC", "other"];

/** Merge a player's title IDs into one card per game. */
export function mergeGames(games: PlayedGame[], links: TrophyLinks = new Map(), trophyTitles: TrophyTitle[] = []): GameCard[] {
	const byList = new Map(trophyTitles.map((t) => [t.npCommunicationId, t]));
	const groups = new Map<string, PlayedGame[]>();
	for (const g of games) {
		const id = gameIdOf(g);
		groups.set(id, [...(groups.get(id) ?? []), g]);
	}
	const cards: GameCard[] = [];
	for (const [gameId, versions] of groups) {
		versions.sort((a, b) => b.playSeconds - a.playSeconds);
		const main = versions[0]!;
		const seconds = versions.reduce((s, v) => s + v.playSeconds, 0);
		const first = versions.map((v) => v.firstPlayed).filter(Boolean).sort()[0] ?? null;
		const last = versions.map((v) => v.lastPlayed).filter(Boolean).sort().at(-1) ?? null;
		const trophyLists: GameTrophyList[] = [];
		const seen = new Set<string>();
		for (const v of versions)
			for (const np of links.get(v.titleId) ?? []) {
				const t = byList.get(np);
				if (!t || seen.has(np)) continue;
				seen.add(np);
				trophyLists.push({ npCommunicationId: np, name: t.name, platform: t.platform, progress: t.progress, earned: t.earned, defined: t.defined });
			}
		cards.push({
			gameId,
			conceptId: main.conceptId,
			titleId: main.titleId,
			name: cleanGameName(main.conceptName || main.name),
			imageUrl: main.imageUrl,
			platform: main.platform,
			platforms: [...new Set(versions.map((v) => v.platform))].sort((a, b) => PLATFORM_ORDER.indexOf(a) - PLATFORM_ORDER.indexOf(b)),
			isGame: versions.some((v) => v.isGame),
			hours: hours(seconds),
			playCount: versions.reduce((s, v) => s + v.playCount, 0),
			firstPlayed: first,
			lastPlayed: last,
			versions: versions.map((v) => ({ titleId: v.titleId, platform: v.platform, isGame: v.isGame, hours: hours(v.playSeconds), playCount: v.playCount, lastPlayed: v.lastPlayed })),
			trophyLists,
		});
	}
	return cards.sort(byPlaytime);
}

/** Trophy list -> gameId, via the title IDs that list belongs to. */
export function trophyGameIds(games: PlayedGame[], links: TrophyLinks): Map<string, string> {
	const out = new Map<string, string>();
	for (const g of games) for (const np of links.get(g.titleId) ?? []) if (!out.has(np)) out.set(np, gameIdOf(g));
	return out;
}

function trophySummary(t: TrophySummary | null) {
	return t ? { level: t.level, progress: t.progress, tier: t.tier, earned: t.earned, total: t.earned.platinum + t.earned.gold + t.earned.silver + t.earned.bronze } : null;
}

function profileCard(b: StatsBundle, games: GameCard[] | null, trophyLists: TrophyListView[] | null) {
	const real = games?.filter((g) => g.isGame) ?? null;
	const seconds = b.games?.filter((g) => g.isGame).reduce((s, g) => s + g.playSeconds, 0) ?? 0;
	return {
		accountId: b.accountId,
		onlineId: b.onlineId,
		avatarUrl: b.avatarUrl,
		isPlus: b.isPlus,
		trophies: trophySummary(b.trophies),
		games: real
			? {
					/** distinct games: PS4 + PS5 or two regional copies of one game count once */
					total: real.length,
					totalHours: hours(seconds), // from raw seconds, not rounded cards
					/** games per platform played on; a game played on PS4 and PS5 counts in both */
					byPlatform: real.reduce<Record<string, number>>((m, g) => {
						for (const p of g.platforms) m[p] = (m[p] ?? 0) + 1;
						return m;
					}, {}),
					mostPlayed: real.slice(0, 10), // already sorted by playtime
					recentlyPlayed: [...real].sort(byRecent).slice(0, 10),
					complete: b.gamesComplete,
				}
			: null,
		recentTrophyLists: trophyLists?.slice(0, 5) ?? null,
		presence: b.presence,
		hidden: b.hidden,
	};
}

export function buildViews(b: StatsBundle, links: TrophyLinks = new Map()): Views {
	const games = b.games ? mergeGames(b.games, links, b.trophyTitles ?? []) : null;
	const listGame = b.games ? trophyGameIds(b.games, links) : new Map<string, string>();
	const trophyItems: TrophyListView[] | null = b.trophyTitles?.map((t) => ({ ...t, gameId: listGame.get(t.npCommunicationId) ?? null })) ?? null;
	return {
		card: profileCard(b, games, trophyItems),
		games: { hidden: !b.games, complete: b.gamesComplete, items: games ?? [] },
		trophies: { hidden: !b.trophyTitles, summary: trophySummary(b.trophies), items: trophyItems ?? [] },
		presence: { hidden: b.hidden.presence, presence: b.presence },
		fetchedAt: b.fetchedAt,
	};
}
