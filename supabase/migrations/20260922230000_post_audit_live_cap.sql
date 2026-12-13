
alter table public.post_audit_runs
  add column if not exists provider_mode text not null default 'demo'
    check (provider_mode in ('demo', 'live'));

alter table public.post_audit_runs
  add column if not exists admission_credits int not null default 0
    check (admission_credits >= 0);

alter table public.post_audit_runs
  add column if not exists admission_input_tokens bigint not null default 0
    check (admission_input_tokens >= 0);

create index if not exists post_audit_runs_live_mode
  on public.post_audit_runs (created_at)
  where provider_mode = 'live';

create or replace function public.post_audit_create_live_run(
  p_guest_owner text,
  p_idempotency_key text,
  p_handle text,
  p_deadline_at timestamptz,
  p_rubric_version text,
  p_model_version text,
  p_policy_version text,
  p_admission_credits bigint,
  p_admission_input_tokens bigint,
  p_max_runs bigint,
  p_max_credits bigint,
  p_max_input_tokens bigint,
  p_max_usd_micros bigint,
  p_price_credit_micros bigint,
  p_price_input_token_nanos bigint
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  existing public.post_audit_runs;
  live_count bigint;
  credits_total numeric;
  tokens_total numeric;
  usd_nanos numeric;
  inserted public.post_audit_runs;
begin
  if p_price_credit_micros is null or p_price_credit_micros <= 0
    or p_price_input_token_nanos is null or p_price_input_token_nanos <= 0
    or p_max_runs is null or p_max_runs < 0
    or p_max_credits is null or p_max_credits < 0
    or p_max_input_tokens is null or p_max_input_tokens < 0
    or p_max_usd_micros is null or p_max_usd_micros < 0
    or p_admission_credits is null or p_admission_credits < 0
    or p_admission_input_tokens is null or p_admission_input_tokens < 0
  then
    return jsonb_build_object('ok', false, 'reason', 'live_cap_exhausted');
  end if;

  perform pg_advisory_xact_lock(hashtext('post_audit_live_cap'));

  select * into existing
    from public.post_audit_runs
    where guest_owner = p_guest_owner and idempotency_key = p_idempotency_key;
  if found then
    if existing.provider_mode <> 'live' then
      return jsonb_build_object('ok', false, 'reason', 'live_cap_exhausted');
    end if;
    return jsonb_build_object('ok', true, 'created', false, 'run', to_jsonb(existing));
  end if;

  select
      count(*),
      coalesce(sum(greatest(
        admission_credits::numeric, spent_credits::numeric + reserved_credits::numeric)), 0::numeric),
      coalesce(sum(greatest(
        admission_input_tokens::numeric, spent_input_tokens::numeric + reserved_input_tokens::numeric)), 0::numeric)
    into live_count, credits_total, tokens_total
    from public.post_audit_runs
    where provider_mode = 'live';

  credits_total := credits_total + p_admission_credits;
  tokens_total := tokens_total + p_admission_input_tokens;
  usd_nanos := credits_total::numeric * p_price_credit_micros * 1000
    + tokens_total::numeric * p_price_input_token_nanos;

  if live_count + 1 > p_max_runs
    or credits_total > p_max_credits
    or tokens_total > p_max_input_tokens
    or usd_nanos > p_max_usd_micros::numeric * 1000
  then
    return jsonb_build_object('ok', false, 'reason', 'live_cap_exhausted');
  end if;

  insert into public.post_audit_runs (
    guest_owner, idempotency_key, handle, deadline_at,
    rubric_version, model_version, policy_version,
    provider_mode, admission_credits, admission_input_tokens
  ) values (
    p_guest_owner, p_idempotency_key, p_handle, p_deadline_at,
    p_rubric_version, p_model_version, p_policy_version,
    'live', p_admission_credits, p_admission_input_tokens
  ) returning * into inserted;

  return jsonb_build_object('ok', true, 'created', true, 'run', to_jsonb(inserted));
end $$;

revoke all on function public.post_audit_create_live_run(
  text, text, text, timestamptz, text, text, text,
  bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint
) from public, anon, authenticated;
grant execute on function public.post_audit_create_live_run(
  text, text, text, timestamptz, text, text, text,
  bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint
) to service_role;

drop function if exists public.post_audit_claim_runs(text, int, int, uuid, int);

create or replace function public.post_audit_claim_runs(
  p_owner text, p_limit int, p_lease_seconds int, p_provider_mode text,
  p_run_id uuid default null, p_collecting_lease_seconds int default 420
) returns jsonb
language sql security definer set search_path = '' as $$
  with candidates as (
    select id, stage from public.post_audit_runs
    where (p_run_id is null or id = p_run_id)
      and provider_mode = p_provider_mode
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

revoke all on function public.post_audit_claim_runs(text, int, int, text, uuid, int)
  from public, anon, authenticated;
grant execute on function public.post_audit_claim_runs(text, int, int, text, uuid, int) to service_role;
