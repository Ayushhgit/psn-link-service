import type { Queryable } from "../db/index.js";
import type { PlayedGame, Presence, TrophyCounts, TrophySummary, TrophyTitle } from "../psn/client.js";

/**
 * Social-feed events derived by diffing a fresh PSN snapshot against the stored one.
 * Pure functions (easy to test); `recordActivities` writes them idempotently.
 */

export type ActivityKind = "trophies_earned" | "platinum" | "new_game" | "now_playing" | "trophy_level_up";

export interface Activity {
  kind: ActivityKind;
  /** Unique per account: re-running the same sync can never post twice. */
  dedupeKey: string;
  payload: Record<string, unknown>;
}

/** A sync after a long gap can produce a burst; keep the feed readable. */
export const MAX_EVENTS_PER_SYNC = 25;

const total = (c: TrophyCounts) => c.platinum + c.gold + c.silver + c.bronze;

export function diffTrophyTitles(prev: Map<string, TrophyCounts>, next: TrophyTitle[]): Activity[] {
  const out: Activity[] = [];
  for (const t of next) {
    const before = prev.get(t.npCommunicationId) ?? { platinum: 0, gold: 0, silver: 0, bronze: 0 };
    const gained = {
      platinum: Math.max(0, t.earned.platinum - before.platinum),
      gold: Math.max(0, t.earned.gold - before.gold),
      silver: Math.max(0, t.earned.silver - before.silver),
      bronze: Math.max(0, t.earned.bronze - before.bronze),
    };
    if (total(gained) === 0) continue;
    const game = { npCommunicationId: t.npCommunicationId, name: t.name, iconUrl: t.iconUrl, platform: t.platform };
    if (gained.platinum > 0) out.push({ kind: "platinum", dedupeKey: `plat:${t.npCommunicationId}`, payload: { game } });
    const e = t.earned;
    out.push({
      kind: "trophies_earned",
      dedupeKey: `te:${t.npCommunicationId}:${e.platinum}-${e.gold}-${e.silver}-${e.bronze}`,
      payload: { game, gained, progress: t.progress },
    });
  }
  return out;
}

export function diffGames(known: Set<string>, next: PlayedGame[]): Activity[] {
  return next
    .filter((g) => !known.has(g.titleId))
    .map((g) => ({
      kind: "new_game" as const,
      dedupeKey: `ng:${g.titleId}`,
      payload: { game: { titleId: g.titleId, name: g.name, imageUrl: g.imageUrl, platform: g.platform } },
    }));
}

export function diffTrophyLevel(prev: TrophySummary | null, next: TrophySummary): Activity[] {
  if (!prev || !(next.level > prev.level)) return [];
  return [{ kind: "trophy_level_up", dedupeKey: `lvl:${next.level}`, payload: { from: prev.level, to: next.level, tier: next.tier } }];
}

/** "Started playing X": offline/other game -> playing X. Bucketed per hour so a session posts once. */
export function diffPresence(prev: Presence | null, next: Presence | null, now = new Date()): Activity[] {
  const game = next?.online ? next.nowPlaying[0] : undefined;
  if (!game) return [];
  const before = prev?.online ? prev.nowPlaying[0] : undefined;
  const key = game.titleId || game.name;
  if (before && (before.titleId || before.name) === key) return [];
  const hour = now.toISOString().slice(0, 13);
  return [{ kind: "now_playing", dedupeKey: `np:${key}:${hour}`, payload: { game } }];
}

/** Insert events (idempotent) and, when webhooks are on, queue them for delivery. Returns inserted count. */
export async function recordActivities(q: Queryable, accountId: string, events: Activity[], webhooks: boolean): Promise<number> {
  let n = 0;
  for (const e of events.slice(0, MAX_EVENTS_PER_SYNC)) {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO psn_activity (account_id, kind, payload, dedupe_key) VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (account_id, dedupe_key) DO NOTHING RETURNING id::text AS id`,
      [accountId, e.kind, JSON.stringify(e.payload), e.dedupeKey],
    );
    if (!rows[0]) continue;
    n++;
    if (webhooks) await q.query(`INSERT INTO webhook_outbox (activity_id) VALUES ($1::bigint)`, [rows[0].id]);
  }
  return n;
}
