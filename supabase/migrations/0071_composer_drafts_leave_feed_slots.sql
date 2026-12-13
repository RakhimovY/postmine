
drop function if exists public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text, uuid, integer, text, text, text, text, timestamptz, text
);

create function public.commit_composer_assistant_turn(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_idempotency_key text,
  p_turn_content text,
  p_source_text text
) returns table(outcome text)
language plpgsql security definer set search_path = public as $$
begin
  if btrim(p_idempotency_key) = '' or length(p_idempotency_key) > 128 then
    raise exception 'invalid_idempotency_key';
  end if;
  if btrim(p_turn_content) = '' then raise exception 'empty_assistant_turn'; end if;

  if not exists (
    select 1 from projects p
    join workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id
  ) then raise exception 'project_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_idempotency_key, 0));
  if exists (
    select 1 from project_chat_turns t
    where t.user_id = p_user_id and t.idempotency_key = p_idempotency_key and t.role = 'assistant'
  ) then
    return query select 'duplicate'::text;
    return;
  end if;

  insert into project_chat_turns (
    project_id, workspace_id, user_id, conversation_id, pinned_card_id, role,
    content, source_text, idempotency_key
  ) values (
    p_project_id, p_workspace_id, p_user_id, p_conversation_id, null, 'assistant',
    p_turn_content, p_source_text, p_idempotency_key
  );

  return query select 'recorded'::text;
end $$;

revoke all on function public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text
) from public, anon, authenticated;
grant execute on function public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text
) to service_role;
