begin;

create or replace function private.native_reply_bound_ids(p_posts uuid[]) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(id order by id), '{}'::uuid[]) from unnest(coalesce(p_posts, '{}'::uuid[])) id
  where private.native_reply_binding(id) is not null;
$$;

create or replace function private.native_reply_billing_locks(p_user uuid,p_workspace uuid,p_posts uuid[]) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if cardinality(private.native_reply_bound_ids(p_posts)) > 0 then
    perform private.native_reply_billing_locks(p_user,p_workspace);
  end if;
end;
$$;

create or replace function private.confirm_post_schedule_plan(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_preview_id uuid,
  p_digest text, p_action_id text, p_expected_plan_revision integer, p_now timestamptz, p_exclude_post_ids uuid[]
) returns jsonb language plpgsql set search_path = '' as $$
declare
  v_native_refusal text;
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
  perform private.native_reply_billing_locks(p_user_id,p_workspace_id,array[v_preview.post_id]);
  v_native_refusal:=private.native_reply_first_target(v_preview.post_id,v_preview.account_id);
  if v_native_refusal is not null then return jsonb_build_object('refused',v_native_refusal); end if;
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

create or replace function public.apply_post_schedule_working(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_plan_id uuid,
  p_expected_plan_revision integer, p_expected_post_revision integer, p_action_id text, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_native_refusal text;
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

  perform private.native_reply_billing_locks(p_user_id,p_workspace_id,array[v_plan.post_id]);
  v_native_refusal:=private.native_reply_first_target(v_plan.post_id,v_plan.account_id);
  if v_native_refusal is not null then return jsonb_build_object('refused',v_native_refusal); end if;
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

  if v_post.composer_parts is not null then
    return private.apply_composer_schedule_working(v_plan, v_post, v_account.language,
      p_user_id, p_workspace_id, p_project_id, p_action_id, v_request_digest);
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

create or replace function public.claim_post_schedule_publish_now(
 p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_plan_id uuid,
 p_expected_plan_revision integer,p_action_id text,p_now timestamptz
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_native_refusal text; v_plan public.post_schedule_plans; v_post public.posts; v_account public.social_accounts;
 v_action public.post_schedule_actions; v_request_digest text; v_claimed uuid;
begin
 v_request_digest:=md5(jsonb_build_object('operation','publishNow','projectId',p_project_id,
  'planId',p_plan_id,'expectedPlanRevision',p_expected_plan_revision)::text);
 select * into v_plan from public.post_schedule_plans where id=p_plan_id and user_id=p_user_id
  and workspace_id=p_workspace_id and project_id=p_project_id;
 if not found then raise exception 'schedule_not_found'; end if;
 perform private.native_reply_billing_locks(p_user_id,p_workspace_id,array[v_plan.post_id]); perform private.billing_permanent(p_user_id);
  v_native_refusal:=private.native_reply_first_target(v_plan.post_id,v_plan.account_id);
  if v_native_refusal is not null then return jsonb_build_object('refused',v_native_refusal); end if;
 perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text,0));
 select * into v_post from public.posts where id=v_plan.post_id for update;
 if not found then raise exception 'schedule_not_found'; end if;
 select * into v_action from public.post_schedule_actions where user_id=p_user_id and action_id=p_action_id;
 if found then
  if v_action.request_digest<>v_request_digest then raise exception 'schedule_action_conflict'; end if;
  return jsonb_build_object('planId',p_plan_id,'postId',v_plan.post_id,'replayed',true);
 end if;
 select * into v_plan from public.post_schedule_plans where id=p_plan_id for update;
 if v_plan.plan_revision<>p_expected_plan_revision or v_plan.lifecycle not in ('scheduled','missed')
  then raise exception 'schedule_revision_conflict'; end if;
 perform private.assert_post_schedule_mutable(v_post);
 select * into v_account from public.social_accounts where id=v_plan.account_id;
 if not found or v_account.disconnected_at is not null or v_account.status='expired' then raise exception 'schedule_account_not_ready'; end if;
 if exists(select 1 from public.post_image_refs r join public.post_image_assets i on i.id=r.asset_id
  where r.post_id=v_plan.post_id and (i.state<>'ready' or i.user_id<>p_user_id or i.workspace_id<>p_workspace_id or i.project_id<>p_project_id))
  then raise exception 'schedule_asset_not_ready'; end if;
 update public.posts set status='publishing',claimed_at=p_now where id=v_plan.post_id and status='scheduled' returning id into v_claimed;
 if v_claimed is null then raise exception 'schedule_claimed'; end if;
 update public.post_targets set status='queued' where post_id=v_plan.post_id and status='queued';
 update public.post_schedule_plans set lifecycle='scheduled',instant_utc=p_now,plan_revision=plan_revision+1 where id=p_plan_id;
 insert into public.post_schedule_actions(user_id,action_id,operation,request_digest,result)
  values(p_user_id,p_action_id,'publishNow',v_request_digest,jsonb_build_object('planId',p_plan_id,'postId',v_plan.post_id,
   'projectId',p_project_id,'expectedPlanRevision',p_expected_plan_revision));
 return jsonb_build_object('planId',p_plan_id,'postId',v_plan.post_id,'replayed',false);
end $$;

create or replace function public.settle_composer_entry_failure(
 p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_post_id uuid
) returns boolean language plpgsql security definer set search_path='' as $$
declare v_post public.posts; v_target public.post_targets;
begin
 perform private.native_reply_billing_locks(p_user_id,p_workspace_id,array[p_post_id]);
 perform private.native_reply_lock_post(p_post_id);
 if exists(select 1 from public.project_chat_turns where post_id=p_post_id and authored_by='user'
   and user_reply_idempotency_key is not null) then return false; end if;
 select * into v_post from public.posts where id=p_post_id and author_id=p_user_id
  and workspace_id=p_workspace_id and project_id=p_project_id for update;
 if not found or v_post.composer_parts is null or v_post.status not in ('publishing','done') then return false; end if;
 select * into v_target from public.post_targets where post_id=p_post_id order by created_at limit 1 for update;
 if not found or v_target.status not in ('failed','skipped') or v_target.dispatch_state is not null
  or coalesce(jsonb_array_length(v_target.segment_state),0)>0 or v_target.remote_post_id is not null
  or v_target.error_code in ('publish_outcome_unknown','native_quota_exhausted')
  or exists(select 1 from public.billing_native_dispatches d where d.target_id=v_target.id and d.state<>'closed')
  or exists(select 1 from public.billing_native_parts part join public.billing_native_dispatches d on d.id=part.dispatch_id
   where d.target_id=v_target.id and part.state in ('reserved','started'))
  then return false; end if;
 update public.post_schedule_plans set lifecycle='canceled',plan_revision=plan_revision+1 where post_id=p_post_id and lifecycle<>'canceled';
 delete from public.post_targets where id=v_target.id;
 delete from public.composer_publish_previews where post_id=p_post_id;
 update public.posts set status='draft',scheduled_at=null,claimed_at=null,updated_at=now(),
  composer_last_error=coalesce(nullif(btrim(v_target.error_message),''),v_target.error_code,'publish_failed') where id=p_post_id;
 return true;
end $$;

create or replace function public.confirm_composer_schedule_batch(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_items jsonb, p_action_id text, p_now timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_item jsonb; v_index bigint; v_result jsonb; v_posts uuid[];
  v_preview public.post_schedule_previews; v_refusal text;
  v_plans jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'schedule_not_found'; end if;
  select array_agg(v.post_id) into v_posts from public.post_schedule_previews v
    join jsonb_array_elements(p_items) item on v.id=(item->>'previewId')::uuid
    where v.user_id=p_user_id and v.workspace_id=p_workspace_id and v.project_id=p_project_id;
  perform private.native_reply_billing_locks(p_user_id,p_workspace_id,v_posts);
  perform private.native_reply_lock_cards(v_posts);
  for v_item in select value from jsonb_array_elements(p_items) loop
    select * into v_preview from public.post_schedule_previews where id=(v_item->>'previewId')::uuid
      and user_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id;
    if not found then raise exception 'schedule_not_found'; end if;
    v_refusal:=private.native_reply_first_target(v_preview.post_id,v_preview.account_id);
    if v_refusal is not null then return jsonb_build_object('refused',v_refusal); end if;
  end loop;
  for v_item, v_index in select value, ordinality from jsonb_array_elements(p_items) with ordinality loop
    v_result := public.confirm_post_schedule_plan(p_user_id, p_workspace_id, p_project_id,
      (v_item->>'previewId')::uuid, v_item->>'digest', p_action_id || ':' || v_index,
      (v_item->>'expectedPlanRevision')::integer, p_now);
    v_plans := v_plans || jsonb_build_array(v_result->>'planId');
  end loop;
  return jsonb_build_object('planIds', v_plans);
end;
$$;

create or replace function public.put_queue_schedule(
  p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_account_id uuid,
  p_rows jsonb,p_time_zone text,p_expected_revision integer,p_fingerprint jsonb,p_assignments jsonb,p_now timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_schedule public.queue_schedules%rowtype;
  v_eligible uuid[] := '{}'::uuid[];
  v_supplied uuid[]; v_posts uuid[]; v_refusal text;
  v_native_decided uuid[]; v_native_now uuid[];
  v_item jsonb;
  v_post public.posts%rowtype;
  v_preview public.post_schedule_previews%rowtype;
  v_instant timestamptz;
  v_constraints jsonb;
  v_moved jsonb := '[]'::jsonb;
  v_rows jsonb;
  v_reflow boolean;
  v_started timestamptz := clock_timestamp();
  v_validated timestamptz; v_snapshotted timestamptz; v_locked timestamptz;
begin
  perform private.validate_queue_schedule(p_rows,p_time_zone);
  v_validated := clock_timestamp();
  perform public.read_queue_account_snapshot(p_user_id,p_workspace_id,p_project_id,p_account_id);
  v_snapshotted := clock_timestamp();
  if exists(select 1 from jsonb_array_elements(p_assignments) item
    where not exists(select 1 from public.posts p where p.id=(item->>'id')::uuid
      and p.author_id=p_user_id and p.workspace_id=p_workspace_id and p.project_id=p_project_id))
    then raise exception 'queue_reflow_stale'; end if;
  select array_agg(id) into v_posts from (
    select pl.post_id as id from public.post_schedule_plans pl where pl.account_id=p_account_id and pl.lifecycle<>'canceled'
    union select (item->>'id')::uuid from jsonb_array_elements(p_assignments) item
  ) candidates;
  v_native_decided := private.native_reply_bound_ids(v_posts);
  perform private.native_reply_billing_locks(p_user_id,p_workspace_id,v_posts);
  perform private.native_reply_lock_cards(v_posts);
  for v_item in select value from jsonb_array_elements(p_assignments) loop
    v_refusal:=private.native_reply_first_target((v_item->>'id')::uuid,p_account_id);
    if v_refusal is not null then return jsonb_build_object('refused',v_refusal,'timings',jsonb_build_object(
      'validate',round(extract(epoch from (v_validated-v_started))*1000,3),
      'snapshot',round(extract(epoch from (v_snapshotted-v_validated))*1000,3),
      'locks',round(extract(epoch from (clock_timestamp()-v_snapshotted))*1000,3),
      'write',0)); end if;
  end loop;
  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text,0));
  select array_agg(id) into v_posts from (
    select pl.post_id as id from public.post_schedule_plans pl where pl.account_id=p_account_id and pl.lifecycle<>'canceled'
    union select (item->>'id')::uuid from jsonb_array_elements(p_assignments) item
  ) candidates;
  v_native_now := private.native_reply_bound_ids(v_posts);
  if not (v_native_now <@ v_native_decided) then raise exception 'queue_reflow_stale'; end if;
  select * into v_schedule from public.queue_schedules where user_id=p_user_id and workspace_id=p_workspace_id
    and project_id=p_project_id and account_id=p_account_id for update;
  if coalesce(v_schedule.revision,0) <> p_expected_revision then raise exception 'schedule_revision_conflict'; end if;
  select coalesce(jsonb_agg(r.value order by r.value->>'time'),'[]'::jsonb) into v_rows
    from jsonb_array_elements(p_rows) r where exists (select 1 from jsonb_array_elements(r.value->'days') d where d.value='true'::jsonb);
  v_reflow := v_schedule.revision is not null and v_schedule.rows <> v_rows and jsonb_array_length(v_rows) > 0;
  if v_reflow then
    perform p.id from public.posts p join public.post_schedule_plans pl on pl.post_id=p.id
      where pl.account_id=p_account_id and pl.lifecycle<>'canceled' order by p.id for update of p;
    v_native_now := private.native_reply_bound_ids(array(
      select pl.post_id from public.post_schedule_plans pl where pl.account_id=p_account_id and pl.lifecycle<>'canceled'));
    if not (v_native_now <@ v_native_decided) then raise exception 'queue_reflow_stale'; end if;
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
  v_locked := clock_timestamp();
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
  return jsonb_build_object('schedule',jsonb_build_object('rows',v_schedule.rows,'timeZone',v_schedule.time_zone,'revision',v_schedule.revision),'moved',v_moved,
    'timings',jsonb_build_object(
      'validate',round(extract(epoch from (v_validated-v_started))*1000,3),
      'snapshot',round(extract(epoch from (v_snapshotted-v_validated))*1000,3),
      'locks',round(extract(epoch from (v_locked-v_snapshotted))*1000,3),
      'write',round(extract(epoch from (clock_timestamp()-v_locked))*1000,3)));
end;
$$;

do $$
declare item record;
begin
  for item in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.proname like 'native_reply_%' loop
    execute format('alter function %s owner to postgres', item.signature);
    execute format('revoke all on function %s from public,anon,authenticated,service_role', item.signature);
  end loop;
end;
$$;
commit;
