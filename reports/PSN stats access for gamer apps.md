# PSN / PS5 stats for gamer social app: research findings and plan

## Context
The app has Steam login. Sony offers no public "Sign in with PlayStation" for third parties, and without PS5 support users won't come. The goal is to let users link a PSN account and show PS5 stats (games, hours, trophies, recently played, live presence) with ownership verification that can't be faked.

## Research findings (web search, Dec 2026)

### 1. Official Sony route exists, but only for partners
- Sony runs OAuth 2.0 (auth.api.sonyentertainmentnetwork.com). FusionAuth and PlayFab both ship "Login with PSN" connectors, but their client credentials come from Sony's developer portal, which requires a licensed relationship with Sony (game devs and publishers).
- Player Network docs: PS5 access is "not open to individual developers, requires formal business relationship with Sony".
- Discord's PSN connection (live since Jan 2022) came from a Sony–Discord partnership announced in May 2021. It is not a public program.
- No public "Sign in with PlayStation" program had been announced as of 2026.
- **Action:** pursue a Sony partnership in parallel (PlayStation Partners / BD contact) once there is traction, but don't block launch on it.

### 2. Unofficial PSN API is the de facto route
Every tracker uses it: PSNProfiles, Exophase, PlatPrices, PlayTracker, Panax (viral 2026 timeline app), Home Assistant's official PSN integration, GOG Galaxy plugin.
- **Auth:** npsso (64-char cookie from `ca.account.sony.com/api/v1/ssocookie`) → access code → access and refresh tokens. Refresh token lasts ~2 months. Generating a new npsso kills the old one.
- **Libraries:** `psn-api` (Node/TS, achievements-app) and PSNAWP (Python).
- **Data available:**
  - Profile and aboutMe: `getProfileFromUserName`
  - accountId lookup: `makeUniversalSearch`
  - Trophy titles: `getUserTitles`
  - Earned trophies: `getUserTrophiesEarnedForTitle`
  - Played games with `playDuration` (ISO 8601, e.g. PT243H18M48S), first and last played, play count: `getUserPlayedGames`, which covers PS4/PS5 only, with no PS3 playtime.
  - Recently played: `getRecentlyPlayedGames`
  - Presence (online, current game, platform): `getBasicPresence`
- **External-user reads work** with *your own* service-account token, provided the target's privacy settings allow it.
- **Rate limit:** PSNAWP self-limits to 1 req / 3 s (~300 per 15 min) per account. Going harder risks throttling or bans.

### 3. How existing products verify ownership
- PSNProfiles and PlatPrices: the user enters their online ID, the site gives them a code, the user pastes it into their PSN **About Me**, and the site reads the profile and verifies. The code can be removed after verifying.
- Alternative: the user sends a friend request to a bot account. It scales poorly because of PSN's friend cap.
- Panax and some apps ask the user for their npsso. That is password-equivalent, so avoid it.

### 4. Privacy settings the user must set
- Gaming History / Trophies = **Anyone**, so a service account can read games, hours and trophies.
- Online Status + Now Playing = **Anyone** for presence. Discord requires the same.
- Hidden games also hide their trophies.

### 5. Legal and ToS risk
- PSN ToS bans "unauthorized hardware or software to access PlayStation Services" and bots/scripts.
- Risk falls mainly on the **service accounts** (they can be banned) and on breakage when endpoints change.
- No Sony cease-and-desist or lawsuit against trophy sites was found. PSNProfiles and Exophase have run for 10+ years.
- Mitigations:
  - Read public data only, at low volume.
  - Don't use Sony logos or imply endorsement.
  - Never store user npsso.
  - Keep a kill switch.
  - Store accountId + stats (GDPR: lawful basis = consent, deletion on unlink).

### 6. Fallbacks
- Manual library entry, or a screenshot import (OCR of the trophy or game list).
- Sony Data Access Request: Excel export of personal data. It is not confirmed to include playtime, so it's weak.

## Recommended architecture
1. **Link flow:**
   - User enters their online ID. Backend resolves it to an **accountId** (stable; online IDs can change).
   - Backend issues a random nonce (e.g. `GG-7F3K9Q`, 15-minute TTL). The user pastes it into About Me.
   - Backend fetches the profile, matches the nonce, binds accountId to the user, and invalidates the nonce.
   - A privacy-check step tests that games and trophies are readable and shows a fix-it guide if they aren't.
2. **PSN gateway service:**
   - Pool of N service accounts, each with its npsso → refresh token stored encrypted.
   - Auto-refresh tokens, and alert ~1 week before the 2-month expiry.
   - Per-account token-bucket limiter (≤1 req / 3 s).
   - Wrap `psn-api` behind an internal interface so the source can be swapped for the official API later.
3. **Sync jobs (queue):**
   - On link: full import of titles, played games and trophies.
   - Daily: incremental sync, diffing on trophy-title `lastUpdatedDateTime`.
   - Presence: poll every 2–5 minutes, only for users active in the app or followed by active users. There's no webhook or push.
   - On-demand refresh when a profile is viewed, with a cache of about 10 minutes.
4. **Storage:** users ↔ psn_links(accountId, onlineId, verifiedAt), games(titleId, playDuration, firstPlayed, lastPlayed), trophies summary, and a presence cache in Redis.
5. **Ops:** a health check that alerts on 401s or schema changes, an admin kill switch, and an unlink + delete endpoint.

## Next steps once the plan is approved
- Save this research as `C:\Users\KIIT0001\Desktop\ps5\reports\PSN stats access for gamer apps.md` (with sources).
- Optional: scaffold a small Node/TS proof of concept in `ps5/` with `psn-api`, covering a verification endpoint, played-games fetch and presence fetch, tested against one service-account npsso the user provides.

## Verification
- PoC: link a real test PSN account via the About Me code, confirm the accountId binding, and fetch playDuration plus trophies for a public profile.
- Confirm a private profile returns a clear "fix privacy settings" error.
- Confirm the limiter keeps requests at ≤1 per 3 s.

## Sources
- FusionAuth Sony PSN IdP: https://fusionauth.io/docs/lifecycle/authenticate-users/identity-providers/gaming/sony
- PlayFab Login with PSN: https://learn.microsoft.com/en-us/rest/api/playfab/client/authentication/login-with-psn?view=playfab-rest
- Player Network PS5 docs: https://docs.playernetwork.intlgame.com/docs/Authentication/ThirdParty/PS5/
- psn-api README: https://cdn.jsdelivr.net/npm/psn-api@2.18.0/README.md
- PSNAWP docs: https://psnawp.readthedocs.io/en/latest/generated/psnawp_api.psnawp.html
- PSNAWP title_stats (playDuration): https://psnawp.readthedocs.io/en/latest/generated/psnawp_api.models.title_stats.html
- Discord PSN connection: https://discord.com/blog/playstation-discord-account-connection-linking-game-status
- PlayStation link Discord: https://www.playstation.com/en-us/support/subscriptions/link-status-discord/
- PSNProfiles About Me code: https://forum.psnprofiles.com/topic/111175-about-me-code/
- PlatPrices library linking: https://platprices.com/help/library
- PSN privacy settings: https://www.playstation.com/en-us/support/account/privacy-settings-psn/
- PSN Terms of Service: https://www.playstation.com/en-hk/legal/psn-terms-of-service/
- Conduct Atlas bots clause: https://conductatlas.com/platform/sony-playstation/playstation-terms-of-service/provision/CA-P-031389/prohibition-on-bots-scripts-or-automated-methods/
- Sony Data Access Request: https://www.playstation.com/en-ie/support/account/data-request/
- Panax timeline app (Push Square): https://www.pushsquare.com/news/2026/05/this-viral-app-turns-your-playstation-history-into-a-scrollable-timeline
- Home Assistant PSN integration: https://www.home-assistant.io/integrations/playstation_network
- GOG Galaxy PSN npsso: https://gog.com/forum/general_beta_gog_galaxy_2.0/trying_to_connect_to_psn_account
- PlayTracker guide: https://playtracker.net/guide/setting_up/
