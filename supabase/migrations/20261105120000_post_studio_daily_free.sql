create or replace function public.studio_daily_claim(p_user uuid, p_day date, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_batch public.studio_daily_batches;
  v_run uuid;
  v_token uuid;
begin
  insert into public.studio_daily_batches (user_id, local_day, state) values (p_user, p_day, 'preparing')
    on conflict do nothing;
  select * into v_batch from public.studio_daily_batches where user_id = p_user and local_day = p_day for update;
  if v_batch.state = 'ready' then
    return jsonb_build_object('claimed', false, 'state', 'ready', 'attempts', v_batch.attempts);
  end if;
  if v_batch.state = 'preparing' and v_batch.lease_until > p_now then
    return jsonb_build_object('claimed', false, 'state', 'preparing', 'attempts', v_batch.attempts);
  end if;
  if v_batch.attempts >= 3 then
    update public.studio_daily_batches set state = 'failed', lease_until = null
      where user_id = p_user and local_day = p_day;
    update public.studio_runs set status = 'failed', error_code = 'attempts_exhausted', finished_at = p_now
      where id = v_batch.run_id and status = 'running';
    return jsonb_build_object('claimed', false, 'state', 'failed', 'attempts', v_batch.attempts);
  end if;
  update public.studio_runs set status = 'failed', error_code = 'lease_expired', finished_at = p_now
    where id = v_batch.run_id and status = 'running';
  insert into public.studio_runs (user_id, kind, status, posts_target, free, lease_until, started_at)
    values (p_user, 'daily', 'running', 4, true, p_now + interval '10 minutes', p_now)
    returning id, lease_token into v_run, v_token;
  update public.studio_daily_batches set state = 'preparing', attempts = attempts + 1,
      lease_until = p_now + interval '10 minutes', run_id = v_run
    where user_id = p_user and local_day = p_day;
  return jsonb_build_object('claimed', true, 'state', 'preparing', 'runId', v_run, 'leaseToken', v_token,
    'attempts', v_batch.attempts + 1);
end $$;
