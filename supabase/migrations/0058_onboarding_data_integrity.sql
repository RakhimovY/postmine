drop function if exists public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[], boolean);
drop function if exists public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[], boolean, text);
create function public.patch_project_profile_with_markers(
  p_project_id uuid,
  p_workspace_id uuid,
  p_patch jsonb,
  p_edited_fields text[],
  p_preserve_edited_niche_slugs boolean default false,
  p_about_me text default null
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  update project_profiles set
    one_liner = case when p_patch ? 'one_liner' then p_patch->>'one_liner' else one_liner end,
    icp = case when p_patch ? 'icp' then p_patch->>'icp' else icp end,
    value_prop = case when p_patch ? 'value_prop' then p_patch->>'value_prop' else value_prop end,
    category = case when p_patch ? 'category' then p_patch->>'category' else category end,
    niche_slugs = case when p_patch ? 'niche_slugs' and not (p_preserve_edited_niche_slugs and 'niche_slugs' = any(user_edited_fields))
      then array(select jsonb_array_elements_text(p_patch->'niche_slugs')) else niche_slugs end,
    description = case when p_patch ? 'description' then p_patch->>'description' else description end,
    pain_terms = case when p_patch ? 'pain_terms' then array(select jsonb_array_elements_text(p_patch->'pain_terms')) else pain_terms end,
    socials = coalesce(socials, '{}'::jsonb) || coalesce(p_patch->'socials', '{}'::jsonb),
    onboarding = case when p_about_me is null then onboarding else jsonb_set(
      coalesce(onboarding, '{}'::jsonb), '{about_me}', to_jsonb(p_about_me), true
    ) end,
    user_edited_fields = array(select distinct unnest(coalesce(user_edited_fields, '{}') || p_edited_fields) order by 1)
  where project_id = p_project_id and workspace_id = p_workspace_id;
end $$;

revoke all on function public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[], boolean, text) from public, anon, authenticated;
grant execute on function public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[], boolean, text) to service_role;

create or replace function public.merge_parsed_project_profile(
  p_project_id uuid, p_workspace_id uuid, p_profile jsonb, p_model text, p_raw_excerpt text
) returns void
language plpgsql security definer set search_path = public as $$
declare protected text[];
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;
  select coalesce(user_edited_fields, '{}') into protected
    from project_profiles where project_id = p_project_id and workspace_id = p_workspace_id;

  insert into project_profiles (
    project_id, workspace_id, name, tagline, one_liner, description, category, icp,
    value_prop, primary_search_evidence, features, pricing, brand_voice, socials,
    pain_terms, competitor_names, niche_slugs, model, raw_excerpt, parsed_at
  ) values (
    p_project_id, p_workspace_id, p_profile->>'name', p_profile->>'tagline', p_profile->>'one_liner',
    p_profile->>'description', p_profile->>'category', p_profile->>'icp', p_profile->>'value_prop',
    p_profile->'primary_search_evidence', p_profile->'features', p_profile->'pricing',
    p_profile->'brand_voice', p_profile->'socials',
    array(select jsonb_array_elements_text(coalesce(p_profile->'pain_terms', '[]'))),
    array(select jsonb_array_elements_text(coalesce(p_profile->'competitor_names', '[]'))),
    array(select jsonb_array_elements_text(coalesce(p_profile->'niche_slugs', '[]'))),
    p_model, p_raw_excerpt, clock_timestamp()
  ) on conflict (project_id) do update set
    name = case when 'name' = any(protected) then project_profiles.name else excluded.name end,
    tagline = case when 'tagline' = any(protected) then project_profiles.tagline else excluded.tagline end,
    one_liner = case when 'one_liner' = any(protected) then project_profiles.one_liner else excluded.one_liner end,
    description = case when 'description' = any(protected) then project_profiles.description else excluded.description end,
    category = case when 'category' = any(protected) then project_profiles.category else excluded.category end,
    icp = case when 'icp' = any(protected) then project_profiles.icp else excluded.icp end,
    value_prop = case when 'value_prop' = any(protected) then project_profiles.value_prop else excluded.value_prop end,
    primary_search_evidence = excluded.primary_search_evidence,
    features = excluded.features, pricing = excluded.pricing, brand_voice = excluded.brand_voice,
    socials = case when 'socials' = any(protected) or exists (
      select 1 from unnest(protected) field where field like 'socials.%'
    ) then project_profiles.socials else excluded.socials end,
    pain_terms = case when 'pain_terms' = any(protected) then project_profiles.pain_terms else excluded.pain_terms end,
    competitor_names = excluded.competitor_names,
    niche_slugs = case when 'niche_slugs' = any(protected) then project_profiles.niche_slugs else excluded.niche_slugs end,
    model = excluded.model, raw_excerpt = excluded.raw_excerpt, parsed_at = excluded.parsed_at;
end $$;

revoke all on function public.merge_parsed_project_profile(uuid, uuid, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.merge_parsed_project_profile(uuid, uuid, jsonb, text, text) to service_role;

create or replace function public.finish_project_onboarding(
  p_project_id uuid, p_workspace_id uuid, p_patch jsonb, p_edited_fields text[],
  p_about_me text, p_github text
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  insert into project_profiles (project_id, workspace_id, one_liner, icp, value_prop, pain_terms, niche_slugs, socials, onboarding, user_edited_fields)
  values (
    p_project_id, p_workspace_id, p_patch->>'one_liner', p_patch->>'icp', p_patch->>'value_prop',
    array(select jsonb_array_elements_text(p_patch->'pain_terms')),
    array(select jsonb_array_elements_text(p_patch->'niche_slugs')),
    case when p_github is null then '{}'::jsonb else jsonb_build_object('github', p_github) end,
    jsonb_build_object('completed', true, 'completed_at', clock_timestamp(), 'about_me', p_about_me),
    p_edited_fields
  ) on conflict (project_id) do update set
    one_liner = excluded.one_liner, icp = excluded.icp, value_prop = excluded.value_prop,
    pain_terms = excluded.pain_terms, niche_slugs = excluded.niche_slugs,
    socials = coalesce(project_profiles.socials, '{}'::jsonb) || excluded.socials,
    onboarding = coalesce(project_profiles.onboarding, '{}'::jsonb) || excluded.onboarding,
    user_edited_fields = array(select distinct unnest(coalesce(project_profiles.user_edited_fields, '{}') || excluded.user_edited_fields) order by 1);
end $$;

revoke all on function public.finish_project_onboarding(uuid, uuid, jsonb, text[], text, text) from public, anon, authenticated;
grant execute on function public.finish_project_onboarding(uuid, uuid, jsonb, text[], text, text) to service_role;

drop function if exists public.claim_onboarding_niche_preselection(uuid, uuid, text);
drop function if exists public.claim_onboarding_niche_preselection(uuid, uuid, text, integer);
create function public.claim_onboarding_niche_preselection(
  p_project_id uuid, p_workspace_id uuid, p_source_key text, p_lease_seconds integer
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare current_state jsonb;
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;
  select onboarding->'niche_preselection' into current_state from project_profiles
    where project_id = p_project_id and workspace_id = p_workspace_id for update;
  if current_state->>'source_key' = p_source_key
    and current_state->>'status' = 'succeeded' then
    return current_state || jsonb_build_object('claimed', false);
  end if;
  if current_state->>'source_key' = p_source_key
    and current_state->>'status' = 'running'
    and (current_state->>'updated_at')::timestamptz > clock_timestamp() - make_interval(secs => p_lease_seconds) then
    return current_state || jsonb_build_object('claimed', false);
  end if;
  current_state := jsonb_build_object(
    'source_key', p_source_key, 'status', 'running', 'slugs', '[]'::jsonb,
    'updated_at', clock_timestamp(), 'claimed', true
  );
  update project_profiles set onboarding = jsonb_set(
    coalesce(onboarding, '{}'::jsonb), '{niche_preselection}', current_state - 'claimed', true
  ) where project_id = p_project_id and workspace_id = p_workspace_id;
  return current_state;
end $$;

create or replace function public.complete_onboarding_niche_preselection(
  p_project_id uuid, p_workspace_id uuid, p_source_key text, p_status text, p_slugs text[]
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_status not in ('succeeded', 'failed') then raise exception 'invalid_status'; end if;
  update project_profiles set onboarding = jsonb_set(
    coalesce(onboarding, '{}'::jsonb), '{niche_preselection}', jsonb_build_object(
      'source_key', p_source_key, 'status', p_status, 'slugs', to_jsonb(p_slugs),
      'updated_at', clock_timestamp()
    ), true
  ) where project_id = p_project_id and workspace_id = p_workspace_id
    and onboarding->'niche_preselection'->>'source_key' = p_source_key;
end $$;

create or replace function public.heartbeat_onboarding_niche_preselection(
  p_project_id uuid, p_workspace_id uuid, p_source_key text
) returns void
language plpgsql security definer set search_path = public as $$
begin
  update project_profiles set onboarding = jsonb_set(
    onboarding, '{niche_preselection,updated_at}', to_jsonb(clock_timestamp()), false
  ) where project_id = p_project_id and workspace_id = p_workspace_id
    and onboarding->'niche_preselection'->>'source_key' = p_source_key
    and onboarding->'niche_preselection'->>'status' = 'running';
end $$;

revoke all on function public.claim_onboarding_niche_preselection(uuid, uuid, text, integer) from public, anon, authenticated;
revoke all on function public.complete_onboarding_niche_preselection(uuid, uuid, text, text, text[]) from public, anon, authenticated;
revoke all on function public.heartbeat_onboarding_niche_preselection(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.claim_onboarding_niche_preselection(uuid, uuid, text, integer) to service_role;
grant execute on function public.complete_onboarding_niche_preselection(uuid, uuid, text, text, text[]) to service_role;
grant execute on function public.heartbeat_onboarding_niche_preselection(uuid, uuid, text) to service_role;

drop function if exists public.complete_project_onboarding(uuid, uuid, text);

alter table public.parse_jobs add column if not exists source_key text;
alter table public.parse_jobs add column if not exists source_mode text not null default 'live';
create index if not exists parse_jobs_project_source on public.parse_jobs(project_id, source_key, created_at desc);

drop function if exists public.claim_project_parse(uuid, uuid, text, text, integer);
drop function if exists public.claim_project_parse(uuid, uuid, text, text, text, integer);
create function public.claim_project_parse(
  p_project_id uuid, p_workspace_id uuid, p_source_key text, p_url text,
  p_source_mode text, p_lease_seconds integer
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare current_job parse_jobs%rowtype;
declare new_id uuid;
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  select * into current_job from parse_jobs
    where project_id = p_project_id and workspace_id = p_workspace_id and source_key = p_source_key
    order by created_at desc limit 1;
  if found and current_job.status = 'done' then
    return jsonb_build_object('job_id', current_job.id, 'status', current_job.status, 'claimed', false);
  end if;
  if found and current_job.status in ('queued', 'running')
    and current_job.updated_at > clock_timestamp() - make_interval(secs => p_lease_seconds) then
    return jsonb_build_object('job_id', current_job.id, 'status', current_job.status, 'claimed', false);
  end if;

  insert into parse_jobs(workspace_id, project_id, url, source_key, source_mode, status, stages)
    values (p_workspace_id, p_project_id, p_url, p_source_key, p_source_mode, 'running', '[]'::jsonb)
    returning id into new_id;
  return jsonb_build_object('job_id', new_id, 'status', 'running', 'claimed', true);
end $$;

revoke all on function public.claim_project_parse(uuid, uuid, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.claim_project_parse(uuid, uuid, text, text, text, integer) to service_role;
