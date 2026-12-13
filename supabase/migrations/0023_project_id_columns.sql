

alter table project_profiles add column if not exists project_id uuid;
update project_profiles c set project_id = p.id
  from projects p where p.workspace_id = c.workspace_id and p.is_default and c.project_id is null;
alter table project_profiles alter column project_id set not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'project_profiles_project_fk') then
    alter table project_profiles add constraint project_profiles_project_fk
      foreign key (project_id, workspace_id) references projects (id, workspace_id) on delete cascade;
  end if;
end $$;

alter table project_documents add column if not exists project_id uuid;
update project_documents c set project_id = p.id
  from projects p where p.workspace_id = c.workspace_id and p.is_default and c.project_id is null;
alter table project_documents alter column project_id set not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'project_documents_project_fk') then
    alter table project_documents add constraint project_documents_project_fk
      foreign key (project_id, workspace_id) references projects (id, workspace_id) on delete cascade;
  end if;
end $$;
create index if not exists project_documents_project_id on project_documents (project_id);
create index if not exists project_documents_project_kind on project_documents (project_id, kind);
grant select (project_id) on public.project_documents to authenticated;

alter table project_competitors add column if not exists project_id uuid;
update project_competitors c set project_id = p.id
  from projects p where p.workspace_id = c.workspace_id and p.is_default and c.project_id is null;
alter table project_competitors alter column project_id set not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'project_competitors_project_fk') then
    alter table project_competitors add constraint project_competitors_project_fk
      foreign key (project_id, workspace_id) references projects (id, workspace_id) on delete cascade;
  end if;
end $$;
create index if not exists project_competitors_project_id on project_competitors (project_id);
create index if not exists project_competitors_project_rank on project_competitors (project_id, rank);

alter table project_audit_results add column if not exists project_id uuid;
update project_audit_results c set project_id = p.id
  from projects p where p.workspace_id = c.workspace_id and p.is_default and c.project_id is null;
alter table project_audit_results alter column project_id set not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'project_audit_results_project_fk') then
    alter table project_audit_results add constraint project_audit_results_project_fk
      foreign key (project_id, workspace_id) references projects (id, workspace_id) on delete cascade;
  end if;
end $$;

alter table parse_jobs add column if not exists project_id uuid;
update parse_jobs c set project_id = p.id
  from projects p where p.workspace_id = c.workspace_id and p.is_default and c.project_id is null;
alter table parse_jobs alter column project_id set not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'parse_jobs_project_fk') then
    alter table parse_jobs add constraint parse_jobs_project_fk
      foreign key (project_id, workspace_id) references projects (id, workspace_id) on delete cascade;
  end if;
end $$;
create index if not exists parse_jobs_project_id on parse_jobs (project_id);
create index if not exists parse_jobs_project_active on parse_jobs (project_id, created_at desc)
  where status in ('queued', 'running');

alter table agents_feed add column if not exists project_id uuid;
update agents_feed c set project_id = p.id
  from projects p where p.workspace_id = c.workspace_id and p.is_default and c.project_id is null;
alter table agents_feed alter column project_id set not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'agents_feed_project_fk') then
    alter table agents_feed add constraint agents_feed_project_fk
      foreign key (project_id, workspace_id) references projects (id, workspace_id) on delete cascade;
  end if;
end $$;
create index if not exists agents_feed_project_platform_status on agents_feed (project_id, platform, status);
create index if not exists agents_feed_project_platform_hash on agents_feed (project_id, platform, content_hash);
