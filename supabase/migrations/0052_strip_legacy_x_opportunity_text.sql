update public.agents_feed
set source_thread = jsonb_set(source_thread, '{snippet}', '""'::jsonb, true)
where type = 'opportunity'
  and platform = 'x'
  and status <> 'current'
  and coalesce(source_thread->>'snippet', '') <> '';
