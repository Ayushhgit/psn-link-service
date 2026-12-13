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

```bash
npm install
cp .env.example .env
npm run gen:secrets >> .env       # fills TOKEN_ENC_KEY, JWT_SECRET, ADMIN_TOKEN (later lines win)
npm run dev                       # API + worker; embedded Postgres (PGlite) in ./data
```

Add a PSN **service account**:
- Create a dedicated PSN account. **Not your personal one**, because the unofficial API carries ban risk.
- Sign in at playstation.com, open https://ca.account.sony.com/api/v1/ssocookie and copy `npsso`.
- Stop the dev server, then run the command below. It prompts for the npsso, so it never lands in shell history.

```bash
npm run sa:add -- "bot 1"
```

Add 2–3 service accounts for failover and more throughput.

Dev demo: set `AUTH_DEV_HEADER=1`, then open http://localhost:3000/demo/.

### Production
- Docker: `docker compose up -d --build` starts Postgres, the API and the worker; scale with
  `docker compose up -d --scale api=3`. Secrets come from `.env`.
- Without Docker: set `DATABASE_URL=postgres://…` and `NODE_ENV=production`.
- Run `npm run start:api` (scale horizontally) and `npm run start:worker` (1+ instances).
- Migrations run automatically on start, under an advisory lock.
- Health checks: `GET /healthz` (liveness) and `GET /readyz` (DB).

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

`npm test` runs 111 tests on real Postgres semantics (PGlite) with a fake PSN. They cover:
- auth attacks and link races
- 401/429/5xx/timeouts and schema drift
- the cross-process rate limiter and token refresh races
- queue crash recovery, batch presence fallback, and privacy/GDPR erasure
- activity diffing, webhook signing/retries, and Sony auth failure modes (ToS, expired npsso)

`npm run typecheck` runs the type checker. `npm run probe -- <onlineId>` pulls one real account through PSN and reports shapes, timings and request counts (writes `data/probe-*.json`).
