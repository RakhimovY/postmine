
create table public.feeds_member_snapshots (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  source_key text not null check (
    source_key in ('followers', 'following', 'engaged') or source_key ~ '^list:[0-9]{1,20}$'
  ),
  generation uuid not null default gen_random_uuid(),
  refreshed_at timestamptz,
  truncated boolean not null default false,
  member_count int not null default 0 check (member_count between 0 and 400),
  refresh_lease_until timestamptz,
  primary key (workspace_id, user_id, x_account_id, source_key)
);

create table public.feeds_members (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  source_key text not null check (
    source_key in ('followers', 'following', 'engaged') or source_key ~ '^list:[0-9]{1,20}$'
  ),
  generation uuid not null,
  x_user_id text not null check (x_user_id ~ '^[0-9]{1,20}$'),
  handle text not null check (handle ~ '^[A-Za-z0-9_]{1,15}$'),
  rank int not null check (rank between 1 and 400),
  last_interaction_at timestamptz,
  refreshed_at timestamptz not null default now(),
  constraint feeds_members_unique unique (workspace_id, user_id, x_account_id, source_key, x_user_id)
);

create index feeds_members_source_rank
  on public.feeds_members (workspace_id, user_id, x_account_id, source_key, rank);

alter table public.feeds_member_snapshots enable row level security;
revoke all on public.feeds_member_snapshots from public, anon, authenticated;
grant select on public.feeds_member_snapshots to anon, authenticated;
grant all on public.feeds_member_snapshots to service_role;

create policy feeds_member_snapshots_owner_select
  on public.feeds_member_snapshots for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy feeds_member_snapshots_permanent_select
  on public.feeds_member_snapshots as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

alter table public.feeds_members enable row level security;
revoke all on public.feeds_members from public, anon, authenticated;
grant select on public.feeds_members to anon, authenticated;
grant all on public.feeds_members to service_role;

create policy feeds_members_owner_select
  on public.feeds_members for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy feeds_members_permanent_select
  on public.feeds_members as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create function public.feeds_lock_member_source(
  p_workspace_id uuid,
  p_user_id uuid,
  p_x_account_id text,
  p_source_key text
) returns void
language sql
security invoker
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended(
    'feeds_members:' || p_workspace_id || ':' || p_user_id || ':' || p_x_account_id || ':' || p_source_key, 0));
$$;

create function public.feeds_read_members(
  p_workspace_id uuid,
  p_user_id uuid,
  p_x_account_id text,
  p_source_key text
) returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'generation', s.generation,
    'refreshed_at', s.refreshed_at,
    'truncated', s.truncated,
    'members', coalesce((
      select jsonb_agg(jsonb_build_object('x_user_id', m.x_user_id, 'handle', m.handle, 'rank', m.rank) order by m.rank)
        from public.feeds_members m
        where m.workspace_id = s.workspace_id and m.user_id = s.user_id
          and m.x_account_id = s.x_account_id and m.source_key = s.source_key
          and m.generation = s.generation
    ), '[]'::jsonb)
  )
    from public.feeds_member_snapshots s
    where s.workspace_id = p_workspace_id and s.user_id = p_user_id
      and s.x_account_id = p_x_account_id and s.source_key = p_source_key;
$$;

create function public.feeds_claim_member_refresh(
  p_workspace_id uuid,
  p_user_id uuid,
  p_x_account_id text,
  p_source_key text,
  p_now timestamptz,
  p_max_age_seconds int,
  p_lease_seconds int
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.feeds_member_snapshots%rowtype;
begin
  perform public.feeds_lock_member_source(p_workspace_id, p_user_id, p_x_account_id, p_source_key);
  select * into v_row from public.feeds_member_snapshots
    where workspace_id = p_workspace_id and user_id = p_user_id
      and x_account_id = p_x_account_id and source_key = p_source_key;
  if found and v_row.refreshed_at is not null
     and v_row.refreshed_at >= p_now - make_interval(secs => p_max_age_seconds) then
    return false;
  end if;
  if found and v_row.refresh_lease_until is not null and v_row.refresh_lease_until > p_now then
    return false;
  end if;
  insert into public.feeds_member_snapshots (workspace_id, user_id, x_account_id, source_key, refresh_lease_until)
    values (p_workspace_id, p_user_id, p_x_account_id, p_source_key, p_now + make_interval(secs => p_lease_seconds))
    on conflict (workspace_id, user_id, x_account_id, source_key)
    do update set refresh_lease_until = excluded.refresh_lease_until;
  return true;
end;
$$;

create function public.feeds_release_member_refresh(
  p_workspace_id uuid,
  p_user_id uuid,
  p_x_account_id text,
  p_source_key text
) returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform public.feeds_lock_member_source(p_workspace_id, p_user_id, p_x_account_id, p_source_key);
  update public.feeds_member_snapshots set refresh_lease_until = null
    where workspace_id = p_workspace_id and user_id = p_user_id
      and x_account_id = p_x_account_id and source_key = p_source_key;
end;
$$;

create function public.feeds_replace_members(
  p_workspace_id uuid,
  p_user_id uuid,
  p_x_account_id text,
  p_source_key text,
  p_members jsonb,
  p_truncated boolean,
  p_now timestamptz
) returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_generation uuid := gen_random_uuid();
  v_count int;
begin
  perform public.feeds_lock_member_source(p_workspace_id, p_user_id, p_x_account_id, p_source_key);
  delete from public.feeds_members
    where workspace_id = p_workspace_id and user_id = p_user_id
      and x_account_id = p_x_account_id and source_key = p_source_key;
  insert into public.feeds_members (
    workspace_id, user_id, x_account_id, source_key, generation, x_user_id, handle, rank, refreshed_at
  )
    select p_workspace_id, p_user_id, p_x_account_id, p_source_key, v_generation, m.x_user_id, m.handle, m.rank, p_now
      from jsonb_to_recordset(p_members) as m(x_user_id text, handle text, rank int);
  get diagnostics v_count = row_count;
  insert into public.feeds_member_snapshots (
    workspace_id, user_id, x_account_id, source_key, generation, refreshed_at, truncated, member_count, refresh_lease_until
  ) values (p_workspace_id, p_user_id, p_x_account_id, p_source_key, v_generation, p_now, p_truncated, v_count, null)
    on conflict (workspace_id, user_id, x_account_id, source_key) do update set
      generation = excluded.generation, refreshed_at = excluded.refreshed_at, truncated = excluded.truncated,
      member_count = excluded.member_count, refresh_lease_until = null;
  return v_generation;
end;
$$;

create function public.feeds_engaged_candidates(
  p_workspace_id uuid,
  p_user_id uuid,
  p_x_account_id text
) returns table (author_id text, username text, last_at timestamptz, rank int)
language sql
stable
security invoker
set search_path = ''
as $$
  select e.author_id, a.username, e.last_at,
         (row_number() over (order by e.last_at desc nulls last, e.author_id))::int
    from (
      select p.author_id, max(p.created_at_x) as last_at
        from public.replies_posts p
        where p.workspace_id = p_workspace_id and p.user_id = p_user_id
          and p.x_account_id = p_x_account_id
          and p.author_id is not null and p.author_id <> p_x_account_id
          and p.author_id ~ '^[0-9]{1,20}$'
        group by p.author_id
    ) e
    join public.replies_authors a
      on a.workspace_id = p_workspace_id and a.user_id = p_user_id
     and a.x_account_id = p_x_account_id and a.author_id = e.author_id
    where a.username ~ '^[A-Za-z0-9_]{1,15}$';
$$;

create function public.feeds_refresh_engaged_members(
  p_workspace_id uuid,
  p_user_id uuid,
  p_x_account_id text,
  p_now timestamptz
) returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_generation uuid;
  v_total int;
  v_count int;
  v_ids text;
begin
  perform public.feeds_lock_member_source(p_workspace_id, p_user_id, p_x_account_id, 'engaged');
  select count(*),
         coalesce(string_agg(c.author_id, ',' order by c.rank) filter (where c.rank <= 400), '')
    into v_total, v_ids
    from public.feeds_engaged_candidates(p_workspace_id, p_user_id, p_x_account_id) c;
  v_generation := md5(v_ids)::uuid;
  delete from public.feeds_members
    where workspace_id = p_workspace_id and user_id = p_user_id
      and x_account_id = p_x_account_id and source_key = 'engaged';
  insert into public.feeds_members (
    workspace_id, user_id, x_account_id, source_key, generation, x_user_id, handle, rank, last_interaction_at, refreshed_at
  )
    select p_workspace_id, p_user_id, p_x_account_id, 'engaged', v_generation, c.author_id, c.username, c.rank, c.last_at, p_now
      from public.feeds_engaged_candidates(p_workspace_id, p_user_id, p_x_account_id) c
      where c.rank <= 400;
  get diagnostics v_count = row_count;
  insert into public.feeds_member_snapshots (
    workspace_id, user_id, x_account_id, source_key, generation, refreshed_at, truncated, member_count
  ) values (p_workspace_id, p_user_id, p_x_account_id, 'engaged', v_generation, p_now, v_total > 400, v_count)
    on conflict (workspace_id, user_id, x_account_id, source_key) do update set
      generation = excluded.generation, refreshed_at = excluded.refreshed_at, truncated = excluded.truncated,
      member_count = excluded.member_count;
end;
$$;

revoke all on function public.feeds_lock_member_source(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.feeds_read_members(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.feeds_claim_member_refresh(uuid, uuid, text, text, timestamptz, int, int) from public, anon, authenticated;
revoke all on function public.feeds_release_member_refresh(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.feeds_replace_members(uuid, uuid, text, text, jsonb, boolean, timestamptz) from public, anon, authenticated;
revoke all on function public.feeds_engaged_candidates(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.feeds_refresh_engaged_members(uuid, uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function public.feeds_lock_member_source(uuid, uuid, text, text) to service_role;
grant execute on function public.feeds_read_members(uuid, uuid, text, text) to service_role;
grant execute on function public.feeds_claim_member_refresh(uuid, uuid, text, text, timestamptz, int, int) to service_role;
grant execute on function public.feeds_release_member_refresh(uuid, uuid, text, text) to service_role;
grant execute on function public.feeds_replace_members(uuid, uuid, text, text, jsonb, boolean, timestamptz) to service_role;
grant execute on function public.feeds_engaged_candidates(uuid, uuid, text) to service_role;
grant execute on function public.feeds_refresh_engaged_members(uuid, uuid, text, timestamptz) to service_role;

alter table public.feeds_provider_usage drop constraint feeds_provider_usage_op_check;
alter table public.feeds_provider_usage add constraint feeds_provider_usage_op_check
  check (op in ('advanced_search', 'user_followers', 'user_followings', 'list_members'));

drop function public.feeds_reserve_provider_usage(uuid, uuid, text, text, text, int, text, numeric);

create function public.feeds_reserve_provider_usage(
  p_workspace_id uuid,
  p_user_id uuid,
  p_x_account_id text,
  p_request_id text,
  p_op text,
  p_day text,
  p_estimated_credits int,
  p_estimate_basis text,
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
    p_workspace_id, p_user_id, p_x_account_id, p_request_id, p_op, 'reserved', null, 0,
    p_estimated_credits, p_estimate_basis, p_basis_ref, p_day
  ) returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.feeds_reserve_provider_usage(uuid, uuid, text, text, text, text, int, text, text, numeric)
  from public, anon, authenticated;
grant execute on function public.feeds_reserve_provider_usage(uuid, uuid, text, text, text, text, int, text, text, numeric)
  to service_role;
