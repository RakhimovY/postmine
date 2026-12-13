
create or replace function unschedule_post(p_post_id uuid, p_workspace_id uuid)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_updated uuid;
begin
  update posts
     set status = 'draft',
         scheduled_at = null
   where id = p_post_id
     and workspace_id = p_workspace_id
     and status in ('scheduled','blocked')
     and not post_partially_published(id)
  returning id into v_updated;

  return v_updated is not null;
end;
$$;

create or replace function delete_post(p_post_id uuid, p_workspace_id uuid)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_deleted uuid;
begin
  delete from posts
   where id = p_post_id
     and workspace_id = p_workspace_id
     and status in ('draft','scheduled','blocked')
     and not post_partially_published(id)
  returning id into v_deleted;

  return v_deleted is not null;
end;
$$;

revoke execute on function unschedule_post(uuid, uuid) from public, anon, authenticated;
revoke execute on function delete_post(uuid, uuid)     from public, anon, authenticated;
grant  execute on function unschedule_post(uuid, uuid) to service_role;
grant  execute on function delete_post(uuid, uuid)     to service_role;
