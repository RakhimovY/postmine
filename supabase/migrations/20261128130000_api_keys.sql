
create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  prefix text not null check (char_length(prefix) between 1 and 16),
  scopes text not null default 'read' check (scopes in ('read', 'read_write')),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index api_keys_user_created_idx on public.api_keys (user_id, created_at desc);

alter table public.api_keys enable row level security;

revoke all on public.api_keys from public, anon, authenticated;
grant select (id, user_id, workspace_id, name, prefix, scopes, created_at, last_used_at, revoked_at)
  on public.api_keys to authenticated;
grant select, insert, update, delete on public.api_keys to service_role;

create policy api_keys_owner_select on public.api_keys for select to authenticated
  using (user_id = (select auth.uid()));
