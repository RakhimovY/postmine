begin;

alter table public.replies_authors add column followers_count bigint, add column verified boolean;

create table public.replies_author_skips (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null,
  author_id text not null check (author_id ~ '^[0-9]{1,20}$'),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id, x_account_id, author_id)
);
alter table public.replies_author_skips enable row level security;
revoke all on public.replies_author_skips from public, anon, authenticated;
grant select on public.replies_author_skips to anon, authenticated;
grant all on public.replies_author_skips to service_role;
create policy replies_author_skips_owner_select on public.replies_author_skips for select to anon, authenticated
  using (user_id = (select auth.uid()));
create policy replies_author_skips_permanent_select on public.replies_author_skips as restrictive for select to anon, authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create table public.reply_dispatch_exclusions (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  account_id uuid not null references public.social_accounts(id),
  target_post_id text not null check (target_post_id ~ '^[0-9]{1,20}$'),
  post_id uuid not null references public.posts(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (workspace_id, account_id, target_post_id)
);
create index reply_dispatch_exclusions_post on public.reply_dispatch_exclusions(post_id);
alter table public.reply_dispatch_exclusions enable row level security;
revoke all on public.reply_dispatch_exclusions from public, anon, authenticated;
grant all on public.reply_dispatch_exclusions to service_role;

alter table public.project_chat_turns
  add column authored_by text check (authored_by in ('user')),
  add column user_reply_idempotency_key uuid;
create unique index project_chat_turns_user_reply_key on public.project_chat_turns(user_id, user_reply_idempotency_key)
  where user_reply_idempotency_key is not null;

create function public.create_user_reply_draft(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_conversation_id uuid,
  p_text text, p_image_asset_id uuid, p_reply_idempotency_key uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_turn public.project_chat_turns%rowtype;
  v_conversation public.composer_conversations%rowtype;
  v_post_id uuid;
  v_turn_id uuid;
  v_hash text;
  v_images jsonb;
begin
  if p_reply_idempotency_key is null then raise exception 'invalid_body'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_reply_idempotency_key::text, 1605));
  select * into v_turn from public.project_chat_turns
    where user_id = p_user_id and user_reply_idempotency_key = p_reply_idempotency_key;
  if found then
    if v_turn.workspace_id <> p_workspace_id or v_turn.project_id <> p_project_id then raise exception 'invalid_body'; end if;
    return jsonb_build_object('turnId', v_turn.id, 'postId', v_turn.post_id);
  end if;
  perform 1 from public.projects p join public.workspace_members m on m.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and m.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;
  select * into v_conversation from public.composer_conversations
    where id = p_conversation_id and user_id = p_user_id and workspace_id = p_workspace_id and project_id = p_project_id for update;
  if not found then raise exception 'conversation_not_found'; end if;
  if v_conversation.input_state #>> '{replySource,kind}' is distinct from 'reply_conversation' then raise exception 'reply_only'; end if;
  if p_text is null or btrim(p_text) = '' or length(p_text) > 25000 then raise exception 'invalid_body'; end if;
  if p_image_asset_id is not null then
    perform 1 from public.post_image_assets a
      where a.id = p_image_asset_id and a.user_id = p_user_id and a.workspace_id = p_workspace_id
        and a.project_id = p_project_id and a.conversation_id = p_conversation_id and a.state = 'ready' for update;
    if not found then raise exception 'invalid_image'; end if;
  end if;
  v_hash := encode(extensions.digest(convert_to(p_text, 'UTF8'), 'sha256'), 'hex');
  insert into public.posts(workspace_id, project_id, author_id, conversation_id, source_text, content_hash, draft_revision)
    values (p_workspace_id, p_project_id, p_user_id, p_conversation_id, p_text, v_hash, 1) returning id into v_post_id;
  insert into public.project_chat_turns(project_id, workspace_id, user_id, conversation_id, role, content,
    source_text, draft_revision, draft_content_hash, post_id, authored_by, user_reply_idempotency_key)
    values (p_project_id, p_workspace_id, p_user_id, p_conversation_id, 'assistant',
      jsonb_build_object('text', p_text, 'chips', '[]'::jsonb, 'draftProposal', jsonb_build_object('mode', 'create', 'content', p_text))::text,
      p_text, 1, v_hash, v_post_id, 'user', p_reply_idempotency_key) returning id into v_turn_id;
  update public.posts set source_chat_turn_id = v_turn_id where id = v_post_id;
  if p_image_asset_id is not null then
    insert into public.post_image_refs(asset_id, post_id, ordinal, alt)
      values (p_image_asset_id, v_post_id, 0, coalesce((select alt from public.post_image_refs
        where conversation_id = p_conversation_id and asset_id = p_image_asset_id), ''));
    delete from public.post_image_refs where conversation_id = p_conversation_id and asset_id = p_image_asset_id;
    select jsonb_agg(jsonb_build_object('assetId', asset_id, 'alt', alt) order by ordinal) into v_images
      from public.post_image_refs where conversation_id = p_conversation_id;
    if v_images is not null then
      delete from public.post_image_refs where conversation_id = p_conversation_id;
      insert into public.post_image_refs(asset_id, conversation_id, ordinal, alt)
        select (item->>'assetId')::uuid, p_conversation_id, (position - 1)::integer, item->>'alt'
        from jsonb_array_elements(v_images) with ordinality as remaining(item, position);
    end if;
    update public.posts set media_revision = media_revision + 1 where id = v_post_id;
    update public.composer_conversations set image_revision = image_revision + 1 where id = p_conversation_id;
  end if;
  update public.composer_conversations set promoted_at = coalesce(promoted_at, now()), updated_at = now(),
    input_revision = input_revision + 1,
    input_state = input_state || jsonb_build_object('selectedPost', jsonb_build_object('postId', v_post_id, 'revision', 1))
    where id = p_conversation_id;
  return jsonb_build_object('turnId', v_turn_id, 'postId', v_post_id);
end;
$$;
revoke all on function public.create_user_reply_draft(uuid,uuid,uuid,uuid,text,uuid,uuid) from public, anon, authenticated;
grant execute on function public.create_user_reply_draft(uuid,uuid,uuid,uuid,text,uuid,uuid) to service_role;

create function private.acquire_reply_dispatch_exclusion() returns trigger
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
    if exists(select 1 from public.post_targets where post_id = v_holder and account_id = new.account_id and status = 'published') then
      raise exception 'reply_already_answered';
    end if;
    raise exception 'reply_send_in_flight';
  end if;
  if exists(select 1 from public.replies_response_evidence
    where workspace_id = v_workspace_id and x_account_id = v_x_account_id and target_post_id = v_target and state = 'confirmed') then
    raise exception 'reply_already_answered';
  end if;
  insert into public.reply_dispatch_exclusions(workspace_id, account_id, target_post_id, post_id)
    values (v_workspace_id, new.account_id, v_target, new.post_id);
  return new;
end;
$$;
revoke all on function private.acquire_reply_dispatch_exclusion() from public, anon, authenticated;
create trigger acquire_reply_dispatch_exclusion before update of dispatch_state on public.post_targets
  for each row when (old.dispatch_state is null and new.dispatch_state is not null)
  execute function private.acquire_reply_dispatch_exclusion();

create function private.release_reply_dispatch_exclusion() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.reply_dispatch_exclusions where post_id = new.post_id;
  return new;
end;
$$;
revoke all on function private.release_reply_dispatch_exclusion() from public, anon, authenticated;
create trigger release_reply_dispatch_exclusion after update of status, dispatch_state, error_code, remote_post_id, segment_state on public.post_targets
  for each row when (new.status in ('failed', 'skipped') and new.dispatch_state is null
    and new.error_code is distinct from 'publish_outcome_unknown' and new.remote_post_id is null
    and coalesce(jsonb_array_length(new.segment_state), 0) = 0)
  execute function private.release_reply_dispatch_exclusion();

commit;
