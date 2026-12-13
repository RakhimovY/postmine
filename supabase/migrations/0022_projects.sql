

create table if not exists projects (
  id            uuid        primary key default gen_random_uuid(),
  workspace_id  uuid        not null references workspaces(id) on delete cascade,
  name          text        not null,
  url           text,                                    -- moves off workspaces.url (08:19)
  is_default    boolean     not null default false,
  last_opportunity_find_at timestamptz,                  -- moves off workspaces (20:43); per-project X-read gate
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint projects_id_workspace_uniq unique (id, workspace_id)  -- enables the composite FK from children
);

create unique index if not exists projects_one_default_per_ws
  on projects (workspace_id) where is_default;
create index if not exists projects_workspace_id on projects (workspace_id);

drop trigger if exists projects_touch on projects;
create trigger projects_touch
  before update on projects
  for each row execute function touch_updated_at();


alter table projects enable row level security;

drop policy if exists projects_select on projects;
create policy projects_select on projects for select
  using (workspace_id in (select private.user_workspace_ids()));


revoke insert, update, delete on public.projects from anon, authenticated;


create or replace function private.ensure_default_project(p_workspace_id uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  proj_id uuid;
begin
  select id into proj_id from projects where workspace_id = p_workspace_id and is_default limit 1;
  if proj_id is not null then
    return proj_id;
  end if;

  insert into projects (workspace_id, name, url, is_default, last_opportunity_find_at)
  select w.id,
         coalesce(nullif(btrim(pp.name), ''), nullif(btrim(w.name), ''), 'My project'),
         w.url,
         true,
         w.last_opportunity_find_at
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


insert into projects (workspace_id, name, url, is_default, last_opportunity_find_at)
select w.id,
       coalesce(nullif(btrim(pp.name), ''), nullif(btrim(w.name), ''), 'My project'),
       w.url,
       true,
       w.last_opportunity_find_at
  from workspaces w
  left join project_profiles pp on pp.workspace_id = w.id
 where not exists (select 1 from projects p where p.workspace_id = w.id and p.is_default);


create or replace function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  ws_id uuid;
begin
  insert into workspaces (owner_id, name, slug)
    values (new.id, 'My workspace', 'ws-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10))
    returning id into ws_id;
  insert into workspace_members (workspace_id, user_id, role)
    values (ws_id, new.id, 'owner')
    on conflict (workspace_id, user_id) do nothing;
  insert into billing_account (owner_id)
    values (new.id)
    on conflict (owner_id) do nothing;
  perform private.ensure_default_project(ws_id);
  return new;
exception when others then
  raise warning 'handle_new_user failed for user %: %', new.id, sqlerrm;
  return new;
end;
$$;

create or replace function ensure_workspace(p_user_id uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  ws_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext(p_user_id::text));

  select id into ws_id
    from workspaces
   where owner_id = p_user_id
   order by created_at
   limit 1;

  if ws_id is null then
    insert into workspaces (owner_id, name, slug)
      values (p_user_id, 'My workspace', 'ws-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10))
      returning id into ws_id;
  end if;

  insert into workspace_members (workspace_id, user_id, role)
    values (ws_id, p_user_id, 'owner')
    on conflict (workspace_id, user_id) do nothing;

  insert into billing_account (owner_id)
    values (p_user_id)
    on conflict (owner_id) do nothing;

  perform private.ensure_default_project(ws_id);

  return ws_id;
end;
$$;
