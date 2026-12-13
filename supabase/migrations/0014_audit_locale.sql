
ALTER TABLE project_audit_results
  ADD COLUMN IF NOT EXISTS locale text;  -- 'en' | 'ru' | NULL (= default en)
