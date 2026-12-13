/** Tiny LRU with per-entry expiry. Used as the in-isolate L1 cache in front of D1. */
export class Lru<V> {
	private map = new Map<string, { v: V; exp: number }>();

	constructor(private max: number) {}

	get(key: string, now: number): V | undefined {
		const e = this.map.get(key);
		if (!e) return undefined;
		if (e.exp <= now) {
			this.map.delete(key);
			return undefined;
		}
		this.map.delete(key); // refresh recency
		this.map.set(key, e);
		return e.v;
	}

	set(key: string, v: V, ttlMs: number, now: number) {
		this.map.delete(key);
		this.map.set(key, { v, exp: now + ttlMs });
		while (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
	}

	delete(key: string) {
		this.map.delete(key);
	}

	get size() {
		return this.map.size;
	}
}
