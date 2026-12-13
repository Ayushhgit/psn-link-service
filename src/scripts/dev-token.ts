import { sign } from "hono/jwt";
import { loadConfig } from "../config.js";

/**
 * Mint a user JWT exactly like your main app should.
 *   npm run dev:token -- <userId> [ttlMinutes]
 */
const cfg = loadConfig();
const sub = process.argv[2];
const ttl = Number(process.argv[3] ?? 60);
if (!sub) {
  console.error("usage: npm run dev:token -- <userId> [ttlMinutes]");
  process.exit(2);
}
const now = Math.floor(Date.now() / 1000);
console.log(
  await sign({ sub, iss: cfg.JWT_ISSUER, aud: cfg.JWT_AUDIENCE, iat: now, exp: now + ttl * 60 }, cfg.JWT_SECRET, "HS256"),
);
