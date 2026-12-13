
create table if not exists public.x_circle_shares (
  id text primary key check (id ~ '^[A-Za-z0-9]{8}$'),
  owner jsonb not null,
  members jsonb not null,
  bird text not null default 'wave' check (bird in ('hug', 'wave')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists x_circle_shares_expires_at_idx on public.x_circle_shares (expires_at);

alter table public.x_circle_shares enable row level security;

revoke all on table public.x_circle_shares from anon, authenticated;
