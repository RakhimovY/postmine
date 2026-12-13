create table public.x_own_post_media (
  workspace_id uuid not null,
  x_user_id text not null check (x_user_id ~ '^[0-9]+$'),
  post_id text not null check (post_id ~ '^[0-9]+$'),
  media_urls text[] not null check (cardinality(media_urls) between 1 and 4),
  observed_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, x_user_id, post_id),
  foreign key (workspace_id, x_user_id, post_id)
    references public.x_own_posts (workspace_id, x_user_id, post_id) on delete cascade
);
alter table public.x_own_post_media enable row level security;
revoke all on public.x_own_post_media from public, anon, authenticated;
grant all on public.x_own_post_media to service_role;
