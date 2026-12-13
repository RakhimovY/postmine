create or replace function private.ai_release_credits(
  p_account_id uuid,
  p_request_id text,
  p_reason text,
  p_now timestamptz,
  p_require_expired_lease boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_request ai_credit_requests%rowtype;
  v_period ai_budget_periods%rowtype;
  v_spendable boolean;
begin
  if p_reason not in ('provider_error', 'validation_rejected', 'uncommitted', 'lease_expired') then
    raise exception 'ai_credit_invalid_release_reason';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_request from ai_credit_requests
   where account_id = p_account_id and request_id = p_request_id
   for update;
  if not found then raise exception 'ai_credit_request_not_found'; end if;
  select * into v_period from ai_budget_periods where id = v_request.period_id for update;

  if v_request.status = 'released' then
    return jsonb_build_object(
      'outcome', 'replay',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'status', 'released',
      'releasedUnits', v_request.reserved_units::text,
      'spendableUnits', private.ai_period_available(v_period)::text
    );
  elsif v_request.status = 'incident' then
    return jsonb_build_object(
      'outcome', 'replay',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'status', 'incident',
      'releasedUnits', '0',
      'spendableUnits', private.ai_period_available(v_period)::text
    );
  elsif v_request.status <> 'reserved' then
    raise exception 'ai_credit_request_terminal';
  end if;
  if p_require_expired_lease and v_request.lease_expires_at > p_now then
    raise exception 'ai_credit_lease_not_expired';
  end if;
  if p_require_expired_lease and exists (
    select 1 from ai_reconciliation_incidents
     where request_record_id = v_request.id and status = 'open'
  ) then
    raise exception 'ai_credit_incident_requires_reconciliation';
  end if;

  v_spendable := v_period.status = 'active'
    and v_period.starts_at <= p_now
    and (v_period.ends_at is null or v_period.ends_at > p_now);
  update ai_budget_periods
     set reserved_units = reserved_units - v_request.reserved_units,
         expired_units = case
           when v_spendable then expired_units
           else private.ai_checked_add(expired_units, v_request.reserved_units)
         end
   where id = v_period.id
   returning * into v_period;
  update ai_credit_requests
     set status = 'released', terminal_reason = p_reason, finalized_at = p_now
   where id = v_request.id
   returning * into v_request;
  update ai_provider_attempts
     set outcome = case when p_reason = 'lease_expired' then 'lease_expired' else p_reason end,
         result_committed = false,
         completed_at = p_now
   where request_record_id = v_request.id and outcome = 'active';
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
    v_request.reserved_units,
    'request:' || p_request_id || ':release',
    v_spendable,
    p_reason
  );

  return jsonb_build_object(
    'outcome', 'released',
    'requestId', v_request.request_id,
    'periodId', v_request.period_id,
    'status', 'released',
    'releasedUnits', v_request.reserved_units::text,
    'spendableUnits', private.ai_period_available(v_period)::text
  );
end
$$;

create or replace function private.ai_incident_releases_reservation(p_reason text)
returns boolean
language sql
immutable
strict
set search_path = ''
as $$
  select p_reason in ('missing_usage', 'ambiguous_usage', 'malformed_usage')
$$;

revoke all on function private.ai_incident_releases_reservation(text) from public;

create or replace function private.ai_release_usage_incident_reservation()
returns trigger
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_period ai_budget_periods%rowtype;
  v_spendable boolean;
begin
  if new.finalized_at is null then
    raise exception 'ai_credit_incident_finalize_time_required';
  end if;

  select * into v_period
    from ai_budget_periods
   where id = new.period_id
   for update;
  if not found then raise exception 'ai_credit_period_not_found'; end if;
  if v_period.reserved_units < new.reserved_units then
    raise exception 'ai_credit_period_reservation_underflow';
  end if;

  v_spendable := v_period.status = 'active'
    and v_period.starts_at <= new.finalized_at
    and (v_period.ends_at is null or v_period.ends_at > new.finalized_at);

  update ai_budget_periods
     set reserved_units = reserved_units - new.reserved_units,
         expired_units = case
           when v_spendable then expired_units
           else private.ai_checked_add(expired_units, new.reserved_units)
         end
   where id = v_period.id;

  new.charged_units := 0;
  insert into ai_budget_ledger (
    account_id,
    period_id,
    request_record_id,
    policy_id,
    entry_type,
    amount_units,
    idempotency_key,
    spendable_release,
    reason,
    operator_action_id
  ) values (
    new.account_id,
    new.period_id,
    new.id,
    new.policy_id,
    'release',
    new.reserved_units,
    'request:' || new.request_id || ':incident_release',
    v_spendable,
    new.terminal_reason,
    new.operator_action_id
  );

  return new;
end
$$;

revoke all on function private.ai_release_usage_incident_reservation() from public;

drop trigger if exists ai_credit_request_usage_incident_release on public.ai_credit_requests;
create trigger ai_credit_request_usage_incident_release
before update of status on public.ai_credit_requests
for each row
when (
  old.status = 'reserved'
  and new.status = 'incident'
  and private.ai_incident_releases_reservation(new.terminal_reason)
)
execute function private.ai_release_usage_incident_reservation();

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
    perform private.ai_open_reconciliation_incident(
      p_account_id,
      v_request.id,
      null,
      'charge_exceeds_reserve',
      jsonb_build_object(
        'attempt', p_attempt,
        'reservedUnits', v_request.reserved_units::text,
        'calculatedUnits', v_charge::text
      )
    );
    update ai_credit_requests
       set status = 'incident', terminal_reason = 'charge_exceeds_reserve', finalized_at = p_now
     where id = v_request.id;
    update ai_provider_attempts
       set outcome = 'incident', completed_at = p_now
     where request_record_id = v_request.id and attempt = p_attempt;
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
     set status = 'finalized', charged_units = v_charge, terminal_reason = 'committed', finalized_at = p_now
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
      'committed_usage'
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

create or replace function private.ai_reconciliation_after_periods(
  p_account_id uuid,
  p_request_id text,
  p_now timestamptz
)
returns jsonb
language sql
stable
set search_path = public, private
as $$
  with candidate as (
    select * from private.ai_reconciliation_candidates(p_account_id, p_request_id, p_now)
  ), aggregate_delta as (
    select
      c.period_id,
      sum(case
        when c.disposition in ('finalize', 'release') then c.reserved_units
        when c.disposition = 'incident'
         and private.ai_incident_releases_reservation(c.incident_reason)
          then c.reserved_units
        else 0
      end)::bigint as released_reserved,
      sum(case when c.disposition = 'finalize' then c.charge_units else 0 end)::bigint
        as charged,
      sum(case
        when c.disposition = 'release'
         and not (p.status = 'active' and p.starts_at <= p_now and (p.ends_at is null or p.ends_at > p_now))
          then c.reserved_units
        when c.disposition = 'finalize'
         and not (p.status = 'active' and p.starts_at <= p_now and (p.ends_at is null or p.ends_at > p_now))
          then c.reserved_units - c.charge_units
        when c.disposition = 'incident'
         and private.ai_incident_releases_reservation(c.incident_reason)
         and not (p.status = 'active' and p.starts_at <= p_now and (p.ends_at is null or p.ends_at > p_now))
          then c.reserved_units
        else 0
      end)::bigint as newly_expired
    from candidate c
    join ai_budget_periods p on p.id = c.period_id
    group by c.period_id
  )
  select coalesce(
    jsonb_agg(
      private.ai_operator_period_projection(
        p,
        0,
        d.newly_expired,
        -d.released_reserved,
        d.charged,
        ''
      ) order by p.account_id, p.starts_at, p.id
    ),
    '[]'::jsonb
  )
  from aggregate_delta d
  join ai_budget_periods p on p.id = d.period_id
$$;

create or replace function private.ai_credit_operator_preview(
  p_operation text,
  p_payload jsonb,
  p_now timestamptz
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, private
as $$
declare
  v_account_id uuid;
  v_tier text;
  v_units bigint;
  v_version text;
  v_effective_at timestamptz;
  v_period ai_budget_periods%rowtype;
  v_policy ai_budget_policies%rowtype;
  v_before jsonb := '[]'::jsonb;
  v_after jsonb := '[]'::jsonb;
  v_affected_ids jsonb := '[]'::jsonb;
  v_details jsonb := '{}'::jsonb;
  v_state jsonb := '{}'::jsonb;
  v_candidates jsonb := '[]'::jsonb;
  v_token text;
  v_count integer := 0;
  v_delta numeric := 0;
  v_available bigint;
  v_new_period_id uuid;
  v_interval_kind text;
begin
  if p_operation not in (
    'future-policy-grant', 'grant-account', 'grant-tier',
    'reset-account', 'negative-adjustment', 'reconcile'
  ) then raise exception 'ai_credit_invalid_operator_operation'; end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'ai_credit_invalid_operator_payload';
  end if;
  if p_now is null then raise exception 'ai_credit_invalid_operator_time'; end if;

  if p_operation = 'future-policy-grant' then
    v_tier := p_payload->>'tier';
    v_version := p_payload->>'version';
    v_units := (p_payload->>'grantUnits')::bigint;
    v_effective_at := (p_payload->>'effectiveAt')::timestamptz;
    if v_tier not in ('guest', 'free', 'pro') then raise exception 'ai_credit_invalid_tier'; end if;
    if btrim(coalesce(v_version, '')) = '' or length(v_version) > 128 then
      raise exception 'ai_credit_invalid_policy_version';
    end if;
    if v_units <= 0 then raise exception 'ai_credit_invalid_grant'; end if;
    if v_effective_at <= p_now then raise exception 'ai_credit_policy_not_future'; end if;
    if exists (select 1 from ai_budget_policies where version = v_version) then
      raise exception 'ai_credit_policy_version_conflict';
    end if;
    select * into v_policy
      from ai_budget_policies
     where tier = v_tier and effective_at <= v_effective_at
     order by effective_at desc, created_at desc
     limit 1;
    if not found then raise exception 'ai_credit_policy_not_found'; end if;
    v_interval_kind := v_policy.interval_kind;
    v_delta := v_units::numeric - v_policy.grant_units::numeric;
    v_state := jsonb_build_object(
      'sourcePolicy', jsonb_build_object(
        'id', v_policy.id,
        'version', v_policy.version,
        'tier', v_policy.tier,
        'grantUnits', v_policy.grant_units::text,
        'intervalKind', v_policy.interval_kind,
        'effectiveAt', v_policy.effective_at
      ),
      'rates', coalesce((
        select jsonb_agg(jsonb_build_object(
          'provider', r.provider,
          'model', r.model,
          'usageKind', r.usage_kind,
          'rateNanoUsdPerMillion', r.rate_nano_usd_per_million::text
        ) order by r.provider, r.model, r.usage_kind)
        from ai_budget_rates r where r.policy_id = v_policy.id
      ), '[]'::jsonb),
      'envelopes', coalesce((
        select jsonb_agg(jsonb_build_object(
          'action', e.action,
          'stage', e.stage,
          'mandatory', e.mandatory,
          'maxUnits', e.max_units::text
        ) order by e.action, e.stage)
        from ai_budget_action_envelopes e where e.policy_id = v_policy.id
      ), '[]'::jsonb)
    );
    v_details := jsonb_build_object(
      'sourcePolicyId', v_policy.id,
      'sourcePolicyVersion', v_policy.version,
      'newPolicyVersion', v_version,
      'intervalKind', v_interval_kind,
      'effectiveAt', v_effective_at
    );

  elsif p_operation in ('grant-account', 'negative-adjustment') then
    v_account_id := (p_payload->>'accountId')::uuid;
    v_units := (p_payload->>'units')::bigint;
    if v_units <= 0 then raise exception 'ai_credit_invalid_adjustment'; end if;
    select * into v_period
      from ai_budget_periods
     where account_id = v_account_id
       and status = 'active'
       and starts_at <= p_now
       and (ends_at is null or ends_at > p_now)
     order by starts_at desc, created_at desc
     limit 1;
    if not found then raise exception 'ai_credit_active_period_not_found'; end if;
    v_available := private.ai_period_available(v_period);
    if p_operation = 'negative-adjustment' and v_available < v_units then
      raise exception 'ai_credit_adjustment_unaffordable';
    end if;
    v_before := jsonb_build_array(private.ai_operator_period_json(v_period));
    v_affected_ids := jsonb_build_array(v_period.id::text);
    v_count := 1;
    if p_operation = 'grant-account' then
      v_after := jsonb_build_array(private.ai_operator_period_projection(v_period, v_units, 0, 0, 0, ''));
      v_delta := v_units;
    else
      v_after := jsonb_build_array(private.ai_operator_period_projection(v_period, 0, v_units, 0, 0, ''));
      v_delta := -v_units;
    end if;
    v_state := v_before;

  elsif p_operation = 'grant-tier' then
    v_tier := p_payload->>'tier';
    v_units := (p_payload->>'units')::bigint;
    if v_tier not in ('guest', 'free', 'pro') then raise exception 'ai_credit_invalid_tier'; end if;
    if v_units <= 0 then raise exception 'ai_credit_invalid_grant'; end if;
    select
      coalesce(jsonb_agg(private.ai_operator_period_json(p) order by p.account_id, p.starts_at, p.id), '[]'::jsonb),
      coalesce(jsonb_agg(to_jsonb(p.id::text) order by p.account_id, p.starts_at, p.id), '[]'::jsonb),
      count(*)::integer,
      count(*)::numeric * v_units::numeric
    into v_before, v_affected_ids, v_count, v_delta
    from ai_budget_periods p
    where p.tier = v_tier
      and p.status = 'active'
      and p.starts_at <= p_now
      and (p.ends_at is null or p.ends_at > p_now);
    if v_count = 0 then raise exception 'ai_credit_active_period_not_found'; end if;
    if v_delta > 9223372036854775807::numeric then raise exception 'ai_credit_int64_overflow'; end if;
    select coalesce(
      jsonb_agg(private.ai_operator_period_projection(p, v_units, 0, 0, 0, '') order by p.account_id, p.starts_at, p.id),
      '[]'::jsonb
    ) into v_after
    from ai_budget_periods p
    where p.id in (select value::uuid from jsonb_array_elements_text(v_affected_ids));
    v_state := v_before;

  elsif p_operation = 'reset-account' then
    v_account_id := (p_payload->>'accountId')::uuid;
    if exists (
      select 1 from ai_credit_requests
       where account_id = v_account_id and status in ('reserved', 'incident')
    ) or exists (
      select 1 from ai_reconciliation_incidents
       where account_id = v_account_id and status = 'open'
    ) then raise exception 'ai_credit_reset_conflict'; end if;
    select * into v_period
      from ai_budget_periods
     where account_id = v_account_id and status = 'active'
       and starts_at <= p_now and (ends_at is null or ends_at > p_now)
     order by starts_at desc, created_at desc
     limit 1;
    if not found then raise exception 'ai_credit_active_period_not_found'; end if;
    v_tier := v_period.tier;
    select * into v_policy
      from ai_budget_policies
     where tier = v_tier and effective_at <= p_now
     order by effective_at desc, created_at desc
     limit 1;
    if not found then raise exception 'ai_credit_policy_not_found'; end if;
    select
      coalesce(jsonb_agg(private.ai_operator_period_json(p) order by p.starts_at, p.id), '[]'::jsonb),
      coalesce(jsonb_agg(to_jsonb(p.id::text) order by p.starts_at, p.id), '[]'::jsonb),
      coalesce(sum(private.ai_period_available(p)), 0)::numeric
    into v_before, v_affected_ids, v_delta
    from ai_budget_periods p
    where p.account_id = v_account_id and p.status = 'active';
    v_delta := v_policy.grant_units::numeric - v_delta;
    v_state := jsonb_build_object(
      'periods', v_before,
      'policyId', v_policy.id,
      'policyVersion', v_policy.version,
      'grantUnits', v_policy.grant_units::text
    );

  else
    v_account_id := nullif(p_payload->>'accountId', '')::uuid;
    if p_payload->>'requestId' is not null and v_account_id is null then
      raise exception 'ai_credit_reconciliation_account_required';
    end if;
    select coalesce(jsonb_agg(jsonb_build_object(
      'accountId', c.account_id,
      'requestRecordId', c.request_record_id,
      'requestId', c.request_id,
      'periodId', c.period_id,
      'attempt', c.attempt,
      'disposition', c.disposition,
      'chargeUnits', c.charge_units::text,
      'incidentReason', c.incident_reason,
      'reservedUnits', c.reserved_units::text,
      'requestState', c.request_state
    ) order by c.account_id, c.request_id), '[]'::jsonb)
    into v_candidates
    from private.ai_reconciliation_candidates(
      v_account_id,
      nullif(p_payload->>'requestId', ''),
      p_now
    ) c;
    select coalesce(jsonb_agg(to_jsonb(period_id::text) order by period_id), '[]'::jsonb)
      into v_affected_ids
      from (
        select distinct c.period_id
          from private.ai_reconciliation_candidates(
            v_account_id,
            nullif(p_payload->>'requestId', ''),
            p_now
          ) c
      ) affected;
    select coalesce(sum(
      case
        when c.disposition = 'release'
          then c.reserved_units
        when c.disposition = 'incident'
         and private.ai_incident_releases_reservation(c.incident_reason)
          then c.reserved_units
        else -c.charge_units
      end
    ), 0)::numeric into v_delta
      from private.ai_reconciliation_candidates(
        v_account_id,
        nullif(p_payload->>'requestId', ''),
        p_now
      ) c;
    v_count := jsonb_array_length(v_affected_ids);
    v_before := private.ai_operator_periods_by_ids(v_affected_ids);
    v_after := private.ai_reconciliation_after_periods(
      v_account_id,
      nullif(p_payload->>'requestId', ''),
      p_now
    );
    v_details := jsonb_build_object('candidates', v_candidates);
    v_state := v_candidates;
  end if;

  v_token := encode(sha256(convert_to(jsonb_build_object(
    'operation', p_operation,
    'payload', p_payload,
    'state', v_state
  )::text, 'UTF8')), 'hex');

  if p_operation = 'reset-account' then
    v_new_period_id := (
      substr(v_token, 1, 8) || '-' || substr(v_token, 9, 4) || '-' ||
      substr(v_token, 13, 4) || '-' || substr(v_token, 17, 4) || '-' || substr(v_token, 21, 12)
    )::uuid;
    select coalesce(jsonb_agg(item), '[]'::jsonb)
      into v_after
      from (
        select private.ai_operator_period_projection(
          p,
          0,
          private.ai_period_available(p),
          0,
          0,
          'expired'
        ) as item
        from ai_budget_periods p
        where p.account_id = v_account_id and p.status = 'active'
        union all
        select jsonb_build_object(
          'periodId', v_new_period_id,
          'accountId', v_account_id,
          'tier', v_tier,
          'status', 'active',
          'policyVersion', v_policy.version,
          'grantUnits', v_policy.grant_units::text,
          'bonusUnits', '0',
          'reservedUnits', '0',
          'spentUnits', '0',
          'expiredUnits', '0',
          'spendableUnits', v_policy.grant_units::text
        )
      ) projection;
    v_affected_ids := v_affected_ids || jsonb_build_array(v_new_period_id::text);
    v_count := jsonb_array_length(v_affected_ids);
    v_details := jsonb_build_object(
      'newPeriodId', v_new_period_id,
      'policyId', v_policy.id,
      'policyVersion', v_policy.version
    );
  end if;

  return jsonb_build_object(
    'outcome', 'preview',
    'operation', p_operation,
    'previewToken', v_token,
    'actionId', null,
    'deltaUnits', v_delta::bigint::text,
    'affectedPeriodIds', v_affected_ids,
    'affectedCount', v_count,
    'before', v_before,
    'after', v_after,
    'details', v_details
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
