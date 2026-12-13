alter table public.project_profiles add column context_custom_rules text;
alter table public.project_profiles add constraint project_profiles_context_custom_rules_check
  check (context_custom_rules is null or char_length(context_custom_rules) between 1 and 500);

create or replace function public.patch_project_profile_with_markers(
  p_project_id uuid,
  p_workspace_id uuid,
  p_patch jsonb,
  p_edited_fields text[],
  p_preserve_edited_niche_slugs boolean default false,
  p_about_me text default null,
  p_created_by uuid default null,
  p_profile_provenance text default 'profile_edit'
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  writes jsonb := '[]'::jsonb;
  result jsonb;
  field text;
  subject text;
  kind text;
  value text;
  existing_markers text[] := '{}';
  marker_fields text[] := '{}';
  has_active boolean;
  is_user_value boolean;
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;
  select coalesce(profile.user_edited_fields, '{}') into existing_markers
    from project_profiles profile
    where profile.project_id = p_project_id and profile.workspace_id = p_workspace_id
    for update;
  existing_markers := coalesce(existing_markers, '{}');
  marker_fields := array(
    select distinct edited_field
    from unnest(coalesce(p_edited_fields, '{}')) edited_field
    where not (
      edited_field = 'about_me'
      and nullif(btrim(coalesce(p_about_me, '')), '') is null
    )
    order by 1
  );
  foreach field in array array['one_liner', 'value_prop', 'icp', 'description'] loop
    select exists (
      select 1 from project_facts fact
      where fact.project_id = p_project_id and fact.workspace_id = p_workspace_id
        and fact.subject_key = 'profile.' || field and fact.status = 'active'
    ) into has_active;
    if p_patch ? field and (field = any(coalesce(p_edited_fields, '{}')) or not has_active) then
      subject := 'profile.' || field;
      kind := 'product_fact';
      value := coalesce(p_patch->>field, '');
      is_user_value := field = any(coalesce(p_edited_fields, '{}')) or field = any(existing_markers);
      writes := writes || jsonb_build_array(jsonb_build_object(
        'action', case when btrim(value) = '' then 'retract' else 'upsert' end,
        'subject_key', subject, 'kind', kind, 'value', value, 'volatility', 'slow',
        'source_kind', case when is_user_value then 'user' else 'site' end,
        'source_ref', case when is_user_value then 'profile_form' else 'legacy_backfill' end,
        'evidence_quote', value,
        'confidence', 1, 'observed_at', clock_timestamp(), 'contains_third_party_pii', false,
        'write_authority', case when is_user_value then 'profile_edit' else 'site_parser' end,
        'provenance', case when field = any(coalesce(p_edited_fields, '{}'))
          then p_profile_provenance else 'legacy_backfill' end
      ));
    end if;
  end loop;
  select exists (
    select 1 from project_facts fact
    where fact.project_id = p_project_id and fact.workspace_id = p_workspace_id
      and fact.subject_key = 'profile.about_me' and fact.status = 'active'
  ) into has_active;
  if p_about_me is not null and ('about_me' = any(coalesce(p_edited_fields, '{}')) or not has_active) then
    is_user_value := 'about_me' = any(coalesce(p_edited_fields, '{}')) or 'about_me' = any(existing_markers);
    writes := writes || jsonb_build_array(jsonb_build_object(
      'action', case when btrim(p_about_me) = '' then 'retract' else 'upsert' end,
      'subject_key', 'profile.about_me', 'kind', 'founder_experience', 'value', p_about_me,
      'volatility', 'permanent',
      'source_kind', case when is_user_value then 'user' else 'site' end,
      'source_ref', case when is_user_value then 'profile_form' else 'legacy_backfill' end,
      'evidence_quote', p_about_me, 'confidence', 1, 'observed_at', clock_timestamp(),
      'contains_third_party_pii', false,
      'write_authority', case when is_user_value then 'profile_edit' else 'site_parser' end,
      'provenance', case when 'about_me' = any(coalesce(p_edited_fields, '{}'))
        then p_profile_provenance else 'legacy_backfill' end
    ));
  end if;
  if jsonb_array_length(writes) > 0 then
    select public.write_project_facts(p_project_id, p_workspace_id, p_created_by, writes) into result;
    if result->>'outcome' = 'failed' then raise exception '%', result->>'code'; end if;
  end if;

  insert into project_profiles (project_id, workspace_id) values (p_project_id, p_workspace_id)
    on conflict (project_id) do nothing;
  update project_profiles set
    category = case when p_patch ? 'category' then p_patch->>'category' else category end,
    niche_slugs = case when p_patch ? 'niche_slugs' and not (p_preserve_edited_niche_slugs and 'niche_slugs' = any(user_edited_fields))
      then array(select jsonb_array_elements_text(p_patch->'niche_slugs')) else niche_slugs end,
    pain_terms = case when p_patch ? 'pain_terms' then array(select jsonb_array_elements_text(p_patch->'pain_terms')) else pain_terms end,
    find_keywords = case when p_patch ? 'find_keywords' then array(select jsonb_array_elements_text(p_patch->'find_keywords')) else find_keywords end,
    context_custom_rules = case when p_patch ? 'context_custom_rules'
      then nullif(btrim(p_patch->>'context_custom_rules'), '') else context_custom_rules end,
    socials = coalesce(socials, '{}'::jsonb) || coalesce(p_patch->'socials', '{}'::jsonb),
    user_edited_fields = array(select distinct unnest(coalesce(user_edited_fields, '{}') || marker_fields) order by 1)
  where project_id = p_project_id and workspace_id = p_workspace_id;
  return coalesce(result, jsonb_build_object(
    'outcome', 'no_change', 'code', 'no_change', 'written_count', 0,
    'unchanged_count', 0, 'facts', '[]'::jsonb
  ));
end $$;

revoke all on function public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[], boolean, text, uuid, text) from public, anon, authenticated;
grant execute on function public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[], boolean, text, uuid, text) to service_role;
