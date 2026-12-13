create or replace function public.swap_agents_feed_current_post(
  p_workspace_id uuid,
  p_project_id uuid,
  p_previous_id uuid,
  p_platform text,
  p_direction text,
  p_content text,
  p_content_hash text,
  p_angle text,
  p_score numeric,
  p_locale text,
  p_next_at timestamptz,
  p_slot_index integer
)
returns setof public.agents_feed
language plpgsql
set search_path = ''
as $$
begin
  if p_previous_id is not null then
    update public.agents_feed
    set status = 'dismissed'
    where id = p_previous_id
      and workspace_id = p_workspace_id
      and project_id = p_project_id
      and type = 'post'
      and status = 'current';

    if not found then
      raise exception 'previous current post is unavailable' using errcode = 'P0002';
    end if;
  end if;

  return query
  insert into public.agents_feed (
    workspace_id,
    project_id,
    platform,
    direction,
    type,
    content,
    content_hash,
    angle,
    score,
    status,
    locale,
    next_at,
    slot_index
  ) values (
    p_workspace_id,
    p_project_id,
    p_platform,
    p_direction,
    'post',
    p_content,
    p_content_hash,
    p_angle,
    p_score,
    'current',
    p_locale,
    p_next_at,
    p_slot_index
  )
  returning *;
end;
$$;

revoke all on function public.swap_agents_feed_current_post(
  uuid, uuid, uuid, text, text, text, text, text, numeric, text, timestamptz, integer
) from public, anon, authenticated;

grant execute on function public.swap_agents_feed_current_post(
  uuid, uuid, uuid, text, text, text, text, text, numeric, text, timestamptz, integer
) to service_role;
