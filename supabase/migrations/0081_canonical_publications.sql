
alter table public.agents_feed
  add column if not exists publication_identity_id uuid default gen_random_uuid();

update public.agents_feed
set publication_identity_id = gen_random_uuid()
where publication_identity_id is null;

alter table public.agents_feed
  alter column publication_identity_id set default gen_random_uuid(),
  alter column publication_identity_id set not null;

create unique index if not exists agents_feed_publication_identity_unique
  on public.agents_feed(publication_identity_id);

create or replace function public.rotate_agents_feed_publication_identity()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.content is distinct from new.content
    or old.content_hash is distinct from new.content_hash
    or old.draft_revision is distinct from new.draft_revision then
    new.publication_identity_id := gen_random_uuid();
  end if;
  return new;
end
$$;

drop trigger if exists agents_feed_rotate_publication_identity on public.agents_feed;
create trigger agents_feed_rotate_publication_identity
  before update on public.agents_feed
  for each row execute function public.rotate_agents_feed_publication_identity();

create table if not exists public.canonical_publications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  project_id uuid not null,
  actor_user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform = 'x'),
  canonical_source_kind text not null check (canonical_source_kind in ('agent_feed_card', 'assistant_turn')),
  canonical_source_id uuid not null,
  card_id uuid,
  assistant_turn_id uuid,
  content_snapshot text not null check (btrim(content_snapshot) <> ''),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  publication_method text not null check (publication_method in ('manual_copy_open', 'postmine_x')),
  manual_copy_open_at timestamptz,
  published_at timestamptz not null,
  externally_verified boolean not null,
  publication_url text,
  metrics jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint canonical_publications_project_owner_fk
    foreign key (project_id, workspace_id)
    references public.projects(id, workspace_id) on delete cascade,
  constraint canonical_publications_source_shape check (
    (canonical_source_kind = 'agent_feed_card' and card_id is not null)
    or
    (canonical_source_kind = 'assistant_turn' and card_id is null and assistant_turn_id = canonical_source_id)
  ),
  constraint canonical_publications_method_truth check (
    (
      publication_method = 'manual_copy_open'
      and manual_copy_open_at is not null
      and externally_verified is false
      and publication_url is null
      and metrics is null
    )
    or
    (
      publication_method = 'postmine_x'
      and externally_verified is true
      and (publication_url is null or publication_url ~ '^https?://')
    )
  ),
  constraint canonical_publications_metrics_shape check (
    metrics is null
    or (
      jsonb_typeof(metrics) = 'object'
      and metrics - array['views', 'likes', 'replies', 'reposts'] = '{}'::jsonb
      and (metrics->'views' is null or jsonb_typeof(metrics->'views') = 'null'
        or (jsonb_typeof(metrics->'views') = 'number' and (metrics->>'views')::numeric >= 0))
      and (metrics->'likes' is null or jsonb_typeof(metrics->'likes') = 'null'
        or (jsonb_typeof(metrics->'likes') = 'number' and (metrics->>'likes')::numeric >= 0))
      and (metrics->'replies' is null or jsonb_typeof(metrics->'replies') = 'null'
        or (jsonb_typeof(metrics->'replies') = 'number' and (metrics->>'replies')::numeric >= 0))
      and (metrics->'reposts' is null or jsonb_typeof(metrics->'reposts') = 'null'
        or (jsonb_typeof(metrics->'reposts') = 'number' and (metrics->>'reposts')::numeric >= 0))
    )
  ),
  constraint canonical_publications_identity_unique
    unique (workspace_id, project_id, platform, canonical_source_kind, canonical_source_id)
);

create index if not exists canonical_publications_card_read
  on public.canonical_publications(workspace_id, project_id, card_id)
  where card_id is not null;
create index if not exists canonical_publications_turn_read
  on public.canonical_publications(workspace_id, project_id, assistant_turn_id)
  where assistant_turn_id is not null;

create or replace function public.guard_canonical_publication_snapshot()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.workspace_id is distinct from new.workspace_id
    or old.project_id is distinct from new.project_id
    or old.platform is distinct from new.platform
    or old.canonical_source_kind is distinct from new.canonical_source_kind
    or old.canonical_source_id is distinct from new.canonical_source_id
    or old.card_id is distinct from new.card_id
    or old.assistant_turn_id is distinct from new.assistant_turn_id
    or old.content_snapshot is distinct from new.content_snapshot
    or old.content_hash is distinct from new.content_hash
    or old.actor_user_id is distinct from new.actor_user_id then
    raise exception 'canonical_publication_immutable';
  end if;
  new.updated_at := clock_timestamp();
  return new;
end
$$;

drop trigger if exists canonical_publications_guard_snapshot on public.canonical_publications;
create trigger canonical_publications_guard_snapshot
  before update on public.canonical_publications
  for each row execute function public.guard_canonical_publication_snapshot();

alter table public.canonical_publications enable row level security;

drop policy if exists canonical_publications_member_read on public.canonical_publications;
create policy canonical_publications_member_read on public.canonical_publications for select
  using (workspace_id in (select private.user_workspace_ids()));

drop policy if exists canonical_publications_permanent_users_only on public.canonical_publications;
create policy canonical_publications_permanent_users_only on public.canonical_publications
  as restrictive for select
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

revoke all on public.canonical_publications from public, anon;
grant select on public.canonical_publications to authenticated;
revoke insert, update, delete on public.canonical_publications from public, anon, authenticated;

create or replace function public.write_canonical_publication(
  p_actor_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_platform text,
  p_canonical_source_kind text,
  p_canonical_source_id uuid,
  p_card_id uuid,
  p_assistant_turn_id uuid,
  p_content_snapshot text,
  p_content_hash text,
  p_publication_method text,
  p_published_at timestamptz,
  p_publication_url text,
  p_metrics jsonb
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_existing public.canonical_publications;
  v_written public.canonical_publications;
begin
  perform 1
  from public.projects p
  join public.workspace_members wm on wm.workspace_id = p.workspace_id
  where p.id = p_project_id
    and p.workspace_id = p_workspace_id
    and wm.user_id = p_actor_user_id;
  if not found then raise exception 'publication_owner_not_found'; end if;

  if p_canonical_source_kind = 'agent_feed_card' then
    perform 1 from public.agents_feed f
    where f.id = p_card_id
      and f.publication_identity_id = p_canonical_source_id
      and f.workspace_id = p_workspace_id
      and f.project_id = p_project_id
      and f.type = 'post';
    if not found then raise exception 'publication_source_not_found'; end if;
  elsif p_canonical_source_kind = 'assistant_turn' then
    if p_card_id is not null or p_assistant_turn_id is distinct from p_canonical_source_id then
      raise exception 'publication_source_invalid';
    end if;
  else
    raise exception 'publication_source_invalid';
  end if;

  if p_assistant_turn_id is not null then
    perform 1 from public.project_chat_turns t
    where t.id = p_assistant_turn_id
      and t.workspace_id = p_workspace_id
      and t.project_id = p_project_id
      and t.user_id = p_actor_user_id
      and t.role = 'assistant'
      and (p_canonical_source_kind <> 'agent_feed_card' or t.pinned_card_id = p_card_id);
    if not found then raise exception 'publication_turn_not_found'; end if;
  end if;

  insert into public.canonical_publications (
    workspace_id, project_id, actor_user_id, platform,
    canonical_source_kind, canonical_source_id, card_id, assistant_turn_id,
    content_snapshot, content_hash, publication_method, manual_copy_open_at,
    published_at, externally_verified, publication_url, metrics
  ) values (
    p_workspace_id, p_project_id, p_actor_user_id, p_platform,
    p_canonical_source_kind, p_canonical_source_id, p_card_id, p_assistant_turn_id,
    p_content_snapshot, p_content_hash, p_publication_method,
    case when p_publication_method = 'manual_copy_open' then p_published_at else null end,
    p_published_at, p_publication_method = 'postmine_x', p_publication_url, p_metrics
  )
  on conflict (workspace_id, project_id, platform, canonical_source_kind, canonical_source_id)
  do nothing
  returning * into v_written;

  if v_written.id is not null then
    return jsonb_build_object('outcome', 'created', 'record', to_jsonb(v_written));
  end if;

  select * into v_existing
  from public.canonical_publications
  where workspace_id = p_workspace_id
    and project_id = p_project_id
    and platform = p_platform
    and canonical_source_kind = p_canonical_source_kind
    and canonical_source_id = p_canonical_source_id;

  if v_existing.content_hash is distinct from p_content_hash
    or v_existing.content_snapshot is distinct from p_content_snapshot then
    return jsonb_build_object('outcome', 'content_conflict', 'record', to_jsonb(v_existing));
  end if;

  if p_publication_method = 'postmine_x' then
    update public.canonical_publications
    set publication_method = 'postmine_x',
        published_at = p_published_at,
        externally_verified = true,
        publication_url = p_publication_url,
        metrics = p_metrics
    where id = v_existing.id
      and publication_method = 'manual_copy_open'
      and externally_verified is false
    returning * into v_written;

    if v_written.id is not null then
      return jsonb_build_object('outcome', 'upgraded', 'record', to_jsonb(v_written));
    end if;
  end if;

  return jsonb_build_object('outcome', 'existing', 'record', to_jsonb(v_existing));
end
$$;

revoke all on function public.write_canonical_publication(
  uuid, uuid, uuid, text, text, uuid, uuid, uuid, text, text, text, timestamptz, text, jsonb
) from public, anon, authenticated;
grant execute on function public.write_canonical_publication(
  uuid, uuid, uuid, text, text, uuid, uuid, uuid, text, text, text, timestamptz, text, jsonb
) to service_role;
