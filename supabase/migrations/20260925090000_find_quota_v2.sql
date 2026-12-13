
create function private.find_run_start_gate(
  p_user_id uuid,
  p_now timestamptz
) returns table (
  blocked_reason text,
  countdown_seconds bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_day_start timestamptz := date_trunc('day', p_now at time zone 'UTC') at time zone 'UTC';
  v_pause interval := interval '60 seconds';
  v_today integer;
  v_last_start timestamptz;
begin
  select count(*) filter (where r.created_at >= v_day_start)::integer,
         max(r.created_at)
    into v_today, v_last_start
    from public.opportunity_find_runs r
   where r.user_id = p_user_id
     and r.created_at >= least(v_day_start, p_now - v_pause);

  if v_today >= 5 then
    return query select 'daily_limit'::text,
      greatest(0, ceil(extract(epoch from (v_day_start + interval '1 day' - p_now))))::bigint;
    return;
  end if;
  if v_last_start is not null and v_last_start > p_now - v_pause then
    return query select 'cooldown'::text,
      greatest(1, ceil(extract(epoch from (v_last_start + v_pause - p_now))))::bigint;
    return;
  end if;
  return query select null::text, null::bigint;
end;
$$;

revoke all on function private.find_run_start_gate(uuid, timestamptz)
  from public, anon, authenticated, service_role;

drop function public.read_find_refresh_availability(text, uuid, timestamptz);

create function public.read_find_refresh_availability(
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
  operation_in_progress boolean,
  blocked_reason text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := clock_timestamp();
  v_tier text;
  v_gate record;
begin
  if v_user_id is null then raise exception 'refresh_auth_required'; end if;
  v_tier := private.reconcile_find_refresh_basket(
    v_user_id,
    p_entitlement_tier,
    p_entitlement_period_id,
    p_entitlement_period_ends_at,
    v_now
  );
  select * into strict v_gate from private.find_run_start_gate(v_user_id, v_now);

  return query
    select b.surface,
           b.balance,
           b.balance = 1 and active.id is null and v_gate.blocked_reason is null,
           v_tier,
           b.next_at,
           case
             when b.balance = 0 and b.next_at is not null
               then greatest(0, ceil(extract(epoch from (b.next_at - v_now)))::bigint)
             when b.balance = 1 and active.id is null
               then v_gate.countdown_seconds
             else null
           end,
           active.id is not null,
           case
             when active.id is not null then 'in_progress'
             when b.balance = 1 then v_gate.blocked_reason
             else null
           end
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

revoke all on function public.read_find_refresh_availability(text, uuid, timestamptz)
  from public, anon;
grant execute on function public.read_find_refresh_availability(text, uuid, timestamptz)
  to authenticated;

drop function public.begin_find_refresh_operation(text, text, uuid, timestamptz);

create function public.begin_find_refresh_operation(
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
  countdown_seconds bigint,
  blocked_reason text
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
  v_gate record;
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
        else null end,
      case when v_operation.status = 'active' then 'in_progress' else null end;
    return;
  end if;

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = v_user_id
     and o.surface = 'find'
     and o.status = 'active';
  if found then
    return query select 'in_progress'::text, v_operation.id, null::jsonb,
      v_basket.balance, false, v_tier, v_basket.next_at, null::bigint, 'in_progress'::text;
    return;
  end if;
  if v_basket.balance = 0 then
    return query select 'unavailable'::text, null::uuid, null::jsonb,
      v_basket.balance, false, v_tier, v_basket.next_at,
      case when v_basket.next_at is not null
        then greatest(0, ceil(extract(epoch from (v_basket.next_at - v_now)))::bigint)
        else null end,
      null::text;
    return;
  end if;

  if not exists (
    select 1 from public.opportunity_find_runs r
     where r.user_id = v_user_id
       and r.idempotency_key = p_idempotency_key
  ) then
    select * into strict v_gate from private.find_run_start_gate(v_user_id, v_now);
    if v_gate.blocked_reason is not null then
      return query select 'unavailable'::text, null::uuid, null::jsonb,
        v_basket.balance, false, v_tier, v_basket.next_at,
        v_gate.countdown_seconds, v_gate.blocked_reason;
      return;
    end if;
  end if;

  insert into public.refresh_operations (user_id, surface, idempotency_key, claimed_at)
  values (v_user_id, 'find', p_idempotency_key, v_now)
  returning * into v_operation;
  return query select 'claimed'::text, v_operation.id, null::jsonb,
    v_basket.balance, false, v_tier, null::timestamptz, null::bigint, 'in_progress'::text;
end;
$$;

revoke all on function public.begin_find_refresh_operation(text, text, uuid, timestamptz)
  from public, anon;
grant execute on function public.begin_find_refresh_operation(text, text, uuid, timestamptz)
  to authenticated;

drop function private.complete_find_refresh_operation(uuid, text, jsonb, text, uuid, timestamptz, timestamptz);

create function private.complete_find_refresh_operation(
  p_user_id uuid,
  p_idempotency_key text,
  p_result jsonb,
  p_charge boolean,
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
  if p_charge is null then raise exception 'refresh_charge_required'; end if;
  if p_result is null or p_result ->> 'outcome' is null
    or p_result ->> 'outcome' not in ('success', 'partial_success', 'full_failure')
    or (p_charge and p_result ->> 'outcome' = 'full_failure')
  then
    raise exception 'refresh_non_success_result';
  end if;

  if p_charge then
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
  end if;
  select * into v_operation
    from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = 'find'
     and o.idempotency_key = p_idempotency_key
   for update;
  if not found then raise exception 'refresh_operation_not_claimed'; end if;
  if v_operation.status = 'succeeded' then return to_jsonb(v_operation); end if;

  if p_charge then
    if v_basket.balance <> 1 then raise exception 'refresh_slot_unavailable'; end if;
    v_next_at := case v_observed_tier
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
  end if;
  update public.refresh_operations o
     set status = 'succeeded',
         result = p_result,
         completed_at = p_now
   where o.id = v_operation.id
   returning * into v_operation;
  return to_jsonb(v_operation);
end;
$$;

revoke all on function private.complete_find_refresh_operation(uuid, text, jsonb, boolean, text, uuid, timestamptz, timestamptz)
  from public, anon, authenticated, service_role;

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

create or replace function public.complete_opportunity_find_run(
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
  v_kept integer := 0;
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

  if v_outcome <> 'full_failure' then
    foreach v_source in array array['x', 'reddit', 'hn', 'threads'] loop
      if p_source_outcomes -> v_source ->> 'status' = 'success' then
        v_kept := v_kept + jsonb_array_length(p_source_outcomes -> v_source -> 'itemIds');
      end if;
    end loop;
  end if;

  select * into strict v_state
    from public.opportunity_find_state s
   where s.project_id = p_project_id
   for update;

  if v_kept > 0 then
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

  v_refresh := private.complete_find_refresh_operation(
    p_user_id,
    v_run.idempotency_key,
    jsonb_build_object(
      'outcome', v_outcome,
      'runId', p_run_id,
      'sourceOutcomes', p_source_outcomes,
      'activeBatch', v_batch
    ),
    v_kept > 0,
    p_entitlement_tier,
    p_entitlement_period_id,
    p_entitlement_period_ends_at,
    p_now
  );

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
  v_max := least(v_mandatory.max_units, 250000000::bigint);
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
    v_max,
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
  v_rate public.ai_budget_rates%rowtype;
  v_recorded bigint;
begin
  if p_extension_key <> 'grok-rescue' then raise exception 'find_cost_invalid_extension'; end if;
  if p_now is null or p_lease_expires_at is null or p_lease_expires_at <= p_now then
    raise exception 'ai_credit_invalid_lease';
  end if;

  select * into v_request
    from public.ai_credit_requests r
   where r.account_id = p_account_id
     and r.request_id = p_request_id;
  if not found then raise exception 'ai_credit_request_not_found'; end if;
  if v_request.status <> 'reserved' then raise exception 'ai_credit_request_terminal'; end if;
  select * into strict v_rate
    from public.ai_budget_rates r
   where r.policy_id = v_request.policy_id
     and r.provider = 'postmine'
     and r.model = 'find-runtime-v1'
     and r.usage_kind = 'nano_usd';
  select coalesce(sum(c.calculated_units), 0)::bigint into v_recorded
    from public.ai_provider_calls c
   where c.request_record_id = v_request.id;

  return jsonb_build_object(
    'outcome', 'denied',
    'requestId', v_request.request_id,
    'periodId', v_request.period_id,
    'attempt', v_request.last_attempt,
    'reservedUnits', v_request.reserved_units::text,
    'maxUnits', v_request.reserved_units::text,
    'recordedUnits', v_recorded::text,
    'rateId', v_rate.id,
    'leaseExpiresAt', v_request.lease_expires_at
  );
end;
$$;
