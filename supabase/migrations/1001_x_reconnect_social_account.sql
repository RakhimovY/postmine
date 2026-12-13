begin;

create or replace function public.reconnect_social_account(
  p_user_id uuid,
  p_workspace_id uuid,
  p_platform public.platform,
  p_account_ref text,
  p_display_name text,
  p_language text,
  p_encrypted_credentials text,
  p_token_expires_at timestamptz,
  p_meta jsonb
) returns public.social_accounts
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_active public.social_accounts%rowtype;
  v_connected public.social_accounts%rowtype;
begin
  if p_platform is distinct from 'x'::public.platform then
    raise exception using
      errcode = '22023',
      message = 'reconnect_social_account: only x is supported';
  end if;

  if nullif(p_meta ->> 'xUserId', '') is null then
    raise exception using
      errcode = '22023',
      message = 'reconnect_social_account: xUserId is required';
  end if;

  perform 1
    from public.workspaces
   where id = p_workspace_id
     and owner_id = p_user_id
   for update;

  if not found then
    raise exception using
      errcode = '42501',
      message = 'reconnect_social_account: workspace ownership mismatch';
  end if;

  select *
    into v_active
    from public.social_accounts
   where workspace_id = p_workspace_id
     and platform = p_platform
     and disconnected_at is null
   for update;

  if found then
    if (v_active.meta ->> 'xUserId') is distinct from (p_meta ->> 'xUserId')
       and v_active.status not in ('expired'::public.account_status, 'expiring'::public.account_status)
    then
      raise exception using
        errcode = '23505',
        message = 'reconnect_social_account: different healthy account already connected';
    end if;

    update public.social_accounts
       set disconnected_at = now(),
           encrypted_credentials = ''
     where id = v_active.id;
  end if;

  insert into public.social_accounts (
    workspace_id,
    platform,
    account_ref,
    display_name,
    language,
    encrypted_credentials,
    token_expires_at,
    meta
  ) values (
    p_workspace_id,
    p_platform,
    p_account_ref,
    p_display_name,
    p_language,
    p_encrypted_credentials,
    p_token_expires_at,
    p_meta
  )
  returning * into v_connected;

  return v_connected;
end;
$$;

revoke execute on function public.reconnect_social_account(
  uuid, uuid, public.platform, text, text, text, text, timestamptz, jsonb
) from public, anon, authenticated;
grant execute on function public.reconnect_social_account(
  uuid, uuid, public.platform, text, text, text, text, timestamptz, jsonb
) to service_role;

commit;
