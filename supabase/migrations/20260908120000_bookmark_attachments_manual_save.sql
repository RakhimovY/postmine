
begin;

alter table public.composer_turn_attachments
  drop constraint if exists composer_turn_attachments_kind_check;
alter table public.composer_turn_attachments
  add constraint composer_turn_attachments_kind_check
  check (kind in ('donor_post', 'fact', 'own_draft', 'opportunity', 'bookmark'));

alter table public.composer_turn_attachments
  drop constraint if exists composer_turn_attachments_ref_shape;
alter table public.composer_turn_attachments
  add constraint composer_turn_attachments_ref_shape check (
    (kind = 'donor_post' and ref ~ '^[0-9]{1,30}$')
    or (kind in ('fact', 'own_draft', 'opportunity', 'bookmark')
      and ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  );

create or replace function private.composer_source_card_from_bookmark(p_ref text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', bookmark.id::text,
    'platform', 'x',
    'authorName', bookmark.author_name,
    'authorHandle', bookmark.author_username,
    'avatarUrl', bookmark.author_avatar_url,
    'verified', bookmark.author_verified,
    'publishedAt', bookmark.posted_at,
    'text', bookmark.text,
    'permalink', bookmark.post_url,
    'metrics', jsonb_build_object(
      'views', bookmark.metrics->'views',
      'likes', bookmark.metrics->'likes',
      'replies', bookmark.metrics->'replies',
      'reposts', bookmark.metrics->'reposts'
    )
  )
  from public.x_bookmarks bookmark
  where bookmark.id::text = p_ref;
$$;

create or replace function private.composer_bookmark_media_snapshot(p_ref text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'type', media.value->>'type',
    'url', media.value->'url',
    'previewImageUrl', media.value->'preview_url',
    'altText', media.value->'alt'
  ) order by media.ordinality), '[]'::jsonb)
  from public.x_bookmarks bookmark
  cross join lateral jsonb_array_elements(bookmark.media) with ordinality media(value, ordinality)
  where bookmark.id::text = p_ref;
$$;
create or replace function private.valid_composer_source_card(p_card jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    jsonb_typeof(p_card) = 'object'
    and (select array_agg(key order by key) from jsonb_object_keys(p_card) key) = array[
      'authorHandle', 'authorName', 'avatarUrl', 'id', 'metrics',
      'permalink', 'platform', 'publishedAt', 'text', 'verified'
    ]::text[]
    and jsonb_typeof(p_card->'id') = 'string'
    and p_card->>'platform' in ('x', 'reddit', 'hn', 'threads')
    and jsonb_typeof(p_card->'text') = 'string'
    and jsonb_typeof(p_card->'verified') = 'boolean'
    and (p_card->'authorName' = 'null'::jsonb or jsonb_typeof(p_card->'authorName') = 'string')
    and (p_card->'authorHandle' = 'null'::jsonb or jsonb_typeof(p_card->'authorHandle') = 'string')
    and (p_card->'avatarUrl' = 'null'::jsonb or jsonb_typeof(p_card->'avatarUrl') = 'string')
    and (p_card->'publishedAt' = 'null'::jsonb or jsonb_typeof(p_card->'publishedAt') = 'string')
    and (p_card->'permalink' = 'null'::jsonb or jsonb_typeof(p_card->'permalink') = 'string')
    and jsonb_typeof(p_card->'metrics') = 'object'
    and not exists (
      select 1 from jsonb_object_keys(p_card->'metrics') metric
      where metric not in ('views', 'likes', 'reposts', 'replies')
    )
    and not exists (
      select 1 from jsonb_each(p_card->'metrics') metric
      where metric.value <> 'null'::jsonb and jsonb_typeof(metric.value) <> 'number'
    ),
    false
  );
$$;


create or replace function private.expected_composer_source_snapshot(
  p_kind text,
  p_ref text
) returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select case p_kind
    when 'donor_post' then (
      select jsonb_build_object(
        'version', 1,
        'kind', 'donor_post',
        'ref', p_ref,
        'card', private.composer_source_card_from_donor(p_ref),
        'direction', donor.direction,
        'replyTarget', null
      )
      from public.donor_post_pool donor
      where donor.x_post_id = p_ref
        and private.composer_source_card_from_donor(p_ref) is not null
    )
    when 'opportunity' then (
      select jsonb_build_object(
        'version', 1,
        'kind', 'opportunity',
        'ref', p_ref,
        'card', private.composer_source_card_from_opportunity(p_ref),
        'founderDraft', feed.content,
        'replyTarget', jsonb_build_object(
          'url', nullif(btrim(feed.source_thread->>'url'), ''),
          'tweetId', case
            when coalesce(feed.source_external_id, '') ~ '^[0-9]{1,30}$'
              then feed.source_external_id
            when coalesce(feed.source_thread->>'url', '') ~ '/status/[0-9]{1,30}'
              then substring(feed.source_thread->>'url' from '/status/([0-9]{1,30})')
            else null
          end,
          'authorHandle', nullif(btrim(feed.source_thread->>'authorUsername'), ''),
          'authorName', nullif(btrim(feed.author_name), '')
        )
      )
      from public.agents_feed feed
      where feed.id::text = p_ref
        and feed.type = 'opportunity'
        and private.composer_source_card_from_opportunity(p_ref) is not null
    )
    when 'bookmark' then (
      select jsonb_build_object(
        'version', 1,
        'kind', 'bookmark',
        'ref', p_ref,
        'card', private.composer_source_card_from_bookmark(p_ref),
        'media', private.composer_bookmark_media_snapshot(p_ref)
      )
      from public.x_bookmarks bookmark
      where bookmark.id::text = p_ref
        and private.composer_source_card_from_bookmark(p_ref) is not null
    )
    else null
  end;
$$;

create or replace function private.valid_composer_bookmark_media(p_media jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    jsonb_typeof(p_media) = 'array'
    and not exists (
      select 1
      from jsonb_array_elements(p_media) media
      where jsonb_typeof(media) <> 'object'
        or (select array_agg(key order by key) from jsonb_object_keys(media) key)
          <> array['altText', 'previewImageUrl', 'type', 'url']::text[]
        or jsonb_typeof(media->'type') <> 'string'
        or media->>'type' not in ('photo', 'video', 'animated_gif')
        or (media->'url' <> 'null'::jsonb and jsonb_typeof(media->'url') <> 'string')
        or (media->'previewImageUrl' <> 'null'::jsonb and jsonb_typeof(media->'previewImageUrl') <> 'string')
        or (media->'altText' <> 'null'::jsonb and jsonb_typeof(media->'altText') <> 'string')
    ),
    false
  );
$$;

grant execute on function private.valid_composer_bookmark_media(jsonb) to service_role;

create or replace function private.valid_composer_source_snapshot(
  p_snapshot jsonb,
  p_kind text,
  p_ref text
) returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_kind not in ('donor_post', 'opportunity', 'bookmark') then p_snapshot is null
    when p_snapshot is null then true
    when jsonb_typeof(p_snapshot) <> 'object'
      or p_snapshot->>'kind' <> p_kind
      or p_snapshot->>'ref' <> p_ref
      or p_snapshot->'version' <> '1'::jsonb
      or not private.valid_composer_source_card(p_snapshot->'card')
      then false
    when p_kind = 'donor_post' then
      (select array_agg(key order by key) from jsonb_object_keys(p_snapshot) key)
        = array['card', 'direction', 'kind', 'ref', 'replyTarget', 'version']::text[]
      and p_snapshot->>'direction' in (
        'build_in_public', 'audience_pains', 'expertise',
        'product', 'cases_results', 'trends_opinions'
      )
      and p_snapshot->'replyTarget' = 'null'::jsonb
    when p_kind = 'opportunity' then
      (select array_agg(key order by key) from jsonb_object_keys(p_snapshot) key)
        = array['card', 'founderDraft', 'kind', 'ref', 'replyTarget', 'version']::text[]
      and (p_snapshot->'founderDraft' = 'null'::jsonb or jsonb_typeof(p_snapshot->'founderDraft') = 'string')
      and private.valid_composer_reply_target(p_snapshot->'replyTarget')
    when p_kind = 'bookmark' then
      (select array_agg(key order by key) from jsonb_object_keys(p_snapshot) key)
        = array['card', 'kind', 'media', 'ref', 'version']::text[]
      and private.valid_composer_bookmark_media(p_snapshot->'media')
    else false
  end;
$$;

create or replace function private.populate_composer_source_snapshot()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE'
    and old.source_snapshot is not null
    and new.source_snapshot is distinct from old.source_snapshot
  then
    raise exception 'composer_source_snapshot_immutable';
  end if;
  if new.kind = 'bookmark' and not exists (
    select 1
    from public.x_bookmarks bookmark
    where bookmark.id::text = new.ref
      and bookmark.workspace_id = new.workspace_id
      and bookmark.user_id = new.user_id
  ) then
    raise exception 'composer_source_snapshot_unavailable';
  end if;


  if new.kind in ('donor_post', 'opportunity', 'bookmark') and new.source_snapshot is null then
    new.source_snapshot := private.expected_composer_source_snapshot(new.kind, new.ref);
    if new.source_snapshot is null then
      raise exception 'composer_source_snapshot_unavailable';
    end if;
  elsif new.kind not in ('donor_post', 'opportunity', 'bookmark') and new.source_snapshot is not null then
    raise exception 'composer_source_snapshot_kind_mismatch';
  end if;

  return new;
end;
$$;

create or replace function public.claim_composer_chat_turn(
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
      coalesce(bool_or(kind in ('donor_post', 'own_draft', 'bookmark')), false),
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
        or v_attachment->>'kind' not in ('donor_post', 'fact', 'own_draft', 'opportunity', 'bookmark')
        or (v_attachment->>'kind' = 'donor_post' and coalesce(v_attachment->>'ref', '') !~ '^[0-9]{1,30}$')
        or (
          v_attachment->>'kind' in ('fact', 'own_draft', 'opportunity', 'bookmark')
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

create or replace function public.save_post_manual_revision(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_post_id uuid,
  p_expected_revision integer,
  p_text text
) returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_post public.posts%rowtype;
  v_parent public.project_chat_turns%rowtype;
  v_turn_id uuid;
  v_revision integer;
  v_content_hash text;
  v_turn_content jsonb;
begin
  if p_expected_revision is null or p_expected_revision < 0
    or p_text is null or btrim(p_text) = '' or length(p_text) > 25000
  then
    raise exception 'invalid_manual_save';
  end if;

  perform 1
  from public.projects project
  join public.workspace_members member on member.workspace_id = project.workspace_id
  where project.id = p_project_id
    and project.workspace_id = p_workspace_id
    and member.user_id = p_user_id;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;

  select * into v_post
  from public.posts post
  where post.id = p_post_id
    and post.author_id = p_user_id
    and post.workspace_id = p_workspace_id
    and post.project_id = p_project_id
    and post.conversation_id = p_conversation_id
  for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if v_post.status <> 'draft' then
    return jsonb_build_object('outcome', 'post_not_editable', 'currentText', v_post.source_text);
  end if;
  if v_post.draft_revision is distinct from p_expected_revision then
    return jsonb_build_object('outcome', 'draft_snapshot_changed', 'currentText', v_post.source_text, 'revision', v_post.draft_revision);
  end if;

  select * into v_parent
  from public.project_chat_turns turn_row
  where turn_row.id = v_post.source_chat_turn_id
    and turn_row.user_id = p_user_id
    and turn_row.workspace_id = p_workspace_id
    and turn_row.project_id = p_project_id
    and turn_row.conversation_id = p_conversation_id
    and turn_row.post_id = p_post_id
    and turn_row.role = 'assistant'
  for share;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;

  v_revision := p_expected_revision + 1;
  v_content_hash := encode(extensions.digest(convert_to(p_text, 'UTF8'), 'sha256'), 'hex');
  v_turn_content := jsonb_build_object(
    'text', coalesce(nullif(btrim(v_parent.content::jsonb->>'text'), ''), 'Post updated.'),
    'chips', '[]'::jsonb,
    'draftProposal', jsonb_build_object(
      'mode', 'update',
      'baseRevision', p_expected_revision,
      'content', p_text
    )
  );

  insert into public.project_chat_turns (
    project_id, workspace_id, user_id, conversation_id, pinned_card_id, role,
    content, source_text, idempotency_key, draft_revision, draft_parent_turn_id,
    draft_content_hash, post_id
  ) values (
    p_project_id, p_workspace_id, p_user_id, p_conversation_id, null, 'assistant',
    v_turn_content::text, p_text, null, v_revision, v_parent.id,
    v_content_hash, p_post_id
  ) returning id into v_turn_id;

  update public.posts
  set source_chat_turn_id = v_turn_id,
      source_text = p_text,
      content_hash = v_content_hash,
      draft_revision = v_revision,
      product_link_included = v_post.product_link_included,
      product_link_manual = v_post.product_link_manual,
      product_link_recommendation = v_post.product_link_recommendation,
      product_link_reason = v_post.product_link_reason,
      product_link_recommendation_revision = v_post.product_link_recommendation_revision,
      updated_at = now()
  where id = p_post_id;

  update public.composer_conversations conversation
  set input_state = conversation.input_state || jsonb_build_object(
        'selectedPost', jsonb_build_object('postId', p_post_id, 'revision', v_revision)
      ),
      input_revision = conversation.input_revision + 1,
      updated_at = now()
  where conversation.id = p_conversation_id
    and conversation.user_id = p_user_id
    and conversation.workspace_id = p_workspace_id
    and conversation.project_id = p_project_id;
  if not found then raise exception 'conversation_not_found'; end if;

  return jsonb_build_object(
    'outcome', 'saved',
    'turnId', v_turn_id,
    'postId', p_post_id,
    'revision', v_revision,
    'text', p_text
  );
end;
$$;
revoke all on function public.save_post_manual_revision(uuid, uuid, uuid, uuid, uuid, integer, text)
  from public, anon, authenticated;
grant execute on function public.save_post_manual_revision(uuid, uuid, uuid, uuid, uuid, integer, text)
  to service_role;

create or replace function public.history_conversation_page(
  p_workspace_id uuid, p_project_id uuid, p_cursor_latest_at timestamptz default null,
  p_cursor_conversation_id uuid default null, p_limit integer default 20
) returns table(conversation_id uuid, latest_at timestamptz, latest_turn_id uuid, role text, content text, pinned_card_id uuid, attachments jsonb)
language sql stable security invoker set search_path = public as $$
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
        when x.kind = 'own_draft' then (
          exists(select 1 from legacy_ready_post_history h where h.id::text = x.ref and h.project_id = p_project_id and h.workspace_id = p_workspace_id)
          or exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.type = 'post')
        )
        when x.kind = 'opportunity' then x.source_snapshot is not null or exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.type = 'opportunity')
        when x.kind = 'donor_post' then x.source_snapshot is not null or exists(select 1 from donor_post_pool donor where donor.x_post_id = x.ref)
        when x.kind = 'bookmark' then x.source_snapshot is not null or exists(select 1 from x_bookmarks bookmark where bookmark.id::text = x.ref and bookmark.workspace_id = p_workspace_id and bookmark.user_id = ut.user_id)
        else false
      end
    ) order by x.ordinal) attachments
    from composer_turn_attachments x join project_chat_turns ut on ut.id = x.turn_id
    where ut.conversation_id = c.conversation_id and ut.project_id = p_project_id and ut.workspace_id = p_workspace_id
      and ut.role = 'user' and ut.id = (select t2.id from project_chat_turns t2 join composer_turn_attachments x2 on x2.turn_id = t2.id
        where t2.conversation_id = c.conversation_id and t2.project_id = p_project_id and t2.workspace_id = p_workspace_id
        order by t2.created_at desc, t2.id desc limit 1)
  ) a on true
  where p_cursor_latest_at is null or (c.latest_at, c.conversation_id) < (p_cursor_latest_at, p_cursor_conversation_id)
  order by c.latest_at desc, c.conversation_id desc limit least(greatest(p_limit, 1), 50) + 1;
$$;

commit;
