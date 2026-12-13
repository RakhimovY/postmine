begin;


create or replace function public.persist_x_connection(
  p_user_id uuid,
  p_workspace_id uuid,
  p_account_ref text,
  p_display_name text,
  p_language text,
  p_encrypted_credentials text,
  p_token_expires_at timestamptz,
  p_meta jsonb,
  p_consent_requested boolean
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_active public.social_accounts%rowtype;
  v_account public.social_accounts%rowtype;
  v_meta jsonb;
  v_scopes jsonb;
  v_consent_at timestamptz;
begin
  v_meta := coalesce(p_meta, '{}'::jsonb) || jsonb_build_object('lastValidatedAt', now());

  select sa.*
    into v_active
    from public.social_accounts sa
    join public.workspaces w
      on w.id = sa.workspace_id
     and w.owner_id = p_user_id
   where sa.workspace_id = p_workspace_id
     and sa.platform = 'x'::public.platform
     and sa.disconnected_at is null;

  if found
     and nullif(p_meta ->> 'xUserId', '') is not null
     and (v_active.meta ->> 'xUserId') is not distinct from (p_meta ->> 'xUserId')
  then
    update public.social_accounts
       set account_ref = p_account_ref,
           display_name = p_display_name,
           encrypted_credentials = p_encrypted_credentials,
           token_expires_at = p_token_expires_at,
           status = 'ok',
           meta = v_meta,
           updated_at = now()
     where id = v_active.id
       and disconnected_at is null
     returning * into v_account;

    if v_account.id is null then
      v_account := public.reconnect_social_account(
        p_user_id,
        p_workspace_id,
        'x'::public.platform,
        p_account_ref,
        p_display_name,
        p_language,
        p_encrypted_credentials,
        p_token_expires_at,
        v_meta
      );
    end if;

  elsif found
    and (
      exists (
        select 1
          from public.post_targets t
         where t.account_id = v_active.id
           and t.status not in ('published', 'failed', 'skipped')
      )
      or exists (
        select 1
          from public.post_schedule_plans pl
         where pl.account_id = v_active.id
           and pl.lifecycle <> 'canceled'
      )
    )
  then
    raise exception using
      errcode = '23505',
      message = 'persist_x_connection: different X account with outstanding publish work';

  else
    v_account := public.reconnect_social_account(
      p_user_id,
      p_workspace_id,
      'x'::public.platform,
      p_account_ref,
      p_display_name,
      p_language,
      p_encrypted_credentials,
      p_token_expires_at,
      v_meta
    );
  end if;

  v_scopes := coalesce(v_meta -> 'granted_scopes', '[]'::jsonb);
  if coalesce(p_consent_requested, false) and v_scopes @> '["bookmark.read"]'::jsonb then
    insert into public.x_bookmark_syncs (user_id, workspace_id, consent_at, revoked_at, updated_at)
    values (p_user_id, p_workspace_id, now(), null, now())
    on conflict (user_id, workspace_id) do update
      set consent_at = excluded.consent_at,
          revoked_at = null,
          updated_at = excluded.updated_at;
  end if;

  select s.consent_at
    into v_consent_at
    from public.x_bookmark_syncs s
   where s.user_id = p_user_id
     and s.workspace_id = p_workspace_id;

  return jsonb_build_object(
    'account', to_jsonb(v_account),
    'consent_at', to_jsonb(v_consent_at)
  );
end;
$$;

revoke execute on function public.persist_x_connection(
  uuid, uuid, text, text, text, text, timestamptz, jsonb, boolean
) from public, anon, authenticated;
grant execute on function public.persist_x_connection(
  uuid, uuid, text, text, text, text, timestamptz, jsonb, boolean
) to service_role;

comment on function public.persist_x_connection(
  uuid, uuid, text, text, text, text, timestamptz, jsonb, boolean
) is 'one transaction persisting the X connection credentials (via public.reconnect_social_account) and, for a proven bookmark.read grant, the bookmark consent; returns {account, consent_at}.';

commit;
