alter table public.refresh_operations drop constraint refresh_operations_user_id_surface_fkey;
alter table public.refresh_baskets drop constraint refresh_baskets_surface_check;
alter table public.refresh_operations drop constraint refresh_operations_surface_check;
alter table public.refresh_baskets drop constraint refresh_baskets_tier_check;
update public.refresh_operations set surface = 'inspirations' where surface = 'posts';
update public.refresh_baskets set surface = 'inspirations' where surface = 'posts';
update public.refresh_baskets set observed_tier = 'free', next_at = null where observed_tier = 'anonymous';
update public.refresh_baskets set next_at = null where observed_tier = 'free';
alter table public.refresh_baskets add constraint refresh_baskets_surface_check
  check (surface in ('bookmarks', 'inspirations', 'find'));
alter table public.refresh_operations add constraint refresh_operations_surface_check
  check (surface in ('bookmarks', 'inspirations', 'find'));
alter table public.refresh_baskets add constraint refresh_baskets_tier_check
  check (observed_tier in ('free', 'pro'));
alter table public.refresh_operations add constraint refresh_operations_user_id_surface_fkey
  foreign key (user_id, surface) references public.refresh_baskets(user_id, surface) on delete cascade;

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
    raise exception 'refresh_registration_required';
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

drop function private.reconcile_refresh_baskets(uuid, timestamptz);
create or replace function private.reconcile_refresh_baskets(
  p_user_id uuid, p_now timestamptz,
  p_sections text[] default array['bookmarks', 'inspirations'],
  p_entitlement_tier text default null
) returns text language plpgsql security definer set search_path = '' as $$
declare
  v_tier text;
  v_row record;
  v_balance smallint;
  v_next_at timestamptz;
begin
  if p_user_id is null then raise exception 'refresh_auth_required'; end if;
  if p_now is null then raise exception 'refresh_now_required'; end if;
  v_tier := coalesce(p_entitlement_tier, private.resolve_refresh_tier(p_user_id, p_now));
  insert into public.refresh_baskets (user_id, surface, balance, observed_tier)
  select initial.* from (values
    (p_user_id, 'bookmarks', 1, v_tier),
    (p_user_id, 'inspirations', 1, v_tier),
    (p_user_id, 'find', 1, v_tier)
  ) as initial(user_id, surface, balance, observed_tier)
  where initial.surface = any(p_sections)
  on conflict (user_id, surface) do nothing;
  for v_row in select * from public.refresh_baskets b
    where b.user_id = p_user_id and b.surface = any(p_sections)
    order by b.surface for update
  loop
    v_balance := v_row.balance;
    v_next_at := v_row.next_at;
    if v_tier = 'free' then
      v_next_at := null;
    elsif v_row.observed_tier = 'free' then
      v_balance := 1;
      v_next_at := null;
    elsif v_balance = 0 and v_next_at <= p_now then
      v_balance := 1;
      v_next_at := null;
    end if;
    if (v_balance, v_next_at, v_tier) is distinct from
       (v_row.balance, v_row.next_at, v_row.observed_tier) then
      update public.refresh_baskets b set balance = v_balance,
        next_at = v_next_at, observed_tier = v_tier, updated_at = p_now
      where b.user_id = p_user_id and b.surface = v_row.surface;
    end if;
  end loop;
  return v_tier;
end;
$$;
revoke all on function private.reconcile_refresh_baskets(uuid, timestamptz, text[], text)
  from public, anon, authenticated;

create or replace function private.validate_refresh_request(
  p_surface text,
  p_idempotency_key text
) returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_surface is null or p_surface not in ('bookmarks', 'inspirations', 'find') then
    raise exception 'refresh_invalid_surface';
  end if;
  if p_idempotency_key is null
    or p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$'
  then
    raise exception 'refresh_invalid_idempotency_key';
  end if;
end;
$$;

create or replace function private.reconcile_find_refresh_basket(
  p_user_id uuid, p_tier text, p_period_id uuid,
  p_period_ends_at timestamptz, p_now timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_find_entitlement(
    p_user_id, p_tier, p_period_id, p_period_ends_at, p_now, true
  );
  return private.reconcile_refresh_baskets(p_user_id, p_now, array['find'], p_tier);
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
  if p_surface not in ('bookmarks', 'inspirations') then
    raise exception 'refresh_find_contract_replaced';
  end if;
  perform private.validate_refresh_request(p_surface, p_idempotency_key);
  if p_result is null or jsonb_typeof(p_result) <> 'object' then
    raise exception 'refresh_invalid_result';
  end if;

  v_result_outcome := p_result ->> 'outcome';
  if v_result_outcome is null or v_result_outcome <> 'success' then
    raise exception 'refresh_non_success_result';
  end if;

  v_tier := private.reconcile_refresh_baskets(p_user_id, p_now);

  select * into v_basket
    from public.refresh_baskets b
   where b.user_id = p_user_id
     and b.surface = p_surface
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
    when 'pro' then p_now + interval '24 hours'
    else null
  end;

  update public.refresh_baskets b
     set balance = 0,
         next_at = v_next_at,
         last_success_at = p_now,
         updated_at = p_now
   where b.user_id = p_user_id
     and b.surface = p_surface;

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
  if p_result is null or p_result ->> 'outcome' is null or p_result ->> 'outcome' not in ('success', 'partial_success') then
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

create or replace function public.complete_donor_rotation_for_user(
  p_user_id uuid,
  p_operation_id uuid,
  p_idempotency_key text,
  p_expected_batch_version uuid,
  p_next_batch jsonb,
  p_next_seen jsonb,
  p_next_cycles jsonb,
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
  v_operation public.refresh_operations%rowtype;
  v_state public.donor_rotation_state%rowtype;
  v_new_version uuid := gen_random_uuid();
  v_result jsonb;
  v_unchanged boolean;
begin
  perform private.validate_refresh_request('inspirations', p_idempotency_key);
  if p_user_id is null or p_operation_id is null or p_expected_batch_version is null then
    raise exception 'donor_rotation_identity_required';
  end if;
  if p_now is null then
    raise exception 'donor_rotation_time_required';
  end if;
  if not private.valid_donor_id_map(p_next_batch, 3)
    or not private.valid_donor_id_map(p_next_seen, null)
    or not private.valid_donor_cycle_map(p_next_cycles)
  then
    raise exception 'invalid_donor_rotation_payload';
  end if;

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = 'inspirations'
     and o.idempotency_key = p_idempotency_key
   for update;

  if not found then
    raise exception 'refresh_operation_not_claimed';
  end if;

  if v_operation.status = 'succeeded' then
    return query
      select * from private.complete_refresh_operation(
        p_user_id,
        'inspirations',
        p_idempotency_key,
        jsonb_build_object('outcome', 'success'),
        p_now
      );
    return;
  end if;
  if v_operation.id <> p_operation_id then
    raise exception 'refresh_operation_reclaimed';
  end if;

  perform private.materialize_donor_rotation(p_user_id);
  select * into strict v_state
    from public.donor_rotation_state s
   where s.user_id = p_user_id
   for update;

  if v_state.batch_version <> p_expected_batch_version then
    raise exception 'donor_batch_changed';
  end if;

  if exists (
    select 1
      from jsonb_each(p_next_batch) direction
      cross join lateral jsonb_array_elements_text(direction.value) donors(donor_id)
      left join public.donor_post_pool p
        on p.x_post_id = donor_id
       and p.direction = direction.key
       and p.eligible
       and p.post_text is not null
     where p.x_post_id is null
  ) then
    raise exception 'donor_selection_not_eligible';
  end if;

  if exists (
    select 1
      from jsonb_each(p_next_batch) direction
      cross join lateral jsonb_array_elements_text(direction.value) donors(donor_id)
     where not (p_next_seen -> direction.key ? donor_id)
  ) then
    raise exception 'donor_selection_not_seen';
  end if;

  v_unchanged := v_state.current_batch = p_next_batch;
  if v_unchanged then
    raise exception 'donor_rotation_no_change';
  end if;

  update public.donor_rotation_state s
     set batch_version = v_new_version,
         current_batch = p_next_batch,
         seen_by_direction = p_next_seen,
         cycles_by_direction = p_next_cycles,
         updated_at = p_now
   where s.user_id = p_user_id;

  v_result := jsonb_build_object(
    'outcome', 'success',
    'batchVersion', v_new_version,
    'batch', p_next_batch
  );

  return query
    select * from private.complete_refresh_operation(
      p_user_id,
      'inspirations',
      p_idempotency_key,
      v_result,
      p_now
    );
end;
$$;

create or replace function private.materialize_donor_rotation(p_user_id uuid)
returns public.donor_rotation_state
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_initial_batch jsonb;
  v_initial_cycles jsonb;
  v_state public.donor_rotation_state%rowtype;
  v_tier text;
  v_now timestamptz := clock_timestamp();
begin
  if p_user_id is null then
    raise exception 'donor_rotation_user_required';
  end if;

  v_tier := private.reconcile_refresh_baskets(p_user_id, v_now);
  select * into v_state from public.donor_rotation_state where user_id = p_user_id;
  if found then return v_state; end if;

  select jsonb_object_agg(direction, donor_ids order by direction)
    into v_initial_batch
    from (
      select direction,
             coalesce((
               select jsonb_agg(selected.x_post_id order by selected.rank, selected.x_post_id)
               from (
                 select p.x_post_id, p.rank
                   from public.donor_post_pool p
                  where p.direction = directions.direction
                    and p.eligible
                    and p.post_text is not null
                  order by p.rank, p.x_post_id
                  limit 3
               ) selected
             ), '[]'::jsonb) donor_ids
        from unnest(array[
          'build_in_public', 'audience_pains', 'expertise',
          'product', 'cases_results', 'trends_opinions'
        ]) as directions(direction)
    ) initial;

  select jsonb_object_agg(direction, to_jsonb(1) order by direction)
    into v_initial_cycles
    from unnest(array[
      'build_in_public', 'audience_pains', 'expertise',
      'product', 'cases_results', 'trends_opinions'
    ]) direction;

  insert into public.donor_rotation_state (
    user_id,
    current_batch,
    seen_by_direction,
    cycles_by_direction
  ) values (
    p_user_id,
    v_initial_batch,
    v_initial_batch,
    v_initial_cycles
  )
  on conflict (user_id) do nothing;

  select * into strict v_state
    from public.donor_rotation_state s
   where s.user_id = p_user_id;
  update public.refresh_baskets set balance = 0,
    next_at = case when v_tier = 'pro' then v_now + interval '24 hours' else null end,
    last_success_at = v_now, updated_at = v_now
  where user_id = p_user_id and surface = 'inspirations';
  return v_state;
end;
$$;

