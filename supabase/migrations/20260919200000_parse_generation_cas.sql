
alter table projects add column if not exists parse_generation bigint not null default 0;

drop function if exists public.claim_project_parse(uuid, uuid, text, text, text, integer);
create function public.claim_project_parse(
  p_project_id uuid, p_workspace_id uuid, p_source_key text, p_url text,
  p_source_mode text, p_lease_seconds integer
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare current_job parse_jobs%rowtype;
declare new_id uuid;
declare generation bigint;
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

  update projects set parse_generation = parse_generation + 1
    where id = p_project_id and workspace_id = p_workspace_id
    returning parse_generation into generation;

  return jsonb_build_object('job_id', new_id, 'status', 'running', 'claimed', true, 'parse_generation', generation);
end $$;

revoke all on function public.claim_project_parse(uuid, uuid, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.claim_project_parse(uuid, uuid, text, text, text, integer) to service_role;

drop function if exists public.merge_parsed_project_profile(uuid, uuid, jsonb, text, text);
create function public.merge_parsed_project_profile(
  p_project_id uuid, p_workspace_id uuid, p_profile jsonb, p_model text, p_raw_excerpt text,
  p_parse_generation bigint
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  protected text[];
  writes jsonb := '[]'::jsonb;
  result jsonb;
  field text;
  value text;
  project_source text;
  current_generation bigint;
  current_fact_id uuid;
  current_fact_source_kind text;
  current_fact_authority text;
begin
  select p.url, p.parse_generation into project_source, current_generation from projects p
    where p.id = p_project_id and p.workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  if p_parse_generation < current_generation then
    return jsonb_build_object('outcome', 'no_change', 'code', 'stale_parse_generation',
      'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
  end if;

  select coalesce(profile.user_edited_fields, '{}') into protected
    from project_profiles profile where profile.project_id = p_project_id and profile.workspace_id = p_workspace_id;
  protected := coalesce(protected, '{}');

  foreach field in array array['one_liner', 'value_prop', 'icp', 'description'] loop
    current_fact_id := null;
    current_fact_source_kind := null;
    current_fact_authority := null;
    select f.id, f.source_kind, f.write_authority
      into current_fact_id, current_fact_source_kind, current_fact_authority
    from project_facts f
    where f.project_id = p_project_id and f.workspace_id = p_workspace_id
      and f.subject_key = 'profile.' || field and f.status = 'active';

    if field = any(protected) or (
      current_fact_id is not null and (
        current_fact_source_kind <> 'site'
        or coalesce(current_fact_authority, 'site_parser') <> 'site_parser'
      )
    ) then
      continue;
    end if;

    value := coalesce(p_profile->>field, '');
    writes := writes || jsonb_build_array(jsonb_build_object(
      'action', case when btrim(value) = '' then 'retract' else 'upsert' end,
      'subject_key', 'profile.' || field, 'kind', 'product_fact', 'value', value,
      'volatility', 'slow', 'source_kind', 'site', 'source_ref', project_source,
      'evidence_quote', value, 'confidence', 1, 'observed_at', clock_timestamp(),
      'contains_third_party_pii', false, 'write_authority', 'site_parser', 'provenance', 'site_parser'
    ));
  end loop;
  result := jsonb_build_object(
    'outcome', 'no_change', 'code', 'no_change', 'written_count', 0,
    'unchanged_count', 0, 'facts', '[]'::jsonb
  );
  if jsonb_array_length(writes) > 0 then
    select public.write_project_facts(p_project_id, p_workspace_id, null, writes) into result;
    if result->>'outcome' = 'failed' then raise exception '%', result->>'code'; end if;
  end if;

  insert into project_profiles (project_id, workspace_id) values (p_project_id, p_workspace_id)
    on conflict (project_id) do nothing;
  update project_profiles set
    name = case when 'name' = any(protected) then project_profiles.name else p_profile->>'name' end,
    tagline = case when 'tagline' = any(protected) then project_profiles.tagline else p_profile->>'tagline' end,
    category = case when 'category' = any(protected) then project_profiles.category else p_profile->>'category' end,
    primary_search_evidence = p_profile->'primary_search_evidence',
    features = p_profile->'features', pricing = p_profile->'pricing', brand_voice = p_profile->'brand_voice',
    socials = case when 'socials' = any(protected) or exists (
      select 1 from unnest(protected) protected_field where protected_field like 'socials.%'
    ) then project_profiles.socials else p_profile->'socials' end,
    pain_terms = case when 'pain_terms' = any(protected) then project_profiles.pain_terms
      else array(select jsonb_array_elements_text(coalesce(p_profile->'pain_terms', '[]'))) end,
    competitor_names = array(select jsonb_array_elements_text(coalesce(p_profile->'competitor_names', '[]'))),
    niche_slugs = case when 'niche_slugs' = any(protected) then project_profiles.niche_slugs
      else array(select jsonb_array_elements_text(coalesce(p_profile->'niche_slugs', '[]'))) end,
    model = p_model, raw_excerpt = p_raw_excerpt, parsed_at = clock_timestamp()
  where project_id = p_project_id and workspace_id = p_workspace_id;
  return result;
end $$;

revoke all on function public.merge_parsed_project_profile(uuid, uuid, jsonb, text, text, bigint) from public, anon, authenticated;
grant execute on function public.merge_parsed_project_profile(uuid, uuid, jsonb, text, text, bigint) to service_role;
