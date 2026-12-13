
alter table project_documents add column if not exists is_edited boolean not null default false;
alter table project_documents add column if not exists edited_at timestamptz;
alter table project_documents add column if not exists generated_at timestamptz;

create unique index if not exists project_documents_project_kind_uniq
  on project_documents (project_id, kind);
drop index if exists project_documents_project_kind;
