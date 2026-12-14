import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Lru } from "../edge/src/lru.ts";
import { Grant, KeyQuota, Scheduler } from "../edge/src/scheduler.ts";
import { buildViews, type StatsBundle } from "../edge/src/views.ts";
import { game, title } from "./helpers.js";

const opts = { ratePerSec: 1, burst: 10, reserve: 4, interactiveMaxWaitMs: 5_000 };

describe("scheduler: lanes, pool, failover", () => {
	test("background never eats the interactive reserve", () => {
		const s = new Scheduler(opts);
		s.upsert("a", 0);
		let bg = 0;
		while (s.decide("background", 0).kind === "go") bg++;
		assert.equal(bg, 10 - 4 - 1 + 1, "background stops once only the reserve is left");
		assert.equal(s.decide("background", 0).kind, "reject", "background never waits");
		let fg = 0;
		while (s.decide("interactive", 0).kind === "go") fg++;
		assert.equal(fg, 4, "interactive still has the reserve");
		const d = s.decide("interactive", 0);
		assert.equal(d.kind, "wait", "interactive waits for refill when the wait is short");
	});

	test("long waits are rejected with a retry hint instead of hanging", () => {
		const s = new Scheduler({ ...opts, ratePerSec: 0.01 });
		s.upsert("a", 0);
		for (let i = 0; i < 10; i++) s.decide("interactive", 0);
		const d = s.decide("interactive", 0);
		assert.ok(d.kind === "reject" && d.reason === "busy" && (d.retryAfterMs ?? 0) > 5_000);
	});

	test("pool spreads load and fails over on cooldown and dead accounts", () => {
		const s = new Scheduler(opts);
		s.upsert("a", 0);
		s.upsert("b", 0);
		const used = new Set<string>();
		for (let i = 0; i < 4; i++) {
			const d = s.decide("interactive", 0);
			if (d.kind === "go") used.add(d.accountId);
		}
		assert.deepEqual([...used].sort(), ["a", "b"], "picks the account with most budget");
		s.cooldown("a", 60_000);
		for (let i = 0; i < 5; i++) {
			const d = s.decide("interactive", 1);
			assert.ok(d.kind === "go" && d.accountId === "b");
		}
		s.kill("b", "npsso rejected");
		const d = s.decide("interactive", 2);
		assert.ok(d.kind === "reject" && d.reason === "rate_limited", "only a cooling account left");
		s.kill("a", "npsso rejected");
		const e = s.decide("interactive", 3);
		assert.ok(e.kind === "reject" && e.reason === "unavailable");
		s.revive("a");
		assert.equal(s.decide("interactive", 4).kind, "go");
	});

	test("budget doubles with two accounts", () => {
		const one = new Scheduler(opts);
		one.upsert("a", 0);
		const two = new Scheduler(opts);
		two.upsert("a", 0);
		two.upsert("b", 0);
		const count = (s: Scheduler) => {
			let n = 0;
			while (s.decide("interactive", 0).kind === "go") n++;
			return n;
		};
		assert.equal(count(two), 2 * count(one));
	});
});

describe("scheduler: a background job is admitted whole or not at all", () => {
	test("takes every slot when the spare budget covers the job, and leaves the reserve", () => {
		const s = new Scheduler(opts);
		s.upsert("a", 0);
		assert.deepEqual(s.reserveBackground(6, 0), ["a", "a", "a", "a", "a", "a"]);
		assert.equal(s.accounts.get("a")!.tokens, 4, "exactly the reserve is left");
		assert.equal(s.accounts.get("a")!.requests, 6);
		assert.equal(s.reserveBackground(1, 0), null, "nothing spare any more");
		let fg = 0;
		while (s.decide("interactive", 0).kind === "go") fg++;
		assert.equal(fg, 4, "interactive still has the reserve");
	});

	test("takes nothing when the job doesn't fit", () => {
		const s = new Scheduler(opts);
		const a = s.upsert("a", 0);
		a.tokens = 7; // 3 above the reserve
		assert.equal(s.reserveBackground(5, 0), null);
		assert.equal(a.tokens, 7, "no slot was spent on a job that can't finish");
		assert.equal(a.requests, 0);
		assert.equal(s.reserveBackground(3, 0)?.length, 3, "a job that fits is still admitted");
	});

	test("call-by-call admission would have sent part of the job to Sony for nothing", () => {
		const s = new Scheduler(opts);
		s.upsert("a", 0).tokens = 7;
		let sent = 0;
		for (let i = 0; i < 5; i++) if (s.decide("background", 0).kind === "go") sent++;
		assert.equal(sent, 3, "3 of 5 calls go out, the other 2 are refused and the fetch fails");
	});

	test("spreads a job over the pool and skips accounts that are down", () => {
		const s = new Scheduler(opts);
		s.upsert("a", 0);
		s.upsert("b", 0);
		const slots = s.reserveBackground(12, 0)!;
		assert.deepEqual([slots.filter((id) => id === "a").length, slots.filter((id) => id === "b").length], [6, 6]);
		assert.equal(s.reserveBackground(1, 0), null);

		const t = new Scheduler(opts);
		t.upsert("a", 0);
		t.upsert("b", 0);
		t.upsert("c", 0);
		t.cooldown("a", 60_000);
		t.kill("b", "npsso rejected");
		assert.deepEqual(new Set(t.reserveBackground(6, 0)), new Set(["c"]));
		assert.equal(t.reserveBackground(1, 0), null, "cooling and dead accounts lend nothing");
	});

	test("unused slots go back, never above the burst", () => {
		const s = new Scheduler(opts);
		const a = s.upsert("a", 0);
		const slots = s.reserveBackground(6, 0)!;
		for (const id of slots.slice(0, 2)) s.release(id);
		assert.equal(a.tokens, 6);
		assert.equal(a.requests, 4);
		for (let i = 0; i < 20; i++) s.release("a");
		assert.equal(a.tokens, 10, "capped at the burst");
		assert.equal(a.requests, 0);
		s.release("gone"); // an account removed meanwhile: nothing to hand back to
	});

	test("a grant hands out its prepaid slots, counts every request, and returns what's left", () => {
		const g = new Grant(["a", "b"]);
		assert.deepEqual([g.take(), g.take()].sort(), ["a", "b"]);
		assert.equal(g.take(), undefined, "past the prepaid slots the request is admitted on its own");
		assert.equal(g.used, 3);
		assert.deepEqual(g.rest(), []);
		const unused = new Grant(["a", "a", "a"]);
		unused.take();
		assert.deepEqual(unused.rest(), ["a", "a"]);
		assert.deepEqual(unused.rest(), [], "handed back once");
		assert.equal(new Grant().take(), undefined, "an interactive fetch prepays nothing and is only counted");
	});

	test("capacity is what full buckets hold above the reserve, on usable accounts only", () => {
		const s = new Scheduler(opts); // burst 10, reserve 4
		assert.equal(s.backgroundCapacity(0), 0, "no accounts");
		s.upsert("a", 0);
		s.upsert("b", 0);
		assert.equal(s.backgroundCapacity(0), 12);
		assert.equal(s.reserveBackground(12, 0)?.length, 12, "a job of exactly that size is admitted on full buckets");
		assert.equal(s.backgroundCapacity(0), 12, "capacity is about the pool, not what is left right now");
		s.cooldown("a", 60_000);
		assert.equal(s.backgroundCapacity(1), 6);
		s.kill("b", "npsso rejected");
		assert.equal(s.backgroundCapacity(1), 0);
		assert.deepEqual(s.reserveBackground(0, 1), [], "nothing to prepay: the requests are then admitted, or refused, one by one");
	});

	test("refills before deciding, so a job waits out a short dry spell", () => {
		const s = new Scheduler(opts); // 1 token / s
		s.upsert("a", 0);
		assert.ok(s.reserveBackground(6, 0));
		assert.equal(s.reserveBackground(3, 2_000), null, "2 s later: only 2 spare");
		assert.equal(s.reserveBackground(3, 3_000)?.length, 3);
	});
});

describe("per-key fair use", () => {
	test("sliding window per key, independent keys", () => {
		const q = new KeyQuota(3, 1000);
		assert.equal(q.take("k1", 0), null);
		assert.equal(q.take("k1", 100), null);
		assert.equal(q.take("k1", 200), null);
		assert.equal(q.take("k1", 300), 700, "retry when the oldest hit leaves the window");
		assert.equal(q.take("k2", 300), null, "other keys unaffected");
		assert.equal(q.take("k1", 1001), null, "window slides");
	});
});

describe("L1 cache", () => {
	test("expiry and LRU eviction", () => {
		const l = new Lru<number>(2);
		l.set("a", 1, 100, 0);
		l.set("b", 2, 100, 0);
		assert.equal(l.get("a", 50), 1); // a is now most recent
		l.set("c", 3, 100, 50); // evicts b
		assert.equal(l.get("b", 50), undefined);
		assert.equal(l.get("a", 99), 1);
		assert.equal(l.get("a", 151), undefined, "expired");
	});
});

describe("precomputed views", () => {
	const bundle: StatsBundle = {
		accountId: "1",
		onlineId: "P1",
		avatarUrl: null,
		isPlus: false,
		trophies: { level: 10, progress: 5, tier: 1, earned: { platinum: 1, gold: 2, silver: 3, bronze: 4 } },
		trophyTitles: [title(1), title(2)],
		games: [game(1), game(3), game(2), game(900, { name: "Netflix", conceptName: "Netflix", isGame: false, category: "ps4_videoservice_web_app", playSeconds: 999 * 3600 })],
		gamesComplete: true,
		presence: null,
		hidden: { games: false, trophies: false, presence: true },
		fetchedAt: "2026-12-03T00:00:00.000Z",
	};

	test("card excludes apps, totals and orders correctly", () => {
		const v = buildViews(bundle);
		assert.equal(v.card.games!.total, 3);
		assert.equal(v.card.games!.totalHours, 6);
		assert.deepEqual(v.card.games!.mostPlayed.map((g) => g.name), ["Game 3", "Game 2", "Game 1"]);
		assert.equal(v.card.trophies!.total, 10);
	});

	test("games view keeps apps (flagged) for include=apps, pre-sorted by playtime", () => {
		const v = buildViews(bundle);
		assert.equal(v.games.items.length, 4);
		assert.equal(v.games.items[0]!.name, "Netflix");
		assert.equal(v.games.items[0]!.isGame, false);
	});

	test("the card is a fraction of the full data", () => {
		const big = { ...bundle, games: Array.from({ length: 400 }, (_, i) => game(i + 1)) };
		const v = buildViews(big);
		assert.ok(JSON.stringify(v.card).length * 5 < JSON.stringify(v.games).length, "profile reads stay small");
	});
});

test("totalHours sums raw seconds, not rounded per-game hours", () => {
	const g = (i: number) => game(i, { playSeconds: 3600 + 179 }); // 1.05 h each, rounds to 1 h
	const v = buildViews({
		accountId: "1", onlineId: "P", avatarUrl: null, isPlus: false, trophies: null, trophyTitles: null,
		games: Array.from({ length: 20 }, (_, i) => g(i + 1)), gamesComplete: true, presence: null,
		hidden: { games: false, trophies: true, presence: true }, fetchedAt: "2026-12-03T00:00:00Z",
	});
	assert.equal(v.card.games!.totalHours, 21); // 20 × 3779 s = 20.99 h, not 20 × 1.0
});
