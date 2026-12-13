alter table public.project_profiles
  add column if not exists onboarding jsonb not null default '{}'::jsonb;

update public.project_profiles
set onboarding = onboarding || jsonb_build_object(
  'completed', true,
  'completed_at', coalesce(parsed_at, clock_timestamp())
)
where parsed_at is not null
  and nullif(btrim(one_liner), '') is not null
  and coalesce((onboarding->>'completed')::boolean, false) is false;

create or replace function public.patch_project_profile_with_markers(
  p_project_id uuid, p_workspace_id uuid, p_patch jsonb, p_edited_fields text[]
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from projects
    where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  update project_profiles set
    one_liner = case when p_patch ? 'one_liner' then p_patch->>'one_liner' else one_liner end,
    icp = case when p_patch ? 'icp' then p_patch->>'icp' else icp end,
    value_prop = case when p_patch ? 'value_prop' then p_patch->>'value_prop' else value_prop end,
    category = case when p_patch ? 'category' then p_patch->>'category' else category end,
    niche_slugs = case when p_patch ? 'niche_slugs'
      then array(select jsonb_array_elements_text(p_patch->'niche_slugs')) else niche_slugs end,
    description = case when p_patch ? 'description' then p_patch->>'description' else description end,
    pain_terms = case when p_patch ? 'pain_terms' then array(select jsonb_array_elements_text(p_patch->'pain_terms')) else pain_terms end,
    socials = coalesce(socials, '{}'::jsonb) || coalesce(p_patch->'socials', '{}'::jsonb),
    user_edited_fields = array(select distinct unnest(user_edited_fields || p_edited_fields) order by 1),
    parsed_at = clock_timestamp()
  where project_id = p_project_id and workspace_id = p_workspace_id;
end $$;

revoke all on function public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[]) to service_role;

create or replace function public.complete_project_onboarding(
  p_project_id uuid, p_workspace_id uuid, p_github text
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from projects
    where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  insert into project_profiles (project_id, workspace_id, socials, onboarding)
  values (
    p_project_id,
    p_workspace_id,
    case when p_github is null then '{}'::jsonb else jsonb_build_object('github', p_github) end,
    jsonb_build_object('completed', true, 'completed_at', clock_timestamp())
  )
  on conflict (project_id) do update set
    socials = coalesce(project_profiles.socials, '{}'::jsonb) || excluded.socials,
    onboarding = coalesce(project_profiles.onboarding, '{}'::jsonb) || excluded.onboarding;
end $$;

revoke all on function public.complete_project_onboarding(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.complete_project_onboarding(uuid, uuid, text) to service_role;
