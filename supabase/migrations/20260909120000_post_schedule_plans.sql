
alter table public.posts add column publication_intent jsonb;
alter table public.posts add constraint posts_publication_intent_shape check (
  publication_intent is null
  or publication_intent = '{"kind":"standalone"}'::jsonb
  or (publication_intent - 'targetPostId' = '{"kind":"reply"}'::jsonb
    and publication_intent ? 'targetPostId'
    and publication_intent->>'targetPostId' ~ '^[0-9]{1,30}$')
);

create table public.post_schedule_previews (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.posts(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid not null,
  account_id uuid not null references public.social_accounts(id) on delete cascade,
  kind text not null check (kind in ('manual', 'auto', 'update', 'reschedule')),
  expected_revision integer not null,
  expected_media_revision integer not null,
  expected_link_revision integer not null,
  expected_plan_revision integer,
  content text not null,
  ordered_assets jsonb not null,
  publication_intent jsonb not null,
  link_choice jsonb not null,
  instant_utc timestamptz not null,
  display_timezone text not null,
  input_local jsonb,
  auto_constraints jsonb,
  payload jsonb not null,
  digest text not null,
  action_id text,
  created_at timestamptz not null default now(),
  foreign key (project_id, workspace_id) references public.projects(id, workspace_id) on delete cascade
);
create unique index post_schedule_preview_action on public.post_schedule_previews(user_id, action_id)
  where action_id is not null;
create index post_schedule_preview_post on public.post_schedule_previews(post_id, created_at desc);
alter table public.post_schedule_previews enable row level security;
revoke all on public.post_schedule_previews from public, anon, authenticated;
grant all on public.post_schedule_previews to service_role;

create table public.post_schedule_plans (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null unique references public.posts(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid not null,
  account_id uuid not null references public.social_accounts(id) on delete restrict,
  plan_revision integer not null default 1 check (plan_revision > 0),
  approved_revision integer not null,
  approved_media_revision integer not null,
  approved_link_revision integer not null,
  instant_utc timestamptz not null,
  display_timezone text not null,
  input_local jsonb,
  auto_constraints jsonb,
  content text not null,
  ordered_assets jsonb not null,
  publication_intent jsonb not null,
  link_choice jsonb not null,
  payload jsonb not null,
  preview_digest text not null,
  lifecycle text not null default 'scheduled' check (lifecycle in ('scheduled', 'canceled', 'missed')),
  working_revision integer check (working_revision is null or working_revision > 0),
  working_content text,
  working_assets jsonb,
  working_intent jsonb,
  working_link jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (project_id, workspace_id) references public.projects(id, workspace_id) on delete cascade,
  constraint post_schedule_plan_working_complete check (
    (working_revision is null and working_content is null and working_assets is null
      and working_intent is null and working_link is null)
    or (working_revision is not null and working_content is not null and working_assets is not null
      and working_intent is not null and working_link is not null)
  )
);
create index post_schedule_plan_calendar on public.post_schedule_plans(user_id, project_id, instant_utc)
  where lifecycle <> 'canceled';
create index post_schedule_plan_reservation on public.post_schedule_plans(account_id, instant_utc)
  where lifecycle <> 'canceled';
alter table public.post_schedule_plans enable row level security;
revoke all on public.post_schedule_plans from public, anon, authenticated;
grant all on public.post_schedule_plans to service_role;

create trigger post_schedule_plans_touch before update on public.post_schedule_plans
  for each row execute function public.touch_updated_at();

create table public.post_schedule_actions (
  user_id uuid not null references auth.users(id) on delete cascade,
  action_id text not null check (btrim(action_id) <> '' and length(action_id) <= 128),
  operation text not null,
  request_digest text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, action_id)
);
alter table public.post_schedule_actions enable row level security;
revoke all on public.post_schedule_actions from public, anon, authenticated;
grant all on public.post_schedule_actions to service_role;


create function private.post_schedule_digest(
  p_kind text, p_post_id uuid, p_expected_revision integer, p_expected_media_revision integer,
  p_expected_link_revision integer, p_expected_plan_revision integer, p_account_id uuid,
  p_content text, p_ordered_assets jsonb, p_publication_intent jsonb, p_link_choice jsonb,
  p_instant timestamptz, p_display_timezone text, p_input_local jsonb, p_auto_constraints jsonb
) returns text language sql immutable set search_path = '' as $$
  select md5(jsonb_build_object(
    'kind', p_kind,
    'postId', p_post_id,
    'expectedRevision', p_expected_revision,
    'expectedMediaRevision', p_expected_media_revision,
    'expectedLinkRevision', p_expected_link_revision,
    'expectedPlanRevision', p_expected_plan_revision,
    'accountId', p_account_id,
    'content', p_content,
    'orderedAssets', p_ordered_assets,
    'publicationIntent', p_publication_intent,
    'linkChoice', p_link_choice,
    'instantUtc', to_char(p_instant at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'displayTimezone', p_display_timezone,
    'inputLocal', p_input_local,
    'autoConstraints', p_auto_constraints
  )::text);
$$;
revoke all on function private.post_schedule_digest(text,uuid,integer,integer,integer,integer,uuid,text,jsonb,jsonb,jsonb,timestamptz,text,jsonb,jsonb) from public, anon, authenticated;

create function private.post_schedule_gap_conflict(
  p_account_id uuid, p_instant timestamptz, p_gap_minutes integer, p_exclude_post_id uuid
) returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.post_schedule_plans pl
     where pl.account_id = p_account_id
       and pl.lifecycle <> 'canceled'
       and (p_exclude_post_id is null or pl.post_id <> p_exclude_post_id)
       and abs(extract(epoch from (pl.instant_utc - p_instant))) < p_gap_minutes * 60
  );
$$;
revoke all on function private.post_schedule_gap_conflict(uuid,timestamptz,integer,uuid) from public, anon, authenticated;

create function private.post_schedule_assets(
  p_post_id uuid, p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_media_revision integer
) returns jsonb language plpgsql stable set search_path = '' as $$
declare v_assets jsonb;
begin
  if exists (
    select 1 from public.post_image_refs r
    join public.post_image_assets i on i.id = r.asset_id
    where r.post_id = p_post_id
      and (i.state <> 'ready' or i.user_id <> p_user_id or i.workspace_id <> p_workspace_id
        or i.project_id <> p_project_id)
  ) then raise exception 'schedule_asset_not_ready'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'assetId', i.id, 'assetRevision', p_media_revision, 'alt', r.alt,
    'sha256', i.sha256, 'mime', i.mime, 'bytes', i.byte_size
  ) order by r.ordinal), '[]'::jsonb) into v_assets
  from public.post_image_refs r
  join public.post_image_assets i on i.id = r.asset_id
  where r.post_id = p_post_id;
  return v_assets;
end;
$$;
revoke all on function private.post_schedule_assets(uuid,uuid,uuid,uuid,integer) from public, anon, authenticated;

create function private.post_schedule_payload(
  p_post_id uuid, p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_media_revision integer,
  p_content text, p_language text, p_link_choice jsonb, p_publication_intent jsonb, p_assets jsonb
) returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'segments', jsonb_build_array(p_content),
    'language', coalesce(nullif(p_language, ''), 'en'),
    'xLink', case when p_link_choice->>'kind' = 'reply' then p_link_choice->>'url' else null end,
    'preserveBodyLinks', true,
    'publicationIntent', p_publication_intent,
    'privateMedia', jsonb_build_object(
      'postId', p_post_id, 'userId', p_user_id, 'workspaceId', p_workspace_id,
      'projectId', p_project_id, 'revision', p_media_revision,
      'images', (select coalesce(jsonb_agg(jsonb_build_object(
        'assetId', asset->>'assetId', 'sha256', asset->>'sha256', 'mime', asset->>'mime',
        'bytes', (asset->>'bytes')::bigint, 'alt', asset->>'alt'
      ) order by ordinality), '[]'::jsonb)
      from jsonb_array_elements(p_assets) with ordinality as t(asset, ordinality))
    )
  );
$$;
revoke all on function private.post_schedule_payload(uuid,uuid,uuid,uuid,integer,text,text,jsonb,jsonb,jsonb) from public, anon, authenticated;

create function private.post_schedule_public_assets(p_assets jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'assetId', asset->>'assetId', 'assetRevision', (asset->>'assetRevision')::integer, 'alt', asset->>'alt'
  ) order by ordinality), '[]'::jsonb)
  from jsonb_array_elements(p_assets) with ordinality as t(asset, ordinality);
$$;
revoke all on function private.post_schedule_public_assets(jsonb) from public, anon, authenticated;

create function public.create_post_schedule_preview(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid,
  p_expected_revision integer, p_account_id uuid, p_kind text, p_instant timestamptz,
  p_display_timezone text, p_input_local jsonb, p_auto_constraints jsonb,
  p_expected_plan_revision integer, p_action_id text, p_now timestamptz
) returns public.post_schedule_previews
language plpgsql security definer set search_path = '' as $$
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
  if not exists (
    select 1 from public.workspace_members
     where workspace_id = p_workspace_id and user_id = p_user_id
  ) then raise exception 'schedule_not_found'; end if;

  select * into v_post from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;

  if p_action_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_action_id, 0));
    select * into v_preview from public.post_schedule_previews
     where user_id = p_user_id and action_id = p_action_id;
    if found then
      if v_preview.workspace_id <> p_workspace_id
        or v_preview.project_id <> p_project_id
        or v_preview.post_id <> p_post_id
        or v_preview.account_id <> p_account_id
        or v_preview.kind <> p_kind
        or v_preview.expected_revision <> p_expected_revision
        or v_preview.expected_plan_revision is distinct from p_expected_plan_revision
        or v_preview.display_timezone <> p_display_timezone
      then raise exception 'schedule_action_conflict'; end if;
      return v_preview;
    end if;
  end if;

  if coalesce(v_post.draft_revision, 0) is distinct from p_expected_revision then
    raise exception 'schedule_revision_conflict';
  end if;
  v_content := coalesce(v_post.source_text, '');
  if btrim(v_content) = '' then raise exception 'schedule_asset_not_ready'; end if;

  select * into v_account from public.social_accounts
   where id = p_account_id and workspace_id = p_workspace_id and platform = 'x';
  if not found or v_account.disconnected_at is not null or v_account.status = 'expired' then
    raise exception 'schedule_account_not_ready';
  end if;

  select * into v_plan from public.post_schedule_plans where post_id = p_post_id;
  if found and v_plan.lifecycle <> 'canceled' then
    if p_expected_plan_revision is null or p_expected_plan_revision <> v_plan.plan_revision then
      raise exception 'schedule_revision_conflict';
    end if;
  elsif p_expected_plan_revision is not null then
    raise exception 'schedule_revision_conflict';
  end if;

  select nullif(btrim(project.url), '') into v_project_url from public.projects project
   where project.id = p_project_id and project.workspace_id = p_workspace_id;
  if v_post.product_link_included then
    if v_project_url is null then raise exception 'schedule_link_unavailable'; end if;
    v_link := jsonb_build_object('kind', 'reply', 'url', v_project_url);
  else
    v_link := jsonb_build_object('kind', 'none');
  end if;
  v_intent := coalesce(v_post.publication_intent, jsonb_build_object('kind', 'standalone'));

  if p_instant <= p_now then raise exception 'schedule_invalid_time'; end if;

  if p_kind = 'auto' then
    v_gap := coalesce((p_auto_constraints->>'gapMinutes')::integer, 0);
    if v_gap <= 0 then raise exception 'schedule_invalid_time'; end if;
    if private.post_schedule_gap_conflict(p_account_id, p_instant, v_gap, p_post_id) then
      raise exception 'schedule_slot_conflict';
    end if;
  end if;

  v_assets := private.post_schedule_assets(p_post_id, p_user_id, p_workspace_id, p_project_id, v_post.media_revision);
  v_payload := private.post_schedule_payload(p_post_id, p_user_id, p_workspace_id, p_project_id,
    v_post.media_revision, v_content, v_account.language, v_link, v_intent, v_assets);

  insert into public.post_schedule_previews(
    post_id, user_id, workspace_id, project_id, account_id, kind, expected_revision,
    expected_media_revision, expected_link_revision, expected_plan_revision, content,
    ordered_assets, publication_intent, link_choice, instant_utc, display_timezone,
    input_local, auto_constraints, payload, digest, action_id
  ) values (
    p_post_id, p_user_id, p_workspace_id, p_project_id, p_account_id, p_kind, p_expected_revision,
    v_post.media_revision, v_post.product_link_revision, p_expected_plan_revision, v_content,
    private.post_schedule_public_assets(v_assets), v_intent, v_link, p_instant, p_display_timezone,
    p_input_local, p_auto_constraints,
    v_payload,
    private.post_schedule_digest(p_kind, p_post_id, p_expected_revision, v_post.media_revision,
      v_post.product_link_revision, p_expected_plan_revision, p_account_id, v_content,
      private.post_schedule_public_assets(v_assets), v_intent, v_link, p_instant, p_display_timezone,
      p_input_local, p_auto_constraints),
    p_action_id
  ) returning * into v_preview;
  return v_preview;
end;
$$;
revoke all on function public.create_post_schedule_preview(uuid,uuid,uuid,uuid,integer,uuid,text,timestamptz,text,jsonb,jsonb,integer,text,timestamptz) from public, anon, authenticated;
grant execute on function public.create_post_schedule_preview(uuid,uuid,uuid,uuid,integer,uuid,text,timestamptz,text,jsonb,jsonb,integer,text,timestamptz) to service_role;

create function private.post_schedule_proven_not_sent(p_code text) returns boolean
language sql immutable set search_path = '' as $$
  select p_code in (
    'validation', 'rate_limited', 'account_disconnected', 'account_expired', 'billing',
    'x_auth', 'x_bad_request', 'x_duplicate', 'x_rate_limited'
  );
$$;
revoke all on function private.post_schedule_proven_not_sent(text) from public, anon, authenticated;

create function private.post_schedule_safe_pre_dispatch(p_target public.post_targets) returns boolean
language sql immutable set search_path = '' as $$
  select p_target.status in ('failed', 'skipped')
    and p_target.dispatch_state is null
    and coalesce(jsonb_array_length(p_target.segment_state), 0) = 0
    and private.post_schedule_proven_not_sent(coalesce(p_target.error_code, ''));
$$;
revoke all on function private.post_schedule_safe_pre_dispatch(public.post_targets) from public, anon, authenticated;

create function private.post_schedule_billing_ready(p_workspace_id uuid, p_now timestamptz)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1
      from public.billing_account b
     where b.owner_id = (select w.owner_id from public.workspaces w where w.id = p_workspace_id)
       and (
         b.status in ('trialing', 'active')
         or (b.status = 'canceled' and b.current_period_end > p_now)
       )
  );
$$;
revoke all on function private.post_schedule_billing_ready(uuid,timestamptz) from public, anon, authenticated;

create function private.assert_post_schedule_mutable(p_post public.posts) returns void
language plpgsql stable set search_path = '' as $$
declare v_target public.post_targets%rowtype;
begin
  select * into v_target from public.post_targets where post_id = p_post.id order by created_at limit 1;
  if found then
    if v_target.dispatch_state is not null or v_target.error_code = 'publish_outcome_unknown' then
      raise exception 'schedule_outcome_unknown';
    end if;
    if private.post_schedule_safe_pre_dispatch(v_target) then return; end if;
    if v_target.status in ('failed', 'skipped') then raise exception 'schedule_outcome_unknown'; end if;
    if v_target.status <> 'queued' or coalesce(jsonb_array_length(v_target.segment_state), 0) > 0 then
      raise exception 'schedule_claimed';
    end if;
  end if;
  if p_post.status not in ('draft', 'scheduled') then raise exception 'schedule_claimed'; end if;
end;
$$;
revoke all on function private.assert_post_schedule_mutable(public.posts) from public, anon, authenticated;

create function private.materialize_post_schedule_target(
  p_post_id uuid, p_account_id uuid, p_payload jsonb, p_user_id uuid, p_workspace_id uuid, p_project_id uuid
) returns void language plpgsql set search_path = '' as $$
declare v_target_id uuid; v_image jsonb;
begin
  delete from public.post_targets where post_id = p_post_id;
  insert into public.post_targets(post_id, platform, account_id, payload, status)
    values (p_post_id, 'x', p_account_id, p_payload, 'queued') returning id into v_target_id;
  for v_image in select value from jsonb_array_elements(p_payload->'privateMedia'->'images') loop
    perform 1 from public.post_image_assets a
     join public.post_image_refs r on r.asset_id = a.id
     where a.id = (v_image->>'assetId')::uuid and r.post_id = p_post_id and a.state = 'ready'
       and a.sha256 = v_image->>'sha256' and a.user_id = p_user_id
       and a.workspace_id = p_workspace_id and a.project_id = p_project_id
     for update of a;
    if not found then raise exception 'schedule_asset_not_ready'; end if;
    insert into public.post_image_plan_refs(target_id, asset_id)
      values (v_target_id, (v_image->>'assetId')::uuid);
  end loop;
end;
$$;
revoke all on function private.materialize_post_schedule_target(uuid,uuid,jsonb,uuid,uuid,uuid) from public, anon, authenticated;

create function public.confirm_post_schedule_plan(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_preview_id uuid,
  p_digest text, p_action_id text, p_expected_plan_revision integer, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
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
    'previewId', p_preview_id, 'digest', p_digest,
    'expectedPlanRevision', p_expected_plan_revision)::text);

  select * into v_preview from public.post_schedule_previews
   where id = p_preview_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found or v_preview.digest <> p_digest then raise exception 'schedule_stale_preview'; end if;
  if coalesce(v_preview.expected_plan_revision, -1) is distinct from coalesce(p_expected_plan_revision, -1) then
    raise exception 'schedule_revision_conflict';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_preview.account_id::text, 0));
  select * into v_post from public.posts where id = v_preview.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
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
    if p_expected_plan_revision is null or v_plan.plan_revision <> p_expected_plan_revision then
      raise exception 'schedule_revision_conflict';
    end if;
  elsif p_expected_plan_revision is not null then
    raise exception 'schedule_revision_conflict';
  end if;

  if v_preview.kind = 'auto' then
    v_gap := coalesce((v_preview.auto_constraints->>'gapMinutes')::integer, 0);
    if v_gap <= 0 then raise exception 'schedule_invalid_time'; end if;
    if private.post_schedule_gap_conflict(v_preview.account_id, v_preview.instant_utc, v_gap, v_preview.post_id) then
      raise exception 'schedule_slot_conflict';
    end if;
  end if;

  if v_plan.id is null then
    insert into public.post_schedule_plans(
      post_id, user_id, workspace_id, project_id, account_id, approved_revision,
      approved_media_revision, approved_link_revision, instant_utc, display_timezone,
      input_local, auto_constraints, content, ordered_assets, publication_intent, link_choice,
      payload, preview_digest
    ) values (
      v_preview.post_id, p_user_id, p_workspace_id, p_project_id, v_preview.account_id,
      v_preview.expected_revision, v_preview.expected_media_revision, v_preview.expected_link_revision,
      v_preview.instant_utc, v_preview.display_timezone, v_preview.input_local, v_preview.auto_constraints,
      v_preview.content, v_preview.ordered_assets, v_preview.publication_intent, v_preview.link_choice,
      v_preview.payload, v_preview.digest
    ) returning id into v_plan_id;
  else
    update public.post_schedule_plans set
      account_id = v_preview.account_id,
      plan_revision = plan_revision + 1,
      approved_revision = v_preview.expected_revision,
      approved_media_revision = v_preview.expected_media_revision,
      approved_link_revision = v_preview.expected_link_revision,
      instant_utc = v_preview.instant_utc,
      display_timezone = v_preview.display_timezone,
      input_local = v_preview.input_local,
      auto_constraints = v_preview.auto_constraints,
      content = v_preview.content,
      ordered_assets = v_preview.ordered_assets,
      publication_intent = v_preview.publication_intent,
      link_choice = v_preview.link_choice,
      payload = v_preview.payload,
      preview_digest = v_preview.digest,
      lifecycle = 'scheduled',
      working_revision = case when v_preview.kind = 'update' then null else working_revision end,
      working_content = case when v_preview.kind = 'update' then null else working_content end,
      working_assets = case when v_preview.kind = 'update' then null else working_assets end,
      working_intent = case when v_preview.kind = 'update' then null else working_intent end,
      working_link = case when v_preview.kind = 'update' then null else working_link end
     where id = v_plan.id
    returning id into v_plan_id;
  end if;

  update public.posts set status = 'scheduled', scheduled_at = v_preview.instant_utc, claimed_at = null
   where id = v_preview.post_id;
  perform private.materialize_post_schedule_target(v_preview.post_id, v_preview.account_id,
    v_preview.payload, p_user_id, p_workspace_id, p_project_id);

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'confirm', v_request_digest, jsonb_build_object('planId', v_plan_id));
  return jsonb_build_object('planId', v_plan_id, 'replayed', false);
end;
$$;
revoke all on function public.confirm_post_schedule_plan(uuid,uuid,uuid,uuid,text,text,integer,timestamptz) from public, anon, authenticated;
grant execute on function public.confirm_post_schedule_plan(uuid,uuid,uuid,uuid,text,text,integer,timestamptz) to service_role;

create function public.cancel_post_schedule_plan(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_plan_id uuid,
  p_expected_plan_revision integer, p_action_id text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.post_schedule_plans%rowtype;
  v_post public.posts%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'cancel', 'projectId', p_project_id,
    'planId', p_plan_id, 'expectedPlanRevision', p_expected_plan_revision)::text);

  select * into v_plan from public.post_schedule_plans
   where id = p_plan_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;
  select * into v_post from public.posts where id = v_plan.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('planId', v_action.result->>'planId', 'replayed', true);
  end if;
  select * into v_plan from public.post_schedule_plans where id = p_plan_id for update;
  if v_plan.plan_revision <> p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.lifecycle = 'canceled' then raise exception 'schedule_revision_conflict'; end if;
  perform private.assert_post_schedule_mutable(v_post);

  update public.post_schedule_plans
     set lifecycle = 'canceled', plan_revision = plan_revision + 1
   where id = p_plan_id;
  update public.posts set status = 'draft', scheduled_at = null, claimed_at = null
   where id = v_plan.post_id;
  delete from public.post_targets where post_id = v_plan.post_id;

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'cancel', v_request_digest, jsonb_build_object('planId', p_plan_id));
  return jsonb_build_object('planId', p_plan_id, 'replayed', false);
end;
$$;
revoke all on function public.cancel_post_schedule_plan(uuid,uuid,uuid,uuid,integer,text) from public, anon, authenticated;
grant execute on function public.cancel_post_schedule_plan(uuid,uuid,uuid,uuid,integer,text) to service_role;

create function public.save_post_schedule_working(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_plan_id uuid,
  p_expected_plan_revision integer, p_action_id text, p_content text,
  p_ordered_assets jsonb, p_publication_intent jsonb, p_link_choice jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.post_schedule_plans%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_asset jsonb;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'saveWorking', 'projectId', p_project_id,
    'planId', p_plan_id,
    'expectedPlanRevision', p_expected_plan_revision, 'content', p_content,
    'orderedAssets', p_ordered_assets, 'publicationIntent', p_publication_intent,
    'linkChoice', p_link_choice)::text);

  select * into v_plan from public.post_schedule_plans
   where id = p_plan_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id
  for update;
  if not found then raise exception 'schedule_not_found'; end if;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('planId', v_action.result->>'planId', 'replayed', true);
  end if;
  if v_plan.plan_revision <> p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.lifecycle = 'canceled' then raise exception 'schedule_revision_conflict'; end if;

  for v_asset in select value from jsonb_array_elements(p_ordered_assets) loop
    perform 1 from public.post_image_assets a
     where a.id = (v_asset->>'assetId')::uuid and a.user_id = p_user_id
       and a.workspace_id = p_workspace_id and a.project_id = p_project_id;
    if not found then raise exception 'schedule_not_found'; end if;
  end loop;

  update public.post_schedule_plans set
    plan_revision = plan_revision + 1,
    working_revision = coalesce(working_revision, 0) + 1,
    working_content = p_content,
    working_assets = p_ordered_assets,
    working_intent = p_publication_intent,
    working_link = p_link_choice
   where id = p_plan_id;

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'saveWorking', v_request_digest, jsonb_build_object('planId', p_plan_id));
  return jsonb_build_object('planId', p_plan_id, 'replayed', false);
end;
$$;
revoke all on function public.save_post_schedule_working(uuid,uuid,uuid,uuid,integer,text,text,jsonb,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.save_post_schedule_working(uuid,uuid,uuid,uuid,integer,text,text,jsonb,jsonb,jsonb) to service_role;

create function public.apply_post_schedule_working(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_plan_id uuid,
  p_expected_plan_revision integer, p_expected_post_revision integer, p_action_id text, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.post_schedule_plans%rowtype;
  v_post public.posts%rowtype;
  v_account public.social_accounts%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_assets jsonb;
  v_asset jsonb;
  v_payload jsonb;
  v_digest text;
  v_post_revision integer;
  v_media_revision integer;
  v_link_revision integer;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'applyWorking',
    'projectId', p_project_id, 'planId', p_plan_id,
    'expectedPlanRevision', p_expected_plan_revision,
    'expectedPostRevision', p_expected_post_revision)::text);
  select * into v_plan from public.post_schedule_plans
   where id = p_plan_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text, 0));
  select * into v_post from public.posts where id = v_plan.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('planId', v_action.result->>'planId', 'replayed', true);
  end if;
  select * into v_plan from public.post_schedule_plans where id = p_plan_id for update;
  if v_plan.plan_revision <> p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.lifecycle = 'canceled' then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.working_revision is null then raise exception 'schedule_revision_conflict'; end if;
  if coalesce(v_post.draft_revision, 0) is distinct from p_expected_post_revision then
    raise exception 'schedule_revision_conflict';
  end if;
  if not exists (
    select 1 from public.post_targets t
     where t.post_id = v_post.id and private.post_schedule_safe_pre_dispatch(t)
  ) and v_post.status not in ('draft', 'scheduled') then
    raise exception 'schedule_revision_conflict';
  end if;
  perform private.assert_post_schedule_mutable(v_post);
  if v_plan.instant_utc <= p_now then raise exception 'schedule_invalid_time'; end if;

  select * into v_account from public.social_accounts where id = v_plan.account_id;
  if not found or v_account.disconnected_at is not null or v_account.status = 'expired' then
    raise exception 'schedule_account_not_ready';
  end if;

  v_asset := null;
  for v_asset in select value from jsonb_array_elements(v_plan.working_assets) loop
    perform 1 from public.post_image_assets a
     where a.id = (v_asset->>'assetId')::uuid and a.state = 'ready'
       and a.user_id = p_user_id and a.workspace_id = p_workspace_id and a.project_id = p_project_id
     for update of a;
    if not found then raise exception 'schedule_asset_not_ready'; end if;
  end loop;

  v_media_revision := v_post.media_revision + 1;
  v_link_revision := v_post.product_link_revision + 1;
  v_post_revision := coalesce(v_post.draft_revision, 0) + 1;
  delete from public.post_image_refs where post_id = v_plan.post_id;
  insert into public.post_image_refs(post_id, asset_id, ordinal, alt)
  select v_plan.post_id, (asset->>'assetId')::uuid, (ordinality - 1)::integer,
    coalesce(asset->>'alt', '')
  from jsonb_array_elements(v_plan.working_assets) with ordinality as t(asset, ordinality);
  update public.posts set
    source_text = v_plan.working_content,
    draft_revision = v_post_revision,
    media_revision = v_media_revision,
    publication_intent = case when v_plan.working_intent = '{"kind":"standalone"}'::jsonb
      then null else v_plan.working_intent end,
    product_link_included = (v_plan.working_link->>'kind' = 'reply'),
    product_link_revision = v_link_revision,
    status = 'scheduled',
    scheduled_at = v_plan.instant_utc,
    claimed_at = null
   where id = v_plan.post_id;

  v_assets := private.post_schedule_assets(v_plan.post_id, p_user_id, p_workspace_id, p_project_id, v_media_revision);
  if private.post_schedule_public_assets(v_assets) is distinct from v_plan.working_assets then
    raise exception 'schedule_asset_not_ready';
  end if;
  v_payload := private.post_schedule_payload(v_plan.post_id, p_user_id, p_workspace_id, p_project_id,
    v_media_revision, v_plan.working_content, v_account.language, v_plan.working_link,
    v_plan.working_intent, v_assets);
  v_digest := private.post_schedule_digest('update', v_plan.post_id, v_post_revision,
    v_media_revision, v_link_revision, v_plan.plan_revision, v_plan.account_id,
    v_plan.working_content, v_plan.working_assets, v_plan.working_intent, v_plan.working_link,
    v_plan.instant_utc, v_plan.display_timezone, v_plan.input_local, v_plan.auto_constraints);

  update public.post_schedule_plans set
    plan_revision = plan_revision + 1,
    approved_revision = v_post_revision,
    approved_media_revision = v_media_revision,
    approved_link_revision = v_link_revision,
    content = v_plan.working_content,
    ordered_assets = v_plan.working_assets,
    publication_intent = v_plan.working_intent,
    link_choice = v_plan.working_link,
    payload = v_payload,
    preview_digest = v_digest,
    lifecycle = 'scheduled',
    working_revision = null, working_content = null, working_assets = null,
    working_intent = null, working_link = null
   where id = p_plan_id;
  perform private.materialize_post_schedule_target(v_plan.post_id, v_plan.account_id, v_payload,
    p_user_id, p_workspace_id, p_project_id);

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'applyWorking', v_request_digest, jsonb_build_object('planId', p_plan_id));
  return jsonb_build_object('planId', p_plan_id, 'replayed', false);
end;
$$;
revoke all on function public.apply_post_schedule_working(uuid,uuid,uuid,uuid,integer,integer,text,timestamptz) from public, anon, authenticated;
grant execute on function public.apply_post_schedule_working(uuid,uuid,uuid,uuid,integer,integer,text,timestamptz) to service_role;

create function public.record_post_schedule_action(
  p_user_id uuid, p_action_id text, p_operation text, p_request_digest text, p_result jsonb
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_action public.post_schedule_actions%rowtype;
  v_inserted boolean;
begin
  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> p_request_digest or v_action.operation <> p_operation then
      raise exception 'schedule_action_conflict';
    end if;
    return false;
  end if;
  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, p_operation, p_request_digest, p_result)
  on conflict (user_id, action_id) do nothing
  returning true into v_inserted;
  if coalesce(v_inserted, false) then return true; end if;
  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if not found then raise exception 'schedule_action_conflict'; end if;
  if v_action.request_digest <> p_request_digest or v_action.operation <> p_operation then
    raise exception 'schedule_action_conflict';
  end if;
  return false;
end;
$$;
revoke all on function public.record_post_schedule_action(uuid,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.record_post_schedule_action(uuid,text,text,text,jsonb) to service_role;

create function public.claim_post_schedule_publish_now(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_plan_id uuid,
  p_expected_plan_revision integer, p_action_id text, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.post_schedule_plans%rowtype;
  v_post public.posts%rowtype;
  v_account public.social_accounts%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_claimed uuid;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'publishNow', 'projectId', p_project_id,
    'planId', p_plan_id, 'expectedPlanRevision', p_expected_plan_revision)::text);

  select * into v_plan from public.post_schedule_plans
   where id = p_plan_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text, 0));
  select * into v_post from public.posts where id = v_plan.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('planId', p_plan_id, 'postId', v_plan.post_id, 'replayed', true);
  end if;

  select * into v_plan from public.post_schedule_plans where id = p_plan_id for update;
  if v_plan.plan_revision <> p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.lifecycle not in ('scheduled', 'missed') then raise exception 'schedule_revision_conflict'; end if;
  perform private.assert_post_schedule_mutable(v_post);

  if not private.post_schedule_billing_ready(p_workspace_id, p_now) then
    raise exception 'schedule_billing_not_ready';
  end if;
  select * into v_account from public.social_accounts where id = v_plan.account_id;
  if not found or v_account.disconnected_at is not null or v_account.status = 'expired' then
    raise exception 'schedule_account_not_ready';
  end if;
  if exists (
    select 1 from public.post_image_refs r
    join public.post_image_assets i on i.id = r.asset_id
    where r.post_id = v_plan.post_id
      and (i.state <> 'ready' or i.user_id <> p_user_id or i.workspace_id <> p_workspace_id
        or i.project_id <> p_project_id)
  ) then raise exception 'schedule_asset_not_ready'; end if;

  update public.posts set status = 'publishing', claimed_at = p_now
   where id = v_plan.post_id and status = 'scheduled'
  returning id into v_claimed;
  if v_claimed is null then raise exception 'schedule_claimed'; end if;
  update public.post_targets set status = 'queued'
   where post_id = v_plan.post_id and status = 'queued';
  update public.post_schedule_plans set
    lifecycle = 'scheduled', instant_utc = p_now, plan_revision = plan_revision + 1
   where id = p_plan_id;

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'publishNow', v_request_digest,
      jsonb_build_object('planId', p_plan_id, 'postId', v_plan.post_id,
        'projectId', p_project_id, 'expectedPlanRevision', p_expected_plan_revision));
  return jsonb_build_object('planId', p_plan_id, 'postId', v_plan.post_id, 'replayed', false);
end;
$$;
revoke all on function public.claim_post_schedule_publish_now(uuid,uuid,uuid,uuid,integer,text,timestamptz) from public, anon, authenticated;
grant execute on function public.claim_post_schedule_publish_now(uuid,uuid,uuid,uuid,integer,text,timestamptz) to service_role;

create function public.claim_post_schedule_retry(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_plan_id uuid,
  p_expected_plan_revision integer, p_action_id text, p_remaining boolean, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.post_schedule_plans%rowtype;
  v_post public.posts%rowtype;
  v_target public.post_targets%rowtype;
  v_account public.social_accounts%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_partial boolean;
begin
  v_request_digest := md5(jsonb_build_object('operation', case when p_remaining then 'retryRemaining' else 'retry' end,
    'projectId', p_project_id, 'planId', p_plan_id,
    'expectedPlanRevision', p_expected_plan_revision)::text);

  select * into v_plan from public.post_schedule_plans
   where id = p_plan_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text, 0));
  select * into v_post from public.posts where id = v_plan.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('planId', p_plan_id, 'targetId', v_action.result->>'targetId', 'replayed', true);
  end if;

  select * into v_plan from public.post_schedule_plans where id = p_plan_id for update;
  if v_plan.plan_revision <> p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;

  select * into v_target from public.post_targets where post_id = v_plan.post_id
   order by created_at limit 1 for update;
  if not found then raise exception 'schedule_revision_conflict'; end if;
  if v_target.account_id <> v_plan.account_id then raise exception 'schedule_account_not_ready'; end if;
  if v_target.dispatch_state is not null or v_target.error_code = 'publish_outcome_unknown' then
    raise exception 'schedule_outcome_unknown';
  end if;
  v_partial := v_target.status = 'published' and v_target.error_code = 'first_comment_failed';
  if p_remaining then
    if not (v_partial or (private.post_schedule_safe_pre_dispatch(v_target)
      and coalesce(jsonb_array_length(v_target.segment_state), 0) > 0))
    then raise exception 'schedule_claimed'; end if;
  else
    if not private.post_schedule_safe_pre_dispatch(v_target) then raise exception 'schedule_claimed'; end if;
  end if;

  if not private.post_schedule_billing_ready(p_workspace_id, p_now) then
    raise exception 'schedule_billing_not_ready';
  end if;
  select * into v_account from public.social_accounts where id = v_plan.account_id;
  if not found or v_account.disconnected_at is not null or v_account.status = 'expired' then
    raise exception 'schedule_account_not_ready';
  end if;

  update public.posts set status = 'publishing', claimed_at = p_now where id = v_plan.post_id;
  update public.post_targets set status = 'publishing', error_code = null, error_message = null
   where id = v_target.id;

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, case when p_remaining then 'retryRemaining' else 'retry' end,
      v_request_digest, jsonb_build_object('planId', p_plan_id, 'targetId', v_target.id,
        'projectId', p_project_id, 'expectedPlanRevision', p_expected_plan_revision));
  return jsonb_build_object('planId', p_plan_id, 'targetId', v_target.id, 'replayed', false);
end;
$$;
revoke all on function public.claim_post_schedule_retry(uuid,uuid,uuid,uuid,integer,text,boolean,timestamptz) from public, anon, authenticated;
grant execute on function public.claim_post_schedule_retry(uuid,uuid,uuid,uuid,integer,text,boolean,timestamptz) to service_role;

create function public.guard_post_schedule_late_dispatch(p_post_id uuid, p_now timestamptz)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.post_schedule_plans%rowtype;
  v_attempted boolean;
  v_late interval := interval '15 minutes';
begin
  select * into v_plan from public.post_schedule_plans where post_id = p_post_id for update;
  if not found then return 'dispatch'; end if;
  if v_plan.lifecycle = 'canceled' then return 'hold'; end if;

  select exists (
    select 1 from public.post_targets t
     where t.post_id = p_post_id
       and (t.dispatch_state is not null
         or coalesce(jsonb_array_length(t.segment_state), 0) > 0
         or t.status = 'published')
  ) into v_attempted;
  if v_attempted then return 'dispatch'; end if;

  if v_plan.lifecycle = 'missed' then return 'hold'; end if;
  if p_now - v_plan.instant_utc <= v_late then return 'dispatch'; end if;

  update public.post_schedule_plans
     set lifecycle = 'missed', plan_revision = plan_revision + 1
   where id = v_plan.id and plan_revision = v_plan.plan_revision;
  if not found then return 'hold'; end if;
  update public.posts set status = 'scheduled', claimed_at = null where id = p_post_id;
  return 'missed';
end;
$$;
revoke all on function public.guard_post_schedule_late_dispatch(uuid,timestamptz) from public, anon, authenticated;
grant execute on function public.guard_post_schedule_late_dispatch(uuid,timestamptz) to service_role;

create or replace function public.claim_due_posts(p_now timestamptz) returns setof uuid
language plpgsql security definer set search_path = public as $$
declare
  v_stale constant interval := interval '10 minutes';
  v_late constant interval := interval '15 minutes';
  rec record;
begin
  update post_schedule_plans pl
     set lifecycle = 'missed', plan_revision = pl.plan_revision + 1
   where pl.lifecycle = 'scheduled'
     and pl.instant_utc < p_now - v_late
     and not exists (
       select 1 from post_targets t
        where t.post_id = pl.post_id
          and (t.dispatch_state is not null
            or coalesce(jsonb_array_length(t.segment_state), 0) > 0
            or t.status in ('publishing', 'published'))
     )
     and exists (select 1 from posts p where p.id = pl.post_id and p.status = 'scheduled');

  update post_targets t
     set status = 'failed',
         error_code = 'publish_outcome_unknown',
         error_message = 'The publication outcome is not confirmed. Do not resend this Post.'
   where t.status in ('publishing', 'queued')
     and t.dispatch_state is not null
     and t.updated_at < p_now - v_stale
     and exists (
       select 1 from posts p
        where p.id = t.post_id and p.status = 'publishing'
          and p.claimed_at < p_now - v_stale
     );

  update posts p
     set status = 'blocked'
   where p.status = 'scheduled'
     and p.scheduled_at <= p_now
     and not exists (
       select 1 from billing_account b
        where b.owner_id = (select owner_id from workspaces w where w.id = p.workspace_id)
          and (
            b.status in ('trialing','active')
            or (b.status = 'canceled' and b.current_period_end > p_now)
          )
     );

  for rec in
    select p.id
      from posts p
     where p.status = 'publishing'
       and p.claimed_at < p_now - v_stale
       and not exists (
         select 1 from post_targets t
          where t.post_id = p.id
            and t.status not in ('published','failed','skipped')
       )
  loop
    perform resolve_post_status(rec.id);
  end loop;

  for rec in
    select p.id
      from posts p
     where p.status = 'publishing'
       and p.claimed_at < p_now - v_stale
       and exists (
         select 1 from post_targets t
          where t.post_id = p.id
            and t.status not in ('published','failed','skipped')
       )
       and not exists (
         select 1 from billing_account b
          where b.owner_id = (select owner_id from workspaces w where w.id = p.workspace_id)
            and (
              b.status in ('trialing','active')
              or (b.status = 'canceled' and b.current_period_end > p_now)
            )
       )
  loop
    if post_partially_published(rec.id) then
      update post_targets
         set status = 'skipped', error_code = 'billing'
       where post_id = rec.id
         and status in ('queued','publishing');
      perform resolve_post_status(rec.id);
    else
      update post_targets
         set status = 'queued'
       where post_id = rec.id
         and status = 'publishing';
      update posts set status = 'blocked' where id = rec.id;
    end if;
  end loop;

  for rec in
    update posts p
       set status = 'publishing', claimed_at = p_now
     where p.id in (
       select cand.id
         from posts cand
         join workspaces w on w.id = cand.workspace_id
         join billing_account b on b.owner_id = w.owner_id
        where (
                (cand.status = 'scheduled' and cand.scheduled_at <= p_now)
                or (
                     cand.status = 'publishing'
                     and cand.claimed_at < p_now - v_stale
                     and exists (
                       select 1 from post_targets t
                        where t.post_id = cand.id
                          and t.status not in ('published','failed','skipped')
                     )
                   )
              )
          and (
                b.status in ('trialing','active')
                or (b.status = 'canceled' and b.current_period_end > p_now)
              )
          and not exists (
                select 1 from post_schedule_plans pl
                 where pl.post_id = cand.id and pl.lifecycle <> 'scheduled'
              )
        for update of cand skip locked
     )
    returning p.id
  loop
    update post_targets
       set status = 'queued'
     where post_id = rec.id
       and status = 'publishing'
       and updated_at < p_now - v_stale;
    return next rec.id;
  end loop;
  return;
end;
$$;
