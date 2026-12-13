
alter table public.composer_turn_attachments
  add column if not exists source_revision integer
  check (source_revision is null or source_revision >= 0);
comment on column public.composer_turn_attachments.source_revision is
  'own_post only: the canonical posts.draft_revision that was pinned.';

alter table public.composer_turn_attachments drop constraint if exists composer_turn_attachments_kind_check;
alter table public.composer_turn_attachments add constraint composer_turn_attachments_kind_check
  check (kind in ('donor_post', 'fact', 'own_draft', 'own_post', 'opportunity', 'bookmark'));
alter table public.composer_turn_attachments drop constraint if exists composer_turn_attachments_ref_shape;
alter table public.composer_turn_attachments add constraint composer_turn_attachments_ref_shape check (
  (kind = 'donor_post' and ref ~ '^[0-9]{1,30}$')
  or (kind in ('fact', 'own_draft', 'own_post', 'opportunity', 'bookmark')
    and ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
);
alter table public.composer_turn_attachments drop constraint if exists composer_turn_attachments_revision_scope;
alter table public.composer_turn_attachments add constraint composer_turn_attachments_revision_scope
  check (source_revision is null or kind = 'own_post');

CREATE OR REPLACE FUNCTION public.claim_composer_chat_turn(p_user_id uuid, p_project_id uuid, p_workspace_id uuid, p_conversation_id uuid, p_content text, p_source_text text, p_attachments jsonb, p_idempotency_key text, p_credit_required boolean, p_expected_period_id uuid, p_lease_expires_at timestamp with time zone, p_now timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private'
AS $function$
declare
  v_turn_id uuid;
  v_attachment jsonb;
  v_ordinal integer;
  v_source_revision integer;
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

  perform public.ensure_composer_conversation(p_user_id, p_workspace_id, p_project_id, p_conversation_id);
  if exists (select 1 from public.composer_conversations c where c.id = p_conversation_id
    and p_idempotency_key = any(c.retired_first_request_ids)) then
    raise exception 'draft_identity_changed';
  end if;
  if exists (select 1 from public.composer_conversations c where c.id = p_conversation_id
    and c.promoted_at is null and c.first_request_id::text <> p_idempotency_key) then
    update public.composer_conversations c
    set retired_first_request_ids = array_append(c.retired_first_request_ids, c.first_request_id::text),
      first_request_id = p_idempotency_key::uuid,
      input_state = c.input_state || jsonb_build_object('requestId', p_idempotency_key),
      input_revision = c.input_revision + 1, updated_at = p_now
    where c.id = p_conversation_id and c.user_id = p_user_id and c.project_id = p_project_id
      and c.workspace_id = p_workspace_id and c.promoted_at is null
      and exists (select 1 from public.project_chat_turns t where t.user_id = p_user_id
        and t.conversation_id = p_conversation_id and t.idempotency_key = c.first_request_id::text and t.role = 'user')
      and not exists (select 1 from public.project_chat_turns t where t.user_id = p_user_id
        and t.conversation_id = p_conversation_id and t.role = 'assistant')
      and exists (select 1 from public.composer_generation_attempts a where a.user_id = p_user_id
        and a.request_id = c.first_request_id::text and a.status in ('failed', 'cancelled'))
      and not exists (select 1 from public.composer_generation_attempts a where a.user_id = p_user_id
        and a.request_id = c.first_request_id::text and a.status = 'active');
    if not found then raise exception 'draft_identity_changed'; end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
  if exists (select 1 from public.project_chat_turns t where t.user_id = p_user_id
    and t.idempotency_key = p_idempotency_key
    and (t.project_id <> p_project_id or t.workspace_id <> p_workspace_id or t.conversation_id <> p_conversation_id)) then
    raise exception 'conversation_not_found';
  end if;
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
      coalesce(bool_or(kind in ('donor_post', 'own_draft', 'own_post', 'bookmark')), false),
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
        or (
          case when v_attachment->>'kind' = 'own_post'
            then (select count(*) from jsonb_object_keys(v_attachment)) not between 2 and 3
              or ((select count(*) from jsonb_object_keys(v_attachment)) = 3 and not v_attachment ? 'sourceRevision')
              or (v_attachment ? 'sourceRevision' and jsonb_typeof(v_attachment->'sourceRevision') <> 'number')
            else (select count(*) from jsonb_object_keys(v_attachment)) <> 2
          end
        )
        or v_attachment->>'kind' not in ('donor_post', 'fact', 'own_draft', 'own_post', 'opportunity', 'bookmark')
        or (v_attachment->>'kind' = 'donor_post' and coalesce(v_attachment->>'ref', '') !~ '^[0-9]{1,30}$')
        or (
          v_attachment->>'kind' in ('fact', 'own_draft', 'own_post', 'opportunity', 'bookmark')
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
      v_source_revision := null;
      if v_attachment->>'kind' = 'own_post' then
        select coalesce(source.draft_revision, 0) into v_source_revision
        from public.posts source
        where source.id::text = v_attachment->>'ref'
          and source.author_id = p_user_id
          and source.project_id = p_project_id
          and source.workspace_id = p_workspace_id;
        if v_source_revision is null then raise exception 'attachment_not_found'; end if;
        if v_attachment ? 'sourceRevision'
          and (v_attachment->>'sourceRevision')::integer is distinct from v_source_revision
        then raise exception 'attachment_not_found'; end if;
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
      if v_attachment->>'kind' = 'bookmark' and not exists (
        select 1
        from public.x_bookmarks bookmark
        where bookmark.id::text = v_attachment->>'ref'
          and bookmark.workspace_id = p_workspace_id
          and bookmark.user_id = p_user_id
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
    if v_attachment->>'kind' = 'own_post' then
      select coalesce(source.draft_revision, 0) into v_source_revision
      from public.posts source
      where source.id::text = v_attachment->>'ref'
        and source.author_id = p_user_id
        and source.project_id = p_project_id
        and source.workspace_id = p_workspace_id;
      if v_source_revision is null then raise exception 'attachment_not_found'; end if;
    else
      v_source_revision := null;
    end if;
    insert into public.composer_turn_attachments (
      turn_id,
      project_id,
      workspace_id,
      user_id,
      kind,
      ref,
      ordinal,
      source_revision
    ) values (
      v_turn_id,
      p_project_id,
      p_workspace_id,
      p_user_id,
      v_attachment->>'kind',
      v_attachment->>'ref',
      v_ordinal,
      v_source_revision
    );
  end loop;

  return jsonb_build_object(
    'outcome', 'allowed',
    'attachments', p_attachments,
    'reservation', v_reservation
  );
end;
$function$;;

CREATE OR REPLACE FUNCTION public.history_conversation_page(p_workspace_id uuid, p_project_id uuid, p_cursor_latest_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_cursor_conversation_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 20)
 RETURNS TABLE(conversation_id uuid, latest_at timestamp with time zone, latest_turn_id uuid, role text, content text, pinned_card_id uuid, attachments jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with ranked as (
    select t.id, t.conversation_id, t.role, t.content, t.created_at,
      row_number() over (partition by t.conversation_id order by t.created_at desc, t.id desc) latest_rank,
      first_value(t.pinned_card_id) over (partition by t.conversation_id order by (t.pinned_card_id is not null) desc, t.created_at desc, t.id desc) latest_pinned_card_id
    from project_chat_turns t where t.workspace_id = p_workspace_id and t.project_id = p_project_id and t.role in ('user', 'assistant')
  ), conversations as (
    select r.conversation_id, r.created_at latest_at, r.id latest_turn_id, r.role, r.content, r.latest_pinned_card_id pinned_card_id
    from ranked r where r.latest_rank = 1
  )
  select c.conversation_id, c.latest_at, c.latest_turn_id, c.role, c.content, c.pinned_card_id,
    coalesce(a.attachments, '[]'::jsonb)
  from conversations c
  left join lateral (
    select jsonb_agg(jsonb_build_object(
      'kind', x.kind,
      'ref', x.ref,
      'ordinal', x.ordinal,
      'sourceSnapshot', x.source_snapshot,
      'available', case
        when x.kind = 'fact' then exists(select 1 from project_facts f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.status = 'active')
        when x.kind = 'own_post' then exists(
            select 1 from posts source
             where source.id::text = x.ref and source.author_id = ut.user_id
               and source.project_id = p_project_id and source.workspace_id = p_workspace_id
               and (x.source_revision is null or coalesce(source.draft_revision, 0) = x.source_revision)
          ) or (x.source_revision is not null and exists(
            select 1 from project_chat_turns pinned
             where pinned.post_id::text = x.ref and pinned.role = 'assistant'
               and pinned.draft_revision = x.source_revision
               and pinned.user_id = ut.user_id and pinned.project_id = p_project_id
               and pinned.workspace_id = p_workspace_id
          ))
        when x.kind = 'own_draft' then (
          exists(select 1 from legacy_ready_post_history h where h.id::text = x.ref and h.project_id = p_project_id and h.workspace_id = p_workspace_id)
          or exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.type = 'post')
        )
        when x.kind = 'opportunity' then x.source_snapshot is not null or exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.type = 'opportunity')
        when x.kind = 'donor_post' then x.source_snapshot is not null or exists(select 1 from donor_post_pool donor where donor.x_post_id = x.ref)
        when x.kind = 'bookmark' then x.source_snapshot is not null or exists(select 1 from x_bookmarks bookmark where bookmark.id::text = x.ref and bookmark.workspace_id = p_workspace_id and bookmark.user_id = ut.user_id)
        else false
      end
    ) || case
      when x.kind = 'own_post' then jsonb_build_object('sourceRevision', x.source_revision)
      else '{}'::jsonb
    end order by x.ordinal) attachments
    from composer_turn_attachments x join project_chat_turns ut on ut.id = x.turn_id
    where ut.conversation_id = c.conversation_id and ut.project_id = p_project_id and ut.workspace_id = p_workspace_id
      and ut.role = 'user' and ut.id = (select t2.id from project_chat_turns t2 join composer_turn_attachments x2 on x2.turn_id = t2.id
        where t2.conversation_id = c.conversation_id and t2.project_id = p_project_id and t2.workspace_id = p_workspace_id
        order by t2.created_at desc, t2.id desc limit 1)
  ) a on true
  where p_cursor_latest_at is null or (c.latest_at, c.conversation_id) < (p_cursor_latest_at, p_cursor_conversation_id)
  order by c.latest_at desc, c.conversation_id desc limit least(greatest(p_limit, 1), 50) + 1;
$function$;

create or replace function public.use_published_post(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid,
  p_source_revision integer, p_action_id text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_post public.posts%rowtype;
  v_published boolean;
  v_conversation_id uuid;
  v_input jsonb;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'usePublished', 'projectId', p_project_id,
    'postId', p_post_id, 'sourceRevision', p_source_revision)::text);

  if not exists (
    select 1 from public.workspace_members
     where workspace_id = p_workspace_id and user_id = p_user_id
  ) then raise exception 'schedule_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_action_id, 0));

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('conversationId', v_action.result->>'conversationId', 'replayed', true);
  end if;

  select * into v_post from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;
  if coalesce(v_post.draft_revision, 0) is distinct from p_source_revision then
    raise exception 'schedule_revision_conflict';
  end if;
  select exists (
    select 1 from public.post_targets t where t.post_id = p_post_id and t.status = 'published'
  ) into v_published;
  if not v_published then raise exception 'schedule_revision_conflict'; end if;

  v_input := jsonb_build_object(
    'draft', '',
    'pendingAttachments', jsonb_build_array(jsonb_build_object(
      'kind', 'own_post', 'ref', p_post_id::text, 'selectionId', p_post_id::text,
      'sourceRevision', p_source_revision,
      'preview', left(coalesce(v_post.source_text, ''), 500)
    )),
    'selectedPost', null,
    'requestId', null
  );
  insert into public.composer_conversations(user_id, workspace_id, project_id, input_state, promoted_at)
    values (p_user_id, p_workspace_id, p_project_id, v_input, now())
  returning id into v_conversation_id;

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'usePublished', v_request_digest,
      jsonb_build_object('conversationId', v_conversation_id));
  return jsonb_build_object('conversationId', v_conversation_id, 'replayed', false);
end;
$$;
revoke all on function public.use_published_post(uuid,uuid,uuid,uuid,integer,text) from public, anon, authenticated;
grant execute on function public.use_published_post(uuid,uuid,uuid,uuid,integer,text) to service_role;
