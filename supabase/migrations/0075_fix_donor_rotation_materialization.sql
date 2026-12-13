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
  return v_state;
end;
$$;

revoke all on function private.materialize_donor_rotation(uuid)
  from public, anon, authenticated;
