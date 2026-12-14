-- Only installed by local replay. Keep the hosted charge-and-save RPC separate.
create function public.selfhost_studio_manual_post_commit(p_user uuid, p_workspace uuid, p_run uuid,
  p_day date, p_call text, p_index int, p_post jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  held public.studio_posts;
  v_post uuid;
begin
  perform private.billing_lock_owner(p_user);
  if not exists (select from public.workspaces where id = p_workspace and owner_id = p_user)
    or not exists (select from public.studio_runs where id = p_run and user_id = p_user and kind = 'manual') then
    raise exception 'invalid_studio_scope';
  end if;
  select p.* into held from public.studio_manual_saves s join public.studio_posts p on p.id = s.post_id
    where s.user_id = p_user and s.request_id = p_call and s.post_index = p_index;
  if found then
    if (held.user_id, held.workspace_id, held.text, held.about, held.about_label, held.shape)
      is distinct from (p_user, p_workspace, p_post->>'text', p_post->>'about', p_post->>'about_label', p_post->>'shape') then
      raise exception 'studio_save_conflict';
    end if;
    return jsonb_build_object('status', 'replay', 'postId', held.id);
  end if;
  insert into public.studio_posts (user_id, workspace_id, run_id, about, about_label, shape, text, local_day)
    values (p_user, p_workspace, p_run, p_post->>'about', p_post->>'about_label', p_post->>'shape', p_post->>'text', p_day)
    returning id into v_post;
  insert into public.studio_manual_saves (user_id, request_id, post_index, post_id) values (p_user, p_call, p_index, v_post);
  return jsonb_build_object('status', 'saved', 'postId', v_post);
end $$;

revoke all on function public.selfhost_studio_manual_post_commit(uuid, uuid, uuid, date, text, int, jsonb) from public, anon, authenticated;
grant execute on function public.selfhost_studio_manual_post_commit(uuid, uuid, uuid, date, text, int, jsonb) to service_role;
