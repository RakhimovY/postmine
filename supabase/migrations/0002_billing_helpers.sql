
create or replace function lookup_user_id_by_email(p_email text)
returns uuid
language sql security definer stable
set search_path = '' as $$
  select id
    from auth.users
   where lower(email) = lower(p_email)
   limit 1;
$$;

revoke execute on function lookup_user_id_by_email(text) from public, anon, authenticated;
grant  execute on function lookup_user_id_by_email(text) to service_role;
