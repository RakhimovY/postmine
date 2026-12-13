
create table public.opportunity_find_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid not null,
  kind text not null check (kind in ('initial', 'manual')),
  idempotency_key text not null,
  operation_id uuid,
  attempt integer not null default 1 check (attempt > 0),
  status text not null default 'active'
    check (status in ('active', 'success', 'partial_success', 'full_failure')),
  source_outcomes jsonb,
  active_batch jsonb,
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint opportunity_find_runs_project_fk
    foreign key (project_id, workspace_id)
    references public.projects(id, workspace_id)
    on delete cascade,
  constraint opportunity_find_runs_key_check check (
    idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$'
  ),
  constraint opportunity_find_runs_terminal_check check (
    (status = 'active' and source_outcomes is null and active_batch is null and completed_at is null)
    or
    (status <> 'active' and source_outcomes is not null and active_batch is not null and completed_at is not null)
  ),
  constraint opportunity_find_runs_manual_operation_check check (
    (kind = 'initial' and operation_id is null)
    or (kind = 'manual' and operation_id is not null)
  ),
  unique (user_id, project_id, idempotency_key)
);

create unique index opportunity_find_runs_one_active_project
  on public.opportunity_find_runs(user_id, project_id)
  where status = 'active';
create index opportunity_find_runs_project_created
  on public.opportunity_find_runs(project_id, created_at desc);

create table public.opportunity_find_state (
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid primary key,
  initial_run_id uuid unique references public.opportunity_find_runs(id) on delete restrict,
  current_run_id uuid references public.opportunity_find_runs(id) on delete restrict,
  batch_version bigint not null default 0 check (batch_version >= 0),
  updated_at timestamptz not null default now(),
  constraint opportunity_find_state_project_fk
    foreign key (project_id, workspace_id)
    references public.projects(id, workspace_id)
    on delete cascade
);

create table public.opportunity_active_items (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid not null,
  source text not null check (source in ('x', 'reddit', 'hn', 'threads')),
  item_id uuid not null references public.agents_feed(id) on delete restrict,
  position integer not null check (position >= 0),
  installed_run_id uuid references public.opportunity_find_runs(id) on delete restrict,
  installed_at timestamptz not null default now(),
  primary key (project_id, source, item_id),
  unique (project_id, source, position),
  constraint opportunity_active_items_project_fk
    foreign key (project_id, workspace_id)
    references public.projects(id, workspace_id)
    on delete cascade
);

create index opportunity_active_items_projection
  on public.opportunity_active_items(project_id, source, position);

alter table public.opportunity_find_runs enable row level security;
alter table public.opportunity_find_state enable row level security;
alter table public.opportunity_active_items enable row level security;

revoke all on table public.opportunity_find_runs from public, anon, authenticated;
revoke all on table public.opportunity_find_state from public, anon, authenticated;
revoke all on table public.opportunity_active_items from public, anon, authenticated;
grant select, insert, update on table public.opportunity_find_runs to service_role;
grant select, insert, update on table public.opportunity_find_state to service_role;
grant select, insert, update, delete on table public.opportunity_active_items to service_role;

insert into public.opportunity_active_items (
  workspace_id,
  project_id,
  source,
  item_id,
  position
)
select ranked.workspace_id,
       ranked.project_id,
       ranked.source,
       ranked.id,
       ranked.position
  from (
    select f.workspace_id,
           f.project_id,
           f.platform as source,
           f.id,
           row_number() over (
             partition by f.project_id, f.platform
             order by f.score desc nulls last, f.created_at desc, f.id
           ) - 1 as position
      from public.agents_feed f
     where f.type = 'opportunity'
       and f.status = 'current'
       and f.platform in ('x', 'reddit', 'hn', 'threads')
  ) ranked;

create or replace function private.assert_opportunity_find_scope(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid
) returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_user_id is null or p_workspace_id is null or p_project_id is null then
    raise exception 'opportunity_find_scope_required';
  end if;
  if not exists (
    select 1
      from public.workspaces w
      join public.projects p
        on p.workspace_id = w.id
     where w.id = p_workspace_id
       and w.owner_id = p_user_id
       and p.id = p_project_id
  ) then
    raise exception 'opportunity_find_scope_invalid';
  end if;
end;
$$;

create or replace function private.valid_opportunity_find_outcomes(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    jsonb_typeof(p_value) = 'object'
    and (
      select array_agg(key order by key)
        from jsonb_object_keys(p_value) keys(key)
    ) = array['hn', 'reddit', 'threads', 'x']
    and not exists (
      select 1
        from jsonb_each(p_value) entry
       where jsonb_typeof(entry.value) is distinct from 'object'
          or coalesce(entry.value ->> 'status', '') not in ('success', 'failed', 'skipped')
          or jsonb_typeof(entry.value -> 'itemIds') is distinct from 'array'
          or jsonb_typeof(entry.value -> 'presentation') is distinct from 'object'
          or entry.value -> 'presentation' ->> 'source' is distinct from entry.key
          or coalesce(entry.value -> 'presentation' ->> 'status', '')
            not in ('pending', 'completed', 'skipped', 'degraded')
          or exists (
            select 1
              from jsonb_array_elements(entry.value -> 'itemIds') item(value)
             where jsonb_typeof(item.value) <> 'string'
                or item.value #>> '{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          )
          or (
            select count(*)
              from jsonb_array_elements_text(entry.value -> 'itemIds') item(value)
          ) <> (
            select count(distinct value)
              from jsonb_array_elements_text(entry.value -> 'itemIds') item(value)
          )
          or (
            entry.value ->> 'status' <> 'success'
            and jsonb_array_length(entry.value -> 'itemIds') <> 0
          )
    ),
    false
  );
$$;

create or replace function private.opportunity_active_batch(p_project_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'itemIds', coalesce((
      select jsonb_agg(a.item_id order by a.source, a.position)
        from public.opportunity_active_items a
       where a.project_id = p_project_id
    ), '[]'::jsonb),
    'sourceCounts', jsonb_build_object(
      'x', (select count(*) from public.opportunity_active_items a where a.project_id = p_project_id and a.source = 'x'),
      'reddit', (select count(*) from public.opportunity_active_items a where a.project_id = p_project_id and a.source = 'reddit'),
      'hn', (select count(*) from public.opportunity_active_items a where a.project_id = p_project_id and a.source = 'hn'),
      'threads', (select count(*) from public.opportunity_active_items a where a.project_id = p_project_id and a.source = 'threads')
    ),
    'total', (select count(*) from public.opportunity_active_items a where a.project_id = p_project_id)
  );
$$;

create or replace function public.claim_initial_opportunity_find_run(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.opportunity_find_state%rowtype;
  v_run public.opportunity_find_runs%rowtype;
  v_key text := 'initial:' || p_project_id::text;
begin
  perform private.assert_opportunity_find_scope(p_user_id, p_workspace_id, p_project_id);
  if p_now is null then raise exception 'opportunity_find_now_required'; end if;

  insert into public.opportunity_find_state (user_id, workspace_id, project_id)
  values (p_user_id, p_workspace_id, p_project_id)
  on conflict (project_id) do nothing;

  select * into v_state
    from public.opportunity_find_state s
   where s.project_id = p_project_id
     and s.user_id = p_user_id
     and s.workspace_id = p_workspace_id
   for update;
  if not found then raise exception 'opportunity_find_state_scope_invalid'; end if;

  if v_state.initial_run_id is not null then
    select * into strict v_run from public.opportunity_find_runs r where r.id = v_state.initial_run_id;
    if v_run.status = 'active'
      and v_run.claimed_at <= p_now - private.refresh_claim_lease()
    then
      update public.opportunity_find_runs r
         set attempt = r.attempt + 1,
             claimed_at = p_now
       where r.id = v_run.id
       returning * into v_run;
      return jsonb_build_object('outcome', 'claimed', 'runId', v_run.id, 'attempt', v_run.attempt);
    end if;
    return jsonb_build_object(
      'outcome', case when v_run.status = 'active' then 'in_progress' else 'replay' end,
      'runId', v_run.id,
      'attempt', v_run.attempt
    );
  end if;

  insert into public.opportunity_find_runs (
    user_id, workspace_id, project_id, kind, idempotency_key, claimed_at
  ) values (
    p_user_id, p_workspace_id, p_project_id, 'initial', v_key, p_now
  ) returning * into v_run;

  update public.opportunity_find_state s
     set initial_run_id = v_run.id,
         updated_at = p_now
   where s.project_id = p_project_id;

  return jsonb_build_object('outcome', 'claimed', 'runId', v_run.id, 'attempt', v_run.attempt);
end;
$$;

create or replace function public.claim_manual_opportunity_find_run(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_idempotency_key text,
  p_operation_id uuid,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.opportunity_find_state%rowtype;
  v_run public.opportunity_find_runs%rowtype;
  v_other public.opportunity_find_runs%rowtype;
begin
  perform private.assert_opportunity_find_scope(p_user_id, p_workspace_id, p_project_id);
  perform private.validate_refresh_request('find', p_idempotency_key);
  if p_operation_id is null then raise exception 'refresh_operation_id_required'; end if;
  if p_now is null then raise exception 'opportunity_find_now_required'; end if;

  if not exists (
    select 1 from public.refresh_operations o
     where o.id = p_operation_id
       and o.user_id = p_user_id
       and o.surface = 'find'
       and o.idempotency_key = p_idempotency_key
       and o.status = 'active'
  ) then
    raise exception 'refresh_operation_not_claimed';
  end if;

  select * into v_state
    from public.opportunity_find_state s
   where s.project_id = p_project_id
     and s.user_id = p_user_id
     and s.workspace_id = p_workspace_id
   for update;
  if not found or v_state.initial_run_id is null then
    raise exception 'opportunity_find_initial_required';
  end if;

  select * into v_run
    from public.opportunity_find_runs r
   where r.user_id = p_user_id
     and r.project_id = p_project_id
     and r.idempotency_key = p_idempotency_key
   for update;
  if found then
    if v_run.status <> 'active' then
      delete from public.refresh_operations o where o.id = p_operation_id and o.status = 'active';
      return jsonb_build_object('outcome', 'replay', 'runId', v_run.id, 'attempt', v_run.attempt);
    end if;
    if v_run.operation_id = p_operation_id then
      return jsonb_build_object('outcome', 'in_progress', 'runId', v_run.id, 'attempt', v_run.attempt);
    end if;
    update public.opportunity_find_runs r
       set operation_id = p_operation_id,
           attempt = r.attempt + 1,
           claimed_at = p_now
     where r.id = v_run.id
     returning * into v_run;
    return jsonb_build_object('outcome', 'claimed', 'runId', v_run.id, 'attempt', v_run.attempt);
  end if;

  select * into v_other
    from public.opportunity_find_runs r
   where r.user_id = p_user_id
     and r.project_id = p_project_id
     and r.status = 'active'
   for update;
  if found then
    if v_other.claimed_at <= p_now - private.refresh_claim_lease() then
      update public.opportunity_find_runs r
         set status = 'full_failure',
             source_outcomes = jsonb_build_object(
               'x', jsonb_build_object('status', 'failed', 'itemIds', '[]'::jsonb, 'presentation', jsonb_build_object('source', 'x', 'status', 'degraded', 'zeroReason', 'provider_error')),
               'reddit', jsonb_build_object('status', 'failed', 'itemIds', '[]'::jsonb, 'presentation', jsonb_build_object('source', 'reddit', 'status', 'degraded', 'zeroReason', 'provider_error')),
               'hn', jsonb_build_object('status', 'failed', 'itemIds', '[]'::jsonb, 'presentation', jsonb_build_object('source', 'hn', 'status', 'degraded', 'zeroReason', 'provider_error')),
               'threads', jsonb_build_object('status', 'failed', 'itemIds', '[]'::jsonb, 'presentation', jsonb_build_object('source', 'threads', 'status', 'degraded', 'zeroReason', 'provider_error'))
             ),
             active_batch = private.opportunity_active_batch(p_project_id),
             completed_at = p_now
       where r.id = v_other.id;
    else
      delete from public.refresh_operations o where o.id = p_operation_id and o.status = 'active';
      return jsonb_build_object('outcome', 'in_progress', 'runId', v_other.id, 'attempt', v_other.attempt);
    end if;
  end if;

  insert into public.opportunity_find_runs (
    user_id, workspace_id, project_id, kind, idempotency_key, operation_id, claimed_at
  ) values (
    p_user_id, p_workspace_id, p_project_id, 'manual', p_idempotency_key, p_operation_id, p_now
  ) returning * into v_run;
  return jsonb_build_object('outcome', 'claimed', 'runId', v_run.id, 'attempt', v_run.attempt);
end;
$$;

create or replace function public.complete_opportunity_find_run(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_run_id uuid,
  p_attempt integer,
  p_operation_id uuid,
  p_source_outcomes jsonb,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.opportunity_find_runs%rowtype;
  v_state public.opportunity_find_state%rowtype;
  v_source text;
  v_status text;
  v_item_ids jsonb;
  v_successes integer := 0;
  v_failures integer := 0;
  v_expected integer;
  v_valid integer;
  v_outcome text;
  v_batch jsonb;
  v_refresh jsonb;
begin
  perform private.assert_opportunity_find_scope(p_user_id, p_workspace_id, p_project_id);
  if not private.valid_opportunity_find_outcomes(p_source_outcomes) then
    raise exception 'opportunity_find_invalid_source_outcomes';
  end if;
  if p_attempt is null or p_attempt <= 0 or p_now is null then
    raise exception 'opportunity_find_attempt_required';
  end if;

  select * into v_run
    from public.opportunity_find_runs r
   where r.id = p_run_id
     and r.user_id = p_user_id
     and r.workspace_id = p_workspace_id
     and r.project_id = p_project_id
   for update;
  if not found then raise exception 'opportunity_find_run_not_found'; end if;
  if v_run.status <> 'active' then
    return jsonb_build_object('outcome', 'replay', 'runId', v_run.id, 'result', jsonb_build_object(
      'outcome', v_run.status,
      'sourceOutcomes', v_run.source_outcomes,
      'activeBatch', v_run.active_batch
    ));
  end if;
  if v_run.attempt <> p_attempt or v_run.operation_id is distinct from p_operation_id then
    return jsonb_build_object('outcome', 'stale', 'runId', v_run.id, 'attempt', v_run.attempt);
  end if;

  if v_run.kind = 'manual' then
    perform 1
      from public.refresh_operations o
     where o.id = v_run.operation_id
       and o.user_id = p_user_id
       and o.surface = 'find'
       and o.idempotency_key = v_run.idempotency_key
       and o.status = 'active'
     for update;
    if not found then
      return jsonb_build_object('outcome', 'stale', 'runId', v_run.id, 'attempt', v_run.attempt);
    end if;
  end if;

  foreach v_source in array array['x', 'reddit', 'hn', 'threads'] loop
    v_status := p_source_outcomes -> v_source ->> 'status';
    if v_status = 'success' then v_successes := v_successes + 1; end if;
    if v_status = 'failed' then v_failures := v_failures + 1; end if;
  end loop;

  if v_successes = 0 and v_failures > 0 then
    v_outcome := 'full_failure';
  elsif v_failures > 0 then
    v_outcome := 'partial_success';
  else
    v_outcome := 'success';
  end if;

  select * into strict v_state
    from public.opportunity_find_state s
   where s.project_id = p_project_id
   for update;

  if v_outcome <> 'full_failure' then
    foreach v_source in array array['x', 'reddit', 'hn', 'threads'] loop
      if p_source_outcomes -> v_source ->> 'status' <> 'success' then continue; end if;
      v_item_ids := p_source_outcomes -> v_source -> 'itemIds';
      v_expected := jsonb_array_length(v_item_ids);
      select count(*) into v_valid
        from public.agents_feed f
       where f.workspace_id = p_workspace_id
         and f.project_id = p_project_id
         and f.type = 'opportunity'
         and f.platform = v_source
         and f.id in (select value::uuid from jsonb_array_elements_text(v_item_ids) item(value));
      if v_valid <> v_expected then raise exception 'opportunity_find_item_scope_invalid'; end if;

      update public.agents_feed f
         set status = 'dismissed'
       where f.workspace_id = p_workspace_id
         and f.project_id = p_project_id
         and f.type = 'opportunity'
         and f.platform = v_source
         and f.id in (
           select a.item_id from public.opportunity_active_items a
            where a.project_id = p_project_id and a.source = v_source
         )
         and not (f.id = any(array(select value::uuid from jsonb_array_elements_text(v_item_ids) item(value))));

      delete from public.opportunity_active_items a
       where a.project_id = p_project_id and a.source = v_source;

      insert into public.opportunity_active_items (
        workspace_id, project_id, source, item_id, position, installed_run_id, installed_at
      )
      select p_workspace_id,
             p_project_id,
             v_source,
             item.value::uuid,
             item.ordinality - 1,
             p_run_id,
             p_now
        from jsonb_array_elements_text(v_item_ids) with ordinality item(value, ordinality);

      update public.agents_feed f
         set status = 'current'
       where f.id in (select value::uuid from jsonb_array_elements_text(v_item_ids) item(value));
    end loop;

    update public.opportunity_find_state s
       set current_run_id = p_run_id,
           batch_version = s.batch_version + 1,
           updated_at = p_now
     where s.project_id = p_project_id;
  end if;

  v_batch := private.opportunity_active_batch(p_project_id);
  update public.opportunity_find_runs r
     set status = v_outcome,
         source_outcomes = p_source_outcomes,
         active_batch = v_batch,
         completed_at = p_now
   where r.id = p_run_id;

  if v_run.kind = 'manual' then
    if v_outcome = 'full_failure' then
      delete from public.refresh_operations o
       where o.id = v_run.operation_id
         and o.user_id = p_user_id
         and o.surface = 'find'
         and o.idempotency_key = v_run.idempotency_key
         and o.status = 'active';
    else
      select to_jsonb(completed) into v_refresh
        from private.complete_refresh_operation(
          p_user_id,
          'find',
          v_run.idempotency_key,
          jsonb_build_object(
            'outcome', v_outcome,
            'runId', p_run_id,
            'sourceOutcomes', p_source_outcomes,
            'activeBatch', v_batch
          ),
          p_now
        ) completed;
    end if;
  end if;

  return jsonb_build_object(
    'outcome', 'committed',
    'runId', p_run_id,
    'result', jsonb_build_object(
      'outcome', v_outcome,
      'sourceOutcomes', p_source_outcomes,
      'activeBatch', v_batch
    ),
    'refresh', v_refresh
  );
end;
$$;

revoke all on function private.assert_opportunity_find_scope(uuid, uuid, uuid)
  from public, anon, authenticated;
revoke all on function private.valid_opportunity_find_outcomes(jsonb)
  from public, anon, authenticated;
revoke all on function private.opportunity_active_batch(uuid)
  from public, anon, authenticated;

revoke all on function public.claim_initial_opportunity_find_run(uuid, uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_initial_opportunity_find_run(uuid, uuid, uuid, timestamptz)
  to service_role;
revoke all on function public.claim_manual_opportunity_find_run(uuid, uuid, uuid, text, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_manual_opportunity_find_run(uuid, uuid, uuid, text, uuid, timestamptz)
  to service_role;
revoke all on function public.complete_opportunity_find_run(uuid, uuid, uuid, uuid, integer, uuid, jsonb, timestamptz)
  from public, anon, authenticated;
grant execute on function public.complete_opportunity_find_run(uuid, uuid, uuid, uuid, integer, uuid, jsonb, timestamptz)
  to service_role;
