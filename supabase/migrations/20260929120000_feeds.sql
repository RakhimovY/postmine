
create table public.feeds (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  name text not null check (char_length(name) between 1 and 40),
  kind text not null check (kind in ('topic', 'people')),
  keywords text[] not null default '{}',
  preset_slug text,
  people_source text check (people_source in ('followers', 'following', 'engaged', 'x_list')),
  x_list_id text check (x_list_id ~ '^[0-9]{1,20}$'),
  exclude_topics text[] not null default '{crypto,politics,nsfw,selfpromo}'
    check (exclude_topics <@ array['crypto', 'politics', 'nsfw', 'selfpromo']::text[]),
  position bigint not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint feeds_kind_shape check (
    (kind = 'topic' and people_source is null and cardinality(keywords) between 1 and 5)
    or (kind = 'people' and people_source is not null and cardinality(keywords) = 0)
  ),
  constraint feeds_x_list_shape check (
    (people_source is not distinct from 'x_list') = (x_list_id is not null)
  )
);

create unique index feeds_preset_unique
  on public.feeds (workspace_id, user_id, x_account_id, preset_slug)
  where preset_slug is not null;
create index feeds_tenant_position_idx
  on public.feeds (workspace_id, user_id, x_account_id, position);

alter table public.feeds enable row level security;
revoke all on public.feeds from public, anon, authenticated;
grant select on public.feeds to anon, authenticated;
grant all on public.feeds to service_role;

create policy feeds_owner_select
  on public.feeds for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy feeds_permanent_select
  on public.feeds as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
