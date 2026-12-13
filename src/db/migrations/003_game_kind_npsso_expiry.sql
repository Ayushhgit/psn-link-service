-- Verified live: PSN's played list mixes games with media/non-game apps (Netflix, YouTube, VR demos).
ALTER TABLE psn_games ADD COLUMN is_game boolean NOT NULL DEFAULT true;
ALTER TABLE psn_games ADD COLUMN category text;
CREATE INDEX psn_games_game_playtime_idx ON psn_games (account_id, is_game, play_seconds DESC);

-- Verified live: npsso lives 60 days, refresh tokens only ~10. Renewal warnings must track the npsso.
ALTER TABLE service_accounts ADD COLUMN npsso_expires_at timestamptz;
UPDATE service_accounts SET npsso_expires_at = created_at + interval '60 days' WHERE npsso_expires_at IS NULL;
