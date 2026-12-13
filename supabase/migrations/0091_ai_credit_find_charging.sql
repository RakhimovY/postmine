
insert into public.ai_budget_action_envelopes (policy_id, action, stage, mandatory, max_units)
select p.id, 'find', 'mandatory', true, 400000000
  from public.ai_budget_policies p
on conflict (policy_id, action, stage) do nothing;

insert into public.ai_budget_action_envelopes (policy_id, action, stage, mandatory, max_units)
select p.id, 'find', 'grok_rescue', false, 100000000
  from public.ai_budget_policies p
on conflict (policy_id, action, stage) do nothing;

insert into public.ai_budget_rates (
  policy_id,
  provider,
  model,
  usage_kind,
  rate_nano_usd_per_million
)
select p.id, 'postmine', 'find-runtime-v1', 'nano_usd', 1000000
  from public.ai_budget_policies p
on conflict (policy_id, provider, model, usage_kind) do nothing;

create or replace function private.assert_find_entitlement(
  p_account_id uuid,
  p_tier text,
  p_period_id uuid,
  p_period_ends_at timestamptz,
  p_now timestamptz,
  p_require_active boolean default true
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_period public.ai_budget_periods%rowtype;
begin
  if p_account_id is null or p_period_id is null or p_now is null then
    raise exception 'find_entitlement_required';
  end if;
  if p_tier not in ('guest', 'free', 'pro') then
    raise exception 'find_entitlement_invalid_tier';
  end if;

  select * into v_period
    from public.ai_budget_periods p
   where p.id = p_period_id
     and p.account_id = p_account_id;
  if not found
    or v_period.tier <> p_tier
    or v_period.ends_at is distinct from p_period_ends_at
  then
    raise exception 'find_entitlement_mismatch';
  end if;
  if p_require_active and (
    v_period.status <> 'active'
    or v_period.starts_at > p_now
    or (v_period.ends_at is not null and v_period.ends_at <= p_now)
  ) then
    raise exception 'find_entitlement_inactive';
  end if;
end;
$$;

create or replace function private.reconcile_refresh_baskets(
  p_user_id uuid,
  p_now timestamptz
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tier text;
  v_row record;
  v_balance smallint;
  v_next_at timestamptz;
  v_downgrade_at timestamptz;
begin
  if p_user_id is null then
    raise exception 'refresh_auth_required';
  end if;
  if p_now is null then
    raise exception 'refresh_now_required';
  end if;

  v_tier := private.resolve_refresh_tier(p_user_id, p_now);

  insert into public.refresh_baskets (user_id, surface, balance, observed_tier)
  values (p_user_id, 'posts', 1, v_tier)
  on conflict (user_id, surface) do nothing;

  for v_row in
    select b.surface, b.balance, b.observed_tier, b.next_at
      from public.refresh_baskets b
     where b.user_id = p_user_id
       and b.surface = 'posts'
     for update
  loop
    v_balance := v_row.balance;
    v_next_at := v_row.next_at;

    if v_row.observed_tier = 'anonymous' and v_tier in ('free', 'pro') then
      if v_balance = 0 then
        v_balance := 1;
      end if;
      v_next_at := null;
    elsif v_row.observed_tier = 'free' and v_tier = 'pro' then
      if v_balance = 0 then
        v_balance := 1;
      end if;
      v_next_at := null;
    elsif v_row.observed_tier = 'pro' and v_tier = 'free' then
      if v_balance = 0 then
        select case
          when b.status = 'canceled' and b.current_period_end <= p_now
            then b.current_period_end
          else b.updated_at
        end
          into v_downgrade_at
          from public.billing_account b
         where b.owner_id = p_user_id;
        v_downgrade_at := least(p_now, coalesce(v_downgrade_at, p_now));
        if v_next_at is not null and v_next_at <= v_downgrade_at then
          v_balance := 1;
          v_next_at := null;
        else
          v_next_at := v_downgrade_at + interval '7 days';
        end if;
      else
        v_next_at := null;
      end if;
    elsif v_tier in ('free', 'pro')
      and v_balance = 0
      and v_next_at is not null
      and v_next_at <= p_now
    then
      v_balance := 1;
      v_next_at := null;
    elsif v_tier = 'anonymous' and v_balance = 0 then
      v_next_at := null;
    end if;

    if v_balance is distinct from v_row.balance
      or v_next_at is distinct from v_row.next_at
      or v_tier is distinct from v_row.observed_tier
    then
      update public.refresh_baskets b
         set balance = v_balance,
             observed_tier = v_tier,
             next_at = v_next_at,
             updated_at = p_now
       where b.user_id = p_user_id
         and b.surface = 'posts';
    end if;
  end loop;

  return v_tier;
end;
$$;

create or replace function private.reconcile_find_refresh_basket(
  p_user_id uuid,
  p_tier text,
  p_period_id uuid,
  p_period_ends_at timestamptz,
  p_now timestamptz
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_observed_tier text := case when p_tier = 'guest' then 'anonymous' else p_tier end;
  v_basket public.refresh_baskets%rowtype;
  v_balance smallint;
  v_next_at timestamptz;
begin
  perform private.assert_find_entitlement(
    p_user_id,
    p_tier,
    p_period_id,
    p_period_ends_at,
    p_now,
    true
  );

  insert into public.refresh_baskets (user_id, surface, balance, observed_tier)
  values (p_user_id, 'find', 1, v_observed_tier)
  on conflict (user_id, surface) do nothing;

  select * into strict v_basket
    from public.refresh_baskets b
   where b.user_id = p_user_id
     and b.surface = 'find'
   for update;

  v_balance := v_basket.balance;
  v_next_at := v_basket.next_at;

  if v_basket.observed_tier <> v_observed_tier then
    if v_balance = 0 and v_observed_tier in ('free', 'pro') then
      v_balance := 1;
    end if;
    v_next_at := null;
  elsif v_observed_tier in ('free', 'pro')
    and v_balance = 0
    and v_next_at is not null
    and v_next_at <= p_now
  then
    v_balance := 1;
    v_next_at := null;
  elsif v_observed_tier = 'anonymous' and v_balance = 0 then
    v_next_at := null;
  end if;

  if v_balance is distinct from v_basket.balance
    or v_next_at is distinct from v_basket.next_at
    or v_observed_tier is distinct from v_basket.observed_tier
  then
    update public.refresh_baskets b
       set balance = v_balance,
           observed_tier = v_observed_tier,
           next_at = v_next_at,
           updated_at = p_now
     where b.user_id = p_user_id
       and b.surface = 'find';
  end if;

  return v_observed_tier;
end;
$$;

create or replace function private.find_failed_source_outcomes()
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'x', jsonb_build_object('status', 'failed', 'itemIds', '[]'::jsonb, 'presentation', jsonb_build_object('source', 'x', 'status', 'degraded', 'zeroReason', 'provider_error')),
    'reddit', jsonb_build_object('status', 'failed', 'itemIds', '[]'::jsonb, 'presentation', jsonb_build_object('source', 'reddit', 'status', 'degraded', 'zeroReason', 'provider_error')),
    'hn', jsonb_build_object('status', 'failed', 'itemIds', '[]'::jsonb, 'presentation', jsonb_build_object('source', 'hn', 'status', 'degraded', 'zeroReason', 'provider_error')),
    'threads', jsonb_build_object('status', 'failed', 'itemIds', '[]'::jsonb, 'presentation', jsonb_build_object('source', 'threads', 'status', 'degraded', 'zeroReason', 'provider_error'))
  );
$$;

create or replace function private.release_find_cost_request(
  p_account_id uuid,
  p_run_id uuid,
  p_attempt integer,
  p_reason text,
  p_now timestamptz
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request public.ai_credit_requests%rowtype;
begin
  select * into v_request
    from public.ai_credit_requests r
   where r.account_id = p_account_id
     and r.request_id = 'find:' || p_run_id::text || ':' || p_attempt::text
   for update;
  if not found or v_request.status <> 'reserved' then
    return false;
  end if;

  update public.ai_provider_attempts a
     set outcome = case when p_reason = 'lease_expired' then 'lease_expired' else 'provider_error' end,
         completed_at = p_now
   where a.request_record_id = v_request.id
     and a.attempt = p_attempt
     and a.outcome = 'active';
  update public.ai_credit_requests r
     set status = 'released',
         charged_units = 0,
         terminal_reason = p_reason,
         finalized_at = p_now
   where r.id = v_request.id;
  return true;
end;
$$;

create or replace function private.finish_find_cost_request(
  p_account_id uuid,
  p_period_id uuid,
  p_run_id uuid,
  p_attempt integer,
  p_success boolean,
  p_now timestamptz
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request public.ai_credit_requests%rowtype;
  v_recorded bigint;
  v_max bigint;
begin
  select * into v_request
    from public.ai_credit_requests r
   where r.account_id = p_account_id
     and r.period_id = p_period_id
     and r.request_id = 'find:' || p_run_id::text || ':' || p_attempt::text
   for update;
  if not found then
    if p_success then raise exception 'find_cost_reservation_required'; end if;
    return true;
  end if;
  if v_request.status <> 'reserved' then
    raise exception 'find_cost_reservation_terminal';
  end if;

  select coalesce(sum(c.calculated_units), 0)::bigint into v_recorded
    from public.ai_provider_calls c
   where c.request_record_id = v_request.id;
  select coalesce(sum(e.max_units), 0)::bigint into v_max
    from public.ai_budget_action_envelopes e
   where e.policy_id = v_request.policy_id
     and e.action = 'find';

  if v_recorded > v_request.reserved_units or v_recorded > v_max then
    insert into public.ai_reconciliation_incidents (
      account_id,
      request_record_id,
      reason,
      details
    ) values (
      p_account_id,
      v_request.id,
      'charge_exceeds_reserve',
      jsonb_build_object(
        'recordedUnits', v_recorded::text,
        'reservedUnits', v_request.reserved_units::text,
        'maxUnits', v_max::text,
        'zeroUserCharge', true
      )
    ) on conflict do nothing;
    update public.ai_provider_attempts a
       set outcome = 'incident',
           completed_at = p_now
     where a.request_record_id = v_request.id
       and a.attempt = p_attempt
       and a.outcome = 'active';
    update public.ai_credit_requests r
       set status = 'incident',
           charged_units = 0,
           terminal_reason = 'find_cost_ceiling_exceeded',
           finalized_at = p_now
     where r.id = v_request.id;
    return false;
  end if;

  update public.ai_provider_attempts a
     set outcome = case when p_success then 'committed' else 'provider_error' end,
         result_committed = p_success,
         completed_at = p_now
   where a.request_record_id = v_request.id
     and a.attempt = p_attempt
     and a.outcome = 'active';
  update public.ai_credit_requests r
     set status = case when p_success then 'finalized' else 'released' end,
         charged_units = 0,
         terminal_reason = case when p_success then 'find_zero_user_charge' else 'provider_error' end,
         finalized_at = p_now
   where r.id = v_request.id;
  return true;
end;
$$;

create or replace function private.complete_refresh_operation(
  p_user_id uuid,
  p_surface text,
  p_idempotency_key text,
  p_result jsonb,
  p_now timestamptz default clock_timestamp()
) returns table (
  outcome text,
  operation_id uuid,
  result jsonb,
  balance smallint,
  available boolean,
  tier text,
  next_at timestamptz,
  countdown_seconds bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tier text;
  v_basket public.refresh_baskets%rowtype;
  v_operation public.refresh_operations%rowtype;
  v_result_outcome text;
  v_next_at timestamptz;
begin
  if p_surface <> 'posts' then
    raise exception 'refresh_find_contract_replaced';
  end if;
  perform private.validate_refresh_request(p_surface, p_idempotency_key);
  if p_result is null or jsonb_typeof(p_result) <> 'object' then
    raise exception 'refresh_invalid_result';
  end if;

  v_result_outcome := p_result ->> 'outcome';
  if v_result_outcome <> 'success' then
    raise exception 'refresh_non_success_result';
  end if;

  v_tier := private.reconcile_refresh_baskets(p_user_id, p_now);

  select * into v_basket
    from public.refresh_baskets b
   where b.user_id = p_user_id
     and b.surface = 'posts'
   for update;

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = 'posts'
     and o.idempotency_key = p_idempotency_key
   for update;

  if not found then
    raise exception 'refresh_operation_not_claimed';
  end if;

  if v_operation.status = 'succeeded' then
    return query select
      'replay'::text,
      v_operation.id,
      v_operation.result,
      v_basket.balance,
      v_basket.balance = 1,
      v_tier,
      v_basket.next_at,
      case
        when v_basket.balance = 0 and v_basket.next_at is not null
          then greatest(0, ceil(extract(epoch from (v_basket.next_at - p_now)))::bigint)
        else null
      end;
    return;
  end if;

  if v_basket.balance <> 1 then
    raise exception 'refresh_slot_unavailable';
  end if;

  v_next_at := case v_tier
    when 'free' then p_now + interval '7 days'
    when 'pro' then p_now + interval '24 hours'
    else null
  end;

  update public.refresh_baskets b
     set balance = 0,
         next_at = v_next_at,
         last_success_at = p_now,
         updated_at = p_now
   where b.user_id = p_user_id
     and b.surface = 'posts';

  update public.refresh_operations o
     set status = 'succeeded',
         result = p_result,
         completed_at = p_now
   where o.id = v_operation.id
   returning * into v_operation;

  return query select
    'committed'::text,
    v_operation.id,
    v_operation.result,
    0::smallint,
    false,
    v_tier,
    v_next_at,
    case
      when v_next_at is not null
        then greatest(0, ceil(extract(epoch from (v_next_at - p_now)))::bigint)
      else null
    end;
end;
$$;

create or replace function private.complete_find_refresh_operation(
  p_user_id uuid,
  p_idempotency_key text,
  p_result jsonb,
  p_tier text,
  p_period_id uuid,
  p_period_ends_at timestamptz,
  p_now timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_observed_tier text;
  v_basket public.refresh_baskets%rowtype;
  v_operation public.refresh_operations%rowtype;
  v_next_at timestamptz;
begin
  perform private.validate_refresh_request('find', p_idempotency_key);
  if p_result is null or p_result ->> 'outcome' not in ('success', 'partial_success') then
    raise exception 'refresh_non_success_result';
  end if;
  v_observed_tier := private.reconcile_find_refresh_basket(
    p_user_id,
    p_tier,
    p_period_id,
    p_period_ends_at,
    p_now
  );

  select * into strict v_basket
    from public.refresh_baskets b
   where b.user_id = p_user_id
     and b.surface = 'find'
   for update;
  select * into v_operation
    from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = 'find'
     and o.idempotency_key = p_idempotency_key
   for update;
  if not found then raise exception 'refresh_operation_not_claimed'; end if;
  if v_operation.status = 'succeeded' then return to_jsonb(v_operation); end if;
  if v_basket.balance <> 1 then raise exception 'refresh_slot_unavailable'; end if;

  v_next_at := case v_observed_tier
    when 'free' then p_period_ends_at
    when 'pro' then p_now + interval '24 hours'
    else null
  end;

  update public.refresh_baskets b
     set balance = 0,
         next_at = v_next_at,
         last_success_at = p_now,
         updated_at = p_now
   where b.user_id = p_user_id
     and b.surface = 'find';
  update public.refresh_operations o
     set status = 'succeeded',
         result = p_result,
         completed_at = p_now
   where o.id = v_operation.id
   returning * into v_operation;
  return to_jsonb(v_operation);
end;
$$;

create or replace function public.read_find_refresh_availability(
  p_entitlement_tier text,
  p_entitlement_period_id uuid,
  p_entitlement_period_ends_at timestamptz
) returns table (
  surface text,
  balance smallint,
  available boolean,
  tier text,
  next_at timestamptz,
  countdown_seconds bigint,
  operation_in_progress boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := clock_timestamp();
  v_tier text;
begin
  if v_user_id is null then raise exception 'refresh_auth_required'; end if;
  v_tier := private.reconcile_find_refresh_basket(
    v_user_id,
    p_entitlement_tier,
    p_entitlement_period_id,
    p_entitlement_period_ends_at,
    v_now
  );

  return query
    select b.surface,
           b.balance,
           b.balance = 1 and active.id is null,
           v_tier,
           b.next_at,
           case when b.balance = 0 and b.next_at is not null
             then greatest(0, ceil(extract(epoch from (b.next_at - v_now)))::bigint)
             else null end,
           active.id is not null
      from public.refresh_baskets b
      left join lateral (
        select o.id
          from public.refresh_operations o
         where o.user_id = b.user_id
           and o.surface = 'find'
           and o.status = 'active'
           and o.claimed_at > v_now - private.refresh_claim_lease()
         limit 1
      ) active on true
     where b.user_id = v_user_id
       and b.surface = 'find';
end;
$$;

create or replace function public.begin_find_refresh_operation(
  p_idempotency_key text,
  p_entitlement_tier text,
  p_entitlement_period_id uuid,
  p_entitlement_period_ends_at timestamptz
) returns table (
  outcome text,
  operation_id uuid,
  result jsonb,
  balance smallint,
  available boolean,
  tier text,
  next_at timestamptz,
  countdown_seconds bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := clock_timestamp();
  v_tier text;
  v_basket public.refresh_baskets%rowtype;
  v_operation public.refresh_operations%rowtype;
begin
  perform private.validate_refresh_request('find', p_idempotency_key);
  if v_user_id is null then raise exception 'refresh_auth_required'; end if;
  v_tier := private.reconcile_find_refresh_basket(
    v_user_id,
    p_entitlement_tier,
    p_entitlement_period_id,
    p_entitlement_period_ends_at,
    v_now
  );
  select * into strict v_basket
    from public.refresh_baskets b
   where b.user_id = v_user_id
     and b.surface = 'find'
   for update;

  delete from public.refresh_operations o
   where o.user_id = v_user_id
     and o.surface = 'find'
     and o.status = 'active'
     and o.claimed_at <= v_now - private.refresh_claim_lease();

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = v_user_id
     and o.surface = 'find'
     and o.idempotency_key = p_idempotency_key;
  if found then
    return query select
      case when v_operation.status = 'succeeded' then 'replay' else 'in_progress' end,
      v_operation.id,
      v_operation.result,
      v_basket.balance,
      v_basket.balance = 1 and v_operation.status <> 'active',
      v_tier,
      v_basket.next_at,
      case when v_basket.balance = 0 and v_basket.next_at is not null
        then greatest(0, ceil(extract(epoch from (v_basket.next_at - v_now)))::bigint)
        else null end;
    return;
  end if;

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = v_user_id
     and o.surface = 'find'
     and o.status = 'active';
  if found then
    return query select 'in_progress'::text, v_operation.id, null::jsonb,
      v_basket.balance, false, v_tier, v_basket.next_at, null::bigint;
    return;
  end if;
  if v_basket.balance = 0 then
    return query select 'unavailable'::text, null::uuid, null::jsonb,
      v_basket.balance, false, v_tier, v_basket.next_at,
      case when v_basket.next_at is not null
        then greatest(0, ceil(extract(epoch from (v_basket.next_at - v_now)))::bigint)
        else null end;
    return;
  end if;

  insert into public.refresh_operations (user_id, surface, idempotency_key, claimed_at)
  values (v_user_id, 'find', p_idempotency_key, v_now)
  returning * into v_operation;
  return query select 'claimed'::text, v_operation.id, null::jsonb,
    v_basket.balance, false, v_tier, null::timestamptz, null::bigint;
end;
$$;

create or replace function public.ai_reserve_find_credits(
  p_account_id uuid,
  p_period_id uuid,
  p_request_id text,
  p_attempt integer,
  p_lease_expires_at timestamptz,
  p_now timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_period public.ai_budget_periods%rowtype;
  v_request public.ai_credit_requests%rowtype;
  v_mandatory public.ai_budget_action_envelopes%rowtype;
  v_rate public.ai_budget_rates%rowtype;
  v_max bigint;
  v_recorded bigint;
begin
  if p_request_id !~ '^find:[0-9a-f-]{36}:[1-9][0-9]*$' or p_attempt is null or p_attempt <= 0 then
    raise exception 'find_cost_invalid_request';
  end if;
  if p_now is null or p_lease_expires_at is null or p_lease_expires_at <= p_now then
    raise exception 'ai_credit_invalid_lease';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_period
    from public.ai_budget_periods p
   where p.id = p_period_id
     and p.account_id = p_account_id
   for update;
  if not found
    or v_period.status <> 'active'
    or v_period.starts_at > p_now
    or (v_period.ends_at is not null and v_period.ends_at <= p_now)
  then
    raise exception 'find_cost_period_inactive';
  end if;
  select * into strict v_mandatory
    from public.ai_budget_action_envelopes e
   where e.policy_id = v_period.policy_id
     and e.action = 'find'
     and e.stage = 'mandatory'
     and e.mandatory;
  select coalesce(sum(e.max_units), 0)::bigint into v_max
    from public.ai_budget_action_envelopes e
   where e.policy_id = v_period.policy_id
     and e.action = 'find';
  select * into strict v_rate
    from public.ai_budget_rates r
   where r.policy_id = v_period.policy_id
     and r.provider = 'postmine'
     and r.model = 'find-runtime-v1'
     and r.usage_kind = 'nano_usd';

  select * into v_request
    from public.ai_credit_requests r
   where r.account_id = p_account_id
     and r.request_id = p_request_id
   for update;
  if found then
    select coalesce(sum(c.calculated_units), 0)::bigint into v_recorded
      from public.ai_provider_calls c
     where c.request_record_id = v_request.id;
    return jsonb_build_object(
      'outcome', 'replay',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'attempt', p_attempt,
      'reservedUnits', v_request.reserved_units::text,
      'maxUnits', v_max::text,
      'recordedUnits', v_recorded::text,
      'rateId', v_rate.id,
      'leaseExpiresAt', v_request.lease_expires_at
    );
  end if;

  insert into public.ai_credit_requests (
    account_id,
    request_id,
    period_id,
    policy_id,
    action,
    reserved_units,
    lease_expires_at,
    last_attempt
  ) values (
    p_account_id,
    p_request_id,
    p_period_id,
    v_period.policy_id,
    'find',
    v_mandatory.max_units,
    p_lease_expires_at,
    p_attempt
  ) returning * into v_request;
  insert into public.ai_provider_attempts (request_record_id, account_id, attempt)
  values (v_request.id, p_account_id, p_attempt);

  return jsonb_build_object(
    'outcome', 'reserved',
    'requestId', v_request.request_id,
    'periodId', v_request.period_id,
    'attempt', p_attempt,
    'reservedUnits', v_request.reserved_units::text,
    'maxUnits', v_max::text,
    'recordedUnits', '0',
    'rateId', v_rate.id,
    'leaseExpiresAt', v_request.lease_expires_at
  );
end;
$$;

create or replace function public.ai_extend_find_reservation(
  p_account_id uuid,
  p_request_id text,
  p_extension_key text,
  p_lease_expires_at timestamptz,
  p_now timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request public.ai_credit_requests%rowtype;
  v_extension public.ai_reservation_extensions%rowtype;
  v_envelope public.ai_budget_action_envelopes%rowtype;
  v_rate public.ai_budget_rates%rowtype;
  v_max bigint;
  v_recorded bigint;
begin
  if p_extension_key <> 'grok-rescue' then raise exception 'find_cost_invalid_extension'; end if;
  if p_now is null or p_lease_expires_at is null or p_lease_expires_at <= p_now then
    raise exception 'ai_credit_invalid_lease';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_request
    from public.ai_credit_requests r
   where r.account_id = p_account_id
     and r.request_id = p_request_id
   for update;
  if not found then raise exception 'ai_credit_request_not_found'; end if;
  if v_request.status <> 'reserved' then raise exception 'ai_credit_request_terminal'; end if;
  select * into strict v_envelope
    from public.ai_budget_action_envelopes e
   where e.policy_id = v_request.policy_id
     and e.action = 'find'
     and e.stage = 'grok_rescue'
     and not e.mandatory;
  select coalesce(sum(e.max_units), 0)::bigint into v_max
    from public.ai_budget_action_envelopes e
   where e.policy_id = v_request.policy_id
     and e.action = 'find';
  select * into strict v_rate
    from public.ai_budget_rates r
   where r.policy_id = v_request.policy_id
     and r.provider = 'postmine'
     and r.model = 'find-runtime-v1'
     and r.usage_kind = 'nano_usd';

  select * into v_extension
    from public.ai_reservation_extensions e
   where e.request_record_id = v_request.id
     and e.extension_key = p_extension_key;
  if found then
    select coalesce(sum(c.calculated_units), 0)::bigint into v_recorded
      from public.ai_provider_calls c
     where c.request_record_id = v_request.id;
    return jsonb_build_object(
      'outcome', 'replay',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'attempt', v_request.last_attempt,
      'reservedUnits', v_request.reserved_units::text,
      'maxUnits', v_max::text,
      'recordedUnits', v_recorded::text,
      'rateId', v_rate.id,
      'leaseExpiresAt', v_request.lease_expires_at
    );
  end if;
  if v_request.reserved_units + v_envelope.max_units > v_max then
    raise exception 'find_cost_ceiling_exceeded';
  end if;

  insert into public.ai_reservation_extensions (request_record_id, extension_key, amount_units)
  values (v_request.id, p_extension_key, v_envelope.max_units);
  update public.ai_credit_requests r
     set reserved_units = r.reserved_units + v_envelope.max_units,
         lease_expires_at = greatest(r.lease_expires_at, p_lease_expires_at)
   where r.id = v_request.id
   returning * into v_request;

  return jsonb_build_object(
    'outcome', 'extended',
    'requestId', v_request.request_id,
    'periodId', v_request.period_id,
    'attempt', v_request.last_attempt,
    'reservedUnits', v_request.reserved_units::text,
    'maxUnits', v_max::text,
    'recordedUnits', '0',
    'rateId', v_rate.id,
    'leaseExpiresAt', v_request.lease_expires_at
  );
end;
$$;

drop function public.claim_initial_opportunity_find_run(uuid, uuid, uuid, timestamptz);

create function public.claim_initial_opportunity_find_run(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_entitlement_tier text,
  p_entitlement_period_id uuid,
  p_entitlement_period_ends_at timestamptz,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.opportunity_find_state%rowtype;
  v_run public.opportunity_find_runs%rowtype;
  v_operation public.refresh_operations%rowtype;
  v_basket public.refresh_baskets%rowtype;
  v_key text := 'initial:' || p_project_id::text;
  v_had_operation boolean;
begin
  perform private.assert_opportunity_find_scope(p_user_id, p_workspace_id, p_project_id);
  if p_now is null then raise exception 'opportunity_find_now_required'; end if;
  perform private.reconcile_find_refresh_basket(
    p_user_id,
    p_entitlement_tier,
    p_entitlement_period_id,
    p_entitlement_period_ends_at,
    p_now
  );
  select * into strict v_basket
    from public.refresh_baskets b
   where b.user_id = p_user_id
     and b.surface = 'find'
   for update;

  insert into public.opportunity_find_state (user_id, workspace_id, project_id)
  values (p_user_id, p_workspace_id, p_project_id)
  on conflict (project_id) do nothing;
  select * into v_state
    from public.opportunity_find_state s
   where s.project_id = p_project_id
     and s.user_id = p_user_id
     and s.workspace_id = p_workspace_id
   for update;
  if not found then raise exception 'opportunity_find_state_scope_invalid'; end if;

  if v_state.initial_run_id is not null then
    select * into strict v_run
      from public.opportunity_find_runs r
     where r.id = v_state.initial_run_id
     for update;
    if v_run.status in ('success', 'partial_success') then
      return jsonb_build_object('outcome', 'replay', 'runId', v_run.id, 'attempt', v_run.attempt);
    end if;
    select * into v_operation
      from public.refresh_operations o
     where o.user_id = p_user_id
       and o.surface = 'find'
       and o.idempotency_key = v_key
     for update;
    v_had_operation := found;
    if v_had_operation and v_operation.claimed_at > p_now - private.refresh_claim_lease() then
      return jsonb_build_object('outcome', 'in_progress', 'runId', v_run.id, 'attempt', v_run.attempt);
    end if;
    if v_basket.balance = 0 then
      return jsonb_build_object('outcome', 'unavailable', 'runId', null, 'attempt', 0);
    end if;
    perform private.release_find_cost_request(
      p_user_id,
      v_run.id,
      v_run.attempt,
      'lease_expired',
      p_now
    );
    if v_had_operation then
      update public.refresh_operations o
         set claimed_at = p_now
       where o.id = v_operation.id;
    else
      delete from public.refresh_operations o
       where o.user_id = p_user_id
         and o.surface = 'find'
         and o.status = 'active'
         and o.claimed_at <= p_now - private.refresh_claim_lease();
      if exists (
        select 1 from public.refresh_operations o
         where o.user_id = p_user_id
           and o.surface = 'find'
           and o.status = 'active'
      ) then
        return jsonb_build_object('outcome', 'unavailable', 'runId', null, 'attempt', 0);
      end if;
      insert into public.refresh_operations (user_id, surface, idempotency_key, claimed_at)
      values (p_user_id, 'find', v_key, p_now);
    end if;
    update public.opportunity_find_runs r
       set status = 'active',
           attempt = r.attempt + 1,
           source_outcomes = null,
           active_batch = null,
           completed_at = null,
           claimed_at = p_now
     where r.id = v_run.id
     returning * into v_run;
    return jsonb_build_object('outcome', 'claimed', 'runId', v_run.id, 'attempt', v_run.attempt);
  end if;

  delete from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = 'find'
     and o.status = 'active'
     and o.claimed_at <= p_now - private.refresh_claim_lease();
  if v_basket.balance = 0 or exists (
    select 1 from public.refresh_operations o
     where o.user_id = p_user_id
       and o.surface = 'find'
       and o.status = 'active'
  ) then
    return jsonb_build_object('outcome', 'unavailable', 'runId', null, 'attempt', 0);
  end if;

  insert into public.refresh_operations (user_id, surface, idempotency_key, claimed_at)
  values (p_user_id, 'find', v_key, p_now);
  insert into public.opportunity_find_runs (
    user_id, workspace_id, project_id, kind, idempotency_key, claimed_at
  ) values (
    p_user_id, p_workspace_id, p_project_id, 'initial', v_key, p_now
  ) returning * into v_run;
  update public.opportunity_find_state s
     set initial_run_id = v_run.id,
         updated_at = p_now
   where s.project_id = p_project_id;
  return jsonb_build_object('outcome', 'claimed', 'runId', v_run.id, 'attempt', v_run.attempt);
end;
$$;

create or replace function public.claim_manual_opportunity_find_run(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_idempotency_key text,
  p_operation_id uuid,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.opportunity_find_state%rowtype;
  v_run public.opportunity_find_runs%rowtype;
  v_other public.opportunity_find_runs%rowtype;
begin
  perform private.assert_opportunity_find_scope(p_user_id, p_workspace_id, p_project_id);
  perform private.validate_refresh_request('find', p_idempotency_key);
  if p_operation_id is null then raise exception 'refresh_operation_id_required'; end if;
  if p_now is null then raise exception 'opportunity_find_now_required'; end if;
  if not exists (
    select 1 from public.refresh_operations o
     where o.id = p_operation_id
       and o.user_id = p_user_id
       and o.surface = 'find'
       and o.idempotency_key = p_idempotency_key
       and o.status = 'active'
  ) then
    raise exception 'refresh_operation_not_claimed';
  end if;

  select * into v_state
    from public.opportunity_find_state s
   where s.project_id = p_project_id
     and s.user_id = p_user_id
     and s.workspace_id = p_workspace_id
   for update;
  if not found or v_state.initial_run_id is null then
    raise exception 'opportunity_find_initial_required';
  end if;

  select * into v_run
    from public.opportunity_find_runs r
   where r.user_id = p_user_id
     and r.project_id = p_project_id
     and r.idempotency_key = p_idempotency_key
   for update;
  if found then
    if v_run.status in ('success', 'partial_success') then
      delete from public.refresh_operations o where o.id = p_operation_id and o.status = 'active';
      return jsonb_build_object('outcome', 'replay', 'runId', v_run.id, 'attempt', v_run.attempt);
    end if;
    if v_run.status = 'active' and v_run.operation_id = p_operation_id then
      return jsonb_build_object('outcome', 'in_progress', 'runId', v_run.id, 'attempt', v_run.attempt);
    end if;
    perform private.release_find_cost_request(
      p_user_id,
      v_run.id,
      v_run.attempt,
      'lease_expired',
      p_now
    );
    update public.opportunity_find_runs r
       set status = 'active',
           operation_id = p_operation_id,
           attempt = r.attempt + 1,
           source_outcomes = null,
           active_batch = null,
           completed_at = null,
           claimed_at = p_now
     where r.id = v_run.id
     returning * into v_run;
    return jsonb_build_object('outcome', 'claimed', 'runId', v_run.id, 'attempt', v_run.attempt);
  end if;

  select * into v_other
    from public.opportunity_find_runs r
   where r.user_id = p_user_id
     and r.project_id = p_project_id
     and r.status = 'active'
   for update;
  if found then
    if v_other.claimed_at <= p_now - private.refresh_claim_lease() then
      perform private.release_find_cost_request(
        p_user_id,
        v_other.id,
        v_other.attempt,
        'lease_expired',
        p_now
      );
      update public.opportunity_find_runs r
         set status = 'full_failure',
             source_outcomes = private.find_failed_source_outcomes(),
             active_batch = private.opportunity_active_batch(p_project_id),
             completed_at = p_now
       where r.id = v_other.id;
    else
      delete from public.refresh_operations o where o.id = p_operation_id and o.status = 'active';
      return jsonb_build_object('outcome', 'in_progress', 'runId', v_other.id, 'attempt', v_other.attempt);
    end if;
  end if;

  insert into public.opportunity_find_runs (
    user_id, workspace_id, project_id, kind, idempotency_key, operation_id, claimed_at
  ) values (
    p_user_id, p_workspace_id, p_project_id, 'manual', p_idempotency_key, p_operation_id, p_now
  ) returning * into v_run;
  return jsonb_build_object('outcome', 'claimed', 'runId', v_run.id, 'attempt', v_run.attempt);
end;
$$;

drop function public.complete_opportunity_find_run(uuid, uuid, uuid, uuid, integer, uuid, jsonb, timestamptz);

create function public.complete_opportunity_find_run(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_run_id uuid,
  p_attempt integer,
  p_operation_id uuid,
  p_source_outcomes jsonb,
  p_entitlement_tier text,
  p_entitlement_period_id uuid,
  p_entitlement_period_ends_at timestamptz,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.opportunity_find_runs%rowtype;
  v_state public.opportunity_find_state%rowtype;
  v_source text;
  v_status text;
  v_item_ids jsonb;
  v_successes integer := 0;
  v_failures integer := 0;
  v_expected integer;
  v_valid integer;
  v_outcome text;
  v_batch jsonb;
  v_refresh jsonb;
  v_cost_ok boolean;
begin
  perform private.assert_opportunity_find_scope(p_user_id, p_workspace_id, p_project_id);
  perform private.assert_find_entitlement(
    p_user_id,
    p_entitlement_tier,
    p_entitlement_period_id,
    p_entitlement_period_ends_at,
    p_now,
    false
  );
  if not private.valid_opportunity_find_outcomes(p_source_outcomes) then
    raise exception 'opportunity_find_invalid_source_outcomes';
  end if;
  if p_attempt is null or p_attempt <= 0 or p_now is null then
    raise exception 'opportunity_find_attempt_required';
  end if;

  select * into v_run
    from public.opportunity_find_runs r
   where r.id = p_run_id
     and r.user_id = p_user_id
     and r.workspace_id = p_workspace_id
     and r.project_id = p_project_id
   for update;
  if not found then raise exception 'opportunity_find_run_not_found'; end if;
  if v_run.status <> 'active' then
    return jsonb_build_object('outcome', 'replay', 'runId', v_run.id, 'result', jsonb_build_object(
      'outcome', v_run.status,
      'sourceOutcomes', v_run.source_outcomes,
      'activeBatch', v_run.active_batch
    ));
  end if;
  if v_run.attempt <> p_attempt or v_run.operation_id is distinct from p_operation_id then
    return jsonb_build_object('outcome', 'stale', 'runId', v_run.id, 'attempt', v_run.attempt);
  end if;

  perform 1
    from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = 'find'
     and o.idempotency_key = v_run.idempotency_key
     and o.status = 'active'
     and (v_run.kind = 'initial' or o.id = v_run.operation_id)
   for update;
  if not found then
    return jsonb_build_object('outcome', 'stale', 'runId', v_run.id, 'attempt', v_run.attempt);
  end if;

  foreach v_source in array array['x', 'reddit', 'hn', 'threads'] loop
    v_status := p_source_outcomes -> v_source ->> 'status';
    if v_status = 'success' then v_successes := v_successes + 1; end if;
    if v_status = 'failed' then v_failures := v_failures + 1; end if;
  end loop;
  if v_successes = 0 and v_failures > 0 then
    v_outcome := 'full_failure';
  elsif v_failures > 0 then
    v_outcome := 'partial_success';
  else
    v_outcome := 'success';
  end if;

  v_cost_ok := private.finish_find_cost_request(
    p_user_id,
    p_entitlement_period_id,
    p_run_id,
    p_attempt,
    v_outcome <> 'full_failure',
    p_now
  );
  if not v_cost_ok then
    v_outcome := 'full_failure';
    p_source_outcomes := private.find_failed_source_outcomes();
  end if;

  select * into strict v_state
    from public.opportunity_find_state s
   where s.project_id = p_project_id
   for update;

  if v_outcome <> 'full_failure' then
    foreach v_source in array array['x', 'reddit', 'hn', 'threads'] loop
      if p_source_outcomes -> v_source ->> 'status' <> 'success' then continue; end if;
      v_item_ids := p_source_outcomes -> v_source -> 'itemIds';
      v_expected := jsonb_array_length(v_item_ids);
      select count(*) into v_valid
        from public.agents_feed f
       where f.workspace_id = p_workspace_id
         and f.project_id = p_project_id
         and f.type = 'opportunity'
         and f.platform = v_source
         and f.id in (select value::uuid from jsonb_array_elements_text(v_item_ids) item(value));
      if v_valid <> v_expected then raise exception 'opportunity_find_item_scope_invalid'; end if;

      update public.agents_feed f
         set status = 'dismissed'
       where f.workspace_id = p_workspace_id
         and f.project_id = p_project_id
         and f.type = 'opportunity'
         and f.platform = v_source
         and f.id in (
           select a.item_id from public.opportunity_active_items a
            where a.project_id = p_project_id and a.source = v_source
         )
         and not (f.id = any(array(select value::uuid from jsonb_array_elements_text(v_item_ids) item(value))));
      delete from public.opportunity_active_items a
       where a.project_id = p_project_id and a.source = v_source;
      insert into public.opportunity_active_items (
        workspace_id, project_id, source, item_id, position, installed_run_id, installed_at
      )
      select p_workspace_id,
             p_project_id,
             v_source,
             item.value::uuid,
             item.ordinality - 1,
             p_run_id,
             p_now
        from jsonb_array_elements_text(v_item_ids) with ordinality item(value, ordinality);
      update public.agents_feed f
         set status = 'current'
       where f.id in (select value::uuid from jsonb_array_elements_text(v_item_ids) item(value));
    end loop;
    update public.opportunity_find_state s
       set current_run_id = p_run_id,
           batch_version = s.batch_version + 1,
           updated_at = p_now
     where s.project_id = p_project_id;
  end if;

  v_batch := private.opportunity_active_batch(p_project_id);
  update public.opportunity_find_runs r
     set status = v_outcome,
         source_outcomes = p_source_outcomes,
         active_batch = v_batch,
         completed_at = p_now
   where r.id = p_run_id;

  if v_outcome <> 'full_failure' then
    v_refresh := private.complete_find_refresh_operation(
      p_user_id,
      v_run.idempotency_key,
      jsonb_build_object(
        'outcome', v_outcome,
        'runId', p_run_id,
        'sourceOutcomes', p_source_outcomes,
        'activeBatch', v_batch
      ),
      p_entitlement_tier,
      p_entitlement_period_id,
      p_entitlement_period_ends_at,
      p_now
    );
  end if;

  return jsonb_build_object(
    'outcome', 'committed',
    'runId', p_run_id,
    'result', jsonb_build_object(
      'outcome', v_outcome,
      'sourceOutcomes', p_source_outcomes,
      'activeBatch', v_batch
    ),
    'refresh', v_refresh
  );
end;
$$;

create or replace function private.ai_reconciliation_candidates(
  p_account_id uuid,
  p_request_id text,
  p_now timestamptz
)
returns table (
  account_id uuid,
  request_record_id uuid,
  request_id text,
  period_id uuid,
  attempt integer,
  disposition text,
  charge_units bigint,
  incident_reason text,
  reserved_units bigint,
  request_state jsonb
)
language sql
stable
set search_path = public, private
as $$
  with base as (
    select
      r.account_id,
      r.id as request_record_id,
      r.request_id,
      r.period_id,
      r.last_attempt as attempt,
      r.reserved_units,
      r.lease_expires_at,
      p.status as period_status,
      p.starts_at as period_starts_at,
      p.ends_at as period_ends_at,
      pa.outcome as ai_attempt_outcome,
      cga.status as composer_status,
      cga.assistant_turn_id,
      (
        cga.status = 'completed'
        and cga.assistant_turn_id is not null
        and exists (
          select 1
            from project_chat_turns t
           where t.id = cga.assistant_turn_id
             and t.user_id = r.account_id
             and t.idempotency_key = r.request_id
             and t.role = 'assistant'
        )
      ) as durable_committed,
      calls.call_count,
      calls.contributing_count,
      calls.invalid_count,
      calls.charge_numeric,
      incident.reason as existing_incident_reason
    from ai_credit_requests r
    join ai_budget_periods p on p.id = r.period_id
    left join ai_provider_attempts pa
      on pa.request_record_id = r.id and pa.attempt = r.last_attempt
    left join composer_generation_attempts cga
      on cga.user_id = r.account_id
     and cga.request_id = r.request_id
     and cga.attempt_number = r.last_attempt
    left join lateral (
      select
        count(pc.id)::integer as call_count,
        count(pc.id) filter (where pc.contributes)::integer as contributing_count,
        count(pc.id) filter (
          where pc.contributes and (pc.outcome <> 'succeeded' or pc.calculated_units is null)
        )::integer as invalid_count,
        coalesce(sum(pc.calculated_units) filter (
          where pc.contributes and pc.outcome = 'succeeded' and pc.calculated_units is not null
        ), 0)::numeric as charge_numeric
      from ai_provider_calls pc
      where pc.request_record_id = r.id and pc.attempt = r.last_attempt
    ) calls on true
    left join lateral (
      select i.reason
        from ai_reconciliation_incidents i
       where i.request_record_id = r.id and i.status = 'open'
       order by i.created_at, i.id
       limit 1
    ) incident on true
    where r.status = 'reserved'
      and r.action <> 'find'
      and (p_account_id is null or r.account_id = p_account_id)
      and (p_request_id is null or r.request_id = p_request_id)
  ), classified as (
    select
      b.*,
      case
        when b.durable_committed
         and b.ai_attempt_outcome = 'active'
         and b.contributing_count > 0
         and b.invalid_count = 0
         and b.existing_incident_reason is null
         and b.charge_numeric <= b.reserved_units::numeric
          then 'finalize'
        when not b.durable_committed
         and b.lease_expires_at <= p_now
         and b.call_count = 0
         and b.existing_incident_reason is null
          then 'release'
        else 'incident'
      end as disposition,
      case
        when b.durable_committed and b.contributing_count = 0 then 'missing_usage'
        when b.durable_committed and b.charge_numeric > b.reserved_units::numeric then 'charge_exceeds_reserve'
        else coalesce(b.existing_incident_reason, 'ambiguous_usage')
      end as incident_reason
    from base b
    where b.durable_committed or b.lease_expires_at <= p_now
  )
  select
    c.account_id,
    c.request_record_id,
    c.request_id,
    c.period_id,
    c.attempt,
    c.disposition,
    case when c.disposition = 'finalize' then c.charge_numeric::bigint else 0 end,
    case when c.disposition = 'incident' then c.incident_reason else null end,
    c.reserved_units,
    jsonb_build_object(
      'leaseExpiresAt', c.lease_expires_at,
      'periodStatus', c.period_status,
      'periodStartsAt', c.period_starts_at,
      'periodEndsAt', c.period_ends_at,
      'aiAttemptOutcome', c.ai_attempt_outcome,
      'composerStatus', c.composer_status,
      'assistantTurnId', c.assistant_turn_id,
      'durableCommitted', c.durable_committed,
      'callCount', c.call_count,
      'contributingCount', c.contributing_count,
      'invalidCount', c.invalid_count,
      'chargeUnits', case
        when c.charge_numeric <= 9223372036854775807::numeric then c.charge_numeric::bigint::text
        else null
      end,
      'existingIncidentReason', c.existing_incident_reason,
      'reservedUnits', c.reserved_units::text
    )
  from classified c
  order by c.account_id, c.request_id
$$;

create or replace function public.ai_reconcile_find_reservation(
  p_account_id uuid,
  p_run_id uuid,
  p_attempt integer,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request public.ai_credit_requests%rowtype;
  v_run public.opportunity_find_runs%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_request
    from public.ai_credit_requests r
   where r.account_id = p_account_id
     and r.request_id = 'find:' || p_run_id::text || ':' || p_attempt::text
   for update;
  if not found then raise exception 'ai_credit_request_not_found'; end if;
  if v_request.status <> 'reserved' then
    return jsonb_build_object('outcome', 'replay', 'status', v_request.status);
  end if;
  if v_request.lease_expires_at > p_now then
    return jsonb_build_object('outcome', 'in_progress', 'status', v_request.status);
  end if;

  perform private.release_find_cost_request(
    p_account_id,
    p_run_id,
    p_attempt,
    'lease_expired',
    p_now
  );
  select * into v_run
    from public.opportunity_find_runs r
   where r.id = p_run_id
     and r.user_id = p_account_id
   for update;
  if found and v_run.status = 'active' and v_run.attempt = p_attempt then
    update public.opportunity_find_runs r
       set status = 'full_failure',
           source_outcomes = private.find_failed_source_outcomes(),
           active_batch = private.opportunity_active_batch(v_run.project_id),
           completed_at = p_now
     where r.id = v_run.id;
  end if;
  return jsonb_build_object('outcome', 'released', 'status', 'released');
end;
$$;

revoke all on function private.assert_find_entitlement(uuid, text, uuid, timestamptz, timestamptz, boolean)
  from public, anon, authenticated;
revoke all on function private.reconcile_find_refresh_basket(uuid, text, uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke all on function private.find_failed_source_outcomes()
  from public, anon, authenticated;
revoke all on function private.release_find_cost_request(uuid, uuid, integer, text, timestamptz)
  from public, anon, authenticated;
revoke all on function private.finish_find_cost_request(uuid, uuid, uuid, integer, boolean, timestamptz)
  from public, anon, authenticated;
revoke all on function private.complete_find_refresh_operation(uuid, text, jsonb, text, uuid, timestamptz, timestamptz)
  from public, anon, authenticated;

revoke all on function public.read_find_refresh_availability(text, uuid, timestamptz)
  from public, anon;
grant execute on function public.read_find_refresh_availability(text, uuid, timestamptz)
  to authenticated;
revoke all on function public.begin_find_refresh_operation(text, text, uuid, timestamptz)
  from public, anon;
grant execute on function public.begin_find_refresh_operation(text, text, uuid, timestamptz)
  to authenticated;

revoke all on function public.ai_reserve_find_credits(uuid, uuid, text, integer, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_reserve_find_credits(uuid, uuid, text, integer, timestamptz, timestamptz)
  to service_role;
revoke all on function public.ai_extend_find_reservation(uuid, text, text, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_extend_find_reservation(uuid, text, text, timestamptz, timestamptz)
  to service_role;
revoke all on function public.ai_reconcile_find_reservation(uuid, uuid, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_reconcile_find_reservation(uuid, uuid, integer, timestamptz)
  to service_role;

revoke all on function public.claim_initial_opportunity_find_run(uuid, uuid, uuid, text, uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_initial_opportunity_find_run(uuid, uuid, uuid, text, uuid, timestamptz, timestamptz)
  to service_role;
revoke all on function public.claim_manual_opportunity_find_run(uuid, uuid, uuid, text, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_manual_opportunity_find_run(uuid, uuid, uuid, text, uuid, timestamptz)
  to service_role;
revoke all on function public.complete_opportunity_find_run(uuid, uuid, uuid, uuid, integer, uuid, jsonb, text, uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.complete_opportunity_find_run(uuid, uuid, uuid, uuid, integer, uuid, jsonb, text, uuid, timestamptz, timestamptz)
  to service_role;
