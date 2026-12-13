import type { Db, Queryable } from "../db/index.js";
import type { Logger } from "../log.js";
import { PRESENCE_BATCH_SIZE, type PlayedGame, type PsnClient, type TrophyTitle, type Page, type Presence } from "../psn/client.js";
import { isPsnError } from "../psn/errors.js";
import { diffGames, diffPresence, diffTrophyLevel, diffTrophyTitles, recordActivities, type Activity } from "./activity.js";
import type { TrophyCounts, TrophySummary } from "../psn/client.js";

const DAY = 86_400_000;
const DEEP_SYNC_EVERY_MS = 7 * DAY;
const TITLES_PAGE = 800;
const TITLES_MAX_PAGES = 6; // 4800 trophy lists
const GAMES_PAGE = 200;
const GAMES_MAX_PAGES = 25; // 5000 games
const UPSERT_CHUNK = 400;

type Section<T> = { visible: true; data: T } | { visible: false };

export interface SyncContext {
  /** Called between PSN requests; return false to abort (lock lost / shutting down). */
  heartbeat: () => Promise<boolean>;
}

export class SyncAborted extends Error {}

/** Runs a section; privacy-hidden => {visible:false}, real errors propagate (job retries). */
async function section<T>(fn: () => Promise<T>): Promise<Section<T>> {
  try {
    return { visible: true, data: await fn() };
  } catch (e) {
    if (isPsnError(e, "private", "not_found")) return { visible: false };
    throw e;
  }
}

export class Syncer {
  constructor(
    private db: Db,
    private psn: PsnClient,
    private log: Logger,
    private opts: { webhooks: boolean } = { webhooks: false },
  ) {}

  /**
   * Profile + trophies + played games.
   * Incremental by default: both lists come newest-first, so paging stops once
   * we reach items older than the last sync. A weekly "deep" pass re-reads
   * everything and drops rows that disappeared (e.g. games the user hid).
   */
  async fullSync(accountId: string, ctx: SyncContext): Promise<"done" | "skipped" | "missing"> {
    const { rows } = await this.db.query<{ last_full_sync_at: Date | null; last_deep_sync_at: Date | null; missing_count: number }>(
      `SELECT a.last_full_sync_at, a.last_deep_sync_at, a.missing_count
         FROM psn_accounts a JOIN psn_links l ON l.account_id = a.account_id
        WHERE a.account_id = $1`,
      [accountId],
    );
    const acc = rows[0];
    if (!acc) return "skipped"; // unlinked since the job was queued

    const deep = !acc.last_deep_sync_at || !acc.last_full_sync_at || Date.now() - acc.last_deep_sync_at.getTime() > DEEP_SYNC_EVERY_MS;
    const cutoff = deep ? null : acc.last_full_sync_at!.getTime() - 2 * DAY; // overlap for clock skew/late syncs

    const beat = async () => {
      if (!(await ctx.heartbeat())) throw new SyncAborted("lost job lock");
    };

    let profile;
    try {
      profile = await this.psn.getProfile(accountId);
    } catch (e) {
      if (isPsnError(e, "not_found")) {
        await this.db.query(
          `UPDATE psn_accounts SET missing_count = missing_count + 1, last_sync_error = 'PSN account not found',
                  updated_at = now() WHERE account_id = $1`,
          [accountId],
        );
        this.log.warn({ accountId }, "linked PSN account not found");
        return "missing";
      }
      throw e;
    }
    await beat();

    const summary = await section(() => this.psn.getTrophySummary(accountId));
    await beat();

    const titles = await section(() =>
      this.collect<TrophyTitle>(
        (off) => this.psn.getTrophyTitles(accountId, off, TITLES_PAGE),
        TITLES_MAX_PAGES,
        (t) => cutoff !== null && t.lastUpdated !== null && Date.parse(t.lastUpdated) < cutoff,
        beat,
      ),
    );
    await beat();

    const games = await section(() =>
      this.collect<PlayedGame>(
        (off) => this.psn.getPlayedGames(accountId, off, GAMES_PAGE),
        GAMES_MAX_PAGES,
        (g) => cutoff !== null && g.lastPlayed !== null && Date.parse(g.lastPlayed) < cutoff,
        beat,
      ),
    );
    await beat();

    await this.db.tx(async (q) => {
      // Re-check: user may have unlinked while we were fetching.
      const still = await q.query(`SELECT 1 FROM psn_links WHERE account_id = $1 FOR UPDATE`, [accountId]);
      if (!still.rows.length) return;

      // Activity feed: diff against what we stored last time. The first sync is the baseline (no events).
      const events: Activity[] = [];
      if (acc.last_full_sync_at) {
        if (titles.visible && titles.data.items.length) {
          const prev = await q.query<{ np_communication_id: string; earned: TrophyCounts }>(
            `SELECT np_communication_id, earned FROM psn_trophy_titles WHERE account_id = $1 AND np_communication_id = ANY($2::text[])`,
            [accountId, titles.data.items.map((t) => t.npCommunicationId)],
          );
          events.push(...diffTrophyTitles(new Map(prev.rows.map((r) => [r.np_communication_id, r.earned])), titles.data.items));
        }
        if (games.visible && games.data.items.length) {
          const known = await q.query<{ title_id: string }>(
            `SELECT title_id FROM psn_games WHERE account_id = $1 AND title_id = ANY($2::text[])`,
            [accountId, games.data.items.map((g) => g.titleId)],
          );
          events.push(...diffGames(new Set(known.rows.map((r) => r.title_id)), games.data.items.filter((g) => g.isGame)));
        }
        if (summary.visible) {
          const prev = await q.query<{ trophy_summary: TrophySummary | null }>(`SELECT trophy_summary FROM psn_accounts WHERE account_id = $1`, [accountId]);
          events.push(...diffTrophyLevel(prev.rows[0]?.trophy_summary ?? null, summary.data));
        }
      }

      await q.query(
        `UPDATE psn_accounts SET
            online_id = $2, avatar_url = $3, is_plus = $4,
            trophy_summary = $5::jsonb,
            trophies_visible = $6, games_visible = $7,
            last_full_sync_at = now(),
            last_deep_sync_at = CASE WHEN $8 THEN now() ELSE last_deep_sync_at END,
            last_sync_error = NULL, missing_count = 0, updated_at = now()
          WHERE account_id = $1`,
        [
          accountId,
          profile.onlineId,
          profile.avatarUrl,
          profile.isPlus,
          summary.visible ? JSON.stringify(summary.data) : null,
          summary.visible || titles.visible,
          games.visible,
          deep,
        ],
      );
      await q.query(`UPDATE psn_links SET online_id = $2 WHERE account_id = $1 AND online_id <> $2`, [accountId, profile.onlineId]);

      if (titles.visible) {
        await upsertTitles(q, accountId, titles.data.items);
        if (deep && titles.data.complete) await deleteMissing(q, "psn_trophy_titles", "np_communication_id", accountId, titles.data.items.map((t) => t.npCommunicationId));
      } else await q.query(`DELETE FROM psn_trophy_titles WHERE account_id = $1`, [accountId]);

      if (games.visible) {
        await upsertGames(q, accountId, games.data.items);
        if (deep && games.data.complete) await deleteMissing(q, "psn_games", "title_id", accountId, games.data.items.map((g) => g.titleId));
      } else await q.query(`DELETE FROM psn_games WHERE account_id = $1`, [accountId]);

      if (events.length) await recordActivities(q, accountId, events, this.opts.webhooks);
    });

    this.log.info(
      {
        accountId,
        deep,
        games: games.visible ? games.data.items.length : "hidden",
        trophyTitles: titles.visible ? titles.data.items.length : "hidden",
      },
      "psn full sync done",
    );
    return "done";
  }

  /** Batch endpoint disabled until this time after it misbehaved (self-healing). */
  private batchPresenceOffUntil = 0;

  /**
   * Presence for many accounts with as few PSN requests as possible:
   * one batch request per 50 accounts; accounts missing from the batch reply
   * (private, or not returned) get an individual lookup so "hidden" is recorded
   * correctly instead of being mistaken for "offline".
   */
  async presenceSyncMany(accountIds: string[]): Promise<void> {
    const ids = [...new Set(accountIds)];
    const { rows } = await this.db.query<{ account_id: string }>(
      `SELECT account_id FROM psn_links WHERE account_id = ANY($1::text[])`,
      [ids],
    );
    const linked = rows.map((r) => r.account_id);
    if (linked.length === 0) return;
    if (linked.length === 1 || Date.now() < this.batchPresenceOffUntil) {
      for (const id of linked) await this.presenceSync(id);
      return;
    }

    const missing: string[] = [];
    for (let i = 0; i < linked.length; i += PRESENCE_BATCH_SIZE) {
      const chunk = linked.slice(i, i + PRESENCE_BATCH_SIZE);
      let got: Map<string, Presence>;
      try {
        got = await this.psn.getPresences(chunk);
      } catch (e) {
        if (isPsnError(e, "schema", "bad_request", "not_found", "private")) {
          this.batchPresenceOffUntil = Date.now() + 3600_000;
          this.log.warn({ err: (e as Error).message }, "batch presence endpoint unusable; falling back to single lookups for 1h");
          for (const id of linked.slice(i)) await this.presenceSync(id);
          return;
        }
        throw e;
      }
      for (const id of chunk) {
        const p = got.get(id);
        if (p) await this.savePresence(id, p);
        else missing.push(id);
      }
    }
    for (const id of missing) await this.presenceSync(id);
  }

  private async savePresence(accountId: string, p: Presence | null) {
    await this.db.tx(async (q) => {
      const prev = await q.query<{ presence: Presence | null }>(
        `SELECT presence FROM psn_accounts WHERE account_id = $1 FOR UPDATE`,
        [accountId],
      );
      if (!prev.rows[0]) return; // unlinked meanwhile
      await q.query(
        `UPDATE psn_accounts SET presence = $2::jsonb, presence_visible = $3, presence_fetched_at = now(), updated_at = now()
          WHERE account_id = $1`,
        [accountId, p ? JSON.stringify(p) : null, p !== null],
      );
      const events = diffPresence(prev.rows[0].presence, p);
      if (events.length) await recordActivities(q, accountId, events, this.opts.webhooks);
    });
  }

  async presenceSync(accountId: string): Promise<void> {
    const linked = await this.db.query(`SELECT 1 FROM psn_links WHERE account_id = $1`, [accountId]);
    if (!linked.rows.length) return;
    const p = await section(() => this.psn.getPresence(accountId));
    await this.savePresence(accountId, p.visible ? p.data : null);
  }

  /** Page through a newest-first list until done, page cap, or items older than cutoff. */
  private async collect<T>(
    fetchPage: (offset: number) => Promise<Page<T>>,
    maxPages: number,
    isOlderThanCutoff: (item: T) => boolean,
    beat: () => Promise<void>,
  ): Promise<{ items: T[]; complete: boolean }> {
    const items: T[] = [];
    let offset = 0;
    for (let page = 0; page < maxPages; page++) {
      if (page > 0) await beat();
      const p = await fetchPage(offset);
      items.push(...p.items);
      if (p.items.some(isOlderThanCutoff)) return { items, complete: false };
      if (p.nextOffset === null) return { items, complete: true };
      offset = p.nextOffset;
    }
    return { items, complete: false }; // hit page cap: never delete based on a partial list
  }
}

// ------------------------------------------------------------------ bulk writes

function placeholders(rowCount: number, cols: number, casts: Record<number, string> = {}) {
  const out: string[] = [];
  for (let r = 0; r < rowCount; r++) {
    const ps: string[] = [];
    for (let c = 0; c < cols; c++) ps.push(`$${r * cols + c + 1}${casts[c] ?? ""}`);
    out.push(`(${ps.join(",")})`);
  }
  return out.join(",");
}

function dedupe<T>(items: T[], key: (t: T) => string): T[] {
  const m = new Map<string, T>();
  for (const i of items) m.set(key(i), i);
  return [...m.values()];
}

async function upsertGames(q: Queryable, accountId: string, items: PlayedGame[]) {
  const list = dedupe(items, (g) => g.titleId);
  for (let i = 0; i < list.length; i += UPSERT_CHUNK) {
    const chunk = list.slice(i, i + UPSERT_CHUNK);
    const params = chunk.flatMap((g) => [
      accountId,
      g.titleId,
      g.name.slice(0, 300),
      g.imageUrl,
      g.platform,
      g.playCount,
      g.playSeconds,
      g.firstPlayed,
      g.lastPlayed,
      g.isGame,
      g.category,
    ]);
    await q.query(
      `INSERT INTO psn_games (account_id, title_id, name, image_url, platform, play_count, play_seconds, first_played, last_played, is_game, category)
       VALUES ${placeholders(chunk.length, 11, { 5: "::int", 6: "::bigint", 7: "::timestamptz", 8: "::timestamptz", 9: "::boolean" })}
       ON CONFLICT (account_id, title_id) DO UPDATE SET
         name = EXCLUDED.name, image_url = EXCLUDED.image_url, platform = EXCLUDED.platform,
         play_count = EXCLUDED.play_count, play_seconds = EXCLUDED.play_seconds,
         first_played = EXCLUDED.first_played, last_played = EXCLUDED.last_played,
         is_game = EXCLUDED.is_game, category = EXCLUDED.category`,
      params,
    );
  }
}

async function upsertTitles(q: Queryable, accountId: string, items: TrophyTitle[]) {
  const list = dedupe(items, (t) => t.npCommunicationId);
  for (let i = 0; i < list.length; i += UPSERT_CHUNK) {
    const chunk = list.slice(i, i + UPSERT_CHUNK);
    const params = chunk.flatMap((t) => [
      accountId,
      t.npCommunicationId,
      t.name.slice(0, 300),
      t.iconUrl,
      t.platform,
      Math.round(t.progress),
      JSON.stringify(t.earned),
      t.defined ? JSON.stringify(t.defined) : null,
      t.lastUpdated,
    ]);
    await q.query(
      `INSERT INTO psn_trophy_titles (account_id, np_communication_id, name, icon_url, platform, progress, earned, defined, last_updated)
       VALUES ${placeholders(chunk.length, 9, { 5: "::int", 6: "::jsonb", 7: "::jsonb", 8: "::timestamptz" })}
       ON CONFLICT (account_id, np_communication_id) DO UPDATE SET
         name = EXCLUDED.name, icon_url = EXCLUDED.icon_url, platform = EXCLUDED.platform,
         progress = EXCLUDED.progress, earned = EXCLUDED.earned, defined = EXCLUDED.defined,
         last_updated = EXCLUDED.last_updated`,
      params,
    );
  }
}

async function deleteMissing(q: Queryable, table: "psn_games" | "psn_trophy_titles", keyCol: string, accountId: string, keep: string[]) {
  await q.query(`DELETE FROM ${table} WHERE account_id = $1 AND NOT (${keyCol} = ANY($2::text[]))`, [accountId, keep]);
}
