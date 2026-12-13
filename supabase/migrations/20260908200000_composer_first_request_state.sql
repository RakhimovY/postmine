create or replace function public.composer_first_request_state(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid
)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_state text;
begin
  select case
    when c.promoted_at is null
      and exists (
        select 1
        from public.project_chat_turns t
        where t.user_id = p_user_id
          and t.conversation_id = c.id
          and t.idempotency_key = c.first_request_id::text
          and t.role = 'user'
      )
      and not exists (
        select 1
        from public.project_chat_turns t
        where t.user_id = p_user_id
          and t.conversation_id = c.id
          and t.role = 'assistant'
      )
      and exists (
        select 1
        from public.composer_generation_attempts a
        where a.user_id = p_user_id
          and a.request_id = c.first_request_id::text
          and a.status in ('failed', 'cancelled')
      )
      and not exists (
        select 1
        from public.composer_generation_attempts a
        where a.user_id = p_user_id
          and a.request_id = c.first_request_id::text
          and a.status = 'active'
      )
    then 'spent'
    else 'pristine'
  end
  into v_state
  from public.composer_conversations c
  where c.id = p_conversation_id
    and c.user_id = p_user_id
    and c.workspace_id = p_workspace_id
    and c.project_id = p_project_id;

  if not found then raise exception 'conversation_not_found'; end if;
  return v_state;
end;
$$;

revoke all on function public.composer_first_request_state(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.composer_first_request_state(uuid, uuid, uuid, uuid) to service_role;

create or replace function public.ensure_composer_conversation_identity(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_row public.composer_conversations%rowtype;
begin
  v_row := public.ensure_composer_conversation(
    p_user_id,
    p_workspace_id,
    p_project_id,
    p_conversation_id
  );
  return to_jsonb(v_row) || jsonb_build_object(
    'first_request_state',
    public.composer_first_request_state(p_user_id, p_workspace_id, p_project_id, v_row.id)
  );
end;
$$;

revoke all on function public.ensure_composer_conversation_identity(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.ensure_composer_conversation_identity(uuid, uuid, uuid, uuid) to service_role;

create or replace function public.save_composer_input_identity(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_expected_revision integer,
  p_input_state jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_row public.composer_conversations%rowtype;
begin
  v_row := public.save_composer_input(
    p_user_id,
    p_workspace_id,
    p_project_id,
    p_conversation_id,
    p_expected_revision,
    p_input_state
  );
  return to_jsonb(v_row) || jsonb_build_object(
    'first_request_state',
    public.composer_first_request_state(p_user_id, p_workspace_id, p_project_id, v_row.id)
  );
end;
$$;

revoke all on function public.save_composer_input_identity(uuid, uuid, uuid, uuid, integer, jsonb) from public, anon, authenticated;
grant execute on function public.save_composer_input_identity(uuid, uuid, uuid, uuid, integer, jsonb) to service_role;
