
alter function public.allocate_post_images(uuid,uuid,uuid,uuid,jsonb,uuid,integer,integer) set schema private;
alter function private.allocate_post_images(uuid,uuid,uuid,uuid,jsonb,uuid,integer,integer) rename to allocate_post_images_legacy;
alter function public.replace_post_images(uuid,uuid,uuid,uuid,uuid,integer,integer,jsonb) set schema private;
alter function private.replace_post_images(uuid,uuid,uuid,uuid,uuid,integer,integer,jsonb) rename to replace_post_images_legacy;
revoke all on function private.allocate_post_images_legacy(uuid,uuid,uuid,uuid,jsonb,uuid,integer,integer) from public, anon, authenticated, service_role;
revoke all on function private.replace_post_images_legacy(uuid,uuid,uuid,uuid,uuid,integer,integer,jsonb) from public, anon, authenticated, service_role;

create function private.refuse_composer_entry_post(p_post_id uuid) returns void
language plpgsql set search_path = '' as $$
begin
  if p_post_id is null then return; end if;
  perform 1 from public.posts where id = p_post_id and composer_parts is not null for update;
  if found then raise exception 'image_composer_entry'; end if;
end;
$$;
revoke all on function private.refuse_composer_entry_post(uuid) from public, anon, authenticated;

create function public.allocate_post_images(p_user_id uuid, p_workspace_id uuid, p_project_id uuid,
  p_conversation_id uuid, p_uploads jsonb, p_post_id uuid default null, p_post_revision integer default null, p_media_revision integer default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.refuse_composer_entry_post(p_post_id);
  perform private.allocate_post_images_legacy(p_user_id, p_workspace_id, p_project_id, p_conversation_id, p_uploads,
    p_post_id, p_post_revision, p_media_revision);
end;
$$;
revoke all on function public.allocate_post_images(uuid,uuid,uuid,uuid,jsonb,uuid,integer,integer) from public, anon, authenticated;
grant execute on function public.allocate_post_images(uuid,uuid,uuid,uuid,jsonb,uuid,integer,integer) to service_role;

create function public.replace_post_images(p_user_id uuid, p_workspace_id uuid, p_project_id uuid,
  p_conversation_id uuid, p_post_id uuid, p_post_revision integer, p_media_revision integer, p_images jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.refuse_composer_entry_post(p_post_id);
  perform private.replace_post_images_legacy(p_user_id, p_workspace_id, p_project_id, p_conversation_id, p_post_id,
    p_post_revision, p_media_revision, p_images);
end;
$$;
revoke all on function public.replace_post_images(uuid,uuid,uuid,uuid,uuid,integer,integer,jsonb) from public, anon, authenticated;
grant execute on function public.replace_post_images(uuid,uuid,uuid,uuid,uuid,integer,integer,jsonb) to service_role;


create function private.composer_part_media_block(p_parts jsonb, p_part_id uuid) returns text
language sql immutable set search_path = '' as $$
  select case
    when jsonb_typeof(part->'gif') = 'object' then 'photos_with_gif'
    when jsonb_typeof(part->'poll') = 'object' then 'photos_with_poll'
  end
  from jsonb_array_elements(coalesce(p_parts, '[]'::jsonb)) part
  where part->>'id' = p_part_id::text;
$$;
revoke all on function private.composer_part_media_block(jsonb, uuid) from public, anon, authenticated;

create function private.refuse_composer_upload(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_part_id uuid, p_asset_id uuid, p_code text
) returns jsonb language plpgsql set search_path = '' as $$
begin
  if p_asset_id is not null then
    delete from public.composer_pending_photos where asset_id = p_asset_id and post_id = p_post_id;
    delete from public.post_image_refs where asset_id = p_asset_id and post_id = p_post_id and part_id = p_part_id;
    if exists (select 1 from public.post_image_assets where id = p_asset_id) then
      perform public.cancel_unreferenced_post_image(p_user_id, p_workspace_id, p_project_id, p_asset_id, false);
    end if;
  end if;
  return jsonb_build_object('refused', p_code);
end;
$$;
revoke all on function private.refuse_composer_upload(uuid, uuid, uuid, uuid, uuid, uuid, text) from public, anon, authenticated;

create function private.lock_owned_composer_post(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid
) returns public.posts language plpgsql set search_path = '' as $$
declare
  v_account uuid;
  v_post public.posts%rowtype;
begin
  select plan.account_id into v_account from public.post_schedule_plans plan
    join public.posts post on post.id = plan.post_id
   where plan.post_id = p_post_id and post.author_id = p_user_id
     and post.workspace_id = p_workspace_id and post.project_id = p_project_id;
  if v_account is not null then perform pg_advisory_xact_lock(hashtextextended(v_account::text, 0)); end if;
  select * into v_post from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id and project_id = p_project_id
   for update;
  if not found then raise exception 'post_not_found'; end if;
  return v_post;
end;
$$;
revoke all on function private.lock_owned_composer_post(uuid, uuid, uuid, uuid) from public, anon, authenticated;

drop function public.allocate_composer_part_images(uuid,uuid,uuid,uuid,uuid,jsonb);
create function public.allocate_composer_part_images(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_part_id uuid, p_uploads jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_conversation uuid;
  v_item jsonb;
  v_asset public.post_image_assets%rowtype;
  v_count integer;
  v_pending integer;
  v_added integer := 0;
  v_block text;
begin
  v_post := private.lock_owned_composer_post(p_user_id, p_workspace_id, p_project_id, p_post_id);
  if v_post.composer_parts is null or not exists (
    select 1 from jsonb_array_elements(v_post.composer_parts) part where part->>'id' = p_part_id::text
  ) then raise exception 'image_part_not_found'; end if;
  if v_post.status not in ('draft', 'scheduled') then raise exception 'image_snapshot_changed'; end if;
  if jsonb_typeof(p_uploads) <> 'array' or jsonb_array_length(p_uploads) not between 1 and 4 then raise exception 'image_limit'; end if;
  if (select count(distinct value->>'uploadId') from jsonb_array_elements(p_uploads)) <> jsonb_array_length(p_uploads) then
    raise exception 'image_limit';
  end if;
  v_block := private.composer_part_media_block(v_post.composer_parts, p_part_id);
  if v_block is not null then
    for v_item in select value from jsonb_array_elements(p_uploads) loop
      perform 1 from public.post_image_assets a
       where a.id = (v_item->>'uploadId')::uuid and a.user_id = p_user_id
         and a.workspace_id = p_workspace_id and a.project_id = p_project_id;
      if found then
        perform private.refuse_composer_upload(p_user_id, p_workspace_id, p_project_id, p_post_id, p_part_id,
          (v_item->>'uploadId')::uuid, v_block);
      end if;
    end loop;
    return jsonb_build_object('refused', v_block);
  end if;
  v_conversation := private.ensure_composer_entry_conversation(v_post);

  select count(*) into v_count from public.post_image_refs where post_id = p_post_id and part_id = p_part_id;
  select count(*) into v_pending from public.composer_pending_photos
   where post_id = p_post_id and part_id = p_part_id and replaces_asset_id is null;
  if v_count + v_pending + (select count(*) from jsonb_array_elements(p_uploads) i
      where not exists (select 1 from public.post_image_refs r
        where r.post_id = p_post_id and r.part_id = p_part_id and r.asset_id = (i->>'uploadId')::uuid)
      and not exists (select 1 from public.composer_pending_photos pending
        where pending.asset_id = (i->>'uploadId')::uuid)) > 4 then
    raise exception 'image_limit';
  end if;
  for v_item in select value from jsonb_array_elements(p_uploads) loop
    select * into v_asset from public.post_image_assets where id = (v_item->>'uploadId')::uuid for update;
    if found then
      if v_asset.user_id <> p_user_id or v_asset.project_id <> p_project_id or v_asset.workspace_id <> p_workspace_id
        or v_asset.conversation_id <> v_conversation then raise exception 'image_not_found'; end if;
      if v_asset.state = 'cancelled' then raise exception 'image_cancelled'; end if;
      if v_asset.input_mime <> v_item->>'mime' or v_asset.input_bytes <> (v_item->>'bytes')::integer then
        raise exception 'image_snapshot_changed';
      end if;
    else
      insert into public.post_image_assets(id, user_id, workspace_id, project_id, conversation_id, input_mime, input_bytes)
        values ((v_item->>'uploadId')::uuid, p_user_id, p_workspace_id, p_project_id, v_conversation,
          v_item->>'mime', (v_item->>'bytes')::integer);
      if v_post.status = 'draft' then
        insert into public.post_image_refs(asset_id, post_id, part_id, ordinal)
          values ((v_item->>'uploadId')::uuid, p_post_id, p_part_id, v_count);
        v_count := v_count + 1;
        v_added := v_added + 1;
      else
        insert into public.composer_pending_photos(asset_id, post_id, part_id)
          values ((v_item->>'uploadId')::uuid, p_post_id, p_part_id);
      end if;
    end if;
  end loop;
  if v_added > 0 then
    update public.posts set media_revision = media_revision + 1,
      draft_revision = coalesce(draft_revision, 0) + 1, updated_at = now()
     where id = p_post_id
    returning * into v_post;
    delete from public.composer_publish_previews where post_id = p_post_id;
  end if;
  return jsonb_build_object('entryRevision', coalesce(v_post.draft_revision, 0));
end;
$$;
revoke all on function public.allocate_composer_part_images(uuid,uuid,uuid,uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.allocate_composer_part_images(uuid,uuid,uuid,uuid,uuid,jsonb) to service_role;

drop function public.replace_composer_part_image(uuid,uuid,uuid,uuid,uuid,uuid,jsonb);
create function public.replace_composer_part_image(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_part_id uuid,
  p_asset_id uuid, p_expected_revision integer, p_upload jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_conversation uuid;
  v_asset public.post_image_assets%rowtype;
  v_upload_id uuid := (p_upload->>'uploadId')::uuid;
  v_block text;
begin
  v_post := private.lock_owned_composer_post(p_user_id, p_workspace_id, p_project_id, p_post_id);
  if v_post.composer_parts is null or not exists (
    select 1 from jsonb_array_elements(v_post.composer_parts) part where part->>'id' = p_part_id::text
  ) then raise exception 'image_part_not_found'; end if;
  if exists (select 1 from public.composer_pending_photos
    where asset_id = v_upload_id and post_id = p_post_id and part_id = p_part_id and replaces_asset_id = p_asset_id) then
    return jsonb_build_object('entryRevision', coalesce(v_post.draft_revision, 0));
  end if;
  if v_post.status not in ('draft', 'scheduled') then return jsonb_build_object('refused', 'image_snapshot_changed'); end if;
  v_block := private.composer_part_media_block(v_post.composer_parts, p_part_id);
  if v_block is not null then
    return private.refuse_composer_upload(p_user_id, p_workspace_id, p_project_id, p_post_id, p_part_id,
      (select id from public.post_image_assets where id = v_upload_id and user_id = p_user_id), v_block);
  end if;
  if coalesce(v_post.draft_revision, 0) <> p_expected_revision
    or v_upload_id = p_asset_id
    or not exists (select 1 from public.post_image_refs
      where post_id = p_post_id and part_id = p_part_id and asset_id = p_asset_id)
  then return jsonb_build_object('refused', 'image_snapshot_changed'); end if;
  v_conversation := private.ensure_composer_entry_conversation(v_post);

  select * into v_asset from public.post_image_assets where id = v_upload_id for update;
  if found then
    if v_asset.user_id <> p_user_id or v_asset.project_id <> p_project_id or v_asset.workspace_id <> p_workspace_id
      or v_asset.conversation_id <> v_conversation then raise exception 'image_not_found'; end if;
    if v_asset.state = 'cancelled' then raise exception 'image_cancelled'; end if;
    if exists (select 1 from public.post_image_refs where asset_id = v_upload_id)
      or exists (select 1 from public.composer_pending_photos where asset_id = v_upload_id) then raise exception 'image_referenced'; end if;
  else
    insert into public.post_image_assets(id, user_id, workspace_id, project_id, conversation_id, input_mime, input_bytes)
      values (v_upload_id, p_user_id, p_workspace_id, p_project_id, v_conversation,
        p_upload->>'mime', (p_upload->>'bytes')::integer);
  end if;
  insert into public.composer_pending_photos(asset_id, post_id, part_id, replaces_asset_id)
    values (v_upload_id, p_post_id, p_part_id, p_asset_id);
  return jsonb_build_object('entryRevision', coalesce(v_post.draft_revision, 0));
end;
$$;
revoke all on function public.replace_composer_part_image(uuid,uuid,uuid,uuid,uuid,uuid,integer,jsonb) from public, anon, authenticated;
grant execute on function public.replace_composer_part_image(uuid,uuid,uuid,uuid,uuid,uuid,integer,jsonb) to service_role;

create function private.composer_pending_slot_refusal(
  p_post public.posts, p_part_id uuid, p_pending public.composer_pending_photos
) returns text language plpgsql stable set search_path = '' as $$
begin
  if p_post.status not in ('draft', 'scheduled') or not exists (
    select 1 from jsonb_array_elements(p_post.composer_parts) part where part->>'id' = p_part_id::text
  ) then return 'image_snapshot_changed'; end if;
  if p_pending.replaces_asset_id is not null then
    if not exists (select 1 from public.post_image_refs
      where post_id = p_post.id and part_id = p_part_id and asset_id = p_pending.replaces_asset_id) then
      return 'image_snapshot_changed';
    end if;
  elsif (select count(*) from public.post_image_refs where post_id = p_post.id and part_id = p_part_id) >= 4 then
    return 'image_snapshot_changed';
  end if;
  if p_post.status = 'scheduled' and not exists (
    select 1 from public.post_schedule_plans where post_id = p_post.id and lifecycle = 'scheduled'
  ) then return 'image_snapshot_changed'; end if;
  return null;
end;
$$;
revoke all on function private.composer_pending_slot_refusal(public.posts, uuid, public.composer_pending_photos) from public, anon, authenticated;

create function public.finalize_composer_part_image(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_part_id uuid,
  p_asset_id uuid, p_normalization_token uuid, p_normalized jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_asset public.post_image_assets%rowtype;
  v_ref public.post_image_refs%rowtype;
  v_pending public.composer_pending_photos%rowtype;
  v_target public.post_image_refs%rowtype;
  v_block text;
  v_photos jsonb;
  v_working jsonb;
begin
  v_post := private.lock_owned_composer_post(p_user_id, p_workspace_id, p_project_id, p_post_id);
  select * into v_asset from public.post_image_assets
   where id = p_asset_id and user_id = p_user_id and workspace_id = p_workspace_id and project_id = p_project_id
   for update;
  if not found then raise exception 'image_not_found'; end if;
  if v_asset.state = 'cancelled' then raise exception 'image_cancelled'; end if;
  select * into v_ref from public.post_image_refs where asset_id = p_asset_id and post_id = p_post_id and part_id = p_part_id;
  select * into v_pending from public.composer_pending_photos where asset_id = p_asset_id and post_id = p_post_id and part_id = p_part_id;
  if v_ref.asset_id is null and v_pending.asset_id is null then
    if exists (select 1 from public.post_image_refs where asset_id = p_asset_id)
      or exists (select 1 from public.composer_pending_photos where asset_id = p_asset_id) then
      raise exception 'image_not_found';
    end if;
    return private.refuse_composer_upload(p_user_id, p_workspace_id, p_project_id, p_post_id, p_part_id, p_asset_id, 'image_snapshot_changed');
  end if;

  v_block := private.composer_part_media_block(v_post.composer_parts, p_part_id);
  if v_block is not null then
    return private.refuse_composer_upload(p_user_id, p_workspace_id, p_project_id, p_post_id, p_part_id, p_asset_id, v_block);
  end if;

  if p_normalized is not null then
    update public.post_image_assets set state = 'ready', normalization_token = null, error_code = null,
      mime = p_normalized->>'mime', byte_size = (p_normalized->>'bytes')::integer,
      width = (p_normalized->>'width')::integer, height = (p_normalized->>'height')::integer,
      sha256 = p_normalized->>'sha256', updated_at = now()
     where id = p_asset_id and state = 'normalizing' and normalization_token = p_normalization_token
    returning * into v_asset;
    if not found then
      select * into v_asset from public.post_image_assets where id = p_asset_id;
    end if;
  end if;
  if v_asset.state <> 'ready' then raise exception 'image_not_ready'; end if;

  if v_ref.asset_id is not null then
    delete from public.composer_pending_photos where asset_id = p_asset_id;
    return jsonb_build_object('entryRevision', coalesce(v_post.draft_revision, 0), 'apply', null);
  end if;

  v_block := private.composer_pending_slot_refusal(v_post, p_part_id, v_pending);
  if v_block is not null then
    return private.refuse_composer_upload(p_user_id, p_workspace_id, p_project_id, p_post_id, p_part_id, p_asset_id, v_block);
  end if;
  if v_pending.replaces_asset_id is not null then
    select * into v_target from public.post_image_refs
     where post_id = p_post_id and part_id = p_part_id and asset_id = v_pending.replaces_asset_id;
  end if;

  if v_post.status = 'draft' then
    delete from public.composer_pending_photos where asset_id = p_asset_id;
    if v_target.asset_id is not null then
      delete from public.post_image_refs where post_id = p_post_id and part_id = p_part_id and asset_id = v_target.asset_id;
      insert into public.post_image_refs(asset_id, post_id, part_id, ordinal, alt)
        values (p_asset_id, p_post_id, p_part_id, v_target.ordinal, v_target.alt);
    else
      insert into public.post_image_refs(asset_id, post_id, part_id, ordinal)
        values (p_asset_id, p_post_id, p_part_id,
          (select count(*) from public.post_image_refs where post_id = p_post_id and part_id = p_part_id));
    end if;
    update public.posts set media_revision = media_revision + 1,
      draft_revision = coalesce(draft_revision, 0) + 1, updated_at = now()
     where id = p_post_id
    returning * into v_post;
    delete from public.composer_publish_previews where post_id = p_post_id;
    return jsonb_build_object('entryRevision', v_post.draft_revision, 'apply', null);
  end if;

  select coalesce(jsonb_agg(case
      when v_target.asset_id is not null and (photo->>'assetId')::uuid = v_target.asset_id
        then jsonb_build_object('partId', photo->>'partId', 'assetId', p_asset_id, 'alt', photo->>'alt')
      else photo end order by ordinality), '[]'::jsonb)
    into v_photos
    from jsonb_array_elements(private.composer_entry_photos(p_post_id, v_post.composer_parts)) with ordinality as t(photo, ordinality);
  if v_target.asset_id is null then
    select coalesce(jsonb_agg(photo order by part_order, photo_order), '[]'::jsonb) into v_photos from (
      select photo, p.ordinality as part_order, t.ordinality as photo_order
        from jsonb_array_elements(v_photos) with ordinality as t(photo, ordinality)
        join jsonb_array_elements(v_post.composer_parts) with ordinality as p(part, ordinality) on p.part->>'id' = photo->>'partId'
      union all
      select jsonb_build_object('partId', p_part_id, 'assetId', p_asset_id, 'alt', ''), p.ordinality, 1000
        from jsonb_array_elements(v_post.composer_parts) with ordinality as p(part, ordinality) where p.part->>'id' = p_part_id::text
    ) ordered;
  end if;
  v_working := public.save_composer_schedule_working(p_user_id, p_workspace_id, p_project_id, p_post_id,
    coalesce(v_post.draft_revision, 0), pg_catalog.gen_random_uuid()::text, v_post.composer_parts, v_photos,
    v_post.composer_title, v_post.composer_scratchpad, v_post.composer_thread_options);
  return jsonb_build_object('entryRevision', coalesce(v_post.draft_revision, 0), 'apply', jsonb_build_object(
    'planId', v_working->>'planId', 'planRevision', (v_working->>'planRevision')::integer,
    'workingRevision', (select working_revision from public.post_schedule_plans where id = (v_working->>'planId')::uuid),
    'expectedRevision', coalesce(v_post.draft_revision, 0)));
end;
$$;
revoke all on function public.finalize_composer_part_image(uuid,uuid,uuid,uuid,uuid,uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.finalize_composer_part_image(uuid,uuid,uuid,uuid,uuid,uuid,uuid,jsonb) to service_role;

create function public.retry_composer_part_image(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_part_id uuid, p_asset_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_asset public.post_image_assets%rowtype;
  v_owned boolean;
  v_pending public.composer_pending_photos%rowtype;
  v_block text;
begin
  v_post := private.lock_owned_composer_post(p_user_id, p_workspace_id, p_project_id, p_post_id);
  select * into v_asset from public.post_image_assets
   where id = p_asset_id and user_id = p_user_id and workspace_id = p_workspace_id and project_id = p_project_id
   for update;
  if not found then raise exception 'image_not_found'; end if;
  if v_asset.state = 'cancelled' then raise exception 'image_cancelled'; end if;
  select * into v_pending from public.composer_pending_photos where asset_id = p_asset_id and post_id = p_post_id and part_id = p_part_id;
  v_owned := v_pending.asset_id is not null
    or exists (select 1 from public.post_image_refs where asset_id = p_asset_id and post_id = p_post_id and part_id = p_part_id);
  if not v_owned then
    if exists (select 1 from public.post_image_refs where asset_id = p_asset_id)
      or exists (select 1 from public.composer_pending_photos where asset_id = p_asset_id) then
      raise exception 'image_not_found';
    end if;
    return private.refuse_composer_upload(p_user_id, p_workspace_id, p_project_id, p_post_id, p_part_id, p_asset_id, 'image_snapshot_changed');
  end if;
  v_block := private.composer_part_media_block(v_post.composer_parts, p_part_id);
  if v_block is null and v_pending.asset_id is not null then
    v_block := private.composer_pending_slot_refusal(v_post, p_part_id, v_pending);
  end if;
  if v_block is not null then
    return private.refuse_composer_upload(p_user_id, p_workspace_id, p_project_id, p_post_id, p_part_id, p_asset_id, v_block);
  end if;
  if v_asset.state = 'ready' then return jsonb_build_object('ready', true, 'entryRevision', coalesce(v_post.draft_revision, 0)); end if;
  if v_asset.state = 'error' then
    update public.post_image_assets set state = 'pending', error_code = null, updated_at = now() where id = p_asset_id;
  elsif v_asset.state <> 'pending' then
    raise exception 'image_not_ready';
  end if;
  return jsonb_build_object('ready', false, 'entryRevision', coalesce(v_post.draft_revision, 0));
end;
$$;
revoke all on function public.retry_composer_part_image(uuid,uuid,uuid,uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.retry_composer_part_image(uuid,uuid,uuid,uuid,uuid,uuid) to service_role;

create function public.cancel_composer_pending_photo(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_part_id uuid, p_asset_id uuid,
  p_working_revision integer
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_plan public.post_schedule_plans%rowtype;
  v_without jsonb;
begin
  v_post := private.lock_owned_composer_post(p_user_id, p_workspace_id, p_project_id, p_post_id);
  if exists (select 1 from public.post_image_refs where asset_id = p_asset_id and post_id = p_post_id and part_id = p_part_id) then
    delete from public.composer_pending_photos where asset_id = p_asset_id;
    return jsonb_build_object('attached', true);
  end if;
  if not exists (select 1 from public.composer_pending_photos
    where asset_id = p_asset_id and post_id = p_post_id and part_id = p_part_id) then
    raise exception 'image_not_found';
  end if;

  select * into v_plan from public.post_schedule_plans where post_id = p_post_id for update;
  if v_plan.id is not null and v_plan.working_revision is not null then
    if v_plan.working_revision = p_working_revision then
      update public.post_schedule_plans set plan_revision = plan_revision + 1,
        working_revision = null, working_content = null, working_assets = null,
        working_intent = null, working_link = null
       where id = v_plan.id;
      delete from public.composer_schedule_working where plan_id = v_plan.id;
    elsif exists (select 1 from jsonb_array_elements(v_plan.working_assets) asset where asset->>'assetId' = p_asset_id::text) then
      select coalesce(jsonb_agg(asset order by ordinality), '[]'::jsonb) into v_without
        from jsonb_array_elements(v_plan.working_assets) with ordinality as t(asset, ordinality)
       where asset->>'assetId' <> p_asset_id::text;
      update public.post_schedule_plans set plan_revision = plan_revision + 1, working_assets = v_without where id = v_plan.id;
      update public.composer_schedule_working set photos = (
        select coalesce(jsonb_agg(photo order by ordinality), '[]'::jsonb)
          from jsonb_array_elements(photos) with ordinality as t(photo, ordinality)
         where photo->>'assetId' <> p_asset_id::text)
       where plan_id = v_plan.id;
    end if;
  end if;
  return private.refuse_composer_upload(p_user_id, p_workspace_id, p_project_id, p_post_id, p_part_id, p_asset_id, 'image_not_applied');
end;
$$;
revoke all on function public.cancel_composer_pending_photo(uuid,uuid,uuid,uuid,uuid,uuid,integer) from public, anon, authenticated;
grant execute on function public.cancel_composer_pending_photo(uuid,uuid,uuid,uuid,uuid,uuid,integer) to service_role;
