
create table public.oauth_clients (
  client_id uuid primary key default gen_random_uuid(),
  client_name text not null check (char_length(client_name) between 1 and 120),
  redirect_uris text[] not null check (cardinality(redirect_uris) between 1 and 10),
  created_at timestamptz not null default now()
);

create table public.oauth_codes (
  code_hash text primary key check (code_hash ~ '^[0-9a-f]{64}$'),
  grant_id uuid not null references public.api_keys (id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null check (char_length(code_challenge) between 43 and 128),
  resource text not null,
  scope text not null check (scope in ('read', 'read_write')),
  expires_at timestamptz not null,
  used_at timestamptz
);

alter table public.oauth_clients enable row level security;
alter table public.oauth_codes enable row level security;
revoke all on public.oauth_clients, public.oauth_codes from public, anon, authenticated;
grant select, insert, update, delete on public.oauth_clients, public.oauth_codes to service_role;

alter table public.api_keys
  alter column key_hash drop not null,
  add column client_id uuid references public.oauth_clients (client_id) on delete cascade,
  add column access_expires_at timestamptz,
  add column refresh_hash text check (refresh_hash ~ '^[0-9a-f]{64}$');
