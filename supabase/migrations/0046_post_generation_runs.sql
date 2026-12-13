
create table public.project_generation_runs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  workspace_id uuid not null,
  direction text not null,
  kind text not null check (kind in ('manual', 'source_bonus')),
  source text check (source in ('x', 'github')),
  idempotency_key uuid not null,
  status text not null default 'active' check (status in ('active', 'completed', 'partial_failed')),
  requested_at timestamptz not null default now(), -- customer cooldown anchor; copied on stale adoption
  claimed_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint project_generation_runs_owner_fk foreign key (project_id, workspace_id)
    references public.projects(id, workspace_id) on delete cascade,
  constraint project_generation_runs_idempotency unique (project_id, idempotency_key)
);
create unique index project_generation_runs_one_active
  on public.project_generation_runs(project_id) where status = 'active';
create index project_generation_runs_cooldown
  on public.project_generation_runs(project_id, requested_at desc) where kind = 'manual';

create table public.project_generation_run_requests (
  project_id uuid not null,
  idempotency_key uuid not null,
  run_id uuid not null references public.project_generation_runs(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (project_id, idempotency_key)
);

create table public.project_generation_source_bonuses (
  project_id uuid not null,
  workspace_id uuid not null,
  source text not null check (source in ('x', 'github')),
  claimed_at timestamptz not null default now(),
  run_id uuid not null references public.project_generation_runs(id) on delete cascade,
  primary key (project_id, source),
  constraint project_generation_source_bonuses_owner_fk foreign key (project_id, workspace_id)
    references public.projects(id, workspace_id) on delete cascade
);

alter table public.project_generation_runs enable row level security;
alter table public.project_generation_source_bonuses enable row level security;
alter table public.project_generation_run_requests enable row level security;
create policy project_generation_runs_select on public.project_generation_runs for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy project_generation_source_bonuses_select on public.project_generation_source_bonuses for select
  using (workspace_id in (select private.user_workspace_ids()));
revoke all on public.project_generation_run_requests from anon, authenticated;
revoke insert, update, delete on public.project_generation_runs, public.project_generation_source_bonuses from anon, authenticated;

create or replace function public.claim_project_generation_run(
  p_workspace_id uuid,
  p_project_id uuid,
  p_direction text,
  p_kind text,
  p_source text,
  p_idempotency_key uuid,
  p_retry_run_id uuid,
  p_cooldown_seconds integer
) returns table(outcome text, run_id uuid, requested_at timestamptz, next_at timestamptz)
language plpgsql security definer set search_path = public as $$
declare
  v_run project_generation_runs%rowtype;
  v_last_requested timestamptz;
  v_adopted_requested timestamptz;
  v_connected boolean;
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  select r.* into v_run from project_generation_runs r
    join project_generation_run_requests q on q.run_id = r.id
    where q.project_id = p_project_id and q.idempotency_key = p_idempotency_key;
  if found then
    return query select 'already_claimed', v_run.id, v_run.requested_at, null::timestamptz;
    return;
  end if;

  select * into v_run from project_generation_runs
    where project_id = p_project_id and status = 'active' limit 1;
  if found then
    if v_run.claimed_at <= now() - interval '15 minutes' then
      update project_generation_runs set status = 'partial_failed', finished_at = now() where id = v_run.id;
      v_adopted_requested := v_run.requested_at;
    end if;
    if v_adopted_requested is null then
      return query select 'active', v_run.id, v_run.requested_at, null::timestamptz;
      return;
    end if;
  end if;

  if p_retry_run_id is not null and v_adopted_requested is null then
    select * into v_run from project_generation_runs
      where id = p_retry_run_id and project_id = p_project_id and workspace_id = p_workspace_id
        and status = 'partial_failed' for update;
    if not found then return query select 'retry_unavailable', null::uuid, null::timestamptz, null::timestamptz; return; end if;
    update project_generation_runs set status = 'active', finished_at = null, claimed_at = now()
      where id = v_run.id returning * into v_run;
    insert into project_generation_run_requests(project_id, idempotency_key, run_id)
      values (p_project_id, p_idempotency_key, v_run.id);
    return query select 'claimed', v_run.id, v_run.requested_at, null::timestamptz;
    return;
  end if;

  if p_kind = 'manual' and v_adopted_requested is null then
    select max(r.requested_at) into v_last_requested from project_generation_runs r
      where r.project_id = p_project_id and r.kind = 'manual';
    if v_last_requested is not null and v_last_requested + make_interval(secs => p_cooldown_seconds) > now() then
      return query select 'cooldown', null::uuid, null::timestamptz,
        v_last_requested + make_interval(secs => p_cooldown_seconds);
      return;
    end if;
  elsif p_kind = 'source_bonus' then
    if p_direction <> 'build_in_public' then raise exception 'source_bonus_requires_build_in_public'; end if;
    if exists(select 1 from project_generation_source_bonuses b where b.project_id = p_project_id and b.source = p_source) then
      return query select 'bonus_used', null::uuid, null::timestamptz, null::timestamptz; return;
    end if;
    select case p_source
      when 'x' then exists(select 1 from social_accounts a where a.workspace_id = p_workspace_id and a.platform = 'x' and a.disconnected_at is null)
      when 'github' then exists(select 1 from project_profiles p where p.project_id = p_project_id and nullif(p.socials->>'github', '') is not null)
      else false end into v_connected;
    if not v_connected then return query select 'source_not_connected', null::uuid, null::timestamptz, null::timestamptz; return; end if;
  elsif p_kind <> 'manual' then raise exception 'invalid_generation_run_kind';
  end if;

  insert into project_generation_runs(project_id, workspace_id, direction, kind, source, idempotency_key, requested_at)
    values (p_project_id, p_workspace_id, p_direction, p_kind, p_source, p_idempotency_key,
      coalesce(v_adopted_requested, now()))
    returning * into v_run;
  insert into project_generation_run_requests(project_id, idempotency_key, run_id)
    values (p_project_id, p_idempotency_key, v_run.id);
  if p_kind = 'source_bonus' then
    insert into project_generation_source_bonuses(project_id, workspace_id, source, run_id)
      values (p_project_id, p_workspace_id, p_source, v_run.id);
  end if;
  return query select 'claimed', v_run.id, v_run.requested_at, null::timestamptz;
end $$;
revoke all on function public.claim_project_generation_run(uuid, uuid, text, text, text, uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_project_generation_run(uuid, uuid, text, text, text, uuid, uuid, integer) to service_role;

create or replace function public.swap_agents_feed_current_post(
  p_workspace_id uuid, p_project_id uuid, p_previous_id uuid, p_platform text,
  p_direction text, p_content text, p_content_hash text, p_angle text, p_score numeric,
  p_locale text, p_next_at timestamptz, p_slot_index integer
) returns setof public.agents_feed language plpgsql set search_path = '' as $$
begin
  if p_previous_id is not null then
    update public.agents_feed f set status = 'dismissed'
    where f.id = p_previous_id and f.workspace_id = p_workspace_id and f.project_id = p_project_id
      and f.type = 'post' and f.status = 'current' and f.engaged_at is null
      and coalesce(f.source_thread->'generation'->>'editedAt', '') = ''
      and not exists (select 1 from public.project_chat_turns t where t.pinned_card_id = f.id);
    if not found then raise exception 'previous current post is unavailable or touched' using errcode = 'P0002'; end if;
  end if;
  return query insert into public.agents_feed(
    workspace_id, project_id, platform, direction, type, content, content_hash, angle,
    score, status, locale, next_at, slot_index
  ) values (p_workspace_id, p_project_id, p_platform, p_direction, 'post', p_content,
    p_content_hash, p_angle, p_score, 'current', p_locale, p_next_at, p_slot_index)
  returning *;
end $$;

revoke all on function public.swap_agents_feed_current_post(uuid, uuid, uuid, text, text, text, text, text, numeric, text, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.swap_agents_feed_current_post(uuid, uuid, uuid, text, text, text, text, text, numeric, text, timestamptz, integer) to service_role;
