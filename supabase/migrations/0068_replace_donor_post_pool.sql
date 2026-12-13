create or replace function public.replace_donor_post_pool(p_rows jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) <> 120 then raise exception 'invalid_donor_pool_cardinality'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_rows) row
    where jsonb_typeof(row) <> 'object'
      or (select array_agg(key order by key) from jsonb_object_keys(row) key) <> array['direction', 'metrics_snapshot', 'rank', 'x_post_id']
      or jsonb_typeof(row->'x_post_id') <> 'string' or (row->>'x_post_id') !~ '^[0-9]{1,30}$'
      or jsonb_typeof(row->'direction') <> 'string' or row->>'direction' not in ('build_in_public', 'audience_pains', 'expertise', 'product', 'cases_results', 'trends_opinions')
      or jsonb_typeof(row->'rank') <> 'number' or (row->>'rank')::numeric <> trunc((row->>'rank')::numeric) or (row->>'rank')::integer not between 1 and 20
      or jsonb_typeof(row->'metrics_snapshot') <> 'object'
  ) then raise exception 'invalid_donor_pool_row'; end if;
  if (select count(distinct row->>'x_post_id') from jsonb_array_elements(p_rows) row) <> 120 then raise exception 'duplicate_donor_x_post_id'; end if;
  if exists (
    select direction
    from unnest(array['build_in_public', 'audience_pains', 'expertise', 'product', 'cases_results', 'trends_opinions']) direction
    left join lateral (
      select count(*) row_count, count(distinct (row->>'rank')::integer) rank_count
      from jsonb_array_elements(p_rows) row where row->>'direction' = direction
    ) counts on true where counts.row_count <> 20 or counts.rank_count <> 20
  ) then raise exception 'invalid_donor_direction_ranks'; end if;
  delete from public.donor_post_pool where x_post_id is not null;
  insert into public.donor_post_pool (x_post_id, direction, rank, metrics_snapshot)
  select row->>'x_post_id', row->>'direction', (row->>'rank')::integer, row->'metrics_snapshot' from jsonb_array_elements(p_rows) row;
end;
$$;
revoke all on function public.replace_donor_post_pool(jsonb) from public, anon, authenticated;
grant execute on function public.replace_donor_post_pool(jsonb) to service_role;
