-- PSN service accounts WE own. They read other users' public data.
CREATE TABLE service_accounts (
  id                  text PRIMARY KEY,
  label               text NOT NULL,
  state               text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'needs_npsso', 'disabled')),
  npsso_enc           text NOT NULL,
  refresh_enc         text,
  refresh_expires_at  timestamptz,
  access_enc          text,
  access_expires_at   timestamptz,
  refresh_lease_until timestamptz,
  -- rate limiter state (shared by every process via row lock)
  next_slot_at        timestamptz NOT NULL DEFAULT now(),
  window_start        timestamptz NOT NULL DEFAULT now(),
  window_count        int NOT NULL DEFAULT 0,
  cooldown_until      timestamptz,
  consecutive_failures int NOT NULL DEFAULT 0,
  last_error          text,
  last_error_at       timestamptz,
  total_requests      bigint NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- One app user <-> one PSN account, and one PSN account <-> one app user.
CREATE TABLE psn_links (
  user_id        text PRIMARY KEY,
  account_id     text NOT NULL UNIQUE,
  online_id      text NOT NULL,
  visibility     text NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'private')),
  verified_at    timestamptz NOT NULL DEFAULT now(),
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Pending About-Me challenges.
CREATE TABLE link_challenges (
  user_id          text PRIMARY KEY,
  account_id       text NOT NULL,
  online_id        text NOT NULL,
  code             text NOT NULL,
  expires_at       timestamptz NOT NULL,
  attempts         int NOT NULL DEFAULT 0,
  last_attempt_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX link_challenges_expires_idx ON link_challenges (expires_at);

-- Audit trail + source for per-user rate limits.
CREATE TABLE link_events (
  id          bigserial PRIMARY KEY,
  user_id     text NOT NULL,
  account_id  text,
  event       text NOT NULL,
  detail      jsonb,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX link_events_user_idx ON link_events (user_id, event, at);
CREATE INDEX link_events_at_idx ON link_events (at);

-- Latest snapshot of a linked PSN account. Source of truth for the API.
CREATE TABLE psn_accounts (
  account_id          text PRIMARY KEY,
  online_id           text NOT NULL,
  avatar_url          text,
  is_plus             boolean NOT NULL DEFAULT false,
  trophy_summary      jsonb,
  games_visible       boolean,
  trophies_visible    boolean,
  presence_visible    boolean,
  presence            jsonb,
  presence_fetched_at timestamptz,
  last_full_sync_at   timestamptz,
  last_deep_sync_at   timestamptz,
  last_sync_error     text,
  last_viewed_at      timestamptz,
  missing_count       int NOT NULL DEFAULT 0,
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX psn_accounts_viewed_idx ON psn_accounts (last_viewed_at);
CREATE INDEX psn_accounts_full_sync_idx ON psn_accounts (last_full_sync_at);

CREATE TABLE psn_games (
  account_id    text NOT NULL REFERENCES psn_accounts (account_id) ON DELETE CASCADE,
  title_id      text NOT NULL,
  name          text NOT NULL,
  image_url     text,
  platform      text NOT NULL,
  play_count    int NOT NULL DEFAULT 0,
  play_seconds  bigint NOT NULL DEFAULT 0,
  first_played  timestamptz,
  last_played   timestamptz,
  PRIMARY KEY (account_id, title_id)
);
CREATE INDEX psn_games_playtime_idx ON psn_games (account_id, play_seconds DESC);
CREATE INDEX psn_games_recent_idx ON psn_games (account_id, last_played DESC NULLS LAST);

CREATE TABLE psn_trophy_titles (
  account_id          text NOT NULL REFERENCES psn_accounts (account_id) ON DELETE CASCADE,
  np_communication_id text NOT NULL,
  name                text NOT NULL,
  icon_url            text,
  platform            text,
  progress            int NOT NULL DEFAULT 0,
  earned              jsonb NOT NULL,
  defined             jsonb,
  last_updated        timestamptz,
  PRIMARY KEY (account_id, np_communication_id)
);
CREATE INDEX psn_trophy_titles_recent_idx ON psn_trophy_titles (account_id, last_updated DESC NULLS LAST);

-- Durable job queue. One row per (account, kind): enqueueing is idempotent.
CREATE TABLE sync_jobs (
  id            bigserial PRIMARY KEY,
  account_id    text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('full_sync', 'presence')),
  priority      int NOT NULL DEFAULT 100,
  run_after     timestamptz NOT NULL DEFAULT now(),
  attempts      int NOT NULL DEFAULT 0,
  max_attempts  int NOT NULL DEFAULT 8,
  rerun         boolean NOT NULL DEFAULT false,
  dead          boolean NOT NULL DEFAULT false,
  locked_by     text,
  locked_until  timestamptz,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, kind)
);
CREATE INDEX sync_jobs_ready_idx ON sync_jobs (priority, run_after) WHERE NOT dead;

-- Runtime settings (kill switch) + leader leases.
CREATE TABLE settings (
  key    text PRIMARY KEY,
  value  jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE leases (
  name         text PRIMARY KEY,
  holder       text NOT NULL,
  lease_until  timestamptz NOT NULL
);
