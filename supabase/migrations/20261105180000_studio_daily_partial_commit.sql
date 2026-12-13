create or replace function public.studio_daily_commit(p_user uuid, p_workspace uuid, p_day date, p_run uuid,
  p_posts jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if jsonb_array_length(p_posts) not between 1 and 4 then raise exception 'studio_daily_size' using errcode = '22023'; end if;
  update public.studio_daily_batches set state = 'ready', lease_until = null
    where user_id = p_user and local_day = p_day and run_id = p_run and state = 'preparing';
  if not found then raise exception 'studio_claim_lost' using errcode = 'P0001'; end if;
  insert into public.studio_posts (user_id, workspace_id, run_id, about, about_label, shape, text, sample_id,
      batch_position, local_day)
    select p_user, p_workspace, p_run, e->>'about', e->>'about_label', e->>'shape', e->>'text',
      nullif(e->>'sample_id', '')::uuid, n::int, p_day
    from jsonb_array_elements(p_posts) with ordinality as t(e, n);
  update public.studio_runs set status = 'done', posts_done = jsonb_array_length(p_posts), finished_at = now() where id = p_run;
end $$;
