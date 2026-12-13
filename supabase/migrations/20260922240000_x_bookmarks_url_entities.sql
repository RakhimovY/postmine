
alter table public.x_bookmarks
  add column if not exists url_entities jsonb;

create or replace function public.upsert_x_bookmarks(
  p_workspace_id uuid,
  p_user_id uuid,
  p_items jsonb
) returns table (inserted integer, updated integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item jsonb;
  v_index bigint;
  v_batch_seen_at timestamptz := clock_timestamp();
begin
  if not exists (
    select 1
      from public.workspaces w
     where w.id = p_workspace_id
       and w.owner_id = p_user_id
  ) then
    raise exception using errcode = '42501', message = 'x_bookmarks_owner_required';
  end if;

  if coalesce((select auth.role()), '') <> 'service_role'
     and p_user_id is distinct from (select auth.uid())
  then
    raise exception using errcode = '42501', message = 'x_bookmarks_user_mismatch';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception using errcode = '22023', message = 'invalid x_bookmark item at index 0';
  end if;

  for v_item, v_index in
    select item.value, item.ordinality
      from jsonb_array_elements(p_items) with ordinality as item(value, ordinality)
  loop
    if jsonb_typeof(v_item) is distinct from 'object'
       or jsonb_typeof(v_item->'x_post_id') is distinct from 'string'
       or jsonb_typeof(v_item->'author_id') is distinct from 'string'
       or jsonb_typeof(v_item->'author_username') is distinct from 'string'
       or jsonb_typeof(v_item->'author_name') is distinct from 'string'
       or jsonb_typeof(v_item->'text') is distinct from 'string'
       or jsonb_typeof(v_item->'post_url') is distinct from 'string'
       or jsonb_typeof(v_item->'posted_at') is distinct from 'string'
       or (v_item ? 'author_avatar_url' and jsonb_typeof(v_item->'author_avatar_url') not in ('string', 'null'))
       or (v_item ? 'author_verified' and jsonb_typeof(v_item->'author_verified') <> 'boolean')
       or (v_item ? 'media' and jsonb_typeof(v_item->'media') <> 'array')
       or (v_item ? 'url_entities' and jsonb_typeof(v_item->'url_entities') not in ('array', 'null'))
       or (v_item ? 'metrics' and jsonb_typeof(v_item->'metrics') <> 'object')
       or (v_item ? 'lang' and jsonb_typeof(v_item->'lang') not in ('string', 'null'))
    then
      raise exception using errcode = '22023', message = format('invalid x_bookmark item at index %s', v_index);
    end if;

    begin
      perform (v_item->>'posted_at')::timestamptz;
    exception when others then
      raise exception using errcode = '22023', message = format('invalid x_bookmark item at index %s', v_index);
    end;
  end loop;

  return query
  with parsed as (
    select item.value,
           item.ordinality,
           item.value->>'x_post_id' as x_post_id
      from jsonb_array_elements(p_items) with ordinality as item(value, ordinality)
  ), deduplicated as (
    select distinct on (parsed.x_post_id) parsed.value, parsed.ordinality
      from parsed
     order by parsed.x_post_id, parsed.ordinality desc
  ), changed as (
    insert into public.x_bookmarks as bookmark (
      workspace_id,
      user_id,
      x_post_id,
      author_id,
      author_username,
      author_name,
      author_avatar_url,
      author_verified,
      text,
      url_entities,
      post_url,
      media,
      metrics,
      lang,
      posted_at,
      first_seen_at
    )
    select p_workspace_id,
           p_user_id,
           item.value->>'x_post_id',
           item.value->>'author_id',
           item.value->>'author_username',
           item.value->>'author_name',
           item.value->>'author_avatar_url',
           coalesce((item.value->>'author_verified')::boolean, false),
           item.value->>'text',
           case when jsonb_typeof(item.value->'url_entities') = 'array'
                then item.value->'url_entities'
                else null
           end,
           item.value->>'post_url',
           coalesce(item.value->'media', '[]'::jsonb),
           coalesce(item.value->'metrics', '{}'::jsonb),
           item.value->>'lang',
           (item.value->>'posted_at')::timestamptz,
           v_batch_seen_at - (item.ordinality * interval '1 millisecond')
      from deduplicated item
    on conflict (workspace_id, user_id, x_post_id) do update
      set author_id = excluded.author_id,
          author_username = excluded.author_username,
          author_name = excluded.author_name,
          author_avatar_url = excluded.author_avatar_url,
          author_verified = excluded.author_verified,
          text = excluded.text,
          url_entities = excluded.url_entities,
          media = excluded.media,
          metrics = excluded.metrics,
          last_seen_at = now(),
          updated_at = now()
    returning (xmax = 0) as was_inserted
  )
  select count(*) filter (where changed.was_inserted)::integer,
         count(*) filter (where not changed.was_inserted)::integer
    from changed;
end;
$$;

create or replace function public.list_x_bookmarks(
  p_workspace_id uuid,
  p_user_id uuid,
  p_cursor_first_seen_at timestamptz default null,
  p_cursor_posted_at timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 20
) returns setof public.x_bookmarks
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 20), 20));
begin
  if not exists (
    select 1
      from public.workspaces w
     where w.id = p_workspace_id
       and w.owner_id = p_user_id
  ) then
    raise exception using errcode = '42501', message = 'x_bookmarks_owner_required';
  end if;

  if coalesce((select auth.role()), '') <> 'service_role'
     and p_user_id is distinct from (select auth.uid())
  then
    raise exception using errcode = '42501', message = 'x_bookmarks_user_mismatch';
  end if;

  return query
  select bookmark.*
    from public.x_bookmarks bookmark
   where bookmark.workspace_id = p_workspace_id
     and bookmark.user_id = p_user_id
     and (bookmark.url_entities is not null or bookmark.text !~ '^https://t\.co/\S+$')
     and (
       (p_cursor_first_seen_at is null and p_cursor_posted_at is null and p_cursor_id is null)
       or (bookmark.first_seen_at, bookmark.posted_at, bookmark.id)
          < (p_cursor_first_seen_at, p_cursor_posted_at, p_cursor_id)
     )
   order by bookmark.first_seen_at desc, bookmark.posted_at desc, bookmark.id desc
   limit v_limit;
end;
$$;

revoke all on function public.upsert_x_bookmarks(uuid, uuid, jsonb) from public, anon;
grant execute on function public.upsert_x_bookmarks(uuid, uuid, jsonb) to authenticated, service_role;
revoke all on function public.list_x_bookmarks(uuid, uuid, timestamptz, timestamptz, uuid, integer) from public, anon;
grant execute on function public.list_x_bookmarks(uuid, uuid, timestamptz, timestamptz, uuid, integer) to authenticated, service_role;
