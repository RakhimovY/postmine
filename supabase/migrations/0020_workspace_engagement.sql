
ALTER TABLE workspaces
  ADD COLUMN IF NOT EXISTS last_visit_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_nudge_at timestamptz,
  ADD COLUMN IF NOT EXISTS nudge_streak integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_opportunity_find_at timestamptz,
  ADD COLUMN IF NOT EXISTS email_opt_out boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS unsubscribe_token uuid NOT NULL DEFAULT gen_random_uuid();

CREATE INDEX IF NOT EXISTS workspaces_unsub_token_idx ON workspaces (unsubscribe_token);
