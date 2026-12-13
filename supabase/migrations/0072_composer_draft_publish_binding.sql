
alter table public.posts
  add column if not exists source_chat_turn_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'posts_source_chat_turn_fk'
      and conrelid = 'public.posts'::regclass
  ) then
    alter table public.posts
      add constraint posts_source_chat_turn_fk
      foreign key (source_chat_turn_id) references public.project_chat_turns(id) on delete set null;
  end if;
end $$;

create unique index if not exists posts_source_chat_turn_unique
  on public.posts(source_chat_turn_id)
  where source_chat_turn_id is not null;

drop function if exists public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text
);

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
  p_content_hash text
) returns table(outcome text, turn_id uuid, card_id uuid, revision integer, content text)
language plpgsql security definer set search_path = public as $$
declare
  v_card_id uuid;
  v_turn_id uuid;
  v_is_anonymous boolean;
begin
  if btrim(p_idempotency_key) = '' or length(p_idempotency_key) > 128 then
    raise exception 'invalid_idempotency_key';
  end if;
  if btrim(p_turn_content) = '' then raise exception 'empty_assistant_turn'; end if;

  select coalesce(u.is_anonymous, false) into v_is_anonymous
  from projects p
  join workspace_members wm on wm.workspace_id = p.workspace_id
  join auth.users u on u.id = wm.user_id
  where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;
  if p_draft_content is not null and v_is_anonymous then
    raise exception 'anonymous_draft_write_forbidden';
  end if;
  if p_draft_content is not null and p_card_id is null then
    raise exception 'unpinned_feed_draft_forbidden';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_idempotency_key, 0));
  select t.id, t.pinned_card_id into v_turn_id, v_card_id
  from project_chat_turns t
  where t.user_id = p_user_id and t.idempotency_key = p_idempotency_key and t.role = 'assistant';
  if found then
    if v_card_id is null then
      return query select 'duplicate'::text, v_turn_id, null::uuid, null::integer, null::text;
    else
      return query select 'duplicate'::text, v_turn_id, f.id, f.draft_revision, f.content
        from agents_feed f
        where f.id = v_card_id and f.workspace_id = p_workspace_id and f.project_id = p_project_id;
      if not found then
        return query select 'duplicate'::text, v_turn_id, null::uuid, null::integer, null::text;
      end if;
    end if;
    return;
  end if;

  v_card_id := p_card_id;
  if p_draft_content is not null then
    update agents_feed f set
      content = p_draft_content,
      content_hash = p_content_hash,
      draft_revision = f.draft_revision + 1,
      source_thread = jsonb_set(
        coalesce(f.source_thread, '{}'::jsonb),
        '{generation}',
        coalesce(f.source_thread->'generation', '{}'::jsonb)
          || jsonb_build_object('editedAt', clock_timestamp()),
        true
      )
    where f.id = p_card_id
      and f.workspace_id = p_workspace_id
      and f.project_id = p_project_id
      and f.type = 'post'
      and f.status = 'current'
      and f.draft_revision = p_expected_revision;
    if not found then raise exception 'draft_changed'; end if;
  end if;

  insert into project_chat_turns (
    project_id, workspace_id, user_id, conversation_id, pinned_card_id, role,
    content, source_text, idempotency_key
  ) values (
    p_project_id, p_workspace_id, p_user_id, p_conversation_id, v_card_id,
    'assistant', p_turn_content, p_source_text, p_idempotency_key
  ) returning id into v_turn_id;

  if v_card_id is null then
    return query select 'recorded'::text, v_turn_id, null::uuid, null::integer, null::text;
  else
    return query select
      case when p_draft_content is null then 'recorded'::text else 'updated'::text end,
      v_turn_id, f.id, f.draft_revision, f.content
    from agents_feed f where f.id = v_card_id;
  end if;
end $$;

revoke all on function public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text, uuid, integer, text, text
) from public, anon, authenticated;
grant execute on function public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text, uuid, integer, text, text
) to service_role;
