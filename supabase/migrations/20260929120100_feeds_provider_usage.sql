
create table public.feeds_provider_usage (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  request_id text not null,
  op text not null check (op in ('advanced_search')),
  outcome text not null check (outcome in ('reserved', 'ok', 'failed')),
  http_status int,
  rows_returned int not null check (rows_returned >= 0),
  estimated_credits int not null check (estimated_credits > 0),
  estimate_basis text not null check (estimate_basis in ('documented', 'pilot_observed', 'unknown')),
  basis_ref text not null,
  day text not null,
  created_at timestamptz not null default now()
);

create index feeds_provider_usage_scope_day
  on public.feeds_provider_usage (workspace_id, user_id, x_account_id, day);
create index feeds_provider_usage_request
  on public.feeds_provider_usage (request_id);
create index feeds_provider_usage_day
  on public.feeds_provider_usage (day);

alter table public.feeds_provider_usage enable row level security;
revoke all on public.feeds_provider_usage from public, anon, authenticated;
grant select on public.feeds_provider_usage to anon, authenticated;
grant all on public.feeds_provider_usage to service_role;

create policy feeds_provider_usage_owner_select
  on public.feeds_provider_usage for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy feeds_provider_usage_permanent_select
  on public.feeds_provider_usage as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create function public.feeds_reserve_provider_usage(
  p_workspace_id uuid,
  p_user_id uuid,
  p_x_account_id text,
  p_request_id text,
  p_day text,
  p_estimated_credits int,
  p_basis_ref text,
  p_cap numeric
) returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_spent bigint;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('feeds_provider_usage:' || p_day, 0));
  if p_cap is not null then
    select coalesce(sum(estimated_credits), 0) into v_spent
      from public.feeds_provider_usage
      where day = p_day;
    if v_spent + p_estimated_credits > p_cap then
      return null;
    end if;
  end if;
  insert into public.feeds_provider_usage (
    workspace_id, user_id, x_account_id, request_id, op, outcome, http_status, rows_returned,
    estimated_credits, estimate_basis, basis_ref, day
  ) values (
    p_workspace_id, p_user_id, p_x_account_id, p_request_id, 'advanced_search', 'reserved', null, 0,
    p_estimated_credits, 'pilot_observed', p_basis_ref, p_day
  ) returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.feeds_reserve_provider_usage(uuid, uuid, text, text, text, int, text, numeric)
  from public, anon, authenticated;
grant execute on function public.feeds_reserve_provider_usage(uuid, uuid, text, text, text, int, text, numeric)
  to service_role;
