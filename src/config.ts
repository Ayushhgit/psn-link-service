import "dotenv/config";
import { z } from "zod";

/**
 * All configuration, validated once at startup. A bad or missing value
 * crashes the process immediately instead of failing later in production.
 */
const bool = z
  .enum(["0", "1", "true", "false"])
  .transform((v) => v === "1" || v === "true");

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),

    /** postgres://... in production. "pglite://<dir>" or "pglite://memory" for local dev/tests only. */
    DATABASE_URL: z.string().min(1).default("pglite://./data/pglite"),

    /** 32 random bytes, base64. Encrypts npsso + PSN tokens at rest. `npm run gen:key` */
    TOKEN_ENC_KEY: z
      .string()
      .refine((v) => Buffer.from(v, "base64").length === 32, "TOKEN_ENC_KEY must be 32 bytes, base64-encoded"),

    /** Shared secret your main app uses to sign user JWTs (HS256). >= 32 chars. */
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
    JWT_ISSUER: z.string().default("gamer-app"),
    JWT_AUDIENCE: z.string().default("psn-link"),

    /** Bearer token for /admin. >= 32 chars. */
    ADMIN_TOKEN: z.string().min(32, "ADMIN_TOKEN must be at least 32 characters"),

    /** Comma-separated allowed browser origins for CORS (empty = no browser cross-origin access). */
    CORS_ORIGINS: z.string().default(""),

    /** DEV ONLY: accept X-User-Id header instead of a JWT. Refused when NODE_ENV=production. */
    AUTH_DEV_HEADER: bool.default(false),

    // ---- PSN pacing ----
    /** Min gap between requests per service account. */
    PSN_MIN_INTERVAL_MS: z.coerce.number().int().min(250).default(3000),
    /** Hard cap of requests per service account per 15 minutes. */
    PSN_WINDOW_CAP: z.coerce.number().int().min(1).default(280),
    PSN_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15000),
    /** Interactive calls (link/verify) give up if the next free slot is further away than this. */
    PSN_INTERACTIVE_MAX_WAIT_MS: z.coerce.number().int().min(1000).default(20000),

    // ---- linking ----
    LINK_CODE_TTL_MIN: z.coerce.number().int().min(1).max(120).default(30),
    LINK_MAX_VERIFY_ATTEMPTS: z.coerce.number().int().min(1).default(10),
    LINK_MIN_VERIFY_GAP_SEC: z.coerce.number().int().min(0).default(5),
    LINK_MAX_STARTS_PER_HOUR: z.coerce.number().int().min(1).default(8),
    LINK_CODE_PREFIX: z
      .string()
      .regex(/^[A-Z]{2,6}$/)
      .default("GG"),

    // ---- sync ----
    SYNC_FULL_EVERY_HOURS: z.coerce.number().min(1).default(24),
    SYNC_PRESENCE_EVERY_SEC: z.coerce.number().int().min(60).default(180),
    /** An account counts as "hot" (presence polled) if viewed within this window. */
    SYNC_HOT_WINDOW_MIN: z.coerce.number().int().min(1).default(10),
    /** Don't schedule background daily syncs while the queue is deeper than this. */
    SYNC_MAX_BACKLOG: z.coerce.number().int().min(1).default(500),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),

    // ---- webhooks to your main app (optional) ----
    /** POSTs activity events (platinum, now playing, ...) here. Empty = off. */
    WEBHOOK_URL: z.string().url().optional().or(z.literal("").transform(() => undefined)),
    WEBHOOK_SECRET: z.string().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.NODE_ENV === "production" && c.AUTH_DEV_HEADER)
      ctx.addIssue({ code: "custom", path: ["AUTH_DEV_HEADER"], message: "AUTH_DEV_HEADER is not allowed in production" });
    if (c.WEBHOOK_URL && (c.WEBHOOK_SECRET ?? "").length < 32)
      ctx.addIssue({ code: "custom", path: ["WEBHOOK_SECRET"], message: "WEBHOOK_SECRET (>= 32 chars) is required when WEBHOOK_URL is set" });
    if (c.NODE_ENV === "production" && c.WEBHOOK_URL && !c.WEBHOOK_URL.startsWith("https://"))
      ctx.addIssue({ code: "custom", path: ["WEBHOOK_URL"], message: "WEBHOOK_URL must be https in production" });
    if (c.NODE_ENV === "production" && c.DATABASE_URL.startsWith("pglite:"))
      ctx.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "Use real Postgres in production" });
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const r = schema.safeParse(env);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${lines}\nSee .env.example`);
  }
  return r.data;
}
