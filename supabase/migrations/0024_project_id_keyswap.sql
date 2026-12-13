
do $$
begin
  if not exists (
    select 1
    from pg_index i
    join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
    where i.indrelid = 'public.project_profiles'::regclass
      and i.indisprimary
      and a.attname = 'project_id'
  ) then
    alter table project_profiles drop constraint if exists project_profiles_pkey;
    alter table project_profiles add constraint project_profiles_pkey primary key (project_id);
  end if;
end $$;

create index if not exists project_profiles_workspace_id on project_profiles (workspace_id);

alter table project_audit_results drop constraint if exists project_audit_results_workspace_uniq;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'project_audit_results_project_uniq') then
    alter table project_audit_results add constraint project_audit_results_project_uniq unique (project_id);
  end if;
end $$;

drop index if exists agents_feed_ws_source_external_uniq;         -- 15:65 (workspace, source_external_id)
create unique index if not exists agents_feed_project_source_external_uniq
  on agents_feed (project_id, source_external_id)
  where source_external_id is not null;

drop index if exists agents_feed_one_current_post;                -- 19:62 (workspace, platform) current post
create unique index if not exists agents_feed_project_one_current_post
  on agents_feed (project_id, platform)
  where type = 'post' and status = 'current';
