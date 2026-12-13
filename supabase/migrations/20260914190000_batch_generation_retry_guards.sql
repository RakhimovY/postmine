
drop function if exists public.claim_composer_batch_slots(uuid, uuid, uuid, uuid, uuid[], uuid, timestamptz, integer);
create function public.claim_composer_batch_slots(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_collection_id uuid,
  p_slot_ids uuid[],
  p_lease_token uuid,
  p_now timestamptz,
  p_lease_ms integer default 45000,
  p_mode text default 'initial'
) returns table(slot_id uuid, outcome text)
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_slot public.composer_batch_slots%rowtype;
  v_expired boolean;
begin
  if p_lease_token is null or p_now is null then raise exception 'invalid_claim_boundary'; end if;
  if p_lease_ms is null or p_lease_ms <= 0 then raise exception 'invalid_claim_boundary'; end if;
  if p_mode not in ('initial', 'retry') then raise exception 'invalid_claim_mode'; end if;

  perform 1 from public.projects p
    join public.workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  if not exists (
    select 1 from public.composer_batch_collections c
    where c.id = p_collection_id and c.user_id = p_user_id
      and c.workspace_id = p_workspace_id and c.project_id = p_project_id
  ) then raise exception 'collection_not_found'; end if;

  if p_slot_ids is not null and (
    select count(*) from public.composer_batch_slots s
    where s.collection_id = p_collection_id and s.id = any(p_slot_ids)
      and s.user_id = p_user_id and s.workspace_id = p_workspace_id and s.project_id = p_project_id
  ) <> cardinality(p_slot_ids) then
    raise exception 'batch_slot_not_found';
  end if;

  for v_slot in
    select s.* from public.composer_batch_slots s
    where s.collection_id = p_collection_id
      and s.user_id = p_user_id and s.workspace_id = p_workspace_id and s.project_id = p_project_id
      and (p_slot_ids is null or s.id = any(p_slot_ids))
    order by s.ordinal
    for update
  loop
    slot_id := v_slot.id;
    v_expired := v_slot.generation_lease_expires_at is null
      or v_slot.generation_lease_expires_at <= p_now;

    if v_slot.generation_status = 'ready' then
      outcome := 'settled'; return next; continue;
    end if;
    if v_slot.generation_status = 'skipped' then
      outcome := 'skipped'; return next; continue;
    end if;
    if v_slot.generation_status = 'writing' and not v_expired
      and v_slot.generation_lease_token is distinct from p_lease_token
    then
      outcome := 'in_flight'; return next; continue;
    end if;
    if v_slot.generation_status = 'pending' and p_mode <> 'initial' then
      outcome := 'not_claimable'; return next; continue;
    end if;
    if v_slot.generation_status = 'failed' and p_mode <> 'retry' then
      outcome := 'not_claimable'; return next; continue;
    end if;

    update public.composer_batch_slots as s
      set generation_status = 'writing',
        generation_lease_token = p_lease_token,
        generation_lease_expires_at = p_now + make_interval(secs => p_lease_ms / 1000.0),
        updated_at = p_now
      where s.id = v_slot.id;
    outcome := 'allowed'; return next;
  end loop;
  return;
end;
$$;
revoke all on function public.claim_composer_batch_slots(uuid, uuid, uuid, uuid, uuid[], uuid, timestamptz, integer, text)
  from public, anon, authenticated;
grant execute on function public.claim_composer_batch_slots(uuid, uuid, uuid, uuid, uuid[], uuid, timestamptz, integer, text)
  to service_role;

create function public.fail_composer_batch_slots(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_collection_id uuid,
  p_slot_ids uuid[],
  p_lease_token uuid,
  p_now timestamptz
) returns table(slot_id uuid, outcome text)
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_slot public.composer_batch_slots%rowtype;
  v_completion record;
begin
  if p_lease_token is null or p_now is null then raise exception 'invalid_claim_boundary'; end if;

  perform 1 from public.projects p
    join public.workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  for v_slot in
    select s.* from public.composer_batch_slots s
    where s.collection_id = p_collection_id
      and s.user_id = p_user_id and s.workspace_id = p_workspace_id and s.project_id = p_project_id
      and (p_slot_ids is null or s.id = any(p_slot_ids))
    order by s.ordinal
    for update
  loop
    slot_id := v_slot.id;
    if v_slot.generation_status <> 'writing'
      or v_slot.generation_lease_token is distinct from p_lease_token
    then
      outcome := 'not_owned'; return next; continue;
    end if;
    select * into v_completion from public.record_composer_batch_completion(
      p_user_id, p_workspace_id, p_project_id, p_collection_id, v_slot.id, 'failed', null
    );
    update public.composer_batch_slots as s
      set generation_lease_token = null, generation_lease_expires_at = null, updated_at = p_now
      where s.id = v_slot.id;
    outcome := v_completion.outcome; return next;
  end loop;
  return;
end;
$$;
revoke all on function public.fail_composer_batch_slots(uuid, uuid, uuid, uuid, uuid[], uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.fail_composer_batch_slots(uuid, uuid, uuid, uuid, uuid[], uuid, timestamptz)
  to service_role;

create function public.skip_composer_batch_slot(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_collection_id uuid,
  p_slot_id uuid,
  p_now timestamptz
) returns table(
  outcome text,
  slot_id uuid,
  generation_status text,
  post_id uuid
)
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_slot public.composer_batch_slots%rowtype;
  v_completion record;
begin
  if p_now is null then raise exception 'invalid_completion_time'; end if;

  perform 1 from public.projects p
    join public.workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  select s.* into v_slot from public.composer_batch_slots s
    where s.id = p_slot_id and s.collection_id = p_collection_id
      and s.user_id = p_user_id and s.workspace_id = p_workspace_id and s.project_id = p_project_id
    for update;
  if not found then raise exception 'batch_slot_not_found'; end if;

  if v_slot.generation_status = 'skipped' then
    return query select 'duplicate'::text, v_slot.id, v_slot.generation_status, v_slot.post_id;
    return;
  end if;
  if v_slot.generation_status <> 'failed' then raise exception 'batch_slot_not_failed'; end if;

  select * into v_completion from public.record_composer_batch_completion(
    p_user_id, p_workspace_id, p_project_id, p_collection_id, v_slot.id, 'skipped', null
  );
  update public.composer_batch_slots as s
    set generation_lease_token = null, generation_lease_expires_at = null, updated_at = p_now
    where s.id = v_slot.id;
  return query select v_completion.outcome, v_completion.slot_id, v_completion.generation_status, v_completion.post_id;
end;
$$;
revoke all on function public.skip_composer_batch_slot(uuid, uuid, uuid, uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.skip_composer_batch_slot(uuid, uuid, uuid, uuid, uuid, timestamptz)
  to service_role;

create or replace function public.commit_composer_batch_generation(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_collection_id uuid,
  p_request_id text,
  p_attempt_number integer,
  p_lease_token uuid,
  p_turn_content text,
  p_slots jsonb,
  p_now timestamptz
) returns table(
  outcome text,
  turn_id uuid,
  slot_id uuid,
  slot_outcome text,
  generation_status text,
  post_id uuid
)
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_initial boolean := p_turn_content is not null;
  v_turn_id uuid;
  v_replay boolean := false;
  v_attempt public.composer_generation_attempts%rowtype;
  v_entry jsonb;
  v_slot public.composer_batch_slots%rowtype;
  v_status text;
  v_content text;
  v_hash text;
  v_post_id uuid;
  v_ready integer := 0;
  v_completion record;
  v_rejected boolean;
  v_credit_request_id uuid;
  v_credit_status text;
  v_contributing_count integer;
  v_input_usage_count integer;
  v_output_usage_count integer;
  v_credit_result jsonb;
begin
  if btrim(coalesce(p_request_id, '')) = '' or length(p_request_id) > 128 then
    raise exception 'invalid_request_id';
  end if;
  if v_initial and btrim(p_turn_content) = '' then raise exception 'empty_assistant_turn'; end if;
  if p_now is null then raise exception 'invalid_completion_time'; end if;
  if p_attempt_number is null or p_attempt_number <= 0 then raise exception 'invalid_attempt'; end if;
  if p_slots is null or jsonb_typeof(p_slots) <> 'array' or jsonb_array_length(p_slots) < 1
    or jsonb_array_length(p_slots) > 20
  then raise exception 'invalid_slots'; end if;
  if not v_initial and jsonb_array_length(p_slots) <> 1 then raise exception 'invalid_slots'; end if;

  perform 1 from public.projects p
    join public.workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  if not exists (
    select 1 from public.composer_batch_collections c
    where c.id = p_collection_id and c.user_id = p_user_id
      and c.workspace_id = p_workspace_id and c.project_id = p_project_id
      and c.conversation_id = p_conversation_id
  ) then raise exception 'collection_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_request_id, 0));

  if v_initial then
    select t.id into v_turn_id from public.project_chat_turns t
      where t.user_id = p_user_id and t.idempotency_key = p_request_id and t.role = 'assistant';
    if found then
      if not exists (
        select 1 from public.project_chat_turns t where t.id = v_turn_id
          and t.workspace_id = p_workspace_id and t.project_id = p_project_id
          and t.conversation_id = p_conversation_id
      ) then raise exception 'conversation_not_found'; end if;
      v_replay := true;
    end if;
  end if;

  if not v_replay then
    if v_initial and not exists (
      select 1 from public.project_chat_turns t where t.user_id = p_user_id
        and t.workspace_id = p_workspace_id and t.project_id = p_project_id
        and t.conversation_id = p_conversation_id
        and t.idempotency_key = p_request_id and t.role = 'user'
    ) then raise exception 'conversation_not_found'; end if;

    if v_initial then
      select a.* into v_attempt from public.composer_generation_attempts a
        where a.user_id = p_user_id and a.request_id = p_request_id
          and a.attempt_number = p_attempt_number
        for update;
      if not found or v_attempt.status <> 'active' or v_attempt.lease_token <> p_lease_token then
        raise exception 'attempt_not_owned';
      end if;

      insert into public.project_chat_turns (
        project_id, workspace_id, user_id, conversation_id, pinned_card_id, role, content,
        source_text, idempotency_key, draft_revision, draft_parent_turn_id, draft_content_hash, post_id
      ) values (
        p_project_id, p_workspace_id, p_user_id, p_conversation_id, null, 'assistant', p_turn_content,
        null, p_request_id, null, null, null, null
      ) returning id into v_turn_id;
    end if;
  end if;

  for v_entry in select value from jsonb_array_elements(p_slots) loop
    v_status := v_entry->>'status';
    if v_status not in ('ready', 'failed') then raise exception 'invalid_slots'; end if;
    v_content := v_entry->>'content';
    v_hash := v_entry->>'contentHash';
    if v_status = 'ready' and (btrim(coalesce(v_content, '')) = '' or coalesce(v_hash, '') !~ '^[0-9a-f]{64}$') then
      raise exception 'invalid_slots';
    end if;
    if v_status = 'failed' and (v_content is not null or v_hash is not null) then
      raise exception 'invalid_slots';
    end if;

    select s.* into v_slot from public.composer_batch_slots s
      where s.id = (v_entry->>'slotId')::uuid and s.collection_id = p_collection_id
        and s.user_id = p_user_id and s.workspace_id = p_workspace_id and s.project_id = p_project_id
      for update;
    if not found then raise exception 'batch_slot_not_found'; end if;

    if v_replay or v_slot.generation_status in ('ready', 'skipped') then
      if v_slot.generation_status = 'ready' then v_ready := v_ready + 1; end if;
      outcome := 'duplicate';
      turn_id := v_turn_id;
      slot_id := v_slot.id;
      slot_outcome := 'duplicate';
      generation_status := v_slot.generation_status;
      post_id := v_slot.post_id;
      return next;
      continue;
    end if;

    if v_slot.generation_status <> 'writing'
      or v_slot.generation_lease_token is distinct from p_lease_token
      or v_slot.generation_lease_expires_at is null
      or v_slot.generation_lease_expires_at <= p_now
    then raise exception 'batch_slot_not_owned'; end if;

    v_rejected := false;
    if v_status = 'ready' then
      begin
        insert into public.posts(
          workspace_id, project_id, author_id, conversation_id,
          source_text, content_hash, draft_revision
        ) values (
          p_workspace_id, p_project_id, p_user_id, p_conversation_id,
          v_content, v_hash, 0
        ) returning id into v_post_id;
        select * into v_completion from public.record_composer_batch_completion(
          p_user_id, p_workspace_id, p_project_id, p_collection_id, v_slot.id, 'ready', v_post_id
        );
      exception when others then
        v_rejected := true;
      end;
    end if;

    if v_status = 'failed' or v_rejected then
      select * into v_completion from public.record_composer_batch_completion(
        p_user_id, p_workspace_id, p_project_id, p_collection_id, v_slot.id, 'failed', null
      );
    end if;

    update public.composer_batch_slots as s
      set generation_lease_token = null, generation_lease_expires_at = null
      where s.id = v_slot.id;

    if v_completion.generation_status = 'ready' then v_ready := v_ready + 1; end if;

    outcome := case when v_initial then 'recorded' else 'updated' end;
    turn_id := v_turn_id;
    slot_id := v_completion.slot_id;
    slot_outcome := case when v_rejected then 'rejected' else v_completion.outcome end;
    generation_status := v_completion.generation_status;
    post_id := v_completion.post_id;
    return next;
  end loop;

  if v_ready = 0 then raise exception 'batch_no_delivered_slot'; end if;

  if v_replay then return; end if;

  if v_initial then
    update public.composer_conversations c
      set promoted_at = coalesce(c.promoted_at, p_now),
        committed_request_id = p_request_id,
        updated_at = p_now
      where c.id = p_conversation_id and c.user_id = p_user_id
        and c.workspace_id = p_workspace_id and c.project_id = p_project_id;

    update public.composer_generation_attempts
      set status = 'completed', assistant_turn_id = v_turn_id, updated_at = p_now
      where user_id = p_user_id and request_id = p_request_id
        and attempt_number = p_attempt_number and status = 'active'
        and lease_token = p_lease_token;
    if not found then raise exception 'attempt_completion_lost'; end if;
  end if;

  select r.id, r.status into v_credit_request_id, v_credit_status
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
      where c.request_record_id = v_credit_request_id and c.attempt = p_attempt_number;
      if v_contributing_count <> 2 or v_input_usage_count <> 1 or v_output_usage_count <> 1 then
        perform private.ai_open_reconciliation_incident(
          p_user_id, v_credit_request_id, null, 'ambiguous_usage',
          jsonb_build_object(
            'source', 'composer_batch_usage_pair',
            'attempt', p_attempt_number,
            'contributingCount', v_contributing_count,
            'inputUsageCount', v_input_usage_count,
            'outputUsageCount', v_output_usage_count
          )
        );
      end if;
    end if;
    v_credit_result := private.ai_finalize_credits(
      p_user_id, p_request_id, p_attempt_number, true, null, p_now
    );
    if coalesce(v_credit_result->>'status', '') not in ('finalized', 'released', 'incident') then
      raise exception 'ai_credit_invalid_terminal_state';
    end if;
  end if;

  return;
end;
$$;
revoke all on function public.commit_composer_batch_generation(
  uuid, uuid, uuid, uuid, uuid, text, integer, uuid, text, jsonb, timestamptz
) from public, anon, authenticated;
grant execute on function public.commit_composer_batch_generation(
  uuid, uuid, uuid, uuid, uuid, text, integer, uuid, text, jsonb, timestamptz
) to service_role;
