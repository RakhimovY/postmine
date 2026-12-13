
drop function public.commit_composer_generation(uuid,uuid,uuid,uuid,text,integer,uuid,text,text,uuid,integer,text,text,timestamptz);
create or replace function public.commit_composer_generation(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_request_id text,
  p_attempt_number integer,
  p_lease_token uuid,
  p_turn_content text,
  p_mode text,
  p_expected_draft_turn_id uuid,
  p_expected_revision integer,
  p_draft_content text,
  p_content_hash text,
  p_now timestamptz,
  p_image_revision integer default null,
  p_image_ids uuid[] default null
) returns table(outcome text, turn_id uuid, revision integer, content text)
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_attempt public.composer_generation_attempts%rowtype;
  v_turn_id uuid;
  v_post_id uuid;
  v_post public.posts%rowtype;
  v_lineage_ids uuid[];
  v_legacy_post_ids uuid[];
  v_existing_content text;
  v_parent_revision integer;
  v_revision integer;
  v_credit_result jsonb;
  v_credit_request_id uuid;
  v_credit_status text;
  v_contributing_count integer;
  v_input_usage_count integer;
  v_output_usage_count integer;
  v_image_id uuid;
  v_image_ordinal integer;
  v_image_revision integer;
  v_remaining_images jsonb;
begin
  if btrim(coalesce(p_request_id, '')) = '' or length(p_request_id) > 128 then
    raise exception 'invalid_request_id';
  end if;
  if btrim(coalesce(p_turn_content, '')) = '' then raise exception 'empty_assistant_turn'; end if;
  if p_now is null then raise exception 'invalid_completion_time'; end if;
  if p_mode not in ('no_draft', 'create', 'update') then raise exception 'invalid_draft_mode'; end if;
  if p_mode = 'no_draft' and (
    p_expected_draft_turn_id is not null
    or p_expected_revision is not null
    or p_draft_content is not null
    or p_content_hash is not null
  ) then
    raise exception 'invalid_no_draft_boundary';
  end if;
  if p_mode = 'create' and (
    p_expected_draft_turn_id is not null
    or p_expected_revision <> -1
    or btrim(coalesce(p_draft_content, '')) = ''
    or p_content_hash !~ '^[0-9a-f]{64}$'
  ) then
    raise exception 'invalid_create_boundary';
  end if;
  if p_mode = 'update' and (
    p_expected_draft_turn_id is null
    or p_expected_revision is null
    or p_expected_revision < 0
    or btrim(coalesce(p_draft_content, '')) = ''
    or p_content_hash !~ '^[0-9a-f]{64}$'
  ) then
    raise exception 'invalid_update_boundary';
  end if;

  perform 1
  from public.projects p
  join public.workspace_members wm on wm.workspace_id = p.workspace_id
  where p.id = p_project_id
    and p.workspace_id = p_workspace_id
    and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  perform public.ensure_composer_conversation(p_user_id, p_workspace_id, p_project_id, p_conversation_id);
  if exists (select 1 from public.composer_conversations c where c.id = p_conversation_id
    and p_request_id = any(c.retired_first_request_ids)) then raise exception 'draft_identity_changed'; end if;
  if not exists (select 1 from public.project_chat_turns t where t.user_id = p_user_id
    and t.workspace_id = p_workspace_id and t.project_id = p_project_id and t.conversation_id = p_conversation_id
    and t.idempotency_key = p_request_id and t.role = 'user') then raise exception 'conversation_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_request_id, 0));

  select t.id, t.content
  into v_turn_id, v_existing_content
  from public.project_chat_turns t
  where t.user_id = p_user_id
    and t.idempotency_key = p_request_id
    and t.role = 'assistant';
  if found then
    if not exists (select 1 from public.project_chat_turns t where t.id = v_turn_id
      and t.workspace_id = p_workspace_id and t.project_id = p_project_id and t.conversation_id = p_conversation_id) then
      raise exception 'conversation_not_found';
    end if;
    update public.composer_conversations c
    set promoted_at = p_now, committed_request_id = p_request_id, updated_at = p_now
    where c.id = p_conversation_id and c.user_id = p_user_id and c.project_id = p_project_id
      and c.workspace_id = p_workspace_id and c.promoted_at is null;
    return query
    select 'duplicate'::text, v_turn_id, t.draft_revision, v_existing_content
    from public.project_chat_turns t
    where t.id = v_turn_id;
    return;
  end if;

  select a.*
  into v_attempt
  from public.composer_generation_attempts a
  where a.user_id = p_user_id
    and a.request_id = p_request_id
    and a.attempt_number = p_attempt_number
  for update;
  if not found or v_attempt.status <> 'active' or v_attempt.lease_token <> p_lease_token then
    raise exception 'attempt_not_owned';
  end if;

  select c.image_revision into v_image_revision from public.composer_conversations c where c.id=p_conversation_id;
  if p_mode <> 'no_draft' and (p_image_ids is not null or exists(select 1 from public.post_image_refs where conversation_id=p_conversation_id))
    and v_image_revision is distinct from p_image_revision then raise exception 'image_snapshot_changed'; end if;
  if cardinality(p_image_ids)>4 or cardinality(p_image_ids)<>(select count(distinct i) from unnest(p_image_ids) i) then raise exception 'image_limit'; end if;

  if p_mode = 'create' then
    v_revision := 0;
  elsif p_mode = 'update' then
    select t.draft_revision
    into v_parent_revision
    from public.project_chat_turns t
    where t.id = p_expected_draft_turn_id
      and t.user_id = p_user_id
      and t.workspace_id = p_workspace_id
      and t.project_id = p_project_id
      and t.conversation_id = p_conversation_id
      and t.role = 'assistant'
    for update;
    if not found or v_parent_revision is distinct from p_expected_revision then
      raise exception 'draft_snapshot_changed';
    end if;
    v_revision := p_expected_revision + 1;
  else
    v_revision := null;
  end if;

  if p_mode = 'update' then
    select t.post_id into v_post_id from public.project_chat_turns t where t.id = p_expected_draft_turn_id;
    if v_post_id is null then
      with recursive lineage as (
        select t.id, t.draft_parent_turn_id from public.project_chat_turns t
        where t.id = p_expected_draft_turn_id and t.user_id = p_user_id
          and t.workspace_id = p_workspace_id and t.project_id = p_project_id
          and t.conversation_id = p_conversation_id and t.role = 'assistant'
        union
        select t.id, t.draft_parent_turn_id from public.project_chat_turns t
        join lineage l on t.id = l.draft_parent_turn_id
        where t.user_id = p_user_id and t.workspace_id = p_workspace_id
          and t.project_id = p_project_id and t.conversation_id = p_conversation_id
          and t.role = 'assistant'
      ) select array_agg(id) into v_lineage_ids from lineage;
      select array_agg(distinct p.id) into v_legacy_post_ids from public.posts p
      where p.author_id = p_user_id and p.workspace_id = p_workspace_id and p.project_id = p_project_id
        and (p.source_chat_turn_id = any(v_lineage_ids) or p.id in (
          select t.post_id from public.project_chat_turns t where t.id = any(v_lineage_ids)
        ));
      if coalesce(cardinality(v_legacy_post_ids), 0) > 1 then raise exception 'draft_snapshot_changed'; end if;
      v_post_id := v_legacy_post_ids[1];
      if v_post_id is null then
        insert into public.posts(workspace_id, project_id, author_id, conversation_id,
          source_chat_turn_id, source_text, content_hash, draft_revision)
        values(p_workspace_id, p_project_id, p_user_id, p_conversation_id,
          p_expected_draft_turn_id, p_draft_content, p_content_hash, p_expected_revision)
        returning id into v_post_id;
      else
        update public.posts p set conversation_id = p_conversation_id,
          source_chat_turn_id = p_expected_draft_turn_id, draft_revision = p_expected_revision
        where p.id = v_post_id and p.status = 'draft'
          and (p.conversation_id is null or p.conversation_id = p_conversation_id)
          and p.source_chat_turn_id = any(v_lineage_ids);
        if not found and not exists (
          select 1 from public.posts p where p.id = v_post_id
            and p.status in ('done', 'publishing')
            and (p.conversation_id is null or p.conversation_id = p_conversation_id)
            and p.source_chat_turn_id = p_expected_draft_turn_id
            and p.draft_revision = p_expected_revision
        ) then raise exception 'draft_snapshot_changed'; end if;
      end if;
      update public.project_chat_turns t set post_id = v_post_id
      where t.id = any(v_lineage_ids) and t.post_id is null;
    end if;
    select * into v_post from public.posts where id = v_post_id and author_id = p_user_id
      and workspace_id = p_workspace_id and project_id = p_project_id
      and (conversation_id = p_conversation_id or (conversation_id is null and id = any(v_legacy_post_ids))) for update;
    if not found or v_post.source_chat_turn_id is distinct from p_expected_draft_turn_id
      or v_post.draft_revision is distinct from p_expected_revision
      or v_post.status not in ('draft', 'done', 'publishing') then
      raise exception 'draft_snapshot_changed';
    end if;
    if v_post.status in ('done', 'publishing') then
      v_post_id := null;
    end if;
  end if;
  if p_mode = 'create' or (p_mode = 'update' and v_post_id is null) then
    insert into public.posts(workspace_id, project_id, author_id, conversation_id, source_text, content_hash, draft_revision)
      values(p_workspace_id, p_project_id, p_user_id, p_conversation_id, p_draft_content, p_content_hash, v_revision)
      returning id into v_post_id;
  end if;

  insert into public.project_chat_turns (
    project_id,
    workspace_id,
    user_id,
    conversation_id,
    pinned_card_id,
    role,
    content,
    source_text,
    idempotency_key,
    draft_revision,
    draft_parent_turn_id,
    draft_content_hash,
    post_id
  ) values (
    p_project_id,
    p_workspace_id,
    p_user_id,
    p_conversation_id,
    null,
    'assistant',
    p_turn_content,
    null,
    p_request_id,
    v_revision,
    case when p_mode = 'update' then p_expected_draft_turn_id else null end,
    p_content_hash,
    v_post_id
  ) returning id into v_turn_id;

  if v_post_id is not null then
    if p_mode='update' and v_post.id is not null and v_post.id<>v_post_id then
      insert into public.post_image_refs(asset_id,post_id,ordinal,alt)
        select asset_id,v_post_id,ordinal,alt from public.post_image_refs where post_id=v_post.id order by ordinal;
    end if;
    select count(*) into v_image_ordinal from public.post_image_refs where post_id=v_post_id;
    for v_image_id in select r.asset_id from public.post_image_refs r
      where r.conversation_id=p_conversation_id and (p_mode='create' or r.asset_id=any(p_image_ids)) order by r.ordinal loop
      perform 1 from public.post_image_assets a where a.id=v_image_id and a.user_id=p_user_id
        and a.workspace_id=p_workspace_id and a.project_id=p_project_id and a.state<>'cancelled' for update;
      if not found then raise exception 'image_not_found'; end if;
      if p_mode='update' and not exists(select 1 from public.post_image_assets where id=v_image_id and state='ready') then raise exception 'image_not_ready'; end if;
      if not exists(select 1 from public.post_image_refs where post_id=v_post_id and asset_id=v_image_id) then
        if v_image_ordinal>=4 then raise exception 'image_limit'; end if;
        insert into public.post_image_refs(asset_id,post_id,ordinal,alt)
          select asset_id,v_post_id,v_image_ordinal,alt from public.post_image_refs where conversation_id=p_conversation_id and asset_id=v_image_id;
        v_image_ordinal:=v_image_ordinal+1;
      end if;
      delete from public.post_image_refs where conversation_id=p_conversation_id and asset_id=v_image_id;
    end loop;
    select jsonb_agg(jsonb_build_object('assetId',asset_id,'alt',alt) order by ordinal) into v_remaining_images
      from public.post_image_refs where conversation_id=p_conversation_id;
    if v_remaining_images is not null then
      delete from public.post_image_refs where conversation_id=p_conversation_id;
      insert into public.post_image_refs(asset_id,conversation_id,ordinal,alt)
        select (item->>'assetId')::uuid,p_conversation_id,(position-1)::integer,item->>'alt'
          from jsonb_array_elements(v_remaining_images) with ordinality as remaining(item,position);
    end if;
    if exists(select 1 from unnest(p_image_ids) i where not exists(select 1 from public.post_image_refs r where r.post_id=v_post_id and r.asset_id=i)) then raise exception 'image_not_found'; end if;
    update public.posts set media_revision=media_revision+1 where id=v_post_id;
    update public.composer_conversations set image_revision=image_revision+1 where id=p_conversation_id;
    update public.posts set source_chat_turn_id = v_turn_id, source_text = p_draft_content,
      content_hash = p_content_hash, draft_revision = v_revision, updated_at = p_now where id = v_post_id;
  end if;
  update public.composer_conversations c set promoted_at = coalesce(promoted_at, p_now), updated_at = p_now, committed_request_id = p_request_id,
    input_state = input_state || jsonb_build_object(
      'draft', case when btrim(coalesce(input_state->>'draft', '')) = (
        select t.content from public.project_chat_turns t where t.user_id = p_user_id
          and t.idempotency_key = p_request_id and t.role = 'user'
      ) then '' else coalesce(input_state->>'draft', '') end,
      'pendingAttachments', coalesce((select jsonb_agg(a) from jsonb_array_elements(coalesce(input_state->'pendingAttachments', '[]')) a
        where not exists (select 1 from public.composer_turn_attachments sent join public.project_chat_turns t on t.id = sent.turn_id
          where t.user_id = p_user_id and t.idempotency_key = p_request_id and t.role = 'user'
            and sent.kind = a->>'kind' and sent.ref = a->>'ref')), '[]'::jsonb),
      'requestId', null,
      'selectedPost', case when v_post_id is null then input_state->'selectedPost'
        else jsonb_build_object('postId', v_post_id, 'revision', v_revision) end),
    input_revision = input_revision + 1
    where c.id = p_conversation_id and c.user_id = p_user_id
      and c.workspace_id = p_workspace_id and c.project_id = p_project_id;

  update public.composer_generation_attempts
  set status = 'completed', assistant_turn_id = v_turn_id, updated_at = p_now
  where user_id = p_user_id
    and request_id = p_request_id
    and attempt_number = p_attempt_number
    and status = 'active'
    and lease_token = p_lease_token;
  if not found then raise exception 'attempt_completion_lost'; end if;

  select r.id, r.status
  into v_credit_request_id, v_credit_status
  from public.ai_credit_requests r
  where r.account_id = p_user_id and r.request_id = p_request_id;
  if found then
    if v_credit_status = 'reserved' then
      select
        count(*) filter (where c.contributes),
        count(*) filter (where c.contributes and c.usage_kind = 'input_tokens'),
        count(*) filter (where c.contributes and c.usage_kind = 'output_tokens')
      into v_contributing_count, v_input_usage_count, v_output_usage_count
      from public.ai_provider_calls c
      where c.request_record_id = v_credit_request_id
        and c.attempt = p_attempt_number;
      if v_contributing_count <> 2
        or v_input_usage_count <> 1
        or v_output_usage_count <> 1
      then
        perform private.ai_open_reconciliation_incident(
          p_user_id,
          v_credit_request_id,
          null,
          'ambiguous_usage',
          jsonb_build_object(
            'source', 'composer_usage_pair',
            'attempt', p_attempt_number,
            'contributingCount', v_contributing_count,
            'inputUsageCount', v_input_usage_count,
            'outputUsageCount', v_output_usage_count
          )
        );
      end if;
    end if;
    v_credit_result := private.ai_finalize_credits(
      p_user_id,
      p_request_id,
      p_attempt_number,
      true,
      null,
      p_now
    );
    if coalesce(v_credit_result->>'status', '') not in ('finalized', 'released', 'incident') then
      raise exception 'ai_credit_invalid_terminal_state';
    end if;
  end if;

  return query
  select
    case when p_mode = 'update' then 'updated'::text else 'recorded'::text end,
    v_turn_id,
    v_revision,
    p_draft_content;
end;
$$;

revoke all on function public.commit_composer_generation(
  uuid, uuid, uuid, uuid, text, integer, uuid,
  text, text, uuid, integer, text, text, timestamptz, integer, uuid[]
) from public, anon, authenticated;
grant execute on function public.commit_composer_generation(
  uuid, uuid, uuid, uuid, text, integer, uuid,
  text, text, uuid, integer, text, text, timestamptz, integer, uuid[]
) to service_role;