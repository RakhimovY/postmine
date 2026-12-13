
create or replace function private.ai_finalize_credits(
  p_account_id uuid,
  p_request_id text,
  p_attempt integer,
  p_result_committed boolean,
  p_failure_outcome text,
  p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_request ai_credit_requests%rowtype;
  v_period ai_budget_periods%rowtype;
  v_charge_numeric numeric;
  v_charge bigint;
  v_release bigint;
  v_spendable boolean;
  v_incident_reason text;
  v_charge_capped boolean := false;
begin
  if p_attempt is null or p_attempt <= 0 then raise exception 'ai_credit_invalid_attempt'; end if;
  if p_result_committed is null then raise exception 'ai_credit_invalid_commit_state'; end if;
  if p_result_committed and p_failure_outcome is not null then raise exception 'ai_credit_invalid_failure_outcome'; end if;
  if not p_result_committed and p_failure_outcome not in ('provider_error', 'validation_rejected', 'uncommitted') then
    raise exception 'ai_credit_invalid_failure_outcome';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_request from ai_credit_requests
   where account_id = p_account_id and request_id = p_request_id
   for update;
  if not found then raise exception 'ai_credit_request_not_found'; end if;
  select * into v_period from ai_budget_periods where id = v_request.period_id for update;

  if v_request.status = 'finalized' then
    return jsonb_build_object(
      'outcome', 'replay',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'status', 'finalized',
      'chargedUnits', v_request.charged_units::text,
      'releasedUnits', (v_request.reserved_units - v_request.charged_units)::text,
      'spendableUnits', private.ai_period_available(v_period)::text
    );
  elsif v_request.status = 'released' then
    return jsonb_build_object(
      'outcome', 'replay',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'status', 'released',
      'chargedUnits', '0',
      'releasedUnits', v_request.reserved_units::text,
      'spendableUnits', private.ai_period_available(v_period)::text
    );
  elsif v_request.status = 'incident' then
    return jsonb_build_object(
      'outcome', 'incident',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'status', 'incident',
      'chargedUnits', '0',
      'releasedUnits', '0',
      'spendableUnits', private.ai_period_available(v_period)::text
    );
  end if;

  if not p_result_committed then
    return private.ai_release_credits(
      p_account_id,
      p_request_id,
      p_failure_outcome,
      p_now,
      false
    ) || jsonb_build_object('chargedUnits', '0');
  end if;

  if p_attempt <> v_request.last_attempt or not exists (
    select 1 from ai_provider_attempts
     where request_record_id = v_request.id and attempt = p_attempt and outcome = 'active'
  ) then
    raise exception 'ai_credit_attempt_not_active';
  end if;

  if exists (
    select 1 from ai_reconciliation_incidents
     where request_record_id = v_request.id and status = 'open'
  ) then
    v_incident_reason := 'ambiguous_usage';
  elsif not exists (
    select 1 from ai_provider_calls
     where request_record_id = v_request.id and attempt = p_attempt and contributes
  ) then
    v_incident_reason := 'missing_usage';
    perform private.ai_open_reconciliation_incident(
      p_account_id,
      v_request.id,
      null,
      v_incident_reason,
      jsonb_build_object('attempt', p_attempt)
    );
  elsif exists (
    select 1 from ai_provider_calls
     where request_record_id = v_request.id
       and attempt = p_attempt
       and contributes
       and (outcome <> 'succeeded' or calculated_units is null)
  ) then
    v_incident_reason := 'ambiguous_usage';
    perform private.ai_open_reconciliation_incident(
      p_account_id,
      v_request.id,
      null,
      v_incident_reason,
      jsonb_build_object('attempt', p_attempt)
    );
  end if;

  if v_incident_reason is not null then
    update ai_credit_requests
       set status = 'incident',
           charged_units = 0,
           terminal_reason = v_incident_reason,
           finalized_at = p_now
     where id = v_request.id and status = 'reserved'
     returning * into v_request;
    if not found then raise exception 'ai_credit_incident_status_conflict'; end if;
    update ai_provider_attempts
       set outcome = 'incident', completed_at = p_now
     where request_record_id = v_request.id and attempt = p_attempt;
    select * into v_period from ai_budget_periods where id = v_request.period_id;
    return jsonb_build_object(
      'outcome', 'incident',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'status', 'incident',
      'chargedUnits', '0',
      'releasedUnits', v_request.reserved_units::text,
      'spendableUnits', private.ai_period_available(v_period)::text
    );
  end if;

  select coalesce(sum(calculated_units), 0) into v_charge_numeric
    from ai_provider_calls
   where request_record_id = v_request.id and attempt = p_attempt and contributes;
  if v_charge_numeric > 9223372036854775807::numeric then
    raise exception 'ai_credit_int64_overflow';
  end if;
  v_charge := v_charge_numeric::bigint;
  if v_charge > v_request.reserved_units then
    insert into ai_reconciliation_incidents (
      account_id,
      request_record_id,
      reason,
      details,
      status,
      resolved_at
    ) values (
      p_account_id,
      v_request.id,
      'charge_exceeds_reserve',
      jsonb_build_object(
        'attempt', p_attempt,
        'reservedUnits', v_request.reserved_units::text,
        'calculatedUnits', v_charge::text,
        'absorbedUnits', (v_charge - v_request.reserved_units)::text
      ),
      'resolved',
      p_now
    );
    v_charge := v_request.reserved_units;
    v_charge_capped := true;
  end if;

  v_release := v_request.reserved_units - v_charge;
  v_spendable := v_period.status = 'active'
    and v_period.starts_at <= p_now
    and (v_period.ends_at is null or v_period.ends_at > p_now);
  update ai_budget_periods
     set reserved_units = reserved_units - v_request.reserved_units,
         spent_units = private.ai_checked_add(spent_units, v_charge),
         expired_units = case
           when v_spendable then expired_units
           else private.ai_checked_add(expired_units, v_release)
         end
   where id = v_period.id
   returning * into v_period;
  update ai_credit_requests
     set status = 'finalized',
         charged_units = v_charge,
         terminal_reason = case when v_charge_capped then 'charge_capped' else 'committed' end,
         finalized_at = p_now
   where id = v_request.id
   returning * into v_request;
  update ai_provider_attempts
     set outcome = 'committed', result_committed = true, completed_at = p_now
   where request_record_id = v_request.id and attempt = p_attempt;

  if v_charge > 0 then
    insert into ai_budget_ledger (
      account_id,
      period_id,
      request_record_id,
      policy_id,
      entry_type,
      amount_units,
      idempotency_key,
      reason
    ) values (
      p_account_id,
      v_period.id,
      v_request.id,
      v_period.policy_id,
      'finalize',
      v_charge,
      'request:' || p_request_id || ':finalize',
      case when v_charge_capped then 'charge_capped' else 'committed_usage' end
    );
  end if;
  if v_release > 0 then
    insert into ai_budget_ledger (
      account_id,
      period_id,
      request_record_id,
      policy_id,
      entry_type,
      amount_units,
      idempotency_key,
      spendable_release,
      reason
    ) values (
      p_account_id,
      v_period.id,
      v_request.id,
      v_period.policy_id,
      'release',
      v_release,
      'request:' || p_request_id || ':finalize_remainder',
      v_spendable,
      'finalize_remainder'
    );
  end if;

  return jsonb_build_object(
    'outcome', 'finalized',
    'requestId', v_request.request_id,
    'periodId', v_request.period_id,
    'status', 'finalized',
    'chargedUnits', v_charge::text,
    'releasedUnits', v_release::text,
    'spendableUnits', private.ai_period_available(v_period)::text
  );
end
$$;

create or replace function private.ai_operator_request_buckets(
  p_account_id uuid,
  p_tier text
)
returns jsonb
language sql
stable
set search_path = public, private
as $$
  with scoped as (
    select request.*
      from ai_credit_requests request
      join ai_budget_periods period on period.id = request.period_id
     where (p_account_id is not null and request.account_id = p_account_id)
        or (p_tier is not null and period.tier = p_tier)
  ), released as (
    select ledger.request_record_id, sum(ledger.amount_units)::bigint as released_units
      from ai_budget_ledger ledger
      join scoped request on request.id = ledger.request_record_id
     where ledger.entry_type = 'release'
     group by ledger.request_record_id
  )
  select jsonb_build_object(
    'reserved', jsonb_build_object(
      'count', count(*) filter (where request.status = 'reserved'),
      'heldUnits', coalesce(
        sum(request.reserved_units) filter (where request.status = 'reserved'),
        0
      )::text
    ),
    'incident', jsonb_build_object(
      'count', count(*) filter (where request.status = 'incident'),
      'heldUnits', coalesce(
        sum(greatest(request.reserved_units - coalesce(released.released_units, 0), 0))
          filter (where request.status = 'incident'),
        0
      )::text
    ),
    'capped', jsonb_build_object(
      'count', count(*) filter (
        where request.status = 'finalized' and request.terminal_reason = 'charge_capped'
      ),
      'heldUnits', '0'
    )
  )
  from scoped request
  left join released on released.request_record_id = request.id
$$;

create or replace function public.ai_credit_operator_inspect(
  p_account_id uuid,
  p_tier text,
  p_now timestamptz
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, private
as $$
begin
  if (p_account_id is null) = (p_tier is null) then raise exception 'ai_credit_inspection_scope_required'; end if;
  if p_tier is not null and p_tier not in ('guest', 'free', 'pro') then
    raise exception 'ai_credit_invalid_tier';
  end if;
  if p_now is null then raise exception 'ai_credit_invalid_operator_time'; end if;
  return jsonb_build_object(
    'scope', jsonb_build_object('accountId', p_account_id, 'tier', p_tier),
    'policies', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', policy.id,
        'version', policy.version,
        'tier', policy.tier,
        'grantUnits', policy.grant_units::text,
        'intervalKind', policy.interval_kind,
        'effectiveAt', policy.effective_at,
        'operatorActionId', policy.operator_action_id
      ) order by policy.tier, policy.effective_at, policy.created_at)
      from ai_budget_policies policy
      where (p_tier is not null and policy.tier = p_tier)
         or (p_account_id is not null and policy.tier in (
           select distinct period.tier from ai_budget_periods period where period.account_id = p_account_id
         ))
    ), '[]'::jsonb),
    'periods', coalesce((
      select jsonb_agg(private.ai_operator_period_json(period) order by period.account_id, period.starts_at, period.id)
      from ai_budget_periods period
      where (p_account_id is not null and period.account_id = p_account_id)
         or (p_tier is not null and period.tier = p_tier)
    ), '[]'::jsonb),
    'requestBuckets', private.ai_operator_request_buckets(p_account_id, p_tier),
    'capped', (
      select jsonb_build_object(
        'count', count(*),
        'absorbedUnits', coalesce(sum((incident.details->>'absorbedUnits')::bigint), 0)::text
      )
      from ai_reconciliation_incidents incident
      join ai_credit_requests request on request.id = incident.request_record_id
      join ai_budget_periods period on period.id = request.period_id
      where incident.reason = 'charge_exceeds_reserve'
        and incident.status = 'resolved'
        and request.status = 'finalized'
        and request.terminal_reason = 'charge_capped'
        and (
          (p_account_id is not null and incident.account_id = p_account_id)
          or (p_tier is not null and period.tier = p_tier)
        )
    ),
    'requests', coalesce((
      select jsonb_agg(jsonb_build_object(
        'requestId', request.request_id,
        'periodId', request.period_id,
        'status', request.status,
        'reservedUnits', request.reserved_units::text,
        'chargedUnits', request.charged_units::text,
        'leaseExpiresAt', request.lease_expires_at,
        'terminalReason', request.terminal_reason,
        'operatorActionId', request.operator_action_id
      ) order by request.account_id, request.created_at, request.id)
      from ai_credit_requests request
      join ai_budget_periods period on period.id = request.period_id
      where (p_account_id is not null and request.account_id = p_account_id)
         or (p_tier is not null and period.tier = p_tier)
    ), '[]'::jsonb),
    'incidents', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', incident.id,
        'accountId', incident.account_id,
        'requestRecordId', incident.request_record_id,
        'providerCallId', incident.provider_call_id,
        'reason', incident.reason,
        'details', incident.details,
        'status', incident.status,
        'operatorActionId', incident.operator_action_id,
        'createdAt', incident.created_at
      ) order by incident.account_id, incident.created_at, incident.id)
      from ai_reconciliation_incidents incident
      join ai_credit_requests request on request.id = incident.request_record_id
      join ai_budget_periods period on period.id = request.period_id
      where (p_account_id is not null and incident.account_id = p_account_id)
         or (p_tier is not null and period.tier = p_tier)
    ), '[]'::jsonb),
    'operatorActions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', action.id,
        'operation', action.operation,
        'input', action.input,
        'previewToken', action.preview_token,
        'idempotencyKey', action.idempotency_key,
        'actor', action.actor,
        'reason', action.reason,
        'result', action.result,
        'createdAt', action.created_at
      ) order by action.created_at, action.id)
      from ai_credit_operator_actions action
      where (p_account_id is not null and action.input->>'accountId' = p_account_id::text)
         or (p_tier is not null and action.input->>'tier' = p_tier)
    ), '[]'::jsonb)
  );
end
$$;
