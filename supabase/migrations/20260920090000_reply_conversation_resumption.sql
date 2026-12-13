create or replace function public.ensure_reply_composer_conversation_identity(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_x_account_id text,
  p_target_post_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_conversation_id uuid;
begin
  perform 1 from public.projects p
    join public.workspace_members m on m.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and m.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;
  if p_x_account_id is null or p_target_post_id is null
    or p_x_account_id !~ '^[0-9]{1,20}$' or p_target_post_id !~ '^[0-9]{1,20}$' then
    raise exception 'reply_target_required';
  end if;
  perform 1 from public.social_accounts
    where workspace_id = p_workspace_id and platform = 'x' and disconnected_at is null
      and meta->>'xUserId' = p_x_account_id;
  if not found then raise exception 'reply_account_unavailable'; end if;
  perform 1 from public.replies_inbox_items
    where workspace_id = p_workspace_id and user_id = p_user_id
      and x_account_id = p_x_account_id and x_post_id = p_target_post_id;
  if not found then raise exception 'reply_target_unknown'; end if;

  perform pg_advisory_xact_lock(hashtextextended(
    concat_ws(':', p_workspace_id, p_user_id, p_project_id, p_x_account_id, p_target_post_id), 1132
  ));
  select id into v_conversation_id from public.composer_conversations
    where user_id = p_user_id and workspace_id = p_workspace_id and project_id = p_project_id
      and input_state #>> '{replySource,kind}' = 'reply_conversation'
      and input_state #>> '{replySource,xAccountId}' = p_x_account_id
      and input_state #>> '{replySource,targetPostId}' = p_target_post_id
    order by created_at, id
    limit 1;
  if v_conversation_id is null then
    insert into public.composer_conversations(user_id, workspace_id, project_id, promoted_at, input_state)
      values (p_user_id, p_workspace_id, p_project_id, now(), jsonb_build_object(
        'replySource', jsonb_build_object('kind', 'reply_conversation',
          'xAccountId', p_x_account_id, 'targetPostId', p_target_post_id)
      )) returning id into v_conversation_id;
  end if;
  return public.ensure_composer_conversation_identity(p_user_id, p_workspace_id, p_project_id, v_conversation_id);
end;
$$;

revoke all on function public.ensure_reply_composer_conversation_identity(uuid, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.ensure_reply_composer_conversation_identity(uuid, uuid, uuid, text, text) to service_role;
