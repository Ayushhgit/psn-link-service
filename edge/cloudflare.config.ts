import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * psn-stats: PlayStation stats API on Cloudflare's free tier.
 *  - Worker (Hono): API keys, L1 memory + L2 D1 cache with stale-while-revalidate, shaping.
 *  - PsnGateway Durable Object: the ONLY thing that talks to PSN. Pool of service accounts,
 *    token refresh, global pacing with interactive/background lanes, coalescing, per-key quota.
 *  - D1: precomputed views per player, onlineId -> accountId map, About Me challenges.
 *  - Cron: keeps every account's refresh token alive, prunes old rows.
 */
export default defineConfig({
	worker: {
		name: "psn-stats",
		compatibilityDate: "2026-11-27",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		workersDev: true,
		observability: { enabled: true },
		triggers: [triggers.scheduled({ schedule: "17 */6 * * *" })],
		env: {
			DB: bindings.d1({ name: "psn-stats-db" }),
			PSN: bindings.durableObject({ worker: "psn-stats", exportName: "PsnGateway" }),
			// secrets (uploaded with `cf deploy --secrets-file`)
			PSN_NPSSO: bindings.secret(),
			API_KEYS: bindings.secret(),
			ADMIN_TOKEN: bindings.secret(),
			// tunables
			STATS_TTL_SEC: bindings.text("900"), // fresh for 15 min
			STATS_SWR_SEC: bindings.text("86400"), // then served instantly while refreshing in the background, up to 24 h
			PRESENCE_TTL_SEC: bindings.text("60"),
			PRESENCE_SWR_SEC: bindings.text("300"),
			KEY_COLD_LIMIT_PER_5MIN: bindings.text("60"), // fair use: uncached lookups per API key
		},
		exports: {
			PsnGateway: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
