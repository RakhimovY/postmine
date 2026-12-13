
create or replace function public.history_conversation_page(
  p_workspace_id uuid,
  p_project_id uuid,
  p_cursor_latest_at timestamptz default null,
  p_cursor_conversation_id uuid default null,
  p_limit integer default 20
) returns table(
  conversation_id uuid,
  latest_at timestamptz,
  latest_turn_id uuid,
  role text,
  content text,
  pinned_card_id uuid
)
language sql
stable
security invoker
set search_path = public
as $$
  with ranked as (
    select
      t.id,
      t.conversation_id,
      t.role,
      t.content,
      t.created_at,
      row_number() over (
        partition by t.conversation_id
        order by t.created_at desc, t.id desc
      ) as latest_rank,
      first_value(t.pinned_card_id) over (
        partition by t.conversation_id
        order by (t.pinned_card_id is not null) desc, t.created_at desc, t.id desc
      ) as latest_pinned_card_id
    from public.project_chat_turns t
    where t.workspace_id = p_workspace_id
      and t.project_id = p_project_id
      and t.role in ('user', 'assistant')
  ), conversations as (
    select
      r.conversation_id,
      r.created_at as latest_at,
      r.id as latest_turn_id,
      r.role,
      r.content,
      r.latest_pinned_card_id as pinned_card_id
    from ranked r
    where r.latest_rank = 1
  )
  select c.conversation_id, c.latest_at, c.latest_turn_id, c.role, c.content, c.pinned_card_id
  from conversations c
  where p_cursor_latest_at is null
     or (c.latest_at, c.conversation_id) < (p_cursor_latest_at, p_cursor_conversation_id)
  order by c.latest_at desc, c.conversation_id desc
  limit least(greatest(p_limit, 1), 50) + 1;
$$;

revoke all on function public.history_conversation_page(uuid, uuid, timestamptz, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.history_conversation_page(uuid, uuid, timestamptz, uuid, integer)
  to service_role;
