
create table public.project_github_sources (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  workspace_id uuid not null,
  selected_user_id uuid not null references auth.users(id) on delete cascade,
  connector_user_id uuid not null references auth.users(id) on delete cascade,
  installation_id bigint not null,
  repository_id bigint not null check (repository_id > 0),
  repository_name text not null check (char_length(repository_name) between 1 and 100),
  repository_full_name text not null check (char_length(repository_full_name) between 3 and 201),
  repository_url text not null check (repository_url ~ '^https://github\.com/[^/]+/[^/]+$'),
  visibility text not null check (visibility in ('public', 'private')),
  default_branch text not null check (char_length(default_branch) between 1 and 255),
  selection_version uuid not null,
  detail_consent_selection_version uuid,
  detail_consent_at timestamptz,
  private_sharing_disclosed_at timestamptz,
  status text not null default 'active' check (status in ('active', 'disconnected', 'revoked')),
  fingerprint text check (fingerprint is null or fingerprint ~ '^[a-f0-9]{64}$'),
  refresh_state text not null default 'stale' check (refresh_state in ('fresh', 'stale', 'partial', 'unavailable')),
  refresh_code text not null default 'selected',
  selected_at timestamptz not null default clock_timestamp(),
  refreshed_at timestamptz,
  next_probe_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (project_id),
  foreign key (project_id, workspace_id) references public.projects(id, workspace_id) on delete cascade,
  foreign key (connector_user_id, installation_id)
    references public.github_app_installations(user_id, installation_id) on delete cascade,
  check (
    (detail_consent_at is null and detail_consent_selection_version is null)
    or (detail_consent_at is not null and detail_consent_selection_version = selection_version)
  ),
  check (visibility = 'public' or private_sharing_disclosed_at is not null)
);

alter table public.project_github_sources enable row level security;

create table public.project_github_refresh_runs (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references public.project_github_sources(id) on delete cascade,
  project_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  selection_version uuid not null,
  fence uuid not null default gen_random_uuid(),
  trigger text not null check (trigger in ('selection', 'due')),
  due_epoch bigint,
  status text not null default 'running' check (status in ('running', 'completed', 'failed', 'canceled')),
  provider_started boolean not null default false,
  estimated_usd numeric(6,4) not null default 0 check (estimated_usd between 0 and 0.2000),
  terminal_code text,
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  unique (source_id, due_epoch)
);

alter table public.project_github_refresh_runs enable row level security;
create index project_github_refresh_runs_budget_idx
  on public.project_github_refresh_runs(user_id, workspace_id, started_at desc);
create unique index project_github_refresh_runs_selection_once_idx
  on public.project_github_refresh_runs(source_id, selection_version)
  where trigger = 'selection';

alter table public.project_facts
  add column if not exists github_repository_id bigint,
  add column if not exists github_record_id text,
  add column if not exists source_visibility text not null default 'public',
  add column if not exists private_code boolean not null default false,
  add column if not exists automatic_inventory boolean not null default true,
  add column if not exists evidence_excerpt_hash text,
  add column if not exists evidence_truncated boolean not null default false,
  add column if not exists evidence_redacted boolean not null default false;

alter table public.project_facts drop constraint if exists project_facts_github_source_check;
alter table public.project_facts add constraint project_facts_github_source_check check (
  (github_repository_id is null and github_record_id is null
    and source_visibility = 'public' and private_code = false and automatic_inventory = true
    and evidence_excerpt_hash is null and evidence_truncated = false and evidence_redacted = false)
  or
  (source_kind = 'github' and github_repository_id > 0 and coalesce(github_record_id, '') <> ''
    and source_visibility in ('public', 'private')
    and evidence_excerpt_hash ~ '^[a-f0-9]{64}$'
    and (private_code = false or (
      source_visibility = 'private' and automatic_inventory = false and evidence_quote = value
    )))
);

create or replace function public.select_project_github_source(
  p_project_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_connector_user_id uuid,
  p_installation_id bigint,
  p_repository_id bigint,
  p_repository_name text,
  p_repository_full_name text,
  p_repository_url text,
  p_visibility text,
  p_default_branch text,
  p_selection_version uuid,
  p_detail_consent boolean,
  p_private_sharing_disclosed boolean
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  source_row public.project_github_sources%rowtype;
  old_repository_id bigint;
begin
  perform 1 from public.workspaces w
    join public.projects p on p.workspace_id = w.id
    where p.id = p_project_id and p.workspace_id = p_workspace_id
      and w.owner_id = p_user_id and p_connector_user_id = p_user_id
    for update of p;
  if not found or not exists (
    select 1 from public.github_app_installations i
    where i.user_id = p_connector_user_id and i.installation_id = p_installation_id
  ) or p_repository_id <= 0 or p_visibility not in ('public', 'private')
    or (p_visibility = 'private' and not p_private_sharing_disclosed)
  then
    return jsonb_build_object('outcome', 'failed', 'code', 'unauthorized');
  end if;

  select * into source_row from public.project_github_sources
    where project_id = p_project_id for update;
  old_repository_id := source_row.repository_id;

  if source_row.id is not null and exists (
    select 1 from public.project_github_refresh_runs r
    where r.source_id = source_row.id and r.selection_version = p_selection_version
  ) then
    return jsonb_build_object('outcome', 'failed', 'code', 'selection_version_replayed');
  end if;

  if source_row.id is not null and (
    old_repository_id is distinct from p_repository_id
    or source_row.visibility is distinct from p_visibility
  ) then
    update public.project_facts set status = 'retracted'
      where project_id = p_project_id and workspace_id = p_workspace_id
        and source_kind = 'github' and github_repository_id = old_repository_id and status = 'active';
  end if;

  insert into public.project_github_sources (
    project_id, workspace_id, selected_user_id, connector_user_id, installation_id,
    repository_id, repository_name, repository_full_name, repository_url, visibility,
    default_branch, selection_version, detail_consent_selection_version, detail_consent_at,
    private_sharing_disclosed_at, status, fingerprint, refresh_state, refresh_code,
    selected_at, next_probe_at, updated_at
  ) values (
    p_project_id, p_workspace_id, p_user_id, p_connector_user_id, p_installation_id,
    p_repository_id, p_repository_name, p_repository_full_name, p_repository_url, p_visibility,
    p_default_branch, p_selection_version,
    case when p_detail_consent then p_selection_version else null end,
    case when p_detail_consent then clock_timestamp() else null end,
    case when p_visibility = 'private' and p_private_sharing_disclosed then clock_timestamp() else null end,
    'active', case when old_repository_id = p_repository_id and source_row.visibility = p_visibility
      then source_row.fingerprint else null end,
    'stale', 'selected', clock_timestamp(), clock_timestamp(), clock_timestamp()
  ) on conflict (project_id) do update set
    workspace_id = excluded.workspace_id,
    selected_user_id = excluded.selected_user_id,
    connector_user_id = excluded.connector_user_id,
    installation_id = excluded.installation_id,
    repository_id = excluded.repository_id,
    repository_name = excluded.repository_name,
    repository_full_name = excluded.repository_full_name,
    repository_url = excluded.repository_url,
    visibility = excluded.visibility,
    default_branch = excluded.default_branch,
    selection_version = excluded.selection_version,
    detail_consent_selection_version = excluded.detail_consent_selection_version,
    detail_consent_at = excluded.detail_consent_at,
    private_sharing_disclosed_at = excluded.private_sharing_disclosed_at,
    status = 'active',
    fingerprint = excluded.fingerprint,
    refresh_state = 'stale',
    refresh_code = 'selected',
    selected_at = clock_timestamp(),
    next_probe_at = clock_timestamp(),
    updated_at = clock_timestamp()
  returning * into source_row;

  return jsonb_build_object('outcome', 'completed', 'code', 'selected', 'source_id', source_row.id);
exception when unique_violation then
  return jsonb_build_object('outcome', 'failed', 'code', 'selection_version_replayed');
when others then
  return jsonb_build_object('outcome', 'failed', 'code', 'storage_error');
end $$;

create or replace function public.claim_project_github_refresh(
  p_source_id uuid,
  p_user_id uuid,
  p_selection_version uuid,
  p_trigger text,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  source_row public.project_github_sources%rowtype;
  run_row public.project_github_refresh_runs%rowtype;
  due_epoch_value bigint;
begin
  select * into source_row from public.project_github_sources
    where id = p_source_id for update;
  if source_row.id is null or source_row.status <> 'active'
    or source_row.selected_user_id <> p_user_id
    or source_row.connector_user_id <> p_user_id
    or source_row.selection_version <> p_selection_version
  then return jsonb_build_object('outcome', 'failed', 'code', 'stale_fence'); end if;
  if p_trigger not in ('selection', 'due') then
    return jsonb_build_object('outcome', 'failed', 'code', 'invalid_trigger');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || source_row.workspace_id::text, 622));
  if p_trigger = 'due' then
    if source_row.next_probe_at > p_now then
      return jsonb_build_object('outcome', 'no_change', 'code', 'not_due');
    end if;
    due_epoch_value := floor(extract(epoch from p_now) / 86400)::bigint;
  end if;
  if (select count(*) from public.project_github_refresh_runs r
      where r.user_id = p_user_id and r.workspace_id = source_row.workspace_id
        and r.started_at > p_now - interval '1 hour') >= 6
  then
    update public.project_github_sources set refresh_state = 'stale', refresh_code = 'rate_limited',
      next_probe_at = p_now + interval '24 hours', updated_at = clock_timestamp()
      where id = source_row.id and selection_version = p_selection_version;
    return jsonb_build_object('outcome', 'degraded', 'code', 'rate_limited');
  end if;
  if p_trigger = 'selection' and (select count(*) from public.project_github_refresh_runs r
      where r.user_id = p_user_id and r.workspace_id = source_row.workspace_id
        and r.trigger = 'selection' and r.started_at > p_now - interval '24 hours') >= 3
  then
    update public.project_github_sources set refresh_state = 'stale', refresh_code = 'budget_limited',
      next_probe_at = p_now + interval '24 hours', updated_at = clock_timestamp()
      where id = source_row.id and selection_version = p_selection_version;
    return jsonb_build_object('outcome', 'degraded', 'code', 'budget_limited');
  end if;

  insert into public.project_github_refresh_runs (
    source_id, project_id, workspace_id, user_id, selection_version, trigger, due_epoch
  ) values (
    source_row.id, source_row.project_id, source_row.workspace_id, p_user_id,
    p_selection_version, p_trigger, due_epoch_value
  ) returning * into run_row;
  return jsonb_build_object(
    'outcome', 'claimed', 'code', 'ok', 'run_id', run_row.id, 'fence', run_row.fence,
    'detail_consent', source_row.detail_consent_selection_version = source_row.selection_version,
    'visibility', source_row.visibility
  );
exception when unique_violation then
  return jsonb_build_object('outcome', 'no_change', 'code', 'duplicate_run');
when others then
  return jsonb_build_object('outcome', 'failed', 'code', 'storage_error');
end $$;

create or replace function public.authorize_project_github_model(
  p_run_id uuid,
  p_fence uuid,
  p_estimated_usd numeric,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare run_row public.project_github_refresh_runs%rowtype;
begin
  select * into run_row from public.project_github_refresh_runs
    where id = p_run_id for update;
  perform 1 from public.project_github_sources s where s.id = run_row.source_id for update;
  perform pg_advisory_xact_lock(hashtextextended(run_row.user_id::text || ':' || run_row.workspace_id::text, 622));
  if run_row.id is null or run_row.fence <> p_fence or run_row.status <> 'running'
    or p_estimated_usd < 0 or p_estimated_usd > 0.2000
    or not exists (select 1 from public.project_github_sources s
      where s.id = run_row.source_id and s.status = 'active'
        and s.selection_version = run_row.selection_version)
  then return jsonb_build_object('outcome', 'failed', 'code', 'stale_fence'); end if;
  if run_row.provider_started then
    return jsonb_build_object('outcome', 'no_change', 'code', 'duplicate_run');
  end if;
  if (select count(*) from public.project_github_refresh_runs r
      where r.user_id = run_row.user_id and r.workspace_id = run_row.workspace_id
        and r.provider_started and r.started_at > p_now - interval '24 hours') >= 3
    or (select coalesce(sum(r.estimated_usd), 0) from public.project_github_refresh_runs r
      where r.user_id = run_row.user_id and r.workspace_id = run_row.workspace_id
        and r.provider_started and r.started_at > p_now - interval '24 hours') + p_estimated_usd > 0.6000
  then return jsonb_build_object('outcome', 'degraded', 'code', 'budget_limited'); end if;
  update public.project_github_refresh_runs set provider_started = true, estimated_usd = p_estimated_usd
    where id = p_run_id and fence = p_fence and status = 'running';
  return jsonb_build_object('outcome', 'authorized', 'code', 'ok');
end $$;

create or replace function public.write_project_github_facts(
  p_run_id uuid,
  p_fence uuid,
  p_fingerprint text,
  p_repository_name text,
  p_repository_full_name text,
  p_repository_url text,
  p_default_branch text,
  p_facts jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  run_row public.project_github_refresh_runs%rowtype;
  source_row public.project_github_sources%rowtype;
  item jsonb;
  previous_id uuid;
  written_count integer := 0;
begin
  select * into run_row from public.project_github_refresh_runs where id = p_run_id for update;
  select * into source_row from public.project_github_sources where id = run_row.source_id for update;
  if run_row.id is null or source_row.id is null or run_row.fence <> p_fence
    or run_row.status <> 'running' or not run_row.provider_started
    or source_row.status <> 'active' or source_row.selection_version <> run_row.selection_version
    or p_fingerprint !~ '^[a-f0-9]{64}$' or jsonb_typeof(p_facts) <> 'array'
    or jsonb_array_length(p_facts) > 20
  then return jsonb_build_object('outcome', 'failed', 'code', 'stale_fence'); end if;

  if exists (
    select 1 from jsonb_array_elements(p_facts) value
    where value->>'subject_key' !~ ('^github\.' || source_row.repository_id || '\.[a-f0-9]{20}\.(release|feature|technical_change|customer_value)$')
      or value->>'kind' not in ('product_fact', 'founder_experience', 'client_story', 'metric_result')
      or value->>'volatility' not in ('permanent', 'slow', 'volatile', 'event')
      or char_length(coalesce(value->>'value', '')) not between 1 and 2000
      or char_length(coalesce(value->>'evidence_quote', '')) not between 1 and 4000
      or coalesce((value->>'confidence')::double precision, 0) < 0.75
      or coalesce(value->>'source_url', '') !~ '^https://github\.com/'
      or coalesce(value->>'excerpt_hash', '') !~ '^[a-f0-9]{64}$'
      or (coalesce((value->>'private_code')::boolean, false)
        and (source_row.visibility <> 'private' or value->>'evidence_quote' <> value->>'value'))
  ) then return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write'); end if;

  if exists (
    select 1 from public.project_facts f
      join jsonb_array_elements(p_facts) as candidate(item)
        on candidate.item->>'subject_key' = f.subject_key
    where f.project_id = source_row.project_id and f.workspace_id = source_row.workspace_id
      and f.status = 'active'
      and (f.source_kind <> 'github' or f.github_repository_id is distinct from source_row.repository_id)
  ) then return jsonb_build_object('outcome', 'failed', 'code', 'higher_authority_conflict'); end if;

  if exists (
    select 1
    from jsonb_array_elements(p_facts) as candidate(item)
    group by candidate.item->>'subject_key'
    having count(*) > 1
  ) then return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write'); end if;

  update public.project_facts f set status = case
      when exists (select 1 from jsonb_array_elements(p_facts) value where value->>'subject_key' = f.subject_key)
        then 'superseded' else 'retracted' end
    where f.project_id = source_row.project_id and f.workspace_id = source_row.workspace_id
      and f.source_kind = 'github' and f.github_repository_id = source_row.repository_id
      and f.status = 'active';

  for item in select value from jsonb_array_elements(p_facts) loop
    select f.id into previous_id from public.project_facts f
      where f.project_id = source_row.project_id and f.workspace_id = source_row.workspace_id
        and f.subject_key = item->>'subject_key' and f.status = 'superseded'
      order by f.created_at desc limit 1;
    insert into public.project_facts (
      project_id, workspace_id, subject_key, kind, value, volatility, source_kind, source_ref,
      evidence_quote, confidence, observed_at, supersedes_fact_id, contains_third_party_pii,
      created_by, display_qualifier, write_authority, provenance, github_repository_id,
      github_record_id, source_visibility, private_code, automatic_inventory,
      evidence_excerpt_hash, evidence_truncated, evidence_redacted
    ) values (
      source_row.project_id, source_row.workspace_id, item->>'subject_key', item->>'kind',
      item->>'value', item->>'volatility', 'github', item->>'source_url', item->>'evidence_quote',
      (item->>'confidence')::double precision, (item->>'observed_at')::timestamptz, previous_id,
      false, source_row.selected_user_id, null, 'github', 'github', source_row.repository_id,
      item->>'record_id', source_row.visibility,
      source_row.visibility = 'private' and coalesce((item->>'private_code')::boolean, false),
      not (source_row.visibility = 'private' and coalesce((item->>'private_code')::boolean, false)),
      item->>'excerpt_hash', coalesce((item->>'evidence_truncated')::boolean, false),
      coalesce((item->>'evidence_redacted')::boolean, false)
    );
    written_count := written_count + 1;
  end loop;

  update public.project_github_sources set
    repository_name = p_repository_name,
    repository_full_name = p_repository_full_name,
    repository_url = p_repository_url,
    default_branch = p_default_branch,
    fingerprint = p_fingerprint,
    refresh_state = 'fresh', refresh_code = 'completed', refreshed_at = clock_timestamp(),
    next_probe_at = clock_timestamp() + interval '24 hours', updated_at = clock_timestamp()
    where id = source_row.id and repository_id = source_row.repository_id;
  update public.project_github_refresh_runs set status = 'completed', terminal_code = 'completed', finished_at = clock_timestamp()
    where id = p_run_id and fence = p_fence and status = 'running';
  return jsonb_build_object('outcome', 'completed', 'code', 'ok', 'written_count', written_count);
exception
when unique_violation or check_violation or invalid_text_representation or numeric_value_out_of_range then
  return jsonb_build_object('outcome', 'failed', 'code', 'invalid_fact_write');
end $$;

create or replace function public.finish_project_github_refresh(
  p_run_id uuid,
  p_fence uuid,
  p_state text,
  p_code text,
  p_fingerprint text default null,
  p_repository_name text default null,
  p_repository_full_name text default null,
  p_repository_url text default null,
  p_default_branch text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare run_row public.project_github_refresh_runs%rowtype;
begin
  select * into run_row from public.project_github_refresh_runs where id = p_run_id for update;
  if run_row.id is null or run_row.fence <> p_fence or run_row.status <> 'running'
    or p_state not in ('fresh', 'stale', 'partial', 'unavailable')
    or not exists (select 1 from public.project_github_sources s where s.id = run_row.source_id
      and s.status = 'active' and s.selection_version = run_row.selection_version)
  then return jsonb_build_object('outcome', 'failed', 'code', 'stale_fence'); end if;
  update public.project_github_sources set refresh_state = p_state, refresh_code = p_code,
    fingerprint = coalesce(p_fingerprint, fingerprint), refreshed_at = clock_timestamp(),
    repository_name = coalesce(p_repository_name, repository_name),
    repository_full_name = coalesce(p_repository_full_name, repository_full_name),
    repository_url = coalesce(p_repository_url, repository_url),
    default_branch = coalesce(p_default_branch, default_branch),
    next_probe_at = clock_timestamp() + interval '24 hours', updated_at = clock_timestamp()
    where id = run_row.source_id and selection_version = run_row.selection_version;
  update public.project_github_refresh_runs set
    status = case when p_state in ('fresh', 'partial') then 'completed' else 'failed' end,
    terminal_code = p_code, finished_at = clock_timestamp()
    where id = p_run_id and fence = p_fence and status = 'running';
  return jsonb_build_object('outcome', 'completed', 'code', p_code);
end $$;

create or replace function public.disconnect_project_github_source(
  p_project_id uuid, p_workspace_id uuid, p_user_id uuid, p_code text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare source_row public.project_github_sources%rowtype;
begin
  perform 1 from public.workspaces w join public.projects p on p.workspace_id = w.id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and w.owner_id = p_user_id
    for update of p;
  if not found then return jsonb_build_object('outcome', 'failed', 'code', 'unauthorized'); end if;
  select * into source_row from public.project_github_sources where project_id = p_project_id for update;
  if source_row.id is null then return jsonb_build_object('outcome', 'no_change', 'code', 'no_source'); end if;
  update public.project_facts set status = 'retracted'
    where project_id = p_project_id and workspace_id = p_workspace_id
      and source_kind = 'github' and github_repository_id = source_row.repository_id and status = 'active';
  update public.project_github_sources set
    status = case when p_code = 'disconnected' then 'disconnected' else 'revoked' end,
    refresh_state = 'unavailable', refresh_code = p_code,
    detail_consent_selection_version = null, detail_consent_at = null,
    updated_at = clock_timestamp()
    where id = source_row.id;
  update public.project_github_refresh_runs set status = 'canceled', terminal_code = p_code, finished_at = clock_timestamp()
    where source_id = source_row.id and status = 'running';
  return jsonb_build_object('outcome', 'completed', 'code', p_code);
end $$;

revoke all on function public.select_project_github_source(uuid,uuid,uuid,uuid,bigint,bigint,text,text,text,text,text,uuid,boolean,boolean) from public, anon, authenticated;
revoke all on function public.claim_project_github_refresh(uuid,uuid,uuid,text,timestamptz) from public, anon, authenticated;
revoke all on function public.authorize_project_github_model(uuid,uuid,numeric,timestamptz) from public, anon, authenticated;
revoke all on function public.write_project_github_facts(uuid,uuid,text,text,text,text,text,jsonb) from public, anon, authenticated;
revoke all on function public.finish_project_github_refresh(uuid,uuid,text,text,text,text,text,text,text) from public, anon, authenticated;
revoke all on function public.disconnect_project_github_source(uuid,uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.select_project_github_source(uuid,uuid,uuid,uuid,bigint,bigint,text,text,text,text,text,uuid,boolean,boolean) to service_role;
grant execute on function public.claim_project_github_refresh(uuid,uuid,uuid,text,timestamptz) to service_role;
grant execute on function public.authorize_project_github_model(uuid,uuid,numeric,timestamptz) to service_role;
grant execute on function public.write_project_github_facts(uuid,uuid,text,text,text,text,text,jsonb) to service_role;
grant execute on function public.finish_project_github_refresh(uuid,uuid,text,text,text,text,text,text,text) to service_role;
grant execute on function public.disconnect_project_github_source(uuid,uuid,uuid,text) to service_role;
