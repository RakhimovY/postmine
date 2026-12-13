
alter table public.project_chat_turns
  add column if not exists user_id uuid references auth.users(id) on delete cascade,
  add column if not exists idempotency_key text;

update public.project_chat_turns t
set user_id = w.owner_id
from public.workspaces w
where t.workspace_id = w.id and t.user_id is null;

alter table public.project_chat_turns alter column user_id set not null;

create unique index if not exists project_chat_turns_user_request_role
  on public.project_chat_turns(user_id, idempotency_key, role)
  where idempotency_key is not null;
create index if not exists project_chat_turns_user_created
  on public.project_chat_turns(user_id, created_at)
  where role = 'user';

create or replace function public.claim_composer_chat_turn(
  p_user_id uuid,
  p_project_id uuid,
  p_workspace_id uuid,
  p_conversation_id uuid,
  p_pinned_card_id uuid,
  p_content text,
  p_source_text text,
  p_idempotency_key text,
  p_is_anonymous boolean,
  p_lifetime_limit integer,
  p_daily_limit integer,
  p_monthly_limit integer,
  p_now timestamptz
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_daily integer;
  v_monthly integer;
  v_lifetime integer;
begin
  if btrim(p_idempotency_key) = '' or length(p_idempotency_key) > 128 then
    raise exception 'invalid_idempotency_key';
  end if;

  if not exists (
    select 1 from projects p
    join workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id
  ) then
    raise exception 'project_not_found';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  if exists (
    select 1 from project_chat_turns
    where user_id = p_user_id and idempotency_key = p_idempotency_key and role = 'user'
  ) then
    return 'duplicate';
  end if;

  if p_is_anonymous then
    select count(*) into v_lifetime from project_chat_turns
      where user_id = p_user_id and role = 'user';
    if p_lifetime_limit is null or v_lifetime >= p_lifetime_limit then return 'guest_lifetime'; end if;
  else
    select
      count(*) filter (where created_at >= date_trunc('day', p_now at time zone 'utc') at time zone 'utc'),
      count(*) filter (where created_at >= date_trunc('month', p_now at time zone 'utc') at time zone 'utc')
    into v_daily, v_monthly
    from project_chat_turns where user_id = p_user_id and role = 'user';

    if p_daily_limit is null or v_daily >= p_daily_limit then return 'daily'; end if;
    if p_monthly_limit is null or v_monthly >= p_monthly_limit then return 'monthly'; end if;
  end if;

  insert into project_chat_turns (
    project_id, workspace_id, user_id, conversation_id, pinned_card_id, role,
    content, source_text, idempotency_key
  ) values (
    p_project_id, p_workspace_id, p_user_id, p_conversation_id, p_pinned_card_id,
    'user', p_content, p_source_text, p_idempotency_key
  );
  return 'allowed';
end $$;

revoke all on function public.claim_composer_chat_turn(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, integer, integer, integer, timestamptz) from public, anon, authenticated;
grant execute on function public.claim_composer_chat_turn(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, integer, integer, integer, timestamptz) to service_role;
