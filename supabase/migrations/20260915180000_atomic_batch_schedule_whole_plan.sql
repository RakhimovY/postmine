
create function public.check_composer_batch_schedule_readiness(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_group_id uuid, p_slot_ids uuid[]
) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  v_slot public.composer_batch_slots%rowtype;
  v_post public.posts%rowtype;
  v_slot_id uuid;
  v_project_url text;
begin
  if not exists (
    select 1 from public.workspace_members
     where workspace_id = p_workspace_id and user_id = p_user_id
  ) then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

  select nullif(btrim(project.url), '') into v_project_url from public.projects project
   where project.id = p_project_id and project.workspace_id = p_workspace_id;

  foreach v_slot_id in array coalesce(p_slot_ids, '{}'::uuid[]) loop
    select * into v_slot from public.composer_batch_slots
     where id = v_slot_id and collection_id = p_group_id and user_id = p_user_id
       and workspace_id = p_workspace_id and project_id = p_project_id;
    if not found then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

    select * into v_post from public.posts
     where id = v_slot.post_id and author_id = p_user_id and workspace_id = p_workspace_id
       and project_id = p_project_id;
    if not found then
      perform private.batch_schedule_reject('not_eligible', v_slot_id,
        jsonb_build_object('reason', 'post_unavailable'));
    end if;

    if btrim(coalesce(v_post.source_text, '')) = '' then raise exception 'schedule_asset_not_ready'; end if;
    if v_post.product_link_included and v_project_url is null then
      raise exception 'schedule_link_unavailable';
    end if;
    perform private.post_schedule_assets(v_slot.post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision);

    if exists (
      select 1 from public.post_schedule_plans
       where post_id = v_slot.post_id and lifecycle <> 'canceled'
    ) then perform private.batch_schedule_reject('conflict', v_slot_id, null); end if;
  end loop;
end;
$$;
revoke all on function public.check_composer_batch_schedule_readiness(uuid,uuid,uuid,uuid,uuid[]) from public, anon, authenticated;
grant execute on function public.check_composer_batch_schedule_readiness(uuid,uuid,uuid,uuid,uuid[]) to service_role;

create or replace function public.confirm_composer_batch_schedule(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_group_id uuid,
  p_action_id text, p_proposals jsonb, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_account public.social_accounts%rowtype;
  v_slot public.composer_batch_slots%rowtype;
  v_post public.posts%rowtype;
  v_plan public.post_schedule_plans%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_proposal jsonb;
  v_other jsonb;
  v_slot_id uuid;
  v_post_id uuid;
  v_instant timestamptz;
  v_time_zone text;
  v_gap integer := private.batch_schedule_gap_seconds();
  v_post_ids uuid[] := '{}';
  v_expected uuid[];
  v_payload_slots uuid[];
  v_blocking public.composer_batch_slots%rowtype;
  v_mismatch uuid;
  v_index integer;
  v_project_url text;
  v_link jsonb;
  v_intent jsonb;
  v_assets jsonb;
  v_public_assets jsonb;
  v_payload jsonb;
  v_content text;
  v_plan_id uuid;
  v_scheduled jsonb := '[]'::jsonb;
  v_result jsonb;
begin
  if not exists (
    select 1 from public.workspace_members
     where workspace_id = p_workspace_id and user_id = p_user_id
  ) then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

  if not exists (
    select 1 from public.composer_batch_collections
     where id = p_group_id and user_id = p_user_id and workspace_id = p_workspace_id
       and project_id = p_project_id
  ) then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

  if p_proposals is null or jsonb_typeof(p_proposals) <> 'array' or jsonb_array_length(p_proposals) = 0 then
    perform private.batch_schedule_reject('conflict', null, null);
  end if;

  v_request_digest := md5(jsonb_build_object(
    'operation', 'batchConfirm', 'projectId', p_project_id, 'groupId', p_group_id,
    'proposals', p_proposals
  )::text);
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_action_id, 0));
  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then
      perform private.batch_schedule_reject('conflict', (p_proposals->0->>'slotId')::uuid, null);
    end if;
    return v_action.result;
  end if;

  select * into v_account from public.social_accounts
   where workspace_id = p_workspace_id and platform = 'x' and disconnected_at is null
     and status <> 'expired'
   order by created_at limit 1;
  if not found then raise exception 'schedule_account_not_ready'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_account.id::text, 0));

  select * into v_blocking from public.composer_batch_slots
   where collection_id = p_group_id and generation_status in ('pending', 'writing', 'failed')
   order by ordinal limit 1;
  if found then
    perform private.batch_schedule_reject('not_eligible', v_blocking.id, jsonb_build_object(
      'reason', case when v_blocking.generation_status = 'failed'
        then 'generation_failed' else 'generation_pending' end));
  end if;

  select coalesce(array_agg(s.id order by s.ordinal), '{}'::uuid[]) into v_expected
    from public.composer_batch_slots s
    join public.posts p on p.id = s.post_id
   where s.collection_id = p_group_id
     and s.generation_status = 'ready'
     and p.author_id = p_user_id and p.workspace_id = p_workspace_id and p.project_id = p_project_id
     and p.status = 'draft';

  select coalesce(array_agg((t.value->>'slotId')::uuid order by t.ordinality), '{}'::uuid[])
    into v_payload_slots
    from jsonb_array_elements(p_proposals) with ordinality as t(value, ordinality);

  for v_index in 1..greatest(coalesce(cardinality(v_expected), 0), coalesce(cardinality(v_payload_slots), 0)) loop
    if v_payload_slots[v_index] is distinct from v_expected[v_index] then
      v_mismatch := coalesce(v_payload_slots[v_index], v_expected[v_index]);
      exit;
    end if;
  end loop;
  if v_mismatch is not null then perform private.batch_schedule_reject('conflict', v_mismatch, null); end if;

  for v_proposal in select value from jsonb_array_elements(p_proposals) loop
    v_slot_id := (v_proposal->>'slotId')::uuid;
    v_post_id := (v_proposal->>'postId')::uuid;
    v_instant := (v_proposal->>'proposedAtUtc')::timestamptz;
    v_time_zone := v_proposal->>'timeZone';

    select * into v_slot from public.composer_batch_slots
     where id = v_slot_id and collection_id = p_group_id and user_id = p_user_id
       and workspace_id = p_workspace_id and project_id = p_project_id
     for update;
    if not found then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

    if v_slot.generation_status <> 'ready' then
      perform private.batch_schedule_reject('not_eligible', v_slot_id, jsonb_build_object(
        'reason', case v_slot.generation_status
          when 'failed' then 'generation_failed'
          when 'skipped' then 'slot_skipped'
          else 'generation_pending' end));
    end if;
    if v_slot.post_id is distinct from v_post_id then
      perform private.batch_schedule_reject('conflict', v_slot_id, null);
    end if;

    select * into v_post from public.posts where id = v_post_id for update;
    if not found then
      perform private.batch_schedule_reject('not_eligible', v_slot_id,
        jsonb_build_object('reason', 'post_unavailable'));
    end if;
    if v_post.author_id <> p_user_id or v_post.workspace_id <> p_workspace_id
      or v_post.project_id <> p_project_id
    then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

    if private.batch_composite_revision(v_post) is distinct from (v_proposal->>'compositeRevision') then
      perform private.batch_schedule_reject('stale_revision', v_slot_id, jsonb_build_object(
        'current', private.batch_composite_revision(v_post)));
    end if;

    if v_post.status <> 'draft' then
      perform private.batch_schedule_reject('not_eligible', v_slot_id, jsonb_build_object(
        'reason', case when v_post.status in ('scheduled', 'publishing', 'done')
          then 'already_settled' else 'post_not_draft' end));
    end if;

    begin
      perform private.assert_post_schedule_mutable(v_post);
    exception when sqlstate 'P0001' then
      perform private.batch_schedule_reject('conflict', v_slot_id, null);
    end;

    select * into v_plan from public.post_schedule_plans where post_id = v_post_id for update;
    if found and v_plan.lifecycle <> 'canceled' then
      perform private.batch_schedule_reject('conflict', v_slot_id, null);
    end if;

    if v_instant <= p_now then perform private.batch_schedule_reject('conflict', v_slot_id, null); end if;

    if v_time_zone is null
      or not exists (select 1 from pg_catalog.pg_timezone_names where name = v_time_zone)
    then perform private.batch_schedule_reject('conflict', v_slot_id, null); end if;

    if btrim(coalesce(v_post.source_text, '')) = '' then
      raise exception 'schedule_asset_not_ready';
    end if;

    perform private.post_schedule_assets(v_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision);

    v_post_ids := v_post_ids || v_post_id;
  end loop;

  for v_proposal in select value from jsonb_array_elements(p_proposals) loop
    v_slot_id := (v_proposal->>'slotId')::uuid;
    v_instant := (v_proposal->>'proposedAtUtc')::timestamptz;

    for v_other in select value from jsonb_array_elements(p_proposals) loop
      if (v_other->>'slotId')::uuid <> v_slot_id
        and abs(extract(epoch from (v_instant - (v_other->>'proposedAtUtc')::timestamptz))) < v_gap
      then perform private.batch_schedule_reject('conflict', v_slot_id, null); end if;
    end loop;

    if exists (
      select 1 from public.post_schedule_plans pl
       where pl.account_id = v_account.id
         and pl.lifecycle <> 'canceled'
         and not (pl.post_id = any (v_post_ids))
         and abs(extract(epoch from (pl.instant_utc - v_instant))) < v_gap
    ) then perform private.batch_schedule_reject('conflict', v_slot_id, null); end if;
  end loop;

  select nullif(btrim(project.url), '') into v_project_url from public.projects project
   where project.id = p_project_id and project.workspace_id = p_workspace_id;

  for v_proposal in select value from jsonb_array_elements(p_proposals) loop
    v_slot_id := (v_proposal->>'slotId')::uuid;
    v_post_id := (v_proposal->>'postId')::uuid;
    v_instant := (v_proposal->>'proposedAtUtc')::timestamptz;
    v_time_zone := v_proposal->>'timeZone';

    select * into v_post from public.posts where id = v_post_id;
    v_content := coalesce(v_post.source_text, '');

    if v_post.product_link_included then
      if v_project_url is null then raise exception 'schedule_link_unavailable'; end if;
      v_link := jsonb_build_object('kind', 'reply', 'url', v_project_url);
    else
      v_link := jsonb_build_object('kind', 'none');
    end if;
    v_intent := coalesce(v_post.publication_intent, jsonb_build_object('kind', 'standalone'));

    v_assets := private.post_schedule_assets(v_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision);
    v_public_assets := private.post_schedule_public_assets(v_assets);
    v_payload := private.post_schedule_payload(v_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision, v_content, v_account.language, v_link, v_intent, v_assets);

    insert into public.post_schedule_plans(
      post_id, user_id, workspace_id, project_id, account_id, approved_revision,
      approved_media_revision, approved_link_revision, instant_utc, display_timezone,
      input_local, auto_constraints, content, ordered_assets, publication_intent, link_choice,
      payload, preview_digest
    ) values (
      v_post_id, p_user_id, p_workspace_id, p_project_id, v_account.id,
      coalesce(v_post.draft_revision, 0), v_post.media_revision, v_post.product_link_revision,
      v_instant, v_time_zone,
      null, null,
      v_content, v_public_assets, v_intent, v_link, v_payload,
      private.post_schedule_digest('batch', v_post_id, coalesce(v_post.draft_revision, 0),
        v_post.media_revision, v_post.product_link_revision, null, v_account.id, v_content,
        v_public_assets, v_intent, v_link, v_instant, v_time_zone, null, null)
    ) returning id into v_plan_id;

    update public.posts set status = 'scheduled', scheduled_at = v_instant, claimed_at = null
     where id = v_post_id;
    perform private.materialize_post_schedule_target(v_post_id, v_account.id, v_payload,
      p_user_id, p_workspace_id, p_project_id);

    v_scheduled := v_scheduled || jsonb_build_array(jsonb_build_object(
      'slotId', v_slot_id, 'postId', v_post_id,
      'scheduledAtUtc', to_char(v_instant at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ));
  end loop;

  v_result := jsonb_build_object('ok', true, 'actionId', p_action_id, 'scheduled', v_scheduled);
  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'batchConfirm', v_request_digest, v_result);
  return v_result;
end;
$$;
revoke all on function public.confirm_composer_batch_schedule(uuid,uuid,uuid,uuid,text,jsonb,timestamptz) from public, anon, authenticated;
grant execute on function public.confirm_composer_batch_schedule(uuid,uuid,uuid,uuid,text,jsonb,timestamptz) to service_role;
