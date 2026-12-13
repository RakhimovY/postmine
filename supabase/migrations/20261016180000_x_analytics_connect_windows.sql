create table public.x_analytics_connect_windows (
  request_id uuid primary key,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null check (x_user_id ~ '^[0-9]+$'),
  requested_at timestamptz not null default clock_timestamp(),
  outcome text,
  completed_at timestamptz,
  check (completed_at is null or outcome is not null)
);

create index x_analytics_connect_windows_open
  on public.x_analytics_connect_windows (workspace_id, x_user_id) where completed_at is null;

alter table public.x_analytics_connect_windows enable row level security;
revoke all on public.x_analytics_connect_windows from public, anon, authenticated;
grant select, insert, update, delete on public.x_analytics_connect_windows to service_role;
