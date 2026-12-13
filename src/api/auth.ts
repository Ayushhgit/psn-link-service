import type { Context, MiddlewareHandler } from "hono";
import { verify } from "hono/jwt";
import type { Config } from "../config.js";
import { safeEqual } from "../crypto.js";
import { LinkError } from "../link/service.js";

export type AppEnv = { Variables: { userId: string } };

const USER_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;

/**
 * Users authenticate with a short-lived HS256 JWT issued by your main app
 * (the one doing Steam login): { sub: <your user id>, iss, aud, exp }.
 */
export function userAuth(cfg: Pick<Config, "JWT_SECRET" | "JWT_ISSUER" | "JWT_AUDIENCE" | "AUTH_DEV_HEADER">): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const m = /^Bearer\s+(.+)$/i.exec(header);

    if (!m && cfg.AUTH_DEV_HEADER) {
      const dev = c.req.header("x-dev-user-id");
      if (dev && USER_ID_RE.test(dev)) {
        c.set("userId", dev);
        return next();
      }
    }
    if (!m) throw new LinkError(401, "UNAUTHENTICATED", "Missing bearer token");

    let payload: Record<string, unknown>;
    try {
      payload = (await verify(m[1]!, cfg.JWT_SECRET, { alg: "HS256", iss: cfg.JWT_ISSUER, aud: cfg.JWT_AUDIENCE })) as Record<
        string,
        unknown
      >;
    } catch {
      throw new LinkError(401, "UNAUTHENTICATED", "Invalid or expired token");
    }
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp < now) throw new LinkError(401, "UNAUTHENTICATED", "Token must have a valid exp");
    if (payload.exp - now > 24 * 3600) throw new LinkError(401, "UNAUTHENTICATED", "Token lifetime too long (max 24h)");
    if (typeof payload.sub !== "string" || !USER_ID_RE.test(payload.sub)) throw new LinkError(401, "UNAUTHENTICATED", "Token has no valid sub");

    c.set("userId", payload.sub);
    await next();
  };
}

export function adminAuth(token: string): MiddlewareHandler {
  return async (c, next) => {
    const m = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
    if (!m || !safeEqual(m[1]!, token)) return c.json({ error: "FORBIDDEN" }, 403);
    await next();
  };
}

export const userIdOf = (c: Context<AppEnv>) => c.get("userId");
