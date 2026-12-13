import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { buildViews, gameIdOf, mergeGames, type StatsBundle } from "../edge/src/views.ts";
import { cleanGameName, HttpPsnClient } from "../src/psn/client.js";
import type { FetchLike } from "../src/psn/http.js";
import { FakeAuth, game, NPSSO_A, resetDb, sharedDb, testContainer, title } from "./helpers.js";

// Shapes below mirror what Sony returned live on 2026-12-03 for a real account (Fallout 4, GTA V, Hogwarts Legacy).

const FALLOUT_PS4 = game(1, { titleId: "CUSA02557_00", name: "Fallout 4", platform: "PS4", category: "ps4_game", playSeconds: 754 * 3600, playCount: 300, conceptId: 201511, conceptName: "Fallout 4", conceptTitleIds: ["CUSA02557_00", "PPSA09016_00", "CUSA03450_00"], lastPlayed: "2023-05-01T00:00:00Z", firstPlayed: "2015-11-10T00:00:00Z" });
const FALLOUT_PS5 = game(2, { titleId: "PPSA09016_00", name: "Fallout 4", platform: "PS5", category: "ps5_native_game", playSeconds: 280 * 3600, playCount: 50, conceptId: 201511, conceptName: "Fallout 4", conceptTitleIds: ["CUSA02557_00", "PPSA09016_00", "CUSA03450_00"], lastPlayed: "2025-01-02T00:00:00Z", firstPlayed: "2024-04-25T00:00:00Z" });
// same game bought in another region (different title ID, same concept)
const FALLOUT_EU = game(3, { titleId: "CUSA03450_00", name: "Fallout 4", platform: "PS4", playSeconds: 10 * 3600, conceptId: 201511, conceptName: "Fallout 4" });
const GTA_PS5 = game(4, { titleId: "PPSA03420_00", platform: "PS5", name: "Grand Theft Auto V (PlayStation®5)", conceptId: 201930, conceptName: "Grand Theft Auto V (PlayStation®5)" });
const NO_CONCEPT = game(5, { titleId: "CUSA99999_00", name: "Old Delisted Game", conceptId: null, conceptName: null, conceptTitleIds: [] });

describe("game identity across regions and platforms", () => {
	test("gameId uses the concept, falls back to the title ID", () => {
		assert.equal(gameIdOf(FALLOUT_PS4), "c201511");
		assert.equal(gameIdOf(FALLOUT_EU), "c201511", "another region's title ID maps to the same game");
		assert.equal(gameIdOf(NO_CONCEPT), "tCUSA99999_00");
	});

	test("one player's PS4 + PS5 versions merge into one game with summed hours", () => {
		const [fallout] = mergeGames([FALLOUT_PS4, FALLOUT_PS5]);
		assert.equal(fallout!.gameId, "c201511");
		assert.equal(fallout!.hours, 1034);
		assert.equal(fallout!.playCount, 350);
		assert.deepEqual(fallout!.platforms, ["PS5", "PS4"]);
		assert.equal(fallout!.titleId, "CUSA02557_00", "most-played version is the headline");
		assert.equal(fallout!.firstPlayed, "2015-11-10T00:00:00Z");
		assert.equal(fallout!.lastPlayed, "2025-01-02T00:00:00Z");
		assert.deepEqual(fallout!.versions.map((v) => v.titleId), ["CUSA02557_00", "PPSA09016_00"]);
	});

	test("games without a concept are never merged by name", () => {
		const twin = { ...NO_CONCEPT, titleId: "CUSA88888_00" };
		assert.equal(mergeGames([NO_CONCEPT, twin]).length, 2);
	});

	test("platform tags are cleaned from display names", () => {
		assert.equal(mergeGames([GTA_PS5])[0]!.name, "Grand Theft Auto V");
		assert.equal(cleanGameName("Marvel's Spider-Man 2 (PS5)"), "Marvel's Spider-Man 2");
		assert.equal(cleanGameName("ASTRO BOT™"), "ASTRO BOT");
		assert.equal(cleanGameName("Ratchet & Clank: Rift Apart"), "Ratchet & Clank: Rift Apart");
		assert.equal(cleanGameName("(PS5)"), "(PS5)", "never returns an empty name");
	});

	test("profile card counts a cross-gen game once, but under both platforms", () => {
		const bundle: StatsBundle = {
			accountId: "1", onlineId: "P", avatarUrl: null, isPlus: false, trophies: null, trophyTitles: null,
			games: [FALLOUT_PS4, FALLOUT_PS5, GTA_PS5], gamesComplete: true, presence: null,
			hidden: { games: false, trophies: true, presence: true }, fetchedAt: "2026-12-03T00:00:00Z",
		};
		const card = buildViews(bundle).card;
		assert.equal(card.games!.total, 2);
		assert.deepEqual(card.games!.byPlatform, { PS4: 1, PS5: 2 });
		assert.equal(card.games!.mostPlayed[0]!.hours, 1034);
	});

	test("trophy lists attach to the right game through title IDs", () => {
		const lists = [title(1, { npCommunicationId: "NPWR10000_00", name: "Fallout 4 Trophies", progress: 62 }), title(2, { npCommunicationId: "NPWR99999_00", name: "Unlinked" })];
		const links = new Map([["CUSA02557_00", ["NPWR10000_00"]]]);
		const v = buildViews(
			{
				accountId: "1", onlineId: "P", avatarUrl: null, isPlus: false, trophies: null, trophyTitles: lists,
				games: [FALLOUT_PS4, FALLOUT_PS5], gamesComplete: true, presence: null,
				hidden: { games: false, trophies: false, presence: true }, fetchedAt: "2026-12-03T00:00:00Z",
			},
			links,
		);
		assert.equal(v.games.items[0]!.trophyLists[0]!.progress, 62);
		assert.equal(v.trophies.items.find((t) => t.npCommunicationId === "NPWR10000_00")!.gameId, "c201511");
		assert.equal(v.trophies.items.find((t) => t.npCommunicationId === "NPWR99999_00")!.gameId, null);
	});

	test("two players in different regions end up on the same gameId", () => {
		const me = mergeGames([FALLOUT_PS4]);
		const friendInAnotherRegion = mergeGames([FALLOUT_EU]);
		assert.equal(me[0]!.gameId, friendInAnotherRegion[0]!.gameId);
	});
});

describe("HttpPsnClient: concept + trophy-list parsing", () => {
	beforeEach(async () => resetDb(await sharedDb()));

	async function client(f: FetchLike) {
		const c = await testContainer({}, { auth: new FakeAuth(), sleep: async () => undefined });
		await c.pool.addAccount("a", NPSSO_A);
		return new HttpPsnClient(c.pool, 2000, f);
	}

	test("reads concept from the game list; tolerates a broken or missing concept", async () => {
		const cl = await client(async () =>
			new Response(
				JSON.stringify({
					titles: [
						{ titleId: "PPSA01593_00", name: "Hogwarts Legacy", category: "ps5_native_game", playCount: 5, playDuration: "PT150H", concept: { id: 232447, name: "Hogwarts Legacy", titleIds: ["CUSA12824_00", "PPSA01603_00", "PPSA01593_00"] } },
						{ titleId: "CUSA00001_00", name: "Odd", category: "unknown", playCount: 1, playDuration: "PT1H", concept: { id: "not-a-number", titleIds: "nope" } },
						{ titleId: "CUSA00002_00", name: "None", category: "unknown", playCount: 1, playDuration: "PT1H" },
					],
					totalItemCount: 3,
				}),
			),
		);
		const p = await cl.getPlayedGames("123", 0, 200);
		assert.equal(p.items[0]!.conceptId, 232447);
		assert.deepEqual(p.items[0]!.conceptTitleIds, ["CUSA12824_00", "PPSA01603_00", "PPSA01593_00"]);
		assert.equal(p.items[1]!.conceptId, null, "garbage concept is ignored, not fatal");
		assert.equal(p.items[2]!.conceptId, null);
	});

	test("trophy lists by title ID: parses, enforces Sony's 5-ID limit before calling", async () => {
		let calls = 0;
		const cl = await client(async (u) => {
			calls++;
			assert.match(u, /titles\/trophyTitles\?npTitleIds=CUSA15322_00,PPSA03420_00$/);
			return new Response(
				JSON.stringify({
					titles: [
						{ npTitleId: "CUSA15322_00", trophyTitles: [{ npServiceName: "trophy", npCommunicationId: "NPWR17743_00", trophyTitleName: "Sid Meier's Civilization VI", progress: 48, earnedTrophies: { bronze: 30, silver: 10, gold: 3, platinum: 0 } }] },
						{ npTitleId: "PPSA03420_00", trophyTitles: [] },
					],
				}),
			);
		});
		const links = await cl.getTrophyListsForTitles("123", ["CUSA15322_00", "PPSA03420_00"]);
		assert.deepEqual(links.map((l) => [l.titleId, l.npCommunicationId, l.progress]), [["CUSA15322_00", "NPWR17743_00", 48]]);
		await assert.rejects(cl.getTrophyListsForTitles("123", ["CUSA00001_00", "CUSA00002_00", "CUSA00003_00", "CUSA00004_00", "CUSA00005_00", "CUSA00006_00"]));
		await assert.rejects(cl.getTrophyListsForTitles("123", ["../etc"]));
		assert.equal(calls, 1, "invalid input never reaches Sony");
	});
});
