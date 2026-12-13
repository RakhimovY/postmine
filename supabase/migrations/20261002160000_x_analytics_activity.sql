
create table public.x_workspace_activity (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  last_active_at timestamptz not null,
  state text not null default 'active' check (state in ('active','paused','resuming')),
  pending_return_refresh boolean not null default false,
  return_requested_at timestamptz,
  updated_at timestamptz not null default clock_timestamp(),
  check (not pending_return_refresh or return_requested_at is not null)
);

alter table public.x_workspace_activity enable row level security;
revoke all on public.x_workspace_activity from public, anon, authenticated;
grant select on public.x_workspace_activity to authenticated;
create policy x_workspace_activity_owner_select on public.x_workspace_activity for select to authenticated
  using (exists (select 1 from public.workspaces w where w.id = workspace_id and w.owner_id = auth.uid()));
grant select, insert, update, delete on public.x_workspace_activity to service_role;

create function public.x_analytics_record_activity(p_workspace uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  r public.x_workspace_activity%rowtype;
begin
  insert into public.x_workspace_activity as a (workspace_id, last_active_at, state, pending_return_refresh, updated_at)
    values (p_workspace, v_now, 'active', false, v_now)
    on conflict (workspace_id) do update set
      state = case when a.state = 'paused' or a.last_active_at < v_now - interval '7 days'
        then 'resuming' else a.state end,
      pending_return_refresh = a.pending_return_refresh
        or a.state = 'paused' or a.last_active_at < v_now - interval '7 days',
      return_requested_at = case when a.state = 'paused' or a.last_active_at < v_now - interval '7 days'
        then v_now else a.return_requested_at end,
      last_active_at = v_now,
      updated_at = v_now
    where a.last_active_at <= v_now - interval '1 hour'
    returning * into r;
  if not found then
    return jsonb_build_object('recorded', false, 'resumed', false);
  end if;
  return jsonb_build_object('recorded', true, 'resumed', r.return_requested_at is not distinct from v_now,
    'state', r.state, 'pendingReturnRefresh', r.pending_return_refresh, 'returnRequestedAt', r.return_requested_at);
end $$;

create function public.x_analytics_pause_inactive()
returns integer language sql security definer set search_path = '' as $$
  with paused as (
    update public.x_workspace_activity set state = 'paused', pending_return_refresh = false, updated_at = clock_timestamp()
      where state <> 'paused' and last_active_at < clock_timestamp() - interval '7 days'
      returning 1)
  select count(*)::integer from paused;
$$;

create function public.x_analytics_scope_eligible(p_workspace uuid, p_x text, p_mode text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
      select 1 from public.social_accounts s
      where s.workspace_id = p_workspace and s.platform = 'x' and s.disconnected_at is null
        and s.meta->>'xUserId' = p_x)
    and (p_mode = 'period' or exists (
      select 1 from public.x_workspace_activity a
      where a.workspace_id = p_workspace and a.last_active_at >= clock_timestamp() - interval '7 days'
        and (p_mode = 'return' or not (a.state = 'resuming' and a.pending_return_refresh))))
    and p_mode in ('period', 'return', 'scheduled');
$$;

create function public.x_analytics_scheduler_candidates(p_limit integer)
returns table (
  workspace_id uuid, x_user_id text, timezone text, state text, pending_return_refresh boolean,
  return_requested_at timestamptz, last_active_at timestamptz, inactive boolean,
  last_success_at timestamptz, last_success_28_at timestamptz, db_now timestamptz
) language sql stable security definer set search_path = '' as $$
  select a.workspace_id, s.meta->>'xUserId', w.timezone, a.state, a.pending_return_refresh,
    a.return_requested_at, a.last_active_at, a.last_active_at < clock_timestamp() - interval '7 days',
    c.last_success_at, c.last_success_28_at, clock_timestamp()
  from public.x_workspace_activity a
  join public.workspaces w on w.id = a.workspace_id
  join public.social_accounts s on s.workspace_id = a.workspace_id and s.platform = 'x'
    and s.disconnected_at is null and s.meta->>'xUserId' ~ '^[0-9]+$'
  left join public.x_collection_coverage c on c.workspace_id = a.workspace_id
    and c.x_user_id = s.meta->>'xUserId' and c.job = 'window' and c.range_key = ''
  where (a.state = 'resuming' and a.pending_return_refresh)
     or a.last_active_at >= clock_timestamp() - interval '7 days'
  order by (a.state = 'resuming' and a.pending_return_refresh) desc, c.last_success_at asc nulls first
  limit greatest(1, least(coalesce(p_limit, 100), 1000));
$$;

create function public.x_analytics_complete_return(p_workspace uuid, p_x text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.x_workspace_activity a set state = 'active', pending_return_refresh = false, updated_at = clock_timestamp()
    from public.x_collection_coverage c
    where a.workspace_id = p_workspace and a.state = 'resuming' and a.pending_return_refresh
      and c.workspace_id = p_workspace and c.x_user_id = p_x and c.job = 'window' and c.range_key = ''
      and c.last_success_at >= a.return_requested_at
      and c.last_success_at is distinct from c.last_success_28_at;
  return found;
end $$;

create table public.x_account_connection_events (
  id bigserial primary key,
  workspace_id uuid references public.workspaces(id) on delete cascade,
  x_user_id text,
  social_account_id uuid,
  kind text not null check (kind in ('connect','retire')),
  at timestamptz not null
);
create index x_account_connection_events_scope on public.x_account_connection_events (workspace_id, x_user_id, kind, at desc);
create index x_account_connection_events_account on public.x_account_connection_events (social_account_id, kind);

alter table public.x_account_connection_events enable row level security;
revoke all on public.x_account_connection_events from public, anon, authenticated;
revoke all on sequence public.x_account_connection_events_id_seq from public, anon, authenticated;
grant select, insert, update, delete on public.x_account_connection_events to service_role;
grant usage on sequence public.x_account_connection_events_id_seq to service_role;

create function public.x_account_connection_event()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.x_account_connection_events (workspace_id, x_user_id, social_account_id, kind, at)
    values (new.workspace_id, new.meta->>'xUserId', new.id,
      case when tg_op = 'INSERT' then 'connect' else 'retire' end, clock_timestamp());
  return null;
end $$;
revoke all on function public.x_account_connection_event() from public, anon, authenticated;

create trigger x_account_connection_connect
  after insert on public.social_accounts
  for each row when (new.platform = 'x' and new.disconnected_at is null)
  execute function public.x_account_connection_event();
create trigger x_account_connection_retire
  after update of disconnected_at on public.social_accounts
  for each row when (new.platform = 'x' and old.disconnected_at is null and new.disconnected_at is not null)
  execute function public.x_account_connection_event();

create table public.x_analytics_disconnects (
  social_account_id uuid primary key,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null check (x_user_id ~ '^[0-9]+$'),
  recorded_at timestamptz not null default clock_timestamp()
);
create index x_analytics_disconnects_scope on public.x_analytics_disconnects (workspace_id, x_user_id);

alter table public.x_analytics_disconnects enable row level security;
revoke all on public.x_analytics_disconnects from public, anon, authenticated;
grant select, insert, update, delete on public.x_analytics_disconnects to service_role;

create function public.x_analytics_record_disconnect(p_workspace uuid, p_social_account uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_x text;
begin
  perform 1 from public.workspaces where id = p_workspace for update;
  if not found then return false; end if;
  select s.meta->>'xUserId' into v_x from public.social_accounts s
    where s.id = p_social_account and s.workspace_id = p_workspace and s.platform = 'x';
  if v_x is null or v_x !~ '^[0-9]+$' then return false; end if;
  if not exists (select 1 from public.x_account_connection_events e
      where e.social_account_id = p_social_account and e.kind = 'retire') then
    return false;
  end if;
  insert into public.x_analytics_disconnects (social_account_id, workspace_id, x_user_id)
    values (p_social_account, p_workspace, v_x)
    on conflict (social_account_id) do nothing;
  return found;
end $$;

create function public.x_analytics_purge_candidates(p_limit integer)
returns table (workspace_id uuid, x_user_id text)
language sql stable security definer set search_path = '' as $$
  with latest as (
    select d.workspace_id, d.x_user_id, max(e.at) as retire_at
    from public.x_analytics_disconnects d
    join public.x_account_connection_events e on e.social_account_id = d.social_account_id and e.kind = 'retire'
    group by d.workspace_id, d.x_user_id
  )
  select l.workspace_id, l.x_user_id
  from latest l
  where l.retire_at < clock_timestamp() - interval '90 days'
    and not exists (select 1 from public.x_account_connection_events c
      where c.workspace_id = l.workspace_id and c.x_user_id = l.x_user_id and c.kind = 'connect' and c.at > l.retire_at)
    and not exists (select 1 from public.social_accounts s
      where s.workspace_id = l.workspace_id and s.platform = 'x' and s.disconnected_at is null and s.meta->>'xUserId' = l.x_user_id)
  order by l.retire_at
  limit greatest(1, least(coalesce(p_limit, 50), 500));
$$;

create function public.x_analytics_purge_scope(p_workspace uuid, p_x text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_retire timestamptz;
  v_rows bigint := 0;
  v_n bigint;
begin
  perform 1 from public.workspaces where id = p_workspace for update;
  if not found then return jsonb_build_object('purged', false, 'reason', 'no_workspace'); end if;
  v_now := clock_timestamp();
  select max(e.at) into v_retire
    from public.x_analytics_disconnects d
    join public.x_account_connection_events e on e.social_account_id = d.social_account_id and e.kind = 'retire'
    where d.workspace_id = p_workspace and d.x_user_id = p_x;
  if v_retire is null then return jsonb_build_object('purged', false, 'reason', 'no_marker'); end if;
  if v_retire >= v_now - interval '90 days' then
    return jsonb_build_object('purged', false, 'reason', 'not_due');
  end if;
  if exists (select 1 from public.x_account_connection_events e
      where e.workspace_id = p_workspace and e.x_user_id = p_x and e.kind = 'connect' and e.at > v_retire) then
    return jsonb_build_object('purged', false, 'reason', 'reconnected');
  end if;
  if exists (select 1 from public.social_accounts s
      where s.workspace_id = p_workspace and s.platform = 'x' and s.disconnected_at is null and s.meta->>'xUserId' = p_x) then
    return jsonb_build_object('purged', false, 'reason', 'connected');
  end if;

  delete from public.x_post_metric_snapshots where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_own_posts where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_profile_snapshots where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_own_post_corpus where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_collection_coverage where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_analytics_usage where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_account_daily_csv_versions where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_account_daily_csv where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_csv_imports where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_analytics_disconnects where workspace_id = p_workspace and x_user_id = p_x;
  return jsonb_build_object('purged', true, 'rows', v_rows);
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.x_analytics_record_activity(uuid)',
    'public.x_analytics_pause_inactive()',
    'public.x_analytics_scope_eligible(uuid,text,text)',
    'public.x_analytics_scheduler_candidates(integer)',
    'public.x_analytics_complete_return(uuid,text)',
    'public.x_analytics_record_disconnect(uuid,uuid)',
    'public.x_analytics_purge_candidates(integer)',
    'public.x_analytics_purge_scope(uuid,text)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
