
ALTER TABLE agents_feed
  ADD COLUMN IF NOT EXISTS engaged_at timestamptz;
