
create table public.mcp_audit (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  key_id uuid not null references public.api_keys (id) on delete cascade,
  tool text not null check (char_length(tool) between 1 and 60),
  target_ids text[] not null default '{}',
  outcome text not null check (outcome in ('ok', 'partial', 'error')),
  error_code text check (char_length(error_code) between 1 and 60),
  created_at timestamptz not null default now()
);

create index mcp_audit_user_created_idx on public.mcp_audit (user_id, created_at desc);

alter table public.mcp_audit enable row level security;

revoke all on public.mcp_audit from public, anon, authenticated;
grant select (id, user_id, key_id, tool, target_ids, outcome, error_code, created_at)
  on public.mcp_audit to authenticated;
grant select, insert, delete on public.mcp_audit to service_role;

create policy mcp_audit_owner_select on public.mcp_audit for select to authenticated
  using (user_id = (select auth.uid()));

create table public.mcp_idempotency (
  key_id uuid not null references public.api_keys (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 128),
  claim_id uuid not null,
  tool text not null check (char_length(tool) between 1 and 60),
  args_hash text not null check (args_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'in_progress' check (status in ('in_progress', 'done')),
  outcome text check (outcome in ('ok', 'error')),
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (key_id, idempotency_key),
  check (status = 'in_progress' or (outcome is not null and response is not null))
);

alter table public.mcp_idempotency enable row level security;

revoke all on public.mcp_idempotency from public, anon, authenticated;
grant select, insert, update, delete on public.mcp_idempotency to service_role;
