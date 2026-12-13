begin;

create or replace function private.valid_donor_post_media(p_media jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    jsonb_typeof(p_media) = 'array'
    and not exists (
      select 1
      from jsonb_array_elements(p_media) item
      where jsonb_typeof(item) <> 'object'
        or (select array_agg(key order by key) from jsonb_object_keys(item) key) <> array[
          'altText', 'previewImageUrl', 'type', 'url'
        ]
        or jsonb_typeof(item->'type') <> 'string'
        or nullif(btrim(item->>'type'), '') is null
        or jsonb_typeof(item->'url') not in ('string', 'null')
        or jsonb_typeof(item->'previewImageUrl') not in ('string', 'null')
        or jsonb_typeof(item->'altText') not in ('string', 'null')
    ),
    false
  );
$$;

alter table public.donor_post_pool
  add column media jsonb not null default '[]'::jsonb,
  add constraint donor_post_pool_media_check check (private.valid_donor_post_media(media));

create or replace function public.replace_donor_post_pool(p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row_count integer;
begin
  if jsonb_typeof(p_rows) <> 'array' then
    raise exception 'invalid_donor_pool_cardinality';
  end if;
  v_row_count := jsonb_array_length(p_rows);
  if v_row_count > 180 then
    raise exception 'invalid_donor_pool_cardinality';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(p_rows) row
     where jsonb_typeof(row) <> 'object'
       or (select array_agg(key order by key) from jsonb_object_keys(row) key) <> array[
         'author', 'author_avatar_url', 'author_name', 'author_username', 'author_verified',
         'direction', 'media', 'metrics_snapshot', 'post_text', 'post_url', 'posted_at', 'rank', 'x_post_id'
       ]
       or jsonb_typeof(row->'x_post_id') <> 'string'
       or (row->>'x_post_id') !~ '^[0-9]{1,30}$'
       or jsonb_typeof(row->'direction') <> 'string'
       or row->>'direction' not in (
         'build_in_public', 'audience_pains', 'expertise',
         'product', 'cases_results', 'trends_opinions'
       )
       or jsonb_typeof(row->'rank') <> 'number'
       or (row->>'rank')::numeric <> trunc((row->>'rank')::numeric)
       or (row->>'rank')::integer not between 1 and 30
       or jsonb_typeof(row->'metrics_snapshot') <> 'object'
       or not private.valid_donor_post_media(row->'media')
       or jsonb_typeof(row->'post_text') <> 'string'
       or btrim(row->>'post_text') = ''
       or jsonb_typeof(row->'author') <> 'string'
       or btrim(row->>'author') = ''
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
  ) then
    raise exception 'invalid_donor_pool_row';
  end if;

  if (select count(distinct row->>'x_post_id') from jsonb_array_elements(p_rows) row) <> v_row_count then
    raise exception 'duplicate_donor_x_post_id';
  end if;

  if exists (
    select direction
      from unnest(array[
        'build_in_public', 'audience_pains', 'expertise',
        'product', 'cases_results', 'trends_opinions'
      ]) direction
      left join lateral (
        select
          count(*) row_count,
          count(distinct (row->>'rank')::integer) rank_count,
          min((row->>'rank')::integer) min_rank,
          max((row->>'rank')::integer) max_rank
          from jsonb_array_elements(p_rows) row
         where row->>'direction' = direction
      ) counts on true
     where counts.row_count > 30
        or counts.rank_count <> counts.row_count
        or (counts.row_count > 0 and (counts.min_rank <> 1 or counts.max_rank <> counts.row_count))
  ) then
    raise exception 'invalid_donor_direction_ranks';
  end if;

  update public.donor_post_pool
     set eligible = false,
         deactivated_at = coalesce(deactivated_at, clock_timestamp())
   where eligible;

  insert into public.donor_post_pool (
    x_post_id, direction, rank, metrics_snapshot, media, post_text, author, author_username,
    author_name, author_avatar_url, author_verified, post_url, posted_at, eligible, deactivated_at
  )
  select
    row->>'x_post_id',
    row->>'direction',
    (row->>'rank')::integer,
    row->'metrics_snapshot',
    row->'media',
    row->>'post_text',
    row->>'author',
    row->>'author_username',
    row->>'author_name',
    row->>'author_avatar_url',
    (row->>'author_verified')::boolean,
    row->>'post_url',
    (row->>'posted_at')::timestamptz,
    true,
    null
  from jsonb_array_elements(p_rows) row
  on conflict (x_post_id) do update
    set direction = excluded.direction,
        rank = excluded.rank,
        metrics_snapshot = excluded.metrics_snapshot,
        media = excluded.media,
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

revoke all on function public.replace_donor_post_pool(jsonb) from public, anon, authenticated;
grant execute on function private.valid_donor_post_media(jsonb) to service_role;
grant execute on function public.replace_donor_post_pool(jsonb) to service_role;

commit;
