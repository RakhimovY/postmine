
create table if not exists project_facts (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  workspace_id uuid not null,
  subject_key text not null check (btrim(subject_key) <> ''),
  kind text not null check (kind in ('product_fact', 'founder_experience', 'client_story', 'metric_result')),
  value text not null check (btrim(value) <> ''),
  volatility text not null check (volatility in ('permanent', 'slow', 'volatile', 'event')),
  source_kind text not null check (source_kind in ('site', 'github', 'user', 'analytics')),
  source_ref text,
  evidence_quote text not null check (btrim(evidence_quote) <> ''),
  confidence double precision not null check (confidence >= 0 and confidence <= 1),
  observed_at timestamptz not null,
  status text not null default 'active' check (status in ('active', 'superseded', 'retracted')),
  supersedes_fact_id uuid,
  contains_third_party_pii boolean not null default false,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint project_facts_project_owner_fk foreign key (project_id, workspace_id)
    references projects(id, workspace_id) on delete cascade,
  constraint project_facts_row_owner_uniq unique (id, project_id, workspace_id),
  constraint project_facts_supersedes_same_owner_fk foreign key (supersedes_fact_id, project_id, workspace_id)
    references project_facts(id, project_id, workspace_id)
);

create unique index if not exists project_facts_one_active_subject
  on project_facts(project_id, subject_key) where status = 'active';
create index if not exists project_facts_workspace_project on project_facts(workspace_id, project_id);

drop trigger if exists project_facts_touch on project_facts;
create trigger project_facts_touch before update on project_facts
  for each row execute function touch_updated_at();

create table if not exists project_chat_turns (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  workspace_id uuid not null,
  conversation_id uuid not null,
  pinned_card_id uuid,
  role text not null check (role in ('user', 'assistant', 'system')),
  content text not null check (btrim(content) <> ''),
  fact_ids uuid[] not null default '{}',
  created_at timestamptz not null default now(),
  constraint project_chat_turns_project_owner_fk foreign key (project_id, workspace_id)
    references projects(id, workspace_id) on delete cascade
);
create index if not exists project_chat_turns_conversation
  on project_chat_turns(project_id, conversation_id, created_at);

alter table project_profiles add column if not exists user_edited_fields text[] not null default '{}';

alter table project_facts enable row level security;
alter table project_chat_turns enable row level security;
drop policy if exists project_facts_select on project_facts;
create policy project_facts_select on project_facts for select
  using (workspace_id in (select private.user_workspace_ids()));
drop policy if exists project_chat_turns_select on project_chat_turns;
create policy project_chat_turns_select on project_chat_turns for select
  using (workspace_id in (select private.user_workspace_ids()));

revoke insert, update, delete on project_facts, project_chat_turns from anon, authenticated;

create or replace function public.upsert_project_fact(
  p_project_id uuid, p_workspace_id uuid, p_created_by uuid, p_subject_key text,
  p_kind text, p_value text, p_volatility text, p_source_kind text, p_source_ref text,
  p_evidence_quote text, p_confidence double precision, p_observed_at timestamptz,
  p_contains_third_party_pii boolean
) returns setof project_facts
language plpgsql security definer set search_path = public as $$
declare previous_id uuid;
begin
  perform 1 from projects where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  select id into previous_id from project_facts
    where project_id = p_project_id and subject_key = p_subject_key and status = 'active'
    for update;
  if previous_id is not null then
    update project_facts set status = 'superseded' where id = previous_id;
  end if;

  return query insert into project_facts (
    project_id, workspace_id, subject_key, kind, value, volatility, source_kind, source_ref,
    evidence_quote, confidence, observed_at, supersedes_fact_id,
    contains_third_party_pii, created_by
  ) values (
    p_project_id, p_workspace_id, p_subject_key, p_kind, p_value, p_volatility,
    p_source_kind, p_source_ref, p_evidence_quote, p_confidence, p_observed_at,
    previous_id, p_contains_third_party_pii, p_created_by
  ) returning *;
end $$;
revoke all on function public.upsert_project_fact(uuid, uuid, uuid, text, text, text, text, text, text, text, double precision, timestamptz, boolean) from public, anon, authenticated;
grant execute on function public.upsert_project_fact(uuid, uuid, uuid, text, text, text, text, text, text, text, double precision, timestamptz, boolean) to service_role;

create or replace function public.patch_project_profile_with_markers(
  p_project_id uuid, p_workspace_id uuid, p_patch jsonb, p_edited_fields text[]
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from projects
    where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  update project_profiles set
    category = case when p_patch ? 'category' then p_patch->>'category' else category end,
    description = case when p_patch ? 'description' then p_patch->>'description' else description end,
    pain_terms = case when p_patch ? 'pain_terms' then array(select jsonb_array_elements_text(p_patch->'pain_terms')) else pain_terms end,
    socials = coalesce(socials, '{}'::jsonb) || coalesce(p_patch->'socials', '{}'::jsonb),
    user_edited_fields = array(select distinct unnest(user_edited_fields || p_edited_fields) order by 1)
  where project_id = p_project_id and workspace_id = p_workspace_id;
end $$;
revoke all on function public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.patch_project_profile_with_markers(uuid, uuid, jsonb, text[]) to service_role;

drop policy if exists project_facts_permanent_users_only on project_facts;
create policy project_facts_permanent_users_only on project_facts as restrictive for all
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
drop policy if exists project_chat_turns_permanent_users_only on project_chat_turns;
create policy project_chat_turns_permanent_users_only on project_chat_turns as restrictive for all
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
