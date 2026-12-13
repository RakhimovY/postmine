begin;

create table public.x_bookmark_syncs (
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  consent_at timestamptz,
  revoked_at timestamptz,
  status text not null default 'idle'
    check (status in ('idle', 'running', 'completed', 'partial', 'failed')),
  last_started_at timestamptz,
  last_completed_at timestamptz,
  last_error_code text,
  fetched integer not null default 0,
  inserted integer not null default 0,
  updated integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, workspace_id)
);

alter table public.x_bookmark_syncs enable row level security;

create policy x_bookmark_syncs_select
  on public.x_bookmark_syncs
  for select
  using (user_id = auth.uid());

grant select on table public.x_bookmark_syncs to anon, authenticated;
revoke insert, update, delete, truncate, references, trigger
  on table public.x_bookmark_syncs from anon, authenticated;

commit;
