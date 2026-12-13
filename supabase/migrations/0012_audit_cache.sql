

CREATE TABLE IF NOT EXISTS project_audit_results (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url           text,
  status        text        NOT NULL DEFAULT 'running',  -- 'running' | 'done' | 'error'
  score         int,                                     -- headline mobile Performance score
  seo           jsonb,                                   -- SeoBlock
  technical     jsonb,                                   -- TechnicalBlock
  geo           jsonb,                                   -- GeoBlock
  error         text,                                    -- set when status='error'
  audited_at    timestamptz,                             -- when a 'done' audit completed
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_audit_results_workspace_uniq UNIQUE (workspace_id)
);

CREATE INDEX IF NOT EXISTS project_audit_results_workspace_id
  ON project_audit_results (workspace_id);

DROP TRIGGER IF EXISTS project_audit_results_touch ON project_audit_results;
CREATE TRIGGER project_audit_results_touch
  BEFORE UPDATE ON project_audit_results
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();


ALTER TABLE project_audit_results ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS project_audit_results_select ON project_audit_results;
CREATE POLICY project_audit_results_select ON project_audit_results FOR SELECT
  USING (workspace_id IN (SELECT private.user_workspace_ids()));

DROP POLICY IF EXISTS project_audit_results_insert ON project_audit_results;
CREATE POLICY project_audit_results_insert ON project_audit_results FOR INSERT
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));

DROP POLICY IF EXISTS project_audit_results_update ON project_audit_results;
CREATE POLICY project_audit_results_update ON project_audit_results FOR UPDATE
  USING (workspace_id IN (SELECT private.user_workspace_ids()))
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));

DROP POLICY IF EXISTS project_audit_results_delete ON project_audit_results;
CREATE POLICY project_audit_results_delete ON project_audit_results FOR DELETE
  USING (workspace_id IN (SELECT private.user_workspace_ids()));
