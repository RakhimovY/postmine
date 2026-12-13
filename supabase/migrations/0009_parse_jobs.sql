
CREATE TABLE parse_jobs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url           text,
  status        text        NOT NULL DEFAULT 'queued',  -- queued|running|done|error
  stages        jsonb       NOT NULL DEFAULT '[]',
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER parse_jobs_touch
  BEFORE UPDATE ON parse_jobs
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE INDEX parse_jobs_workspace_id ON parse_jobs (workspace_id);
CREATE INDEX parse_jobs_active ON parse_jobs (workspace_id, created_at DESC)
  WHERE status IN ('queued', 'running');

ALTER TABLE parse_jobs ENABLE ROW LEVEL SECURITY;

CREATE POLICY parse_jobs_select ON parse_jobs FOR SELECT
  USING (workspace_id IN (SELECT private.user_workspace_ids()));
