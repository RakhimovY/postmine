
create table public.refresh_baskets (
  user_id uuid not null references auth.users(id) on delete cascade,
  surface text not null,
  balance smallint not null default 1,
  observed_tier text not null,
  next_at timestamptz,
  last_success_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, surface),
  constraint refresh_baskets_surface_check check (surface in ('posts', 'find')),
  constraint refresh_baskets_balance_check check (balance in (0, 1)),
  constraint refresh_baskets_tier_check check (observed_tier in ('anonymous', 'free', 'pro')),
  constraint refresh_baskets_available_anchor_check check (balance = 0 or next_at is null)
);

create table public.refresh_operations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  surface text not null,
  idempotency_key text not null,
  status text not null default 'active',
  result jsonb,
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  foreign key (user_id, surface)
    references public.refresh_baskets(user_id, surface) on delete cascade,
  constraint refresh_operations_surface_check check (surface in ('posts', 'find')),
  constraint refresh_operations_status_check check (status in ('active', 'succeeded')),
  constraint refresh_operations_key_check check (
    idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$'
  ),
  constraint refresh_operations_completion_check check (
    (status = 'active' and result is null and completed_at is null)
    or
    (status = 'succeeded' and result is not null and completed_at is not null)
  ),
  unique (user_id, surface, idempotency_key)
);

create unique index refresh_operations_one_active_surface
  on public.refresh_operations(user_id, surface)
  where status = 'active';

alter table public.refresh_baskets enable row level security;
alter table public.refresh_operations enable row level security;

revoke all on table public.refresh_baskets from public, anon, authenticated;
revoke all on table public.refresh_operations from public, anon, authenticated;

create or replace function private.resolve_refresh_tier(
  p_user_id uuid,
  p_now timestamptz
) returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_is_anonymous boolean;
begin
  select u.is_anonymous
    into v_is_anonymous
    from auth.users u
   where u.id = p_user_id;

  if not found then
    raise exception 'refresh_user_not_found';
  end if;

  if v_is_anonymous then
    return 'anonymous';
  end if;

  if exists (
    select 1
      from public.billing_account b
     where b.owner_id = p_user_id
       and (
         b.status in ('trialing', 'active')
         or (b.status = 'canceled' and b.current_period_end > p_now)
       )
  ) then
    return 'pro';
  end if;

  return 'free';
end;
$$;

create or replace function private.refresh_claim_lease()
returns interval
language sql
immutable
set search_path = ''
as $$
  select interval '15 minutes';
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
  values
    (p_user_id, 'find', 1, v_tier),
    (p_user_id, 'posts', 1, v_tier)
  on conflict (user_id, surface) do nothing;

  for v_row in
    select b.surface, b.balance, b.observed_tier, b.next_at
      from public.refresh_baskets b
     where b.user_id = p_user_id
     order by b.surface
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
         and b.surface = v_row.surface;
    end if;
  end loop;

  return v_tier;
end;
$$;

create or replace function private.validate_refresh_request(
  p_surface text,
  p_idempotency_key text
) returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_surface is null or p_surface not in ('posts', 'find') then
    raise exception 'refresh_invalid_surface';
  end if;
  if p_idempotency_key is null
    or p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$'
  then
    raise exception 'refresh_invalid_idempotency_key';
  end if;
end;
$$;

create or replace function public.read_refresh_availability()
returns table (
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
  if v_user_id is null then
    raise exception 'refresh_auth_required';
  end if;

  v_tier := private.reconcile_refresh_baskets(v_user_id, v_now);

  return query
    select b.surface,
           b.balance,
           b.balance = 1 and active.id is null,
           v_tier,
           b.next_at,
           case
             when b.balance = 0 and b.next_at is not null
               then greatest(0, ceil(extract(epoch from (b.next_at - v_now)))::bigint)
             else null
           end,
           active.id is not null
      from public.refresh_baskets b
      left join lateral (
        select o.id
          from public.refresh_operations o
         where o.user_id = b.user_id
           and o.surface = b.surface
           and o.status = 'active'
           and o.claimed_at > v_now - private.refresh_claim_lease()
         limit 1
      ) active on true
     where b.user_id = v_user_id
     order by b.surface;
end;
$$;

create or replace function public.read_refresh_availability_for_user(
  p_user_id uuid,
  p_now timestamptz default clock_timestamp()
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
  v_tier text;
begin
  v_tier := private.reconcile_refresh_baskets(p_user_id, p_now);

  return query
    select b.surface,
           b.balance,
           b.balance = 1 and active.id is null,
           v_tier,
           b.next_at,
           case
             when b.balance = 0 and b.next_at is not null
               then greatest(0, ceil(extract(epoch from (b.next_at - p_now)))::bigint)
             else null
           end,
           active.id is not null
      from public.refresh_baskets b
      left join lateral (
        select o.id
          from public.refresh_operations o
         where o.user_id = b.user_id
           and o.surface = b.surface
           and o.status = 'active'
           and o.claimed_at > p_now - private.refresh_claim_lease()
         limit 1
      ) active on true
     where b.user_id = p_user_id
     order by b.surface;
end;
$$;

create or replace function public.begin_refresh_operation(
  p_surface text,
  p_idempotency_key text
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
  perform private.validate_refresh_request(p_surface, p_idempotency_key);
  if v_user_id is null then
    raise exception 'refresh_auth_required';
  end if;

  v_tier := private.reconcile_refresh_baskets(v_user_id, v_now);

  select * into v_basket
    from public.refresh_baskets b
   where b.user_id = v_user_id and b.surface = p_surface
   for update;

  delete from public.refresh_operations o
   where o.user_id = v_user_id
     and o.surface = p_surface
     and o.status = 'active'
     and o.claimed_at <= v_now - private.refresh_claim_lease();

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = v_user_id
     and o.surface = p_surface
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
      case
        when v_basket.balance = 0 and v_basket.next_at is not null
          then greatest(0, ceil(extract(epoch from (v_basket.next_at - v_now)))::bigint)
        else null
      end;
    return;
  end if;

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = v_user_id
     and o.surface = p_surface
     and o.status = 'active';

  if found then
    return query select
      'in_progress'::text,
      v_operation.id,
      null::jsonb,
      v_basket.balance,
      false,
      v_tier,
      v_basket.next_at,
      null::bigint;
    return;
  end if;

  if v_basket.balance = 0 then
    return query select
      'unavailable'::text,
      null::uuid,
      null::jsonb,
      v_basket.balance,
      false,
      v_tier,
      v_basket.next_at,
      case
        when v_basket.next_at is not null
          then greatest(0, ceil(extract(epoch from (v_basket.next_at - v_now)))::bigint)
        else null
      end;
    return;
  end if;

  insert into public.refresh_operations (user_id, surface, idempotency_key, claimed_at)
  values (v_user_id, p_surface, p_idempotency_key, v_now)
  returning * into v_operation;

  return query select
    'claimed'::text,
    v_operation.id,
    null::jsonb,
    v_basket.balance,
    false,
    v_tier,
    null::timestamptz,
    null::bigint;
end;
$$;

create or replace function public.abort_refresh_operation(
  p_surface text,
  p_idempotency_key text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_deleted integer;
begin
  perform private.validate_refresh_request(p_surface, p_idempotency_key);
  if v_user_id is null then
    raise exception 'refresh_auth_required';
  end if;

  delete from public.refresh_operations o
   where o.user_id = v_user_id
     and o.surface = p_surface
     and o.idempotency_key = p_idempotency_key
     and o.status = 'active';
  get diagnostics v_deleted = row_count;
  return v_deleted = 1;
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
  perform private.validate_refresh_request(p_surface, p_idempotency_key);
  if p_result is null or jsonb_typeof(p_result) <> 'object' then
    raise exception 'refresh_invalid_result';
  end if;

  v_result_outcome := p_result ->> 'outcome';
  if v_result_outcome is null
    or (p_surface = 'posts' and v_result_outcome <> 'success')
    or (p_surface = 'find' and v_result_outcome not in ('success', 'partial_success'))
  then
    raise exception 'refresh_non_success_result';
  end if;

  v_tier := private.reconcile_refresh_baskets(p_user_id, p_now);

  select * into v_basket
    from public.refresh_baskets b
   where b.user_id = p_user_id and b.surface = p_surface
   for update;

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = p_surface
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
   where b.user_id = p_user_id and b.surface = p_surface;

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

create or replace function public.complete_refresh_operation_for_user(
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
language sql
security definer
set search_path = ''
as $$
  select * from private.complete_refresh_operation(
    p_user_id,
    p_surface,
    p_idempotency_key,
    p_result,
    p_now
  );
$$;

revoke all on function public.read_refresh_availability() from public, anon;
grant execute on function public.read_refresh_availability() to authenticated;

revoke all on function public.begin_refresh_operation(text, text) from public, anon;
grant execute on function public.begin_refresh_operation(text, text) to authenticated;

revoke all on function public.abort_refresh_operation(text, text) from public, anon;
grant execute on function public.abort_refresh_operation(text, text) to authenticated;

revoke all on function public.read_refresh_availability_for_user(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.read_refresh_availability_for_user(uuid, timestamptz)
  to service_role;

revoke all on function public.complete_refresh_operation_for_user(uuid, text, text, jsonb, timestamptz)
  from public, anon, authenticated;
grant execute on function public.complete_refresh_operation_for_user(uuid, text, text, jsonb, timestamptz)
  to service_role;

revoke all on function private.resolve_refresh_tier(uuid, timestamptz)
  from public, anon, authenticated;
revoke all on function private.refresh_claim_lease()
  from public, anon, authenticated;
revoke all on function private.reconcile_refresh_baskets(uuid, timestamptz)
  from public, anon, authenticated;
revoke all on function private.validate_refresh_request(text, text)
  from public, anon, authenticated;
revoke all on function private.complete_refresh_operation(uuid, text, text, jsonb, timestamptz)
  from public, anon, authenticated;
