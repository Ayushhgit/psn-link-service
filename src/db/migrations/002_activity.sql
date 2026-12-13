-- Activity feed: things worth showing in a social feed, detected during sync.
CREATE TABLE psn_activity (
  id            bigserial PRIMARY KEY,
  account_id    text NOT NULL REFERENCES psn_accounts (account_id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('trophies_earned', 'platinum', 'new_game', 'now_playing', 'trophy_level_up')),
  payload       jsonb NOT NULL,
  -- de-duplication key so re-running a sync never double-posts
  dedupe_key    text NOT NULL,
  at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, dedupe_key)
);
CREATE INDEX psn_activity_account_idx ON psn_activity (account_id, id DESC);

-- Outbox for webhook delivery to the main app (at-least-once, signed).
CREATE TABLE webhook_outbox (
  id            bigserial PRIMARY KEY,
  activity_id   bigint NOT NULL REFERENCES psn_activity (id) ON DELETE CASCADE,
  attempts      int NOT NULL DEFAULT 0,
  next_try_at   timestamptz NOT NULL DEFAULT now(),
  locked_until  timestamptz,
  delivered_at  timestamptz,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_outbox_ready_idx ON webhook_outbox (next_try_at) WHERE delivered_at IS NULL;
