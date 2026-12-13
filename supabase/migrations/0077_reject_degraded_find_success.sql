
create or replace function private.valid_opportunity_find_outcomes(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    jsonb_typeof(p_value) = 'object'
    and (
      select array_agg(key order by key)
        from jsonb_object_keys(p_value) keys(key)
    ) = array['hn', 'reddit', 'threads', 'x']
    and not exists (
      select 1
        from jsonb_each(p_value) entry
       where jsonb_typeof(entry.value) is distinct from 'object'
          or coalesce(entry.value ->> 'status', '') not in ('success', 'failed', 'skipped')
          or jsonb_typeof(entry.value -> 'itemIds') is distinct from 'array'
          or jsonb_typeof(entry.value -> 'presentation') is distinct from 'object'
          or entry.value -> 'presentation' ->> 'source' is distinct from entry.key
          or coalesce(entry.value -> 'presentation' ->> 'status', '')
            not in ('pending', 'completed', 'skipped', 'degraded')
          or (
            entry.value ->> 'status' = 'success'
            and entry.value -> 'presentation' ->> 'status' = 'degraded'
          )
          or exists (
            select 1
              from jsonb_array_elements(entry.value -> 'itemIds') item(value)
             where jsonb_typeof(item.value) <> 'string'
                or item.value #>> '{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          )
          or (
            select count(*)
              from jsonb_array_elements_text(entry.value -> 'itemIds') item(value)
          ) <> (
            select count(distinct value)
              from jsonb_array_elements_text(entry.value -> 'itemIds') item(value)
          )
          or (
            entry.value ->> 'status' <> 'success'
            and jsonb_array_length(entry.value -> 'itemIds') <> 0
          )
    ),
    false
  );
$$;

revoke all on function private.valid_opportunity_find_outcomes(jsonb)
  from public, anon, authenticated;
