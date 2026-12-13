

CREATE TABLE IF NOT EXISTS agents_feed (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  platform           text        NOT NULL,            -- 'x' | 'linkedin' | 'devto' (agent/platform)
  type               text        NOT NULL DEFAULT 'post',  -- 'post' (P1, live) | 'opportunity' (P2)
  content            text,                            -- the ready post text (or reply draft, P2)
  content_hash       text,                            -- generated-post dedup (sha256 of normalized content)
  source_external_id text,                            -- opportunity dedup: the X thread id (P2)
  source_thread      jsonb,                           -- found-thread metadata: author, snippet, age, metrics (P2)
  angle              text,                            -- the rotation angle used (cooldown history)
  score              numeric,                         -- reach-judge overall score (0-100), nullable
  tier               text,                            -- reach/opportunity tier, nullable
  status             text        NOT NULL DEFAULT 'current',  -- 'current' | 'posted' | 'dismissed'
  posted_url         text,                            -- live-post permalink after a successful publish
  locale             text,                            -- the UI locale the item was generated for ('en'|'ru')
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE TRIGGER agents_feed_touch
  BEFORE UPDATE ON agents_feed
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();


CREATE INDEX IF NOT EXISTS agents_feed_ws_platform_status
  ON agents_feed (workspace_id, platform, status);

CREATE INDEX IF NOT EXISTS agents_feed_ws_platform_hash
  ON agents_feed (workspace_id, platform, content_hash);

CREATE UNIQUE INDEX IF NOT EXISTS agents_feed_ws_source_external_uniq
  ON agents_feed (workspace_id, source_external_id)
  WHERE source_external_id IS NOT NULL;


ALTER TABLE agents_feed ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agents_feed_select ON agents_feed;
CREATE POLICY agents_feed_select ON agents_feed FOR SELECT
  USING (workspace_id IN (SELECT private.user_workspace_ids()));

DROP POLICY IF EXISTS agents_feed_insert ON agents_feed;
CREATE POLICY agents_feed_insert ON agents_feed FOR INSERT
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));

DROP POLICY IF EXISTS agents_feed_update ON agents_feed;
CREATE POLICY agents_feed_update ON agents_feed FOR UPDATE
  USING (workspace_id IN (SELECT private.user_workspace_ids()))
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));

DROP POLICY IF EXISTS agents_feed_delete ON agents_feed;
CREATE POLICY agents_feed_delete ON agents_feed FOR DELETE
  USING (workspace_id IN (SELECT private.user_workspace_ids()));
