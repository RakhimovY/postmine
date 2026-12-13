
alter table public.projects
  add column if not exists opportunity_source_states jsonb;

create or replace function private.is_valid_opportunity_source_states(p_states jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_states is null or jsonb_typeof(p_states) <> 'object' then false
    else not exists (
      select 1
        from jsonb_each(p_states) as source_state(source, state)
       where source not in ('x', 'reddit', 'hn', 'threads')
          or case
               when jsonb_typeof(state) <> 'object' then true
               else
                 exists (
                   select 1
                     from jsonb_object_keys(state) as field(name)
                    where name not in ('status', 'zeroReason')
                 )
                 or jsonb_typeof(state -> 'status') is distinct from 'string'
                 or not case state ->> 'status'
                   when 'completed' then
                     not (state ? 'zeroReason')
                     or (
                       jsonb_typeof(state -> 'zeroReason') = 'string'
                       and state ->> 'zeroReason' = 'no_signal'
                     )
                   when 'skipped' then
                     state ? 'zeroReason'
                     and jsonb_typeof(state -> 'zeroReason') = 'string'
                     and state ->> 'zeroReason' in ('language_unsupported', 'region_unsupported')
                   when 'degraded' then
                     state ? 'zeroReason'
                     and jsonb_typeof(state -> 'zeroReason') = 'string'
                     and state ->> 'zeroReason' in ('provider_error', 'classifier_error')
                   else false
                 end
             end
    )
  end;
$$;

revoke execute on function private.is_valid_opportunity_source_states(jsonb)
  from public, anon, authenticated;
grant execute on function private.is_valid_opportunity_source_states(jsonb)
  to service_role;

alter table public.projects
  drop constraint if exists projects_opportunity_source_states_object;
alter table public.projects
  drop constraint if exists projects_opportunity_source_states_valid;
alter table public.projects
  add constraint projects_opportunity_source_states_valid
  check (
    opportunity_source_states is null
    or private.is_valid_opportunity_source_states(opportunity_source_states)
  );

create or replace function public.merge_project_opportunity_state(
  p_project_id uuid,
  p_last_opportunity_find_at timestamptz,
  p_last_opportunity_find_top_n smallint,
  p_opportunity_source_states jsonb
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_valid_opportunity_source_states(p_opportunity_source_states) then
    raise exception 'p_opportunity_source_states has an invalid source-state shape';
  end if;

  update public.projects
     set last_opportunity_find_at = coalesce(
           p_last_opportunity_find_at,
           last_opportunity_find_at
         ),
         last_opportunity_find_top_n = coalesce(
           p_last_opportunity_find_top_n,
           last_opportunity_find_top_n
         ),
         opportunity_source_states = coalesce(
           opportunity_source_states,
           '{}'::jsonb
         ) || p_opportunity_source_states
   where id = p_project_id;

  return found;
end;
$$;

revoke execute on function public.merge_project_opportunity_state(
  uuid,
  timestamptz,
  smallint,
  jsonb
) from public, anon, authenticated;
grant execute on function public.merge_project_opportunity_state(
  uuid,
  timestamptz,
  smallint,
  jsonb
) to service_role;
