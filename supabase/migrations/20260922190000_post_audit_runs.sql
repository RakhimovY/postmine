
create table if not exists public.post_audit_runs (
  id uuid primary key default gen_random_uuid(),
  guest_owner text not null,
  idempotency_key text not null,
  handle text not null,
  status text not null default 'queued' check (status in (
    'queued', 'running', 'completed', 'partial', 'failed', 'cancelled')),
  stage text not null default 'collecting' check (stage in ('collecting', 'evaluating', 'done')),
  stop_cause text,
  deadline_at timestamptz not null,
  lease_owner text,
  lease_expires_at timestamptz,
  fence_token bigint not null default 0,
  rubric_version text not null,
  model_version text not null,
  policy_version text not null,
  posts_planned int not null default 0 check (posts_planned >= 0),
  posts_done int not null default 0 check (posts_done >= 0),
  reserved_credits int not null default 0 check (reserved_credits >= 0),
  spent_credits int not null default 0 check (spent_credits >= 0),
  reserved_input_tokens bigint not null default 0 check (reserved_input_tokens >= 0),
  spent_input_tokens bigint not null default 0 check (spent_input_tokens >= 0),
  result jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (guest_owner, idempotency_key)
);

create index if not exists post_audit_runs_claimable
  on public.post_audit_runs (created_at)
  where status in ('queued', 'running');

create table if not exists public.post_audit_run_posts (
  run_id uuid not null references public.post_audit_runs(id) on delete cascade,
  post_id text not null,
  result_version text not null,
  status text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  payload jsonb not null default '{}'::jsonb,
  outcome jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (run_id, post_id, result_version)
);

create table if not exists public.post_audit_run_events (
  run_id uuid not null references public.post_audit_runs(id) on delete cascade,
  seq bigint not null,
  schema_version int not null default 1,
  type text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  primary key (run_id, seq)
);

drop function if exists public.post_audit_claim_runs(text, int, int, uuid);

create or replace function public.post_audit_claim_runs(
  p_owner text, p_limit int, p_lease_seconds int, p_run_id uuid default null,
  p_collecting_lease_seconds int default 420
) returns jsonb
language sql security definer set search_path = public as $$
  with candidates as (
    select id, stage from public.post_audit_runs
    where (p_run_id is null or id = p_run_id)
      and status in ('queued', 'running')
      and (
        status = 'queued'
        or lease_expires_at is not null and lease_expires_at < now()
      )
    order by created_at
    limit greatest(p_limit, 1)
    for update skip locked
  ), claimed as (
    update public.post_audit_runs r
    set lease_owner = p_owner,
        lease_expires_at = now() + make_interval(secs => case
          when r.stage = 'collecting' then greatest(p_collecting_lease_seconds, p_lease_seconds)
          else p_lease_seconds end),
        fence_token = r.fence_token + 1,
        status = 'running',
        updated_at = now()
    from candidates c
    where r.id = c.id
    returning r.id
  )
  select jsonb_build_object('claimed', coalesce((select jsonb_agg(id) from claimed), '[]'::jsonb));
$$;

revoke all on function public.post_audit_claim_runs(text, int, int, uuid, int) from public, anon, authenticated;
grant execute on function public.post_audit_claim_runs(text, int, int, uuid, int) to service_role;

create or replace function public.post_audit_checkpoint_post(
  p_run_id uuid, p_fence bigint, p_post_id text, p_result_version text,
  p_status text, p_outcome jsonb, p_tokens_reserved bigint, p_tokens_used bigint
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record;
  already boolean;
begin
  if p_status not in ('done', 'failed') then
    return jsonb_build_object('ok', false, 'reason', 'bad_status');
  end if;

  select * into r from public.post_audit_runs where id = p_run_id for update;
  if not found or r.fence_token is distinct from p_fence or r.status not in ('queued', 'running') then
    return jsonb_build_object('ok', false, 'reason', 'stale_fence');
  end if;

  select true into already
    from public.post_audit_run_posts
    where run_id = p_run_id and post_id = p_post_id and result_version = p_result_version
      and status <> 'pending';
  if already is not null then
    return jsonb_build_object('ok', true, 'reason', 'already');
  end if;

  insert into public.post_audit_run_posts (run_id, post_id, result_version, status, outcome)
  values (p_run_id, p_post_id, p_result_version, p_status, p_outcome)
  on conflict (run_id, post_id, result_version) do update
    set status = excluded.status, outcome = excluded.outcome, updated_at = now()
    where public.post_audit_run_posts.status = 'pending';

  update public.post_audit_runs set
    posts_done = posts_done + (case when p_status = 'done' then 1 else 0 end),
    spent_input_tokens = spent_input_tokens + p_tokens_used
      + (case when p_status = 'failed' then p_tokens_reserved else 0 end),
    reserved_input_tokens = greatest(reserved_input_tokens - p_tokens_reserved, 0),
    updated_at = now()
  where id = p_run_id;

  return jsonb_build_object('ok', true, 'reason', 'written');
end $$;

revoke all on function public.post_audit_checkpoint_post(uuid, bigint, text, text, text, jsonb, bigint, bigint) from public, anon, authenticated;
grant execute on function public.post_audit_checkpoint_post(uuid, bigint, text, text, text, jsonb, bigint, bigint) to service_role;

alter table public.post_audit_runs enable row level security;
alter table public.post_audit_run_posts enable row level security;
alter table public.post_audit_run_events enable row level security;
revoke all on public.post_audit_runs from public, anon, authenticated;
revoke all on public.post_audit_run_posts from public, anon, authenticated;
revoke all on public.post_audit_run_events from public, anon, authenticated;
grant all on public.post_audit_runs to service_role;
grant all on public.post_audit_run_posts to service_role;
grant all on public.post_audit_run_events to service_role;
