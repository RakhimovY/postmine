create table github_credentials (
  user_id uuid primary key references auth.users (id) on delete cascade,
  encrypted_credentials text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table github_credentials enable row level security;

