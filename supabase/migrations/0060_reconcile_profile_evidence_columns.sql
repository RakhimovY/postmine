
ALTER TABLE public.project_profiles
  ADD COLUMN IF NOT EXISTS primary_search_evidence jsonb NULL;

ALTER TABLE public.agents_feed
  ADD COLUMN IF NOT EXISTS judge_reason text NULL;
