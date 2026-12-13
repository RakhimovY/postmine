alter table public.donor_post_pool
  add column post_text text,
  add column author text,
  add column author_username text,
  add column author_name text,
  add column author_avatar_url text,
  add column author_verified boolean,
  add column post_url text,
  add column posted_at timestamptz,
  add constraint donor_post_pool_projection_complete check (
    (
      post_text is null
      and author is null
      and author_username is null
      and author_name is null
      and author_avatar_url is null
      and author_verified is null
      and post_url is null
      and posted_at is null
    )
    or (
      post_text is not null
      and btrim(post_text) <> ''
      and author is not null
      and btrim(author) <> ''
      and author_verified is not null
    )
  );

create or replace function public.replace_donor_post_pool(p_rows jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) <> 120 then raise exception 'invalid_donor_pool_cardinality'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_rows) row
    where jsonb_typeof(row) <> 'object'
      or (select array_agg(key order by key) from jsonb_object_keys(row) key) <> array[
        'author', 'author_avatar_url', 'author_name', 'author_username', 'author_verified',
        'direction', 'metrics_snapshot', 'post_text', 'post_url', 'posted_at', 'rank', 'x_post_id'
      ]
      or jsonb_typeof(row->'x_post_id') <> 'string' or (row->>'x_post_id') !~ '^[0-9]{1,30}$'
      or jsonb_typeof(row->'direction') <> 'string' or row->>'direction' not in ('build_in_public', 'audience_pains', 'expertise', 'product', 'cases_results', 'trends_opinions')
      or jsonb_typeof(row->'rank') <> 'number' or (row->>'rank')::numeric <> trunc((row->>'rank')::numeric) or (row->>'rank')::integer not between 1 and 20
      or jsonb_typeof(row->'metrics_snapshot') <> 'object'
      or jsonb_typeof(row->'post_text') <> 'string' or btrim(row->>'post_text') = ''
      or jsonb_typeof(row->'author') <> 'string' or btrim(row->>'author') = ''
      or jsonb_typeof(row->'author_username') not in ('string', 'null')
      or jsonb_typeof(row->'author_name') not in ('string', 'null')
      or jsonb_typeof(row->'author_avatar_url') not in ('string', 'null')
      or jsonb_typeof(row->'author_verified') <> 'boolean'
      or jsonb_typeof(row->'post_url') not in ('string', 'null')
      or jsonb_typeof(row->'posted_at') not in ('string', 'null')
      or (
        jsonb_typeof(row->'posted_at') = 'string'
        and (row->>'posted_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
      )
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
  insert into public.donor_post_pool (
    x_post_id, direction, rank, metrics_snapshot, post_text, author, author_username,
    author_name, author_avatar_url, author_verified, post_url, posted_at
  )
  select
    row->>'x_post_id', row->>'direction', (row->>'rank')::integer, row->'metrics_snapshot',
    row->>'post_text', row->>'author', row->>'author_username', row->>'author_name',
    row->>'author_avatar_url', (row->>'author_verified')::boolean, row->>'post_url',
    (row->>'posted_at')::timestamptz
  from jsonb_array_elements(p_rows) row;
end;
$$;
revoke all on function public.replace_donor_post_pool(jsonb) from public, anon, authenticated;
grant execute on function public.replace_donor_post_pool(jsonb) to service_role;
