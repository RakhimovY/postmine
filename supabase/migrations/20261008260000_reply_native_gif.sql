begin;

alter table public.posts add column if not exists reply_gif_url text;
alter table public.posts drop constraint if exists posts_reply_gif_url_shape;
do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.posts'::regclass and conname = 'posts_reply_gif_url_klipy_shape'
  ) then
    alter table public.posts add constraint posts_reply_gif_url_klipy_shape
      check (reply_gif_url is null or (
        length(reply_gif_url) <= 2048
        and reply_gif_url ~* '^https://(static|static1|static2)\.klipy\.com(:443)?([/?#]|$)'
      ));
  end if;
end;
$$;

drop function if exists public.create_user_reply_draft(uuid,uuid,uuid,uuid,text,uuid,uuid);
create or replace function public.create_user_reply_draft(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_conversation_id uuid,
  p_text text, p_image_asset_id uuid, p_reply_idempotency_key uuid, p_gif_url text default null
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
  if p_gif_url is not null and (
    p_image_asset_id is not null or length(p_gif_url) > 2048
    or p_gif_url !~* '^https://(static|static1|static2)\.klipy\.com(:443)?([/?#]|$)'
  ) then
    raise exception 'invalid_gif';
  end if;
  v_hash := encode(extensions.digest(convert_to(p_text, 'UTF8'), 'sha256'), 'hex');
  insert into public.posts(workspace_id, project_id, author_id, conversation_id, source_text, content_hash, draft_revision, reply_gif_url)
    values (p_workspace_id, p_project_id, p_user_id, p_conversation_id, p_text, v_hash, 1, p_gif_url) returning id into v_post_id;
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
revoke all on function public.create_user_reply_draft(uuid,uuid,uuid,uuid,text,uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.create_user_reply_draft(uuid,uuid,uuid,uuid,text,uuid,uuid,text) to service_role;

commit;
