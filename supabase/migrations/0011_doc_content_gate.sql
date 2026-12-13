
revoke select on public.project_documents from anon;
revoke select on public.project_documents from authenticated;

grant select (id, workspace_id, kind, title, is_free, created_at)
  on public.project_documents to authenticated;
