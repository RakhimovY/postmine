alter table public.posts
  add column product_link_included boolean not null default false,
  add column product_link_manual boolean not null default false,
  add column product_link_recommendation boolean,
  add column product_link_reason text,
  add column product_link_recommendation_revision integer,
  add column product_link_revision integer not null default 0,
  add constraint posts_product_link_revision_nonnegative check (product_link_revision >= 0),
  add constraint posts_product_link_recommendation_revision_nonnegative check (
    product_link_recommendation_revision is null or product_link_recommendation_revision >= 0
  ),
  add constraint posts_product_link_reason_length check (
    product_link_reason is null or char_length(btrim(product_link_reason)) between 1 and 300
  ),
  add constraint posts_product_link_recommendation_complete check (
    (product_link_recommendation is null and product_link_reason is null and product_link_recommendation_revision is null)
    or
    (product_link_recommendation is not null and product_link_reason is not null and product_link_recommendation_revision is not null)
  );

alter table public.composer_publish_previews
  add column product_link_revision integer,
  add column product_link_url text;

create function private.apply_composer_product_link_recommendation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_turn jsonb;
  v_recommendation jsonb;
  v_included boolean;
  v_reason text;
  v_project_url text;
begin
  if new.role <> 'assistant' or new.post_id is null or new.draft_revision is null then
    return new;
  end if;

  begin
    v_turn := new.content::jsonb;
  exception when invalid_text_representation then
    v_turn := '{}'::jsonb;
  end;
  v_recommendation := v_turn->'productLinkRecommendation';
  if jsonb_typeof(v_recommendation) = 'object'
    and jsonb_typeof(v_recommendation->'included') = 'boolean'
    and jsonb_typeof(v_recommendation->'reason') = 'string'
  then
    v_included := (v_recommendation->>'included')::boolean;
    v_reason := nullif(btrim(v_recommendation->>'reason'), '');
    if v_reason is null or char_length(v_reason) > 300 then
      v_included := null;
      v_reason := null;
    end if;
  end if;

  select nullif(btrim(p.url), '') into v_project_url
  from public.projects p
  where p.id = new.project_id and p.workspace_id = new.workspace_id;

  update public.posts p
  set product_link_included = case
        when p.product_link_manual then p.product_link_included
        else coalesce(v_included, false) and v_project_url is not null
      end,
      product_link_recommendation = v_included,
      product_link_reason = v_reason,
      product_link_recommendation_revision = case when v_included is null then null else new.draft_revision end,
      product_link_revision = p.product_link_revision + 1
  where p.id = new.post_id
    and p.author_id = new.user_id
    and p.workspace_id = new.workspace_id
    and p.project_id = new.project_id
    and p.conversation_id = new.conversation_id
    and p.status = 'draft'
    and (
      p.draft_revision is not distinct from new.draft_revision
      or (
        new.draft_parent_turn_id is not null
        and p.draft_revision = new.draft_revision - 1
        and p.source_chat_turn_id = new.draft_parent_turn_id
      )
    );
  return new;
end;
$$;
create trigger composer_product_link_recommendation
  after insert on public.project_chat_turns
  for each row execute function private.apply_composer_product_link_recommendation();
revoke all on function private.apply_composer_product_link_recommendation() from public, anon, authenticated;

create function public.set_composer_product_link(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_post_id uuid,
  p_draft_revision integer,
  p_link_revision integer,
  p_included boolean
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.posts%rowtype;
  v_project_url text;
  v_recommendation jsonb;
begin
  select post.* into p
  from public.posts post
  where post.id = p_post_id
    and post.author_id = p_user_id
    and post.workspace_id = p_workspace_id
    and post.project_id = p_project_id
    and post.conversation_id = p_conversation_id
  for update;
  if not found or not exists (
    select 1 from public.workspace_members wm
    where wm.workspace_id = p_workspace_id and wm.user_id = p_user_id
  ) then
    raise exception 'link_not_found';
  end if;
  if p.status <> 'draft' then raise exception 'link_immutable'; end if;
  if p.draft_revision is distinct from p_draft_revision then raise exception 'link_snapshot_changed'; end if;

  select nullif(btrim(project.url), '') into v_project_url
  from public.projects project
  where project.id = p_project_id and project.workspace_id = p_workspace_id
  for share;
  if not found then raise exception 'link_not_found'; end if;

  if p.product_link_revision is distinct from p_link_revision then
    if not (p.product_link_manual and p.product_link_included is not distinct from p_included) then
      raise exception 'link_snapshot_changed';
    end if;
  else
    if p_included and v_project_url is null then raise exception 'project_url_missing'; end if;
    update public.posts post
    set product_link_included = p_included,
        product_link_manual = true,
        product_link_revision = post.product_link_revision + 1,
        updated_at = now()
    where post.id = p.id
    returning * into p;
    delete from public.composer_publish_previews preview where preview.post_id = p.id;
  end if;

  v_recommendation := case
    when p.product_link_recommendation is null then null
    else jsonb_build_object(
      'included', p.product_link_recommendation,
      'reason', p.product_link_reason,
      'revision', p.product_link_recommendation_revision
    )
  end;
  return jsonb_build_object(
    'postId', p.id,
    'revision', p.draft_revision,
    'linkRevision', p.product_link_revision,
    'included', p.product_link_included,
    'manual', p.product_link_manual,
    'recommendation', v_recommendation,
    'sourceText', coalesce(p.source_text, ''),
    'projectUrl', v_project_url,
    'writable', true
  );
end;
$$;
revoke all on function public.set_composer_product_link(uuid,uuid,uuid,uuid,uuid,integer,integer,boolean) from public, anon, authenticated;
grant execute on function public.set_composer_product_link(uuid,uuid,uuid,uuid,uuid,integer,integer,boolean) to service_role;

create function private.invalidate_composer_product_link_previews()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.composer_publish_previews preview
  where preview.project_id = new.id and preview.product_link_url is not null;
  return new;
end;
$$;
create trigger composer_product_link_project_url_changed
  after update of url on public.projects
  for each row
  when (old.url is distinct from new.url)
  execute function private.invalidate_composer_product_link_previews();
revoke all on function private.invalidate_composer_product_link_previews() from public, anon, authenticated;

drop function public.preview_composer_publication(uuid,uuid,uuid,uuid,text);
create function public.preview_composer_publication(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_turn_id uuid
) returns public.composer_publish_previews
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.posts%rowtype;
  a public.social_accounts%rowtype;
  t public.project_chat_turns%rowtype;
  v public.composer_publish_previews%rowtype;
  images jsonb;
  payload jsonb;
  draft_text text;
  candidate record;
  candidate_content jsonb;
  v_project_url text;
  v_link_url text;
  v_frozen_target boolean := false;
begin
  select * into t from public.project_chat_turns
  where id = p_turn_id and user_id = p_user_id and project_id = p_project_id
    and workspace_id = p_workspace_id and role = 'assistant';
  if not found then raise exception 'post_not_found'; end if;
  perform public.ensure_composer_conversation(p_user_id, p_workspace_id, p_project_id, t.conversation_id);
  select nullif(btrim(project.url), '') into v_project_url
  from public.projects project
  where project.id = p_project_id and project.workspace_id = p_workspace_id;
  if not found then raise exception 'post_not_found'; end if;

  select * into p from public.posts
  where author_id = p_user_id and project_id = p_project_id and workspace_id = p_workspace_id
    and (id = t.post_id or (t.post_id is null and source_chat_turn_id = t.id))
  for update;
  if not found then
    if exists(select 1 from public.post_image_refs where conversation_id = t.conversation_id) then
      raise exception 'image_snapshot_changed';
    end if;
    for candidate in
      select id, content from public.project_chat_turns
      where user_id = p_user_id and workspace_id = p_workspace_id and project_id = p_project_id
        and conversation_id = t.conversation_id and role = 'assistant'
      order by created_at desc, id desc
    loop
      begin
        candidate_content := candidate.content::jsonb;
      exception when invalid_text_representation then
        continue;
      end;
      if jsonb_typeof(candidate_content->'draftProposal') = 'object'
        and btrim(coalesce(candidate_content#>>'{draftProposal,content}', '')) <> ''
      then
        if candidate.id <> t.id then raise exception 'draft_snapshot_changed'; end if;
        exit;
      end if;
    end loop;
    draft_text := candidate_content#>>'{draftProposal,content}';
    if btrim(coalesce(draft_text, '')) = '' then raise exception 'post_not_found'; end if;
    insert into public.posts(
      author_id, workspace_id, project_id, conversation_id, source_chat_turn_id,
      source_text, content_hash, draft_revision
    ) values (
      p_user_id, p_workspace_id, p_project_id, t.conversation_id, t.id,
      draft_text, t.draft_content_hash, coalesce(t.draft_revision, 0)
    ) returning * into p;
  end if;
  if p.source_chat_turn_id is distinct from p_turn_id then raise exception 'draft_snapshot_changed'; end if;
  if p.conversation_id is null or p.draft_revision is null then
    update public.posts
    set conversation_id = coalesce(conversation_id, t.conversation_id),
        draft_revision = coalesce(draft_revision, t.draft_revision, 0)
    where id = p.id
    returning * into p;
  end if;
  if p.conversation_id is distinct from t.conversation_id then raise exception 'draft_snapshot_changed'; end if;
  update public.project_chat_turns set post_id = p.id where id = t.id and post_id is null;
  if not exists (
    select 1 from public.workspace_members where workspace_id = p_workspace_id and user_id = p_user_id
  ) then raise exception 'post_not_found'; end if;

  select * into a from public.social_accounts
  where workspace_id = p_workspace_id and platform = 'x' and disconnected_at is null
  order by created_at limit 1;
  if not found then raise exception 'not_connected'; end if;
  if a.status = 'expired' then raise exception 'token_expired'; end if;
  if exists(
    select 1 from public.post_image_refs r
    join public.post_image_assets i on i.id = r.asset_id
    where r.post_id = p.id and (
      i.state <> 'ready' or i.user_id <> p_user_id or i.workspace_id <> p_workspace_id
      or i.project_id <> p_project_id
    )
  ) then raise exception 'image_not_ready'; end if;
  select coalesce(
    jsonb_agg(jsonb_build_object(
      'assetId', i.id, 'sha256', i.sha256, 'mime', i.mime, 'bytes', i.byte_size, 'alt', r.alt
    ) order by r.ordinal),
    '[]'::jsonb
  ) into images
  from public.post_image_refs r
  join public.post_image_assets i on i.id = r.asset_id
  where r.post_id = p.id;

  v_link_url := case when p.product_link_included then v_project_url else null end;
  payload := jsonb_build_object(
    'segments', jsonb_build_array(p.source_text),
    'language', coalesce(nullif(a.language, ''), 'en'),
    'xLink', v_link_url,
    'preserveBodyLinks', true,
    'privateMedia', jsonb_build_object(
      'postId', p.id,
      'userId', p_user_id,
      'workspaceId', p_workspace_id,
      'projectId', p_project_id,
      'revision', p.media_revision,
      'images', images
    )
  );
  if exists(select 1 from public.post_targets where post_id = p.id) then
    select target.payload into payload from public.post_targets target
    where target.post_id = p.id order by target.created_at limit 1;
    if payload is null then raise exception 'image_snapshot_changed'; end if;
    v_link_url := nullif(btrim(payload->>'xLink'), '');
    v_frozen_target := true;
  end if;
  if not v_frozen_target and p.product_link_included and v_project_url is null then
    raise exception 'project_url_missing';
  end if;

  delete from public.composer_publish_previews where post_id = p.id;
  insert into public.composer_publish_previews(
    post_id, user_id, workspace_id, project_id, turn_id, draft_revision, media_revision,
    account_id, account_ref, source_text, payload, product_link_revision, product_link_url
  ) values (
    p.id, p_user_id, p_workspace_id, p_project_id, p_turn_id, p.draft_revision, p.media_revision,
    a.id, a.account_ref, p.source_text, payload, p.product_link_revision, v_link_url
  ) returning * into v;
  return v;
end;
$$;
revoke all on function public.preview_composer_publication(uuid,uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.preview_composer_publication(uuid,uuid,uuid,uuid) to service_role;

create or replace function public.claim_composer_publication(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_turn_id uuid,
  p_preview_id uuid,
  p_account_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.composer_publish_previews%rowtype;
  p public.posts%rowtype;
  t public.post_targets%rowtype;
  image jsonb;
  v_project_url text;
begin
  select * into v from public.composer_publish_previews
  where id = p_preview_id and user_id = p_user_id and workspace_id = p_workspace_id
    and project_id = p_project_id and turn_id = p_turn_id;
  if not found then raise exception 'publish_preview_changed'; end if;
  select * into p from public.posts
  where id = v.post_id and author_id = p_user_id and workspace_id = p_workspace_id
    and project_id = p_project_id
  for update;
  if not found
    or p.source_chat_turn_id is distinct from p_turn_id
    or p.draft_revision is distinct from v.draft_revision
    or p.media_revision <> v.media_revision
    or v.account_id <> p_account_id
  then raise exception 'publish_preview_changed'; end if;
  if p.source_text is distinct from v.source_text
    or not exists(select 1 from public.composer_publish_previews where id = p_preview_id)
  then raise exception 'publish_preview_changed'; end if;
  perform 1 from public.social_accounts
  where id = p_account_id and workspace_id = p_workspace_id and account_ref = v.account_ref
    and disconnected_at is null and status <> 'expired';
  if not found then raise exception 'not_connected'; end if;

  select * into t from public.post_targets where post_id = p.id limit 1;
  if found then return jsonb_build_object('target', to_jsonb(t), 'claimed', false); end if;
  if p.status <> 'draft' then raise exception 'publish_in_progress'; end if;
  if v.product_link_revision is null
    or p.product_link_revision is distinct from v.product_link_revision
    or coalesce((v.payload->>'preserveBodyLinks')::boolean, false) is distinct from true
  then raise exception 'publish_preview_changed'; end if;

  select nullif(btrim(project.url), '') into v_project_url
  from public.projects project
  where project.id = p_project_id and project.workspace_id = p_workspace_id
  for share;
  if not found then raise exception 'publish_preview_changed'; end if;
  if p.product_link_included then
    if v_project_url is null
      or v.product_link_url is distinct from v_project_url
      or nullif(btrim(v.payload->>'xLink'), '') is distinct from v_project_url
    then raise exception 'publish_preview_changed'; end if;
  elsif v.product_link_url is not null or nullif(btrim(v.payload->>'xLink'), '') is not null then
    raise exception 'publish_preview_changed';
  end if;

  for image in select value from jsonb_array_elements(v.payload->'privateMedia'->'images') loop
    perform 1 from public.post_image_assets a
    join public.post_image_refs r on r.asset_id = a.id
    where a.id = (image->>'assetId')::uuid and r.post_id = p.id and a.state = 'ready'
      and a.sha256 = image->>'sha256' and a.user_id = p_user_id
      and a.project_id = p_project_id and a.workspace_id = p_workspace_id
    for update of a;
    if not found then raise exception 'image_not_ready'; end if;
  end loop;
  update public.posts set status = 'publishing', claimed_at = now() where id = p.id;
  insert into public.post_targets(post_id, platform, account_id, payload, status)
  values(p.id, 'x', p_account_id, v.payload, 'publishing')
  returning * into t;
  insert into public.post_image_plan_refs(target_id, asset_id)
  select t.id, (value->>'assetId')::uuid
  from jsonb_array_elements(v.payload->'privateMedia'->'images');
  return jsonb_build_object('target', to_jsonb(t), 'claimed', true);
end;
$$;
revoke all on function public.claim_composer_publication(uuid,uuid,uuid,uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.claim_composer_publication(uuid,uuid,uuid,uuid,uuid,uuid) to service_role;
