
ALTER TABLE project_audit_results
  ADD COLUMN IF NOT EXISTS stage text;  -- 'loading_site' | 'pagespeed' | 'onpage' | NULL
