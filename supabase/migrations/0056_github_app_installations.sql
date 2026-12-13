drop table if exists github_credentials;

create table github_app_installations (
  user_id uuid not null references auth.users (id) on delete cascade,
  installation_id bigint not null,
  github_user_id bigint not null,
  github_login text not null check (github_login ~ '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$'),
  verified_at timestamptz not null default now(),
  primary key (user_id, installation_id)
);

alter table github_app_installations enable row level security;

create table github_app_handoffs (
  state_hash text primary key check (length(state_hash) = 64),
  user_id uuid not null references auth.users (id) on delete cascade,
  github_subject text not null check (github_subject ~ '^[0-9]+$'),
  encrypted_user_token text,
  next_path text not null check (next_path ~ '^/[^/\\]' and next_path !~ '[[:cntrl:]]'),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

alter table github_app_handoffs enable row level security;

create or replace function consume_github_app_handoff(p_state_hash text, p_user_id uuid)
returns table (encrypted_user_token text, github_subject text, next_path text)
language sql
security definer
set search_path = ''
as $$
  with claimed as (
    select h.state_hash, h.encrypted_user_token, h.github_subject, h.next_path
    from public.github_app_handoffs h
    where h.state_hash = p_state_hash
      and h.user_id = p_user_id
      and h.consumed_at is null
      and h.expires_at > now()
      and h.encrypted_user_token is not null
    for update
  ), scrubbed as (
    update public.github_app_handoffs h
    set consumed_at = now(), encrypted_user_token = null
    from claimed c
    where h.state_hash = c.state_hash
    returning c.encrypted_user_token, c.github_subject, c.next_path
  )
  select * from scrubbed;
$$;

revoke all on function consume_github_app_handoff(text, uuid) from public, anon, authenticated;
grant execute on function consume_github_app_handoff(text, uuid) to service_role;

