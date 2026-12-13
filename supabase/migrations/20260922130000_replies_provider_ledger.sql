
create table public.replies_provider_usage (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  run_id text not null,
  op text not null check (op in (
    'advanced_search', 'tweet_replies', 'tweets_by_ids', 'user_last_tweets', 'user_info'
  )),
  outcome text not null check (outcome in ('ok', 'failed')),
  http_status int,
  request_id text,
  rows_returned int not null check (rows_returned >= 0),
  estimated_credits int not null check (estimated_credits > 0),
  estimate_basis text not null check (estimate_basis in ('documented', 'pilot_observed', 'unknown')),
  basis_ref text not null,
  day text not null,
  created_at timestamptz not null default now()
);

create index replies_provider_usage_scope_day
  on public.replies_provider_usage (workspace_id, user_id, x_account_id, day);
create index replies_provider_usage_run
  on public.replies_provider_usage (run_id);

alter table public.replies_provider_usage enable row level security;
revoke all on public.replies_provider_usage from public, anon, authenticated;
grant select on public.replies_provider_usage to anon, authenticated;
grant all on public.replies_provider_usage to service_role;

create policy replies_provider_usage_owner_select
  on public.replies_provider_usage for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_provider_usage_permanent_select
  on public.replies_provider_usage as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.replies_provider_reconciliations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  run_id text,
  day text not null,
  estimated_credits int not null check (estimated_credits >= 0),
  actual_balance_delta int not null,
  note text,
  created_at timestamptz not null default now()
);

create index replies_provider_reconciliations_scope_day
  on public.replies_provider_reconciliations (workspace_id, user_id, x_account_id, day);

alter table public.replies_provider_reconciliations enable row level security;
revoke all on public.replies_provider_reconciliations from public, anon, authenticated;
grant select on public.replies_provider_reconciliations to anon, authenticated;
grant all on public.replies_provider_reconciliations to service_role;

create policy replies_provider_reconciliations_owner_select
  on public.replies_provider_reconciliations for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_provider_reconciliations_permanent_select
  on public.replies_provider_reconciliations as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
