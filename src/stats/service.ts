import type { Config } from "../config.js";
import type { Db } from "../db/index.js";
import { LinkError } from "../link/service.js";
import { PRIORITY, type JobQueue } from "../sync/jobs.js";

/**
 * Read side. Never calls PSN: serves the last snapshot from the DB and
 * queues a refresh when it's stale. A PSN outage or a viral profile
 * therefore can't break or overload anything.
 */

interface LinkRow {
  account_id: string;
  online_id: string;
  visibility: string;
  avatar_url: string | null;
  is_plus: boolean | null;
  trophy_summary: { level: number; progress: number; tier: number; earned: Record<string, number> } | null;
  games_visible: boolean | null;
  trophies_visible: boolean | null;
  presence_visible: boolean | null;
  presence: unknown;
  presence_age_sec: number | null;
  full_age_sec: number | null;
  last_full_sync_at: Date | null;
  viewed_age_sec: number | null;
}

export class StatsService {
  constructor(
    private db: Db,
    private queue: JobQueue,
    private cfg: Pick<Config, "SYNC_FULL_EVERY_HOURS" | "SYNC_PRESENCE_EVERY_SEC">,
  ) {}

  /** Loads the target's link, enforcing their visibility choice. */
  private async target(viewerId: string, targetId: string): Promise<LinkRow> {
    const { rows } = await this.db.query<LinkRow>(
      `SELECT l.account_id, l.online_id, l.visibility, a.avatar_url, a.is_plus, a.trophy_summary,
              a.games_visible, a.trophies_visible, a.presence_visible, a.presence, a.last_full_sync_at,
              EXTRACT(EPOCH FROM now() - a.presence_fetched_at)::float8 AS presence_age_sec,
              EXTRACT(EPOCH FROM now() - a.last_full_sync_at)::float8 AS full_age_sec,
              EXTRACT(EPOCH FROM now() - a.last_viewed_at)::float8 AS viewed_age_sec
         FROM psn_links l LEFT JOIN psn_accounts a ON a.account_id = l.account_id
        WHERE l.user_id = $1`,
      [targetId],
    );
    const r = rows[0];
    // Same 404 for "not linked" and "private" so private profiles can't be probed.
    if (!r || (r.visibility === "private" && viewerId !== targetId))
      throw new LinkError(404, "NOT_LINKED", "This user has no visible PlayStation profile.");
    return r;
  }

  /** Mark as viewed (drives presence polling) and queue refreshes when stale. Cheap: writes at most once a minute. */
  private async touch(r: LinkRow, wantPresence: boolean) {
    if (r.viewed_age_sec === null || r.viewed_age_sec > 60)
      await this.db.query(`UPDATE psn_accounts SET last_viewed_at = now() WHERE account_id = $1`, [r.account_id]);

    const fullStale = r.full_age_sec === null || r.full_age_sec > this.cfg.SYNC_FULL_EVERY_HOURS * 3600;
    if (fullStale) await this.queue.enqueue(r.account_id, "full_sync", r.last_full_sync_at ? PRIORITY.scheduled - 10 : PRIORITY.userWaiting);

    if (wantPresence && r.presence_visible !== false) {
      const presenceStale = r.presence_age_sec === null || r.presence_age_sec > this.cfg.SYNC_PRESENCE_EVERY_SEC;
      if (presenceStale) await this.queue.enqueue(r.account_id, "presence", PRIORITY.presenceViewed);
    }
  }

  async profile(viewerId: string, targetId: string) {
    const r = await this.target(viewerId, targetId);
    const gamesShown = r.games_visible !== false;

    // Marking the view and the three game reads don't depend on each other: together, not one
    // after another. A player who hides their games has none stored, so those reads are skipped.
    const [, agg, mostPlayed, recentlyPlayed] = await Promise.all([
      this.touch(r, true),
      gamesShown
        ? this.db.query<{ total: number; ps5: number; ps4: number; total_seconds: string }>(
            `SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE platform = 'PS5')::int AS ps5,
                    count(*) FILTER (WHERE platform = 'PS4')::int AS ps4,
                    coalesce(sum(play_seconds), 0)::text AS total_seconds
               FROM psn_games WHERE account_id = $1 AND is_game`,
            [r.account_id],
          )
        : null,
      gamesShown ? this.gamesQuery(r.account_id, "playtime", 6, 0, false) : [],
      gamesShown ? this.gamesQuery(r.account_id, "recent", 6, 0, false) : [],
    ]);
    const a = agg?.rows[0];

    return {
      onlineId: r.online_id,
      avatarUrl: r.avatar_url,
      isPlus: !!r.is_plus,
      trophies: r.trophies_visible === false ? null : r.trophy_summary,
      games:
        !a
          ? null
          : {
              total: a.total,
              ps5: a.ps5,
              ps4: a.ps4,
              totalHours: Math.round(Number(a.total_seconds) / 360) / 10,
              mostPlayed,
              recentlyPlayed,
            },
      presence: this.presenceOut(r),
      hidden: {
        games: r.games_visible === false,
        trophies: r.trophies_visible === false,
        presence: r.presence_visible === false,
      },
      sync: {
        lastSyncedAt: r.last_full_sync_at?.toISOString() ?? null,
        pending: !r.last_full_sync_at,
      },
    };
  }

  async games(viewerId: string, targetId: string, sort: "playtime" | "recent" | "name", limit: number, offset: number, includeApps = false) {
    const r = await this.target(viewerId, targetId);
    if (r.games_visible === false) return { hidden: true, items: [], total: 0 };
    const [items, total] = await Promise.all([
      this.gamesQuery(r.account_id, sort, limit, offset, includeApps),
      this.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM psn_games WHERE account_id = $1 AND (is_game OR $2)`, [r.account_id, includeApps]),
    ]);
    return { hidden: false, items, total: total.rows[0]?.n ?? 0, limit, offset };
  }

  async trophies(viewerId: string, targetId: string, limit: number, offset: number) {
    const r = await this.target(viewerId, targetId);
    if (r.trophies_visible === false) return { hidden: true, summary: null, items: [], total: 0 };
    const [items, total] = await Promise.all([
      this.db.query(
        `SELECT np_communication_id AS "npCommunicationId", name, icon_url AS "iconUrl", platform, progress,
                earned, defined, last_updated AS "lastUpdated"
           FROM psn_trophy_titles WHERE account_id = $1
          ORDER BY last_updated DESC NULLS LAST, np_communication_id LIMIT $2 OFFSET $3`,
        [r.account_id, limit, offset],
      ),
      this.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM psn_trophy_titles WHERE account_id = $1`, [r.account_id]),
    ]);
    return { hidden: false, summary: r.trophy_summary, items: items.rows, total: total.rows[0]?.n ?? 0, limit, offset };
  }

  /** Activity feed, newest first, cursor-paginated. Respects the user's per-section PSN privacy. */
  async activity(viewerId: string, targetId: string, limit: number, beforeId?: string) {
    const r = await this.target(viewerId, targetId);
    const hiddenKinds: string[] = [];
    if (r.trophies_visible === false) hiddenKinds.push("trophies_earned", "platinum", "trophy_level_up");
    if (r.games_visible === false) hiddenKinds.push("new_game");
    if (r.presence_visible === false) hiddenKinds.push("now_playing");
    const { rows } = await this.db.query<{ id: string; kind: string; payload: unknown; at: Date }>(
      `SELECT id::text AS id, kind, payload, at FROM psn_activity
        WHERE account_id = $1 AND NOT (kind = ANY($2::text[]))
          AND ($3::bigint IS NULL OR id < $3::bigint)
        ORDER BY id DESC LIMIT $4`,
      [r.account_id, hiddenKinds, beforeId ?? null, limit],
    );
    return {
      items: rows.map((x) => ({ id: `psnact_${x.id}`, type: x.kind, at: x.at.toISOString(), data: x.payload })),
      nextBefore: rows.length === limit ? rows[rows.length - 1]!.id : null,
    };
  }

  async presence(viewerId: string, targetId: string) {
    const r = await this.target(viewerId, targetId);
    await this.touch(r, true);
    return this.presenceOut(r);
  }

  private presenceOut(r: LinkRow) {
    if (r.presence_visible === false) return { hidden: true };
    if (!r.presence) return { hidden: false, pending: true };
    return {
      hidden: false,
      ...(r.presence as object),
      ageSeconds: r.presence_age_sec === null ? null : Math.round(r.presence_age_sec),
      stale: r.presence_age_sec === null || r.presence_age_sec > this.cfg.SYNC_PRESENCE_EVERY_SEC * 2,
    };
  }

  private async gamesQuery(accountId: string, sort: "playtime" | "recent" | "name", limit: number, offset: number, includeApps: boolean) {
    const order = {
      playtime: "play_seconds DESC, title_id",
      recent: "last_played DESC NULLS LAST, title_id",
      name: "lower(name), title_id",
    }[sort];
    const { rows } = await this.db.query<{ seconds_text: string } & Record<string, unknown>>(
      `SELECT title_id AS "titleId", name, image_url AS "imageUrl", platform, play_count AS "playCount",
              play_seconds::text AS seconds_text, first_played AS "firstPlayed", last_played AS "lastPlayed",
              is_game AS "isGame"
         FROM psn_games WHERE account_id = $1 AND (is_game OR $4) ORDER BY ${order} LIMIT $2 OFFSET $3`,
      [accountId, limit, offset, includeApps],
    );
    // (alias must differ from the column, or ORDER BY would sort the text alias)
    return rows.map(({ seconds_text, ...g }) => ({ ...g, hours: Math.round(Number(seconds_text) / 360) / 10 }));
  }
}
