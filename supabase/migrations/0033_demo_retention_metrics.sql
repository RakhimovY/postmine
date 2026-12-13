
alter table public.workspaces
  add column demo_started_at timestamptz;

create index workspaces_demo_started_at_idx
  on public.workspaces (demo_started_at)
  where demo_started_at is not null;

create or replace function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  ws_id uuid;
begin
  insert into workspaces (owner_id, name, slug, demo_started_at)
    values (
      new.id,
      'My workspace',
      'ws-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10),
      case when new.is_anonymous then now() end
    )
    returning id into ws_id;
  insert into workspace_members (workspace_id, user_id, role)
    values (ws_id, new.id, 'owner')
    on conflict (workspace_id, user_id) do nothing;
  insert into billing_account (owner_id)
    values (new.id)
    on conflict (owner_id) do nothing;
  perform private.ensure_default_project(ws_id);
  return new;
exception when others then
  raise warning 'handle_new_user failed for user %: %', new.id, sqlerrm;
  return new;
end;
$$;

create or replace function public.cleanup_anonymous_demo_users(
  p_before timestamptz,
  p_limit integer,
  p_dry_run boolean default false
) returns table (
  user_id uuid,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_before is null then
    raise exception 'p_before is required';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'p_limit must be between 1 and 100';
  end if;

  if p_dry_run then
    return query
      select u.id, u.created_at
        from auth.users u
       where u.is_anonymous is true
         and u.created_at < p_before
       order by u.created_at, u.id
       limit p_limit;
    return;
  end if;

  return query
    with candidates as materialized (
      select u.id
        from auth.users u
       where u.is_anonymous is true
         and u.created_at < p_before
       order by u.created_at, u.id
       limit p_limit
       for update skip locked
    )
    delete from auth.users u
      using candidates c
     where u.id = c.id
       and u.is_anonymous is true
       and u.created_at < p_before
    returning u.id, u.created_at;
end;
$$;

revoke execute on function public.cleanup_anonymous_demo_users(
  timestamptz,
  integer,
  boolean
) from public, anon, authenticated;
grant execute on function public.cleanup_anonymous_demo_users(
  timestamptz,
  integer,
  boolean
) to service_role;

create or replace function public.list_engaged_registered_workspaces()
returns table (
  workspace_id uuid,
  owner_id uuid,
  project_name text,
  timezone text,
  last_visit_at timestamptz,
  last_nudge_at timestamptz,
  nudge_streak integer,
  email_opt_out boolean,
  default_project_id uuid,
  last_opportunity_find_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select w.id,
         w.owner_id,
         w.name,
         w.timezone,
         w.last_visit_at,
         w.last_nudge_at,
         w.nudge_streak,
         w.email_opt_out,
         p.id,
         p.last_opportunity_find_at
    from public.workspaces w
    join auth.users u on u.id = w.owner_id
    left join lateral (
      select project.id, project.last_opportunity_find_at
        from public.projects project
       where project.workspace_id = w.id
         and project.is_default is true
       limit 1
    ) p on true
   where w.last_visit_at is not null
     and u.is_anonymous is false;
$$;

revoke execute on function public.list_engaged_registered_workspaces()
  from public, anon, authenticated;
grant execute on function public.list_engaged_registered_workspaces()
  to service_role;

create or replace function private.analytics_normalized_domain(p_url text)
returns text
language sql
immutable
strict
set search_path = ''
as $$
  select nullif(
    regexp_replace(
      split_part(
        regexp_replace(
          regexp_replace(
            regexp_replace(lower(btrim(p_url)), '^[a-z][a-z0-9+.-]*://', ''),
            '[/?#].*$',
            ''
          ),
          '^.*@',
          ''
        ),
        ':',
        1
      ),
      '^(www\.)|(\.$)',
      '',
      'g'
    ),
    ''
  );
$$;

create or replace function public.analytics_funnel_snapshot(
  p_from timestamptz,
  p_to timestamptz
) returns table (
  registered_workspaces bigint,
  registered_scan_workspaces bigint,
  registered_result_workspaces bigint,
  registered_paid_workspaces bigint,
  demo_scan_domains bigint,
  demo_result_domains bigint,
  demo_registered_domains bigint,
  demo_registered_accounts bigint,
  demo_d1_return_domains bigint,
  demo_d7_return_domains bigint,
  demo_paid_domains bigint,
  avg_demo_registration_latency_seconds numeric
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_from is null or p_to is null or p_from >= p_to then
    raise exception 'p_from must be earlier than p_to';
  end if;

  return query
    with registered as (
      select w.id, w.owner_id
        from public.workspaces w
        join auth.users u on u.id = w.owner_id
       where w.created_at >= p_from
         and w.created_at < p_to
         and u.is_anonymous is false
    ),
    registered_scans as (
      select distinct r.id
        from registered r
        join public.parse_jobs pj on pj.workspace_id = r.id
    ),
    registered_results as (
      select distinct r.id
        from registered r
        join public.parse_jobs pj on pj.workspace_id = r.id
       where pj.status = 'done'
    ),
    registered_paid as (
      select distinct r.id
        from registered r
        join public.billing_account ba on ba.owner_id = r.owner_id
       where ba.status in ('trialing', 'active')
    ),
    demo_workspaces as (
      select w.id,
             w.owner_id,
             w.demo_started_at,
             w.last_visit_at,
             u.is_anonymous,
             registration.registered_at
        from public.workspaces w
        join auth.users u on u.id = w.owner_id
        left join lateral (
          select min(identity.created_at) as registered_at
            from auth.identities identity
           where identity.user_id = u.id
        ) registration on true
       where w.demo_started_at >= p_from
         and w.demo_started_at < p_to
    ),
    demo_scan_rows as (
      select dw.id as workspace_id,
             dw.owner_id,
             dw.demo_started_at,
             dw.last_visit_at,
             dw.is_anonymous,
             dw.registered_at,
             pj.status,
             private.analytics_normalized_domain(pj.url) as domain
        from demo_workspaces dw
        join public.parse_jobs pj on pj.workspace_id = dw.id
    ),
    demo_scans as (
      select distinct dsr.domain
        from demo_scan_rows dsr
       where dsr.domain is not null
    ),
    demo_results as (
      select distinct dsr.domain
        from demo_scan_rows dsr
       where dsr.domain is not null
         and dsr.status = 'done'
    ),
    demo_registered as (
      select distinct dsr.domain
        from demo_scan_rows dsr
       where dsr.domain is not null
         and dsr.is_anonymous is false
    ),
    demo_d1 as (
      select distinct dsr.domain
        from demo_scan_rows dsr
       where dsr.domain is not null
         and dsr.is_anonymous is false
         and dsr.last_visit_at >= dsr.registered_at + interval '1 day'
    ),
    demo_d7 as (
      select distinct dsr.domain
        from demo_scan_rows dsr
       where dsr.domain is not null
         and dsr.is_anonymous is false
         and dsr.last_visit_at >= dsr.registered_at + interval '7 days'
    ),
    demo_paid as (
      select distinct dsr.domain
        from demo_scan_rows dsr
        join public.billing_account ba on ba.owner_id = dsr.owner_id
       where dsr.domain is not null
         and dsr.is_anonymous is false
         and ba.status in ('trialing', 'active')
    )
    select
      (select count(*) from registered),
      (select count(*) from registered_scans),
      (select count(*) from registered_results),
      (select count(*) from registered_paid),
      (select count(*) from demo_scans),
      (select count(*) from demo_results),
      (select count(*) from demo_registered),
      (
        select count(*)
          from demo_workspaces dw
         where dw.is_anonymous is false
      ),
      (select count(*) from demo_d1),
      (select count(*) from demo_d7),
      (select count(*) from demo_paid),
      (
        select avg(
          greatest(
            extract(epoch from (dw.registered_at - dw.demo_started_at)),
            0
          )
        )
          from demo_workspaces dw
         where dw.is_anonymous is false
           and dw.registered_at is not null
      );
end;
$$;

revoke execute on function public.analytics_funnel_snapshot(
  timestamptz,
  timestamptz
) from public, anon, authenticated;
grant execute on function public.analytics_funnel_snapshot(
  timestamptz,
  timestamptz
) to service_role;
