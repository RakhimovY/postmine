create function private.validate_queue_schedule(p_rows jsonb, p_time_zone text)
returns void language plpgsql stable set search_path = '' as $$
declare v_row jsonb;
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = p_time_zone)
    then raise exception 'schedule_invalid_timezone'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception 'schedule_invalid_rows'; end if;
  for v_row in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(v_row) is distinct from 'object' or v_row - array['time','days'] <> '{}'::jsonb
      or jsonb_typeof(v_row->'time') is distinct from 'string'
      or (v_row->>'time') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      then raise exception 'schedule_invalid_time'; end if;
    if jsonb_typeof(v_row->'days') is distinct from 'array' then raise exception 'schedule_invalid_days'; end if;
    if jsonb_array_length(v_row->'days') <> 7 or exists (
      select 1 from jsonb_array_elements(v_row->'days') where jsonb_typeof(value) <> 'boolean'
    ) then raise exception 'schedule_invalid_days'; end if;
  end loop;
  if exists (select 1 from jsonb_array_elements(p_rows) group by value->>'time' having count(*) > 1)
    then raise exception 'schedule_duplicate_time'; end if;
  if exists (
    with minutes as (
      select (d.ordinality - 1) * 1440 + split_part(r.value->>'time', ':', 1)::integer * 60
        + split_part(r.value->>'time', ':', 2)::integer as minute
      from jsonb_array_elements(p_rows) r cross join lateral jsonb_array_elements(r.value->'days') with ordinality d
      where d.value = 'true'::jsonb
    ), gaps as (
      select minute, coalesce(lead(minute) over (order by minute), min(minute) over () + 10080) as next from minutes
    ) select 1 from gaps where next - minute < 30
  ) then raise exception 'schedule_gap'; end if;
end;
$$;
revoke all on function private.validate_queue_schedule(jsonb,text) from public, anon, authenticated;

create table public.queue_schedules (
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid not null,
  account_id uuid not null references public.social_accounts(id) on delete restrict,
  time_zone text not null,
  rows jsonb not null,
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, workspace_id, project_id, account_id),
  foreign key (project_id, workspace_id) references public.projects(id, workspace_id) on delete cascade
);
alter table public.queue_schedules enable row level security;
revoke all on public.queue_schedules from public, anon, authenticated;
grant all on public.queue_schedules to service_role;
create trigger queue_schedules_touch before update on public.queue_schedules
  for each row execute function public.touch_updated_at();
create function private.check_queue_schedule() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform private.validate_queue_schedule(new.rows, new.time_zone);
  if not exists (select 1 from public.workspace_members where user_id = new.user_id and workspace_id = new.workspace_id)
    or not exists (select 1 from public.social_accounts where id = new.account_id and workspace_id = new.workspace_id and platform = 'x')
    then raise exception 'schedule_not_found'; end if;
  return new;
end;
$$;
revoke all on function private.check_queue_schedule() from public, anon, authenticated;
create trigger queue_schedules_validate before insert or update on public.queue_schedules
  for each row execute function private.check_queue_schedule();

create function private.queue_schedule_slots(p_rows jsonb, p_zone text, p_after timestamptz, p_before timestamptz)
returns table(at timestamptz) language sql stable set search_path = '' as $$
  with walls as (
    select day::date + (r.value->>'time')::time as wall
    from generate_series((p_after at time zone p_zone)::date::timestamp,
      (p_before at time zone p_zone)::date::timestamp, interval '1 day') day
    cross join jsonb_array_elements(p_rows) r
    where (r.value->'days'->(extract(dow from day)::integer)) = 'true'::jsonb
  ), candidates as (
    select wall, (wall - ((probe at time zone p_zone) - (probe at time zone 'UTC'))) at time zone 'UTC' as instant
    from walls cross join lateral generate_series((wall at time zone 'UTC') - interval '1 day',
      (wall at time zone 'UTC') + interval '1 day', interval '1 day') probe
  ), resolved as (
    select min(instant) as instant from candidates where instant at time zone p_zone = wall group by wall
  ) select distinct instant from resolved where instant > p_after and instant < p_before order by instant;
$$;
revoke all on function private.queue_schedule_slots(jsonb,text,timestamptz,timestamptz) from public, anon, authenticated;

create function private.post_schedule_batch_gap_conflict(
  p_account_id uuid, p_instant timestamptz, p_gap_minutes integer, p_exclude_post_id uuid, p_exclude_post_ids uuid[]
) returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.post_schedule_plans pl where pl.account_id = p_account_id and pl.lifecycle <> 'canceled'
      and pl.post_id is distinct from p_exclude_post_id and not (pl.post_id = any(p_exclude_post_ids))
      and abs(extract(epoch from (pl.instant_utc - p_instant))) < p_gap_minutes * 60
  );
$$;
revoke all on function private.post_schedule_batch_gap_conflict(uuid,timestamptz,integer,uuid,uuid[]) from public, anon, authenticated;

create function private.create_post_schedule_preview(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid,
  p_expected_revision integer, p_account_id uuid, p_kind text, p_instant timestamptz,
  p_display_timezone text, p_input_local jsonb, p_auto_constraints jsonb,
  p_expected_plan_revision integer, p_action_id text, p_now timestamptz, p_exclude_post_ids uuid[]
) returns public.post_schedule_previews language plpgsql set search_path = '' as $$
declare
  v_preview public.post_schedule_previews%rowtype;
  v_post public.posts%rowtype;
  v_account public.social_accounts%rowtype;
  v_plan public.post_schedule_plans%rowtype;
  v_project_url text;
  v_link jsonb;
  v_intent jsonb;
  v_assets jsonb;
  v_payload jsonb;
  v_content text;
  v_gap integer;
begin
  if not exists (select 1 from public.workspace_members where workspace_id = p_workspace_id and user_id = p_user_id)
    then raise exception 'schedule_not_found'; end if;
  select * into v_post from public.posts where id = p_post_id and author_id = p_user_id
    and workspace_id = p_workspace_id and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;
  if p_action_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_action_id, 0));
    select * into v_preview from public.post_schedule_previews where user_id = p_user_id and action_id = p_action_id;
    if found then
      if v_preview.workspace_id <> p_workspace_id or v_preview.project_id <> p_project_id
        or v_preview.post_id <> p_post_id or v_preview.account_id <> p_account_id or v_preview.kind <> p_kind
        or v_preview.expected_revision <> p_expected_revision
        or v_preview.expected_plan_revision is distinct from p_expected_plan_revision
        or v_preview.display_timezone <> p_display_timezone
        then raise exception 'schedule_action_conflict'; end if;
      return v_preview;
    end if;
  end if;
  if coalesce(v_post.draft_revision, 0) is distinct from p_expected_revision then raise exception 'schedule_revision_conflict'; end if;
  v_content := coalesce(v_post.source_text, '');
  if v_post.composer_parts is null then
    if btrim(v_content) = '' then raise exception 'schedule_asset_not_ready'; end if;
  elsif jsonb_array_length(v_post.composer_parts) = 0 then raise exception 'schedule_asset_not_ready'; end if;
  select * into v_account from public.social_accounts where id = p_account_id and workspace_id = p_workspace_id and platform = 'x';
  if not found or v_account.disconnected_at is not null or v_account.status = 'expired' then raise exception 'schedule_account_not_ready'; end if;
  select * into v_plan from public.post_schedule_plans where post_id = p_post_id;
  if found and v_plan.lifecycle <> 'canceled' then
    if p_expected_plan_revision is null or p_expected_plan_revision <> v_plan.plan_revision then raise exception 'schedule_revision_conflict'; end if;
  elsif p_expected_plan_revision is not null then raise exception 'schedule_revision_conflict'; end if;
  select nullif(btrim(project.url), '') into v_project_url from public.projects project where project.id = p_project_id and project.workspace_id = p_workspace_id;
  if v_post.product_link_included then
    if v_project_url is null then raise exception 'schedule_link_unavailable'; end if;
    v_link := jsonb_build_object('kind', 'reply', 'url', v_project_url);
  else v_link := jsonb_build_object('kind', 'none'); end if;
  v_intent := coalesce(v_post.publication_intent, jsonb_build_object('kind', 'standalone'));
  if p_instant <= p_now then raise exception 'schedule_invalid_time'; end if;
  if p_kind = 'auto' then
    v_gap := coalesce((p_auto_constraints->>'gapMinutes')::integer, 0);
    if v_gap <= 0 then raise exception 'schedule_invalid_time'; end if;
    if private.post_schedule_batch_gap_conflict(p_account_id, p_instant, v_gap, p_post_id, p_exclude_post_ids)
      then raise exception 'schedule_slot_conflict'; end if;
  end if;
  if v_post.composer_parts is null then
    v_assets := private.post_schedule_assets(p_post_id, p_user_id, p_workspace_id, p_project_id, v_post.media_revision);
    v_payload := private.post_schedule_payload(p_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision, v_content, v_account.language, v_link, v_intent, v_assets);
  else
    v_assets := private.composer_entry_assets(p_post_id, p_user_id, p_workspace_id, p_project_id, v_post.media_revision, v_post.composer_parts);
    v_payload := private.composer_entry_payload(p_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision, v_post.composer_parts, v_post.composer_thread_options, v_account.language, v_link, v_intent, v_assets);
  end if;
  insert into public.post_schedule_previews(
    post_id, user_id, workspace_id, project_id, account_id, kind, expected_revision,
    expected_media_revision, expected_link_revision, expected_plan_revision, content,
    ordered_assets, publication_intent, link_choice, instant_utc, display_timezone,
    input_local, auto_constraints, payload, digest, action_id
  ) values (
    p_post_id, p_user_id, p_workspace_id, p_project_id, p_account_id, p_kind, p_expected_revision,
    v_post.media_revision, v_post.product_link_revision, p_expected_plan_revision, v_content,
    private.post_schedule_public_assets(v_assets), v_intent, v_link, p_instant, p_display_timezone,
    p_input_local, p_auto_constraints, v_payload,
    private.post_schedule_digest(p_kind, p_post_id, p_expected_revision, v_post.media_revision,
      v_post.product_link_revision, p_expected_plan_revision, p_account_id, v_content,
      private.post_schedule_public_assets(v_assets), v_intent, v_link, p_instant, p_display_timezone, p_input_local, p_auto_constraints),
    p_action_id
  ) returning * into v_preview;
  return v_preview;
end;
$$;
revoke all on function private.create_post_schedule_preview(uuid,uuid,uuid,uuid,integer,uuid,text,timestamptz,text,jsonb,jsonb,integer,text,timestamptz,uuid[]) from public, anon, authenticated;
create or replace function public.create_post_schedule_preview(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid,
  p_expected_revision integer, p_account_id uuid, p_kind text, p_instant timestamptz,
  p_display_timezone text, p_input_local jsonb, p_auto_constraints jsonb,
  p_expected_plan_revision integer, p_action_id text, p_now timestamptz
) returns public.post_schedule_previews language sql security definer set search_path = '' as $$
  select private.create_post_schedule_preview(p_user_id,p_workspace_id,p_project_id,p_post_id,p_expected_revision,
    p_account_id,p_kind,p_instant,p_display_timezone,p_input_local,p_auto_constraints,p_expected_plan_revision,p_action_id,p_now,'{}'::uuid[]);
$$;

create function private.confirm_post_schedule_plan(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_preview_id uuid,
  p_digest text, p_action_id text, p_expected_plan_revision integer, p_now timestamptz, p_exclude_post_ids uuid[]
) returns jsonb language plpgsql set search_path = '' as $$
declare
  v_preview public.post_schedule_previews%rowtype;
  v_post public.posts%rowtype;
  v_plan public.post_schedule_plans%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_gap integer;
  v_plan_id uuid;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'confirm', 'projectId', p_project_id,
    'previewId', p_preview_id, 'digest', p_digest, 'expectedPlanRevision', p_expected_plan_revision)::text);
  select * into v_preview from public.post_schedule_previews where id = p_preview_id and user_id = p_user_id
    and workspace_id = p_workspace_id and project_id = p_project_id;
  if not found or v_preview.digest <> p_digest then raise exception 'schedule_stale_preview'; end if;
  if coalesce(v_preview.expected_plan_revision, -1) is distinct from coalesce(p_expected_plan_revision, -1) then raise exception 'schedule_revision_conflict'; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_preview.account_id::text, 0));
  select * into v_post from public.posts where id = v_preview.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;
  select * into v_action from public.post_schedule_actions where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('planId', v_action.result->>'planId', 'replayed', true);
  end if;
  if coalesce(v_post.draft_revision, 0) is distinct from v_preview.expected_revision
    or v_post.media_revision is distinct from v_preview.expected_media_revision
    or v_post.product_link_revision is distinct from v_preview.expected_link_revision
    or coalesce(v_post.source_text, '') is distinct from v_preview.content
    or coalesce(v_post.publication_intent, jsonb_build_object('kind', 'standalone')) is distinct from v_preview.publication_intent
    then raise exception 'schedule_stale_preview'; end if;
  perform private.assert_post_schedule_mutable(v_post);
  if v_preview.instant_utc <= p_now then raise exception 'schedule_invalid_time'; end if;
  select * into v_plan from public.post_schedule_plans where post_id = v_preview.post_id for update;
  if found and v_plan.lifecycle <> 'canceled' then
    if p_expected_plan_revision is null or v_plan.plan_revision <> p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
  elsif p_expected_plan_revision is not null then raise exception 'schedule_revision_conflict'; end if;
  if v_preview.kind = 'auto' then
    v_gap := coalesce((v_preview.auto_constraints->>'gapMinutes')::integer, 0);
    if v_gap <= 0 then raise exception 'schedule_invalid_time'; end if;
    if private.post_schedule_batch_gap_conflict(v_preview.account_id, v_preview.instant_utc, v_gap, v_preview.post_id, p_exclude_post_ids)
      then raise exception 'schedule_slot_conflict'; end if;
  end if;
  if v_plan.id is null then
    insert into public.post_schedule_plans(
      post_id, user_id, workspace_id, project_id, account_id, approved_revision,
      approved_media_revision, approved_link_revision, instant_utc, display_timezone,
      input_local, auto_constraints, content, ordered_assets, publication_intent, link_choice, payload, preview_digest
    ) values (
      v_preview.post_id, p_user_id, p_workspace_id, p_project_id, v_preview.account_id,
      v_preview.expected_revision, v_preview.expected_media_revision, v_preview.expected_link_revision,
      v_preview.instant_utc, v_preview.display_timezone, v_preview.input_local, v_preview.auto_constraints,
      v_preview.content, v_preview.ordered_assets, v_preview.publication_intent, v_preview.link_choice, v_preview.payload, v_preview.digest
    ) returning id into v_plan_id;
  else
    update public.post_schedule_plans set account_id = v_preview.account_id, plan_revision = plan_revision + 1,
      approved_revision = v_preview.expected_revision, approved_media_revision = v_preview.expected_media_revision,
      approved_link_revision = v_preview.expected_link_revision, instant_utc = v_preview.instant_utc,
      display_timezone = v_preview.display_timezone, input_local = v_preview.input_local,
      auto_constraints = v_preview.auto_constraints, content = v_preview.content, ordered_assets = v_preview.ordered_assets,
      publication_intent = v_preview.publication_intent, link_choice = v_preview.link_choice, payload = v_preview.payload,
      preview_digest = v_preview.digest, lifecycle = 'scheduled',
      working_revision = case when v_preview.kind = 'update' then null else working_revision end,
      working_content = case when v_preview.kind = 'update' then null else working_content end,
      working_assets = case when v_preview.kind = 'update' then null else working_assets end,
      working_intent = case when v_preview.kind = 'update' then null else working_intent end,
      working_link = case when v_preview.kind = 'update' then null else working_link end
      where id = v_plan.id returning id into v_plan_id;
  end if;
  update public.posts set status = 'scheduled', scheduled_at = v_preview.instant_utc, claimed_at = null where id = v_preview.post_id;
  perform private.materialize_post_schedule_target(v_preview.post_id, v_preview.account_id, v_preview.payload, p_user_id, p_workspace_id, p_project_id);
  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'confirm', v_request_digest, jsonb_build_object('planId', v_plan_id));
  return jsonb_build_object('planId', v_plan_id, 'replayed', false);
end;
$$;
revoke all on function private.confirm_post_schedule_plan(uuid,uuid,uuid,uuid,text,text,integer,timestamptz,uuid[]) from public, anon, authenticated;
create or replace function public.confirm_post_schedule_plan(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_preview_id uuid,
  p_digest text, p_action_id text, p_expected_plan_revision integer, p_now timestamptz
) returns jsonb language sql security definer set search_path = '' as $$
  select private.confirm_post_schedule_plan(p_user_id,p_workspace_id,p_project_id,p_preview_id,
    p_digest,p_action_id,p_expected_plan_revision,p_now,'{}'::uuid[]);
$$;

create function private.queue_account_snapshot(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_account_id uuid)
returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',pl.post_id,'planRevision',pl.plan_revision,
    'at',to_char(pl.instant_utc at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'lifecycle',pl.lifecycle,'status',p.status::text,'claimed',p.claimed_at is not null,
    'linked',coalesce(jsonb_typeof(pl.auto_constraints->'queueSlot') = 'object',false),
    'owned',pl.user_id=p_user_id and pl.workspace_id=p_workspace_id and pl.project_id=p_project_id
  ) order by pl.post_id),'[]'::jsonb)
  from public.post_schedule_plans pl join public.posts p on p.id=pl.post_id
  where pl.account_id=p_account_id and pl.lifecycle <> 'canceled';
$$;
revoke all on function private.queue_account_snapshot(uuid,uuid,uuid,uuid) from public, anon, authenticated;
create function public.read_queue_account_snapshot(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_account_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.workspace_members where user_id=p_user_id and workspace_id=p_workspace_id)
    or not exists (select 1 from public.projects where id=p_project_id and workspace_id=p_workspace_id)
    or not exists (select 1 from public.social_accounts where id=p_account_id and workspace_id=p_workspace_id and platform='x')
    then raise exception 'schedule_not_found'; end if;
  return private.queue_account_snapshot(p_user_id,p_workspace_id,p_project_id,p_account_id);
end;
$$;
revoke all on function public.read_queue_account_snapshot(uuid,uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.read_queue_account_snapshot(uuid,uuid,uuid,uuid) to service_role;

create function public.put_queue_schedule(
  p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_account_id uuid,
  p_rows jsonb,p_time_zone text,p_expected_revision integer,p_fingerprint jsonb,p_assignments jsonb,p_now timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_schedule public.queue_schedules%rowtype;
  v_eligible uuid[] := '{}'::uuid[];
  v_supplied uuid[];
  v_item jsonb;
  v_post public.posts%rowtype;
  v_preview public.post_schedule_previews%rowtype;
  v_instant timestamptz;
  v_constraints jsonb;
  v_moved jsonb := '[]'::jsonb;
  v_rows jsonb;
  v_reflow boolean;
begin
  perform private.validate_queue_schedule(p_rows,p_time_zone);
  perform public.read_queue_account_snapshot(p_user_id,p_workspace_id,p_project_id,p_account_id);
  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text,0));
  select * into v_schedule from public.queue_schedules where user_id=p_user_id and workspace_id=p_workspace_id
    and project_id=p_project_id and account_id=p_account_id for update;
  if coalesce(v_schedule.revision,0) <> p_expected_revision then raise exception 'schedule_revision_conflict'; end if;
  select coalesce(jsonb_agg(r.value order by r.value->>'time'),'[]'::jsonb) into v_rows
    from jsonb_array_elements(p_rows) r where exists (select 1 from jsonb_array_elements(r.value->'days') d where d.value='true'::jsonb);
  v_reflow := v_schedule.revision is not null and v_schedule.rows <> v_rows and jsonb_array_length(v_rows) > 0;
  if v_reflow then
    perform p.id from public.posts p join public.post_schedule_plans pl on pl.post_id=p.id
      where pl.account_id=p_account_id and pl.lifecycle<>'canceled' order by p.id for update of p;
    if exists (
      select 1 from jsonb_array_elements(p_fingerprint) f join public.posts p on p.id=(f.value->>'id')::uuid
      where f.value->>'claimed'='false' and p.claimed_at is not null and f.value->>'linked'='true'
        and f.value->>'status'='scheduled'
    ) then raise exception 'schedule_claimed'; end if;
    if private.queue_account_snapshot(p_user_id,p_workspace_id,p_project_id,p_account_id) is distinct from p_fingerprint
      then raise exception 'queue_reflow_stale'; end if;
    select coalesce(array_agg(pl.post_id order by pl.post_id),'{}'::uuid[]) into v_eligible
      from public.post_schedule_plans pl join public.posts p on p.id=pl.post_id
      where pl.account_id=p_account_id and pl.user_id=p_user_id and pl.workspace_id=p_workspace_id and pl.project_id=p_project_id
        and pl.lifecycle='scheduled' and p.status::text='scheduled' and p.claimed_at is null
        and jsonb_typeof(pl.auto_constraints->'queueSlot')='object' and pl.instant_utc>p_now+interval '2 minutes'
        and exists (select 1 from private.queue_schedule_slots(v_schedule.rows,v_schedule.time_zone,
          p_now+interval '2 minutes',pl.instant_utc+interval '1 day') s where s.at=pl.instant_utc);
    select coalesce(array_agg((a.value->>'id')::uuid order by (a.value->>'id')::uuid),'{}'::uuid[]) into v_supplied from jsonb_array_elements(p_assignments) a;
    if v_eligible is distinct from v_supplied then raise exception 'queue_reflow_stale'; end if;
    for v_item in select value from jsonb_array_elements(p_assignments) loop
      v_instant := (v_item->>'to')::timestamptz;
      if not exists (select 1 from public.post_schedule_plans where post_id=(v_item->>'id')::uuid
        and plan_revision=(v_item->>'planRevision')::integer and instant_utc=(v_item->>'from')::timestamptz)
        then raise exception 'queue_reflow_stale'; end if;
      if not exists (select 1 from private.queue_schedule_slots(v_rows,p_time_zone,p_now+interval '2 minutes',v_instant+interval '1 day') s where s.at=v_instant)
        then raise exception 'schedule_invalid_time'; end if;
      if private.post_schedule_batch_gap_conflict(p_account_id,v_instant,30,(v_item->>'id')::uuid,v_eligible)
        or exists (select 1 from jsonb_array_elements(p_assignments) other where other.value->>'id'<>v_item->>'id'
          and abs(extract(epoch from ((other.value->>'to')::timestamptz-v_instant)))<1800)
        then raise exception 'schedule_slot_conflict'; end if;
    end loop;
  elsif jsonb_array_length(p_assignments)<>0 then raise exception 'queue_reflow_stale'; end if;
  if v_schedule.revision is null then
    insert into public.queue_schedules(user_id,workspace_id,project_id,account_id,rows,time_zone)
      values(p_user_id,p_workspace_id,p_project_id,p_account_id,v_rows,p_time_zone) returning * into v_schedule;
  else
    update public.queue_schedules set rows=v_rows,time_zone=p_time_zone,revision=revision+1
      where user_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id and account_id=p_account_id
      returning * into v_schedule;
  end if;
  for v_item in select value from jsonb_array_elements(p_assignments) loop
    v_instant := (v_item->>'to')::timestamptz;
    if v_instant=(v_item->>'from')::timestamptz then continue; end if;
    select * into v_post from public.posts where id=(v_item->>'id')::uuid;
    v_constraints := jsonb_build_object('localDates',jsonb_build_array(to_char(v_instant at time zone p_time_zone,'YYYY-MM-DD')),
      'windowStart',to_char(v_instant at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'windowEnd',to_char((v_instant+interval '1 day') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'gapMinutes',30,
      'queueSlot',jsonb_build_object('scheduleRevision',v_schedule.revision,'slotLocal',to_char(v_instant at time zone p_time_zone,'YYYY-MM-DD"T"HH24:MI'),'timeZone',p_time_zone));
    v_preview := private.create_post_schedule_preview(p_user_id,p_workspace_id,p_project_id,v_post.id,
      coalesce(v_post.draft_revision,0),p_account_id,'auto',v_instant,p_time_zone,null,v_constraints,
      (v_item->>'planRevision')::integer,null,p_now,v_eligible);
    perform private.confirm_post_schedule_plan(p_user_id,p_workspace_id,p_project_id,v_preview.id,v_preview.digest,
      'queue-reflow:'||v_preview.id::text,(v_item->>'planRevision')::integer,p_now,v_eligible);
    v_moved := v_moved||jsonb_build_array(jsonb_build_object('id',v_post.id,'from',v_item->>'from','to',v_item->>'to'));
  end loop;
  if exists (select 1 from public.post_schedule_plans moved join public.post_schedule_plans other
      on other.account_id=moved.account_id and other.post_id<>moved.post_id and other.lifecycle<>'canceled'
      and abs(extract(epoch from (other.instant_utc-moved.instant_utc)))<1800
    where moved.post_id=any(v_eligible)) then raise exception 'schedule_slot_conflict'; end if;
  return jsonb_build_object('schedule',jsonb_build_object('rows',v_schedule.rows,'timeZone',v_schedule.time_zone,'revision',v_schedule.revision),'moved',v_moved);
end;
$$;
revoke all on function public.put_queue_schedule(uuid,uuid,uuid,uuid,jsonb,text,integer,jsonb,jsonb,timestamptz) from public, anon, authenticated;
grant execute on function public.put_queue_schedule(uuid,uuid,uuid,uuid,jsonb,text,integer,jsonb,jsonb,timestamptz) to service_role;

create or replace function public.list_composer_entries(
  p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_tab text,p_offset integer,p_limit integer
) returns jsonb language sql stable security definer set search_path = '' as $$
  with owned as (
    select p.id,p.updated_at,p.scheduled_at,t.published_at,
      case
        when p.status::text in ('draft','pending_approval','changes_requested','approved','blocked') then 'drafts'
        when p.status::text='scheduled' then 'scheduled'
        when t.status::text='published' then 'sent'
        when t.status::text in ('failed','skipped') then 'failed'
        when p.status::text='done' then 'sent'
        else 'scheduled'
      end as tab
    from public.posts p left join lateral (
      select target.status,target.published_at from public.post_targets target where target.post_id=p.id order by target.created_at limit 1
    ) t on true where p.author_id=p_user_id and p.workspace_id=p_workspace_id and p.project_id=p_project_id
  ), ranked as (
    select id,row_number() over (order by
      (case when p_tab in ('drafts','failed') then updated_at end) desc,
      (case when p_tab='scheduled' then scheduled_at end) asc nulls last,
      (case when p_tab='sent' then published_at end) desc nulls last,id) as position
    from owned where tab=p_tab
  ) select jsonb_build_object(
    'ids',(select coalesce(jsonb_agg(id order by position),'[]'::jsonb) from ranked where position>p_offset and position<=p_offset+p_limit),
    'counts',jsonb_build_object('drafts',(select count(*) from owned where tab='drafts'),
      'scheduled',(select count(*) from owned where tab='scheduled'),'sent',(select count(*) from owned where tab='sent'),
      'failed',(select count(*) from owned where tab='failed')));
$$;
