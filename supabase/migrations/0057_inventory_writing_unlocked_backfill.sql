update public.project_profiles
set onboarding = jsonb_set(coalesce(onboarding, '{}'::jsonb), '{writing_unlocked}', 'true'::jsonb, true)
where onboarding->>'completed' = 'true'
  and coalesce(onboarding->>'writing_unlocked', 'false') <> 'true';

create or replace function public.unlock_project_inventory_writing(
  p_project_id uuid, p_workspace_id uuid
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from projects
    where id = p_project_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'project_not_found'; end if;

  update project_profiles
  set onboarding = jsonb_set(coalesce(onboarding, '{}'::jsonb), '{writing_unlocked}', 'true'::jsonb, true)
  where project_id = p_project_id and workspace_id = p_workspace_id;
end $$;

revoke all on function public.unlock_project_inventory_writing(uuid, uuid) from public, anon, authenticated;
grant execute on function public.unlock_project_inventory_writing(uuid, uuid) to service_role;
