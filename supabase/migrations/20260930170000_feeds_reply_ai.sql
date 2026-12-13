
create table public.ai_reply_settings (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  custom_instructions text not null default ''
    check (char_length(custom_instructions) <= 500),
  include_author_name boolean not null default false
);
alter table public.ai_reply_settings enable row level security;
create policy ai_reply_settings_owner on public.ai_reply_settings
  for all to authenticated
  using (exists (select 1 from public.workspaces w where w.id = workspace_id and w.owner_id = auth.uid()))
  with check (exists (select 1 from public.workspaces w where w.id = workspace_id and w.owner_id = auth.uid()));
revoke all on public.ai_reply_settings from anon;
grant select, insert, update on public.ai_reply_settings to authenticated;
grant select, insert, update, delete on public.ai_reply_settings to service_role;

insert into public.ai_budget_action_envelopes (policy_id, action, stage, mandatory, max_units)
select p.id, a.action, 'fixed_price', true, 2000000
from public.ai_budget_policies p
cross join (values ('feeds_reply_generate'), ('feeds_reply_improve')) a(action);

alter table public.ai_credit_requests
  add column fixed_price_units bigint,
  add column reply_text text,
  add constraint ai_reply_fixed_price check (
    fixed_price_units is null or (
      action in ('feeds_reply_generate', 'feeds_reply_improve')
      and fixed_price_units > 0 and fixed_price_units = reserved_units
    )
  ),
  add constraint ai_reply_result check (
    reply_text is null or (fixed_price_units is not null and char_length(reply_text) > 0)
  );

create function public.ai_reserve_feeds_reply(
  p_account_id uuid, p_request_id text, p_action text, p_expected_period_id uuid,
  p_lease_expires_at timestamptz, p_now timestamptz
) returns jsonb language plpgsql security definer set search_path = public, private as $$
declare
  v_period ai_budget_periods%rowtype;
  v_price bigint;
  v_result jsonb;
begin
  if p_action not in ('feeds_reply_generate', 'feeds_reply_improve') or p_action is null then
    raise exception 'ai_credit_invalid_reply_action';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  if exists (select 1 from ai_credit_requests where account_id = p_account_id and request_id = p_request_id) then
    raise exception 'ai_credit_reply_request_reused';
  end if;
  select * into v_period from ai_budget_periods
    where account_id = p_account_id and status = 'active' and starts_at <= p_now
      and (ends_at is null or ends_at > p_now)
    order by starts_at desc limit 1 for update;
  if not found or v_period.id <> p_expected_period_id or p_expected_period_id is null then
    raise exception 'ai_credit_active_period_changed';
  end if;
  select max_units into v_price from ai_budget_action_envelopes
    where policy_id = v_period.policy_id and action = p_action and stage = 'fixed_price' and mandatory;
  if not found then raise exception 'ai_credit_reply_price_not_found'; end if;
  v_result := public.ai_reserve_credits(p_account_id, p_request_id, p_action, v_price, p_lease_expires_at, p_now);
  update ai_credit_requests set fixed_price_units = v_price, last_attempt = 1
    where account_id = p_account_id and request_id = p_request_id;
  insert into ai_provider_attempts (request_record_id, account_id, attempt)
    select id, account_id, 1 from ai_credit_requests
    where account_id = p_account_id and request_id = p_request_id;
  return v_result;
end
$$;
revoke all on function public.ai_reserve_feeds_reply(uuid,text,text,uuid,timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function public.ai_reserve_feeds_reply(uuid,text,text,uuid,timestamptz,timestamptz) to service_role;

create function public.ai_commit_feeds_reply(
  p_account_id uuid, p_request_id text, p_text text, p_now timestamptz
) returns jsonb language plpgsql security definer set search_path = public, private as $$
declare
  v_request ai_credit_requests%rowtype;
begin
  if p_text is null or char_length(btrim(p_text)) = 0 then
    raise exception 'ai_credit_invalid_reply_result';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_request from ai_credit_requests
    where account_id = p_account_id and request_id = p_request_id for update;
  if not found or v_request.fixed_price_units is null then raise exception 'ai_credit_not_reply_request'; end if;
  if v_request.status = 'finalized' then
    if v_request.reply_text <> p_text then raise exception 'ai_credit_reply_result_conflict'; end if;
  elsif v_request.status = 'reserved' then
    update ai_credit_requests set reply_text = p_text where id = v_request.id;
  else
    raise exception 'ai_credit_request_terminal';
  end if;
  return private.ai_finalize_credits(p_account_id, p_request_id, 1, true, null, p_now);
end
$$;
revoke all on function public.ai_commit_feeds_reply(uuid,text,text,timestamptz) from public, anon, authenticated;
grant execute on function public.ai_commit_feeds_reply(uuid,text,text,timestamptz) to service_role;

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

  if v_request.action in ('feeds_reply_generate', 'feeds_reply_improve') then
    if v_request.fixed_price_units is null or v_request.reply_text is null then
      raise exception 'ai_credit_reply_result_uncommitted';
    end if;
    v_charge := v_request.fixed_price_units;
  else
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
      case
        when v_request.action in ('feeds_reply_generate', 'feeds_reply_improve') then 'committed_fixed_price'
        when v_charge_capped then 'charge_capped'
        else 'committed_usage'
      end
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
