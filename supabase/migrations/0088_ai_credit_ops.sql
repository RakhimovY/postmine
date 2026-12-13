
create table public.ai_credit_operator_actions (
  id uuid primary key default gen_random_uuid(),
  operation text not null check (operation in (
    'future-policy-grant',
    'grant-account',
    'grant-tier',
    'reset-account',
    'negative-adjustment',
    'reconcile'
  )),
  input jsonb not null check (jsonb_typeof(input) = 'object'),
  preview_token text not null check (preview_token ~ '^[0-9a-f]{64}$'),
  idempotency_key text not null unique
    check (btrim(idempotency_key) <> '' and length(idempotency_key) <= 512),
  actor text not null check (btrim(actor) <> '' and length(actor) <= 512),
  reason text not null check (btrim(reason) <> '' and length(reason) <= 2048),
  result jsonb not null check (jsonb_typeof(result) = 'object'),
  created_at timestamptz not null default clock_timestamp()
);

alter table public.ai_budget_policies add column operator_action_id uuid;
alter table public.ai_credit_requests add column operator_action_id uuid;
alter table public.ai_reconciliation_incidents add column operator_action_id uuid;
alter table public.ai_budget_ledger add column operator_action_id uuid;

alter table public.ai_budget_policies
  add constraint ai_budget_policies_operator_action_fk
  foreign key (operator_action_id) references public.ai_credit_operator_actions(id)
  deferrable initially deferred;
alter table public.ai_credit_requests
  add constraint ai_credit_requests_operator_action_fk
  foreign key (operator_action_id) references public.ai_credit_operator_actions(id)
  deferrable initially deferred;
alter table public.ai_reconciliation_incidents
  add constraint ai_reconciliation_incidents_operator_action_fk
  foreign key (operator_action_id) references public.ai_credit_operator_actions(id)
  deferrable initially deferred;
alter table public.ai_budget_ledger
  add constraint ai_budget_ledger_operator_action_fk
  foreign key (operator_action_id) references public.ai_credit_operator_actions(id)
  deferrable initially deferred;

drop index public.ai_budget_guest_lifetime_unique;
create unique index ai_budget_guest_lifetime_active_unique
  on public.ai_budget_periods (account_id)
  where tier = 'guest' and status = 'active';

create trigger ai_credit_operator_actions_immutable
  before update or delete on public.ai_credit_operator_actions
  for each row execute function private.ai_reject_immutable_mutation();

comment on table public.ai_credit_operator_actions is
  'immutable actor/reason/idempotency provenance for dry-run-previewed AI-credit operations.';

create or replace function private.ai_operator_period_json(
  p_period public.ai_budget_periods
)
returns jsonb
language plpgsql
stable
strict
set search_path = public, private
as $$
declare
  v_policy_version text;
begin
  select version into v_policy_version
    from ai_budget_policies
   where id = p_period.policy_id;
  return jsonb_build_object(
    'periodId', p_period.id,
    'accountId', p_period.account_id,
    'tier', p_period.tier,
    'status', p_period.status,
    'policyVersion', v_policy_version,
    'grantUnits', p_period.grant_units::text,
    'bonusUnits', p_period.bonus_units::text,
    'reservedUnits', p_period.reserved_units::text,
    'spentUnits', p_period.spent_units::text,
    'expiredUnits', p_period.expired_units::text,
    'spendableUnits', private.ai_period_available(p_period)::text
  );
end
$$;

create or replace function private.ai_operator_period_projection(
  p_period public.ai_budget_periods,
  p_bonus_delta bigint,
  p_expired_delta bigint,
  p_reserved_delta bigint,
  p_spent_delta bigint,
  p_status text
)
returns jsonb
language plpgsql
stable
strict
set search_path = public, private
as $$
declare
  v_period public.ai_budget_periods%rowtype;
begin
  v_period := p_period;
  v_period.bonus_units := private.ai_checked_add(v_period.bonus_units, p_bonus_delta);
  v_period.expired_units := private.ai_checked_add(v_period.expired_units, p_expired_delta);
  v_period.reserved_units := private.ai_checked_add(v_period.reserved_units, p_reserved_delta);
  v_period.spent_units := private.ai_checked_add(v_period.spent_units, p_spent_delta);
  if p_status <> '' then v_period.status := p_status; end if;
  return private.ai_operator_period_json(v_period);
end
$$;

create or replace function private.ai_operator_periods_by_ids(p_ids jsonb)
returns jsonb
language sql
stable
set search_path = public, private
as $$
  select coalesce(
    jsonb_agg(private.ai_operator_period_json(p) order by p.account_id, p.starts_at, p.id),
    '[]'::jsonb
  )
  from ai_budget_periods p
  where p.id in (
    select value::uuid
      from jsonb_array_elements_text(coalesce(p_ids, '[]'::jsonb))
  )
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
      sum(case when c.disposition in ('finalize', 'release') then c.reserved_units else 0 end)::bigint
        as released_reserved,
      sum(case when c.disposition = 'finalize' then c.charge_units else 0 end)::bigint
        as charged,
      sum(case
        when c.disposition = 'release'
         and not (p.status = 'active' and p.starts_at <= p_now and (p.ends_at is null or p.ends_at > p_now))
          then c.reserved_units
        when c.disposition = 'finalize'
         and not (p.status = 'active' and p.starts_at <= p_now and (p.ends_at is null or p.ends_at > p_now))
          then c.reserved_units - c.charge_units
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
    select -coalesce(sum(c.charge_units), 0)::numeric into v_delta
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

create or replace function public.ai_credit_operator_operation(
  p_operation text,
  p_payload jsonb,
  p_apply boolean,
  p_preview_token text,
  p_idempotency_key text,
  p_actor text,
  p_reason text,
  p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_preview jsonb;
  v_locked_preview jsonb;
  v_existing ai_credit_operator_actions%rowtype;
  v_action_id uuid := gen_random_uuid();
  v_result jsonb;
  v_period ai_budget_periods%rowtype;
  v_policy ai_budget_policies%rowtype;
  v_new_period ai_budget_periods%rowtype;
  v_candidate record;
  v_account_id uuid;
  v_tier text;
  v_units bigint;
  v_available bigint;
  v_old_period_ids uuid[];
  v_new_period_id uuid;
  v_ends_at timestamptz;
  v_anchor_day smallint;
  v_anchor_time time;
  v_runtime_result jsonb;
begin
  if p_apply is null then raise exception 'ai_credit_apply_flag_required'; end if;
  if not p_apply then
    if p_preview_token is not null or p_idempotency_key is not null or p_actor is not null or p_reason is not null then
      raise exception 'ai_credit_apply_flag_required';
    end if;
    return private.ai_credit_operator_preview(p_operation, p_payload, p_now);
  end if;
  if btrim(coalesce(p_preview_token, '')) = ''
     or btrim(coalesce(p_idempotency_key, '')) = ''
     or btrim(coalesce(p_actor, '')) = ''
     or btrim(coalesce(p_reason, '')) = '' then
    raise exception 'ai_credit_apply_metadata_required';
  end if;
  if length(p_idempotency_key) > 512 or length(p_actor) > 512 or length(p_reason) > 2048 then
    raise exception 'ai_credit_apply_metadata_too_long';
  end if;

  select * into v_existing
    from ai_credit_operator_actions
   where idempotency_key = p_idempotency_key;
  if found then
    if v_existing.operation <> p_operation
       or v_existing.input <> p_payload
       or v_existing.preview_token <> p_preview_token
       or v_existing.actor <> p_actor
       or v_existing.reason <> p_reason then
      raise exception 'ai_credit_idempotency_conflict';
    end if;
    return jsonb_set(v_existing.result, '{outcome}', '"replay"'::jsonb, false);
  end if;

  v_preview := private.ai_credit_operator_preview(p_operation, p_payload, p_now);
  if p_operation = 'future-policy-grant' then
    perform pg_advisory_xact_lock(hashtextextended('ai-credit-policy:' || (p_payload->>'tier'), 0));
  elsif p_operation in ('grant-account', 'reset-account', 'negative-adjustment') then
    v_account_id := (p_payload->>'accountId')::uuid;
    perform pg_advisory_xact_lock(hashtextextended(v_account_id::text, 0));
  elsif p_operation = 'grant-tier' then
    for v_account_id in
      select distinct p.account_id
        from ai_budget_periods p
       where p.id in (
         select value::uuid from jsonb_array_elements_text(v_preview->'affectedPeriodIds')
       )
       order by p.account_id
    loop
      perform pg_advisory_xact_lock(hashtextextended(v_account_id::text, 0));
    end loop;
  else
    for v_account_id in
      select distinct (candidate->>'accountId')::uuid
        from jsonb_array_elements(v_preview->'details'->'candidates') candidate
       order by (candidate->>'accountId')::uuid
    loop
      perform pg_advisory_xact_lock(hashtextextended(v_account_id::text, 0));
    end loop;
  end if;

  perform 1 from ai_budget_periods
   where id in (
     select value::uuid from jsonb_array_elements_text(v_preview->'affectedPeriodIds')
   )
   for update;
  if p_operation = 'reconcile' then
    perform 1 from ai_credit_requests
     where id in (
       select (candidate->>'requestRecordId')::uuid
         from jsonb_array_elements(v_preview->'details'->'candidates') candidate
     )
     for update;
  end if;

  v_locked_preview := private.ai_credit_operator_preview(p_operation, p_payload, p_now);
  if v_locked_preview->>'previewToken' <> p_preview_token then
    raise exception 'ai_credit_stale_preview';
  end if;
  v_preview := v_locked_preview;

  if p_operation = 'future-policy-grant' then
    v_tier := p_payload->>'tier';
    v_units := (p_payload->>'grantUnits')::bigint;
    select * into v_policy
      from ai_budget_policies
     where id = (v_preview->'details'->>'sourcePolicyId')::uuid;
    insert into ai_budget_policies (
      version, tier, grant_units, interval_kind, effective_at, operator_action_id
    ) values (
      p_payload->>'version',
      v_tier,
      v_units,
      v_policy.interval_kind,
      (p_payload->>'effectiveAt')::timestamptz,
      v_action_id
    ) returning * into v_policy;
    insert into ai_budget_rates (
      policy_id, provider, model, usage_kind, rate_nano_usd_per_million
    )
    select v_policy.id, provider, model, usage_kind, rate_nano_usd_per_million
      from ai_budget_rates
     where policy_id = (v_preview->'details'->>'sourcePolicyId')::uuid;
    insert into ai_budget_action_envelopes (
      policy_id, action, stage, mandatory, max_units
    )
    select v_policy.id, action, stage, mandatory, max_units
      from ai_budget_action_envelopes
     where policy_id = (v_preview->'details'->>'sourcePolicyId')::uuid;

  elsif p_operation in ('grant-account', 'negative-adjustment') then
    v_account_id := (p_payload->>'accountId')::uuid;
    v_units := (p_payload->>'units')::bigint;
    select * into v_period
      from ai_budget_periods
     where id = (v_preview->'affectedPeriodIds'->>0)::uuid
     for update;
    if p_operation = 'grant-account' then
      update ai_budget_periods
         set bonus_units = private.ai_checked_add(bonus_units, v_units)
       where id = v_period.id;
      insert into ai_budget_ledger (
        account_id, period_id, policy_id, entry_type, amount_units,
        idempotency_key, reason, operator_action_id
      ) values (
        v_account_id, v_period.id, v_period.policy_id, 'adjustment_credit', v_units,
        'operator:' || p_idempotency_key || ':period:' || v_period.id::text,
        p_reason,
        v_action_id
      );
    else
      update ai_budget_periods
         set expired_units = private.ai_checked_add(expired_units, v_units)
       where id = v_period.id;
      insert into ai_budget_ledger (
        account_id, period_id, policy_id, entry_type, amount_units,
        idempotency_key, reason, operator_action_id
      ) values (
        v_account_id, v_period.id, v_period.policy_id, 'adjustment_debit', v_units,
        'operator:' || p_idempotency_key || ':period:' || v_period.id::text,
        p_reason,
        v_action_id
      );
    end if;

  elsif p_operation = 'grant-tier' then
    v_units := (p_payload->>'units')::bigint;
    for v_period in
      select * from ai_budget_periods
       where id in (
         select value::uuid from jsonb_array_elements_text(v_preview->'affectedPeriodIds')
       )
       order by account_id, starts_at, id
       for update
    loop
      update ai_budget_periods
         set bonus_units = private.ai_checked_add(bonus_units, v_units)
       where id = v_period.id;
      insert into ai_budget_ledger (
        account_id, period_id, policy_id, entry_type, amount_units,
        idempotency_key, reason, operator_action_id
      ) values (
        v_period.account_id, v_period.id, v_period.policy_id, 'adjustment_credit', v_units,
        'operator:' || p_idempotency_key || ':period:' || v_period.id::text,
        p_reason,
        v_action_id
      );
    end loop;

  elsif p_operation = 'reset-account' then
    v_account_id := (p_payload->>'accountId')::uuid;
    v_new_period_id := (v_preview->'details'->>'newPeriodId')::uuid;
    select array_agg(id order by starts_at, id) into v_old_period_ids
      from ai_budget_periods
     where account_id = v_account_id and status = 'active';
    select * into v_policy
      from ai_budget_policies
     where id = (v_preview->'details'->>'policyId')::uuid;
    for v_period in
      select * from ai_budget_periods
       where account_id = v_account_id and status = 'active'
       order by starts_at, id
       for update
    loop
      v_available := private.ai_period_available(v_period);
      update ai_budget_periods
         set expired_units = private.ai_checked_add(expired_units, v_available),
             status = 'expired',
             expired_at = p_now
       where id = v_period.id;
      if v_available > 0 then
        insert into ai_budget_ledger (
          account_id, period_id, policy_id, entry_type, amount_units,
          idempotency_key, reason, operator_action_id
        ) values (
          v_account_id, v_period.id, v_period.policy_id, 'expire', v_available,
          'operator:' || p_idempotency_key || ':expire:' || v_period.id::text,
          p_reason,
          v_action_id
        );
      end if;
    end loop;
    if v_policy.interval_kind = 'lifetime' then
      v_ends_at := null;
      v_anchor_day := null;
      v_anchor_time := null;
    elsif v_policy.interval_kind = 'growth_week' then
      v_ends_at := p_now + interval '7 days';
      v_anchor_day := null;
      v_anchor_time := null;
    else
      v_ends_at := p_now + interval '1 month';
      v_anchor_day := extract(day from p_now)::smallint;
      v_anchor_time := p_now::time;
    end if;
    insert into ai_budget_periods (
      id, account_id, tier, policy_id, period_key, starts_at, ends_at,
      anchor_day, anchor_time, grant_units
    ) values (
      v_new_period_id,
      v_account_id,
      v_policy.tier,
      v_policy.id,
      'operator-reset:' || p_preview_token,
      p_now,
      v_ends_at,
      v_anchor_day,
      v_anchor_time,
      v_policy.grant_units
    ) returning * into v_new_period;
    if v_policy.grant_units > 0 then
      insert into ai_budget_ledger (
        account_id, period_id, policy_id, entry_type, amount_units,
        idempotency_key, reason, operator_action_id
      ) values (
        v_account_id, v_new_period.id, v_policy.id, 'grant_included', v_policy.grant_units,
        'operator:' || p_idempotency_key || ':grant',
        p_reason,
        v_action_id
      );
    end if;
    update ai_entitlement_events
       set period_id = v_new_period.id
     where account_id = v_account_id and period_id = any(v_old_period_ids);

  else
    for v_candidate in
      select * from private.ai_reconciliation_candidates(
        nullif(p_payload->>'accountId', '')::uuid,
        nullif(p_payload->>'requestId', ''),
        p_now
      )
      order by account_id, request_id
    loop
      if v_candidate.disposition = 'finalize' then
        v_runtime_result := private.ai_finalize_credits(
          v_candidate.account_id,
          v_candidate.request_id,
          v_candidate.attempt,
          true,
          null,
          p_now
        );
        if v_runtime_result->>'status' <> 'finalized' then
          raise exception 'ai_credit_reconciliation_finalize_conflict';
        end if;
        update ai_credit_requests
           set operator_action_id = v_action_id
         where id = v_candidate.request_record_id;
        update ai_budget_ledger
           set operator_action_id = v_action_id
         where request_record_id = v_candidate.request_record_id
           and entry_type in ('finalize', 'release')
           and operator_action_id is null;
      elsif v_candidate.disposition = 'release' then
        v_runtime_result := private.ai_release_credits(
          v_candidate.account_id,
          v_candidate.request_id,
          'lease_expired',
          p_now,
          true
        );
        if v_runtime_result->>'status' <> 'released' then
          raise exception 'ai_credit_reconciliation_release_conflict';
        end if;
        update ai_credit_requests
           set operator_action_id = v_action_id
         where id = v_candidate.request_record_id;
        update ai_budget_ledger
           set operator_action_id = v_action_id
         where request_record_id = v_candidate.request_record_id
           and entry_type = 'release'
           and operator_action_id is null;
      else
        if not exists (
          select 1 from ai_reconciliation_incidents
           where request_record_id = v_candidate.request_record_id and status = 'open'
        ) then
          insert into ai_reconciliation_incidents (
            account_id, request_record_id, reason, details, operator_action_id
          ) values (
            v_candidate.account_id,
            v_candidate.request_record_id,
            v_candidate.incident_reason,
            jsonb_build_object(
              'attempt', v_candidate.attempt,
              'reconciliationState', v_candidate.request_state
            ),
            v_action_id
          );
        end if;
        update ai_reconciliation_incidents
           set operator_action_id = coalesce(operator_action_id, v_action_id)
         where request_record_id = v_candidate.request_record_id and status = 'open';
        update ai_credit_requests
           set status = 'incident',
               terminal_reason = v_candidate.incident_reason,
               finalized_at = p_now,
               operator_action_id = v_action_id
         where id = v_candidate.request_record_id and status = 'reserved';
        update ai_provider_attempts
           set outcome = 'incident', completed_at = p_now
         where request_record_id = v_candidate.request_record_id
           and outcome = 'active';
      end if;
    end loop;
  end if;

  v_result := v_preview || jsonb_build_object(
    'outcome', 'applied',
    'actionId', v_action_id,
    'after', private.ai_operator_periods_by_ids(v_preview->'affectedPeriodIds')
  );
  insert into ai_credit_operator_actions (
    id, operation, input, preview_token, idempotency_key, actor, reason, result
  ) values (
    v_action_id,
    p_operation,
    p_payload,
    p_preview_token,
    p_idempotency_key,
    p_actor,
    p_reason,
    v_result
  );
  return v_result;
end
$$;

alter table public.ai_credit_operator_actions enable row level security;
revoke all on public.ai_credit_operator_actions from anon, authenticated, service_role;
grant select on public.ai_credit_operator_actions to service_role;

revoke all on function public.ai_credit_operator_inspect(uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_credit_operator_inspect(uuid, text, timestamptz)
  to service_role;
revoke all on function public.ai_credit_operator_operation(text, jsonb, boolean, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_credit_operator_operation(text, jsonb, boolean, text, text, text, text, timestamptz)
  to service_role;
