create or replace function public.extension_session_is_live(p_user uuid, p_session uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  return exists (
    select 1 from auth.sessions s
    where s.id = p_session and s.user_id = p_user
      and (s.not_after is null or pg_catalog.now() < s.not_after)
      and (s.refresh_token_hmac_key is not null or exists (
        select 1 from auth.refresh_tokens r where r.session_id = s.id and r.revoked = false
      ))
  );
end;
$$;
revoke all on function public.extension_session_is_live(uuid, uuid) from public, anon, authenticated;
grant execute on function public.extension_session_is_live(uuid, uuid) to service_role;
