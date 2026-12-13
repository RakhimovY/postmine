
drop function if exists public.claim_composer_chat_turn(
  uuid, uuid, uuid, uuid, text, text, jsonb, text,
  boolean, integer, integer, integer, timestamptz
);

create function public.claim_composer_chat_turn(
  p_user_id uuid,
  p_project_id uuid,
  p_workspace_id uuid,
  p_conversation_id uuid,
  p_content text,
  p_source_text text,
  p_attachments jsonb,
  p_idempotency_key text,
  p_credit_required boolean,
  p_expected_period_id uuid,
  p_lease_expires_at timestamptz,
  p_now timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_turn_id uuid;
  v_attachment jsonb;
  v_ordinal integer;
  v_has_post boolean;
  v_opportunities integer;
  v_duplicate boolean;
  v_active_period_id uuid;
  v_policy_id uuid;
  v_envelope_count integer;
  v_envelope_numeric numeric;
  v_envelope_units bigint;
  v_reservation jsonb := null;
  v_refreshed_lease_expires_at timestamptz;
  v_reclaim_request_id text;
begin
  if btrim(coalesce(p_idempotency_key, '')) = '' or length(p_idempotency_key) > 128 then
    raise exception 'invalid_idempotency_key';
  end if;
  if p_now is null or p_credit_required is null then raise exception 'invalid_credit_boundary'; end if;
  if p_attachments is null or jsonb_typeof(p_attachments) <> 'array' then
    raise exception 'invalid_attachments';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(p_attachments) attachment
    group by attachment->>'kind', attachment->>'ref'
    having count(*) > 1
  ) then
    raise exception 'invalid_attachment';
  end if;
  if p_credit_required and (
    p_expected_period_id is null
    or p_lease_expires_at is null
    or p_lease_expires_at <= p_now
  ) then
    raise exception 'invalid_credit_boundary';
  end if;
  if not p_credit_required and (
    p_expected_period_id is not null or p_lease_expires_at is not null
  ) then
    raise exception 'invalid_credit_boundary';
  end if;

  perform 1
  from public.projects p
  join public.workspace_members wm on wm.workspace_id = p.workspace_id
  where p.id = p_project_id
    and p.workspace_id = p_workspace_id
    and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
  if p_credit_required then
    for v_reclaim_request_id in
      select r.request_id
      from public.ai_credit_requests r
      where r.account_id = p_user_id
        and r.action <> 'find'
        and r.status = 'reserved'
        and r.lease_expires_at <= p_now
        and r.request_id <> p_idempotency_key
        and not exists (
          select 1
          from public.ai_reconciliation_incidents i
          where i.request_record_id = r.id
            and i.status = 'open'
        )
      order by r.lease_expires_at, r.id
      limit 32
    loop
      perform private.ai_release_credits(
        p_user_id,
        v_reclaim_request_id,
        'lease_expired',
        p_now,
        true
      );
    end loop;
  end if;
  select exists (
    select 1
    from public.project_chat_turns t
    where t.user_id = p_user_id
      and t.idempotency_key = p_idempotency_key
      and t.role = 'user'
  ) into v_duplicate;

  if not v_duplicate then
    select
      coalesce(bool_or(kind in ('donor_post', 'own_draft')), false),
      count(distinct ref) filter (where kind = 'opportunity')
    into v_has_post, v_opportunities
    from (
      select a.kind, a.ref
      from public.composer_turn_attachments a
      join public.project_chat_turns t on t.id = a.turn_id
      where t.workspace_id = p_workspace_id
        and t.project_id = p_project_id
        and t.user_id = p_user_id
        and t.conversation_id = p_conversation_id
      union
      select attachment->>'kind', attachment->>'ref'
      from jsonb_array_elements(p_attachments) attachment
    ) composition;
    if (v_has_post and coalesce(v_opportunities, 0) > 0) or coalesce(v_opportunities, 0) > 1 then
      raise exception 'attachment_conflict';
    end if;

    for v_attachment, v_ordinal in
      select value, (ordinality - 1)::integer
      from jsonb_array_elements(p_attachments) with ordinality
    loop
      if jsonb_typeof(v_attachment) <> 'object'
        or (select count(*) from jsonb_object_keys(v_attachment)) <> 2
        or v_attachment->>'kind' not in ('donor_post', 'fact', 'own_draft', 'opportunity')
        or (v_attachment->>'kind' = 'donor_post' and coalesce(v_attachment->>'ref', '') !~ '^[0-9]{1,30}$')
        or (
          v_attachment->>'kind' in ('fact', 'own_draft', 'opportunity')
          and coalesce(v_attachment->>'ref', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        )
      then
        raise exception 'invalid_attachment';
      end if;
      if v_attachment->>'kind' = 'fact' and not exists (
        select 1
        from public.project_facts f
        where f.id::text = v_attachment->>'ref'
          and f.project_id = p_project_id
          and f.workspace_id = p_workspace_id
          and f.status = 'active'
      ) then
        raise exception 'attachment_not_found';
      end if;
      if v_attachment->>'kind' = 'own_draft' and not exists (
        select 1
        from public.agents_feed f
        where f.id::text = v_attachment->>'ref'
          and f.project_id = p_project_id
          and f.workspace_id = p_workspace_id
          and f.type = 'post'
      ) then
        raise exception 'attachment_not_found';
      end if;
      if v_attachment->>'kind' = 'opportunity' and not exists (
        select 1
        from public.agents_feed f
        where f.id::text = v_attachment->>'ref'
          and f.project_id = p_project_id
          and f.workspace_id = p_workspace_id
          and f.type = 'opportunity'
      ) then
        raise exception 'attachment_not_found';
      end if;
    end loop;
  end if;

  if p_credit_required then
    select p.id, p.policy_id
    into v_active_period_id, v_policy_id
    from public.ai_budget_periods p
    where p.account_id = p_user_id
      and p.status = 'active'
      and p.starts_at <= p_now
      and (p.ends_at is null or p.ends_at > p_now)
    order by p.starts_at desc
    limit 1;
    if not found or v_active_period_id is distinct from p_expected_period_id then
      raise exception 'ai_credit_active_period_changed';
    end if;

    select count(*)::integer, coalesce(sum(e.max_units::numeric), 0)
    into v_envelope_count, v_envelope_numeric
    from public.ai_budget_action_envelopes e
    where e.policy_id = v_policy_id
      and e.action = 'composer_chat'
      and e.mandatory;
    if v_envelope_count = 0 or v_envelope_numeric <= 0 then
      raise exception 'ai_credit_envelope_not_found';
    end if;
    if v_envelope_numeric > 9223372036854775807::numeric then
      raise exception 'ai_credit_int64_overflow';
    end if;
    v_envelope_units := v_envelope_numeric::bigint;

    v_reservation := public.ai_reserve_credits(
      p_user_id,
      p_idempotency_key,
      'composer_chat',
      v_envelope_units,
      p_lease_expires_at,
      p_now
    );
    if v_reservation->>'outcome' = 'replay'
      and v_reservation->>'status' = 'reserved'
    then
      update public.ai_credit_requests
      set lease_expires_at = greatest(lease_expires_at, p_lease_expires_at)
      where account_id = p_user_id
        and request_id = p_idempotency_key
        and status = 'reserved'
      returning lease_expires_at into v_refreshed_lease_expires_at;
      if not found then raise exception 'ai_credit_request_not_reserved'; end if;
      v_reservation := jsonb_set(
        v_reservation,
        '{leaseExpiresAt}',
        to_jsonb(v_refreshed_lease_expires_at),
        true
      );
    end if;
    if v_reservation->>'outcome' = 'reserved'
      and (v_reservation->>'periodId')::uuid is distinct from p_expected_period_id
    then
      raise exception 'ai_credit_active_period_changed';
    end if;
  end if;

  if v_duplicate then
    return jsonb_build_object(
      'outcome', 'duplicate',
      'attachments', '[]'::jsonb,
      'reservation', v_reservation
    );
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
    idempotency_key
  ) values (
    p_project_id,
    p_workspace_id,
    p_user_id,
    p_conversation_id,
    null,
    'user',
    p_content,
    p_source_text,
    p_idempotency_key
  ) returning id into v_turn_id;

  for v_attachment, v_ordinal in
    select value, (ordinality - 1)::integer
    from jsonb_array_elements(p_attachments) with ordinality
  loop
    insert into public.composer_turn_attachments (
      turn_id,
      project_id,
      workspace_id,
      user_id,
      kind,
      ref,
      ordinal
    ) values (
      v_turn_id,
      p_project_id,
      p_workspace_id,
      p_user_id,
      v_attachment->>'kind',
      v_attachment->>'ref',
      v_ordinal
    );
  end loop;

  return jsonb_build_object(
    'outcome', 'allowed',
    'attachments', p_attachments,
    'reservation', v_reservation
  );
end;
$$;

revoke all on function public.claim_composer_chat_turn(
  uuid, uuid, uuid, uuid, text, text, jsonb, text,
  boolean, uuid, timestamptz, timestamptz
) from public, anon, authenticated;
grant execute on function public.claim_composer_chat_turn(
  uuid, uuid, uuid, uuid, text, text, jsonb, text,
  boolean, uuid, timestamptz, timestamptz
) to service_role;

drop function if exists public.commit_composer_generation(
  uuid, uuid, uuid, uuid, text, integer, uuid,
  text, text, uuid, integer, text, text
);

create function public.commit_composer_generation(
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
  p_now timestamptz
) returns table(outcome text, turn_id uuid, revision integer, content text)
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_attempt public.composer_generation_attempts%rowtype;
  v_turn_id uuid;
  v_existing_content text;
  v_parent_revision integer;
  v_latest_draft_id uuid;
  v_revision integer;
  v_credit_result jsonb;
  v_credit_request_id uuid;
  v_credit_status text;
  v_contributing_count integer;
  v_input_usage_count integer;
  v_output_usage_count integer;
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

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_request_id, 0));

  select t.id, t.content
  into v_turn_id, v_existing_content
  from public.project_chat_turns t
  where t.user_id = p_user_id
    and t.idempotency_key = p_request_id
    and t.role = 'assistant';
  if found then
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

  select t.id
  into v_latest_draft_id
  from public.project_chat_turns t
  where t.user_id = p_user_id
    and t.workspace_id = p_workspace_id
    and t.project_id = p_project_id
    and t.conversation_id = p_conversation_id
    and t.role = 'assistant'
    and t.draft_revision is not null
  order by t.created_at desc, t.id desc
  limit 1
  for update;

  if p_mode = 'create' then
    if v_latest_draft_id is not null then raise exception 'draft_snapshot_changed'; end if;
    v_revision := 0;
  elsif p_mode = 'update' then
    if v_latest_draft_id is distinct from p_expected_draft_turn_id then
      raise exception 'draft_snapshot_changed';
    end if;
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
    draft_content_hash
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
    p_content_hash
  ) returning id into v_turn_id;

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
  text, text, uuid, integer, text, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.commit_composer_generation(
  uuid, uuid, uuid, uuid, text, integer, uuid,
  text, text, uuid, integer, text, text, timestamptz
) to service_role;
