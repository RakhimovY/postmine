
drop function if exists public.studio_first_run_claim(uuid, uuid);

create or replace function public.studio_first_run_claim(p_user uuid, p_workspace uuid, p_run uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.studio_accounts (user_id, workspace_id, first_run_used) values (p_user, p_workspace, true)
    on conflict (user_id) do update set first_run_used = true where public.studio_accounts.first_run_used = false;
  if not found then return false; end if;
  update public.studio_runs set free = true
    where id = p_run and user_id = p_user and posts_done = 0 and credits = 0;
  if not found then raise exception 'studio_run_not_fresh' using errcode = 'P0001'; end if;
  return true;
end $$;

revoke all on function public.studio_first_run_claim(uuid, uuid, uuid) from public, anon, authenticated;
