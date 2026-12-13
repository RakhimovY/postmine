
create or replace function private.ensure_default_project(p_workspace_id uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  proj_id uuid;
begin
  select id into proj_id from projects where workspace_id = p_workspace_id and is_default limit 1;
  if proj_id is not null then
    return proj_id;
  end if;

  insert into projects (workspace_id, name, is_default)
  select w.id,
         coalesce(nullif(btrim(pp.name), ''), nullif(btrim(w.name), ''), 'My project'),
         true
    from workspaces w
    left join project_profiles pp on pp.workspace_id = w.id
   where w.id = p_workspace_id
  on conflict (workspace_id) where is_default do nothing
  returning id into proj_id;

  if proj_id is null then
    select id into proj_id from projects where workspace_id = p_workspace_id and is_default limit 1;
  end if;

  return proj_id;
end;
$$;

do $$
begin
  if to_regclass('public.approvals') is not null then
    drop policy if exists approvals_select on approvals;
    drop policy if exists approvals_insert on approvals;
    drop policy if exists approvals_update on approvals;
    drop policy if exists approvals_delete on approvals;
  end if;

  if to_regclass('public.invites') is not null then
    drop policy if exists invites_select on invites;
    drop policy if exists invites_insert on invites;
    drop policy if exists invites_update on invites;
    drop policy if exists invites_delete on invites;
  end if;

  if to_regclass('public.connect_invites') is not null then
    drop policy if exists connect_invites_select on connect_invites;
    drop policy if exists connect_invites_insert on connect_invites;
    drop policy if exists connect_invites_update on connect_invites;
    drop policy if exists connect_invites_delete on connect_invites;
  end if;
end $$;

drop table if exists approvals;
drop table if exists invites;
drop table if exists connect_invites;

alter table if exists workspaces
  drop column if exists client_email,
  drop column if exists approval_required,
  drop column if exists status,
  drop column if exists url,
  drop column if exists last_opportunity_find_at;
