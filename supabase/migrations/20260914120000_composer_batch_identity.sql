
create table public.composer_batch_collections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  workspace_id uuid not null,
  project_id uuid not null,
  conversation_id uuid not null,
  request_id text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint composer_batch_collections_conversation_scope
    foreign key (conversation_id, user_id, project_id, workspace_id)
    references public.composer_conversations(id, user_id, project_id, workspace_id) on delete cascade,
  constraint composer_batch_collections_scope_key unique (id, user_id, workspace_id, project_id),
  constraint composer_batch_collections_request_key unique (user_id, request_id)
);
create index composer_batch_collections_conversation
  on public.composer_batch_collections(conversation_id, created_at desc, id desc);
alter table public.composer_batch_collections enable row level security;
revoke all on public.composer_batch_collections from anon, authenticated;
grant all on public.composer_batch_collections to service_role;

create table public.composer_batch_slots (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null,
  user_id uuid not null,
  workspace_id uuid not null,
  project_id uuid not null,
  ordinal integer not null check (ordinal >= 0 and ordinal < 20),
  source_kind text not null check (source_kind in ('bookmark', 'inspiration')),
  source_ref text not null,
  generation_status text not null default 'pending'
    check (generation_status in ('pending', 'writing', 'ready', 'failed', 'skipped')),
  post_id uuid references public.posts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint composer_batch_slots_collection_scope
    foreign key (collection_id, user_id, workspace_id, project_id)
    references public.composer_batch_collections(id, user_id, workspace_id, project_id) on delete cascade,
  constraint composer_batch_slots_ordinal_key unique (collection_id, ordinal),
  constraint composer_batch_slots_ready_post check (generation_status <> 'ready' or post_id is not null),
  constraint composer_batch_slots_source_ref_format check (
    case source_kind
      when 'bookmark'
        then source_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      when 'inspiration' then source_ref ~ '^[0-9]{1,30}$'
    end
  )
);
create index composer_batch_slots_collection on public.composer_batch_slots(collection_id, ordinal);
create index composer_batch_slots_post on public.composer_batch_slots(post_id) where post_id is not null;
create index composer_batch_slots_source
  on public.composer_batch_slots(user_id, project_id, source_kind, source_ref);
alter table public.composer_batch_slots enable row level security;
revoke all on public.composer_batch_slots from anon, authenticated;
grant all on public.composer_batch_slots to service_role;

create function public.create_composer_batch_collection(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_request_id text,
  p_sources jsonb
) returns uuid
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_id uuid;
  v_source jsonb;
  v_ordinal integer;
  v_count integer;
begin
  if btrim(coalesce(p_request_id, '')) = '' or length(p_request_id) > 128 then
    raise exception 'invalid_request_id';
  end if;
  if p_sources is null or jsonb_typeof(p_sources) <> 'array' then raise exception 'invalid_sources'; end if;
  v_count := jsonb_array_length(p_sources);
  if v_count < 1 or v_count > 20 then raise exception 'invalid_sources'; end if;

  perform 1 from public.projects p join public.workspace_members m on m.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and m.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_request_id, 922));

  select c.id into v_id from public.composer_batch_collections c
    where c.user_id = p_user_id and c.request_id = p_request_id;
  if found then
    if not exists (
      select 1 from public.composer_batch_collections c
      where c.id = v_id and c.workspace_id = p_workspace_id and c.project_id = p_project_id
        and c.conversation_id = p_conversation_id
    ) then raise exception 'collection_not_found'; end if;
    return v_id;
  end if;

  if not exists (
    select 1 from public.composer_conversations c
    where c.id = p_conversation_id and c.user_id = p_user_id
      and c.project_id = p_project_id and c.workspace_id = p_workspace_id
  ) then raise exception 'conversation_not_found'; end if;

  insert into public.composer_batch_collections(user_id, workspace_id, project_id, conversation_id, request_id)
    values(p_user_id, p_workspace_id, p_project_id, p_conversation_id, p_request_id)
    returning id into v_id;

  for v_source, v_ordinal in
    select value, (ordinality - 1)::integer from jsonb_array_elements(p_sources) with ordinality
  loop
    if jsonb_typeof(v_source) <> 'object'
      or v_source->>'kind' not in ('bookmark', 'inspiration')
      or btrim(coalesce(v_source->>'ref', '')) = ''
    then raise exception 'invalid_sources'; end if;

    if v_source->>'ownerUserId' is distinct from p_user_id::text
      or v_source->>'workspaceId' is distinct from p_workspace_id::text
      or v_source->>'projectId' is distinct from p_project_id::text
    then raise exception 'source_not_owned'; end if;

    if v_source->>'kind' = 'bookmark' and not exists (
      select 1 from public.x_bookmarks b
      where b.id::text = v_source->>'ref'
        and b.user_id = p_user_id and b.workspace_id = p_workspace_id
    ) then raise exception 'source_not_found'; end if;
    if v_source->>'kind' = 'inspiration' and not exists (
      select 1 from public.donor_post_pool d
      where d.x_post_id = v_source->>'ref' and d.eligible and d.post_text is not null
    ) then raise exception 'source_not_found'; end if;

    insert into public.composer_batch_slots(
      collection_id, user_id, workspace_id, project_id, ordinal, source_kind, source_ref
    ) values(
      v_id, p_user_id, p_workspace_id, p_project_id, v_ordinal, v_source->>'kind', v_source->>'ref'
    );
  end loop;

  return v_id;
end;
$$;
revoke all on function public.create_composer_batch_collection(uuid, uuid, uuid, uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.create_composer_batch_collection(uuid, uuid, uuid, uuid, text, jsonb)
  to service_role;

create function public.record_composer_batch_completion(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_collection_id uuid,
  p_slot_id uuid,
  p_generation_status text,
  p_post_id uuid default null
) returns table(
  outcome text,
  slot_id uuid,
  generation_status text,
  post_id uuid,
  draft_revision integer,
  media_revision integer,
  product_link_revision integer
)
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_slot public.composer_batch_slots%rowtype;
  v_prior_status text;
  v_outcome text;
  v_draft integer;
  v_media integer;
  v_link integer;
begin
  if p_generation_status not in ('ready', 'failed', 'skipped') then
    raise exception 'invalid_generation_status';
  end if;
  if (p_generation_status = 'ready') <> (p_post_id is not null) then
    raise exception 'invalid_generation_status';
  end if;

  perform 1 from public.projects p
    join public.workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  select s.* into v_slot from public.composer_batch_slots s
    where s.id = p_slot_id and s.collection_id = p_collection_id
      and s.user_id = p_user_id and s.workspace_id = p_workspace_id and s.project_id = p_project_id
    for update;
  if not found then raise exception 'batch_slot_not_found'; end if;

  if p_post_id is not null and not exists (
    select 1 from public.posts p
    join public.composer_batch_collections c on c.id = v_slot.collection_id
    where p.id = p_post_id and p.author_id = p_user_id
      and p.workspace_id = p_workspace_id and p.project_id = p_project_id
      and p.conversation_id = c.conversation_id
  ) then raise exception 'post_not_found'; end if;

  v_prior_status := v_slot.generation_status;
  if v_prior_status = p_generation_status and v_slot.post_id is not distinct from p_post_id then
    v_outcome := 'duplicate';
  else
    if v_prior_status = 'ready' then raise exception 'batch_slot_settled'; end if;
    update public.composer_batch_slots as s
      set generation_status = p_generation_status,
        post_id = coalesce(p_post_id, s.post_id),
        updated_at = now()
      where s.id = v_slot.id
      returning s.* into v_slot;
    v_outcome := case when v_prior_status in ('pending', 'writing') then 'recorded' else 'updated' end;
  end if;

  select p.draft_revision, p.media_revision, p.product_link_revision
    into v_draft, v_media, v_link
    from public.posts p where p.id = v_slot.post_id;

  return query select v_outcome, v_slot.id, v_slot.generation_status, v_slot.post_id, v_draft, v_media, v_link;
end;
$$;
revoke all on function public.record_composer_batch_completion(uuid, uuid, uuid, uuid, uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.record_composer_batch_completion(uuid, uuid, uuid, uuid, uuid, text, uuid)
  to service_role;
