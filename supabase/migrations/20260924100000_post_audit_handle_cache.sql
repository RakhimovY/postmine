
alter table public.post_audit_runs
  add column if not exists handle_key text
    generated always as (lower(ltrim(handle, '@'))) stored;

alter table public.post_audit_runs
  add column if not exists is_cache_copy boolean not null default false;

create index if not exists post_audit_runs_handle_cache
  on public.post_audit_runs (handle_key, created_at desc)
  where status = 'completed' and provider_mode = 'live' and not is_cache_copy;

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
  p_daily_max_runs bigint,
  p_monthly_max_usd_micros bigint,
  p_price_credit_micros bigint,
  p_price_input_token_nanos bigint
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  existing public.post_audit_runs;
  day_start timestamptz := pg_catalog.date_trunc('day', now(), 'UTC');
  month_start timestamptz := pg_catalog.date_trunc('month', now(), 'UTC');
  day_count bigint;
  month_credits numeric;
  month_tokens numeric;
  month_usd_nanos numeric;
  inserted public.post_audit_runs;
begin
  if p_price_credit_micros is null or p_price_credit_micros <= 0
    or p_price_input_token_nanos is null or p_price_input_token_nanos <= 0
    or p_daily_max_runs is null or p_daily_max_runs < 0
    or p_monthly_max_usd_micros is null or p_monthly_max_usd_micros < 0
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
      count(*) filter (where created_at >= day_start),
      coalesce(sum(greatest(
        admission_credits::numeric, spent_credits::numeric + reserved_credits::numeric)), 0::numeric),
      coalesce(sum(greatest(
        admission_input_tokens::numeric, spent_input_tokens::numeric + reserved_input_tokens::numeric)), 0::numeric)
    into day_count, month_credits, month_tokens
    from public.post_audit_runs
    where provider_mode = 'live' and not is_cache_copy and created_at >= month_start;

  month_usd_nanos := (month_credits + p_admission_credits) * p_price_credit_micros * 1000
    + (month_tokens + p_admission_input_tokens) * p_price_input_token_nanos;

  if month_usd_nanos > p_monthly_max_usd_micros::numeric * 1000 then
    return jsonb_build_object('ok', false, 'reason', 'monthly_limit_reached');
  end if;
  if day_count + 1 > p_daily_max_runs then
    return jsonb_build_object('ok', false, 'reason', 'daily_limit_reached');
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
  bigint, bigint, bigint, bigint, bigint, bigint
) from public, anon, authenticated;
grant execute on function public.post_audit_create_live_run(
  text, text, text, timestamptz, text, text, text,
  bigint, bigint, bigint, bigint, bigint, bigint
) to service_role;

create or replace function public.post_audit_create_cache_copy(
  p_guest_owner text,
  p_idempotency_key text,
  p_handle text,
  p_deadline_at timestamptz,
  p_source_run_id uuid,
  p_rubric_version text,
  p_model_version text,
  p_max_age_seconds int,
  p_events jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  existing public.post_audit_runs;
  src public.post_audit_runs;
  inserted public.post_audit_runs;
begin
  select * into existing
    from public.post_audit_runs
    where guest_owner = p_guest_owner and idempotency_key = p_idempotency_key;
  if found then
    if existing.provider_mode <> 'live' then
      return jsonb_build_object('ok', false, 'reason', 'key_conflict');
    end if;
    return jsonb_build_object('ok', true, 'created', false, 'run', to_jsonb(existing));
  end if;

  select * into src
    from public.post_audit_runs
    where id = p_source_run_id
      and handle_key = lower(ltrim(p_handle, '@'))
      and status = 'completed'
      and posts_done >= 1
      and provider_mode = 'live'
      and not is_cache_copy
      and rubric_version = p_rubric_version
      and model_version = p_model_version
      and created_at > now() - make_interval(secs => p_max_age_seconds)
    for share;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'source_ineligible');
  end if;

  insert into public.post_audit_runs (
    guest_owner, idempotency_key, handle, deadline_at,
    rubric_version, model_version, policy_version,
    status, stage, stop_cause, posts_planned, posts_done,
    provider_mode, is_cache_copy, result
  ) values (
    p_guest_owner, p_idempotency_key, p_handle, p_deadline_at,
    src.rubric_version, src.model_version, src.policy_version,
    'completed', 'done', src.stop_cause, src.posts_planned, src.posts_done,
    'live', true,
    jsonb_build_object(
      'reader', src.result -> 'reader',
      'final', jsonb_build_object(
        'completedAt', now(), 'postsDone', src.posts_done, 'postsPlanned', src.posts_planned))
  )
  on conflict (guest_owner, idempotency_key) do nothing
  returning * into inserted;
  if not found then
    select * into existing
      from public.post_audit_runs
      where guest_owner = p_guest_owner and idempotency_key = p_idempotency_key;
    return jsonb_build_object('ok', true, 'created', false, 'run', to_jsonb(existing));
  end if;

  insert into public.post_audit_run_posts (run_id, post_id, result_version, status, payload, outcome, created_at)
    select inserted.id, p.post_id, p.result_version, p.status, p.payload, p.outcome, p.created_at
      from public.post_audit_run_posts p
      where p.run_id = src.id;

  insert into public.post_audit_run_events (run_id, seq, schema_version, type, payload)
    select inserted.id, e.ord, 1, e.value ->> 'type', coalesce(e.value -> 'payload', '{}'::jsonb)
      from jsonb_array_elements(coalesce(p_events, '[]'::jsonb)) with ordinality as e(value, ord);

  return jsonb_build_object('ok', true, 'created', true, 'run', to_jsonb(inserted));
end $$;

revoke all on function public.post_audit_create_cache_copy(
  text, text, text, timestamptz, uuid, text, text, int, jsonb
) from public, anon, authenticated;
grant execute on function public.post_audit_create_cache_copy(
  text, text, text, timestamptz, uuid, text, text, int, jsonb
) to service_role;
