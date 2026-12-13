
alter table public.donor_post_pool
  add column eligible boolean not null default true,
  add column deactivated_at timestamptz,
  add constraint donor_post_pool_eligibility_check check (
    (eligible and deactivated_at is null)
    or (not eligible and deactivated_at is not null)
  );

create or replace function public.add_donor_post_to_pool(
  p_x_post_id text,
  p_direction text,
  p_rank integer,
  p_metrics_snapshot jsonb,
  p_post_text text,
  p_author text,
  p_author_username text default null,
  p_author_name text default null,
  p_author_avatar_url text default null,
  p_author_verified boolean default false,
  p_post_url text default null,
  p_posted_at timestamptz default null
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from public.donor_post_pool p
     where p.x_post_id = p_x_post_id
       and p.direction <> p_direction
  ) then
    raise exception 'donor_direction_immutable';
  end if;

  insert into public.donor_post_pool (
    x_post_id,
    direction,
    rank,
    metrics_snapshot,
    post_text,
    author,
    author_username,
    author_name,
    author_avatar_url,
    author_verified,
    post_url,
    posted_at,
    eligible,
    deactivated_at
  ) values (
    p_x_post_id,
    p_direction,
    p_rank,
    p_metrics_snapshot,
    p_post_text,
    p_author,
    p_author_username,
    p_author_name,
    p_author_avatar_url,
    p_author_verified,
    p_post_url,
    p_posted_at,
    true,
    null
  )
  on conflict (x_post_id) do update
    set rank = excluded.rank,
        metrics_snapshot = excluded.metrics_snapshot,
        post_text = excluded.post_text,
        author = excluded.author,
        author_username = excluded.author_username,
        author_name = excluded.author_name,
        author_avatar_url = excluded.author_avatar_url,
        author_verified = excluded.author_verified,
        post_url = excluded.post_url,
        posted_at = excluded.posted_at,
        eligible = true,
        deactivated_at = null;
end;
$$;

create or replace function public.deactivate_donor_post(
  p_x_post_id text,
  p_now timestamptz default clock_timestamp()
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_x_post_id is null or p_x_post_id !~ '^[0-9]{1,30}$' then
    raise exception 'invalid_x_post_id';
  end if;
  if p_now is null then
    raise exception 'donor_deactivation_time_required';
  end if;

  update public.donor_post_pool p
     set eligible = false,
         deactivated_at = coalesce(p.deactivated_at, p_now)
   where p.x_post_id = p_x_post_id;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.add_donor_post_to_pool(
  text, text, integer, jsonb, text, text, text, text, text, boolean, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.add_donor_post_to_pool(
  text, text, integer, jsonb, text, text, text, text, text, boolean, text, timestamptz
) to service_role;

revoke all on function public.deactivate_donor_post(text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.deactivate_donor_post(text, timestamptz)
  to service_role;

create or replace function public.abort_refresh_operation_claim(
  p_surface text,
  p_idempotency_key text,
  p_operation_id uuid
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
  if p_operation_id is null then
    raise exception 'refresh_operation_id_required';
  end if;

  delete from public.refresh_operations o
   where o.id = p_operation_id
     and o.user_id = v_user_id
     and o.surface = p_surface
     and o.idempotency_key = p_idempotency_key
     and o.status = 'active';
  get diagnostics v_deleted = row_count;
  return v_deleted = 1;
end;
$$;

revoke all on function public.abort_refresh_operation_claim(text, text, uuid)
  from public, anon;
grant execute on function public.abort_refresh_operation_claim(text, text, uuid)
  to authenticated;

create or replace function private.valid_donor_id_map(
  p_value jsonb,
  p_max_items integer default null
) returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(jsonb_typeof(p_value) = 'object'
    and (
      select array_agg(key order by key)
      from jsonb_object_keys(p_value) keys(key)
    ) = array[
      'audience_pains', 'build_in_public', 'cases_results',
      'expertise', 'product', 'trends_opinions'
    ]
    and not exists (
      select 1
      from jsonb_each(p_value) entry
      where jsonb_typeof(entry.value) <> 'array'
        or (p_max_items is not null and jsonb_array_length(entry.value) > p_max_items)
        or exists (
          select 1
          from jsonb_array_elements(entry.value) items(item)
          where jsonb_typeof(item) <> 'string'
            or item #>> '{}' !~ '^[0-9]{1,30}$'
        )
        or (
          select count(*)
          from jsonb_array_elements_text(entry.value) items(item)
        ) <> (
          select count(distinct item)
          from jsonb_array_elements_text(entry.value) items(item)
        )
    ), false);
$$;

create or replace function private.valid_donor_cycle_map(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(jsonb_typeof(p_value) = 'object'
    and (
      select array_agg(key order by key)
      from jsonb_object_keys(p_value) keys(key)
    ) = array[
      'audience_pains', 'build_in_public', 'cases_results',
      'expertise', 'product', 'trends_opinions'
    ]
    and not exists (
      select 1
      from jsonb_each(p_value) entry
      where jsonb_typeof(entry.value) <> 'number'
        or (entry.value #>> '{}')::numeric <> trunc((entry.value #>> '{}')::numeric)
        or (entry.value #>> '{}')::numeric < 1
    ), false);
$$;

create table public.donor_rotation_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  batch_version uuid not null default gen_random_uuid(),
  current_batch jsonb not null,
  seen_by_direction jsonb not null,
  cycles_by_direction jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint donor_rotation_current_batch_check check (
    private.valid_donor_id_map(current_batch, 3)
  ),
  constraint donor_rotation_seen_check check (
    private.valid_donor_id_map(seen_by_direction, null)
  ),
  constraint donor_rotation_cycles_check check (
    private.valid_donor_cycle_map(cycles_by_direction)
  )
);

alter table public.donor_rotation_state enable row level security;
revoke all on table public.donor_rotation_state from public, anon, authenticated;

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
begin
  if p_user_id is null then
    raise exception 'donor_rotation_user_required';
  end if;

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
        ]) direction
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
  return v_state;
end;
$$;

create or replace function public.read_or_materialize_donor_rotation_for_user(p_user_id uuid)
returns table (
  batch_version uuid,
  current_batch jsonb,
  seen_by_direction jsonb,
  cycles_by_direction jsonb
)
language sql
security definer
set search_path = ''
as $$
  select
    state.batch_version,
    state.current_batch,
    state.seen_by_direction,
    state.cycles_by_direction
  from private.materialize_donor_rotation(p_user_id) state;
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
  perform private.validate_refresh_request('posts', p_idempotency_key);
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
     and o.surface = 'posts'
     and o.idempotency_key = p_idempotency_key
   for update;

  if not found then
    raise exception 'refresh_operation_not_claimed';
  end if;

  if v_operation.status = 'succeeded' then
    return query
      select * from private.complete_refresh_operation(
        p_user_id,
        'posts',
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
      'posts',
      p_idempotency_key,
      v_result,
      p_now
    );
end;
$$;

revoke all on function public.read_or_materialize_donor_rotation_for_user(uuid)
  from public, anon, authenticated;
grant execute on function public.read_or_materialize_donor_rotation_for_user(uuid)
  to service_role;

revoke all on function public.complete_donor_rotation_for_user(
  uuid, uuid, text, uuid, jsonb, jsonb, jsonb, timestamptz
) from public, anon, authenticated;
grant execute on function public.complete_donor_rotation_for_user(
  uuid, uuid, text, uuid, jsonb, jsonb, jsonb, timestamptz
) to service_role;

revoke all on function private.valid_donor_id_map(jsonb, integer)
  from public, anon, authenticated;
revoke all on function private.valid_donor_cycle_map(jsonb)
  from public, anon, authenticated;
revoke all on function private.materialize_donor_rotation(uuid)
  from public, anon, authenticated;
