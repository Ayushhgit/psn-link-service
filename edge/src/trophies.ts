import type { TrophyCounts, TrophyListDefs, TrophyType, UserTrophyList } from "../../src/psn/client.ts";
import type { TrophyListView } from "./views.ts";

/**
 * One player's trophies for one trophy list, shaped like the PS App's trophy screen.
 *
 * Two Sony sources are joined on trophyId:
 *  - definitions (names, details, icons, groups): the same for every player, cached globally
 *  - the player's state (earned, when, progress, rarity): cached per player, refetched only
 *    when the list's lastUpdated changes (verified live: the per-trophy reply's
 *    lastUpdatedDateTime equals the trophyTitles entry's), or after a day for rarity drift
 *
 * Verified live: Sony returns the real name and description of hidden trophies. The PS App
 * masks unearned hidden trophies, so we do too unless the caller asks for spoilers.
 */

export type RarityGrade = "ultra_rare" | "very_rare" | "rare" | "common";
const GRADES: Record<number, RarityGrade> = { 0: "ultra_rare", 1: "very_rare", 2: "rare", 3: "common" };

export interface TrophyOut {
	trophyId: number;
	groupId: string;
	type: TrophyType | null;
	/** null when hidden and not yet earned (unless spoilers=1) */
	name: string | null;
	detail: string | null;
	iconUrl: string | null;
	hidden: boolean;
	earned: boolean;
	earnedAt: string | null;
	rarity: { earnedRate: number | null; grade: RarityGrade | null };
	/** progress trophies only (PS5) */
	progress: { current: number | null; target: number | null; rate: number | null; updatedAt: string | null } | null;
}

export interface GameTrophyListOut {
	npCommunicationId: string;
	npServiceName: string;
	gameId: string | null;
	name: string;
	iconUrl: string | null;
	platform: string | null;
	progress: number;
	earned: TrophyCounts;
	defined: TrophyCounts;
	lastUpdated: string | null;
	groups: { groupId: string; name: string; iconUrl: string | null; defined: TrophyCounts; earned: TrophyCounts }[];
	trophies: TrophyOut[];
}

const zero = (): TrophyCounts => ({ platinum: 0, gold: 0, silver: 0, bronze: 0 });

export function buildGameTrophies(list: TrophyListView, defs: TrophyListDefs | null, user: UserTrophyList, opts: { spoilers: boolean }): GameTrophyListOut {
	const byId = new Map((defs?.trophies ?? []).map((t) => [t.trophyId, t]));
	const groupEarned = new Map<string, TrophyCounts>();
	const earned = zero();
	const defined = zero();

	const trophies: TrophyOut[] = [...user.trophies]
		.sort((a, b) => a.trophyId - b.trophyId)
		.map((u) => {
			const d = byId.get(u.trophyId);
			const groupId = d?.groupId ?? "default";
			const type = d?.type ?? null;
			const hidden = d?.hidden ?? false;
			const reveal = !hidden || u.earned || opts.spoilers;
			if (type) {
				defined[type]++;
				if (u.earned) {
					earned[type]++;
					const g = groupEarned.get(groupId) ?? zero();
					g[type]++;
					groupEarned.set(groupId, g);
				}
			}
			const isProgress = d?.progressTarget != null || u.progress != null;
			return {
				trophyId: u.trophyId,
				groupId,
				type,
				name: reveal ? (d?.name ?? null) : null,
				detail: reveal ? (d?.detail ?? null) : null,
				iconUrl: reveal ? (d?.iconUrl ?? null) : null,
				hidden,
				earned: u.earned,
				earnedAt: u.earned ? u.earnedAt : null,
				rarity: { earnedRate: u.earnedRate, grade: u.rare === null ? null : (GRADES[u.rare] ?? null) },
				progress: isProgress ? { current: u.progress, target: d?.progressTarget ?? null, rate: u.progressRate, updatedAt: u.progressedAt } : null,
			};
		});

	const groups = (defs?.groups.length ? defs.groups : [{ groupId: "default", name: list.name, iconUrl: list.iconUrl, defined: list.defined ?? defined }]).map((g) => ({
		groupId: g.groupId,
		name: g.name,
		iconUrl: g.iconUrl,
		defined: g.defined,
		earned: groupEarned.get(g.groupId) ?? zero(),
	}));

	return {
		npCommunicationId: list.npCommunicationId,
		npServiceName: user.npServiceName,
		gameId: list.gameId,
		name: list.name,
		iconUrl: list.iconUrl,
		platform: list.platform,
		progress: list.progress,
		// counted from the per-trophy reply: fresher than the cached list summary
		earned,
		defined,
		lastUpdated: user.lastUpdated ?? list.lastUpdated,
		groups,
		trophies,
	};
}

/** The cached player state is usable if the list hasn't changed since and rarity is under a day old. */
export function userListFresh(cached: { value: UserTrophyList; fetchedAt: number } | null, list: Pick<TrophyListView, "lastUpdated">, now: number, maxAgeMs: number): boolean {
	if (!cached) return false;
	if (now - cached.fetchedAt > maxAgeMs) return false;
	if (!list.lastUpdated || !cached.value.lastUpdated) return true;
	return Date.parse(cached.value.lastUpdated) >= Date.parse(list.lastUpdated);
}
