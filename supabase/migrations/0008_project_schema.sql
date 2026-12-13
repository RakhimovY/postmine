

ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS url text;


CREATE TABLE project_profiles (
  workspace_id  uuid        PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  name          text,
  tagline       text,
  one_liner     text,
  description   text,
  category      text,
  icp           text,                  -- target audience / ICP
  value_prop    text,
  features      jsonb,                 -- [{title, desc}]
  pricing       jsonb,                 -- [{tier, price, is_free, highlights[]}]
  brand_voice   jsonb,                 -- {tone, words[], avoid[], sample}; eager internal data
  socials       jsonb,                 -- {x, linkedin, github, ...}
  raw_excerpt   text,                  -- truncated scrape for debug/regeneration
  model         text,                  -- which model extracted this
  parsed_at     timestamptz,
  version       int         DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER project_profiles_touch
  BEFORE UPDATE ON project_profiles
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();


CREATE TABLE project_documents (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind          text        NOT NULL,
  title         text,
  content_md    text,
  is_free       boolean     NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX project_documents_workspace_id ON project_documents (workspace_id);
CREATE INDEX project_documents_workspace_kind ON project_documents (workspace_id, kind);


CREATE TABLE project_competitors (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url           text,
  name          text,
  reason        text,
  rank          int,
  status        text        NOT NULL DEFAULT 'validated',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX project_competitors_workspace_id ON project_competitors (workspace_id);
CREATE INDEX project_competitors_workspace_rank ON project_competitors (workspace_id, rank);


ALTER TABLE project_profiles    ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_documents   ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_competitors ENABLE ROW LEVEL SECURITY;

CREATE POLICY project_profiles_select ON project_profiles FOR SELECT
  USING (workspace_id IN (SELECT private.user_workspace_ids()));
CREATE POLICY project_profiles_insert ON project_profiles FOR INSERT
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));
CREATE POLICY project_profiles_update ON project_profiles FOR UPDATE
  USING (workspace_id IN (SELECT private.user_workspace_ids()))
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));
CREATE POLICY project_profiles_delete ON project_profiles FOR DELETE
  USING (workspace_id IN (SELECT private.user_workspace_ids()));

CREATE POLICY project_documents_select ON project_documents FOR SELECT
  USING (workspace_id IN (SELECT private.user_workspace_ids()));
CREATE POLICY project_documents_insert ON project_documents FOR INSERT
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));
CREATE POLICY project_documents_update ON project_documents FOR UPDATE
  USING (workspace_id IN (SELECT private.user_workspace_ids()))
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));
CREATE POLICY project_documents_delete ON project_documents FOR DELETE
  USING (workspace_id IN (SELECT private.user_workspace_ids()));

CREATE POLICY project_competitors_select ON project_competitors FOR SELECT
  USING (workspace_id IN (SELECT private.user_workspace_ids()));
CREATE POLICY project_competitors_insert ON project_competitors FOR INSERT
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));
CREATE POLICY project_competitors_update ON project_competitors FOR UPDATE
  USING (workspace_id IN (SELECT private.user_workspace_ids()))
  WITH CHECK (workspace_id IN (SELECT private.user_workspace_ids()));
CREATE POLICY project_competitors_delete ON project_competitors FOR DELETE
  USING (workspace_id IN (SELECT private.user_workspace_ids()));
