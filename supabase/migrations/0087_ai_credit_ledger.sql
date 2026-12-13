
create table public.ai_budget_policies (
  id uuid primary key default gen_random_uuid(),
  version text not null unique check (btrim(version) <> '' and length(version) <= 128),
  tier text not null check (tier in ('guest', 'free', 'pro')),
  grant_units bigint not null check (grant_units >= 0),
  interval_kind text not null check (interval_kind in ('lifetime', 'growth_week', 'subscription_month')),
  effective_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  check (
    (tier = 'guest' and interval_kind = 'lifetime')
    or (tier = 'free' and interval_kind = 'growth_week')
    or (tier = 'pro' and interval_kind = 'subscription_month')
  )
);

create index ai_budget_policies_tier_effective
  on public.ai_budget_policies (tier, effective_at desc, created_at desc);

create table public.ai_budget_rates (
  id uuid primary key default gen_random_uuid(),
  policy_id uuid not null references public.ai_budget_policies(id),
  provider text not null check (btrim(provider) <> '' and length(provider) <= 128),
  model text not null check (btrim(model) <> '' and length(model) <= 256),
  usage_kind text not null check (btrim(usage_kind) <> '' and length(usage_kind) <= 128),
  rate_nano_usd_per_million bigint not null check (rate_nano_usd_per_million >= 0),
  created_at timestamptz not null default clock_timestamp(),
  unique (policy_id, provider, model, usage_kind)
);

create table public.ai_budget_action_envelopes (
  id uuid primary key default gen_random_uuid(),
  policy_id uuid not null references public.ai_budget_policies(id),
  action text not null check (btrim(action) <> '' and length(action) <= 128),
  stage text not null check (btrim(stage) <> '' and length(stage) <= 128),
  mandatory boolean not null,
  max_units bigint not null check (max_units > 0),
  created_at timestamptz not null default clock_timestamp(),
  unique (policy_id, action, stage)
);

create table public.ai_budget_periods (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.billing_account(owner_id) on delete cascade,
  tier text not null check (tier in ('guest', 'free', 'pro')),
  policy_id uuid not null references public.ai_budget_policies(id),
  period_key text not null check (btrim(period_key) <> '' and length(period_key) <= 256),
  starts_at timestamptz not null,
  ends_at timestamptz,
  anchor_day smallint check (anchor_day between 1 and 31),
  anchor_time time,
  status text not null default 'active' check (status in ('active', 'expired')),
  grant_units bigint not null check (grant_units >= 0),
  bonus_units bigint not null default 0 check (bonus_units >= 0),
  reserved_units bigint not null default 0 check (reserved_units >= 0),
  spent_units bigint not null default 0 check (spent_units >= 0),
  expired_units bigint not null default 0 check (expired_units >= 0),
  created_at timestamptz not null default clock_timestamp(),
  expired_at timestamptz,
  unique (account_id, period_key),
  check (ends_at is null or ends_at > starts_at),
  check (
    (tier = 'guest' and ends_at is null and anchor_day is null and anchor_time is null)
    or (tier = 'free' and ends_at is not null and anchor_day is null and anchor_time is null)
    or (tier = 'pro' and ends_at is not null and anchor_day is not null and anchor_time is not null)
  ),
  check (
    (status = 'active' and expired_at is null)
    or (status = 'expired' and expired_at is not null)
  ),
  check (spent_units + reserved_units + expired_units <= grant_units + bonus_units)
);

create unique index ai_budget_guest_lifetime_unique
  on public.ai_budget_periods (account_id)
  where tier = 'guest';
create index ai_budget_periods_account_active
  on public.ai_budget_periods (account_id, starts_at desc)
  where status = 'active';

create table public.ai_entitlement_events (
  id bigint generated always as identity primary key,
  account_id uuid not null references public.billing_account(owner_id) on delete cascade,
  event_key text not null check (btrim(event_key) <> '' and length(event_key) <= 256),
  tier text not null check (tier in ('guest', 'free', 'pro')),
  period_id uuid not null references public.ai_budget_periods(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp(),
  unique (account_id, event_key)
);

create table public.ai_credit_requests (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.billing_account(owner_id) on delete cascade,
  request_id text not null check (btrim(request_id) <> '' and length(request_id) <= 256),
  period_id uuid not null references public.ai_budget_periods(id) on delete cascade,
  policy_id uuid not null references public.ai_budget_policies(id),
  action text not null check (btrim(action) <> '' and length(action) <= 128),
  status text not null default 'reserved' check (status in ('reserved', 'finalized', 'released', 'incident')),
  reserved_units bigint not null check (reserved_units > 0),
  charged_units bigint not null default 0 check (charged_units >= 0),
  lease_expires_at timestamptz not null,
  last_attempt integer not null default 0 check (last_attempt >= 0),
  terminal_reason text,
  created_at timestamptz not null default clock_timestamp(),
  finalized_at timestamptz,
  unique (account_id, request_id),
  check (charged_units <= reserved_units),
  check (
    (status = 'reserved' and finalized_at is null)
    or (status in ('finalized', 'released', 'incident') and finalized_at is not null)
  )
);

create index ai_credit_requests_period on public.ai_credit_requests (period_id, created_at);
create index ai_credit_requests_expired_lease
  on public.ai_credit_requests (lease_expires_at)
  where status = 'reserved';

create table public.ai_reservation_extensions (
  id bigint generated always as identity primary key,
  request_record_id uuid not null references public.ai_credit_requests(id) on delete cascade,
  extension_key text not null check (btrim(extension_key) <> '' and length(extension_key) <= 128),
  amount_units bigint not null check (amount_units > 0),
  created_at timestamptz not null default clock_timestamp(),
  unique (request_record_id, extension_key)
);

create table public.ai_provider_attempts (
  id bigint generated always as identity primary key,
  request_record_id uuid not null references public.ai_credit_requests(id) on delete cascade,
  account_id uuid not null references public.billing_account(owner_id) on delete cascade,
  attempt integer not null check (attempt > 0),
  outcome text not null default 'active'
    check (outcome in ('active', 'committed', 'provider_error', 'validation_rejected', 'uncommitted', 'lease_expired', 'incident')),
  result_committed boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  unique (request_record_id, attempt),
  check (
    (outcome = 'active' and completed_at is null and result_committed is false)
    or (outcome = 'committed' and completed_at is not null and result_committed is true)
    or (outcome not in ('active', 'committed') and completed_at is not null and result_committed is false)
  )
);

create index ai_provider_attempts_account_created
  on public.ai_provider_attempts (account_id, created_at desc);

create table public.ai_provider_calls (
  id uuid primary key default gen_random_uuid(),
  request_record_id uuid not null references public.ai_credit_requests(id) on delete cascade,
  account_id uuid not null references public.billing_account(owner_id) on delete cascade,
  attempt integer not null,
  call_id text not null check (btrim(call_id) <> '' and length(call_id) <= 256),
  policy_id uuid not null references public.ai_budget_policies(id),
  rate_id uuid references public.ai_budget_rates(id),
  provider text not null check (btrim(provider) <> '' and length(provider) <= 128),
  model text not null check (btrim(model) <> '' and length(model) <= 256),
  usage_kind text not null check (btrim(usage_kind) <> '' and length(usage_kind) <= 128),
  raw_authoritative_usage jsonb,
  provider_units bigint check (provider_units >= 0),
  rate_nano_usd_per_million bigint check (rate_nano_usd_per_million >= 0),
  calculated_units bigint check (calculated_units >= 0),
  contributes boolean not null,
  outcome text not null check (outcome in ('succeeded', 'failed', 'rejected', 'missing_usage', 'malformed_usage')),
  created_at timestamptz not null default clock_timestamp(),
  unique (request_record_id, call_id),
  foreign key (request_record_id, attempt)
    references public.ai_provider_attempts(request_record_id, attempt)
    on delete cascade,
  check (raw_authoritative_usage is null or jsonb_typeof(raw_authoritative_usage) = 'object'),
  check (
    (outcome = 'succeeded' and (
      contributes is false
      or (
        raw_authoritative_usage is not null
        and provider_units is not null
        and rate_id is not null
        and rate_nano_usd_per_million is not null
        and calculated_units is not null
      )
    ))
    or (outcome in ('failed', 'rejected') and contributes is false)
    or (outcome in ('missing_usage', 'malformed_usage') and contributes is true)
  )
);

create index ai_provider_calls_account_created
  on public.ai_provider_calls (account_id, created_at desc);

create table public.ai_reconciliation_incidents (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.billing_account(owner_id) on delete cascade,
  request_record_id uuid not null references public.ai_credit_requests(id) on delete cascade,
  provider_call_id uuid references public.ai_provider_calls(id) on delete cascade,
  reason text not null check (reason in ('missing_usage', 'malformed_usage', 'charge_exceeds_reserve', 'ambiguous_usage')),
  details jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  status text not null default 'open' check (status in ('open', 'resolved')),
  created_at timestamptz not null default clock_timestamp(),
  resolved_at timestamptz,
  check (
    (status = 'open' and resolved_at is null)
    or (status = 'resolved' and resolved_at is not null)
  )
);

create unique index ai_reconciliation_incident_once
  on public.ai_reconciliation_incidents (
    request_record_id,
    reason,
    coalesce(provider_call_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

create table public.ai_budget_ledger (
  id bigint generated always as identity primary key,
  account_id uuid not null references public.billing_account(owner_id) on delete cascade,
  period_id uuid references public.ai_budget_periods(id) on delete cascade,
  request_record_id uuid references public.ai_credit_requests(id) on delete cascade,
  provider_call_id uuid references public.ai_provider_calls(id) on delete cascade,
  policy_id uuid references public.ai_budget_policies(id),
  entry_type text not null check (
    entry_type in (
      'grant_included',
      'grant_bonus',
      'grant_purchased',
      'reserve',
      'finalize',
      'release',
      'expire',
      'adjustment_credit',
      'adjustment_debit'
    )
  ),
  amount_units bigint not null check (amount_units > 0),
  idempotency_key text not null check (btrim(idempotency_key) <> '' and length(idempotency_key) <= 512),
  spendable_release boolean,
  reason text,
  created_at timestamptz not null default clock_timestamp(),
  unique (account_id, idempotency_key),
  check (
    (entry_type = 'release' and spendable_release is not null)
    or (entry_type <> 'release' and spendable_release is null)
  )
);

create index ai_budget_ledger_period on public.ai_budget_ledger (period_id, id);
create index ai_budget_ledger_request on public.ai_budget_ledger (request_record_id, id);

comment on table public.ai_budget_policies is
  'immutable tier policy versions. Grant units, rate rows and action envelope rows freeze per period.';
comment on table public.ai_budget_ledger is
  'append-only integer credit history. One public credit is 1000000 bigint units.';
comment on table public.ai_reconciliation_incidents is
  'service-role-only quarantine for missing, malformed or ambiguous authoritative provider usage.';

create or replace function private.ai_reject_immutable_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'ai_credit_immutable_record';
end
$$;

create trigger ai_budget_policies_immutable
  before update or delete on public.ai_budget_policies
  for each row execute function private.ai_reject_immutable_mutation();
create trigger ai_budget_rates_immutable
  before update or delete on public.ai_budget_rates
  for each row execute function private.ai_reject_immutable_mutation();
create trigger ai_budget_action_envelopes_immutable
  before update or delete on public.ai_budget_action_envelopes
  for each row execute function private.ai_reject_immutable_mutation();

insert into public.ai_budget_policies (version, tier, grant_units, interval_kind, effective_at)
values
  ('guest-v1', 'guest', 20000000, 'lifetime', '1970-01-01T00:00:00Z'),
  ('free-v1', 'free', 100000000, 'growth_week', '1970-01-01T00:00:00Z'),
  ('pro-v1', 'pro', 3000000000, 'subscription_month', '1970-01-01T00:00:00Z')
on conflict (version) do nothing;

create or replace function private.ai_checked_add(p_left bigint, p_right bigint)
returns bigint
language plpgsql
immutable
strict
set search_path = ''
as $$
declare
  v_result numeric;
begin
  v_result := p_left::numeric + p_right::numeric;
  if v_result < -9223372036854775808::numeric or v_result > 9223372036854775807::numeric then
    raise exception 'ai_credit_int64_overflow';
  end if;
  return v_result::bigint;
end
$$;

create or replace function private.ai_calculate_rated_units(
  p_provider_units bigint,
  p_rate_nano_usd_per_million bigint
)
returns bigint
language plpgsql
immutable
strict
set search_path = ''
as $$
declare
  v_product numeric;
  v_result numeric;
begin
  if p_provider_units < 0 or p_rate_nano_usd_per_million < 0 then
    raise exception 'ai_credit_negative_value';
  end if;
  v_product := p_provider_units::numeric * p_rate_nano_usd_per_million::numeric;
  if v_product > 9223372036854775807::numeric then
    raise exception 'ai_credit_int64_overflow';
  end if;
  if v_product = 0 then return 0; end if;
  v_result := ceil(v_product / 1000000::numeric);
  if v_result > 9223372036854775807::numeric then
    raise exception 'ai_credit_int64_overflow';
  end if;
  return v_result::bigint;
end
$$;

create or replace function private.ai_period_available(p_period public.ai_budget_periods)
returns bigint
language plpgsql
immutable
strict
set search_path = ''
as $$
declare
  v_total numeric;
  v_available numeric;
begin
  v_total := p_period.grant_units::numeric + p_period.bonus_units::numeric;
  if v_total > 9223372036854775807::numeric then
    raise exception 'ai_credit_int64_overflow';
  end if;
  v_available := v_total - p_period.spent_units - p_period.reserved_units - p_period.expired_units;
  if v_available < 0 or v_available > 9223372036854775807::numeric then
    raise exception 'ai_credit_period_invariant';
  end if;
  return v_available::bigint;
end
$$;

create or replace function private.ai_open_reconciliation_incident(
  p_account_id uuid,
  p_request_record_id uuid,
  p_provider_call_id uuid,
  p_reason text,
  p_details jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into ai_reconciliation_incidents (
    account_id,
    request_record_id,
    provider_call_id,
    reason,
    details
  ) values (
    p_account_id,
    p_request_record_id,
    p_provider_call_id,
    p_reason,
    coalesce(p_details, '{}'::jsonb)
  )
  on conflict do nothing;
end
$$;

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
  if p_tier not in ('guest', 'free', 'pro') then raise exception 'ai_credit_invalid_tier'; end if;
  if btrim(coalesce(p_event_key, '')) = '' or length(p_event_key) > 256 then
    raise exception 'ai_credit_invalid_event_key';
  end if;
  if btrim(coalesce(p_period_key, '')) = '' or length(p_period_key) > 256 then
    raise exception 'ai_credit_invalid_period_key';
  end if;
  if p_starts_at is null or p_now is null then raise exception 'ai_credit_invalid_period_time'; end if;
  if p_tier = 'guest' and (p_ends_at is not null or p_anchor_day is not null or p_anchor_time is not null) then
    raise exception 'ai_credit_invalid_guest_period';
  end if;
  if p_tier = 'free' and (p_ends_at is null or p_ends_at <= p_starts_at or p_anchor_day is not null or p_anchor_time is not null) then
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
  if found then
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

  if p_tier = 'guest' then
    select * into v_existing_period
      from ai_budget_periods
     where account_id = p_account_id and tier = 'guest'
     limit 1;
    if found then
      insert into ai_entitlement_events (account_id, event_key, tier, period_id)
      values (p_account_id, p_event_key, p_tier, v_existing_period.id);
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
  end if;

  if exists (
    select 1 from ai_budget_periods
     where account_id = p_account_id and period_key = p_period_key
  ) then
    raise exception 'ai_credit_period_key_conflict';
  end if;

  select * into v_policy
    from ai_budget_policies
   where tier = p_tier and effective_at <= p_starts_at
   order by effective_at desc, created_at desc
   limit 1;
  if not found then raise exception 'ai_credit_policy_not_found'; end if;

  for v_old in
    select * from ai_budget_periods
     where account_id = p_account_id and status = 'active'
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

create or replace function public.ai_apply_policy_bonus(
  p_account_id uuid,
  p_period_id uuid,
  p_policy_version text,
  p_bonus_key text,
  p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_period ai_budget_periods%rowtype;
  v_policy ai_budget_policies%rowtype;
  v_existing bigint;
  v_bonus numeric;
  v_bonus_bigint bigint;
begin
  if btrim(coalesce(p_bonus_key, '')) = '' or length(p_bonus_key) > 128 then
    raise exception 'ai_credit_invalid_bonus_key';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_period from ai_budget_periods
   where id = p_period_id and account_id = p_account_id
   for update;
  if not found then raise exception 'ai_credit_period_not_found'; end if;
  if v_period.status <> 'active'
     or v_period.starts_at > p_now
     or (v_period.ends_at is not null and v_period.ends_at <= p_now) then
    raise exception 'ai_credit_period_inactive';
  end if;

  select amount_units into v_existing
    from ai_budget_ledger
   where account_id = p_account_id
     and idempotency_key = 'policy_bonus:' || p_bonus_key;
  if found then
    select * into v_period from ai_budget_periods where id = p_period_id;
    return jsonb_build_object(
      'outcome', 'replay',
      'periodId', v_period.id,
      'bonusUnits', v_existing::text,
      'spendableUnits', private.ai_period_available(v_period)::text
    );
  end if;

  select * into v_policy from ai_budget_policies
   where version = p_policy_version and tier = v_period.tier and effective_at <= p_now;
  if not found then raise exception 'ai_credit_policy_not_found'; end if;

  v_bonus := v_policy.grant_units::numeric - v_period.grant_units::numeric - v_period.bonus_units::numeric;
  if v_bonus <= 0 then
    return jsonb_build_object(
      'outcome', 'no_change',
      'periodId', v_period.id,
      'bonusUnits', '0',
      'spendableUnits', private.ai_period_available(v_period)::text
    );
  end if;
  if v_bonus > 9223372036854775807::numeric then raise exception 'ai_credit_int64_overflow'; end if;
  v_bonus_bigint := v_bonus::bigint;

  update ai_budget_periods
     set bonus_units = private.ai_checked_add(bonus_units, v_bonus_bigint)
   where id = v_period.id
   returning * into v_period;
  insert into ai_budget_ledger (
    account_id, period_id, policy_id, entry_type, amount_units, idempotency_key, reason
  ) values (
    p_account_id,
    v_period.id,
    v_policy.id,
    'grant_bonus',
    v_bonus_bigint,
    'policy_bonus:' || p_bonus_key,
    p_policy_version
  );

  return jsonb_build_object(
    'outcome', 'applied',
    'periodId', v_period.id,
    'bonusUnits', v_bonus_bigint::text,
    'spendableUnits', private.ai_period_available(v_period)::text
  );
end
$$;

create or replace function public.ai_reserve_credits(
  p_account_id uuid,
  p_request_id text,
  p_action text,
  p_requested_units bigint,
  p_lease_expires_at timestamptz,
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
  v_available bigint;
begin
  if btrim(coalesce(p_request_id, '')) = '' or length(p_request_id) > 256 then
    raise exception 'ai_credit_invalid_request_id';
  end if;
  if btrim(coalesce(p_action, '')) = '' or length(p_action) > 128 then
    raise exception 'ai_credit_invalid_action';
  end if;
  if p_requested_units is null or p_requested_units <= 0 then raise exception 'ai_credit_invalid_reserve'; end if;
  if p_now is null or p_lease_expires_at is null or p_lease_expires_at <= p_now then
    raise exception 'ai_credit_invalid_lease';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_request from ai_credit_requests
   where account_id = p_account_id and request_id = p_request_id;
  if found then
    select * into v_period from ai_budget_periods where id = v_request.period_id;
    return jsonb_build_object(
      'outcome', 'replay',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'status', v_request.status,
      'reservedUnits', v_request.reserved_units::text,
      'chargedUnits', v_request.charged_units::text,
      'spendableUnits', private.ai_period_available(v_period)::text,
      'leaseExpiresAt', v_request.lease_expires_at
    );
  end if;

  select * into v_period from ai_budget_periods
   where account_id = p_account_id
     and status = 'active'
     and starts_at <= p_now
     and (ends_at is null or ends_at > p_now)
   order by starts_at desc
   limit 1
   for update;
  if not found then raise exception 'ai_credit_active_period_not_found'; end if;
  v_available := private.ai_period_available(v_period);
  if v_available < p_requested_units then raise exception 'ai_credit_unaffordable'; end if;

  insert into ai_credit_requests (
    account_id,
    request_id,
    period_id,
    policy_id,
    action,
    reserved_units,
    lease_expires_at
  ) values (
    p_account_id,
    p_request_id,
    v_period.id,
    v_period.policy_id,
    p_action,
    p_requested_units,
    p_lease_expires_at
  ) returning * into v_request;

  update ai_budget_periods
     set reserved_units = private.ai_checked_add(reserved_units, p_requested_units)
   where id = v_period.id
   returning * into v_period;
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
    'reserve',
    p_requested_units,
    'request:' || p_request_id || ':reserve',
    p_action
  );

  return jsonb_build_object(
    'outcome', 'reserved',
    'requestId', v_request.request_id,
    'periodId', v_request.period_id,
    'status', v_request.status,
    'reservedUnits', v_request.reserved_units::text,
    'chargedUnits', v_request.charged_units::text,
    'spendableUnits', private.ai_period_available(v_period)::text,
    'leaseExpiresAt', v_request.lease_expires_at
  );
end
$$;

create or replace function public.ai_extend_reservation(
  p_account_id uuid,
  p_request_id text,
  p_extension_key text,
  p_extra_units bigint,
  p_lease_expires_at timestamptz,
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
  v_extension ai_reservation_extensions%rowtype;
begin
  if btrim(coalesce(p_extension_key, '')) = '' or length(p_extension_key) > 128 then
    raise exception 'ai_credit_invalid_extension_key';
  end if;
  if p_extra_units is null or p_extra_units <= 0 then raise exception 'ai_credit_invalid_extension'; end if;
  if p_lease_expires_at is null or p_now is null or p_lease_expires_at <= p_now then
    raise exception 'ai_credit_invalid_lease';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_request from ai_credit_requests
   where account_id = p_account_id and request_id = p_request_id
   for update;
  if not found then raise exception 'ai_credit_request_not_found'; end if;
  select * into v_period from ai_budget_periods where id = v_request.period_id for update;

  select * into v_extension from ai_reservation_extensions
   where request_record_id = v_request.id and extension_key = p_extension_key;
  if found then
    return jsonb_build_object(
      'outcome', 'replay',
      'requestId', v_request.request_id,
      'periodId', v_request.period_id,
      'status', v_request.status,
      'reservedUnits', v_request.reserved_units::text,
      'chargedUnits', v_request.charged_units::text,
      'spendableUnits', private.ai_period_available(v_period)::text,
      'leaseExpiresAt', v_request.lease_expires_at
    );
  end if;
  if v_request.status <> 'reserved' then raise exception 'ai_credit_request_terminal'; end if;
  if v_period.status <> 'active' or (v_period.ends_at is not null and v_period.ends_at <= p_now) then
    raise exception 'ai_credit_period_inactive';
  end if;
  if private.ai_period_available(v_period) < p_extra_units then raise exception 'ai_credit_unaffordable'; end if;

  insert into ai_reservation_extensions (request_record_id, extension_key, amount_units)
  values (v_request.id, p_extension_key, p_extra_units);
  update ai_credit_requests
     set reserved_units = private.ai_checked_add(reserved_units, p_extra_units),
         lease_expires_at = greatest(lease_expires_at, p_lease_expires_at)
   where id = v_request.id
   returning * into v_request;
  update ai_budget_periods
     set reserved_units = private.ai_checked_add(reserved_units, p_extra_units)
   where id = v_period.id
   returning * into v_period;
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
    'reserve',
    p_extra_units,
    'request:' || p_request_id || ':extend:' || p_extension_key,
    'optional_stage'
  );

  return jsonb_build_object(
    'outcome', 'extended',
    'requestId', v_request.request_id,
    'periodId', v_request.period_id,
    'status', v_request.status,
    'reservedUnits', v_request.reserved_units::text,
    'chargedUnits', v_request.charged_units::text,
    'spendableUnits', private.ai_period_available(v_period)::text,
    'leaseExpiresAt', v_request.lease_expires_at
  );
end
$$;

create or replace function public.ai_record_provider_call(
  p_account_id uuid,
  p_request_id text,
  p_attempt integer,
  p_call_id text,
  p_provider text,
  p_model text,
  p_usage_kind text,
  p_raw_authoritative_usage jsonb,
  p_provider_units bigint,
  p_rate_id uuid,
  p_contributes boolean,
  p_outcome text
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_request ai_credit_requests%rowtype;
  v_call ai_provider_calls%rowtype;
  v_rate ai_budget_rates%rowtype;
  v_calculated bigint;
begin
  if p_attempt is null or p_attempt <= 0 then raise exception 'ai_credit_invalid_attempt'; end if;
  if btrim(coalesce(p_call_id, '')) = '' or length(p_call_id) > 256 then
    raise exception 'ai_credit_invalid_call_id';
  end if;
  if btrim(coalesce(p_provider, '')) = ''
     or btrim(coalesce(p_model, '')) = ''
     or btrim(coalesce(p_usage_kind, '')) = '' then
    raise exception 'ai_credit_invalid_provider_identity';
  end if;
  if p_outcome not in ('succeeded', 'failed', 'rejected', 'missing_usage', 'malformed_usage') then
    raise exception 'ai_credit_invalid_provider_outcome';
  end if;
  if p_contributes is null then raise exception 'ai_credit_invalid_contribution_flag'; end if;
  if p_raw_authoritative_usage is not null and jsonb_typeof(p_raw_authoritative_usage) <> 'object' then
    raise exception 'ai_credit_malformed_authoritative_usage';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));
  select * into v_request from ai_credit_requests
   where account_id = p_account_id and request_id = p_request_id
   for update;
  if not found then raise exception 'ai_credit_request_not_found'; end if;

  select * into v_call from ai_provider_calls
   where request_record_id = v_request.id and call_id = p_call_id;
  if found then
    return jsonb_build_object(
      'outcome', 'replay',
      'attempt', v_call.attempt,
      'callId', v_call.call_id,
      'calculatedUnits', case when v_call.calculated_units is null then null else to_jsonb(v_call.calculated_units::text) end
    );
  end if;
  if v_request.status <> 'reserved' then raise exception 'ai_credit_request_terminal'; end if;
  if p_attempt < v_request.last_attempt or p_attempt > v_request.last_attempt + 1 then
    raise exception 'ai_credit_non_monotonic_attempt';
  end if;
  if p_attempt = v_request.last_attempt and not exists (
    select 1 from ai_provider_attempts
     where request_record_id = v_request.id and attempt = p_attempt and outcome = 'active'
  ) then
    raise exception 'ai_credit_attempt_terminal';
  end if;

  if p_rate_id is not null then
    select * into v_rate from ai_budget_rates where id = p_rate_id;
    if not found
       or v_rate.policy_id <> v_request.policy_id
       or v_rate.provider <> p_provider
       or v_rate.model <> p_model
       or v_rate.usage_kind <> p_usage_kind then
      raise exception 'ai_credit_rate_mismatch';
    end if;
  end if;

  if p_outcome = 'succeeded' and p_contributes then
    if p_raw_authoritative_usage is null or p_provider_units is null or p_rate_id is null then
      raise exception 'ai_credit_authoritative_usage_required';
    end if;
  elsif p_outcome in ('failed', 'rejected') and p_contributes then
    raise exception 'ai_credit_failed_call_cannot_contribute';
  end if;
  if (p_provider_units is null) <> (p_rate_id is null) then
    raise exception 'ai_credit_incomplete_rate_provenance';
  end if;
  if p_provider_units is not null then
    if p_raw_authoritative_usage is null then raise exception 'ai_credit_authoritative_usage_required'; end if;
    v_calculated := private.ai_calculate_rated_units(
      p_provider_units,
      v_rate.rate_nano_usd_per_million
    );
  end if;

  if p_attempt = v_request.last_attempt + 1 then
    insert into ai_provider_attempts (request_record_id, account_id, attempt)
    values (v_request.id, p_account_id, p_attempt);
    update ai_credit_requests set last_attempt = p_attempt where id = v_request.id;
  end if;

  insert into ai_provider_calls (
    request_record_id,
    account_id,
    attempt,
    call_id,
    policy_id,
    rate_id,
    provider,
    model,
    usage_kind,
    raw_authoritative_usage,
    provider_units,
    rate_nano_usd_per_million,
    calculated_units,
    contributes,
    outcome
  ) values (
    v_request.id,
    p_account_id,
    p_attempt,
    p_call_id,
    v_request.policy_id,
    p_rate_id,
    p_provider,
    p_model,
    p_usage_kind,
    p_raw_authoritative_usage,
    p_provider_units,
    case when p_rate_id is null then null else v_rate.rate_nano_usd_per_million end,
    v_calculated,
    p_contributes,
    p_outcome
  ) returning * into v_call;

  if p_outcome in ('missing_usage', 'malformed_usage') then
    perform private.ai_open_reconciliation_incident(
      p_account_id,
      v_request.id,
      v_call.id,
      p_outcome,
      jsonb_build_object('attempt', p_attempt, 'callId', p_call_id)
    );
  end if;

  return jsonb_build_object(
    'outcome', 'recorded',
    'attempt', v_call.attempt,
    'callId', v_call.call_id,
    'calculatedUnits', case when v_calculated is null then null else to_jsonb(v_calculated::text) end
  );
end
$$;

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
  end if;
  if v_request.status <> 'reserved' then raise exception 'ai_credit_request_terminal'; end if;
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
       set status = 'incident', terminal_reason = v_incident_reason, finalized_at = p_now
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

create or replace function public.ai_finalize_credits(
  p_account_id uuid,
  p_request_id text,
  p_attempt integer,
  p_result_committed boolean,
  p_failure_outcome text,
  p_now timestamptz
)
returns jsonb
language sql
security definer
set search_path = public, private
as $$
  select private.ai_finalize_credits(
    p_account_id,
    p_request_id,
    p_attempt,
    p_result_committed,
    p_failure_outcome,
    p_now
  )
$$;

create or replace function public.ai_release_reservation(
  p_account_id uuid,
  p_request_id text,
  p_reason text,
  p_now timestamptz
)
returns jsonb
language sql
security definer
set search_path = public, private
as $$
  select private.ai_release_credits(p_account_id, p_request_id, p_reason, p_now, false)
$$;

create or replace function public.ai_reconcile_expired_reservation(
  p_account_id uuid,
  p_request_id text,
  p_now timestamptz
)
returns jsonb
language sql
security definer
set search_path = public, private
as $$
  select private.ai_release_credits(p_account_id, p_request_id, 'lease_expired', p_now, true)
$$;

alter table public.ai_budget_policies enable row level security;
alter table public.ai_budget_rates enable row level security;
alter table public.ai_budget_action_envelopes enable row level security;
alter table public.ai_budget_periods enable row level security;
alter table public.ai_entitlement_events enable row level security;
alter table public.ai_credit_requests enable row level security;
alter table public.ai_reservation_extensions enable row level security;
alter table public.ai_provider_attempts enable row level security;
alter table public.ai_provider_calls enable row level security;
alter table public.ai_reconciliation_incidents enable row level security;
alter table public.ai_budget_ledger enable row level security;

revoke all on public.ai_budget_policies from anon, authenticated;
revoke all on public.ai_budget_rates from anon, authenticated;
revoke all on public.ai_budget_action_envelopes from anon, authenticated;
revoke all on public.ai_budget_periods from anon, authenticated;
revoke all on public.ai_entitlement_events from anon, authenticated;
revoke all on public.ai_credit_requests from anon, authenticated;
revoke all on public.ai_reservation_extensions from anon, authenticated;
revoke all on public.ai_provider_attempts from anon, authenticated;
revoke all on public.ai_provider_calls from anon, authenticated;
revoke all on public.ai_reconciliation_incidents from anon, authenticated;
revoke all on public.ai_budget_ledger from anon, authenticated;

revoke all on public.ai_budget_policies from service_role;
grant select, insert on public.ai_budget_policies to service_role;
revoke all on public.ai_budget_rates from service_role;
grant select, insert on public.ai_budget_rates to service_role;
revoke all on public.ai_budget_action_envelopes from service_role;
grant select, insert on public.ai_budget_action_envelopes to service_role;
revoke all on public.ai_budget_periods from service_role;
grant select on public.ai_budget_periods to service_role;
revoke all on public.ai_entitlement_events from service_role;
grant select on public.ai_entitlement_events to service_role;
revoke all on public.ai_credit_requests from service_role;
grant select on public.ai_credit_requests to service_role;
revoke all on public.ai_reservation_extensions from service_role;
grant select on public.ai_reservation_extensions to service_role;
revoke all on public.ai_provider_attempts from service_role;
grant select on public.ai_provider_attempts to service_role;
revoke all on public.ai_provider_calls from service_role;
grant select on public.ai_provider_calls to service_role;
revoke all on public.ai_reconciliation_incidents from service_role;
grant select on public.ai_reconciliation_incidents to service_role;
revoke all on public.ai_budget_ledger from service_role;
grant select, insert on public.ai_budget_ledger to service_role;

grant usage, select on sequence public.ai_entitlement_events_id_seq to service_role;
grant usage, select on sequence public.ai_reservation_extensions_id_seq to service_role;
grant usage, select on sequence public.ai_provider_attempts_id_seq to service_role;
grant usage, select on sequence public.ai_budget_ledger_id_seq to service_role;

revoke all on function public.ai_apply_entitlement_event(uuid, text, text, text, timestamptz, timestamptz, smallint, time, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_apply_entitlement_event(uuid, text, text, text, timestamptz, timestamptz, smallint, time, timestamptz)
  to service_role;
revoke all on function public.ai_apply_policy_bonus(uuid, uuid, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_apply_policy_bonus(uuid, uuid, text, text, timestamptz)
  to service_role;
revoke all on function public.ai_reserve_credits(uuid, text, text, bigint, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_reserve_credits(uuid, text, text, bigint, timestamptz, timestamptz)
  to service_role;
revoke all on function public.ai_extend_reservation(uuid, text, text, bigint, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_extend_reservation(uuid, text, text, bigint, timestamptz, timestamptz)
  to service_role;
revoke all on function public.ai_record_provider_call(uuid, text, integer, text, text, text, text, jsonb, bigint, uuid, boolean, text)
  from public, anon, authenticated;
grant execute on function public.ai_record_provider_call(uuid, text, integer, text, text, text, text, jsonb, bigint, uuid, boolean, text)
  to service_role;
revoke all on function public.ai_finalize_credits(uuid, text, integer, boolean, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_finalize_credits(uuid, text, integer, boolean, text, timestamptz)
  to service_role;
revoke all on function public.ai_release_reservation(uuid, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_release_reservation(uuid, text, text, timestamptz)
  to service_role;
revoke all on function public.ai_reconcile_expired_reservation(uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_reconcile_expired_reservation(uuid, text, timestamptz)
  to service_role;
