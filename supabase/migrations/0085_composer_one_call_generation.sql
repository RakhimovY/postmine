
alter table public.project_chat_turns
  add column if not exists draft_revision integer,
  add column if not exists draft_parent_turn_id uuid references public.project_chat_turns(id) on delete restrict,
  add column if not exists draft_content_hash text;

alter table public.project_chat_turns
  drop constraint if exists project_chat_turns_draft_state_valid;
alter table public.project_chat_turns
  add constraint project_chat_turns_draft_state_valid check (
    (draft_revision is null and draft_parent_turn_id is null and draft_content_hash is null)
    or (
      draft_revision is not null
      and draft_revision >= 0
      and draft_content_hash ~ '^[0-9a-f]{64}$'
    )
  );

create index if not exists project_chat_turns_current_draft
  on public.project_chat_turns(workspace_id, project_id, conversation_id, draft_revision desc, created_at desc)
  where role = 'assistant' and draft_revision is not null;

create table if not exists public.composer_generation_attempts (
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id text not null check (btrim(request_id) <> '' and length(request_id) <= 128),
  attempt_number integer not null check (attempt_number > 0),
  status text not null check (status in ('active', 'completed', 'failed', 'cancelled')),
  lease_token uuid not null,
  lease_expires_at timestamptz not null,
  assistant_turn_id uuid references public.project_chat_turns(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, request_id, attempt_number),
  constraint composer_generation_attempt_completion check (
    (status = 'completed' and assistant_turn_id is not null)
    or (status <> 'completed' and assistant_turn_id is null)
  )
);

create index if not exists composer_generation_attempts_active_request
  on public.composer_generation_attempts(user_id, request_id, lease_expires_at)
  where status = 'active';

alter table public.composer_generation_attempts enable row level security;
revoke all on public.composer_generation_attempts from public, anon, authenticated;

create or replace function public.claim_composer_generation_attempt(
  p_user_id uuid,
  p_request_id text,
  p_attempt_number integer,
  p_lease_token uuid,
  p_now timestamptz,
  p_lease_ms integer
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_attempt public.composer_generation_attempts%rowtype;
  v_turn_id uuid;
  v_replaced_stale boolean := false;
  v_latest_attempt_number integer;
  v_turn_content text;
begin
  if btrim(p_request_id) = '' or length(p_request_id) > 128 then raise exception 'invalid_request_id'; end if;
  if p_attempt_number <= 0 then raise exception 'invalid_attempt_number'; end if;
  if p_lease_ms < 1000 or p_lease_ms > 120000 then raise exception 'invalid_lease'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_request_id, 0));

  select t.id, t.content into v_turn_id, v_turn_content
  from public.project_chat_turns t
  where t.user_id = p_user_id
    and t.idempotency_key = p_request_id
    and t.role = 'assistant';
  if found then
    return jsonb_build_object(
      'outcome', 'completed_replay',
      'turn_id', v_turn_id,
      'turn_content', v_turn_content
    );
  end if;

  if not exists (
    select 1 from public.project_chat_turns t
    where t.user_id = p_user_id
      and t.idempotency_key = p_request_id
      and t.role = 'user'
  ) then
    raise exception 'user_turn_not_claimed';
  end if;

  select a.* into v_attempt
  from public.composer_generation_attempts a
  where a.user_id = p_user_id
    and a.request_id = p_request_id
    and a.status = 'active'
  order by a.attempt_number desc
  limit 1
  for update;
  if found then
    if v_attempt.lease_expires_at > p_now then
      return jsonb_build_object('outcome', 'active_duplicate');
    end if;
    if v_attempt.attempt_number = p_attempt_number then
      update public.composer_generation_attempts
      set lease_token = p_lease_token,
          lease_expires_at = p_now + make_interval(secs => p_lease_ms::double precision / 1000),
          updated_at = p_now
      where user_id = p_user_id
        and request_id = p_request_id
        and attempt_number = p_attempt_number
        and status = 'active'
        and lease_token = v_attempt.lease_token;
      if not found then raise exception 'attempt_takeover_lost'; end if;
      return jsonb_build_object('outcome', 'stale_takeover');
    end if;
    if p_attempt_number < v_attempt.attempt_number then
      return jsonb_build_object('outcome', 'terminal_duplicate');
    end if;
    update public.composer_generation_attempts
    set status = 'failed',
        updated_at = p_now
    where user_id = p_user_id
      and request_id = p_request_id
      and attempt_number = v_attempt.attempt_number
      and status = 'active'
      and lease_token = v_attempt.lease_token;
    if not found then raise exception 'attempt_takeover_lost'; end if;
    v_replaced_stale := true;
  end if;

  select a.* into v_attempt
  from public.composer_generation_attempts a
  where a.user_id = p_user_id
    and a.request_id = p_request_id
    and a.attempt_number = p_attempt_number;
  if found then return jsonb_build_object('outcome', 'terminal_duplicate'); end if;

  select max(a.attempt_number) into v_latest_attempt_number
  from public.composer_generation_attempts a
  where a.user_id = p_user_id
    and a.request_id = p_request_id;
  if v_latest_attempt_number is not null and p_attempt_number <= v_latest_attempt_number then
    return jsonb_build_object('outcome', 'terminal_duplicate');
  end if;

  insert into public.composer_generation_attempts (
    user_id, request_id, attempt_number, status, lease_token, lease_expires_at, created_at, updated_at
  ) values (
    p_user_id,
    p_request_id,
    p_attempt_number,
    'active',
    p_lease_token,
    p_now + make_interval(secs => p_lease_ms::double precision / 1000),
    p_now,
    p_now
  );
  return jsonb_build_object(
    'outcome',
    case when v_replaced_stale then 'stale_takeover' else 'allowed' end
  );
end
$$;

revoke all on function public.claim_composer_generation_attempt(
  uuid, text, integer, uuid, timestamptz, integer
) from public, anon, authenticated;
grant execute on function public.claim_composer_generation_attempt(
  uuid, text, integer, uuid, timestamptz, integer
) to service_role;

create or replace function public.finish_composer_generation_attempt(
  p_user_id uuid,
  p_request_id text,
  p_attempt_number integer,
  p_lease_token uuid,
  p_status text
) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if p_status not in ('failed', 'cancelled') then raise exception 'invalid_attempt_status'; end if;
  update public.composer_generation_attempts
  set status = p_status, updated_at = now()
  where user_id = p_user_id
    and request_id = p_request_id
    and attempt_number = p_attempt_number
    and status = 'active'
    and lease_token = p_lease_token;
  return found;
end
$$;

revoke all on function public.finish_composer_generation_attempt(
  uuid, text, integer, uuid, text
) from public, anon, authenticated;
grant execute on function public.finish_composer_generation_attempt(
  uuid, text, integer, uuid, text
) to service_role;

create or replace function public.commit_composer_generation(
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
  p_content_hash text
) returns table(outcome text, turn_id uuid, revision integer, content text)
language plpgsql security definer set search_path = public as $$
declare
  v_attempt public.composer_generation_attempts%rowtype;
  v_turn_id uuid;
  v_existing_content text;
  v_parent_revision integer;
  v_latest_draft_id uuid;
  v_revision integer;
begin
  if btrim(p_request_id) = '' or length(p_request_id) > 128 then raise exception 'invalid_request_id'; end if;
  if btrim(p_turn_content) = '' then raise exception 'empty_assistant_turn'; end if;
  if p_mode not in ('no_draft', 'create', 'update') then raise exception 'invalid_draft_mode'; end if;
  if p_mode = 'no_draft' and (
    p_expected_draft_turn_id is not null or p_expected_revision is not null
    or p_draft_content is not null or p_content_hash is not null
  ) then raise exception 'invalid_no_draft_boundary'; end if;
  if p_mode = 'create' and (
    p_expected_draft_turn_id is not null or p_expected_revision <> -1
    or btrim(coalesce(p_draft_content, '')) = '' or p_content_hash !~ '^[0-9a-f]{64}$'
  ) then raise exception 'invalid_create_boundary'; end if;
  if p_mode = 'update' and (
    p_expected_draft_turn_id is null or p_expected_revision is null or p_expected_revision < 0
    or btrim(coalesce(p_draft_content, '')) = '' or p_content_hash !~ '^[0-9a-f]{64}$'
  ) then raise exception 'invalid_update_boundary'; end if;

  perform 1
  from public.projects p
  join public.workspace_members wm on wm.workspace_id = p.workspace_id
  where p.id = p_project_id
    and p.workspace_id = p_workspace_id
    and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_request_id, 0));

  select t.id, t.content into v_turn_id, v_existing_content
  from public.project_chat_turns t
  where t.user_id = p_user_id
    and t.idempotency_key = p_request_id
    and t.role = 'assistant';
  if found then
    return query select 'duplicate'::text, v_turn_id, t.draft_revision, v_existing_content
      from public.project_chat_turns t where t.id = v_turn_id;
    return;
  end if;

  select a.* into v_attempt
  from public.composer_generation_attempts a
  where a.user_id = p_user_id
    and a.request_id = p_request_id
    and a.attempt_number = p_attempt_number
  for update;
  if not found or v_attempt.status <> 'active' or v_attempt.lease_token <> p_lease_token then
    raise exception 'attempt_not_owned';
  end if;

  select t.id into v_latest_draft_id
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
    if v_latest_draft_id is distinct from p_expected_draft_turn_id then raise exception 'draft_snapshot_changed'; end if;
    select t.draft_revision into v_parent_revision
    from public.project_chat_turns t
    where t.id = p_expected_draft_turn_id
      and t.user_id = p_user_id
      and t.workspace_id = p_workspace_id
      and t.project_id = p_project_id
      and t.conversation_id = p_conversation_id
      and t.role = 'assistant'
    for update;
    if not found or v_parent_revision is distinct from p_expected_revision then raise exception 'draft_snapshot_changed'; end if;
    v_revision := p_expected_revision + 1;
  else
    v_revision := null;
  end if;

  insert into public.project_chat_turns (
    project_id, workspace_id, user_id, conversation_id, pinned_card_id, role,
    content, source_text, idempotency_key,
    draft_revision, draft_parent_turn_id, draft_content_hash
  ) values (
    p_project_id, p_workspace_id, p_user_id, p_conversation_id, null, 'assistant',
    p_turn_content, null, p_request_id,
    v_revision,
    case when p_mode = 'update' then p_expected_draft_turn_id else null end,
    p_content_hash
  ) returning id into v_turn_id;

  update public.composer_generation_attempts
  set status = 'completed', assistant_turn_id = v_turn_id, updated_at = now()
  where user_id = p_user_id
    and request_id = p_request_id
    and attempt_number = p_attempt_number
    and status = 'active'
    and lease_token = p_lease_token;
  if not found then raise exception 'attempt_completion_lost'; end if;

  return query select
    case when p_mode = 'update' then 'updated'::text else 'recorded'::text end,
    v_turn_id,
    v_revision,
    p_draft_content;
end
$$;

revoke all on function public.commit_composer_generation(
  uuid, uuid, uuid, uuid, text, integer, uuid, text, text, uuid, integer, text, text
) from public, anon, authenticated;
grant execute on function public.commit_composer_generation(
  uuid, uuid, uuid, uuid, text, integer, uuid, text, text, uuid, integer, text, text
) to service_role;
