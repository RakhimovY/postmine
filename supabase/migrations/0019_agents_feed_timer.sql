

ALTER TABLE agents_feed
  ADD COLUMN IF NOT EXISTS next_at timestamptz;

UPDATE agents_feed
  SET next_at = created_at + interval '48 hours'
  WHERE type = 'post' AND next_at IS NULL;

UPDATE agents_feed a
  SET status = 'dismissed'
  WHERE a.type = 'post'
    AND a.status = 'current'
    AND EXISTS (
      SELECT 1 FROM agents_feed b
      WHERE b.type = 'post'
        AND b.status = 'current'
        AND b.workspace_id = a.workspace_id
        AND b.platform = a.platform
        AND (b.created_at > a.created_at OR (b.created_at = a.created_at AND b.id > a.id))
    );


CREATE UNIQUE INDEX IF NOT EXISTS agents_feed_one_current_post
  ON agents_feed (workspace_id, platform)
  WHERE type = 'post' AND status = 'current';
