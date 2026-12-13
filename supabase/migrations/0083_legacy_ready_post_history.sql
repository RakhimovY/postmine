
alter table public.posts
  add column if not exists project_id uuid,
  add column if not exists legacy_ready_post_id uuid;

create table if not exists public.legacy_ready_post_history (
  id uuid primary key,
  workspace_id uuid not null,
  project_id uuid not null,
  platform text not null,
  content text,
  content_hash text,
  direction text,
  angle text,
  status text not null,
  posted_url text,
  engaged_at timestamptz,
  manually_published_at timestamptz,
  draft_revision integer not null,
  publication_identity_id uuid not null,
  source_thread jsonb,
  locale text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  history_visibility_reasons text[] not null default '{}'::text[],
  history_visible boolean generated always as (cardinality(history_visibility_reasons) > 0) stored,
  legacy_row jsonb not null check (jsonb_typeof(legacy_row) = 'object'),
  archived_at timestamptz not null default statement_timestamp(),
  constraint legacy_ready_post_history_owner_fk
    foreign key (project_id, workspace_id)
    references public.projects(id, workspace_id) on delete cascade,
  constraint legacy_ready_post_history_owner_identity_unique
    unique (id, project_id, workspace_id),
  constraint legacy_ready_post_history_publication_identity_unique
    unique (publication_identity_id),
  constraint legacy_ready_post_history_visibility_reason_check check (
    history_visibility_reasons <@ array[
      'publication', 'publish_attempt', 'chat_pin', 'chat_attachment',
      'manual_action', 'edited', 'chat_created'
    ]::text[]
  )
);

create or replace function public.resolve_legacy_post_ownership(p_post_id uuid)
returns table(project_id uuid, legacy_ready_post_id uuid, resolution_source text)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_post public.posts%rowtype;
  v_chat_project uuid;
  v_chat_legacy uuid;
  v_metric_projects uuid[];
  v_metric_legacy_ids uuid[];
  v_permalink_projects uuid[];
  v_permalink_legacy_ids uuid[];
  v_hash_projects uuid[];
  v_hash_legacy_ids uuid[];
  v_candidate_projects uuid[];
  v_default_projects uuid[];
begin
  select * into v_post from public.posts p where p.id = p_post_id;
  if not found then raise exception 'post_ownership_post_not_found'; end if;

  if v_post.source_chat_turn_id is not null then
    select t.project_id, t.pinned_card_id
      into v_chat_project, v_chat_legacy
    from public.project_chat_turns t
    where t.id = v_post.source_chat_turn_id
      and t.workspace_id = v_post.workspace_id;
    if not found then raise exception 'post_ownership_chat_turn_not_found'; end if;
    if v_chat_legacy is not null and not exists (
      select 1 from public.agents_feed f
      where f.id = v_chat_legacy
        and f.workspace_id = v_post.workspace_id
        and f.project_id = v_chat_project
        and f.type = 'post'
    ) then
      raise exception 'post_ownership_chat_card_not_owned';
    end if;
  end if;

  if exists (
    select 1
    from public.post_targets t
    join public.generated_post_x_metrics m on m.target_id = t.id
    join public.agents_feed f on f.id = m.feed_item_id
    where t.post_id = v_post.id
      and (
        m.workspace_id <> v_post.workspace_id
        or f.workspace_id <> v_post.workspace_id
        or f.project_id <> m.project_id
        or f.type <> 'post'
      )
  ) then
    raise exception 'post_ownership_metric_identity_conflict';
  end if;
  select array_agg(distinct m.project_id), array_agg(distinct m.feed_item_id)
    into v_metric_projects, v_metric_legacy_ids
  from public.post_targets t
  join public.generated_post_x_metrics m on m.target_id = t.id
  join public.agents_feed f on f.id = m.feed_item_id
  where t.post_id = v_post.id
    and m.workspace_id = v_post.workspace_id
    and f.workspace_id = v_post.workspace_id
    and f.project_id = m.project_id
    and f.type = 'post';
  if coalesce(cardinality(v_metric_projects), 0) > 1
    or coalesce(cardinality(v_metric_legacy_ids), 0) > 1 then
    raise exception 'post_ownership_metric_ambiguous';
  end if;

  select array_agg(distinct f.project_id), array_agg(distinct f.id)
    into v_permalink_projects, v_permalink_legacy_ids
  from public.post_targets t
  join public.agents_feed f
    on f.workspace_id = v_post.workspace_id
    and f.type = 'post'
    and nullif(f.posted_url, '') = nullif(t.permalink, '')
  where t.post_id = v_post.id
    and nullif(t.permalink, '') is not null;
  if coalesce(cardinality(v_permalink_legacy_ids), 0) > 1 then
    raise exception 'post_ownership_permalink_ambiguous';
  end if;

  select array_agg(distinct f.project_id), array_agg(distinct f.id)
    into v_hash_projects, v_hash_legacy_ids
  from public.agents_feed f
  where nullif(v_post.content_hash, '') is not null
    and f.workspace_id = v_post.workspace_id
    and f.type = 'post'
    and f.content_hash = v_post.content_hash;
  if coalesce(cardinality(v_hash_legacy_ids), 0) > 1 then
    raise exception 'post_ownership_hash_ambiguous';
  end if;

  select array_agg(distinct candidate)
    into v_candidate_projects
  from unnest(array_remove(array[
    v_post.project_id,
    v_chat_project,
    v_metric_projects[1],
    v_permalink_projects[1],
    v_hash_projects[1]
  ]::uuid[], null)) candidate;
  if coalesce(cardinality(v_candidate_projects), 0) > 1 then
    raise exception 'post_ownership_project_conflict';
  end if;

  select array_agg(p.id order by p.id)
    into v_default_projects
  from public.projects p
  where p.workspace_id = v_post.workspace_id and p.is_default;

  project_id := coalesce(
    v_chat_project,
    v_metric_projects[1],
    v_permalink_projects[1],
    v_hash_projects[1],
    v_post.project_id,
    case when cardinality(v_default_projects) = 1 then v_default_projects[1] end
  );
  if project_id is null then raise exception 'post_ownership_unresolved'; end if;

  legacy_ready_post_id := coalesce(
    v_chat_legacy,
    v_metric_legacy_ids[1],
    v_permalink_legacy_ids[1],
    v_hash_legacy_ids[1],
    v_post.legacy_ready_post_id
  );
  resolution_source := case
    when v_chat_project is not null then 'chat_turn'
    when v_metric_projects[1] is not null then 'metric_bridge'
    when v_permalink_projects[1] is not null then 'permalink'
    when v_hash_projects[1] is not null then 'content_hash'
    when v_post.project_id is not null then 'existing'
    else 'workspace_default'
  end;
  return next;
end
$$;

revoke all on function public.resolve_legacy_post_ownership(uuid) from public, anon, authenticated;
grant execute on function public.resolve_legacy_post_ownership(uuid) to service_role;

update public.posts p
set (project_id, legacy_ready_post_id) = (
  select ownership.project_id, ownership.legacy_ready_post_id
  from public.resolve_legacy_post_ownership(p.id) ownership
);

do $$
begin
  if exists (select 1 from public.posts where project_id is null) then
    raise exception 'post_ownership_backfill_incomplete';
  end if;
end
$$;

create index if not exists posts_project_history
  on public.posts(project_id, updated_at desc, id desc);
create index if not exists posts_legacy_ready_post
  on public.posts(legacy_ready_post_id)
  where legacy_ready_post_id is not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'posts_project_owner_fk' and conrelid = 'public.posts'::regclass
  ) then
    alter table public.posts add constraint posts_project_owner_fk
      foreign key (project_id, workspace_id)
      references public.projects(id, workspace_id) on delete cascade;
  end if;
end
$$;

create or replace function public.legacy_ready_post_visibility_reasons(p_feed_item_id uuid)
returns text[]
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_feed public.agents_feed%rowtype;
begin
  select * into v_feed
  from public.agents_feed f
  where f.id = p_feed_item_id and f.type = 'post';
  if not found then raise exception 'legacy_ready_post_not_found'; end if;

  return array_remove(array[
    case when v_feed.status = 'posted'
      or v_feed.manually_published_at is not null
      or exists (
        select 1 from public.canonical_publications c
        where c.workspace_id = v_feed.workspace_id
          and c.project_id = v_feed.project_id
          and (
            c.card_id = v_feed.id
            or (
              c.canonical_source_kind = 'agent_feed_card'
              and c.canonical_source_id = v_feed.publication_identity_id
            )
          )
      ) then 'publication' end,
    case when exists (
      select 1 from public.posts p where p.legacy_ready_post_id = v_feed.id
    ) then 'publish_attempt' end,
    case when exists (
      select 1 from public.project_chat_turns t where t.pinned_card_id = v_feed.id
    ) then 'chat_pin' end,
    case when exists (
      select 1 from public.composer_turn_attachments a
      where a.kind = 'own_draft' and a.ref = v_feed.id::text
    ) then 'chat_attachment' end,
    case when v_feed.engaged_at is not null then 'manual_action' end,
    case when nullif(v_feed.source_thread #>> '{generation,editedAt}', '') is not null
      then 'edited' end,
    case when nullif(v_feed.source_thread #>> '{generation,conversationId}', '') is not null
      then 'chat_created' end
  ]::text[], null);
end
$$;

revoke all on function public.legacy_ready_post_visibility_reasons(uuid) from public, anon, authenticated;
grant execute on function public.legacy_ready_post_visibility_reasons(uuid) to service_role;

insert into public.legacy_ready_post_history (
  id, workspace_id, project_id, platform, content, content_hash, direction, angle, status,
  posted_url, engaged_at, manually_published_at, draft_revision, publication_identity_id,
  source_thread, locale, created_at, updated_at, history_visibility_reasons, legacy_row
)
select
  f.id, f.workspace_id, f.project_id, f.platform, f.content, f.content_hash, f.direction,
  f.angle, f.status, f.posted_url, f.engaged_at, f.manually_published_at, f.draft_revision,
  f.publication_identity_id, f.source_thread, f.locale, f.created_at, f.updated_at,
  public.legacy_ready_post_visibility_reasons(f.id), to_jsonb(f)
from public.agents_feed f
where f.type = 'post';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'posts_legacy_ready_post_owner_fk' and conrelid = 'public.posts'::regclass
  ) then
    alter table public.posts add constraint posts_legacy_ready_post_owner_fk
      foreign key (legacy_ready_post_id, project_id, workspace_id)
      references public.legacy_ready_post_history(id, project_id, workspace_id)
      on delete set null (legacy_ready_post_id);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'posts_legacy_ready_post_owner_shape' and conrelid = 'public.posts'::regclass
  ) then
    alter table public.posts add constraint posts_legacy_ready_post_owner_shape
      check (legacy_ready_post_id is null or project_id is not null);
  end if;
end
$$;

create or replace function public.guard_legacy_ready_post_history_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'legacy_ready_post_history_immutable';
end
$$;

create trigger legacy_ready_post_history_guard_update
  before update on public.legacy_ready_post_history
  for each row execute function public.guard_legacy_ready_post_history_update();

alter table public.legacy_ready_post_history enable row level security;
create policy legacy_ready_post_history_member_read on public.legacy_ready_post_history for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy legacy_ready_post_history_permanent_users_only on public.legacy_ready_post_history
  as restrictive for select
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

revoke all on public.legacy_ready_post_history from public, anon, authenticated;
grant select on public.legacy_ready_post_history to authenticated;
grant select, insert, delete on public.legacy_ready_post_history to service_role;

create or replace function public.assert_legacy_ready_post_history_snapshot(p_workspace_id uuid default null)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if (
    select count(*) from public.agents_feed f
    where f.type = 'post' and (p_workspace_id is null or f.workspace_id = p_workspace_id)
  ) is distinct from (
    select count(*) from public.legacy_ready_post_history h
    where p_workspace_id is null or h.workspace_id = p_workspace_id
  ) then
    raise exception 'legacy_ready_post_history_count_mismatch';
  end if;

  if exists (
    select 1
    from (select * from public.agents_feed where type = 'post') f
    full join public.legacy_ready_post_history h on h.id = f.id
    where (p_workspace_id is null or coalesce(f.workspace_id, h.workspace_id) = p_workspace_id)
      and (
        f.id is null
        or h.id is null
        or f.type <> 'post'
        or h.workspace_id is distinct from f.workspace_id
        or h.project_id is distinct from f.project_id
        or h.platform is distinct from f.platform
        or h.content is distinct from f.content
        or h.content_hash is distinct from f.content_hash
        or h.direction is distinct from f.direction
        or h.angle is distinct from f.angle
        or h.status is distinct from f.status
        or h.posted_url is distinct from f.posted_url
        or h.engaged_at is distinct from f.engaged_at
        or h.manually_published_at is distinct from f.manually_published_at
        or h.draft_revision is distinct from f.draft_revision
        or h.publication_identity_id is distinct from f.publication_identity_id
        or h.source_thread is distinct from f.source_thread
        or h.locale is distinct from f.locale
        or h.created_at is distinct from f.created_at
        or h.updated_at is distinct from f.updated_at
        or h.legacy_row is distinct from to_jsonb(f)
        or h.history_visibility_reasons is distinct from public.legacy_ready_post_visibility_reasons(f.id)
        or h.history_visible is distinct from (cardinality(h.history_visibility_reasons) > 0)
      )
  ) then
    raise exception 'legacy_ready_post_history_identity_or_field_mismatch';
  end if;
end
$$;

revoke all on function public.assert_legacy_ready_post_history_snapshot(uuid) from public, anon, authenticated;
grant execute on function public.assert_legacy_ready_post_history_snapshot(uuid) to service_role;

select public.assert_legacy_ready_post_history_snapshot(null);

create table if not exists public.publication_x_metrics (
  target_id uuid primary key references public.post_targets(id) on delete cascade,
  legacy_ready_post_id uuid,
  project_id uuid not null,
  workspace_id uuid not null,
  account_id uuid not null references public.social_accounts(id) on delete cascade,
  remote_post_id text not null,
  reply_count bigint,
  reply_count_observed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint publication_x_metrics_project_fk
    foreign key (project_id, workspace_id)
    references public.projects(id, workspace_id) on delete cascade,
  constraint publication_x_metrics_legacy_owner_fk
    foreign key (legacy_ready_post_id, project_id, workspace_id)
    references public.legacy_ready_post_history(id, project_id, workspace_id)
    on delete set null (legacy_ready_post_id),
  constraint publication_x_metrics_reply_count_check check (reply_count >= 0),
  constraint publication_x_metrics_observation_pair_check check (
    (reply_count is null and reply_count_observed_at is null)
    or (reply_count is not null and reply_count_observed_at is not null)
  )
);

insert into public.publication_x_metrics (
  target_id, legacy_ready_post_id, project_id, workspace_id, account_id, remote_post_id,
  reply_count, reply_count_observed_at, created_at, updated_at
)
select
  m.target_id, m.feed_item_id, m.project_id, m.workspace_id, m.account_id, m.remote_post_id,
  m.reply_count, m.reply_count_observed_at, m.created_at, m.updated_at
from public.generated_post_x_metrics m;

do $$
begin
  if (select count(*) from public.generated_post_x_metrics)
    is distinct from (select count(*) from public.publication_x_metrics where legacy_ready_post_id is not null) then
    raise exception 'publication_x_metrics_count_mismatch';
  end if;
  if exists (
    select 1
    from public.generated_post_x_metrics old
    left join public.publication_x_metrics new on new.target_id = old.target_id
    where new.target_id is null
      or new.legacy_ready_post_id is distinct from old.feed_item_id
      or new.project_id is distinct from old.project_id
      or new.workspace_id is distinct from old.workspace_id
      or new.account_id is distinct from old.account_id
      or new.remote_post_id is distinct from old.remote_post_id
      or new.reply_count is distinct from old.reply_count
      or new.reply_count_observed_at is distinct from old.reply_count_observed_at
      or new.created_at is distinct from old.created_at
      or new.updated_at is distinct from old.updated_at
  ) then
    raise exception 'publication_x_metrics_field_mismatch';
  end if;
end
$$;

alter table public.publication_x_metrics enable row level security;
revoke all on public.publication_x_metrics from public, anon, authenticated;
grant select, insert, update, delete on public.publication_x_metrics to service_role;

create or replace function public.sync_publication_x_reply_count(
  p_project_id uuid,
  p_target_id uuid,
  p_account_ref text,
  p_remote_post_id text,
  p_reply_count bigint,
  p_observed_at timestamptz
) returns table(reply_count bigint, reply_count_observed_at timestamptz, changed boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_workspace_id uuid;
  v_account_id uuid;
  v_legacy_ready_post_id uuid;
  v_existing public.publication_x_metrics%rowtype;
  v_before_count bigint;
  v_before_observed_at timestamptz;
begin
  if p_account_ref is null or btrim(p_account_ref) = ''
    or p_remote_post_id is null or btrim(p_remote_post_id) = '' then
    raise exception 'publication_x_metrics_identity_invalid';
  end if;
  if (p_reply_count is null) <> (p_observed_at is null) or p_reply_count < 0 then
    raise exception 'publication_x_metrics_observation_invalid';
  end if;

  select p.workspace_id, t.account_id, p.legacy_ready_post_id
    into v_workspace_id, v_account_id, v_legacy_ready_post_id
  from public.post_targets t
  join public.posts p on p.id = t.post_id and p.project_id = p_project_id
  join public.social_accounts a on a.id = t.account_id
    and a.workspace_id = p.workspace_id
    and a.platform = 'x'
    and a.account_ref = p_account_ref
  where t.id = p_target_id
    and t.platform = 'x'
    and t.status = 'published'
    and t.remote_post_id = p_remote_post_id;
  if v_workspace_id is null then raise exception 'publication_x_metrics_target_not_owned'; end if;

  select * into v_existing
  from public.publication_x_metrics m
  where m.target_id = p_target_id
  for update;
  if found and (
    v_existing.project_id <> p_project_id
    or v_existing.workspace_id <> v_workspace_id
    or v_existing.account_id <> v_account_id
    or v_existing.remote_post_id <> p_remote_post_id
    or v_existing.legacy_ready_post_id is distinct from v_legacy_ready_post_id
  ) then
    raise exception 'publication_x_metrics_identity_conflict';
  end if;
  v_before_count := v_existing.reply_count;
  v_before_observed_at := v_existing.reply_count_observed_at;

  insert into public.publication_x_metrics as m (
    target_id, legacy_ready_post_id, project_id, workspace_id, account_id, remote_post_id,
    reply_count, reply_count_observed_at
  ) values (
    p_target_id, v_legacy_ready_post_id, p_project_id, v_workspace_id, v_account_id,
    p_remote_post_id, p_reply_count, p_observed_at
  )
  on conflict (target_id) do update set
    reply_count = case
      when excluded.reply_count_observed_at is null then m.reply_count
      when m.reply_count_observed_at is null then excluded.reply_count
      when excluded.reply_count_observed_at > m.reply_count_observed_at then excluded.reply_count
      when excluded.reply_count_observed_at = m.reply_count_observed_at then greatest(m.reply_count, excluded.reply_count)
      else m.reply_count
    end,
    reply_count_observed_at = case
      when excluded.reply_count_observed_at is null then m.reply_count_observed_at
      when m.reply_count_observed_at is null or excluded.reply_count_observed_at > m.reply_count_observed_at
        then excluded.reply_count_observed_at
      else m.reply_count_observed_at
    end,
    updated_at = case
      when m.reply_count_observed_at is null and excluded.reply_count_observed_at is not null then clock_timestamp()
      when excluded.reply_count_observed_at > m.reply_count_observed_at then clock_timestamp()
      when excluded.reply_count_observed_at = m.reply_count_observed_at and excluded.reply_count > m.reply_count then clock_timestamp()
      else m.updated_at
    end
  returning m.reply_count, m.reply_count_observed_at,
    (m.reply_count is distinct from v_before_count
      or m.reply_count_observed_at is distinct from v_before_observed_at)
  into reply_count, reply_count_observed_at, changed;
  return next;
end
$$;

revoke all on function public.sync_publication_x_reply_count(uuid, uuid, text, text, bigint, timestamptz)
  from public, anon, authenticated;
grant execute on function public.sync_publication_x_reply_count(uuid, uuid, text, text, bigint, timestamptz)
  to service_role;

create or replace function public.history_conversation_page(
  p_workspace_id uuid, p_project_id uuid, p_cursor_latest_at timestamptz default null,
  p_cursor_conversation_id uuid default null, p_limit integer default 20
) returns table(conversation_id uuid, latest_at timestamptz, latest_turn_id uuid, role text, content text, pinned_card_id uuid, attachments jsonb)
language sql stable security invoker set search_path = public as $$
  with ranked as (
    select t.id, t.conversation_id, t.role, t.content, t.created_at,
      row_number() over (partition by t.conversation_id order by t.created_at desc, t.id desc) latest_rank,
      first_value(t.pinned_card_id) over (partition by t.conversation_id order by (t.pinned_card_id is not null) desc, t.created_at desc, t.id desc) latest_pinned_card_id
    from project_chat_turns t where t.workspace_id = p_workspace_id and t.project_id = p_project_id and t.role in ('user', 'assistant')
  ), conversations as (
    select r.conversation_id, r.created_at latest_at, r.id latest_turn_id, r.role, r.content, r.latest_pinned_card_id pinned_card_id
    from ranked r where r.latest_rank = 1
  )
  select c.conversation_id, c.latest_at, c.latest_turn_id, c.role, c.content, c.pinned_card_id,
    coalesce(a.attachments, '[]'::jsonb)
  from conversations c
  left join lateral (
    select jsonb_agg(jsonb_build_object(
      'kind', x.kind, 'ref', x.ref, 'ordinal', x.ordinal,
      'available', case when x.kind = 'fact' then exists(select 1 from project_facts f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.status = 'active')
        when x.kind = 'own_draft' then (
          exists(select 1 from legacy_ready_post_history h where h.id::text = x.ref and h.project_id = p_project_id and h.workspace_id = p_workspace_id)
          or exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.type = 'post')
        )
        when x.kind = 'opportunity' then exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.type = 'opportunity')
        else null end
    ) order by x.ordinal) attachments
    from composer_turn_attachments x join project_chat_turns ut on ut.id = x.turn_id
    where ut.conversation_id = c.conversation_id and ut.project_id = p_project_id and ut.workspace_id = p_workspace_id
      and ut.role = 'user' and ut.id = (select t2.id from project_chat_turns t2 join composer_turn_attachments x2 on x2.turn_id = t2.id
        where t2.conversation_id = c.conversation_id and t2.project_id = p_project_id and t2.workspace_id = p_workspace_id
        order by t2.created_at desc, t2.id desc limit 1)
  ) a on true
  where p_cursor_latest_at is null or (c.latest_at, c.conversation_id) < (p_cursor_latest_at, p_cursor_conversation_id)
  order by c.latest_at desc, c.conversation_id desc limit least(greatest(p_limit, 1), 50) + 1;
$$;
revoke all on function public.history_conversation_page(uuid, uuid, timestamptz, uuid, integer) from public, anon, authenticated;
grant execute on function public.history_conversation_page(uuid, uuid, timestamptz, uuid, integer) to service_role;
