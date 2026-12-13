create or replace function public.ensure_composer_conversation(p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_conversation_id uuid default null)
returns public.composer_conversations language plpgsql security definer set search_path = public, private as $$
declare v_row public.composer_conversations%rowtype;
begin
  perform 1 from public.projects p join public.workspace_members m on m.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and m.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_project_id::text, 916));
  if p_conversation_id is null then
    select * into v_row from public.composer_conversations
      where user_id = p_user_id and project_id = p_project_id and promoted_at is null;
    if found then
      if public.composer_first_request_state(p_user_id, p_workspace_id, p_project_id, v_row.id) <> 'spent' then
        return v_row;
      end if;
      update public.composer_conversations set promoted_at = now() where id = v_row.id;
    end if;
    insert into public.composer_conversations(user_id, workspace_id, project_id)
      values(p_user_id, p_workspace_id, p_project_id) returning * into v_row;
    return v_row;
  end if;
  select * into v_row from public.composer_conversations where id = p_conversation_id for update;
  if found then
    if v_row.user_id <> p_user_id or v_row.project_id <> p_project_id or v_row.workspace_id <> p_workspace_id then
      raise exception 'conversation_not_found';
    end if;
    return v_row;
  end if;
  if not exists (select 1 from public.project_chat_turns where conversation_id = p_conversation_id
    and user_id = p_user_id and project_id = p_project_id and workspace_id = p_workspace_id)
    or exists (select 1 from public.project_chat_turns where conversation_id = p_conversation_id
      and (user_id <> p_user_id or project_id <> p_project_id or workspace_id <> p_workspace_id)) then
    raise exception 'conversation_not_found';
  end if;
  insert into public.composer_conversations(id, user_id, workspace_id, project_id, promoted_at)
    values(p_conversation_id, p_user_id, p_workspace_id, p_project_id, now()) returning * into v_row;
  return v_row;
end;
$$;
