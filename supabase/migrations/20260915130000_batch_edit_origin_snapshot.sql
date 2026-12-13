create or replace function public.save_post_manual_revision(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_post_id uuid,
  p_expected_revision integer,
  p_text text
) returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_post public.posts%rowtype;
  v_parent public.project_chat_turns%rowtype;
  v_parent_id uuid;
  v_parent_text text;
  v_turn_id uuid;
  v_revision integer;
  v_content_hash text;
  v_turn_content jsonb;
begin
  if p_expected_revision is null or p_expected_revision < 0
    or p_text is null or btrim(p_text) = '' or length(p_text) > 25000
  then
    raise exception 'invalid_manual_save';
  end if;

  perform 1
  from public.projects project
  join public.workspace_members member on member.workspace_id = project.workspace_id
  where project.id = p_project_id
    and project.workspace_id = p_workspace_id
    and member.user_id = p_user_id;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;

  select * into v_post
  from public.posts post
  where post.id = p_post_id
    and post.author_id = p_user_id
    and post.workspace_id = p_workspace_id
    and post.project_id = p_project_id
    and post.conversation_id = p_conversation_id
  for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if v_post.status <> 'draft' then
    return jsonb_build_object('outcome', 'post_not_editable', 'currentText', v_post.source_text);
  end if;
  if v_post.draft_revision is distinct from p_expected_revision then
    return jsonb_build_object('outcome', 'draft_snapshot_changed', 'currentText', v_post.source_text, 'revision', v_post.draft_revision);
  end if;

  if v_post.source_chat_turn_id is not null then
    select * into v_parent
    from public.project_chat_turns turn_row
    where turn_row.id = v_post.source_chat_turn_id
      and turn_row.user_id = p_user_id
      and turn_row.workspace_id = p_workspace_id
      and turn_row.project_id = p_project_id
      and turn_row.conversation_id = p_conversation_id
      and turn_row.post_id = p_post_id
      and turn_row.role = 'assistant'
    for share;
    if not found then return jsonb_build_object('outcome', 'not_found'); end if;
    v_parent_id := v_parent.id;
    v_parent_text := nullif(btrim(v_parent.content::jsonb->>'text'), '');
  else
    if not exists (
      select 1
      from public.composer_batch_slots slot
      join public.composer_batch_collections collection
        on collection.id = slot.collection_id
      where slot.post_id = p_post_id
        and slot.user_id = p_user_id
        and slot.workspace_id = p_workspace_id
        and slot.project_id = p_project_id
        and collection.conversation_id = p_conversation_id
    ) then
      return jsonb_build_object('outcome', 'not_found');
    end if;
    insert into public.project_chat_turns (
      project_id, workspace_id, user_id, conversation_id, pinned_card_id, role,
      content, source_text, idempotency_key, draft_revision, draft_parent_turn_id,
      draft_content_hash, post_id
    ) values (
      p_project_id, p_workspace_id, p_user_id, p_conversation_id, null, 'assistant',
      jsonb_build_object(
        'text', 'Post drafted.',
        'chips', '[]'::jsonb,
        'draftProposal', jsonb_build_object('mode', 'create', 'content', v_post.source_text)
      )::text,
      v_post.source_text, null, v_post.draft_revision, null,
      v_post.content_hash, p_post_id
    ) returning id into v_parent_id;
    v_parent_text := null;
  end if;

  v_revision := p_expected_revision + 1;
  v_content_hash := encode(extensions.digest(convert_to(p_text, 'UTF8'), 'sha256'), 'hex');
  v_turn_content := jsonb_build_object(
    'text', coalesce(v_parent_text, 'Post updated.'),
    'chips', '[]'::jsonb,
    'draftProposal', jsonb_build_object(
      'mode', 'update',
      'baseRevision', p_expected_revision,
      'content', p_text
    )
  );

  insert into public.project_chat_turns (
    project_id, workspace_id, user_id, conversation_id, pinned_card_id, role,
    content, source_text, idempotency_key, draft_revision, draft_parent_turn_id,
    draft_content_hash, post_id
  ) values (
    p_project_id, p_workspace_id, p_user_id, p_conversation_id, null, 'assistant',
    v_turn_content::text, p_text, null, v_revision, v_parent_id,
    v_content_hash, p_post_id
  ) returning id into v_turn_id;

  update public.posts
  set source_chat_turn_id = v_turn_id,
      source_text = p_text,
      content_hash = v_content_hash,
      draft_revision = v_revision,
      product_link_included = v_post.product_link_included,
      product_link_manual = v_post.product_link_manual,
      product_link_recommendation = v_post.product_link_recommendation,
      product_link_reason = v_post.product_link_reason,
      product_link_recommendation_revision = v_post.product_link_recommendation_revision,
      updated_at = now()
  where id = p_post_id;

  update public.composer_conversations conversation
  set input_state = conversation.input_state || jsonb_build_object(
        'selectedPost', jsonb_build_object('postId', p_post_id, 'revision', v_revision)
      ),
      input_revision = conversation.input_revision + 1,
      updated_at = now()
  where conversation.id = p_conversation_id
    and conversation.user_id = p_user_id
    and conversation.workspace_id = p_workspace_id
    and conversation.project_id = p_project_id;
  if not found then raise exception 'conversation_not_found'; end if;

  return jsonb_build_object(
    'outcome', 'saved',
    'turnId', v_turn_id,
    'postId', p_post_id,
    'revision', v_revision,
    'text', p_text
  );
end;
$$;
revoke all on function public.save_post_manual_revision(uuid, uuid, uuid, uuid, uuid, integer, text)
  from public, anon, authenticated;
grant execute on function public.save_post_manual_revision(uuid, uuid, uuid, uuid, uuid, integer, text)
  to service_role;
