

CREATE TABLE IF NOT EXISTS workspace_agent_settings (
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  platform      text        NOT NULL,            -- 'x' | 'linkedin' | 'devto' | 'telegram'
  locale        text        NOT NULL,            -- post language for this platform ('en' | 'ru')
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, platform)
);

CREATE OR REPLACE TRIGGER workspace_agent_settings_touch
  BEFORE UPDATE ON workspace_agent_settings
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();


ALTER TABLE workspace_agent_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workspace_agent_settings_select ON workspace_agent_settings;
CREATE POLICY workspace_agent_settings_select ON workspace_agent_settings FOR SELECT
  USING (workspace_id IN (SELECT private.user_workspace_ids()));

DROP POLICY IF EXISTS workspace_agent_settings_insert ON workspace_agent_settings;
CREATE POLICY workspace_agent_settings_insert ON workspace_agent_settings FOR INSERT
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));

DROP POLICY IF EXISTS workspace_agent_settings_update ON workspace_agent_settings;
CREATE POLICY workspace_agent_settings_update ON workspace_agent_settings FOR UPDATE
  USING (workspace_id IN (SELECT private.user_workspace_ids()))
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));

DROP POLICY IF EXISTS workspace_agent_settings_delete ON workspace_agent_settings;
CREATE POLICY workspace_agent_settings_delete ON workspace_agent_settings FOR DELETE
  USING (workspace_id IN (SELECT private.user_workspace_ids()));
