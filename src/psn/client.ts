import { z } from "zod";
import { isoDurationToSeconds } from "./duration.js";
import { PsnError } from "./errors.js";
import { psnRequest, type FetchLike } from "./http.js";
import type { CallOptions, TokenCaller } from "./caller.js";

// ------------------------------------------------------------------ our shapes

export interface PsnIdentity {
  accountId: string;
  onlineId: string;
}
export interface PsnProfile extends PsnIdentity {
  aboutMe: string;
  avatarUrl: string | null;
  isPlus: boolean;
}
export interface TrophyCounts {
  platinum: number;
  gold: number;
  silver: number;
  bronze: number;
}
export interface TrophySummary {
  level: number;
  progress: number;
  tier: number;
  earned: TrophyCounts;
}
export interface TrophyTitle {
  npCommunicationId: string;
  /** "trophy" (PS3/PS4/Vita) or "trophy2" (PS5); needed for per-trophy calls */
  npServiceName?: string | null;
  name: string;
  iconUrl: string | null;
  platform: string | null;
  progress: number;
  earned: TrophyCounts;
  defined: TrophyCounts | null;
  lastUpdated: string | null;
}
export type GamePlatform = "PS5" | "PS4" | "PC" | "other";
export interface PlayedGame {
  titleId: string;
  name: string;
  imageUrl: string | null;
  platform: GamePlatform;
  /** false for media/non-game apps (Netflix, YouTube, VR demos...) that PSN lists alongside games. */
  isGame: boolean;
  category: string | null;
  playCount: number;
  playSeconds: number;
  firstPlayed: string | null;
  lastPlayed: string | null;
  /**
   * Sony's store-wide game ID. Verified live: every regional version AND the PS4/PS5 versions of a
   * game share one concept (Fallout 4: CUSA02557 + PPSA09016 + 9 regional IDs -> concept 201511).
   */
  conceptId: number | null;
  conceptName: string | null;
  /** every title ID (all regions/platforms) Sony lists under this concept */
  conceptTitleIds: string[];
}
/** One trophy list attached to a title ID (from the npTitleIds lookup). */
export interface TitleTrophyLink {
  titleId: string;
  npCommunicationId: string;
  npServiceName: string | null;
  name: string;
  progress: number;
  earned: TrophyCounts | null;
}
export type TrophyType = "platinum" | "gold" | "silver" | "bronze";

/** Static definition of one trophy (same for every player). */
export interface TrophyDef {
  trophyId: number;
  groupId: string;
  type: TrophyType;
  hidden: boolean;
  name: string;
  detail: string;
  iconUrl: string | null;
  /** progress trophies (PS5): how much is needed, e.g. "10" kills */
  progressTarget: number | null;
}
export interface TrophyGroupDef {
  groupId: string;
  name: string;
  iconUrl: string | null;
  defined: TrophyCounts;
}
/** Every trophy of one trophy list (npCommunicationId), with names, icons and groups. */
export interface TrophyListDefs {
  npCommunicationId: string;
  npServiceName: string;
  trophySetVersion: string | null;
  name: string | null;
  iconUrl: string | null;
  platform: string | null;
  groups: TrophyGroupDef[];
  trophies: TrophyDef[];
}
/** One player's state for one trophy. */
export interface UserTrophy {
  trophyId: number;
  earned: boolean;
  earnedAt: string | null;
  /** % of all PSN players who earned it */
  earnedRate: number | null;
  /** Sony grade: 0 ultra rare, 1 very rare, 2 rare, 3 common */
  rare: number | null;
  progress: number | null;
  progressRate: number | null;
  progressedAt: string | null;
}
export interface UserTrophyList {
  npCommunicationId: string;
  npServiceName: string;
  trophySetVersion: string | null;
  lastUpdated: string | null;
  trophies: UserTrophy[];
}
export interface Presence {
  online: boolean;
  platform: string | null;
  lastOnline: string | null;
  nowPlaying: { titleId: string; name: string; iconUrl: string | null; platform: string | null }[];
}
export interface Page<T> {
  items: T[];
  nextOffset: number | null;
  total: number | null;
}

/** Everything the app needs from PSN. Implemented by HTTP today; an official Sony API later; a fake in tests. */
export interface PsnClient {
  resolveOnlineId(onlineId: string, o?: CallOptions): Promise<PsnIdentity>;
  getProfile(accountId: string, o?: CallOptions): Promise<PsnProfile>;
  getTrophySummary(accountId: string, o?: CallOptions): Promise<TrophySummary>;
  getTrophyTitles(accountId: string, offset: number, limit: number, o?: CallOptions): Promise<Page<TrophyTitle>>;
  getPlayedGames(accountId: string, offset: number, limit: number, o?: CallOptions): Promise<Page<PlayedGame>>;
  getPresence(accountId: string, o?: CallOptions): Promise<Presence>;
  /**
   * Presence for many accounts in ONE request. Accounts PSN doesn't return
   * (private, unknown) are simply absent from the map.
   */
  getPresences(accountIds: string[], o?: CallOptions): Promise<Map<string, Presence>>;
  /**
   * Which trophy list(s) belong to these title IDs, with this user's progress.
   * Sony allows at most 5 title IDs per call. Titles without a trophy list are absent.
   */
  getTrophyListsForTitles(accountId: string, titleIds: string[], o?: CallOptions): Promise<TitleTrophyLink[]>;
  /** Names, details, icons and groups of every trophy in a list. Same for every player: cache globally. */
  getTrophyListDefs(npCommunicationId: string, npServiceName: string, o?: CallOptions): Promise<TrophyListDefs>;
  /** Which trophies of a list this player earned, when, progress and rarity. PSN privacy applies. */
  getUserTrophies(accountId: string, npCommunicationId: string, npServiceName: string, o?: CallOptions): Promise<UserTrophyList>;
}

// ------------------------------------------------------------------ validation

export const ONLINE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{2,15}$/;
export const ACCOUNT_ID_RE = /^\d{1,24}$/;
/** Trophy list ID. Title IDs (CUSA…/PPSA…) look similar but never start with NPWR. */
export const NP_COMM_ID_RE = /^NPWR\d{5}_\d{2}$/;
export const TROPHY_SERVICES = ["trophy", "trophy2"] as const;

/** "trophy2" for PS5 lists, "trophy" for PS4/PS3/Vita. Prefer what Sony sent with the list. */
export function trophyServiceOf(t: { npServiceName?: string | null; platform?: string | null }): string {
  if (t.npServiceName === "trophy" || t.npServiceName === "trophy2") return t.npServiceName;
  return /PS5/i.test(t.platform ?? "") ? "trophy2" : "trophy";
}

function assertTrophyList(npCommunicationId: string, npServiceName: string) {
  if (!NP_COMM_ID_RE.test(npCommunicationId)) throw new PsnError("bad_request", "Invalid trophy list ID");
  if (!(TROPHY_SERVICES as readonly string[]).includes(npServiceName)) throw new PsnError("bad_request", "Invalid npServiceName");
}

function assertAccountId(id: string) {
  if (!ACCOUNT_ID_RE.test(id)) throw new PsnError("bad_request", "Invalid PSN accountId");
}

/** Parse leniently (unknown fields ignored) but fail loudly when required fields vanish. */
function parse<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
  const r = schema.safeParse(data);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new PsnError("schema", `PSN ${what} response changed shape at "${issue?.path.join(".")}": ${issue?.message}`);
  }
  return r.data;
}

const num = z.coerce.number().catch(0);
const str = z.string();
const optStr = z.string().nullish().transform((v) => v ?? null);
const counts = z
  .object({ platinum: num, gold: num, silver: num, bronze: num })
  .partial()
  .transform((c) => ({ platinum: c.platinum ?? 0, gold: c.gold ?? 0, silver: c.silver ?? 0, bronze: c.bronze ?? 0 }));

const legacyProfileSchema = z.object({
  profile: z.object({ accountId: z.union([str, z.number()]).transform(String), onlineId: str }),
});

const searchSchema = z.object({
  domainResponses: z
    .array(
      z.object({
        results: z
          .array(z.object({ socialMetadata: z.object({ accountId: z.union([str, z.number()]).transform(String), onlineId: str }) }))
          .nullish(),
      }),
    )
    .default([]),
});

const profileSchema = z.object({
  onlineId: str,
  aboutMe: z.string().nullish(),
  avatars: z.array(z.object({ size: z.string().nullish(), url: z.string() })).nullish(),
  isPlus: z.boolean().nullish(),
});

const trophySummarySchema = z.object({
  trophyLevel: z.coerce.number(),
  progress: num,
  tier: num,
  earnedTrophies: counts,
});

const trophyTitlesSchema = z.object({
  trophyTitles: z.array(
    z.object({
      npCommunicationId: str,
      npServiceName: optStr,
      trophyTitleName: str,
      trophyTitleIconUrl: optStr,
      trophyTitlePlatform: optStr,
      progress: num,
      earnedTrophies: counts,
      definedTrophies: counts.nullish(),
      lastUpdatedDateTime: optStr,
    }),
  ),
  totalItemCount: z.number().nullish(),
  nextOffset: z.number().nullish(),
});

const gamesSchema = z.object({
  titles: z.array(
    z.object({
      titleId: str,
      name: str,
      localizedName: z.string().nullish(),
      imageUrl: z.string().nullish(),
      localizedImageUrl: z.string().nullish(),
      category: z.string().nullish(),
      playCount: num,
      playDuration: z.string().nullish(),
      firstPlayedDateTime: optStr,
      lastPlayedDateTime: optStr,
      // lenient: a malformed concept must never break the whole game list
      concept: z
        .object({
          id: z.coerce.number().int().positive().nullish().catch(null),
          name: z.string().nullish().catch(null),
          titleIds: z.array(z.string()).nullish().catch(null),
        })
        .nullish()
        .catch(null),
    }),
  ),
  totalItemCount: z.number().nullish(),
  nextOffset: z.number().nullish(),
});

const titleTrophyLinksSchema = z.object({
  titles: z
    .array(
      z.object({
        npTitleId: str,
        trophyTitles: z
          .array(
            z.object({
              npCommunicationId: str,
              npServiceName: z.string().nullish(),
              trophyTitleName: z.string().nullish(),
              progress: num,
              earnedTrophies: counts.nullish(),
            }),
          )
          .nullish(),
      }),
    )
    .default([]),
});

const trophyType = z
  .string()
  .transform((v) => v.toLowerCase())
  .pipe(z.enum(["platinum", "gold", "silver", "bronze"]));
const optNum = z.coerce.number().nullish().catch(null).transform((v) => (v === undefined || v === null || Number.isNaN(v) ? null : v));

const trophyDefsSchema = z.object({
  trophySetVersion: optStr,
  totalItemCount: z.number().nullish(),
  trophies: z.array(
    z.object({
      trophyId: z.coerce.number().int(),
      trophyHidden: z.boolean().nullish(),
      trophyType,
      trophyName: z.string().nullish(),
      trophyDetail: z.string().nullish(),
      trophyIconUrl: optStr,
      trophyGroupId: z.string().nullish(),
      trophyProgressTargetValue: optNum,
    }),
  ),
});

const trophyGroupDefsSchema = z.object({
  trophyTitleName: optStr,
  trophyTitleIconUrl: optStr,
  trophyTitlePlatform: optStr,
  trophySetVersion: optStr,
  trophyGroups: z
    .array(
      z.object({
        trophyGroupId: str,
        trophyGroupName: z.string().nullish(),
        trophyGroupIconUrl: optStr,
        definedTrophies: counts.nullish(),
      }),
    )
    .default([]),
});

const userTrophiesSchema = z.object({
  trophySetVersion: optStr,
  lastUpdatedDateTime: optStr,
  totalItemCount: z.number().nullish(),
  trophies: z.array(
    z.object({
      trophyId: z.coerce.number().int(),
      earned: z.boolean().nullish(),
      earnedDateTime: optStr,
      trophyEarnedRate: optNum,
      trophyRare: optNum,
      progress: optNum,
      progressRate: optNum,
      progressedDateTime: optStr,
    }),
  ),
});

/** "Grand Theft Auto V (PlayStation®5)" -> "Grand Theft Auto V". Concept names sometimes carry a platform tag. */
export function cleanGameName(name: string): string {
  const cleaned = name
    .replace(/\s*[(\[]\s*(PlayStation\s*®?\s*[45]|PS[45](\s*(&|and|\/)\s*PS[45])?|PS5™|PS4™)\s*[)\]]\s*$/i, "")
    .replace(/[®™]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || name.trim();
}

const basicPresenceShape = {
    primaryPlatformInfo: z
      .object({ onlineStatus: z.string().nullish(), platform: z.string().nullish(), lastOnlineDate: z.string().nullish() })
      .nullish(),
    onlineStatus: z.string().nullish(),
    platform: z.string().nullish(),
    lastOnlineDate: z.string().nullish(),
    gameTitleInfoList: z
      .array(
        z.object({
          npTitleId: z.string().nullish(),
          titleName: z.string().nullish(),
          launchPlatform: z.string().nullish(),
          format: z.string().nullish(),
          conceptIconUrl: z.string().nullish(),
          npTitleIconUrl: z.string().nullish(),
        }),
      )
      .nullish(),
};
const presenceSchema = z.object({ basicPresence: z.object(basicPresenceShape) });
const batchPresenceSchema = z
  .object({
    basicPresences: z.array(z.object({ accountId: z.union([str, z.number()]).transform(String), ...basicPresenceShape })).optional(),
    presences: z.array(z.object({ accountId: z.union([str, z.number()]).transform(String), ...basicPresenceShape })).optional(),
  })
  .refine((v) => Array.isArray(v.basicPresences) || Array.isArray(v.presences), "no presence array");

type RawPresence = z.infer<z.ZodObject<typeof basicPresenceShape>>;

function toPresence(b: RawPresence): Presence {
  const status = b.primaryPlatformInfo?.onlineStatus ?? b.onlineStatus;
  return {
    online: status === "online",
    platform: b.primaryPlatformInfo?.platform ?? b.platform ?? null,
    lastOnline: b.primaryPlatformInfo?.lastOnlineDate ?? b.lastOnlineDate ?? null,
    nowPlaying: (b.gameTitleInfoList ?? [])
      .filter((g) => g.titleName)
      .map((g) => ({
        titleId: g.npTitleId ?? "",
        name: g.titleName!,
        iconUrl: g.conceptIconUrl ?? g.npTitleIconUrl ?? null,
        platform: g.launchPlatform ?? g.format ?? null,
      })),
  };
}

/** Max account IDs per batch presence request: chiaki-ng and Darktide's PSN WebAPI both chunk at 100. */
export const PRESENCE_BATCH_SIZE = 100;

/**
 * Platform from PSN's category, falling back to the title ID prefix.
 * Verified live: real games come back as category "unknown" / "not_found" (e.g. Control, Ghost Recon).
 */
export function platformOf(category: string | null | undefined, titleId = ""): GamePlatform {
  if (category === "ps5_native_game") return "PS5";
  if (category === "ps4_game") return "PS4";
  if (category === "pspc_game") return "PC";
  if (/^PPSA/i.test(titleId)) return "PS5";
  if (/^CUSA/i.test(titleId)) return "PS4";
  return "other";
}

/**
 * Verified live categories: ps4_game, ps5_native_game, unknown, not_found (games) and
 * ps5_native_media_app, ps5_web_based_media_app, ps4_videoservice_web_app, ps4_nongame_mini_app (not games).
 */
export function isGameCategory(category: string | null | undefined): boolean {
  if (!category) return true;
  return !/media_app|videoservice|web_app|nongame|_app$/i.test(category);
}

function nextOffsetOf(offset: number, got: number, next: number | null | undefined, total: number | null | undefined) {
  if (got === 0) return null;
  if (typeof next === "number" && next > offset) return next;
  if (typeof total === "number" && offset + got < total) return offset + got;
  return null;
}

// ------------------------------------------------------------------ HTTP impl

const M = "https://m.np.playstation.com/api";
const LEGACY = "https://us-prof.np.community.playstation.net/userProfile/v1/users";

export class HttpPsnClient implements PsnClient {
  constructor(
    private caller: TokenCaller,
    private timeoutMs: number,
    private fetchImpl: FetchLike = fetch,
  ) {}

  private get<T>(url: string, o?: CallOptions, method: "GET" | "POST" = "GET", body?: unknown): Promise<T> {
    return this.caller.call(
      (accessToken) => psnRequest<T>({ url, accessToken, method, body, timeoutMs: this.timeoutMs }, this.fetchImpl),
      o,
    );
  }

  async resolveOnlineId(onlineId: string, o?: CallOptions): Promise<PsnIdentity> {
    if (!ONLINE_ID_RE.test(onlineId)) throw new PsnError("bad_request", "That is not a valid PSN online ID");

    // Exact lookup by name first. (Legacy endpoint, but the only exact-match one.)
    try {
      const raw = await this.get(`${LEGACY}/${encodeURIComponent(onlineId)}/profile2?fields=accountId,onlineId`, o);
      const p = parse(legacyProfileSchema, raw, "profile2").profile;
      if (p.onlineId.toLowerCase() === onlineId.toLowerCase()) return { accountId: p.accountId, onlineId: p.onlineId };
    } catch (e) {
      // fall through to search only when the legacy endpoint can't answer
      if (!(e instanceof PsnError) || !["not_found", "schema", "bad_request", "private"].includes(e.kind)) throw e;
    }

    const raw = await this.get(`${M}/search/v1/universalSearch`, o, "POST", {
      searchTerm: onlineId,
      domainRequests: [{ domain: "SocialAllAccounts" }],
    });
    const hit = parse(searchSchema, raw, "search")
      .domainResponses.flatMap((d) => d.results ?? [])
      .map((r) => r.socialMetadata)
      .find((m) => m.onlineId.toLowerCase() === onlineId.toLowerCase());
    if (!hit) throw new PsnError("not_found", `No PSN account named "${onlineId}"`);
    return { accountId: hit.accountId, onlineId: hit.onlineId };
  }

  async getProfile(accountId: string, o?: CallOptions): Promise<PsnProfile> {
    assertAccountId(accountId);
    const p = parse(profileSchema, await this.get(`${M}/userProfile/v1/internal/users/${accountId}/profiles`, o), "profile");
    const sizeRank = (s?: string | null) => ({ xl: 4, l: 3, m: 2, s: 1 })[(s ?? "").toLowerCase()] ?? 0;
    const avatar = [...(p.avatars ?? [])].sort((a, b) => sizeRank(b.size) - sizeRank(a.size))[0];
    return { accountId, onlineId: p.onlineId, aboutMe: p.aboutMe ?? "", avatarUrl: avatar?.url ?? null, isPlus: !!p.isPlus };
  }

  async getTrophySummary(accountId: string, o?: CallOptions): Promise<TrophySummary> {
    assertAccountId(accountId);
    const s = parse(trophySummarySchema, await this.get(`${M}/trophy/v1/users/${accountId}/trophySummary`, o), "trophySummary");
    return { level: s.trophyLevel, progress: s.progress, tier: s.tier, earned: s.earnedTrophies };
  }

  async getTrophyTitles(accountId: string, offset: number, limit: number, o?: CallOptions): Promise<Page<TrophyTitle>> {
    assertAccountId(accountId);
    const r = parse(
      trophyTitlesSchema,
      await this.get(`${M}/trophy/v1/users/${accountId}/trophyTitles?limit=${limit}&offset=${offset}`, o),
      "trophyTitles",
    );
    return {
      items: r.trophyTitles.map((t) => ({
        npCommunicationId: t.npCommunicationId,
        npServiceName: t.npServiceName,
        name: t.trophyTitleName,
        iconUrl: t.trophyTitleIconUrl,
        platform: t.trophyTitlePlatform,
        progress: t.progress,
        earned: t.earnedTrophies,
        defined: t.definedTrophies ?? null,
        lastUpdated: t.lastUpdatedDateTime,
      })),
      nextOffset: nextOffsetOf(offset, r.trophyTitles.length, r.nextOffset, r.totalItemCount),
      total: r.totalItemCount ?? null,
    };
  }

  async getPlayedGames(accountId: string, offset: number, limit: number, o?: CallOptions): Promise<Page<PlayedGame>> {
    assertAccountId(accountId);
    const r = parse(
      gamesSchema,
      await this.get(`${M}/gamelist/v2/users/${accountId}/titles?limit=${limit}&offset=${offset}`, o),
      "gamelist",
    );
    return {
      items: r.titles.map((t) => ({
        titleId: t.titleId,
        name: t.localizedName || t.name,
        imageUrl: t.localizedImageUrl || t.imageUrl || null,
        platform: platformOf(t.category, t.titleId),
        isGame: isGameCategory(t.category),
        category: t.category ?? null,
        playCount: t.playCount,
        playSeconds: isoDurationToSeconds(t.playDuration),
        firstPlayed: t.firstPlayedDateTime,
        lastPlayed: t.lastPlayedDateTime,
        conceptId: t.concept?.id ?? null,
        conceptName: t.concept?.name ?? null,
        conceptTitleIds: t.concept?.titleIds ?? [],
      })),
      nextOffset: nextOffsetOf(offset, r.titles.length, r.nextOffset, r.totalItemCount),
      total: r.totalItemCount ?? null,
    };
  }

  async getTrophyListsForTitles(accountId: string, titleIds: string[], o?: CallOptions): Promise<TitleTrophyLink[]> {
    assertAccountId(accountId);
    const ids = [...new Set(titleIds)];
    if (ids.length === 0) return [];
    if (ids.length > 5) throw new PsnError("bad_request", "At most 5 title IDs per trophy-list lookup");
    for (const id of ids) if (!/^[A-Z]{4}\d{5}_\d{2}$/.test(id)) throw new PsnError("bad_request", `Invalid title ID ${id}`);
    const r = parse(
      titleTrophyLinksSchema,
      await this.get(`${M}/trophy/v1/users/${accountId}/titles/trophyTitles?npTitleIds=${ids.join(",")}`, o),
      "trophyTitles by title",
    );
    return r.titles.flatMap((t) =>
      (t.trophyTitles ?? []).map((l) => ({
        titleId: t.npTitleId,
        npCommunicationId: l.npCommunicationId,
        npServiceName: l.npServiceName ?? null,
        name: l.trophyTitleName ?? "",
        progress: l.progress,
        earned: l.earnedTrophies ?? null,
      })),
    );
  }

  /**
   * Page through a trophyGroups/all/trophies list. Sony returns the whole list when no limit
   * is sent; the loop only matters if it ever starts paging (totalItemCount > returned).
   */
  private async allTrophies<T extends { trophies: unknown[]; totalItemCount?: number | null }>(
    base: string,
    schema: z.ZodType<T>,
    what: string,
    o?: CallOptions,
  ): Promise<T> {
    const first = parse(schema, await this.get(base, o), what);
    for (let page = 0; page < 10; page++) {
      const total = first.totalItemCount ?? 0;
      if (first.trophies.length >= total) break;
      const next = parse(schema, await this.get(`${base}&offset=${first.trophies.length}`, o), what);
      if (!next.trophies.length) break;
      first.trophies.push(...next.trophies);
    }
    return first;
  }

  async getTrophyListDefs(npCommunicationId: string, npServiceName: string, o?: CallOptions): Promise<TrophyListDefs> {
    assertTrophyList(npCommunicationId, npServiceName);
    const qs = `npServiceName=${npServiceName}`;
    const base = `${M}/trophy/v1/npCommunicationIds/${npCommunicationId}`;
    const [defs, groups] = await Promise.all([
      this.allTrophies(`${base}/trophyGroups/all/trophies?${qs}`, trophyDefsSchema, "trophy definitions", o),
      this.get(`${base}/trophyGroups?${qs}`, o).then((r) => parse(trophyGroupDefsSchema, r, "trophy groups")),
    ]);
    return {
      npCommunicationId,
      npServiceName,
      trophySetVersion: defs.trophySetVersion ?? groups.trophySetVersion,
      name: groups.trophyTitleName,
      iconUrl: groups.trophyTitleIconUrl,
      platform: groups.trophyTitlePlatform,
      groups: groups.trophyGroups.map((g) => ({
        groupId: g.trophyGroupId,
        name: g.trophyGroupName ?? (g.trophyGroupId === "default" ? groups.trophyTitleName ?? "" : g.trophyGroupId),
        iconUrl: g.trophyGroupIconUrl,
        defined: g.definedTrophies ?? { platinum: 0, gold: 0, silver: 0, bronze: 0 },
      })),
      trophies: defs.trophies.map((t) => ({
        trophyId: t.trophyId,
        groupId: t.trophyGroupId ?? "default",
        type: t.trophyType,
        hidden: !!t.trophyHidden,
        name: t.trophyName ?? "",
        detail: t.trophyDetail ?? "",
        iconUrl: t.trophyIconUrl,
        progressTarget: t.trophyProgressTargetValue,
      })),
    };
  }

  async getUserTrophies(accountId: string, npCommunicationId: string, npServiceName: string, o?: CallOptions): Promise<UserTrophyList> {
    assertAccountId(accountId);
    assertTrophyList(npCommunicationId, npServiceName);
    const r = await this.allTrophies(
      `${M}/trophy/v1/users/${accountId}/npCommunicationIds/${npCommunicationId}/trophyGroups/all/trophies?npServiceName=${npServiceName}`,
      userTrophiesSchema,
      "user trophies",
      o,
    );
    return {
      npCommunicationId,
      npServiceName,
      trophySetVersion: r.trophySetVersion,
      lastUpdated: r.lastUpdatedDateTime,
      trophies: r.trophies.map((t) => ({
        trophyId: t.trophyId,
        earned: !!t.earned,
        earnedAt: t.earnedDateTime,
        earnedRate: t.trophyEarnedRate,
        rare: t.trophyRare,
        progress: t.progress,
        progressRate: t.progressRate,
        progressedAt: t.progressedDateTime,
      })),
    };
  }

  async getPresence(accountId: string, o?: CallOptions): Promise<Presence> {
    assertAccountId(accountId);
    const raw = await this.get(`${M}/userProfile/v1/internal/users/${accountId}/basicPresences?type=primary`, o);
    return toPresence(parse(presenceSchema, raw, "presence").basicPresence);
  }

  /**
   * Batch endpoint used by the PlayStation App's friends list (documented by PSNAWP 3.x
   * `Client.get_presences`): userProfile/v2 basicPresences?accountIds=a,b,c
   */
  async getPresences(accountIds: string[], o?: CallOptions): Promise<Map<string, Presence>> {
    const ids = [...new Set(accountIds)];
    ids.forEach(assertAccountId);
    if (ids.length === 0) return new Map();
    if (ids.length > PRESENCE_BATCH_SIZE) throw new PsnError("bad_request", `At most ${PRESENCE_BATCH_SIZE} accounts per batch`);
    const qs = new URLSearchParams({
      type: "primary",
      accountIds: ids.join(","),
      platforms: "PS4,PS5,MOBILE_APP,PSPC",
      withOwnGameTitleInfo: "true",
    });
    const r = parse(batchPresenceSchema, await this.get(`${M}/userProfile/v2/internal/users/basicPresences?${qs}`, o), "batch presence");
    const out = new Map<string, Presence>();
    const wanted = new Set(ids);
    for (const p of r.basicPresences ?? r.presences ?? []) if (wanted.has(p.accountId)) out.set(p.accountId, toPresence(p));
    return out;
  }
}
