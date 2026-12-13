
drop function if exists public.post_audit_create_live_run(
  text, text, text, timestamptz, text, text, text,
  bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint
);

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
    where provider_mode = 'live' and created_at >= month_start;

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
