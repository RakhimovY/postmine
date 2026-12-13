begin;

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
  v_own_post boolean := false;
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
  if not found then
    select exists (
      select 1 from public.post_targets t
      join public.posts p on p.id = t.post_id
      join public.social_accounts a on a.id = t.account_id
      where p.workspace_id = p_workspace_id and t.status = 'published' and t.platform = 'x'
        and t.remote_post_id = p_target_post_id and a.workspace_id = p_workspace_id
        and a.platform = 'x' and a.disconnected_at is null and a.meta->>'xUserId' = p_x_account_id
    ) or exists (
      select 1 from public.x_own_posts
      where workspace_id = p_workspace_id and x_user_id = p_x_account_id and post_id = p_target_post_id
    ) into v_own_post;
    if not v_own_post then raise exception 'reply_target_unknown'; end if;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(
    concat_ws(':', p_workspace_id, p_user_id, p_project_id, p_x_account_id, p_target_post_id), 1132
  ));
  select id into v_conversation_id from public.composer_conversations
    where user_id = p_user_id and workspace_id = p_workspace_id and project_id = p_project_id
      and input_state #>> '{replySource,kind}' = 'reply_conversation'
      and input_state #>> '{replySource,xAccountId}' = p_x_account_id
      and input_state #>> '{replySource,targetPostId}' = p_target_post_id
    and coalesce(input_state #>> '{replySource,targetKind}', 'inbox') = case when v_own_post then 'own_post' else 'inbox' end
    order by created_at, id
    limit 1;
  if v_conversation_id is null and v_own_post then
    insert into public.composer_conversations(user_id, workspace_id, project_id, promoted_at, input_state)
      values (p_user_id, p_workspace_id, p_project_id, now(), jsonb_build_object(
        'replySource', jsonb_build_object('kind', 'reply_conversation',
          'xAccountId', p_x_account_id, 'targetPostId', p_target_post_id, 'targetKind', 'own_post')
      )) returning id into v_conversation_id;
  end if;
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

create or replace function private.acquire_reply_dispatch_exclusion() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_workspace_id uuid;
  v_conversation_id uuid;
  v_bound boolean;
  v_target text;
  v_x_account_id text;
  v_holder uuid;
begin
  select workspace_id, conversation_id into v_workspace_id, v_conversation_id from public.posts where id = new.post_id;
  select coalesce(input_state #>> '{replySource,kind}' = 'reply_conversation', false) into v_bound
    from public.composer_conversations where id = v_conversation_id;
  if new.payload #>> '{publicationIntent,kind}' is distinct from 'reply' then
    if v_bound then raise exception 'reply_intent_missing'; end if;
    return new;
  end if;
  v_target := new.payload #>> '{publicationIntent,targetPostId}';
  if v_target is null or v_target !~ '^[0-9]{1,20}$' then raise exception 'reply_intent_missing'; end if;
  select meta->>'xUserId' into v_x_account_id from public.social_accounts
    where id = new.account_id and workspace_id = v_workspace_id and platform = 'x';
  if not found or v_x_account_id is null then raise exception 'reply_account_unavailable'; end if;
  perform pg_advisory_xact_lock(hashtextextended(concat_ws(':', v_workspace_id, new.account_id, v_target), 1606));
  select post_id into v_holder from public.reply_dispatch_exclusions
    where workspace_id = v_workspace_id and account_id = new.account_id and target_post_id = v_target;
  if v_holder = new.post_id then return new; end if; -- multi-step re-entry never refuses its own evidence
  if v_holder is not null then
    if new.payload #>> '{publicationIntent,targetKind}' = 'own_post' then
      raise exception 'reply_send_in_flight';
    end if;
    if exists(select 1 from public.post_targets where post_id = v_holder and account_id = new.account_id and status = 'published') then
      raise exception 'reply_already_answered';
    end if;
    raise exception 'reply_send_in_flight';
  end if;
  if new.payload #>> '{publicationIntent,targetKind}' is distinct from 'own_post' and exists(select 1 from public.replies_response_evidence
    where workspace_id = v_workspace_id and x_account_id = v_x_account_id and target_post_id = v_target and state = 'confirmed') then
    raise exception 'reply_already_answered';
  end if;
  insert into public.reply_dispatch_exclusions(workspace_id, account_id, target_post_id, post_id)
    values (v_workspace_id, new.account_id, v_target, new.post_id);
  return new;
end;
$$;

create or replace function private.release_reply_dispatch_exclusion() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.reply_dispatch_exclusions where post_id = new.post_id;
  return new;
end;
$$;
drop trigger release_reply_dispatch_exclusion on public.post_targets;
create trigger release_reply_dispatch_exclusion after update of status, dispatch_state, error_code, remote_post_id, segment_state on public.post_targets
  for each row when ((new.status in ('failed', 'skipped') and new.dispatch_state is null
    and new.error_code is distinct from 'publish_outcome_unknown' and new.remote_post_id is null
    and coalesce(jsonb_array_length(new.segment_state), 0) = 0)
    or (new.status = 'published' and new.dispatch_state is null
      and new.error_code is distinct from 'publish_outcome_unknown'
      and new.payload #>> '{publicationIntent,kind}' = 'reply'
      and new.payload #>> '{publicationIntent,targetKind}' = 'own_post'))
  execute function private.release_reply_dispatch_exclusion();

commit;
