create or replace function public.studio_run_finish(p_run uuid, p_token uuid, p_now timestamptz,
  p_status text, p_error_code text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('done', 'failed') then raise exception 'studio_invalid_status' using errcode = '22023'; end if;
  update public.studio_runs set status = p_status, error_code = p_error_code, finished_at = p_now, lease_until = null
    where id = p_run and status = 'running' and lease_token = p_token;
  if found and p_status = 'failed' then
    update public.studio_daily_batches set state = 'failed', lease_until = null
      where run_id = p_run and state = 'preparing';
  end if;
  return found;
end $$;
