begin;

alter table public.refresh_baskets
  add column cooldown_until timestamptz;

create or replace function private.reconcile_refresh_baskets(
  p_user_id uuid,
  p_now timestamptz,
  p_sections text[] default array['bookmarks', 'inspirations'],
  p_entitlement_tier text default null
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

  for v_row in
    select *
      from public.refresh_baskets b
     where b.user_id = p_user_id
       and b.surface = any(p_sections)
     order by b.surface
     for update
  loop
    if v_row.surface in ('bookmarks', 'inspirations') then
      if v_row.observed_tier is distinct from v_tier then
        update public.refresh_baskets b
           set balance = case
                 when v_tier = 'pro' and v_row.observed_tier = 'free' then 1
                 else v_row.balance
               end,
               next_at = case when v_tier = 'free' or v_row.observed_tier = 'free'
                 then null else v_row.next_at end,
               observed_tier = v_tier,
               updated_at = p_now
         where b.user_id = p_user_id
           and b.surface = v_row.surface;
      end if;
      continue;
    end if;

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
      update public.refresh_baskets b
         set balance = v_balance,
             next_at = v_next_at,
             observed_tier = v_tier,
             updated_at = p_now
       where b.user_id = p_user_id
         and b.surface = v_row.surface;
    end if;
  end loop;

  return v_tier;
end;
$$;

revoke all on function private.reconcile_refresh_baskets(uuid, timestamptz, text[], text)
  from public, anon, authenticated, service_role;

drop function public.read_refresh_availability();
drop function public.read_refresh_availability_for_user(uuid, timestamptz);

create function public.read_refresh_availability()
returns table (
  surface text,
  balance smallint,
  available boolean,
  tier text,
  next_at timestamptz,
  countdown_seconds bigint,
  operation_in_progress boolean,
  mode text,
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
begin
  if v_user_id is null then raise exception 'refresh_auth_required'; end if;
  v_tier := private.reconcile_refresh_baskets(v_user_id, v_now);

  return query
    select b.surface,
           b.balance,
           case
             when b.surface in ('bookmarks', 'inspirations')
               then active.id is null and (b.cooldown_until is null or b.cooldown_until <= v_now)
             else b.balance = 1 and active.id is null
           end,
           v_tier,
           case when b.surface in ('bookmarks', 'inspirations')
             then b.cooldown_until else b.next_at end,
           case
             when b.surface in ('bookmarks', 'inspirations')
               and b.cooldown_until > v_now
               then greatest(0, ceil(extract(epoch from (b.cooldown_until - v_now)))::bigint)
             when b.surface = 'find' and b.balance = 0 and b.next_at is not null
               then greatest(0, ceil(extract(epoch from (b.next_at - v_now)))::bigint)
             else null
           end,
           active.id is not null,
           case when b.surface in ('bookmarks', 'inspirations') then 'unlimited' else 'quota' end,
           case
             when active.id is not null then 'in_progress'
             when b.surface in ('bookmarks', 'inspirations') and b.cooldown_until > v_now
               then 'cooldown'
             else null
           end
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

create function public.read_refresh_availability_for_user(
  p_user_id uuid,
  p_now timestamptz default clock_timestamp()
) returns table (
  surface text,
  balance smallint,
  available boolean,
  tier text,
  next_at timestamptz,
  countdown_seconds bigint,
  operation_in_progress boolean,
  mode text,
  blocked_reason text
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
           case
             when b.surface in ('bookmarks', 'inspirations')
               then active.id is null and (b.cooldown_until is null or b.cooldown_until <= p_now)
             else b.balance = 1 and active.id is null
           end,
           v_tier,
           case when b.surface in ('bookmarks', 'inspirations')
             then b.cooldown_until else b.next_at end,
           case
             when b.surface in ('bookmarks', 'inspirations')
               and b.cooldown_until > p_now
               then greatest(0, ceil(extract(epoch from (b.cooldown_until - p_now)))::bigint)
             when b.surface = 'find' and b.balance = 0 and b.next_at is not null
               then greatest(0, ceil(extract(epoch from (b.next_at - p_now)))::bigint)
             else null
           end,
           active.id is not null,
           case when b.surface in ('bookmarks', 'inspirations') then 'unlimited' else 'quota' end,
           case
             when active.id is not null then 'in_progress'
             when b.surface in ('bookmarks', 'inspirations') and b.cooldown_until > p_now
               then 'cooldown'
             else null
           end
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

revoke all on function public.read_refresh_availability() from public, anon;
grant execute on function public.read_refresh_availability() to authenticated;
revoke all on function public.read_refresh_availability_for_user(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.read_refresh_availability_for_user(uuid, timestamptz)
  to service_role;

create function private.begin_refresh_operation_for_user(
  p_user_id uuid,
  p_surface text,
  p_idempotency_key text,
  p_now timestamptz
) returns table (
  outcome text,
  operation_id uuid,
  result jsonb,
  balance smallint,
  available boolean,
  tier text,
  next_at timestamptz,
  countdown_seconds bigint,
  mode text,
  blocked_reason text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tier text;
  v_basket public.refresh_baskets%rowtype;
  v_operation public.refresh_operations%rowtype;
  v_mode text;
begin
  perform private.validate_refresh_request(p_surface, p_idempotency_key);
  if p_user_id is null then raise exception 'refresh_auth_required'; end if;
  if p_now is null then raise exception 'refresh_now_required'; end if;

  v_tier := private.reconcile_refresh_baskets(p_user_id, p_now);
  select * into strict v_basket
    from public.refresh_baskets b
   where b.user_id = p_user_id
     and b.surface = p_surface
   for update;
  v_mode := case when p_surface in ('bookmarks', 'inspirations') then 'unlimited' else 'quota' end;

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = p_surface
     and o.idempotency_key = p_idempotency_key;
  if found and v_operation.status = 'succeeded' then
    return query select
      'replay'::text,
      v_operation.id,
      v_operation.result,
      v_basket.balance,
      case
        when v_mode = 'unlimited' then v_basket.cooldown_until is null or v_basket.cooldown_until <= p_now
        else v_basket.balance = 1
      end,
      v_tier,
      case when v_mode = 'unlimited' then v_basket.cooldown_until else v_basket.next_at end,
      case
        when v_mode = 'unlimited' and v_basket.cooldown_until > p_now
          then greatest(0, ceil(extract(epoch from (v_basket.cooldown_until - p_now)))::bigint)
        when v_mode = 'quota' and v_basket.balance = 0 and v_basket.next_at is not null
          then greatest(0, ceil(extract(epoch from (v_basket.next_at - p_now)))::bigint)
        else null
      end,
      v_mode,
      case when v_mode = 'unlimited' and v_basket.cooldown_until > p_now
        then 'cooldown' else null end;
    return;
  end if;
  if found and v_operation.status = 'active'
    and v_operation.claimed_at > p_now - private.refresh_claim_lease()
  then
    return query select
      'in_progress'::text, v_operation.id, null::jsonb, v_basket.balance,
      false, v_tier,
      case when v_mode = 'unlimited' then v_basket.cooldown_until else v_basket.next_at end,
      case when v_mode = 'unlimited' and v_basket.cooldown_until > p_now
        then greatest(0, ceil(extract(epoch from (v_basket.cooldown_until - p_now)))::bigint)
        else null end,
      v_mode, 'in_progress'::text;
    return;
  end if;

  delete from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = p_surface
     and o.status = 'active'
     and o.claimed_at <= p_now - private.refresh_claim_lease();

  select * into v_operation
    from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = p_surface
     and o.status = 'active';
  if found then
    return query select
      'in_progress'::text, v_operation.id, null::jsonb, v_basket.balance,
      false, v_tier,
      case when v_mode = 'unlimited' then v_basket.cooldown_until else v_basket.next_at end,
      case when v_mode = 'unlimited' and v_basket.cooldown_until > p_now
        then greatest(0, ceil(extract(epoch from (v_basket.cooldown_until - p_now)))::bigint)
        else null end,
      v_mode, 'in_progress'::text;
    return;
  end if;

  if v_mode = 'unlimited' and v_basket.cooldown_until > p_now then
    return query select
      'unavailable'::text, null::uuid, null::jsonb, v_basket.balance,
      false, v_tier, v_basket.cooldown_until,
      greatest(0, ceil(extract(epoch from (v_basket.cooldown_until - p_now)))::bigint),
      v_mode, 'cooldown'::text;
    return;
  end if;
  if v_mode = 'quota' and v_basket.balance = 0 then
    return query select
      'unavailable'::text, null::uuid, null::jsonb, v_basket.balance,
      false, v_tier, v_basket.next_at,
      case when v_basket.next_at is not null
        then greatest(0, ceil(extract(epoch from (v_basket.next_at - p_now)))::bigint)
        else null end,
      v_mode, null::text;
    return;
  end if;

  insert into public.refresh_operations (user_id, surface, idempotency_key, claimed_at)
  values (p_user_id, p_surface, p_idempotency_key, p_now)
  returning * into v_operation;

  if v_mode = 'unlimited' then
    update public.refresh_baskets b
       set cooldown_until = p_now + interval '3 seconds',
           updated_at = p_now
     where b.user_id = p_user_id
       and b.surface = p_surface
     returning * into strict v_basket;
  end if;

  return query select
    'claimed'::text, v_operation.id, null::jsonb, v_basket.balance,
    false, v_tier,
    case when v_mode = 'unlimited' then v_basket.cooldown_until else null::timestamptz end,
    case when v_mode = 'unlimited' then 3::bigint else null::bigint end,
    v_mode, 'in_progress'::text;
end;
$$;

revoke all on function private.begin_refresh_operation_for_user(uuid, text, text, timestamptz)
  from public, anon, authenticated, service_role;

drop function public.begin_refresh_operation(text, text);

create function public.begin_refresh_operation(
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
  countdown_seconds bigint,
  mode text,
  blocked_reason text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception 'refresh_auth_required'; end if;
  return query select * from private.begin_refresh_operation_for_user(
    v_user_id,
    p_surface,
    p_idempotency_key,
    clock_timestamp()
  );
end;
$$;

create function public.begin_refresh_operation_for_user(
  p_user_id uuid,
  p_surface text,
  p_idempotency_key text,
  p_now timestamptz
) returns table (
  outcome text,
  operation_id uuid,
  result jsonb,
  balance smallint,
  available boolean,
  tier text,
  next_at timestamptz,
  countdown_seconds bigint,
  mode text,
  blocked_reason text
)
language sql
security definer
set search_path = ''
as $$
  select * from private.begin_refresh_operation_for_user(
    p_user_id,
    p_surface,
    p_idempotency_key,
    p_now
  );
$$;

revoke all on function public.begin_refresh_operation(text, text) from public, anon;
grant execute on function public.begin_refresh_operation(text, text) to authenticated;
revoke all on function public.begin_refresh_operation_for_user(uuid, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.begin_refresh_operation_for_user(uuid, text, text, timestamptz)
  to service_role;


drop function public.complete_donor_rotation_for_user(
  uuid, uuid, text, uuid, jsonb, jsonb, jsonb, timestamptz
);
drop function public.complete_refresh_operation_for_user(uuid, text, text, jsonb, timestamptz);
drop function private.complete_refresh_operation(uuid, text, text, jsonb, timestamptz);

create function private.complete_refresh_operation(
  p_user_id uuid,
  p_surface text,
  p_operation_id uuid,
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
  countdown_seconds bigint,
  mode text,
  blocked_reason text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tier text;
  v_basket public.refresh_baskets%rowtype;
  v_operation public.refresh_operations%rowtype;
begin
  if p_surface not in ('bookmarks', 'inspirations') then
    raise exception 'refresh_find_contract_replaced';
  end if;
  perform private.validate_refresh_request(p_surface, p_idempotency_key);
  if p_operation_id is null then raise exception 'refresh_operation_id_required'; end if;
  if p_result is null or jsonb_typeof(p_result) <> 'object' or p_result ->> 'outcome' <> 'success' then
    raise exception 'refresh_non_success_result';
  end if;

  v_tier := private.reconcile_refresh_baskets(p_user_id, p_now);
  select * into strict v_basket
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
  if not found then raise exception 'refresh_operation_not_claimed'; end if;
  if v_operation.id <> p_operation_id then raise exception 'refresh_operation_reclaimed'; end if;

  if v_operation.status = 'succeeded' then
    return query select
      'replay'::text,
      v_operation.id,
      v_operation.result,
      v_basket.balance,
      v_basket.cooldown_until is null or v_basket.cooldown_until <= p_now,
      v_tier,
      v_basket.cooldown_until,
      case when v_basket.cooldown_until > p_now
        then greatest(0, ceil(extract(epoch from (v_basket.cooldown_until - p_now)))::bigint)
        else null end,
      'unlimited'::text,
      case when v_basket.cooldown_until > p_now then 'cooldown' else null end;
    return;
  end if;

  update public.refresh_baskets b
     set last_success_at = p_now,
         updated_at = p_now
   where b.user_id = p_user_id
     and b.surface = p_surface
   returning * into strict v_basket;
  update public.refresh_operations o
     set status = 'succeeded',
         result = p_result,
         completed_at = p_now
   where o.id = v_operation.id
   returning * into strict v_operation;

  return query select
    'committed'::text,
    v_operation.id,
    v_operation.result,
    v_basket.balance,
    v_basket.cooldown_until is null or v_basket.cooldown_until <= p_now,
    v_tier,
    v_basket.cooldown_until,
    case when v_basket.cooldown_until > p_now
      then greatest(0, ceil(extract(epoch from (v_basket.cooldown_until - p_now)))::bigint)
      else null end,
    'unlimited'::text,
    case when v_basket.cooldown_until > p_now then 'cooldown' else null end;
end;
$$;

create function public.complete_refresh_operation_for_user(
  p_user_id uuid,
  p_surface text,
  p_operation_id uuid,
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
  countdown_seconds bigint,
  mode text,
  blocked_reason text
)
language sql
security definer
set search_path = ''
as $$
  select * from private.complete_refresh_operation(
    p_user_id,
    p_surface,
    p_operation_id,
    p_idempotency_key,
    p_result,
    p_now
  );
$$;

revoke all on function public.complete_refresh_operation_for_user(uuid, text, uuid, text, jsonb, timestamptz)
  from public, anon, authenticated;
grant execute on function public.complete_refresh_operation_for_user(uuid, text, uuid, text, jsonb, timestamptz)
  to service_role;
revoke all on function private.complete_refresh_operation(uuid, text, uuid, text, jsonb, timestamptz)
  from public, anon, authenticated, service_role;

create function public.complete_donor_rotation_for_user(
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
  countdown_seconds bigint,
  mode text,
  blocked_reason text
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
  if p_now is null then raise exception 'donor_rotation_time_required'; end if;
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
  if not found then raise exception 'refresh_operation_not_claimed'; end if;
  if v_operation.id <> p_operation_id then raise exception 'refresh_operation_reclaimed'; end if;
  if v_operation.status = 'succeeded' then
    return query select * from private.complete_refresh_operation(
      p_user_id,
      'inspirations',
      p_operation_id,
      p_idempotency_key,
      jsonb_build_object('outcome', 'success'),
      p_now
    );
    return;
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
    v_result := jsonb_build_object(
      'outcome', 'success',
      'rotationOutcome', 'no_change',
      'batchVersion', v_state.batch_version,
      'batch', v_state.current_batch
    );
  else
    update public.donor_rotation_state s
       set batch_version = v_new_version,
           current_batch = p_next_batch,
           seen_by_direction = p_next_seen,
           cycles_by_direction = p_next_cycles,
           updated_at = p_now
     where s.user_id = p_user_id;
    v_result := jsonb_build_object(
      'outcome', 'success',
      'rotationOutcome', 'rotated',
      'batchVersion', v_new_version,
      'batch', p_next_batch
    );
  end if;

  return query select * from private.complete_refresh_operation(
    p_user_id,
    'inspirations',
    p_operation_id,
    p_idempotency_key,
    v_result,
    p_now
  );
end;
$$;

revoke all on function public.complete_donor_rotation_for_user(
  uuid, uuid, text, uuid, jsonb, jsonb, jsonb, timestamptz
) from public, anon, authenticated;
grant execute on function public.complete_donor_rotation_for_user(
  uuid, uuid, text, uuid, jsonb, jsonb, jsonb, timestamptz
) to service_role;

create function public.defer_refresh_operation_for_user(
  p_user_id uuid,
  p_surface text,
  p_operation_id uuid,
  p_idempotency_key text,
  p_until timestamptz
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  perform private.validate_refresh_request(p_surface, p_idempotency_key);
  if p_surface <> 'bookmarks' or p_operation_id is null or p_until is null then
    raise exception 'refresh_provider_backoff_invalid';
  end if;

  delete from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = p_surface
     and o.id = p_operation_id
     and o.idempotency_key = p_idempotency_key
     and o.status = 'active';
  get diagnostics v_deleted = row_count;
  if v_deleted <> 1 then return false; end if;

  update public.refresh_baskets b
     set cooldown_until = greatest(b.cooldown_until, p_until),
         updated_at = clock_timestamp()
   where b.user_id = p_user_id
     and b.surface = p_surface;
  return true;
end;
$$;

revoke all on function public.defer_refresh_operation_for_user(uuid, text, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.defer_refresh_operation_for_user(uuid, text, uuid, text, timestamptz)
  to service_role;

commit;
