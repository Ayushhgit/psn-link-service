/**
 * Pure scheduling logic for the PSN gateway (no Cloudflare imports, unit-tested from Node).
 *
 *  - Pool of service accounts, each with its own token bucket (~280 req / 15 min, burst 20).
 *  - Two lanes: "interactive" (a user is waiting) can use every token;
 *    "background" (cache refresh) may only use tokens above a reserve, and never waits.
 *  - Accounts in cooldown (429) or dead (npsso rejected) are skipped; others take over.
 *  - Per-API-key sliding-window quota on interactive cold lookups, so one client
 *    can't spend everyone's Sony budget.
 */

export type Lane = "interactive" | "background";

export interface SchedulerOptions {
	ratePerSec: number;
	burst: number;
	/** tokens per account that background work may not touch */
	reserve: number;
	interactiveMaxWaitMs: number;
}

export interface AccountState {
	id: string;
	tokens: number;
	at: number;
	cooldownUntil: number;
	dead: string | null;
	requests: number;
}

export type Decision =
	| { kind: "go"; accountId: string }
	| { kind: "wait"; ms: number }
	| { kind: "reject"; reason: "busy" | "rate_limited" | "unavailable"; retryAfterMs?: number; message: string };

export class Scheduler {
	readonly accounts = new Map<string, AccountState>();

	constructor(private o: SchedulerOptions) {}

	upsert(id: string, now: number) {
		if (!this.accounts.has(id)) this.accounts.set(id, { id, tokens: this.o.burst, at: now, cooldownUntil: 0, dead: null, requests: 0 });
		return this.accounts.get(id)!;
	}

	remove(id: string) {
		this.accounts.delete(id);
	}

	private refill(a: AccountState, now: number) {
		a.tokens = Math.min(this.o.burst, a.tokens + ((now - a.at) / 1000) * this.o.ratePerSec);
		a.at = now;
	}

	/** Decide what one request in `lane` should do right now. Consumes a token on "go". */
	decide(lane: Lane, now: number): Decision {
		const all = [...this.accounts.values()];
		const alive = all.filter((a) => !a.dead);
		if (alive.length === 0)
			return { kind: "reject", reason: "unavailable", message: all.length ? "All PSN service accounts need a new npsso" : "No PSN service account configured" };

		const ready = alive.filter((a) => a.cooldownUntil <= now);
		if (ready.length === 0) {
			const wait = Math.min(...alive.map((a) => a.cooldownUntil - now));
			if (lane === "background" || wait > this.o.interactiveMaxWaitMs)
				return { kind: "reject", reason: "rate_limited", retryAfterMs: wait, message: "PSN is rate limiting every service account" };
			return { kind: "wait", ms: wait };
		}

		for (const a of ready) this.refill(a, now);
		const floor = lane === "background" ? this.o.reserve + 1 : 1;
		const best = ready.reduce((x, y) => (y.tokens > x.tokens ? y : x));
		if (best.tokens >= floor) {
			best.tokens -= 1;
			best.requests++;
			return { kind: "go", accountId: best.id };
		}
		if (lane === "background") return { kind: "reject", reason: "busy", message: "No spare budget for background refresh" };
		const wait = Math.ceil(((1 - best.tokens) / this.o.ratePerSec) * 1000);
		if (wait > this.o.interactiveMaxWaitMs)
			return { kind: "reject", reason: "busy", retryAfterMs: wait, message: "PlayStation lookups are busy; try again in a minute" };
		return { kind: "wait", ms: wait };
	}

	/**
	 * All-or-nothing admission for a background job that needs `n` requests: takes every slot
	 * now, or none. Deciding call by call lets a job start that can't finish: the calls that got
	 * a slot still reach Sony, the rest are refused, and the job's answers are thrown away.
	 * Returns the account to use for each request, or null when the budget above the reserve
	 * can't cover the whole job. Slots that end up unused go back with release().
	 */
	reserveBackground(n: number, now: number): string[] | null {
		const ready = [...this.accounts.values()].filter((a) => !a.dead && a.cooldownUntil <= now);
		for (const a of ready) this.refill(a, now);
		const left = new Map(ready.map((a) => [a.id, a.tokens]));
		const slots: string[] = [];
		for (let i = 0; i < n; i++) {
			let best: string | undefined;
			for (const [id, tokens] of left) if (best === undefined || tokens > left.get(best)!) best = id;
			if (best === undefined || left.get(best)! < this.o.reserve + 1) return null;
			left.set(best, left.get(best)! - 1);
			slots.push(best);
		}
		for (const id of slots) {
			const a = this.accounts.get(id)!;
			a.tokens -= 1;
			a.requests++;
		}
		return slots;
	}

	/**
	 * The most slots reserveBackground() can ever grant at once: what full buckets hold above the
	 * reserve, over the accounts that are usable now. A job that needs more than this can only
	 * prepay this many; its remaining requests are admitted one by one as the buckets refill.
	 */
	backgroundCapacity(now: number): number {
		const usable = [...this.accounts.values()].filter((a) => !a.dead && a.cooldownUntil <= now).length;
		return usable * Math.max(0, Math.floor(this.o.burst - this.o.reserve));
	}

	/** Hand back a slot that reserveBackground() gave out and the job did not use. */
	release(id: string) {
		const a = this.accounts.get(id);
		if (!a) return;
		a.tokens = Math.min(this.o.burst, a.tokens + 1);
		a.requests = Math.max(0, a.requests - 1);
	}

	cooldown(id: string, until: number) {
		const a = this.accounts.get(id);
		if (a) a.cooldownUntil = Math.max(a.cooldownUntil, until);
	}

	kill(id: string, reason: string) {
		const a = this.accounts.get(id);
		if (a) a.dead = reason;
	}

	revive(id: string) {
		const a = this.accounts.get(id);
		if (a) {
			a.dead = null;
			a.cooldownUntil = 0;
		}
	}

	/** Total budget currently available across healthy accounts (for status). */
	available(now: number) {
		let t = 0;
		for (const a of this.accounts.values()) {
			if (a.dead || a.cooldownUntil > now) continue;
			this.refill(a, now);
			t += a.tokens;
		}
		return Math.floor(t);
	}
}

/**
 * The Sony requests of one player fetch: counts them, and holds the slots a background fetch
 * paid for before it started (Scheduler.reserveBackground).
 */
export class Grant {
	/** requests made so far, retries included */
	used = 0;
	constructor(private slots: string[] = []) {}
	/** The account to use for the next request, or undefined once the prepaid slots are spent. */
	take(): string | undefined {
		this.used++;
		return this.slots.pop();
	}
	/** Slots that were paid for and never used. */
	rest(): string[] {
		return this.slots.splice(0);
	}
}

/** Sliding-window counter per key: at most `limit` hits per `windowMs`. */
export class KeyQuota {
	private hits = new Map<string, number[]>();

	constructor(
		private limit: number,
		private windowMs: number,
	) {}

	/** Records a hit and returns null, or returns ms until the key may try again. */
	take(key: string, now: number): number | null {
		const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
		if (list.length >= this.limit) {
			this.hits.set(key, list);
			return list[0]! + this.windowMs - now;
		}
		list.push(now);
		this.hits.set(key, list);
		if (this.hits.size > 10_000) this.prune(now);
		return null;
	}

	private prune(now: number) {
		for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
	}
}
