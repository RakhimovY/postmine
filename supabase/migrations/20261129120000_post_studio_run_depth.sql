
alter table public.studio_runs add column billing_attempts integer not null default 0,
  add column deep_read boolean not null default false;

create or replace function public.studio_run_next_attempt(p_run uuid, p_token uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt integer;
begin
  update public.studio_runs set billing_attempts = billing_attempts + 1
    where id = p_run and status = 'running' and lease_token = p_token
    returning billing_attempts into v_attempt;
  return v_attempt;
end $$;

create or replace function public.studio_run_mark_deep_read(p_run uuid, p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.studio_runs set deep_read = true
    where id = p_run and status = 'running' and lease_token = p_token;
  return found;
end $$;

revoke all on function public.studio_run_next_attempt(uuid, uuid) from public, anon, authenticated;
revoke all on function public.studio_run_mark_deep_read(uuid, uuid) from public, anon, authenticated;
grant execute on function public.studio_run_next_attempt(uuid, uuid) to service_role;
grant execute on function public.studio_run_mark_deep_read(uuid, uuid) to service_role;
