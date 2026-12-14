import { DurableObject } from "cloudflare:workers";
import { createPsnApiAuthProvider, type PsnTokens } from "../../src/psn/auth.ts";
import type { CallOptions, TokenCaller } from "../../src/psn/caller.ts";
import { HttpPsnClient, type PlayedGame, type Presence, type TrophyListDefs, type TrophyTitle, type UserTrophyList } from "../../src/psn/client.ts";
import { PsnError, type PsnErrorKind } from "../../src/psn/errors.ts";
import { Grant, KeyQuota, Scheduler, type Lane } from "./scheduler.ts";
import { writeViews } from "./cache.ts";
import { loadLinks, recordCatalog, saveLinks, uncheckedTitles } from "./catalog.ts";
import { buildViews, type StatsBundle, type TrophyLinks, type Views } from "./views.ts";

/**
 * PsnGateway: the ONLY component that talks to Sony (one instance, id "main").
 *
 * Why one instance: Sony's limit is per service account, so pacing has to be
 * global. Everything else (caching, auth, shaping) happens in the Worker; only
 * cache misses and background refreshes reach this object.
 *
 * What it does:
 *  - Account pool: N service accounts (PSN_NPSSO comma-separated + ones added via
 *    the admin API). Each has a token bucket; 429 cools one down, a rejected npsso
 *    parks it; the others carry on.
 *  - Lanes: interactive calls may use the whole budget; background refreshes only
 *    use tokens above a reserve and never wait.
 *  - Coalescing: concurrent lookups of the same player share one Sony fetch.
 *  - Fair use: each API key gets a sliding-window quota of cold lookups.
 *  - Heavy work (paging, schema validation, view building) runs here, keeping the
 *    Worker far below the free plan's 10 ms CPU limit.
 */

const RATE_PER_SEC = 280 / 900; // ~300 / 15 min per account, verified budget, with margin
const BURST = 20;
const RESERVE = 6; // tokens per account kept for interactive traffic
const INTERACTIVE_MAX_WAIT_MS = 15_000;
const TIMEOUT_MS = 15_000;
const GAMES_PAGE = 200;
const GAMES_MAX_PAGES = 10; // 2000 titles
const TITLES_PAGE = 800;
const TITLES_MAX_PAGES = 3;
const TROPHY_LINK_TITLES_PER_FETCH = 20; // = 4 Sony calls, background lane only
/** Sony calls a player fetch is assumed to need until one has been counted: the five reads plus one extra page. */
const DEFAULT_FETCH_COST = 6;

/** How long an account ID that Sony doesn't know is answered without asking again: as long as an unknown online ID. */
const UNKNOWN_ACCOUNT_MS = 10 * 60_000;

export type Result<T> = { ok: true; data: T } | { ok: false; error: { kind: PsnErrorKind; message: string; retryAfterMs?: number } };
export interface LookupOptions {
	lane: Lane;
	/** hashed API key id, for the fair-use quota (interactive only) */
	keyId?: string;
	/** fetch from Sony even if this player was fetched moments ago (the stored copy turned out to be unreadable) */
	force?: boolean;
}
/** The views a player fetch produces, other than presence (which has its own, shorter-lived fetch). */
export type StatsView = "card" | "games" | "trophies";
/** One view of a player; or `storedAt` alone when it was fetched moments ago and is in D1 for the caller to read. */
export type ViewAnswer = { value: Views[StatsView]; fetchedAt: number } | { storedAt: number };

/**
 * A failed lookup can still carry `defs`: the list's definitions were fetched alongside the
 * player's trophies, and are the same for every player, so the caller should keep them.
 */
export type GameTrophiesResult = Result<{ user: UserTrophyList; defs: TrophyListDefs | null }> & { defs?: TrophyListDefs };

interface StoredTokens {
	access: string;
	accessExp: number;
	refresh: string;
	refreshExp: number;
}
interface Account {
	id: string;
	npsso: string;
	source: "secret" | "admin";
	tokens?: StoredTokens;
	refreshing?: Promise<string>;
	lastError?: { kind: string; message: string; at: string };
}

/** A player fetched this recently is not fetched again: the stored copy is as fresh as `fresh=1` promises. */
const RECENT_FETCH_MS = 60_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const asPsn = (e: unknown) => (e instanceof PsnError ? e : new PsnError("unknown", (e as Error)?.message ?? String(e)));
const errResult = (e: unknown): Result<never> => {
	const err = asPsn(e);
	return { ok: false, error: { kind: err.kind, message: err.message, retryAfterMs: err.details.retryAfterMs } };
};
async function settle<T>(p: Promise<T>): Promise<Result<T>> {
	try {
		return { ok: true, data: await p };
	} catch (e) {
		return errResult(e);
	}
}
async function hiddenOk<T>(p: Promise<T>): Promise<{ v: T | null; hidden: boolean }> {
	try {
		return { v: await p, hidden: false };
	} catch (e) {
		if (e instanceof PsnError && (e.kind === "private" || e.kind === "not_found")) return { v: null, hidden: true };
		throw e;
	}
}
async function accountIdFor(npsso: string) {
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(npsso)));
	return "sa_" + [...d.slice(0, 5)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Wraps the pool so HttpPsnClient can run on a chosen lane. */
class LaneCaller implements TokenCaller {
	constructor(
		private gw: PsnGateway,
		private lane: Lane,
		private grant?: Grant,
	) {}
	call<T>(fn: (token: string) => Promise<T>, o?: CallOptions) {
		return this.gw.runOnPool(fn, this.lane, o, this.grant);
	}
}

export class PsnGateway extends DurableObject<Env> {
	private scheduler = new Scheduler({ ratePerSec: RATE_PER_SEC, burst: BURST, reserve: RESERVE, interactiveMaxWaitMs: INTERACTIVE_MAX_WAIT_MS });
	private quota: KeyQuota;
	private accounts = new Map<string, Account>();
	private slotChain: Promise<unknown> = Promise.resolve();
	private inflight = new Map<string, { lane: Lane; p: Promise<Result<Views>> }>();
	private inflightPresence = new Map<string, Promise<Result<Presence | null>>>();
	private inflightTrophies = new Map<string, Promise<GameTrophiesResult>>();
	private auth = createPsnApiAuthProvider(TIMEOUT_MS);
	private clients = { interactive: new HttpPsnClient(new LaneCaller(this, "interactive"), TIMEOUT_MS), background: new HttpPsnClient(new LaneCaller(this, "background"), TIMEOUT_MS) };
	private counters = {
		since: new Date().toISOString(),
		psnCalls: {} as Record<string, number>,
		lookups: { interactive: 0, background: 0 },
		coalesced: 0,
		/** lookups answered from a copy stored moments earlier, without calling Sony */
		reused: 0,
		quotaRejected: 0,
		backgroundSkipped: 0,
		trophyLinkCalls: 0,
		titlesLinked: 0,
		gameTrophyFetches: 0,
		trophyDefsFetches: 0,
	};

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.quota = new KeyQuota(Number(env.KEY_COLD_LIMIT_PER_5MIN || 60), 5 * 60_000);
		ctx.blockConcurrencyWhile(() => this.loadAccounts());
	}

	// ------------------------------------------------------------------ accounts

	private async loadAccounts() {
		const fromSecret = (this.env.PSN_NPSSO ?? "").split(",").map((s) => s.trim()).filter(Boolean);
		const fromAdmin = (await this.ctx.storage.get<string[]>("adminNpsso")) ?? [];
		const now = Date.now();
		const seen = new Set<string>();
		for (const [npsso, source] of [...fromSecret.map((n) => [n, "secret"] as const), ...fromAdmin.map((n) => [n, "admin"] as const)]) {
			const id = await accountIdFor(npsso);
			if (seen.has(id)) continue;
			seen.add(id);
			const tokens = (await this.ctx.storage.get<StoredTokens>(`tokens:${id}`)) ?? (seen.size === 1 ? await this.ctx.storage.get<StoredTokens>("tokens") : undefined); // migrate v1 storage
			this.accounts.set(id, { id, npsso, source, tokens });
			const s = this.scheduler.upsert(id, now);
			s.cooldownUntil = (await this.ctx.storage.get<number>(`cooldown:${id}`)) ?? 0;
			s.dead = (await this.ctx.storage.get<string>(`dead:${id}`)) ?? null;
		}
		for (const id of [...this.scheduler.accounts.keys()]) if (!seen.has(id)) this.scheduler.remove(id);
	}

	private async accessToken(acc: Account): Promise<string> {
		if (acc.tokens && acc.tokens.accessExp - Date.now() > 60_000) return acc.tokens.access;
		acc.refreshing ??= (async () => {
			try {
				let t: PsnTokens | undefined;
				if (acc.tokens && acc.tokens.refreshExp - Date.now() > 60_000) {
					try {
						t = await this.auth.fromRefreshToken(acc.tokens.refresh);
					} catch (e) {
						if (e instanceof PsnError && e.kind === "transient") throw e;
					}
				}
				t ??= await this.auth.fromNpsso(acc.npsso); // last resort: Sony revokes npsso that log in too often
				const now = Date.now();
				acc.tokens = { access: t.accessToken, accessExp: now + t.expiresIn * 1000, refresh: t.refreshToken, refreshExp: now + t.refreshTokenExpiresIn * 1000 };
				await this.ctx.storage.put(`tokens:${acc.id}`, acc.tokens);
				acc.lastError = undefined;
				return t.accessToken;
			} catch (e) {
				const err = asPsn(e);
				acc.lastError = { kind: err.kind, message: err.message, at: new Date().toISOString() };
				if (err.kind === "npsso_invalid") {
					this.scheduler.kill(acc.id, err.message);
					await this.ctx.storage.put(`dead:${acc.id}`, err.message);
					console.error("psn service account parked", acc.id, err.message);
				}
				throw err;
			} finally {
				acc.refreshing = undefined;
			}
		})();
		return acc.refreshing;
	}

	/** Pick an account for one request (serialized so bucket math is race-free). */
	private acquire(lane: Lane, grant?: Grant): Promise<Account> {
		// A slot the fetch already paid for: use it unless that account went down since.
		const prepaid = grant?.take();
		if (prepaid) {
			const state = this.scheduler.accounts.get(prepaid);
			const acc = this.accounts.get(prepaid);
			if (acc && state && !state.dead && state.cooldownUntil <= Date.now()) return Promise.resolve(acc);
		}
		const run = async (): Promise<Account> => {
			for (;;) {
				const d = this.scheduler.decide(lane, Date.now());
				if (d.kind === "go") return this.accounts.get(d.accountId)!;
				if (d.kind === "wait") {
					await sleep(d.ms);
					continue;
				}
				throw new PsnError(d.reason, d.message, { retryAfterMs: d.retryAfterMs });
			}
		};
		const p = this.slotChain.then(run, run);
		this.slotChain = p.catch(() => undefined);
		return p;
	}

	/** Run one PSN request with pacing, failover, 401 refresh and 429 cooldown. */
	async runOnPool<T>(fn: (token: string) => Promise<T>, lane: Lane, o: CallOptions = {}, grant?: Grant): Promise<T> {
		const max = o.maxAttempts ?? 3;
		let last: PsnError | undefined;
		for (let attempt = 1; attempt <= max; attempt++) {
			const acc = await this.acquire(lane, grant);
			let token: string;
			try {
				token = await this.accessToken(acc);
			} catch (e) {
				last = asPsn(e);
				if (last.kind === "npsso_invalid" || last.kind === "transient") continue; // try another account
				throw last;
			}
			try {
				const out = await fn(token);
				this.count("ok");
				return out;
			} catch (e) {
				last = asPsn(e);
				this.count(last.kind);
				if (last.kind === "auth") {
					if (acc.tokens) acc.tokens.accessExp = 0;
					continue;
				}
				if (last.kind === "rate_limited") {
					const until = Date.now() + Math.min(last.details.retryAfterMs ?? 15 * 60_000, 6 * 3600_000);
					this.scheduler.cooldown(acc.id, until);
					await this.ctx.storage.put(`cooldown:${acc.id}`, until);
					continue; // another account may still have budget
				}
				if (last.kind === "transient" && attempt < max) {
					await sleep(300 * 2 ** attempt);
					continue;
				}
				throw last;
			}
		}
		throw last ?? new PsnError("unavailable", "PSN call failed");
	}

	private count(kind: string) {
		this.counters.psnCalls[kind] = (this.counters.psnCalls[kind] ?? 0) + 1;
	}

	// ------------------------------------------------------------------ RPC

	async resolve(onlineId: string): Promise<Result<{ accountId: string; onlineId: string }>> {
		return settle(this.clients.interactive.resolveOnlineId(onlineId, { interactive: true }));
	}

	/**
	 * accountId -> until when Sony's "no such account" is taken as read. An online ID that doesn't
	 * exist is remembered by the Worker for 10 minutes; a numeric account ID skipped that, so every
	 * request for one that doesn't exist made the five Sony calls again.
	 */
	private unknownUntil = new Map<string, number>();

	/** Fetch everything for one player and return precomputed views. Coalesced per player. */
	async stats(accountId: string, opts: LookupOptions): Promise<Result<Views>> {
		const unknownUntil = this.unknownUntil.get(accountId);
		if (unknownUntil !== undefined) {
			if (Date.now() < unknownUntil) return { ok: false, error: { kind: "not_found", message: "No PSN account with that ID" } };
			this.unknownUntil.delete(accountId);
		}
		const existing = this.inflight.get(accountId);
		// join an in-flight fetch unless we're interactive and it's a background one that may give up
		if (existing && !(opts.lane === "interactive" && existing.lane === "background")) {
			this.counters.coalesced++;
			return existing.p;
		}
		if (opts.lane === "interactive" && opts.keyId) {
			const retryAfterMs = this.quota.take(opts.keyId, Date.now());
			if (retryAfterMs !== null) {
				this.counters.quotaRejected++;
				return { ok: false, error: { kind: "busy", message: "This API key has used its share of new lookups; try again shortly", retryAfterMs } };
			}
		}
		this.counters.lookups[opts.lane]++;
		const p = settle(this.fetchAdmitted(accountId, opts.lane)).then((r) => {
			if (!r.ok && opts.lane === "background" && (r.error.kind === "busy" || r.error.kind === "rate_limited")) this.counters.backgroundSkipped++;
			return r;
		});
		const entry = { lane: opts.lane, p };
		this.inflight.set(accountId, entry);
		p.finally(() => {
			if (this.inflight.get(accountId) === entry) this.inflight.delete(accountId);
		});
		void p.then((r) => {
			if (r.ok || r.error.kind !== "not_found") return;
			if (this.unknownUntil.size >= 5000) this.unknownUntil.clear();
			this.unknownUntil.set(accountId, Date.now() + UNKNOWN_ACCOUNT_MS);
		});
		return p;
	}

	/** accountId -> Sony calls its last fetch made, so a background refresh knows what to reserve */
	private fetchCost = new Map<string, number>();

	/**
	 * One player fetch with its Sony calls counted. A background fetch first takes every slot it
	 * is expected to need, or is skipped before any call is made: admitted call by call, a fetch
	 * that runs out of spare budget halfway has already spent its first calls for nothing.
	 */
	private async fetchAdmitted(accountId: string, lane: Lane): Promise<Views> {
		let slots: string[] = [];
		if (lane === "background") {
			// A library so large that its fetch needs more than the pool can ever spare prepays what it can.
			const need = Math.min(this.fetchCost.get(accountId) ?? DEFAULT_FETCH_COST, this.scheduler.backgroundCapacity(Date.now()));
			const reserved = this.scheduler.reserveBackground(need, Date.now());
			if (!reserved) throw new PsnError("busy", "No spare budget for background refresh");
			slots = reserved;
		}
		const grant = new Grant(slots);
		let done = false;
		try {
			const views = await this.fetchViews(accountId, lane, new HttpPsnClient(new LaneCaller(this, lane, grant), TIMEOUT_MS));
			done = true;
			return views;
		} finally {
			for (const id of grant.rest()) this.scheduler.release(id);
			// A fetch that failed still shows how many calls it takes at least (a library with more pages than assumed).
			if (this.fetchCost.size >= 5000) this.fetchCost.clear();
			this.fetchCost.set(accountId, done ? grant.used : Math.max(grant.used, this.fetchCost.get(accountId) ?? 0));
		}
	}

	private async fetchViews(accountId: string, lane: Lane, c: HttpPsnClient = this.clients[lane]): Promise<Views> {
		const o = { interactive: lane === "interactive" };
		// The five reads are independent, so they run in parallel: a cold lookup costs about one
		// Sony round trip instead of five. Every call still takes a slot from the scheduler first,
		// so the rate limit is unchanged.
		let complete = true;
		const [profile, summary, titles, games, presence] = await Promise.all([
			c.getProfile(accountId, o),
			hiddenOk(c.getTrophySummary(accountId, o)),
			hiddenOk(
				(async () => {
					const out: TrophyTitle[] = [];
					let off: number | null = 0;
					for (let p = 0; p < TITLES_MAX_PAGES && off !== null; p++) {
						const page = await c.getTrophyTitles(accountId, off, TITLES_PAGE, o);
						out.push(...page.items);
						off = page.nextOffset;
					}
					return out;
				})(),
			),
			hiddenOk(
				(async () => {
					const out: PlayedGame[] = [];
					let off: number | null = 0;
					for (let p = 0; p < GAMES_MAX_PAGES && off !== null; p++) {
						const page = await c.getPlayedGames(accountId, off, GAMES_PAGE, o);
						out.push(...page.items);
						off = page.nextOffset;
					}
					complete = off === null;
					return out;
				})(),
			),
			hiddenOk(c.getPresence(accountId, o)),
		]);
		const bundle: StatsBundle = {
			accountId,
			onlineId: profile.onlineId,
			avatarUrl: profile.avatarUrl,
			isPlus: profile.isPlus,
			trophies: summary.v,
			trophyTitles: titles.v,
			games: games.v,
			gamesComplete: complete,
			presence: presence.v,
			hidden: { games: games.hidden, trophies: summary.hidden && titles.hidden, presence: presence.hidden },
			fetchedAt: new Date().toISOString(),
		};
		// Only reads on the user's path: known trophy-list links (a few indexed lookups).
		// Catalog writes and new trophy linking happen after the response, in the background.
		let links: TrophyLinks = new Map();
		try {
			links = await loadLinks((bundle.games ?? []).map((g) => g.titleId));
		} catch (e) {
			console.error("loading trophy links failed", e);
		}
		const views = buildViews(bundle, links);
		await this.store(accountId, views);
		this.ctx.waitUntil(
			(async () => {
				await recordCatalog(bundle.games ?? []);
				await this.linkTrophies(bundle);
			})().catch((e) => console.error("catalog/trophy linking failed", e)),
		);
		return views;
	}

	private linking = new Set<string>();

	/**
	 * Background: find which trophy list belongs to each of this player's games (Sony: 5 title IDs
	 * per call). Results are global, so every title ID costs Sony one call ever. Background lane
	 * only, capped per fetch; if anything new was linked, the cached views are rebuilt.
	 */
	private async linkTrophies(bundle: StatsBundle) {
		if (!bundle.games?.length || !bundle.trophyTitles?.length || this.linking.has(bundle.accountId)) return;
		this.linking.add(bundle.accountId);
		try {
			const candidates = [...bundle.games].filter((g) => g.isGame).sort((a, b) => Date.parse(b.lastPlayed ?? "0") - Date.parse(a.lastPlayed ?? "0")).map((g) => g.titleId);
			const todo = (await uncheckedTitles(candidates)).slice(0, TROPHY_LINK_TITLES_PER_FETCH);
			if (!todo.length) return;
			let linkedAny = false;
			for (let i = 0; i < todo.length; i += 5) {
				const batch = todo.slice(i, i + 5);
				let found;
				try {
					this.counters.trophyLinkCalls++;
					found = await this.clients.background.getTrophyListsForTitles(bundle.accountId, batch, { interactive: false });
				} catch (e) {
					if (e instanceof PsnError && (e.kind === "busy" || e.kind === "rate_limited")) break; // no spare budget: try on a later fetch
					if (e instanceof PsnError && (e.kind === "private" || e.kind === "not_found" || e.kind === "bad_request")) {
						await saveLinks(batch, new Map());
						continue;
					}
					throw e;
				}
				const map = new Map<string, string[]>();
				for (const l of found) map.set(l.titleId, [...new Set([...(map.get(l.titleId) ?? []), l.npCommunicationId])]);
				await saveLinks(batch, map);
				this.counters.titlesLinked += map.size;
				if (map.size) linkedAny = true;
			}
			if (linkedAny) {
				const links = await loadLinks(bundle.games.map((g) => g.titleId));
				await writeViews(bundle.accountId, buildViews(bundle, links));
			}
		} finally {
			this.linking.delete(bundle.accountId);
		}
	}

	/** accountId -> when its views were last stored in D1 by this object */
	private storedAt = new Map<string, number>();

	/**
	 * Store a fresh set of views. The gateway does this itself, not the Worker that asked: the
	 * Worker then receives only the one view it needs instead of all four, and a second isolate
	 * asking about the same player moments later can be pointed at the stored copy.
	 * A failed write only means the next request fetches again; the answer in hand is still good.
	 */
	private async store(accountId: string, views: Views) {
		try {
			await writeViews(accountId, views);
			if (this.storedAt.size >= 5000) this.storedAt.clear();
			this.storedAt.set(accountId, Date.now());
		} catch (e) {
			console.error("storing views failed", accountId, e);
		}
	}

	private storedRecently(accountId: string): number | null {
		const at = this.storedAt.get(accountId);
		return at !== undefined && Date.now() - at < RECENT_FETCH_MS ? at : null;
	}

	/**
	 * One view of a player for a waiting user, fetched from Sony unless that happened moments
	 * ago. Isolates each keep their own 60 s copy of what they read, so one that still holds an
	 * old copy would otherwise repeat a fetch another isolate has just finished.
	 */
	async view(accountId: string, kind: StatsView, opts: LookupOptions): Promise<Result<ViewAnswer>> {
		const storedAt = opts.force ? null : this.storedRecently(accountId);
		if (storedAt !== null) {
			this.counters.reused++;
			return { ok: true, data: { storedAt } };
		}
		const r = await this.stats(accountId, opts);
		if (!r.ok) return r;
		return { ok: true, data: { value: r.data[kind], fetchedAt: Date.parse(r.data.fetchedAt) || Date.now() } };
	}

	/** Background refresh of a player's stored views. Nothing is sent back: the caller reads D1. */
	async refresh(accountId: string): Promise<Result<null>> {
		if (this.storedRecently(accountId) !== null) {
			this.counters.reused++;
			return { ok: true, data: null };
		}
		const r = await this.stats(accountId, { lane: "background" });
		return r.ok ? { ok: true, data: null } : r;
	}

	/**
	 * One player's trophies for one list, plus the list's definitions when we don't have the
	 * version the player's reply refers to. Coalesced per player + list.
	 *  - no cached definitions: both Sony calls run in parallel (1 round trip)
	 *  - cached definitions: player call only; definitions refetched if trophySetVersion moved (DLC, patch)
	 */
	async gameTrophies(
		accountId: string,
		npCommunicationId: string,
		npServiceName: string,
		opts: LookupOptions & { knownDefsVersion: string | null; hasDefs: boolean },
	): Promise<GameTrophiesResult> {
		const k = `${accountId}:${npCommunicationId}`;
		const existing = this.inflightTrophies.get(k);
		if (existing) {
			this.counters.coalesced++;
			return existing;
		}
		if (opts.lane === "interactive" && opts.keyId) {
			const retryAfterMs = this.quota.take(opts.keyId, Date.now());
			if (retryAfterMs !== null) {
				this.counters.quotaRejected++;
				return { ok: false, error: { kind: "busy", message: "This API key has used its share of new lookups; try again shortly", retryAfterMs } };
			}
		}
		const c = this.clients[opts.lane];
		const o = { interactive: opts.lane === "interactive" };
		// Definitions fetched for a player whose own trophies turned out to be unreadable (private): still worth keeping.
		let orphanDefs: TrophyListDefs | undefined;
		const p: Promise<GameTrophiesResult> = settle(
			(async () => {
				this.counters.gameTrophyFetches++;
				if (!opts.hasDefs) {
					this.counters.trophyDefsFetches++;
					const [user, defs] = await Promise.allSettled([c.getUserTrophies(accountId, npCommunicationId, npServiceName, o), c.getTrophyListDefs(npCommunicationId, npServiceName, o)]);
					if (user.status === "rejected") {
						if (defs.status === "fulfilled") orphanDefs = defs.value;
						throw user.reason;
					}
					if (defs.status === "rejected") throw defs.reason;
					return { user: user.value, defs: defs.value };
				}
				const user = await c.getUserTrophies(accountId, npCommunicationId, npServiceName, o);
				if (!user.trophySetVersion || user.trophySetVersion === opts.knownDefsVersion) return { user, defs: null };
				this.counters.trophyDefsFetches++;
				return { user, defs: await c.getTrophyListDefs(npCommunicationId, npServiceName, o) };
			})(),
		).then((r) => (!r.ok && orphanDefs ? { ...r, defs: orphanDefs } : r));
		this.inflightTrophies.set(k, p);
		p.finally(() => this.inflightTrophies.delete(k));
		return p;
	}

	/**
	 * Interactive trophy-list linking for up to 5 title IDs (1 Sony call), for a game the
	 * background linker hasn't reached yet. Links that are found are saved globally like the
	 * background ones. "No trophy list" is saved only for `ownedTitleIds`, the titles in this
	 * player's library: Sony answers per player, so for a title they never played an empty answer
	 * says nothing about the title, and marking it checked would stop it ever being linked.
	 */
	async linkTitlesNow(accountId: string, titleIds: string[], keyId?: string, ownedTitleIds: string[] = []): Promise<Result<Record<string, string[]>>> {
		if (keyId) {
			const retryAfterMs = this.quota.take(keyId, Date.now());
			if (retryAfterMs !== null) {
				this.counters.quotaRejected++;
				return { ok: false, error: { kind: "busy", message: "This API key has used its share of new lookups; try again shortly", retryAfterMs } };
			}
		}
		return settle(
			(async () => {
				const batch = [...new Set(titleIds)].slice(0, 5);
				this.counters.trophyLinkCalls++;
				const found = await this.clients.interactive.getTrophyListsForTitles(accountId, batch, { interactive: true });
				const map = new Map<string, string[]>();
				for (const l of found) map.set(l.titleId, [...new Set([...(map.get(l.titleId) ?? []), l.npCommunicationId])]);
				const owned = new Set(ownedTitleIds);
				await saveLinks(
					batch.filter((t) => map.has(t) || owned.has(t)),
					map,
				);
				this.counters.titlesLinked += map.size;
				return Object.fromEntries(map);
			})(),
		);
	}

	/** Coalesced single presence. */
	async presence(accountId: string, lane: Lane = "interactive"): Promise<Result<Presence | null>> {
		const existing = this.inflightPresence.get(accountId);
		if (existing) {
			this.counters.coalesced++;
			return existing;
		}
		const p = settle(hiddenOk(this.clients[lane].getPresence(accountId, { interactive: lane === "interactive" })).then((r) => r.v));
		this.inflightPresence.set(accountId, p);
		p.finally(() => this.inflightPresence.delete(accountId));
		return p;
	}

	/** Up to 100 accounts in one Sony request. */
	async presences(accountIds: string[]): Promise<Result<Record<string, Presence>>> {
		return settle(this.clients.interactive.getPresences(accountIds, { interactive: true }).then((m) => Object.fromEntries(m)));
	}

	/** About Me text for the ownership challenge (never cached). */
	async aboutMe(accountId: string): Promise<Result<{ onlineId: string; aboutMe: string }>> {
		return settle(this.clients.interactive.getProfile(accountId, { interactive: true }).then((p) => ({ onlineId: p.onlineId, aboutMe: p.aboutMe })));
	}

	// ------------------------------------------------------------------ ops

	/** Cron: exercise the refresh path for every account so ~10-day refresh tokens never lapse. */
	async keepAlive(): Promise<Result<Record<string, string>>> {
		const out: Record<string, string> = {};
		for (const acc of this.accounts.values()) {
			if (this.scheduler.accounts.get(acc.id)?.dead) {
				out[acc.id] = "needs new npsso";
				continue;
			}
			if (acc.tokens) acc.tokens.accessExp = 0;
			try {
				await this.accessToken(acc);
				out[acc.id] = `ok, refresh token valid until ${new Date(acc.tokens!.refreshExp).toISOString()}`;
			} catch (e) {
				out[acc.id] = `failed: ${asPsn(e).message}`;
			}
		}
		return { ok: true, data: out };
	}

	async status() {
		const now = Date.now();
		return {
			accounts: [...this.accounts.values()].map((a) => {
				const s = this.scheduler.accounts.get(a.id)!;
				return {
					id: a.id,
					source: a.source,
					state: s.dead ? "needs_npsso" : s.cooldownUntil > now ? "cooling_down" : "active",
					budgetLeft: Math.floor(s.tokens),
					cooldownUntil: s.cooldownUntil > now ? new Date(s.cooldownUntil).toISOString() : null,
					accessExpiresAt: a.tokens ? new Date(a.tokens.accessExp).toISOString() : null,
					refreshExpiresAt: a.tokens ? new Date(a.tokens.refreshExp).toISOString() : null,
					requestsSinceStart: s.requests,
					lastError: a.lastError ?? (s.dead ? { kind: "npsso_invalid", message: s.dead } : null),
				};
			}),
			budgetAvailableNow: this.scheduler.available(now),
			inflight: this.inflight.size,
			counters: this.counters,
		};
	}

	/** Admin: add a service account (or revive one) from a fresh npsso. Validated with Sony first. */
	async addNpsso(npsso: string): Promise<Result<{ id: string; accounts: number }>> {
		try {
			const t = await this.auth.fromNpsso(npsso);
			const id = await accountIdFor(npsso);
			const list = (await this.ctx.storage.get<string[]>("adminNpsso")) ?? [];
			if (!list.includes(npsso)) await this.ctx.storage.put("adminNpsso", [...list, npsso]);
			const now = Date.now();
			const tokens = { access: t.accessToken, accessExp: now + t.expiresIn * 1000, refresh: t.refreshToken, refreshExp: now + t.refreshTokenExpiresIn * 1000 };
			await this.ctx.storage.put(`tokens:${id}`, tokens);
			await this.ctx.storage.delete([`dead:${id}`, `cooldown:${id}`]);
			this.accounts.set(id, { id, npsso, source: "admin", tokens });
			this.scheduler.upsert(id, now);
			this.scheduler.revive(id);
			return { ok: true, data: { id, accounts: this.accounts.size } };
		} catch (e) {
			return errResult(e);
		}
	}

	/** Admin: remove an account that was added through the admin API. */
	async removeAccount(id: string): Promise<Result<{ removed: boolean }>> {
		const acc = this.accounts.get(id);
		if (!acc) return { ok: true, data: { removed: false } };
		if (acc.source === "secret") return { ok: false, error: { kind: "bad_request", message: "This account comes from the PSN_NPSSO secret; change the secret instead" } };
		const list = ((await this.ctx.storage.get<string[]>("adminNpsso")) ?? []).filter((n) => n !== acc.npsso);
		await this.ctx.storage.put("adminNpsso", list);
		await this.ctx.storage.delete([`tokens:${id}`, `dead:${id}`, `cooldown:${id}`]);
		this.accounts.delete(id);
		this.scheduler.remove(id);
		return { ok: true, data: { removed: true } };
	}
}
