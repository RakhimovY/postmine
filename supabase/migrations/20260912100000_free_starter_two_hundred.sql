
insert into public.ai_budget_policies (version, tier, grant_units, interval_kind, effective_at)
values ('free-v3', 'free', 200000000, 'lifetime', '2026-09-12T00:00:00Z')
on conflict (version) do nothing;

insert into public.ai_budget_action_envelopes (policy_id, action, stage, mandatory, max_units)
select target.id, source.action, source.stage, source.mandatory, source.max_units
from public.ai_budget_action_envelopes source
join public.ai_budget_policies old on old.id = source.policy_id and old.version = 'free-v2'
cross join public.ai_budget_policies target where target.version = 'free-v3'
on conflict (policy_id, action, stage) do nothing;

insert into public.ai_budget_rates (policy_id, provider, model, usage_kind, rate_nano_usd_per_million)
select target.id, source.provider, source.model, source.usage_kind, source.rate_nano_usd_per_million
from public.ai_budget_rates source
join public.ai_budget_policies old on old.id = source.policy_id and old.version = 'free-v2'
cross join public.ai_budget_policies target where target.version = 'free-v3'
on conflict (policy_id, provider, model, usage_kind) do nothing;

create or replace function public.ai_apply_entitlement_event(
  p_account_id uuid,
  p_event_key text,
  p_tier text,
  p_period_key text,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_anchor_day smallint,
  p_anchor_time time,
  p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_existing_period ai_budget_periods%rowtype;
  v_period ai_budget_periods%rowtype;
  v_old ai_budget_periods%rowtype;
  v_policy ai_budget_policies%rowtype;
  v_unused bigint;
begin
  if p_tier not in ('free', 'pro') then raise exception 'ai_credit_invalid_tier'; end if;
  if btrim(coalesce(p_event_key, '')) = '' or length(p_event_key) > 256 then
    raise exception 'ai_credit_invalid_event_key';
  end if;
  if btrim(coalesce(p_period_key, '')) = '' or length(p_period_key) > 256 then
    raise exception 'ai_credit_invalid_period_key';
  end if;
  if p_starts_at is null or p_now is null then raise exception 'ai_credit_invalid_period_time'; end if;
  if p_tier = 'free' and (p_ends_at is not null or p_anchor_day is not null or p_anchor_time is not null) then
    raise exception 'ai_credit_invalid_free_period';
  end if;
  if p_tier = 'pro' and (p_ends_at is null or p_ends_at <= p_starts_at or p_anchor_day is null or p_anchor_time is null) then
    raise exception 'ai_credit_invalid_pro_period';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  if not exists (select 1 from billing_account where owner_id = p_account_id) then
    raise exception 'ai_credit_account_not_found';
  end if;

  select p.* into v_existing_period
    from ai_entitlement_events e
    join ai_budget_periods p on p.id = e.period_id
   where e.account_id = p_account_id and e.event_key = p_event_key;
  if found and p_tier = 'pro' then
    select * into v_policy from ai_budget_policies where id = v_existing_period.policy_id;
    return jsonb_build_object(
      'outcome', 'replay',
      'periodId', v_existing_period.id,
      'tier', v_existing_period.tier,
      'policyVersion', v_policy.version,
      'grantUnits', v_existing_period.grant_units::text,
      'spendableUnits', private.ai_period_available(v_existing_period)::text
    );
  end if;

  if p_tier = 'free' then
    select p.* into v_existing_period
      from ai_budget_periods p
     where p.account_id = p_account_id and p.tier = 'free' and p.ends_at is null;
  end if;

  if v_existing_period.id is null and exists (
    select 1 from ai_budget_periods
     where account_id = p_account_id and period_key = p_period_key
  ) then
    raise exception 'ai_credit_period_key_conflict';
  end if;

  select * into v_policy
    from ai_budget_policies
   where tier = p_tier
     and ((p_tier = 'free' and interval_kind = 'lifetime' and effective_at <= p_now)
       or (p_tier = 'pro' and effective_at <= p_starts_at))
   order by effective_at desc, created_at desc
   limit 1;
  if not found then raise exception 'ai_credit_policy_not_found'; end if;

  for v_old in
    select * from ai_budget_periods
     where account_id = p_account_id and status = 'active'
       and id is distinct from v_existing_period.id
     order by starts_at
     for update
  loop
    v_unused := private.ai_period_available(v_old);
    if v_unused > 0 then
      update ai_budget_periods
         set expired_units = private.ai_checked_add(expired_units, v_unused)
       where id = v_old.id;
      insert into ai_budget_ledger (
        account_id, period_id, policy_id, entry_type, amount_units, idempotency_key, reason
      ) values (
        p_account_id,
        v_old.id,
        v_old.policy_id,
        'expire',
        v_unused,
        'entitlement:' || p_event_key || ':expire:' || v_old.id::text,
        'entitlement_transition'
      );
    end if;
    update ai_budget_periods
       set status = 'expired', expired_at = p_now
     where id = v_old.id;
  end loop;

  if p_tier = 'free' and v_existing_period.id is not null then
    update ai_budget_periods set status = 'active', expired_at = null
     where id = v_existing_period.id;
    insert into ai_entitlement_events (account_id, event_key, tier, period_id)
    values (p_account_id, p_event_key, p_tier, v_existing_period.id)
    on conflict (account_id, event_key) do nothing;
    select * into v_policy from ai_budget_policies where id = v_existing_period.policy_id;
    return jsonb_build_object(
      'outcome', 'replay', 'periodId', v_existing_period.id, 'tier', 'free',
      'policyVersion', v_policy.version, 'grantUnits', v_existing_period.grant_units::text,
      'spendableUnits', private.ai_period_available(v_existing_period)::text
    );
  end if;

  insert into ai_budget_periods (
    account_id,
    tier,
    policy_id,
    period_key,
    starts_at,
    ends_at,
    anchor_day,
    anchor_time,
    grant_units
  ) values (
    p_account_id,
    p_tier,
    v_policy.id,
    p_period_key,
    p_starts_at,
    p_ends_at,
    p_anchor_day,
    p_anchor_time,
    v_policy.grant_units
  ) returning * into v_period;

  if v_policy.grant_units > 0 then
    insert into ai_budget_ledger (
      account_id, period_id, policy_id, entry_type, amount_units, idempotency_key, reason
    ) values (
      p_account_id,
      v_period.id,
      v_policy.id,
      'grant_included',
      v_policy.grant_units,
      'entitlement:' || p_event_key || ':grant',
      p_tier
    );
  end if;

  insert into ai_entitlement_events (account_id, event_key, tier, period_id)
  values (p_account_id, p_event_key, p_tier, v_period.id);

  return jsonb_build_object(
    'outcome', 'applied',
    'periodId', v_period.id,
    'tier', v_period.tier,
    'policyVersion', v_policy.version,
    'grantUnits', v_period.grant_units::text,
    'spendableUnits', private.ai_period_available(v_period)::text
  );
end
$$;

do $$
declare
  v_uplift_units constant bigint := 160000000;
  v_uplift_key constant text := 'free_starter_uplift:free-v3';
  v_period record;
begin
  for v_period in
    select period.id, period.account_id, period.policy_id
      from public.ai_budget_periods period
      join public.ai_budget_policies policy on policy.id = period.policy_id
     where period.tier = 'free'
       and period.ends_at is null
       and period.status = 'active'
       and policy.version = 'free-v2'
       and not exists (
         select 1
           from public.ai_budget_ledger ledger
          where ledger.account_id = period.account_id
            and ledger.idempotency_key = v_uplift_key
       )
     order by period.account_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(v_period.account_id::text, 0));
    update public.ai_budget_periods
       set grant_units = private.ai_checked_add(grant_units, v_uplift_units)
     where id = v_period.id;
    insert into public.ai_budget_ledger (
      account_id, period_id, policy_id, entry_type, amount_units, idempotency_key, reason
    ) values (
      v_period.account_id,
      v_period.id,
      v_period.policy_id,
      'adjustment_credit',
      v_uplift_units,
      v_uplift_key,
      'free_starter_uplift'
    );
  end loop;
end
$$;
