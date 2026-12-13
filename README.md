# psn-link-service

Production service that lets users of your gamer app **link a PlayStation account** and see their PS5/PS4
stats (hours played, games, trophies, recently played, live online / now-playing), even though Sony offers
no public "Sign in with PlayStation".

- Research: `reports/PSN stats access for gamer apps.md`
- Reverse-engineering notes (endpoints, auth, batch presence): `docs/psn-reverse-engineering.md`

## How it works

```
your app (Steam login) ──JWT──▶ API ──reads──▶ Postgres ◀──writes── worker ──paced──▶ PSN
                                 │                                    ▲
                                 └── link/verify (1 PSN call) ────────┘ (shared DB rate limiter)
```

1. **Ownership proof (About Me challenge):**
   - The user enters their online ID. We resolve it to the permanent `accountId`.
   - We issue a one-time code (`GG-XXXXXXXX`). The user pastes it into their PSN About Me.
   - We read About Me **by accountId**. Code present means they own the account. Only the owner can edit About Me.
2. **Reads use our own service PSN accounts**, never the user's login. Users only set PSN privacy to "Anyone".
3. **The API never calls PSN to show stats.** It serves the last snapshot from Postgres and queues a refresh,
   so a PSN outage or a viral profile can't break pages or burn the quota.
4. **A worker syncs in the background:**
   - Incremental daily sync and a weekly deep sync.
   - Presence only for profiles being viewed, **batched 100 per request**.
5. **Activity feed + webhooks:** sync diffs produce social events (`platinum`, `trophies_earned`,
   `new_game`, `now_playing`, `trophy_level_up`). They're exposed per user and optionally pushed to
   your main app as signed webhooks (outbox, retries, at-least-once).

## What makes it hard to break

| Risk | Protection |
|---|---|
| Two servers double the request rate, so Sony bans us | Rate limiter lives in the DB row (`SELECT … FOR UPDATE`). Every process shares it. Min gap plus 15-min cap per service account |
| Sony returns 429 | That account cools down for `Retry-After`; calls fail over to another account. Jobs retry without burning attempts |
| npsso expires or is revoked | Account parked as `needs_npsso` and others take over. Admin pastes a new one (`npm run sa:rotate`). `/admin/status` warns 7 days early |
| Token refresh stampede | Single-flight refresh across processes (lease column). Refresh token reused; npsso login is the last resort (Sony revokes npsso that log in too often) |
| PSN hangs / 5xx / HTML error pages | Own HTTP client: timeouts, status mapping, safe JSON. psn-api's own `call()` has none of these |
| Sony changes a response | Zod schema check, so a `schema` error is logged loudly and the job retries hourly. Bad data is never stored |
| Batch endpoint changes | Falls back to single lookups automatically for 1 h |
| Account takeover by link | Random 40-bit code bound to (user, accountId), verified by accountId. Attempt cap, verify throttle, start rate limit, expiry |
| Two users claim one PSN account | Unique constraint. Latest proof wins (covers sold/recovered accounts), and the transfer is audited |
| Concurrent verifies / races | Transactions with row locks; tests cover parallel verifies |
| Worker crash mid-job | Job lock expires and another worker resumes. No double processing (`SKIP LOCKED`) |
| Fake user identity | HS256 JWT from your app (iss/aud/exp, max 24h). Dev header refused in production |
| Secrets at rest | npsso and tokens AES-256-GCM encrypted. Logs redact tokens |
| Privacy / GDPR | Per-user public/private toggle (private looks identical to "not linked"). Unlink erases everything. Orphans purged. 180-day audit retention |
| Emergency | Kill switch (`POST /admin/kill-switch`) stops every PSN call within 5 s |

## Setup

There are two deployable parts. Set up whichever you need:

- **Link service** (repo root, Node): users link their PSN account in your app. Postgres-backed API + worker.
- **psn-stats API** (`edge/`, Cloudflare Worker): look up any public player by online ID. Profile, games,
  trophies, per-game trophies, presence. No user linking.

Both need a PSN **service account** (below).

### Prerequisites

- Node.js 22 or newer (`node -v`). The edge worker wants 22.23+, 24.22+ or 26.12+.
- Git.
- For production: Postgres 14+ (or Docker) for the link service, a Cloudflare account for the edge worker.

```bash
git clone https://github.com/Ayushhgit/psn-link-service.git
cd psn-link-service
```

### Get a PSN service account (npsso)

1. Create a dedicated PSN account. **Not your personal one**: the unofficial API carries ban risk.
2. Sign in at https://www.playstation.com with it.
3. In the same browser open https://ca.account.sony.com/api/v1/ssocookie and copy the `npsso` value
   (64 characters).
4. Treat it like a password. It lasts about 60 days; renew before then (`/admin/status` warns 7 days early).

If Sony asks the account to accept new terms, sign in at https://my.account.sony.com once and accept them,
then get a fresh npsso.

### Link service (local)

```bash
npm install
cp .env.example .env
npm run gen:secrets >> .env       # fills TOKEN_ENC_KEY, JWT_SECRET, ADMIN_TOKEN (later lines win)
npm run sa:add -- "bot 1"         # prompts for the npsso, so it never lands in shell history
npm run dev                       # API + worker on http://localhost:3000, embedded Postgres (PGlite) in ./data
```

- `sa:add` and the dev server can't run at the same time (PGlite is single-process). Stop the server first.
- `npm run sa:add -- "bot 1" --clipboard` reads the npsso from the clipboard and clears it afterwards.
- Add 2 or 3 service accounts for failover and more throughput. `npm run sa:list` shows them.
- Keep `TOKEN_ENC_KEY` safe. Changing it makes stored npsso and tokens unreadable, and you'd have to add
  the service accounts again.

Check it works:

```bash
curl http://localhost:3000/healthz          # {"ok":true}
npm test                                    # 141 tests, no network needed
```

Dev demo: set `AUTH_DEV_HEADER=1` in `.env`, restart, then open http://localhost:3000/demo/.

### Link service (production)

- Docker: `docker compose up -d --build` starts Postgres, the API and the worker; scale with
  `docker compose up -d --scale api=3`. Secrets come from `.env`.
- Without Docker: set `DATABASE_URL=postgres://user:pass@host:5432/db` and `NODE_ENV=production`
  (PGlite is refused in production). Then run `npm run start:api` (scale horizontally) and
  `npm run start:worker` (1+ instances).
- Migrations run automatically on start, under an advisory lock.
- Add service accounts through the admin API: `POST /admin/service-accounts` with
  `Authorization: Bearer <ADMIN_TOKEN>` and `{"label":"bot 1","npsso":"…"}`.
- Health checks: `GET /healthz` (liveness) and `GET /readyz` (DB).

### psn-stats API (edge, local)

```bash
cd edge
npm install
cp .dev.vars.example .dev.vars    # then fill it in, see below
npm run dev                       # prints the local URL
```

`.dev.vars` holds three secrets:

| Key | What |
|---|---|
| `API_KEYS` | Keys your backend sends as `Authorization: Bearer <key>`. Comma-separated for several clients. |
| `ADMIN_TOKEN` | Bearer token for `/v1/admin/*`. |
| `PSN_NPSSO` | Service account npsso. Comma-separated for several accounts. |

Generate random keys with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Check it works (replace the port with the one `npm run dev` printed):

```bash
curl http://localhost:5173/v1/health
PSN_STATS_API_KEY=<one of API_KEYS> npm run smoke -- http://localhost:5173
```

The smoke test checks the API contract against real PSN data (about 3 Sony calls on a cold cache).

### psn-stats API (edge, Cloudflare)

```bash
cd edge
npx cf auth login
npx cf deploy --secrets-file .env.production
```

- `.env.production` has the same three keys as `.dev.vars`, with production values. It's git-ignored.
  Use different keys from dev.
- The first deploy creates the D1 database (`psn-stats-db`) and the Durable Object. Tables are created
  on first request.
- Later deploys keep the uploaded secrets: plain `npx cf deploy` is enough.
- More service accounts without a redeploy: `PUT /v1/admin/npsso` with `{"npsso":"…"}` and the admin token.
- After a deploy run the smoke test against the new URL:
  `PSN_STATS_API_KEY=<key> npm run smoke -- https://<your-worker>.workers.dev`.
- Endpoint reference: `edge/API.md`. Design notes: `edge/ARCHITECTURE.md`.

## Integrating with your app

Your backend mints a short-lived JWT for the logged-in user (see `src/scripts/dev-token.ts`):

```js
sign({ sub: userId, iss: "gamer-app", aud: "psn-link", exp: now + 3600 }, JWT_SECRET, "HS256")
```

| Method | Path | |
|---|---|---|
| GET | `/v1/me/psn` | `unlinked` / `pending` (code) / `linked` (+ privacy fix instructions) |
| POST | `/v1/me/psn/link/start` `{onlineId}` | issue About Me code |
| POST | `/v1/me/psn/link/verify` | check About Me and link |
| DELETE | `/v1/me/psn/link` | unlink + erase data |
| PATCH | `/v1/me/psn/settings` `{visibility}` | `public` / `private` |
| POST | `/v1/me/psn/refresh` | manual sync (once per 5 min) |
| GET | `/v1/users/:userId/psn` | profile card: hours, games, trophies, presence, sync state |
| GET | `/v1/users/:userId/psn/games?sort=playtime\|recent\|name&limit&offset` | game list |
| GET | `/v1/users/:userId/psn/trophies?limit&offset` | trophy lists |
| GET | `/v1/users/:userId/psn/presence` | online / now playing |
| GET | `/v1/users/:userId/psn/activity?limit&before` | activity feed (respects PSN + in-app privacy) |

Admin (`Authorization: Bearer $ADMIN_TOKEN`):
- `GET /admin/status`
- `POST /admin/service-accounts`
- `PUT /admin/service-accounts/:id/npsso`
- `POST /admin/service-accounts/:id/enable|disable`
- `POST /admin/kill-switch`
- `POST /admin/jobs/retry-dead`
- `GET /admin/metrics` (Prometheus: PSN calls by outcome, jobs, service-account states, webhook backlog)

### Webhooks
Set `WEBHOOK_URL` and `WEBHOOK_SECRET`. Each event is a POST of
`{ id, type: "psn.platinum" | …, createdAt, userId, psn: {accountId, onlineId}, data }` with header
`X-PSN-Link-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
Verify it (see `verifyWebhook` in `src/sync/webhooks.ts`), reject anything older than 5 minutes,
and dedupe on `id`: delivery is at-least-once.

## Capacity (per service account, default pacing)

- About 280 requests per 15 min, which is about 27k per day.
- A daily incremental sync is about 4–6 requests per user, so roughly **5k users/day/service account**.
- Presence costs 1 request per 100 viewed profiles every 3 min.
- Add service accounts to scale linearly.

## Honest limits

- The PSN endpoints are **unofficial**. Sony can change or block them, and its ToS bans unauthorized software.
  Risk lands mainly on the service accounts. Mitigations above reduce it; nothing removes it.
  Pursue a Sony partnership in parallel.
- Playtime exists only for PS4/PS5 games. PS3 isn't tracked by Sony.
- Some reverse-engineered details are unverified until a real service account runs. See section 5 of
  `docs/psn-reverse-engineering.md`. The fallbacks keep things working if an assumption is wrong.

## Tests

`npm test` runs 141 tests on real Postgres semantics (PGlite) with a fake PSN. They cover:
- auth attacks and link races
- 401/429/5xx/timeouts and schema drift
- the cross-process rate limiter and token refresh races
- queue crash recovery, batch presence fallback, and privacy/GDPR erasure
- activity diffing, webhook signing/retries, and Sony auth failure modes (ToS, expired npsso)
- per-game trophy parsing (from recorded Sony replies), hidden-trophy masking and cache freshness

`npm run typecheck` runs the type checker. `npm run probe -- <onlineId>` pulls one real account through PSN and reports shapes, timings and request counts (writes `data/probe-*.json`). `npm run probe:trophies -- <onlineId>` does the same for per-game trophies.

Edge worker: `cd edge && npm run typecheck`, and `npm run smoke` against a running deploy (see Setup).
