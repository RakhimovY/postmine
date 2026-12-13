alter table project_fact_candidates drop constraint if exists project_fact_candidates_kind_check;
alter table project_fact_candidates add constraint project_fact_candidates_kind_check
  check (kind in ('client_story', 'founder_experience'));
alter table project_fact_candidates add column confidence numeric not null default 0.7
  check (confidence >= 0 and confidence <= 1);
alter table project_fact_candidates add column contains_third_party_pii boolean not null default true;
alter table project_fact_candidates add column classified_at timestamptz;
update project_fact_candidates
  set dedupe_hash = encode(sha256(convert_to(origin, 'UTF8') || '\x00'::bytea || convert_to(source_ref, 'UTF8')), 'hex')
  where origin in ('x', 'reddit');
create unique index project_fact_candidates_social_source_identity
  on project_fact_candidates(project_id, origin, source_ref)
  where origin in ('x', 'reddit');

alter table project_case_search_attempts drop constraint if exists project_case_search_attempts_result_check;
alter table project_case_search_attempts add constraint project_case_search_attempts_result_check
  check (result in ('claimed', 'found', 'not_found', 'partial'));

create or replace function claim_project_case_search(p_project_id uuid, p_workspace_id uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare claimed_id uuid;
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;
  if exists (select 1 from project_case_search_attempts where project_id = p_project_id
    and result <> 'partial' and searched_at > now() - interval '7 days') then return null; end if;
  if exists (select 1 from project_case_search_attempts where project_id = p_project_id
    and result = 'partial' and searched_at > now() - interval '6 hours') then return null; end if;
  if (select count(*) from project_case_search_attempts where project_id = p_project_id
    and result = 'partial' and searched_at > now() - interval '7 days') >= 3 then return null; end if;
  insert into project_case_search_attempts(project_id, workspace_id) values (p_project_id, p_workspace_id)
    returning id into claimed_id;
  return claimed_id;
end $$;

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
    p_project_id, p_workspace_id, p_created_by, p_subject_key, candidate.kind, candidate.quote,
    'slow', candidate.origin, candidate.source_ref, candidate.quote, candidate.confidence, p_observed_at,
    candidate.contains_third_party_pii
  );
  update project_fact_candidates set status = 'confirmed', confirmed_fact_id = fact_row.id
    where id = candidate.id;
  return next fact_row;
end $$;
