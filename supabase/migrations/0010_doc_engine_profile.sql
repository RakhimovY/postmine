
ALTER TABLE project_profiles
  ADD COLUMN IF NOT EXISTS pain_terms       text[] DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS competitor_names text[] DEFAULT '{}';
