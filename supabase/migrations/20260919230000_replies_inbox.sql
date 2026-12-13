
create table public.replies_authors (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  author_id text not null,
  username text,
  name text,
  avatar_url text,
  identity_state text not null default 'loading'
    check (identity_state in ('loaded', 'loading', 'unavailable')),
  fetched_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint replies_authors_author_unique unique (workspace_id, user_id, x_account_id, author_id)
);
alter table public.replies_authors enable row level security;
revoke all on public.replies_authors from public, anon, authenticated;
grant select on public.replies_authors to anon, authenticated;
grant all on public.replies_authors to service_role;

create policy replies_authors_owner_select
  on public.replies_authors for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_authors_permanent_select
  on public.replies_authors as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create or replace function public.replies_jsonb_string_array(value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select jsonb_typeof(value) = 'array'
    and not exists (
      select 1
        from jsonb_array_elements(value) element
       where jsonb_typeof(element) is distinct from 'string'
    );
$$;

create or replace function public.replies_jsonb_reference_array(value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select jsonb_typeof(value) = 'array'
    and not exists (
      select 1
        from jsonb_array_elements(value) element
       where jsonb_typeof(element) <> 'object'
          or jsonb_typeof(element->'id') is distinct from 'string'
          or jsonb_typeof(element->'type') is distinct from 'string'
    );
$$;

revoke execute on function public.replies_jsonb_string_array(jsonb) from public, anon, authenticated;
revoke execute on function public.replies_jsonb_reference_array(jsonb) from public, anon, authenticated;
grant execute on function public.replies_jsonb_string_array(jsonb) to service_role;
grant execute on function public.replies_jsonb_reference_array(jsonb) to service_role;

create table public.replies_posts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  x_post_id text not null,
  author_id text not null,
  text text,
  note_text text,
  created_at_x timestamptz,
  conversation_id text,
  immediate_parent_id text,
  referenced_posts jsonb not null default '[]'::jsonb,
  mention_user_ids jsonb not null default '[]'::jsonb,
  in_reply_to_user_id text,
  edit_history_tweet_ids jsonb not null default '[]'::jsonb,
  metrics jsonb not null default '{}'::jsonb,
  media jsonb not null default '[]'::jsonb,
  reply_settings text,
  availability text not null default 'available'
    check (availability in ('available', 'unavailable', 'deleted', 'protected')),
  fetched_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint replies_posts_post_unique unique (workspace_id, user_id, x_account_id, x_post_id),
  constraint replies_posts_available_text check (availability <> 'available' or text is not null),
  constraint replies_posts_referenced_posts_shape
    check (public.replies_jsonb_reference_array(referenced_posts)),
  constraint replies_posts_mention_ids_shape
    check (public.replies_jsonb_string_array(mention_user_ids))
);
create index replies_posts_parent_idx
  on public.replies_posts (workspace_id, user_id, x_account_id, immediate_parent_id);
create index replies_posts_conversation_idx
  on public.replies_posts (workspace_id, user_id, x_account_id, conversation_id);
create index replies_posts_author_idx
  on public.replies_posts (workspace_id, user_id, x_account_id, author_id);
create index replies_posts_created_idx
  on public.replies_posts (workspace_id, user_id, x_account_id, created_at_x);
alter table public.replies_posts enable row level security;
revoke all on public.replies_posts from public, anon, authenticated;
grant select on public.replies_posts to anon, authenticated;
grant all on public.replies_posts to service_role;

create policy replies_posts_owner_select
  on public.replies_posts for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_posts_permanent_select
  on public.replies_posts as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.replies_inbox_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  x_post_id text not null,
  lane text not null check (lane in ('mine', 'other', 'unresolved')),
  root_id text,
  response_observation text not null default 'unknown'
    check (response_observation in ('answered', 'no_reply_found', 'unknown')),
  answered_by_post_id text,
  observation_qualified boolean not null default true,
  delivery text not null default 'idle'
    check (delivery in ('idle', 'sending', 'sent', 'failed', 'unknown')),
  eligibility text not null default 'unverified'
    check (eligibility in ('allowed', 'blocked', 'unverified', 'unavailable')),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint replies_inbox_items_post_unique unique (workspace_id, user_id, x_account_id, x_post_id)
);
create index replies_inbox_items_root_idx
  on public.replies_inbox_items (workspace_id, user_id, x_account_id, root_id, x_post_id);
create index replies_inbox_items_lane_idx
  on public.replies_inbox_items (workspace_id, user_id, x_account_id, lane, first_seen_at desc);
alter table public.replies_inbox_items enable row level security;
revoke all on public.replies_inbox_items from public, anon, authenticated;
grant select on public.replies_inbox_items to anon, authenticated;
grant all on public.replies_inbox_items to service_role;

create policy replies_inbox_items_owner_select
  on public.replies_inbox_items for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_inbox_items_permanent_select
  on public.replies_inbox_items as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.replies_response_evidence (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  target_post_id text not null,
  our_post_id text not null,
  state text not null default 'confirmed' check (state in ('confirmed', 'deleted')),
  observed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint replies_response_evidence_pair_unique
    unique (workspace_id, user_id, x_account_id, target_post_id, our_post_id)
);
create index replies_response_evidence_target_idx
  on public.replies_response_evidence (workspace_id, user_id, x_account_id, target_post_id);
alter table public.replies_response_evidence enable row level security;
revoke all on public.replies_response_evidence from public, anon, authenticated;
grant select on public.replies_response_evidence to anon, authenticated;
grant all on public.replies_response_evidence to service_role;

create policy replies_response_evidence_owner_select
  on public.replies_response_evidence for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_response_evidence_permanent_select
  on public.replies_response_evidence as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.replies_sync_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  lane text not null check (lane in ('incoming', 'outgoing')),
  status text not null default 'running'
    check (status in ('running', 'paused', 'completed', 'failed', 'stopped')),
  step text,
  pending_token text,
  lease_until timestamptz not null,
  pages_done integer not null default 0,
  posts_stored integer not null default 0,
  last_error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
create unique index replies_sync_jobs_active_unique
  on public.replies_sync_jobs (workspace_id, user_id, x_account_id, lane)
  where status = 'running';
create index replies_sync_jobs_recent_idx
  on public.replies_sync_jobs (workspace_id, user_id, x_account_id, started_at desc);
alter table public.replies_sync_jobs enable row level security;
revoke all on public.replies_sync_jobs from public, anon, authenticated;
grant select on public.replies_sync_jobs to anon, authenticated;
grant all on public.replies_sync_jobs to service_role;

create policy replies_sync_jobs_owner_select
  on public.replies_sync_jobs for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_sync_jobs_permanent_select
  on public.replies_sync_jobs as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.replies_sync_state (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  last_sync_started_at timestamptz,
  cooldown_until timestamptz,
  last_error text,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, user_id, x_account_id)
);
alter table public.replies_sync_state enable row level security;
revoke all on public.replies_sync_state from public, anon, authenticated;
grant select on public.replies_sync_state to anon, authenticated;
grant all on public.replies_sync_state to service_role;

create policy replies_sync_state_owner_select
  on public.replies_sync_state for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_sync_state_permanent_select
  on public.replies_sync_state as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.replies_sync_checkpoints (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  lane text not null check (lane in ('incoming', 'outgoing')),
  query_hash text not null,
  window_start timestamptz not null,
  window_end timestamptz not null,
  root_id text not null default '',
  pending_token text,
  pending_max_id text,
  committed_since_id text,
  committed_until timestamptz,
  status text not null default 'active'
    check (status in ('active', 'paused', 'exhausted', 'expired', 'failed')),
  updated_at timestamptz not null default now(),
  constraint replies_sync_checkpoints_identity
    unique (workspace_id, user_id, x_account_id, lane, query_hash)
);
alter table public.replies_sync_checkpoints enable row level security;
revoke all on public.replies_sync_checkpoints from public, anon, authenticated;
grant select on public.replies_sync_checkpoints to anon, authenticated;
grant all on public.replies_sync_checkpoints to service_role;

create policy replies_sync_checkpoints_owner_select
  on public.replies_sync_checkpoints for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_sync_checkpoints_permanent_select
  on public.replies_sync_checkpoints as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.replies_coverage (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  lane text not null check (lane in ('incoming', 'outgoing')),
  covered_from timestamptz,
  covered_to timestamptz,
  complete boolean not null default false,
  last_successful_sync_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint replies_coverage_lane_unique unique (workspace_id, user_id, x_account_id, lane)
);
alter table public.replies_coverage enable row level security;
revoke all on public.replies_coverage from public, anon, authenticated;
grant select on public.replies_coverage to anon, authenticated;
grant all on public.replies_coverage to service_role;

create policy replies_coverage_owner_select
  on public.replies_coverage for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_coverage_permanent_select
  on public.replies_coverage as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.replies_coverage_gaps (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  lane text not null check (lane in ('incoming', 'outgoing')),
  gap_from timestamptz not null,
  gap_to timestamptz not null,
  reason text not null check (reason in ('expired_horizon', 'budget', 'error')),
  created_at timestamptz not null default now(),
  constraint replies_coverage_gaps_interval check (gap_from < gap_to),
  constraint replies_coverage_gaps_identity
    unique (workspace_id, user_id, x_account_id, lane, gap_from, gap_to, reason)
);
create index replies_coverage_gaps_lane_idx
  on public.replies_coverage_gaps (workspace_id, user_id, x_account_id, lane, gap_from);
alter table public.replies_coverage_gaps enable row level security;
revoke all on public.replies_coverage_gaps from public, anon, authenticated;
grant select on public.replies_coverage_gaps to anon, authenticated;
grant all on public.replies_coverage_gaps to service_role;

create policy replies_coverage_gaps_owner_select
  on public.replies_coverage_gaps for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_coverage_gaps_permanent_select
  on public.replies_coverage_gaps as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.replies_budget_reservations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  job_id uuid references public.replies_sync_jobs(id) on delete set null,
  purpose text not null
    check (purpose in ('incoming_page', 'outgoing_page', 'context_batch', 'identity_lookup')),
  units integer not null check (units > 0),
  state text not null default 'reserved' check (state in ('reserved', 'reconciled', 'held')),
  units_spent integer,
  reserved_at timestamptz not null default now(),
  reconciled_at timestamptz,
  created_at timestamptz not null default now()
);
create index replies_budget_reservations_scope_idx
  on public.replies_budget_reservations (workspace_id, user_id, x_account_id, reserved_at desc);
alter table public.replies_budget_reservations enable row level security;
revoke all on public.replies_budget_reservations from public, anon, authenticated;
grant select on public.replies_budget_reservations to anon, authenticated;
grant all on public.replies_budget_reservations to service_role;

create policy replies_budget_reservations_owner_select
  on public.replies_budget_reservations for select to anon, authenticated
  using (user_id = (select auth.uid()));

create policy replies_budget_reservations_permanent_select
  on public.replies_budget_reservations as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
