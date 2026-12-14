# psn-stats API: contract v2.2

Design notes: see `ARCHITECTURE.md`.

**Base URL:** `https://psn-stats.psnlink.workers.dev`
**Runs on:** Cloudflare Workers free plan (Worker + Durable Object + D1 + cron)
**Auth:** every `/v1/psn/*` call needs `Authorization: Bearer <API_KEY>`. Call it from your **backend**, not
the browser, so the key stays secret.

All responses are JSON. Errors always look like:

```json
{ "error": "CODE", "message": "human readable" }
```

`{id}` can be a PSN **online ID** (e.g. `jeranther`) or a numeric **accountId** (e.g. `1802043923080044300`).
Online IDs can be renamed by users, so store the `accountId` once you have it.

---

## GET /v1/psn/users/{id}

Full profile card. A brand-new player takes about 2–5 s (we fetch from Sony). After that:
fresh for 15 min, then for up to 24 h you get the stored copy instantly while we refresh it in the
background. Cached answers take about 30–150 ms.

| Query | Meaning |
|---|---|
| `fresh=1` | Bypass the cache, unless the cached copy is less than 60 s old |

```json
{
  "accountId": "1802043923080044300",
  "onlineId": "jeranther",
  "avatarUrl": "https://…",
  "isPlus": true,
  "trophies": { "level": 322, "progress": 41, "tier": 4,
                "earned": { "platinum": 18, "gold": 206, "silver": 674, "bronze": 2397 }, "total": 3295 },
  "games": {
    "total": 311,                        // distinct games: PS4 + PS5 or two regional copies count once; apps excluded
    "totalHours": 10512.4,               // PS4 + PS5 (Sony doesn't track PS3 playtime)
    "byPlatform": { "PS5": 120, "PS4": 197 }, // a game played on both counts under both
    "mostPlayed":     [ GameCard × 10 ],
    "recentlyPlayed": [ GameCard × 10 ],
    "complete": true                     // false if the library has more than 2000 titles
  },
  "recentTrophyLists": [ TrophyList × 5 ],
  "presence": { "online": false, "platform": "PS5", "lastOnline": "2026-11-27T20:37:29.748Z",
                "nowPlaying": [ { "titleId": "PPSA…", "name": "…", "iconUrl": "…", "platform": "PS5" } ] },
  "hidden": { "games": false, "trophies": false, "presence": false },
  "meta": { "fetchedAt": "2026-12-02T17:56:46.348Z", "cache": "hit|miss|stale", "ageSeconds": 12, "revalidating": true }
}
```

- A section the user hides with PSN privacy settings is `null`, and its flag in `hidden` is `true`.
- `cache: "stale"` + `revalidating: true`: older than 15 min, served instantly, refresh running in the background.
  `cache: "stale"` without `revalidating`: Sony was unreachable, so you got the last good copy (up to 7 days old).

**GameCard**: one per *game*, not per title ID
```json
{
  "gameId": "c201511",            // same for every region and for PS4 + PS5 (Sony "concept")
  "conceptId": 201511,
  "titleId": "CUSA02557_00",      // the version this player played most
  "name": "Fallout 4", "imageUrl": "…",
  "platform": "PS4",              // of the most-played version
  "platforms": ["PS5", "PS4"],    // everywhere they played it
  "isGame": true,
  "hours": 1033.9,                // summed over all versions
  "playCount": 350, "firstPlayed": "2015-11-10T…Z", "lastPlayed": "2025-01-02T…Z",
  "versions": [
    { "titleId": "CUSA02557_00", "platform": "PS4", "isGame": true, "hours": 754.2, "playCount": 300, "lastPlayed": "…" },
    { "titleId": "PPSA09016_00", "platform": "PS5", "isGame": true, "hours": 279.7, "playCount": 50,  "lastPlayed": "…" }
  ],
  "trophyLists": [                // empty until linked (linking runs in the background, see below)
    { "npCommunicationId": "NPWR…", "name": "Fallout 4", "platform": "PS4", "progress": 51,
      "earned": {…}, "defined": {…} }
  ]
}
```

**Why `gameId`:** Sony gives every regional and platform version of a game its own title ID (a player in
Bangladesh and a player in the US have different `CUSA…` IDs for the same WWE game). Sony groups them under a
*concept*. `gameId` is `c<conceptId>`, so it's the same for everyone; compare players on `gameId`, never on
`titleId`. In the rare case Sony sends no concept, `gameId` is `t<titleId>` and the game isn't merged.

**TrophyList**
```json
{ "npCommunicationId": "NPWR…", "name": "Grand Theft Auto VI", "iconUrl": "…", "platform": "PS5",
  "progress": 1, "earned": {platinum,gold,silver,bronze}, "defined": {…}, "lastUpdated": "…",
  "gameId": "c10000730" }        // null until linked
```

**Trophy-list linking.** Which trophy list belongs to which game is learned from Sony in the background
(5 title IDs per Sony call, at most 20 titles per player fetch, never on a user's wait time). Results are
global, so each title ID is looked up once ever. A player's newest games link first; older ones fill in
on later refreshes.

## GET /v1/psn/users/{id}/games

| Query | Default | |
|---|---|---|
| `sort` | `playtime` | `playtime` \| `recent` \| `name` |
| `limit` | 30 | 1–100 |
| `offset` | 0 | |
| `include` | | `apps` also lists media apps (Netflix, YouTube…); those have `isGame: false` |

```json
{ "hidden": false, "total": 321, "complete": true, "limit": 30, "offset": 0, "items": [GameCard], "meta": {…} }
```

## GET /v1/psn/users/{id}/games/{game}

One player's stats for one game, whatever region or platform they own it on. `{game}` can be a `gameId`
(`c201511`), a bare concept ID (`201511`), or **any** regional title ID (`CUSA03450_00`, `PPSA09016_00`).
Returns a GameCard plus `accountId` and `meta`. 404 `GAME_NOT_PLAYED` if they haven't played it.

## GET /v1/psn/users/{id}/games/{game}/trophies

Every trophy one player has for one game, like the PS App's trophy screen: earned or not, when, rarity,
progress, DLC groups. `{game}` can be a `gameId` (`c201511`), a concept ID, any regional title ID
(`CUSA02557_00`), or a trophy list ID (`NPWR21085_00`). A game with separate PS4 and PS5 trophy lists
returns both (newest activity first, at most 4).

| Query | Meaning |
|---|---|
| `spoilers=1` | Show names, descriptions and icons of hidden trophies the player hasn't earned yet |
| `fresh=1` | Bypass the caches (unless less than 60 s old) |

```json
{
  "accountId": "1802043923080044300",
  "gameId": "c10000730",
  "hidden": false,
  "lists": [{
    "npCommunicationId": "NPWR21085_00", "npServiceName": "trophy2", "gameId": "c10000730",
    "name": "Grand Theft Auto VI", "iconUrl": "…", "platform": "PS5", "progress": 1,
    "earned":  { "platinum": 0, "gold": 0, "silver": 0, "bronze": 1 },
    "defined": { "platinum": 1, "gold": 2, "silver": 6, "bronze": 46 },
    "lastUpdated": "2026-11-25T23:00:03Z",
    "groups": [ { "groupId": "default", "name": "Grand Theft Auto VI", "iconUrl": "…", "defined": {…}, "earned": {…} } ],
    "trophies": [
      { "trophyId": 1, "groupId": "default", "type": "bronze", "name": "Just Like Paradise",
        "detail": "Complete Gone Fishing.", "iconUrl": "…", "hidden": true, "earned": true,
        "earnedAt": "2026-11-20T02:21:44Z", "rarity": { "earnedRate": 96.3, "grade": "common" }, "progress": null },
      { "trophyId": 2, "groupId": "default", "type": "bronze", "name": null, "detail": null, "iconUrl": null,
        "hidden": true, "earned": false, "earnedAt": null, "rarity": { "earnedRate": 64.5, "grade": "common" }, "progress": null }
    ]
  }],
  "meta": { "fetchedAt": "…", "cache": "hit|miss|stale", "ageSeconds": 3, "listsCache": "hit" }
}
```

- **Visibility.** If the player hides trophies in PSN privacy settings: `403 PSN_PRIVATE`. Nothing gets
  around that; Sony enforces it. Hidden trophies they haven't earned come back with `name/detail/iconUrl: null`
  (type and rarity stay, as in the PS App).
- `rarity.grade`: Sony's own grade, `ultra_rare`, `very_rare`, `rare` or `common`; `earnedRate` is the % of players who earned it. `progress` is set only for progress
  trophies (PS5): `{ current, target, rate, updatedAt }`.
- `404 NO_TROPHY_LIST`: the player has no trophy list for that game (not played, or the game has none).
- **Cost.** Trophy names are cached globally (once per game for everyone, refetched when the game's trophy
  set changes and otherwise every 90 days). The player's state is reused until their trophy list
  changes or a day passes, so a repeat call is free. A cold call is 1 Sony request per trophy list
  (3 if nobody has looked at that game before: the list's trophies and its groups are two more), plus 1 if
  the game wasn't linked to its trophy list yet. Cold calls count toward the fair-use limit.

## GET /v1/psn/games/{game}

Catalog entry for a game, learned from every player we've looked up (so it also knows regional IDs nobody
in your app owns).
```json
{ "gameId": "c201511", "conceptId": 201511, "name": "Fallout 4", "imageUrl": "…", "platforms": ["PS4", "PS5"],
  "titleIds": [ { "titleId": "CUSA02557_00", "platform": "PS4", "trophyLists": ["NPWR…"] }, …11 entries ],
  "firstSeen": "…" }
```
404 `GAME_UNKNOWN` until at least one player who owns the game has been looked up.

## GET /v1/psn/compare?users=a,b[,…]&game={optional}

Compare 2–10 players (online IDs or account IDs). Games are matched on `gameId`, so different regions and
PS4/PS5 versions line up. Without `game`, returns games at least two of them played; with `game`
(any form accepted above), returns just that game.
```json
{
  "players": [
    { "input": "jeranther", "accountId": "…", "onlineId": "jeranther", "avatarUrl": "…", "hidden": false,
      "totalGames": 311, "totalHours": 10512.4, "trophyLevel": 322, "meta": {…} },
    { "input": "nosuchuser", "error": "PSN_NOT_FOUND", "message": "…" }
  ],
  "common": [
    { "gameId": "c201511", "conceptId": 201511, "name": "Fallout 4", "imageUrl": "…", "playedBy": 2, "totalHours": 1201.5,
      "players": { "<accountId>": { "hours": 1033.9, "playCount": 350, "lastPlayed": "…", "platforms": ["PS5","PS4"],
                                     "titleIds": ["CUSA02557_00","PPSA09016_00"], "trophyProgress": 51 } } }
  ],
  "game": null
}
```
Players who keep games private come back with `hidden: true` and add nothing to `common`. One bad ID doesn't
fail the request; it shows up as an `error` entry. Cached players are free; uncached ones count toward the
fair-use limit.

## GET /v1/psn/users/{id}/trophies

`limit` 1–100 (default 30) and `offset`. Lists are newest activity first.
```json
{ "hidden": false, "summary": { "level": …, "earned": {…}, "total": … }, "total": 399, "items": [TrophyList], "meta": {…} }
```

## GET /v1/psn/users/{id}/presence

Live status, cached for 60 s.
```json
{ "accountId": "…", "hidden": false, "presence": { "online": true, "platform": "PS5", "lastOnline": "…",
  "nowPlaying": [ { "titleId": "…", "name": "Astro Bot", "iconUrl": "…", "platform": "PS5" } ] }, "meta": {…} }
```

## POST /v1/psn/presence

Batch: up to 100 accounts in **one** PSN request. Use it for "friends online" lists.
```json
// request
{ "accountIds": ["1802043923080044300", "2721516955383551246"] }
// response
{ "presences": { "1802043923080044300": Presence, … }, "missing": [], "fetchedAt": "…" }
```
`missing` lists accounts PSN didn't return: private presence, or an unknown ID.

## Ownership verification (About Me challenge)

Use this to prove a user really owns the PSN account before you link it in your app.

1. `POST /v1/psn/verify/start` with `{ "onlineId": "Kratos_99" }` returns:
   ```json
   { "challengeId": "uuid", "accountId": "…", "onlineId": "Kratos_99", "code": "GG-AB23CD45",
     "expiresAt": "…(30 min)", "instructions": "Put GG-AB23CD45 anywhere in your PSN About Me…" }
   ```
2. Show the user the code. They paste it into their PSN **About Me**.
3. `POST /v1/psn/verify/check` with `{ "challengeId": "uuid" }` returns
   `{ "verified": true, "accountId": "…", "onlineId": "…", "verifiedAt": "…" }`.
   Store `accountId` on your user record. The challenge is single-use.

| Error | Meaning |
|---|---|
| `400 CODE_NOT_FOUND` (+ `attemptsLeft`) | The code isn't in About Me yet (PSN can take a minute after saving) |
| `429 SLOW_DOWN` | Less than 5 s since the last try |
| `429 TOO_MANY_ATTEMPTS` | More than 10 tries; start again |
| `410 CODE_EXPIRED` | Older than 30 min |
| `403 PROFILE_PRIVATE` | The profile isn't visible |

## Error codes

| HTTP | error | When |
|---|---|---|
| 400 | `INVALID_ID`, `INVALID_INPUT`, `INVALID_JSON`, `BODY_TOO_LARGE` | Bad input (nothing was sent to PSN) |
| 401 | `UNAUTHENTICATED` | Missing or wrong API key |
| 403 | `PSN_PRIVATE` | Profile private |
| 404 | `PSN_NOT_FOUND` | No such PSN account (cached for 10 min) |
| 404 | `NOT_FOUND` | Unknown endpoint |
| 429 | `PSN_BUSY` | Our PSN budget is momentarily used up, or your key used its fair-use share (60 new lookups / 5 min); honour `Retry-After` |
| 502 | `PSN_CHANGED`, `PSN_ERROR` | Sony changed or broke something |
| 503 | `PSN_UNAVAILABLE`, `PSN_RATE_LIMITED` | PSN down, or our service account needs attention; honour `Retry-After` |

## Public & admin

- `GET /v1`: endpoint index. `GET /v1/health`: `{ ok, version }` (no auth).
- `GET /v1/admin/status` (`Bearer <ADMIN_TOKEN>`): PSN token expiries, last auth error, rate-limit
  bucket, cache counts.
- `PUT /v1/admin/npsso` with `{ "npsso": "…" }` (admin): add another service account, or revive an expired one.
  It's checked with Sony first. No redeploy needed. **Renew each npsso before its 60 days run out.**
- `DELETE /v1/admin/accounts/{id}` (admin): remove an account that was added through the admin API.

## Limits (free plan)

- PSN budget is about 280 requests per 15 min **per service account** (add accounts to scale). That's roughly 4,500 new
  player fetches a day per account; cached and stale-while-revalidate hits are free.
- Cloudflare free tier: 100k Worker requests a day, 100k Durable Object requests a day, 5M D1 reads and 100k D1 writes a day.
- Cron (every 6 h) keeps the ~10-day PSN refresh token alive and prunes the cache.

## Example (Node / your backend)

```js
const r = await fetch("https://psn-stats.psnlink.workers.dev/v1/psn/users/jeranther", {
  headers: { Authorization: `Bearer ${process.env.PSN_STATS_API_KEY}` },
});
if (!r.ok) throw new Error((await r.json()).error);
const profile = await r.json(); // profile.games.totalHours, profile.trophies.level, …
```
