
create table public.replies_provider_run_gate (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  next_auto_at timestamptz,
  consecutive_failures int not null default 0 check (consecutive_failures >= 0),
  last_manual_at timestamptz,
  last_run_status text check (last_run_status in ('completed', 'paused', 'failed')),
  last_run_error text,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, user_id, x_account_id)
);

alter table public.replies_provider_run_gate enable row level security;
revoke all on public.replies_provider_run_gate from public, anon, authenticated;
grant select on public.replies_provider_run_gate to anon, authenticated;
grant all on public.replies_provider_run_gate to service_role;

create policy replies_provider_run_gate_owner_select
  on public.replies_provider_run_gate for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_provider_run_gate_permanent_select
  on public.replies_provider_run_gate as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
