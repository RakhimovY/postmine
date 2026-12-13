begin;


create or replace function public.merge_social_account_meta(
  p_account_id uuid,
  p_patch jsonb,
  p_remove_keys text[] default '{}'
) returns void
language sql
security definer
set search_path = ''
as $$
  update public.social_accounts
     set meta = (coalesce(meta, '{}'::jsonb) || coalesce(p_patch, '{}'::jsonb))
                - coalesce(p_remove_keys, '{}'::text[]),
         updated_at = now()
   where id = p_account_id
     and disconnected_at is null;
$$;

revoke execute on function public.merge_social_account_meta(uuid, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.merge_social_account_meta(uuid, jsonb, text[]) to service_role;

comment on function public.merge_social_account_meta(uuid, jsonb, text[]) is 'merge a jsonb patch into a LIVE social_accounts.meta and remove the named keys, without ever replacing the column (so a stale writer cannot revert a key another writer erased).';

commit;
