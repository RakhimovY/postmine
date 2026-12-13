
create or replace function public.commit_composer_assistant_turn(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_idempotency_key text,
  p_turn_content text,
  p_source_text text,
  p_card_id uuid,
  p_expected_revision integer,
  p_draft_content text,
  p_content_hash text,
  p_create_direction text,
  p_create_angle text,
  p_next_at timestamptz,
  p_locale text
) returns table(outcome text, card_id uuid, revision integer, content text)
language plpgsql security definer set search_path = public as $$
declare
  v_card_id uuid;
  v_slot integer;
  v_is_anonymous boolean;
begin
  if btrim(p_idempotency_key) = '' or length(p_idempotency_key) > 128 then
    raise exception 'invalid_idempotency_key';
  end if;
  if btrim(p_turn_content) = '' then raise exception 'empty_assistant_turn'; end if;

  select coalesce(u.is_anonymous, false) into v_is_anonymous from projects p
  join workspace_members wm on wm.workspace_id = p.workspace_id
  join auth.users u on u.id = wm.user_id
  where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;
  if p_draft_content is not null and v_is_anonymous then raise exception 'anonymous_draft_write_forbidden'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_idempotency_key, 0));
  select t.pinned_card_id into v_card_id
  from project_chat_turns t
  where t.user_id = p_user_id and t.idempotency_key = p_idempotency_key and t.role = 'assistant';
  if found then
    return query select 'duplicate'::text, f.id, f.draft_revision, f.content
      from agents_feed f where f.id = v_card_id and f.workspace_id = p_workspace_id and f.project_id = p_project_id;
    if not found then return query select 'duplicate'::text, null::uuid, null::integer, null::text; end if;
    return;
  end if;

  v_card_id := p_card_id;
  if p_draft_content is not null and p_card_id is not null then
    update agents_feed f set
      content = p_draft_content,
      content_hash = p_content_hash,
      draft_revision = f.draft_revision + 1,
      source_thread = jsonb_set(coalesce(f.source_thread, '{}'::jsonb), '{generation}',
        coalesce(f.source_thread->'generation', '{}'::jsonb) || jsonb_build_object('editedAt', clock_timestamp()), true)
    where f.id = p_card_id and f.workspace_id = p_workspace_id and f.project_id = p_project_id
      and f.type = 'post' and f.status = 'current' and f.draft_revision = p_expected_revision;
    if not found then raise exception 'draft_changed'; end if;
  elsif p_draft_content is not null then
    if p_create_direction not in ('build_in_public', 'cases_results') then raise exception 'invalid_create_direction'; end if;
    select slot into v_slot from generate_series(0, 2) slot
    where not exists (
      select 1 from agents_feed f where f.project_id = p_project_id
        and f.direction = p_create_direction and f.slot_index = slot
        and f.type = 'post' and f.status = 'current'
    ) order by slot limit 1;
    if v_slot is null then raise exception 'no_free_slot'; end if;
    insert into agents_feed (
      workspace_id, project_id, platform, direction, type, content, content_hash,
      angle, score, status, locale, slot_index, next_at, source_thread
    ) values (
      p_workspace_id, p_project_id, 'x', p_create_direction, 'post', p_draft_content,
      p_content_hash, p_create_angle, 0, 'current', coalesce(p_locale, 'en'), v_slot, p_next_at,
      jsonb_build_object('generation', jsonb_build_object(
        'editedAt', clock_timestamp(), 'conversationId', p_conversation_id
      ))
    ) returning id into v_card_id;
  end if;

  insert into project_chat_turns (
    project_id, workspace_id, user_id, conversation_id, pinned_card_id, role,
    content, source_text, idempotency_key
  ) values (
    p_project_id, p_workspace_id, p_user_id, p_conversation_id, v_card_id,
    'assistant', p_turn_content, p_source_text, p_idempotency_key
  );

  if v_card_id is null then
    return query select 'recorded'::text, null::uuid, null::integer, null::text;
  else
    return query select
      case when p_draft_content is null then 'recorded'::text
           when p_card_id is null then 'created'::text else 'updated'::text end,
      f.id, f.draft_revision, f.content
    from agents_feed f where f.id = v_card_id;
  end if;
end $$;

revoke all on function public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text, uuid, integer, text, text, text, text, timestamptz, text
) from public, anon, authenticated;
grant execute on function public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text, uuid, integer, text, text, text, text, timestamptz, text
) to service_role;
