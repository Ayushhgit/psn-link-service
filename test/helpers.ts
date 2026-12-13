import { randomBytes } from "node:crypto";
import { sign } from "hono/jwt";
import { loadConfig, type Config } from "../src/config.js";
import { buildContainer, type Overrides } from "../src/container.js";
import { connect, type Db } from "../src/db/index.js";
import { createLogger } from "../src/log.js";
import type { PsnAuthProvider, PsnTokens } from "../src/psn/auth.js";
import type {
  Page,
  PlayedGame,
  Presence,
  PsnClient,
  PsnIdentity,
  PsnProfile,
  TrophySummary,
  TrophyTitle,
  TitleTrophyLink,
  TrophyListDefs,
  UserTrophyList,
} from "../src/psn/client.js";
import { PsnError } from "../src/psn/errors.js";

export const SECRETS = {
  TOKEN_ENC_KEY: randomBytes(32).toString("base64"),
  JWT_SECRET: "x".repeat(40),
  ADMIN_TOKEN: "a".repeat(40),
};

export function testConfig(over: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "pglite://memory",
    LOG_LEVEL: "fatal",
    PSN_MIN_INTERVAL_MS: "250",
    LINK_MIN_VERIFY_GAP_SEC: "0",
    ...SECRETS,
    ...over,
  });
}

export const silentLog = createLogger("silent");

const dbCache: { db?: Promise<Db> } = {};
/** One in-memory Postgres per test file; wiped between tests. */
export async function sharedDb(): Promise<Db> {
  dbCache.db ??= connect("pglite://memory");
  return dbCache.db;
}

export async function resetDb(db: Db) {
  const { rows } = await db.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`,
  );
  if (rows.length) await db.query(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
}

export async function testContainer(over: Record<string, string> = {}, o: Overrides = {}) {
  const db = o.db ?? (await sharedDb());
  const c = await buildContainer(testConfig(over), silentLog, { ...o, db });
  await resetDb(db);
  return c;
}

export async function userToken(sub: string, opts: { ttlSec?: number; aud?: string; iss?: string; secret?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    { sub, iss: opts.iss ?? "gamer-app", aud: opts.aud ?? "psn-link", iat: now, exp: now + (opts.ttlSec ?? 600) },
    opts.secret ?? SECRETS.JWT_SECRET,
    "HS256",
  );
}

// ------------------------------------------------------------------ fake PSN

export interface FakeAccount {
  accountId: string;
  onlineId: string;
  aboutMe: string;
  avatarUrl: string | null;
  isPlus: boolean;
  profilePrivate?: boolean;
  gamesPrivate?: boolean;
  trophiesPrivate?: boolean;
  presencePrivate?: boolean;
  games: PlayedGame[];
  titles: TrophyTitle[];
  summary: TrophySummary;
  presence: Presence;
  /** title ID -> trophy list, for getTrophyListsForTitles */
  trophyLinks?: TitleTrophyLink[];
  /** npCommunicationId -> this player's trophies, for getUserTrophies */
  userTrophies?: Record<string, UserTrophyList>;
}

export function game(i: number, over: Partial<PlayedGame> = {}): PlayedGame {
  return {
    titleId: `PPSA${String(i).padStart(5, "0")}_00`,
    name: `Game ${i}`,
    imageUrl: `https://img/${i}.png`,
    platform: i % 2 ? "PS5" : "PS4",
    isGame: true,
    category: i % 2 ? "ps5_native_game" : "ps4_game",
    playCount: i,
    playSeconds: i * 3600,
    firstPlayed: new Date(Date.UTC(2023, 0, 1)).toISOString(),
    lastPlayed: new Date(Date.UTC(2024, 0, 1) + i * 86_400_000).toISOString(),
    conceptId: 900000 + i,
    conceptName: `Game ${i}`,
    conceptTitleIds: [`PPSA${String(i).padStart(5, "0")}_00`],
    ...over,
  };
}

export function title(i: number, over: Partial<TrophyTitle> = {}): TrophyTitle {
  return {
    npCommunicationId: `NPWR${String(i).padStart(5, "0")}_00`,
    name: `Trophies ${i}`,
    iconUrl: null,
    platform: "PS5",
    progress: i % 100,
    earned: { platinum: i % 2, gold: 1, silver: 2, bronze: 3 },
    defined: { platinum: 1, gold: 2, silver: 3, bronze: 4 },
    lastUpdated: new Date(Date.UTC(2024, 0, 1) + i * 86_400_000).toISOString(),
    ...over,
  };
}

export class FakePsn implements PsnClient {
  accounts = new Map<string, FakeAccount>();
  calls: string[] = [];
  /** Errors thrown by the next calls, in order. */
  failNext: PsnError[] = [];

  add(a: Partial<FakeAccount> & { accountId: string; onlineId: string }): FakeAccount {
    const acc: FakeAccount = {
      aboutMe: "",
      avatarUrl: "https://img/avatar.png",
      isPlus: true,
      games: [],
      titles: [],
      summary: { level: 300, progress: 50, tier: 3, earned: { platinum: 10, gold: 20, silver: 30, bronze: 40 } },
      presence: { online: true, platform: "PS5", lastOnline: null, nowPlaying: [{ titleId: "PPSA1", name: "Astro Bot", iconUrl: null, platform: "PS5" }] },
      ...a,
    };
    this.accounts.set(acc.accountId, acc);
    return acc;
  }

  private enter(name: string) {
    this.calls.push(name);
    const e = this.failNext.shift();
    if (e) throw e;
  }
  private acc(id: string) {
    const a = this.accounts.get(id);
    if (!a) throw new PsnError("not_found", "no account");
    return a;
  }
  count(name: string) {
    return this.calls.filter((c) => c === name).length;
  }

  async resolveOnlineId(onlineId: string): Promise<PsnIdentity> {
    this.enter("resolve");
    const a = [...this.accounts.values()].find((x) => x.onlineId.toLowerCase() === onlineId.toLowerCase());
    if (!a) throw new PsnError("not_found", "no such user");
    return { accountId: a.accountId, onlineId: a.onlineId };
  }
  async getProfile(id: string): Promise<PsnProfile> {
    this.enter("profile");
    const a = this.acc(id);
    if (a.profilePrivate) throw new PsnError("private", "private");
    return { accountId: a.accountId, onlineId: a.onlineId, aboutMe: a.aboutMe, avatarUrl: a.avatarUrl, isPlus: a.isPlus };
  }
  async getTrophySummary(id: string) {
    this.enter("summary");
    const a = this.acc(id);
    if (a.trophiesPrivate) throw new PsnError("private", "private");
    return a.summary;
  }
  async getTrophyTitles(id: string, offset: number, limit: number): Promise<Page<TrophyTitle>> {
    this.enter("titles");
    const a = this.acc(id);
    if (a.trophiesPrivate) throw new PsnError("private", "private");
    const sorted = [...a.titles].sort((x, y) => Date.parse(y.lastUpdated!) - Date.parse(x.lastUpdated!));
    const items = sorted.slice(offset, offset + limit);
    return { items, nextOffset: offset + limit < sorted.length ? offset + limit : null, total: sorted.length };
  }
  async getPlayedGames(id: string, offset: number, limit: number): Promise<Page<PlayedGame>> {
    this.enter("games");
    const a = this.acc(id);
    if (a.gamesPrivate) throw new PsnError("private", "private");
    const sorted = [...a.games].sort((x, y) => Date.parse(y.lastPlayed!) - Date.parse(x.lastPlayed!));
    const items = sorted.slice(offset, offset + limit);
    return { items, nextOffset: offset + limit < sorted.length ? offset + limit : null, total: sorted.length };
  }
  /** "ok": like PSN (private accounts omitted) | "broken": Sony changed it | "empty": returns nothing */
  batchMode: "ok" | "broken" | "empty" = "ok";
  async getPresences(ids: string[]): Promise<Map<string, Presence>> {
    this.enter("presences");
    if (this.batchMode === "broken") throw new PsnError("schema", "batch presence changed shape");
    const out = new Map<string, Presence>();
    if (this.batchMode === "empty") return out;
    for (const id of ids) {
      const a = this.accounts.get(id);
      if (a && !a.presencePrivate) out.set(id, a.presence);
    }
    return out;
  }
  async getTrophyListsForTitles(id: string, titleIds: string[]): Promise<TitleTrophyLink[]> {
    this.enter("trophyLinks");
    if (titleIds.length > 5) throw new PsnError("bad_request", "max 5");
    const a = this.acc(id);
    if (a.trophiesPrivate) throw new PsnError("private", "private");
    return (a.trophyLinks ?? []).filter((l) => titleIds.includes(l.titleId));
  }
  /** npCommunicationId -> definitions (global, like Sony) */
  defs = new Map<string, TrophyListDefs>();
  async getTrophyListDefs(np: string): Promise<TrophyListDefs> {
    this.enter("trophyDefs");
    const d = this.defs.get(np);
    if (!d) throw new PsnError("not_found", "no such trophy list");
    return d;
  }
  async getUserTrophies(id: string, np: string): Promise<UserTrophyList> {
    this.enter("userTrophies");
    const a = this.acc(id);
    if (a.trophiesPrivate) throw new PsnError("private", "private");
    const t = a.userTrophies?.[np];
    if (!t) throw new PsnError("not_found", "player has no such trophy list");
    return t;
  }
  async getPresence(id: string): Promise<Presence> {
    this.enter("presence");
    const a = this.acc(id);
    if (a.presencePrivate) throw new PsnError("private", "private");
    return a.presence;
  }
}

/** Fake Sony auth: counts exchanges; npsso values in `revoked` are rejected. */
export class FakeAuth implements PsnAuthProvider {
  npssoCalls = 0;
  refreshCalls = 0;
  revoked = new Set<string>();
  refreshBroken = false;
  private n = 0;
  constructor(private delayMs = 0) {}

  private tokens(): PsnTokens {
    this.n++;
    return { accessToken: `access-${this.n}`, expiresIn: 3600, refreshToken: `refresh-${this.n}`, refreshTokenExpiresIn: 5_000_000 };
  }
  async fromNpsso(npsso: string) {
    this.npssoCalls++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.revoked.has(npsso)) throw new PsnError("npsso_invalid", "revoked");
    return this.tokens();
  }
  async fromRefreshToken() {
    this.refreshCalls++;
    if (this.refreshBroken) throw new PsnError("auth", "refresh rejected");
    return this.tokens();
  }
}

export const NPSSO_A = "A".repeat(64);
export const NPSSO_B = "B".repeat(64);
