import type { Config } from "../config.js";
import type { Db, Queryable } from "../db/index.js";
import type { Logger } from "../log.js";
import type { PsnClient } from "../psn/client.js";
import { ONLINE_ID_RE } from "../psn/client.js";
import { isPsnError } from "../psn/errors.js";
import { PRIORITY, type JobQueue } from "../sync/jobs.js";

/**
 * Ownership proof via PSN "About Me":
 *  1. user gives online ID -> we resolve the permanent accountId (online IDs can be renamed)
 *  2. we issue a random one-time code bound to (user, accountId)
 *  3. user puts the code in their About Me (only the account owner can edit it)
 *  4. we read About Me BY accountId; code present => ownership proven
 *
 * Latest proof wins: if the account was linked to another app user, a fresh
 * successful proof moves it (covers sold / recovered / shared accounts).
 */

export { aboutMeContainsCode, generateCode } from "./codes.js";
import { aboutMeContainsCode, generateCode } from "./codes.js";

export class LinkError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 429 | 503,
    public readonly code: string,
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const PRIVACY_FIXES = {
  games: 'On PS5: Settings > Users and Accounts > Privacy > View and Customize Your Privacy Settings > "Gaming History" > Anyone',
  trophies: 'Same screen: "Trophies" > Anyone. Hidden games also hide their trophies.',
  presence: 'Same screen: "Online Status and Now Playing" > Anyone',
};

type LinkCfg = Pick<
  Config,
  "LINK_CODE_TTL_MIN" | "LINK_MAX_VERIFY_ATTEMPTS" | "LINK_MIN_VERIFY_GAP_SEC" | "LINK_MAX_STARTS_PER_HOUR" | "LINK_CODE_PREFIX"
>;

export class LinkService {
  constructor(
    private db: Db,
    private psn: PsnClient,
    private queue: JobQueue,
    private cfg: LinkCfg,
    private log: Logger,
  ) {}

  private event(q: Queryable, userId: string, accountId: string | null, event: string, detail?: unknown) {
    return q.query(`INSERT INTO link_events (user_id, account_id, event, detail) VALUES ($1, $2, $3, $4::jsonb)`, [
      userId,
      accountId,
      event,
      detail === undefined ? null : JSON.stringify(detail),
    ]);
  }

  async start(userId: string, rawOnlineId: string) {
    const onlineId = String(rawOnlineId ?? "").trim();
    if (!ONLINE_ID_RE.test(onlineId))
      throw new LinkError(400, "INVALID_ONLINE_ID", "PSN online IDs are 3-16 characters: letters, numbers, - and _, starting with a letter.");

    const existing = await this.db.query<{ online_id: string }>(`SELECT online_id FROM psn_links WHERE user_id = $1`, [userId]);
    if (existing.rows[0])
      throw new LinkError(409, "ALREADY_LINKED", `You're already linked to ${existing.rows[0].online_id}. Unlink first to switch accounts.`);

    // Per-user throttle (protects our PSN budget from scripted abuse).
    const recent = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM link_events WHERE user_id = $1 AND event = 'challenge_created' AND at > now() - interval '1 hour'`,
      [userId],
    );
    if ((recent.rows[0]?.n ?? 0) >= this.cfg.LINK_MAX_STARTS_PER_HOUR)
      throw new LinkError(429, "TOO_MANY_STARTS", "Too many link attempts. Try again in an hour.");

    let identity;
    try {
      identity = await this.psn.resolveOnlineId(onlineId, { interactive: true });
    } catch (e) {
      if (isPsnError(e, "not_found", "bad_request")) throw new LinkError(404, "PSN_NOT_FOUND", `No PSN account named "${onlineId}".`);
      throw e;
    }

    return this.db.tx(async (q) => {
      // Reuse a live code for the same account so a page refresh doesn't invalidate what they pasted.
      const prev = await q.query<{ code: string; account_id: string; expires_at: Date }>(
        `SELECT code, account_id, expires_at FROM link_challenges WHERE user_id = $1 FOR UPDATE`,
        [userId],
      );
      const p = prev.rows[0];
      const reuse = p && p.account_id === identity.accountId && p.expires_at.getTime() > Date.now() + 60_000;
      const code = reuse ? p.code : generateCode(this.cfg.LINK_CODE_PREFIX);

      const { rows } = await q.query<{ expires_at: Date }>(
        `INSERT INTO link_challenges (user_id, account_id, online_id, code, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))
         ON CONFLICT (user_id) DO UPDATE SET account_id = EXCLUDED.account_id, online_id = EXCLUDED.online_id,
           code = EXCLUDED.code, expires_at = EXCLUDED.expires_at,
           attempts = CASE WHEN $6 THEN link_challenges.attempts ELSE 0 END,
           last_attempt_at = CASE WHEN $6 THEN link_challenges.last_attempt_at ELSE NULL END,
           created_at = now()
         RETURNING expires_at`,
        [userId, identity.accountId, identity.onlineId, code, this.cfg.LINK_CODE_TTL_MIN, !!reuse],
      );
      await this.event(q, userId, identity.accountId, "challenge_created", { onlineId: identity.onlineId, reused: !!reuse });

      const owner = await q.query<{ user_id: string }>(`SELECT user_id FROM psn_links WHERE account_id = $1`, [identity.accountId]);
      return {
        onlineId: identity.onlineId,
        code,
        expiresAt: rows[0]!.expires_at.toISOString(),
        linkedElsewhere: !!owner.rows[0] && owner.rows[0].user_id !== userId,
        instructions: [
          `Add ${code} anywhere in your PSN "About Me" and save.`,
          "PS5: Profile > ... > Edit Profile > About Me. PlayStation App: Profile > ... > Edit Profile.",
          "Come back and press Verify. You can remove the code once you're verified.",
        ],
      };
    });
  }

  async verify(userId: string) {
    // Step 1: validate + count the attempt (committed even if the check fails).
    // Errors that must persist a change (delete) are RETURNED and thrown after commit;
    // throwing inside the transaction would roll the delete back.
    const ch = await this.db.tx(async (q): Promise<LinkError | { account_id: string; online_id: string; code: string; attempts: number }> => {
      const { rows } = await q.query<{
        account_id: string;
        online_id: string;
        code: string;
        attempts: number;
        expired: boolean;
        too_soon: boolean;
      }>(
        `SELECT account_id, online_id, code, attempts, expires_at < now() AS expired,
                (last_attempt_at IS NOT NULL AND last_attempt_at > now() - make_interval(secs => $2)) AS too_soon
           FROM link_challenges WHERE user_id = $1 FOR UPDATE`,
        [userId, this.cfg.LINK_MIN_VERIFY_GAP_SEC],
      );
      const c = rows[0];
      if (!c) throw new LinkError(404, "NO_CHALLENGE", "Start linking first.");
      if (c.expired) {
        await q.query(`DELETE FROM link_challenges WHERE user_id = $1`, [userId]);
        return new LinkError(410, "CODE_EXPIRED", "Your code expired. Start again to get a new one.");
      }
      if (c.attempts >= this.cfg.LINK_MAX_VERIFY_ATTEMPTS) {
        await q.query(`DELETE FROM link_challenges WHERE user_id = $1`, [userId]);
        return new LinkError(429, "TOO_MANY_ATTEMPTS", "Too many verification tries. Start again.");
      }
      if (c.too_soon)
        throw new LinkError(429, "SLOW_DOWN", `Wait ${this.cfg.LINK_MIN_VERIFY_GAP_SEC} seconds between tries.`);
      await q.query(`UPDATE link_challenges SET attempts = attempts + 1, last_attempt_at = now() WHERE user_id = $1`, [userId]);
      return c;
    });
    if (ch instanceof LinkError) throw ch;

    // Step 2: read About Me by accountId (never by online ID: a rename can't swap accounts).
    let profile;
    try {
      profile = await this.psn.getProfile(ch.account_id, { interactive: true });
    } catch (e) {
      if (isPsnError(e, "not_found")) throw new LinkError(404, "PSN_NOT_FOUND", "That PSN account no longer exists.");
      if (isPsnError(e, "private"))
        throw new LinkError(403, "PROFILE_PRIVATE", "We can't see your PSN profile. Set profile visibility to Anyone, then retry.");
      throw e;
    }

    if (!aboutMeContainsCode(profile.aboutMe, ch.code)) {
      await this.db.query(`INSERT INTO link_events (user_id, account_id, event) VALUES ($1, $2, 'verify_failed')`, [userId, ch.account_id]);
      throw new LinkError(400, "CODE_NOT_FOUND", `We couldn't find ${ch.code} in your About Me yet. PSN can take a minute to update after saving.`, {
        attemptsLeft: Math.max(0, this.cfg.LINK_MAX_VERIFY_ATTEMPTS - ch.attempts - 1),
      });
    }

    // Step 3: bind atomically. Challenge must still be the same one we checked.
    const result = await this.db.tx(async (q) => {
      const still = await q.query(
        `DELETE FROM link_challenges WHERE user_id = $1 AND account_id = $2 AND code = $3 RETURNING 1`,
        [userId, ch.account_id, ch.code],
      );
      if (!still.rows.length) throw new LinkError(409, "CHALLENGE_CHANGED", "Your link request changed. Start again.");

      const mine = await q.query<{ account_id: string }>(`SELECT account_id FROM psn_links WHERE user_id = $1 FOR UPDATE`, [userId]);
      if (mine.rows[0] && mine.rows[0].account_id !== ch.account_id)
        throw new LinkError(409, "ALREADY_LINKED", "You linked a different PSN account meanwhile. Unlink it first.");

      // Latest proof wins: move the account from its previous owner.
      const prevOwner = await q.query<{ user_id: string }>(
        `DELETE FROM psn_links WHERE account_id = $1 AND user_id <> $2 RETURNING user_id`,
        [ch.account_id, userId],
      );
      if (prevOwner.rows[0]) await this.event(q, prevOwner.rows[0].user_id, ch.account_id, "link_transferred_away", { to: userId });

      await q.query(
        `INSERT INTO psn_links (user_id, account_id, online_id) VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET online_id = EXCLUDED.online_id, verified_at = now()`,
        [userId, ch.account_id, profile.onlineId],
      );
      await q.query(
        `INSERT INTO psn_accounts (account_id, online_id, avatar_url, is_plus) VALUES ($1, $2, $3, $4)
         ON CONFLICT (account_id) DO UPDATE SET online_id = EXCLUDED.online_id, avatar_url = EXCLUDED.avatar_url,
           is_plus = EXCLUDED.is_plus, updated_at = now()`,
        [ch.account_id, profile.onlineId, profile.avatarUrl, profile.isPlus],
      );
      await this.event(q, userId, ch.account_id, "linked", { transferredFrom: prevOwner.rows[0]?.user_id ?? null });
      return { accountId: ch.account_id, onlineId: profile.onlineId, transferred: !!prevOwner.rows[0] };
    });

    await this.queue.enqueue(result.accountId, "full_sync", PRIORITY.verifyFollowUp);
    await this.queue.enqueue(result.accountId, "presence", PRIORITY.verifyFollowUp);
    this.log.info({ userId, accountId: result.accountId, transferred: result.transferred }, "psn account linked");
    return result;
  }

  /** Unlink and erase everything stored about that PSN account. */
  async unlink(userId: string) {
    const accountId = await this.db.tx(async (q) => {
      await q.query(`DELETE FROM link_challenges WHERE user_id = $1`, [userId]);
      const { rows } = await q.query<{ account_id: string }>(`DELETE FROM psn_links WHERE user_id = $1 RETURNING account_id`, [userId]);
      const id = rows[0]?.account_id;
      if (!id) return null;
      await q.query(`DELETE FROM psn_accounts WHERE account_id = $1`, [id]); // cascades games + trophies
      await q.query(`DELETE FROM sync_jobs WHERE account_id = $1`, [id]);
      await this.event(q, userId, id, "unlinked");
      return id;
    });
    return { unlinked: !!accountId };
  }

  async status(userId: string) {
    const link = await this.db.query<{
      account_id: string;
      online_id: string;
      visibility: string;
      verified_at: Date;
      games_visible: boolean | null;
      trophies_visible: boolean | null;
      presence_visible: boolean | null;
      last_full_sync_at: Date | null;
      last_sync_error: string | null;
    }>(
      `SELECT l.account_id, l.online_id, l.visibility, l.verified_at,
              a.games_visible, a.trophies_visible, a.presence_visible, a.last_full_sync_at, a.last_sync_error
         FROM psn_links l LEFT JOIN psn_accounts a ON a.account_id = l.account_id WHERE l.user_id = $1`,
      [userId],
    );
    const l = link.rows[0];
    if (l) {
      const fixes: string[] = [];
      if (l.games_visible === false) fixes.push(PRIVACY_FIXES.games);
      if (l.trophies_visible === false) fixes.push(PRIVACY_FIXES.trophies);
      if (l.presence_visible === false) fixes.push(PRIVACY_FIXES.presence);
      return {
        state: "linked" as const,
        onlineId: l.online_id,
        visibility: l.visibility,
        verifiedAt: l.verified_at.toISOString(),
        sync: { lastSyncedAt: l.last_full_sync_at?.toISOString() ?? null, pending: !l.last_full_sync_at, error: l.last_sync_error },
        privacy: { games: l.games_visible, trophies: l.trophies_visible, presence: l.presence_visible, fixes },
      };
    }
    const ch = await this.db.query<{ online_id: string; code: string; expires_at: Date }>(
      `SELECT online_id, code, expires_at FROM link_challenges WHERE user_id = $1 AND expires_at > now()`,
      [userId],
    );
    const c = ch.rows[0];
    if (c) return { state: "pending" as const, onlineId: c.online_id, code: c.code, expiresAt: c.expires_at.toISOString() };
    return { state: "unlinked" as const };
  }

  async setVisibility(userId: string, visibility: "public" | "private") {
    const { rows } = await this.db.query(`UPDATE psn_links SET visibility = $2 WHERE user_id = $1 RETURNING 1`, [userId, visibility]);
    if (!rows.length) throw new LinkError(404, "NOT_LINKED", "No PSN account linked.");
  }

  /** User-requested refresh, at most once per 5 minutes. */
  async requestRefresh(userId: string) {
    const { rows } = await this.db.query<{ account_id: string; recent: boolean }>(
      `SELECT l.account_id,
              EXISTS (SELECT 1 FROM link_events e WHERE e.user_id = l.user_id AND e.event = 'manual_refresh'
                       AND e.at > now() - interval '5 minutes') AS recent
         FROM psn_links l WHERE l.user_id = $1`,
      [userId],
    );
    const r = rows[0];
    if (!r) throw new LinkError(404, "NOT_LINKED", "No PSN account linked.");
    if (r.recent) throw new LinkError(429, "SLOW_DOWN", "You can refresh once every 5 minutes.");
    await this.db.query(`INSERT INTO link_events (user_id, account_id, event) VALUES ($1, $2, 'manual_refresh')`, [userId, r.account_id]);
    await this.queue.enqueue(r.account_id, "full_sync", PRIORITY.manualRefresh);
    await this.queue.enqueue(r.account_id, "presence", PRIORITY.manualRefresh);
    return { queued: true };
  }
}
