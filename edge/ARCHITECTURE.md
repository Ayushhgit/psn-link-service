# psn-stats: system design (v2)

## The constraint everything is built around

Sony gives each service account roughly **300 requests per 15 minutes**, silently enforced. A full
player lookup costs about 6 requests. So the design question is not "how do we serve fast", it's
"how do we serve many players from very few Sony calls, without anyone waiting on Sony".

## Shape

```
 your backend ──► Worker (any Cloudflare PoP)
                   │  1. API key check (hashed, constant time)
                   │  2. L1: in-memory LRU, 60 s          ── hit: ~30-130 ms
                   │  3. L2: D1 precomputed views          ── hit / stale
                   │  4. miss ──► PsnGateway (Durable Object, single instance)
                   │                 │  per-player coalescing (one Sony fetch per player at a time)
                   │                 │  per-API-key fair-use quota (cold lookups / 5 min)
                   │                 │  lane: interactive | background
                   │                 │  scheduler: account pool, token buckets, cooldowns
                   │                 ├──► Sony (m.np.playstation.com …)
                   │                 └─ writes all four views to D1, returns the one that was asked for
                   │  5. keep that view in L1
                   └─ stale? respond now, refresh via waitUntil (background lane)

 cron (every 6 h) ──► keep every account's refresh token alive, prune old rows
```

## Decisions

**Why one gateway object.** Sony's limit is per account, so pacing must be global. A single Durable
Object is the simplest way to get a global, serialized scheduler on Cloudflare's free plan. It only sees
cache misses and refreshes, so it's never the hot path. The cost is that all Sony traffic leaves from
one location, which is irrelevant next to Sony's own latency.

**Stale-while-revalidate.** A player's data is fresh for 15 minutes. From 15 minutes to 24 hours we
answer instantly with the copy we have (`meta.cache: "stale"`, `revalidating: true`) and refresh in the
background after the response is sent. Only a player nobody has looked at for a day, or a brand-new
one, makes a user wait for Sony. Trophy and playtime data changes slowly, so this is the right trade.

**Coalescing.** If 50 people open the same new profile at once, the gateway makes one Sony fetch and
hands the result to all 50. (Verified: 4 parallel cold requests became 1 fetch, 6 calls instead of 24.)

**Precomputed views.** Each fetch is turned into four small documents (profile card, games, trophies,
presence) inside the gateway and stored separately. A profile request reads ~3 KB and does no
sorting. This also keeps the Worker well inside the free plan's 10 ms CPU budget.

**Two cache levels.** L1 is an in-memory LRU in each Worker isolate (500 entries, 60 s), so a hot player
costs zero I/O. L2 is D1: durable, shared by every isolate, and the "last good copy" we fall back to
when Sony is down (up to 7 days).

**The gateway stores what it fetches.** It writes the views to D1 and hands the Worker only the one it
asked for, so the Worker never serialises a whole library. It also remembers for 60 s that it stored a
player: an isolate still holding an older copy in L1 is told to read D1 instead of triggering a second
Sony fetch.

**Priority lanes.** Each account keeps a reserve of 6 requests that background refreshes may not use,
and background work never waits; if there's no spare budget it's skipped and tried on a later view. A
burst of refreshes can therefore never make a real user wait.

**Account pool.** `PSN_NPSSO` can hold several npsso values (comma-separated), and more can be added at
runtime with `PUT /v1/admin/npsso`. Each account has its own token bucket. The scheduler picks the one
with the most budget, a 429 cools only that account down, and an expired npsso parks only that account.
Two accounts double the budget; losing one degrades capacity instead of taking the API down.

**Fair use.** Each API key may trigger at most 60 cold lookups per 5 minutes (`KEY_COLD_LIMIT_PER_5MIN`).
Cached reads are unlimited. One buggy client can't drain the budget for everyone.

**Failure behaviour**

| What breaks | What users see |
|---|---|
| Sony slow or down | Last good copy (`stale`), or 503 + Retry-After if we've never seen the player |
| Sony 429 on one account | Other accounts take over; that account cools down |
| npsso expired | That account is parked (`/v1/admin/status` shows `needs_npsso`); others continue |
| Sony changes a response shape | 502 `PSN_CHANGED` for new fetches; cached players keep working |
| Budget exhausted | Cached players unaffected; new lookups get 429 + Retry-After |

**Game identity (v2.1).** Sony gives each regional and platform version of a game its own title ID,
but groups them under a *concept*. Verified live on a 335-title account: every title had a concept,
all regional IDs **and** the PS4 + PS5 versions of a game share one (Fallout 4: 11 title IDs, 1 concept),
and no two concepts shared a name. So the game ID is `c<conceptId>`, and a player's versions are merged
into one card. A global catalog in D1 (`games`, `title_map`) is learned from every fetch with
`INSERT OR IGNORE`, so only never-seen titles cost writes. Trophy lists are linked to games through
Sony's title-ID → trophy-list lookup, in the background lane only, cached globally forever.

**Parallel Sony reads.** A player fetch makes its five Sony reads concurrently (each still takes a
scheduler slot first). Measured: cold lookup about 1.8 s in production, down from about 2.9 s.

## Capacity

Per service account: about 27,000 Sony calls a day, so about 4,500 cold player fetches a day. With a
15-minute fresh window and SWR, each *actively viewed* player costs at most ~4 fetches an hour,
regardless of how many people view them. Add accounts to scale linearly.

Cloudflare free plan ceilings: 100k Worker requests, 100k Durable Object requests (misses only),
5M D1 reads and 100k D1 writes per day. D1 writes are 4 rows per fetch, so about 25k fetches a day.

## Operating it

- `GET /v1/admin/status` lists each account's state and remaining budget, refresh-token expiry, counters
  (lookups by lane, coalesced, quota rejections, Sony calls by outcome) and cache sizes.
- `PUT /v1/admin/npsso {"npsso": "..."}` adds an account or revives a parked one, after checking it with Sony.
- `DELETE /v1/admin/accounts/{id}` removes an account added through the admin API.
- Renew each npsso before its 60 days are up.

## Known limits

- One region issues all Sony traffic (by design, see above).
- L1 is per isolate, so a refresh in one isolate shows up in others within 60 s.
- The endpoints are Sony's private ones. They can change without notice; schema checks turn that into a
  clear `PSN_CHANGED` error instead of bad data.
