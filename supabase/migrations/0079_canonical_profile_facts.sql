
alter table public.project_facts
  add column if not exists display_qualifier text,
  add column if not exists write_authority text,
  add column if not exists provenance text;

alter table public.project_facts drop constraint if exists project_facts_display_qualifier_check;
alter table public.project_facts add constraint project_facts_display_qualifier_check check (
  display_qualifier is null or (
    char_length(display_qualifier) between 1 and 80
    and display_qualifier = normalize(display_qualifier, NFKC)
    and display_qualifier !~ '[[:cntrl:]]'
  )
);
alter table public.project_facts drop constraint if exists project_facts_write_authority_check;
alter table public.project_facts add constraint project_facts_write_authority_check check (
  write_authority is null or write_authority in (
    'chat_correction', 'profile_edit', 'site_parser', 'github', 'user_extraction', 'analytics'
  )
);
alter table public.project_facts drop constraint if exists project_facts_provenance_check;
alter table public.project_facts add constraint project_facts_provenance_check check (
  provenance is null or provenance in (
    'chat_correction', 'profile_edit', 'onboarding', 'site_parser', 'github',
    'legacy_backfill', 'user_extraction', 'client_confirmation', 'analytics'
  )
);

create or replace function public.write_project_facts(
  p_project_id uuid,
  p_workspace_id uuid,
  p_created_by uuid,
  p_writes jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  item jsonb;
  item_action text;
  item_subject text;
  item_kind text;
  item_authority text;
  item_source_kind text;
  item_source_ref text;
  item_value text;
  item_qualifier text;
  current_id uuid;
  current_kind text;
  current_value text;
  current_volatility text;
  current_source_kind text;
  current_source_ref text;
  current_evidence text;
  current_qualifier text;
  current_authority text;
  current_provenance text;
  current_pii boolean;
  expected_id uuid;
  expected_row public.project_facts%rowtype;
  active_count integer;
  new_subject_count integer := 0;
  written_count integer := 0;
  unchanged_count integer := 0;
  subject_keys text[] := '{}';
  unchanged_subjects text[] := '{}';
  facts_json jsonb := '[]'::jsonb;
  incoming_rank integer;
  current_rank integer;
begin
  perform 1 from projects
    where id = p_project_id and workspace_id = p_workspace_id
    for update;
  if not found then
    return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
  end if;
  if p_created_by is not null and not exists (
    select 1 from workspaces where id = p_workspace_id and owner_id = p_created_by
  ) then
    return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
  end if;

  if jsonb_typeof(p_writes) is distinct from 'array' or jsonb_array_length(p_writes) > 500 then
    return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_writes) value
    where jsonb_typeof(value) <> 'object'
  ) or exists (
    select 1 from jsonb_array_elements(p_writes) value
    group by value->>'subject_key'
    having count(*) > 1
  ) then
    return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
  end if;

  for item in select value from jsonb_array_elements(p_writes) loop
    item_action := coalesce(item->>'action', 'upsert');
    item_subject := item->>'subject_key';
    item_kind := item->>'kind';
    item_authority := item->>'write_authority';
    item_source_kind := item->>'source_kind';
    item_source_ref := item->>'source_ref';
    item_value := item->>'value';
    item_qualifier := nullif(btrim(item->>'display_qualifier'), '');
    subject_keys := array_append(subject_keys, item_subject);

    if item_action not in ('upsert', 'retract')
      or coalesce(btrim(item_subject), '') = ''
      or item_kind not in ('product_fact', 'founder_experience', 'client_story', 'metric_result')
      or item_authority not in ('chat_correction', 'profile_edit', 'site_parser', 'github', 'user_extraction', 'analytics')
      or item_source_kind not in ('site', 'github', 'user', 'analytics', 'x', 'reddit')
      or item->>'provenance' not in ('chat_correction', 'profile_edit', 'onboarding', 'site_parser', 'github', 'legacy_backfill', 'user_extraction', 'client_confirmation', 'analytics')
      or item->>'volatility' not in ('permanent', 'slow', 'volatile', 'event')
      or coalesce((item->>'confidence')::double precision, -1) < 0
      or coalesce((item->>'confidence')::double precision, 2) > 1
      or (item_action = 'upsert' and (coalesce(btrim(item_value), '') = '' or coalesce(btrim(item->>'evidence_quote'), '') = ''))
      or (item_qualifier is not null and (
        char_length(item_qualifier) > 80
        or item_qualifier <> normalize(item_qualifier, NFKC)
        or item_qualifier ~ '[[:cntrl:]]'
      ))
    then
      return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
    end if;

    if item_subject like 'profile.%' and item_subject not in (
      'profile.one_liner', 'profile.value_prop', 'profile.icp', 'profile.description', 'profile.about_me'
    ) then
      return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
    end if;
    if item_subject in ('profile.one_liner', 'profile.value_prop', 'profile.icp', 'profile.description')
      and item_kind <> 'product_fact' then
      return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
    end if;
    if item_subject = 'profile.about_me' and item_kind <> 'founder_experience' then
      return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
    end if;

    if (item_subject like 'user.product.%' and item_kind <> 'product_fact')
      or (item_subject like 'user.founder.%' and item_kind <> 'founder_experience')
      or (item_subject like 'user.client.%' and item_kind <> 'client_story')
      or (item_subject like 'user.metric.%' and item_kind <> 'metric_result')
    then
      return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
    end if;

    if item_subject like 'user.%' and not (
      item_subject in ('user.product.pricing', 'user.founder.preference', 'user.metric.current')
      or item_subject ~ '^user\.product\.(feature|update)\.[a-z0-9_-]{1,128}\.[0-2]$'
      or item_subject ~ '^user\.founder\.(experience|lesson)\.[a-z0-9_-]{1,128}\.[0-2]$'
      or item_subject ~ '^user\.client\.(story|outcome)\.[a-z0-9_-]{1,128}\.[0-2]$'
      or item_subject ~ '^user\.metric\.result\.[a-z0-9_-]{1,128}\.[0-2]$'
    ) then
      return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
    end if;

    current_id := null;
    select f.id, f.kind, f.value, f.volatility, f.source_kind, f.source_ref,
      f.evidence_quote, f.display_qualifier, f.write_authority, f.provenance, f.contains_third_party_pii
    into current_id, current_kind, current_value, current_volatility, current_source_kind,
      current_source_ref, current_evidence, current_qualifier, current_authority, current_provenance, current_pii
    from project_facts f
    where f.project_id = p_project_id
      and f.workspace_id = p_workspace_id
      and f.subject_key = item_subject
      and f.status = 'active'
    for update;

    if item->>'expected_fact_id' is not null then
      if coalesce(item->>'expected_fact_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
        return jsonb_build_object('outcome', 'failed', 'code', 'fact_version_conflict', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
      end if;
      expected_id := null;
      select * into expected_row from project_facts
      where id = (item->>'expected_fact_id')::uuid
        and project_id = p_project_id
        and workspace_id = p_workspace_id
        and status = 'active'
      for update;
      if not found then
        return jsonb_build_object('outcome', 'failed', 'code', 'fact_version_conflict', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
      end if;
      expected_id := expected_row.id;
      if expected_row.subject_key <> item->>'subject_key'
        or expected_row.kind <> item->>'kind'
        or current_id is distinct from expected_id
      then
        return jsonb_build_object('outcome', 'failed', 'code', 'fact_version_conflict', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
      end if;
    elsif item_authority = 'chat_correction' or (
      item_subject in ('profile.one_liner', 'profile.value_prop', 'profile.icp', 'profile.description', 'profile.about_me')
      and item_authority = 'user_extraction'
    ) then
      return jsonb_build_object('outcome', 'failed', 'code', 'fact_version_conflict', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
    end if;

    if current_id is not null and item_action = 'upsert'
      and current_kind = item_kind
      and current_value = item_value
      and current_volatility = item->>'volatility'
      and current_source_kind = item_source_kind
      and current_source_ref is not distinct from item_source_ref
      and current_evidence = item->>'evidence_quote'
      and current_qualifier is not distinct from item_qualifier
      and current_authority is not distinct from item_authority
      and current_provenance is not distinct from (item->>'provenance')
      and current_pii = coalesce((item->>'contains_third_party_pii')::boolean, false)
    then
      unchanged_count := unchanged_count + 1;
      unchanged_subjects := array_append(unchanged_subjects, item_subject);
      continue;
    end if;

    if current_id is not null and item_subject in (
      'profile.one_liner', 'profile.value_prop', 'profile.icp', 'profile.description', 'profile.about_me'
    ) then
      incoming_rank := case item_authority
        when 'chat_correction' then 4
        when 'profile_edit' then 3
        when 'site_parser' then 2
        when 'github' then 1
        else 0
      end;
      current_rank := case coalesce(current_authority,
        case current_source_kind when 'user' then 'profile_edit' when 'site' then 'site_parser' when 'github' then 'github' else 'user_extraction' end)
        when 'chat_correction' then 4
        when 'profile_edit' then 3
        when 'site_parser' then 2
        when 'github' then 1
        else 0
      end;
      if incoming_rank < current_rank
        or (item_authority = 'site_parser' and current_source_kind <> 'site')
        or (item_authority = 'github' and (
          current_source_kind <> 'github' or current_source_ref is distinct from item_source_ref
        ))
      then
        return jsonb_build_object('outcome', 'failed', 'code', 'higher_authority_conflict', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
      end if;
    end if;

    if current_id is not null
      and item->>'expected_fact_id' is null
      and (
        item_subject ~ '^user\.product\.(feature|update)\.'
        or item_subject ~ '^user\.founder\.(experience|lesson)\.'
        or item_subject ~ '^user\.client\.(story|outcome)\.'
        or item_subject ~ '^user\.metric\.result\.'
      )
    then
      return jsonb_build_object('outcome', 'failed', 'code', 'fact_version_conflict', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
    end if;

    if current_id is null and item_action = 'upsert' then
      new_subject_count := new_subject_count + 1;
    elsif current_id is null and item_action = 'retract' then
      unchanged_count := unchanged_count + 1;
      unchanged_subjects := array_append(unchanged_subjects, item_subject);
    end if;
  end loop;

  select count(*) into active_count from project_facts
    where project_id = p_project_id and workspace_id = p_workspace_id and status = 'active';
  if active_count + new_subject_count > 500 then
    return jsonb_build_object('outcome', 'failed', 'code', 'fact_inventory_full', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
  end if;

  for item in select value from jsonb_array_elements(p_writes) loop
    item_action := coalesce(item->>'action', 'upsert');
    item_subject := item->>'subject_key';
    if item_subject = any(unchanged_subjects) then continue; end if;

    current_id := null;
    select f.id into current_id from project_facts f
      where f.project_id = p_project_id and f.workspace_id = p_workspace_id
        and f.subject_key = item_subject and f.status = 'active'
      for update;
    if current_id is not null then
      update project_facts set status = case when item_action = 'retract' then 'retracted' else 'superseded' end
        where id = current_id and project_id = p_project_id and workspace_id = p_workspace_id and status = 'active';
    end if;

    if item_action = 'upsert' then
      insert into project_facts (
        project_id, workspace_id, subject_key, kind, value, volatility, source_kind, source_ref,
        evidence_quote, confidence, observed_at, supersedes_fact_id, contains_third_party_pii,
        created_by, display_qualifier, write_authority, provenance
      ) values (
        p_project_id, p_workspace_id, item_subject, item->>'kind', item->>'value',
        item->>'volatility', item->>'source_kind', item->>'source_ref', item->>'evidence_quote',
        (item->>'confidence')::double precision, (item->>'observed_at')::timestamptz, current_id,
        coalesce((item->>'contains_third_party_pii')::boolean, false), p_created_by,
        nullif(btrim(item->>'display_qualifier'), ''), item->>'write_authority', item->>'provenance'
      );
      written_count := written_count + 1;
    elsif current_id is not null then
      written_count := written_count + 1;
    end if;

    if item_subject in ('profile.one_liner', 'profile.value_prop', 'profile.icp', 'profile.description', 'profile.about_me') then
      insert into project_profiles (project_id, workspace_id)
        values (p_project_id, p_workspace_id)
        on conflict (project_id) do nothing;
      update project_profiles set
        one_liner = case when item_subject = 'profile.one_liner' then case when item_action = 'retract' then '' else item->>'value' end else one_liner end,
        value_prop = case when item_subject = 'profile.value_prop' then case when item_action = 'retract' then '' else item->>'value' end else value_prop end,
        icp = case when item_subject = 'profile.icp' then case when item_action = 'retract' then '' else item->>'value' end else icp end,
        description = case when item_subject = 'profile.description' then case when item_action = 'retract' then '' else item->>'value' end else description end,
        onboarding = case when item_subject = 'profile.about_me' then jsonb_set(
          coalesce(onboarding, '{}'::jsonb), '{about_me}', to_jsonb(case when item_action = 'retract' then '' else item->>'value' end), true
        ) else onboarding end
      where project_id = p_project_id and workspace_id = p_workspace_id;
    end if;
  end loop;

  select coalesce(jsonb_agg(to_jsonb(f) order by array_position(subject_keys, f.subject_key)), '[]'::jsonb)
  into facts_json
  from project_facts f
  where f.project_id = p_project_id and f.workspace_id = p_workspace_id
    and f.status = 'active' and f.subject_key = any(subject_keys);

  return jsonb_build_object(
    'outcome', case when written_count = 0 then 'no_change' else 'completed' end,
    'code', case when written_count = 0 then 'no_change' else 'ok' end,
    'written_count', written_count,
    'unchanged_count', unchanged_count,
    'facts', facts_json
  );
exception when others then
  return jsonb_build_object('outcome', 'failed', 'code', 'storage_error', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
end $$;

revoke all on function public.write_project_facts(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.write_project_facts(uuid, uuid, uuid, jsonb) to service_role;

create or replace function public.upsert_project_fact(
  p_project_id uuid, p_workspace_id uuid, p_created_by uuid, p_subject_key text,
  p_kind text, p_value text, p_volatility text, p_source_kind text, p_source_ref text,
  p_evidence_quote text, p_confidence double precision, p_observed_at timestamptz,
  p_contains_third_party_pii boolean
) returns setof project_facts
language plpgsql security definer set search_path = public as $$
declare result jsonb;
begin
  select public.write_project_facts(p_project_id, p_workspace_id, p_created_by, jsonb_build_array(jsonb_build_object(
    'subject_key', p_subject_key,
    'kind', p_kind,
    'value', p_value,
    'volatility', p_volatility,
    'source_kind', p_source_kind,
    'source_ref', p_source_ref,
    'evidence_quote', p_evidence_quote,
    'confidence', p_confidence,
    'observed_at', p_observed_at,
    'contains_third_party_pii', p_contains_third_party_pii,
    'display_qualifier', null,
    'write_authority', case p_source_kind when 'github' then 'github' when 'site' then 'site_parser' when 'analytics' then 'analytics' else 'user_extraction' end,
    'provenance', case p_source_kind when 'github' then 'github' when 'site' then 'site_parser' when 'analytics' then 'analytics' else 'user_extraction' end
  ))) into result;
  if result->>'outcome' = 'failed' then raise exception '%', result->>'code'; end if;
  return query select f.* from project_facts f
    where f.project_id = p_project_id and f.workspace_id = p_workspace_id
      and f.subject_key = p_subject_key and f.status = 'active';
end $$;

revoke all on function public.upsert_project_fact(uuid, uuid, uuid, text, text, text, text, text, text, text, double precision, timestamptz, boolean) from public, anon, authenticated;
grant execute on function public.upsert_project_fact(uuid, uuid, uuid, text, text, text, text, text, text, text, double precision, timestamptz, boolean) to service_role;

drop function if exists public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[], boolean, text);
drop function if exists public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[], boolean, text, uuid, text);
create function public.patch_project_profile_with_markers(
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

drop function if exists public.merge_parsed_project_profile(uuid, uuid, jsonb, text, text);
create function public.merge_parsed_project_profile(
  p_project_id uuid, p_workspace_id uuid, p_profile jsonb, p_model text, p_raw_excerpt text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  protected text[];
  writes jsonb := '[]'::jsonb;
  result jsonb;
  field text;
  value text;
  project_source text;
  current_fact_id uuid;
  current_fact_source_kind text;
  current_fact_authority text;
begin
  select p.url into project_source from projects p
    where p.id = p_project_id and p.workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;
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

revoke all on function public.merge_parsed_project_profile(uuid, uuid, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.merge_parsed_project_profile(uuid, uuid, jsonb, text, text) to service_role;

drop function if exists public.finish_project_onboarding(uuid, uuid, jsonb, text[], text, text);
drop function if exists public.finish_project_onboarding(uuid, uuid, jsonb, text[], text, text, uuid);
create function public.finish_project_onboarding(
  p_project_id uuid, p_workspace_id uuid, p_patch jsonb, p_edited_fields text[],
  p_about_me text, p_github text, p_created_by uuid default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  writes jsonb := '[]'::jsonb;
  result jsonb;
  field text;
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
  foreach field in array array['one_liner', 'value_prop', 'icp'] loop
    select exists (
      select 1 from project_facts fact
      where fact.project_id = p_project_id and fact.workspace_id = p_workspace_id
        and fact.subject_key = 'profile.' || field and fact.status = 'active'
    ) into has_active;
    if p_patch ? field and (field = any(coalesce(p_edited_fields, '{}')) or not has_active) then
      value := coalesce(p_patch->>field, '');
      is_user_value := field = any(coalesce(p_edited_fields, '{}')) or field = any(existing_markers);
      writes := writes || jsonb_build_array(jsonb_build_object(
        'action', case when btrim(value) = '' then 'retract' else 'upsert' end,
        'subject_key', 'profile.' || field, 'kind', 'product_fact', 'value', value,
        'volatility', 'slow',
        'source_kind', case when is_user_value then 'user' else 'site' end,
        'source_ref', case when is_user_value then 'onboarding' else 'legacy_backfill' end,
        'evidence_quote', value, 'confidence', 1, 'observed_at', clock_timestamp(),
        'contains_third_party_pii', false,
        'write_authority', case when is_user_value then 'profile_edit' else 'site_parser' end,
        'provenance', case when field = any(coalesce(p_edited_fields, '{}'))
          then 'onboarding' else 'legacy_backfill' end
      ));
    end if;
  end loop;
  select exists (
    select 1 from project_facts fact
    where fact.project_id = p_project_id and fact.workspace_id = p_workspace_id
      and fact.subject_key = 'profile.about_me' and fact.status = 'active'
  ) into has_active;
  if 'about_me' = any(coalesce(p_edited_fields, '{}')) or not has_active then
    is_user_value := 'about_me' = any(coalesce(p_edited_fields, '{}')) or 'about_me' = any(existing_markers);
    writes := writes || jsonb_build_array(jsonb_build_object(
      'action', case when btrim(coalesce(p_about_me, '')) = '' then 'retract' else 'upsert' end,
      'subject_key', 'profile.about_me', 'kind', 'founder_experience', 'value', coalesce(p_about_me, ''),
      'volatility', 'permanent',
      'source_kind', case when is_user_value then 'user' else 'site' end,
      'source_ref', case when is_user_value then 'onboarding' else 'legacy_backfill' end,
      'evidence_quote', coalesce(p_about_me, ''), 'confidence', 1, 'observed_at', clock_timestamp(),
      'contains_third_party_pii', false,
      'write_authority', case when is_user_value then 'profile_edit' else 'site_parser' end,
      'provenance', case when 'about_me' = any(coalesce(p_edited_fields, '{}'))
        then 'onboarding' else 'legacy_backfill' end
    ));
  end if;
  result := jsonb_build_object(
    'outcome', 'no_change', 'code', 'no_change', 'written_count', 0,
    'unchanged_count', 0, 'facts', '[]'::jsonb
  );
  if jsonb_array_length(writes) > 0 then
    select public.write_project_facts(p_project_id, p_workspace_id, p_created_by, writes) into result;
    if result->>'outcome' = 'failed' then raise exception '%', result->>'code'; end if;
  end if;

  update project_profiles set
    pain_terms = array(select jsonb_array_elements_text(p_patch->'pain_terms')),
    niche_slugs = array(select jsonb_array_elements_text(p_patch->'niche_slugs')),
    socials = coalesce(project_profiles.socials, '{}'::jsonb)
      || case when p_github is null then '{}'::jsonb else jsonb_build_object('github', p_github) end,
    onboarding = coalesce(project_profiles.onboarding, '{}'::jsonb)
      || jsonb_build_object('completed', true, 'completed_at', clock_timestamp()),
    user_edited_fields = array(select distinct unnest(coalesce(project_profiles.user_edited_fields, '{}') || marker_fields) order by 1)
  where project_id = p_project_id and workspace_id = p_workspace_id;
  return result;
end $$;

revoke all on function public.finish_project_onboarding(uuid, uuid, jsonb, text[], text, text, uuid) from public, anon, authenticated;
grant execute on function public.finish_project_onboarding(uuid, uuid, jsonb, text[], text, text, uuid) to service_role;

create or replace function public.backfill_project_profile_facts(
  p_project_id uuid,
  p_workspace_id uuid
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  profile project_profiles%rowtype;
  project_row projects%rowtype;
  candidate record;
  writes jsonb := '[]'::jsonb;
  observed timestamptz;
begin
  select * into project_row from projects
    where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then
    return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
  end if;
  select * into profile from project_profiles
    where project_id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then
    return jsonb_build_object('outcome', 'no_change', 'code', 'no_change', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
  end if;
  observed := coalesce(profile.updated_at, project_row.updated_at, profile.created_at, project_row.created_at);

  for candidate in select * from (values
    ('one_liner', 'profile.one_liner', 'product_fact', 'slow', profile.one_liner),
    ('value_prop', 'profile.value_prop', 'product_fact', 'slow', profile.value_prop),
    ('icp', 'profile.icp', 'product_fact', 'slow', profile.icp),
    ('description', 'profile.description', 'product_fact', 'slow', profile.description),
    ('about_me', 'profile.about_me', 'founder_experience', 'permanent', profile.onboarding->>'about_me')
  ) as values_table(field_name, subject_key, kind, volatility, value) loop
    if nullif(btrim(candidate.value), '') is not null and not exists (
      select 1 from project_facts existing
      where existing.project_id = p_project_id and existing.workspace_id = p_workspace_id
        and existing.subject_key = candidate.subject_key and existing.status = 'active'
    ) then
      writes := writes || jsonb_build_array(jsonb_build_object(
        'subject_key', candidate.subject_key, 'kind', candidate.kind, 'value', candidate.value,
        'volatility', candidate.volatility,
        'source_kind', case when candidate.field_name = any(coalesce(profile.user_edited_fields, '{}')) then 'user' else 'site' end,
        'source_ref', 'legacy_backfill', 'evidence_quote', candidate.value, 'confidence', 1,
        'observed_at', observed, 'contains_third_party_pii', false,
        'write_authority', case when candidate.field_name = any(coalesce(profile.user_edited_fields, '{}')) then 'profile_edit' else 'site_parser' end,
        'provenance', 'legacy_backfill'
      ));
    end if;
  end loop;
  if jsonb_array_length(writes) = 0 then
    return jsonb_build_object('outcome', 'no_change', 'code', 'no_change', 'written_count', 0, 'unchanged_count', 0, 'facts', '[]'::jsonb);
  end if;
  return public.write_project_facts(p_project_id, p_workspace_id, null, writes);
end $$;

revoke all on function public.backfill_project_profile_facts(uuid, uuid) from public, anon, authenticated;
grant execute on function public.backfill_project_profile_facts(uuid, uuid) to service_role;

create or replace function public.project_profile_fact_backfill_parity(
  p_project_id uuid,
  p_workspace_id uuid
) returns table(subject_key text, source_value text, target_value text, fact_id uuid, matches boolean)
language sql stable security definer set search_path = public as $$
  with profile_values(subject_key, source_value) as (
    select 'profile.one_liner', nullif(btrim(profile.one_liner), '') from project_profiles profile where profile.project_id = p_project_id and profile.workspace_id = p_workspace_id
    union all select 'profile.value_prop', nullif(btrim(profile.value_prop), '') from project_profiles profile where profile.project_id = p_project_id and profile.workspace_id = p_workspace_id
    union all select 'profile.icp', nullif(btrim(profile.icp), '') from project_profiles profile where profile.project_id = p_project_id and profile.workspace_id = p_workspace_id
    union all select 'profile.description', nullif(btrim(profile.description), '') from project_profiles profile where profile.project_id = p_project_id and profile.workspace_id = p_workspace_id
    union all select 'profile.about_me', nullif(btrim(profile.onboarding->>'about_me'), '') from project_profiles profile where profile.project_id = p_project_id and profile.workspace_id = p_workspace_id
  )
  select values_row.subject_key, values_row.source_value, fact.value, fact.id,
    values_row.source_value is not distinct from fact.value
  from profile_values values_row
  left join project_facts fact on fact.project_id = p_project_id and fact.workspace_id = p_workspace_id
    and fact.subject_key = values_row.subject_key and fact.status = 'active'
  where values_row.source_value is not null
  order by values_row.subject_key;
$$;

revoke all on function public.project_profile_fact_backfill_parity(uuid, uuid) from public, anon, authenticated;
grant execute on function public.project_profile_fact_backfill_parity(uuid, uuid) to service_role;
