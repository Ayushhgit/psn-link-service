# PSN reverse-engineering findings (2 Dec 2026)

Scope: Sony's public web clients (www.playstation.com, library.playstation.com sign-in redirects),
the `psn-api` npm package (v2.18.1) and the PSNAWP Python package (v3.1.0). Every source here is
public. No credentials were used and no Sony account was signed in.

Tools: REA (`rea-agents` 7.0.0, after upgrading Node to 22.23.5) ran a full static application
graph over the www.playstation.com bundles (Evidence `ev_d2128391…b441`, 340/340 modules, complete
coverage). Scripted extraction covered the store and PlayStation Stars bundles (46 files), plus an
open-source survey of 15+ PSN projects (section 6). The PlayStation **mobile app** was NOT
analyzed: no clean APK source was reachable from this network (see section 7).

Labels: **Observed** = seen directly in HTTP responses or shipped code. **Inferred** = reasoned
from that evidence. **Unknown** = not established.

## 1. Can third parties get "Sign in with PlayStation"? No.

- **Observed.** Sony's website signs in with an OAuth 2.0 authorization-code flow:
  - `library.playstation.com` → `web.np.playstation.com/api/session/v1/signin`
  - → `ca.account.sony.com/api/authz/v3/oauth/authorize?client_id=e4a62faf-4b87-4fea-8565-caaabb3ac918&scope=web:core&access_type=offline&service_entity=urn:service-entity:psn`
  - `redirect_uri` is Sony's own backend (`web.np.playstation.com/api/session/v1/session`). Tokens stay server-side and the browser only gets cookies (backend-for-frontend pattern).
- **Observed.** `psn-api` and PSNAWP both use the *PlayStation App's* client:
  - client `09515159-7237-4370-9b40-3806e67c0891`
  - scope `psn:mobile.v2.core psn:clientapp`
  - redirect `com.scee.psxandroid.scecompcall://redirect`
  - The flow starts from the browser's `npsso` cookie.
- **Inferred.** Both clients are first-party, and their redirect URIs are locked to Sony. A third
  party can't register a redirect, so there is no self-serve OAuth. The only official route is a
  Sony partnership, as Discord did. This matches the earlier research report.

## 2. Endpoints and what they cost

| Need | Endpoint | Requests | Status |
|---|---|---|---|
| Online ID → accountId | `us-prof…/userProfile/v1/users/{onlineId}/profile2`, fallback `POST m.np…/api/search/v1/universalSearch` | 1–2 | Observed (psn-api) |
| About Me (ownership check) | `m.np…/api/userProfile/v1/internal/users/{id}/profiles` | 1 | Observed (psn-api, PSNAWP) |
| Games + playtime | `m.np…/api/gamelist/v2/users/{id}/titles?limit&offset` (`playDuration` ISO-8601) | 1 per 200 games | Observed |
| Trophy level | `m.np…/api/trophy/v1/users/{id}/trophySummary` | 1 | Observed |
| Trophy lists | `m.np…/api/trophy/v1/users/{id}/trophyTitles?limit&offset` | 1 per 800 titles | Observed |
| **Trophies of one game (player)** | `m.np…/api/trophy/v1/users/{id}/npCommunicationIds/{NPWR…}/trophyGroups/all/trophies?npServiceName=trophy\|trophy2` | 1 | **Verified live 13 Dec 2026** |
| Trophy names/icons (global) | `m.np…/api/trophy/v1/npCommunicationIds/{NPWR…}/trophyGroups/all/trophies?npServiceName=…` + `…/trophyGroups?npServiceName=…` | 2, once per game | **Verified live 13 Dec 2026** |
| Presence (one) | `m.np…/api/userProfile/v1/internal/users/{id}/basicPresences?type=primary` | 1 | Observed |
| **Presence (many)** | `m.np…/api/userProfile/v2/internal/users/basicPresences?type=primary&accountIds=a,b,c&platforms=PS4,PS5,MOBILE_APP,PSPC&withOwnGameTitleInfo=true` | **1 per 100 accounts** | Observed in PSNAWP `Client.get_presences` + its recorded test cassette (elements carry `accountId`), chiaki-ng `friends.cpp` and Darktide's PSN WebAPI (both chunk at 100) |
| Profiles (many, REST) | `m.np…/api/userProfile/v1/internal/users/profiles?accountIds=a,b,c` | 1 per 100 | Observed in psn-php + chiaki-ng. **Results are positional (no accountId in the reply)**, so they're not used: a missing entry would shift every following profile onto the wrong user |
| **Profiles (many)** | `web.np.playstation.com/api/graphql/v1/op`, op `UserDetails`, persisted hash `dd9d34183bfe31938b134d88baf1b89a24e67d0315793eeafbbb0fea235a7fe9`, query `userProfilesRetrieve(accountIds: [String]!) { profiles { avatar { url } onlineId } }` | 1 per batch | Observed in www.playstation.com bundle (client name `wraith`). Bearer-token use is **inferred** from psn-api calling the same host with a mobile token |

## 3. What we changed because of this

- **Batch presence is implemented.** See `HttpPsnClient.getPresences`,
  `Syncer.presenceSyncMany` and the worker's batching of presence jobs:
  - 50 accounts per request: 60 people online cost 2 requests instead of 60 (tested).
  - The shape is unverified, so the service is built to fail safe:
    - An unexpected response turns batching off for one hour and falls back to single lookups.
    - Accounts missing from a batch reply get one individual lookup, so "private" is never recorded as "offline".
    - Accounts we didn't ask for are ignored.
- **Batch profiles (GraphQL) are not used.** Two reasons:
  - It returns no About Me, so it can't prove ownership.
  - Persisted-query hashes change whenever Sony redeploys.
  - The weekly deep sync already refreshes names and avatars. Revisit if we need cheap avatar refresh for very large user counts.

## 4. Rate limits

- **Observed (andshrew API docs, author-flagged "needs confirmation").** About 300 requests per 15 min per
  account; a 429 carries `X-RateLimit-Next-Available: <unix ts>`. We now honour it, falling back to `Retry-After`.
- Home Assistant's official integration uses the same 300/15 min budget, and psn_monitor warns that polling under 30 s trips the limiter.

- **Observed.**
  - PSN sent no rate-limit headers (`x-ratelimit-*`) on the public auth hops we inspected.
  - Responses do carry `X-Psn-Request-Id` and `X-Psn-Correlation-Id`.
  - PSNAWP hard-codes 1 request per 3 s (300 per 15 min) "to comply with" PSN.
- **Inferred.** The limit is enforced server-side without telling clients. We pace at
  `PSN_MIN_INTERVAL_MS=3000` and cap at `PSN_WINDOW_CAP=280` per 15 min per service account.
  A 429 cools the account down for `Retry-After`, or 15 min when the header is missing.

## 5. Auth failure modes (open-source survey)

- Access token lasts 3600 s; refresh token and npsso about 2 months.
- `error_code=103` / `tosua` on the authorize redirect means the account must **accept new Terms of Service**
  at my.account.sony.com, and a new npsso alone won't fix it. We now do the authorize step ourselves
  (`npssoToCode`) so the admin sees exactly this message. `login_required` (4165) means the npsso has expired.
- Error codes: `2281604` = bad account ID (not found), `2281486` = data private. Our earlier mapping had
  2281604 as "private"; fixed.

## 6. Open-source projects checked

andshrew/PlayStation-Trophies + PlayStation-Stars docs, Tustin/psn-php, Tustin/PlayStationDiscord,
chiaki-ng-core, gotlougit/stationplayer (PS App API notes), misiektoja/psn_monitor, Home Assistant
`playstation_network`, RePod/psdle, sizovilya/go-psn-api, GOG Galaxy PSN plugin, PsnApiWrapperNet, psn_rs.

**None verifies PSN account ownership.** Home Assistant only links accounts already on the bot's
friends list. Our About Me challenge has no open-source precedent but uses only documented fields
(`aboutMe`, up to 140 chars).

## 7. Not done: the PlayStation mobile app

The trophy, gamelist and presence calls live in the Android app (`com.scee.psxandroid`), not the website.
apkpure, apkcombo and apkmirror were unreachable from this network, and uptodown generates its links in-page.
To analyze it with REA, put the APK or XAPK in a folder (from your own phone: `adb shell pm path com.scee.psxandroid`
then `adb pull`) and run `rea inspect-android-package` on it.

## 8. Verified live (2 Dec 2026, real service account, `npm run probe`)

| Assumption | Result |
|---|---|
| Our own npsso→code step (`npssoToCode`) + psn-api token exchange | ✔ works |
| Token lifetimes | access **1 h**, refresh token **~10 days** (not ~2 months as OSS docs say), npsso **60 days** (`expires_in` 5,183,848 s on ssocookie) |
| Batch presence `userProfile/v2/.../basicPresences` | ✔ top-level `basicPresences[]`, each with `accountId`; returns **non-friends** too |
| Batch profiles `.../profiles?accountIds=` | ✔ `profiles[]` **without accountId** (positional), still not used |
| Rate-limit headers on success | none (only `cache-control`, `x-psn-track-id`) |
| Played games | ✔ 335 titles in 2 pages of 200, `playDuration` parsed (10,768.9 h). **Categories include media apps** (Netflix, YouTube, Hulu, WWE Network: `ps4_videoservice_web_app`, `ps5_native_media_app`, `ps5_web_based_media_app`, `ps4_nongame_mini_app`), and real games marked `unknown` / `not_found`. Fix: apps excluded from game stats, platform from title-ID prefix |
| Trophy titles | ✔ 399 lists in one 800-page |
| Full first sync through queue/worker | 6 PSN requests, 15 s |

Changes made from these results:
- Media apps are excluded from game stats (`?include=apps` to list them).
- The npsso renewal warning now tracks the npsso's 60-day expiry.
- A regression test suite was added: `test/live-findings.test.ts`.

## 8b. Per-game trophies, verified live (13 Dec 2026, `npm run probe:trophies -- <onlineId>`)

The PS App trophy screen uses the two trophy endpoints in section 2. With a service-account token they work
for any player whose trophy privacy allows it.

| Finding | Consequence |
|---|---|
| `trophyTitles` entries carry `npServiceName` (`trophy2` for PS5, `trophy` for PS4) | Stored on `TrophyTitle`; fallback from platform |
| `npServiceName` optional for PS5 lists, **required for PS4**: without it, 404 code `2240525 "Resource not found"` | Always sent. `2240525` remapped from "private" to "not found" (it was wrong) |
| Player reply: `trophyId, trophyHidden, earned, earnedDateTime (earned only), trophyType, trophyRare (0–3), trophyEarnedRate ("96.3", a string)`, plus `trophySetVersion`, `lastUpdatedDateTime`, `rarestTrophies` | Rates coerced to numbers |
| Player reply's `lastUpdatedDateTime` equals that list's `lastUpdatedDateTime` in `trophyTitles` | Exact cache invalidation: refetch only when the list changed |
| Definitions return the **real name and description of hidden trophies** | We mask unearned hidden trophies ourselves (`spoilers=1` to show) |
| Whole list in one reply (55 and 43 trophies), `totalItemCount` matches | Paging loop kept only as a safeguard |
| DLC: `trophyGroups` gives `default`, `001`, … with names | Exposed as `groups` |

## 9. Still unknown

1. The hard maximum of `accountIds` per batch call (100 is used, as by chiaki-ng and Darktide).
2. Whether the `UserDetails` GraphQL op accepts a mobile Bearer token.
3. Real 429 behaviour: threshold, window and `Retry-After` / `X-RateLimit-Next-Available` presence. Deliberately not provoked.

Verification plan: add the service account (`npm run sa:add`), link a test PSN account, then
check the `psn` log lines and `/admin/status`. A `PSN SCHEMA CHANGE` or `batch presence endpoint
unusable` log line means one of the assumptions above was wrong. The fallbacks keep the service
working while it gets fixed.
