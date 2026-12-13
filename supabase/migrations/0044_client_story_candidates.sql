alter table project_facts drop constraint if exists project_facts_source_kind_check;
alter table project_facts add constraint project_facts_source_kind_check
  check (source_kind in ('site', 'github', 'user', 'analytics', 'x', 'reddit'));

create table project_fact_candidates (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  workspace_id uuid not null,
  kind text not null check (kind = 'client_story'),
  origin text not null check (origin in ('site', 'x', 'reddit')),
  quote text not null check (btrim(quote) <> ''),
  source_ref text not null check (btrim(source_ref) <> ''),
  dedupe_hash text not null check (dedupe_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'dismissed')),
  confirmed_fact_id uuid references project_facts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint project_fact_candidates_owner_fk foreign key (project_id, workspace_id)
    references projects(id, workspace_id) on delete cascade,
  unique(project_id, dedupe_hash)
);
create index project_fact_candidates_project on project_fact_candidates(project_id, status, created_at desc);
create trigger project_fact_candidates_touch before update on project_fact_candidates
  for each row execute function touch_updated_at();

create table project_case_search_attempts (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  workspace_id uuid not null,
  searched_at timestamptz not null default now(),
  sources_tried text[] not null default '{}',
  result text not null default 'claimed' check (result in ('claimed', 'found', 'not_found')),
  found_count integer not null default 0 check (found_count >= 0),
  constraint project_case_search_attempts_owner_fk foreign key (project_id, workspace_id)
    references projects(id, workspace_id) on delete cascade
);
create index project_case_search_attempts_project on project_case_search_attempts(project_id, searched_at desc);

alter table project_fact_candidates enable row level security;
alter table project_case_search_attempts enable row level security;
create policy project_fact_candidates_select on project_fact_candidates for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy project_case_search_attempts_select on project_case_search_attempts for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy project_fact_candidates_permanent_users_only on project_fact_candidates
  as restrictive for all using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy project_case_search_attempts_permanent_users_only on project_case_search_attempts
  as restrictive for all using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
revoke insert, update, delete on project_fact_candidates, project_case_search_attempts from anon, authenticated;

create or replace function claim_project_case_search(p_project_id uuid, p_workspace_id uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare claimed_id uuid;
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;
  if exists (select 1 from project_case_search_attempts where project_id = p_project_id and searched_at > now() - interval '7 days') then
    return null;
  end if;
  insert into project_case_search_attempts(project_id, workspace_id) values (p_project_id, p_workspace_id)
    returning id into claimed_id;
  return claimed_id;
end $$;
revoke all on function claim_project_case_search(uuid, uuid) from public, anon, authenticated;
grant execute on function claim_project_case_search(uuid, uuid) to service_role;

create or replace function confirm_project_client_story_candidate(
  p_candidate_id uuid, p_project_id uuid, p_workspace_id uuid, p_created_by uuid,
  p_subject_key text, p_observed_at timestamptz
) returns setof project_facts language plpgsql security definer set search_path = public as $$
declare candidate project_fact_candidates%rowtype; fact_row project_facts%rowtype;
begin
  select * into candidate from project_fact_candidates
    where id = p_candidate_id and project_id = p_project_id and workspace_id = p_workspace_id
      and status = 'pending' for update;
  if not found then return; end if;
  select * into fact_row from upsert_project_fact(
    p_project_id, p_workspace_id, p_created_by, p_subject_key, 'client_story', candidate.quote,
    'slow', candidate.origin, candidate.source_ref, candidate.quote, 1, p_observed_at, true
  );
  update project_fact_candidates set status = 'confirmed', confirmed_fact_id = fact_row.id
    where id = candidate.id;
  return next fact_row;
end $$;
revoke all on function confirm_project_client_story_candidate(uuid, uuid, uuid, uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function confirm_project_client_story_candidate(uuid, uuid, uuid, uuid, text, timestamptz) to service_role;
