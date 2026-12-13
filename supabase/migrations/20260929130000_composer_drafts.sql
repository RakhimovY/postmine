
alter table public.posts
  add column composer_parts jsonb,
  add column composer_title text not null default '',
  add column composer_scratchpad text not null default '',
  add column composer_thread_options jsonb not null default '{"autoNumber":false,"finisher":false}'::jsonb,
  add column composer_last_error text,
  add constraint posts_composer_parts_shape check (composer_parts is null or jsonb_typeof(composer_parts) = 'array'),
  add constraint posts_composer_thread_options_shape check (
    jsonb_typeof(composer_thread_options->'autoNumber') = 'boolean'
    and jsonb_typeof(composer_thread_options->'finisher') = 'boolean'
    and composer_thread_options - 'autoNumber' - 'finisher' = '{}'::jsonb
  );

alter table public.post_image_refs
  add column part_id uuid,
  add constraint post_image_refs_part_owner check (part_id is null or post_id is not null);
drop index public.post_image_post_order;
create unique index post_image_post_order on public.post_image_refs(post_id, ordinal)
  where post_id is not null and part_id is null;
create unique index post_image_post_part_order on public.post_image_refs(post_id, part_id, ordinal)
  where part_id is not null;

alter table public.composer_publish_previews alter column turn_id drop not null;

create table public.composer_schedule_working (
  plan_id uuid primary key references public.post_schedule_plans(id) on delete cascade,
  working_revision integer not null check (working_revision > 0),
  parts jsonb not null check (jsonb_typeof(parts) = 'array'),
  photos jsonb not null check (jsonb_typeof(photos) = 'array'),
  title text not null,
  scratchpad text not null,
  thread_options jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.composer_schedule_working enable row level security;
revoke all on public.composer_schedule_working from public, anon, authenticated;
grant all on public.composer_schedule_working to service_role;

create table public.composer_pending_photos (
  asset_id uuid primary key references public.post_image_assets(id) on delete cascade,
  post_id uuid not null references public.posts(id) on delete cascade,
  part_id uuid not null,
  replaces_asset_id uuid,
  created_at timestamptz not null default now()
);
create index composer_pending_photos_post on public.composer_pending_photos(post_id, part_id);
alter table public.composer_pending_photos enable row level security;
revoke all on public.composer_pending_photos from public, anon, authenticated;
grant all on public.composer_pending_photos to service_role;


create function private.composer_source_text(p_parts jsonb) returns text
language sql immutable set search_path = '' as $$
  select coalesce(string_agg(coalesce(part->>'text', ''), E'\n\n' order by ordinality), '')
  from jsonb_array_elements(p_parts) with ordinality as t(part, ordinality);
$$;
revoke all on function private.composer_source_text(jsonb) from public, anon, authenticated;

create function private.composer_entry_photos(p_post_id uuid, p_parts jsonb) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'partId', r.part_id, 'assetId', r.asset_id, 'alt', r.alt
  ) order by p.ordinality, r.ordinal), '[]'::jsonb)
  from public.post_image_refs r
  join jsonb_array_elements(coalesce(p_parts, '[]'::jsonb)) with ordinality as p(part, ordinality)
    on (p.part->>'id')::uuid = r.part_id
  where r.post_id = p_post_id;
$$;
revoke all on function private.composer_entry_photos(uuid, jsonb) from public, anon, authenticated;

create function private.assert_composer_photos(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_photos jsonb
) returns void language plpgsql stable set search_path = '' as $$
declare v_photo jsonb;
begin
  if jsonb_typeof(p_photos) <> 'array' then raise exception 'image_not_found'; end if;
  if (select count(distinct value->>'assetId') from jsonb_array_elements(p_photos)) <> jsonb_array_length(p_photos) then
    raise exception 'image_limit';
  end if;
  for v_photo in select value from jsonb_array_elements(p_photos) loop
    perform 1 from public.post_image_assets a
     where a.id = (v_photo->>'assetId')::uuid and a.user_id = p_user_id
       and a.workspace_id = p_workspace_id and a.project_id = p_project_id and a.state <> 'cancelled';
    if not found then raise exception 'image_not_found'; end if;
    if exists (
      select 1 from public.post_image_refs r
       where r.asset_id = (v_photo->>'assetId')::uuid
         and (r.post_id is distinct from p_post_id or p_post_id is null)
         and r.conversation_id is null
    ) then raise exception 'image_referenced'; end if;
    if char_length(coalesce(v_photo->>'alt', '')) > 1000 then raise exception 'image_alt'; end if;
  end loop;
end;
$$;
revoke all on function private.assert_composer_photos(uuid, uuid, uuid, uuid, jsonb) from public, anon, authenticated;

create function private.write_composer_part_refs(p_post_id uuid, p_photos jsonb) returns void
language plpgsql set search_path = '' as $$
begin
  delete from public.post_image_refs where post_id = p_post_id;
  insert into public.post_image_refs(asset_id, post_id, part_id, ordinal, alt)
  select (photo->>'assetId')::uuid, p_post_id, (photo->>'partId')::uuid,
    (row_number() over (partition by photo->>'partId' order by ordinality) - 1)::integer,
    coalesce(photo->>'alt', '')
  from jsonb_array_elements(p_photos) with ordinality as t(photo, ordinality);
end;
$$;
revoke all on function private.write_composer_part_refs(uuid, jsonb) from public, anon, authenticated;

create function private.ensure_composer_entry_conversation(p_post public.posts) returns uuid
language plpgsql set search_path = '' as $$
declare v_id uuid;
begin
  if p_post.conversation_id is not null then return p_post.conversation_id; end if;
  insert into public.composer_conversations(user_id, workspace_id, project_id, promoted_at)
    values (p_post.author_id, p_post.workspace_id, p_post.project_id, now()) returning id into v_id;
  update public.posts set conversation_id = v_id where id = p_post.id;
  return v_id;
end;
$$;
revoke all on function private.ensure_composer_entry_conversation(public.posts) from public, anon, authenticated;

create function private.composer_entry_assets(
  p_post_id uuid, p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_media_revision integer, p_parts jsonb
) returns jsonb language plpgsql stable set search_path = '' as $$
declare v_assets jsonb;
begin
  if exists (
    select 1 from public.post_image_refs r
    join public.post_image_assets i on i.id = r.asset_id
    where r.post_id = p_post_id
      and (i.state <> 'ready' or i.user_id <> p_user_id or i.workspace_id <> p_workspace_id
        or i.project_id <> p_project_id or r.part_id is null
        or not exists (select 1 from jsonb_array_elements(p_parts) part where (part->>'id')::uuid = r.part_id))
  ) then raise exception 'schedule_asset_not_ready'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'assetId', i.id, 'assetRevision', p_media_revision, 'alt', r.alt,
    'sha256', i.sha256, 'mime', i.mime, 'bytes', i.byte_size, 'partId', r.part_id
  ) order by p.ordinality, r.ordinal), '[]'::jsonb) into v_assets
  from public.post_image_refs r
  join public.post_image_assets i on i.id = r.asset_id
  join jsonb_array_elements(p_parts) with ordinality as p(part, ordinality) on (p.part->>'id')::uuid = r.part_id
  where r.post_id = p_post_id;
  return v_assets;
end;
$$;
revoke all on function private.composer_entry_assets(uuid, uuid, uuid, uuid, integer, jsonb) from public, anon, authenticated;

create function private.composer_entry_payload(
  p_post_id uuid, p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_media_revision integer,
  p_parts jsonb, p_thread_options jsonb, p_language text, p_link_choice jsonb, p_publication_intent jsonb,
  p_assets jsonb
) returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'segments', (select coalesce(jsonb_agg(coalesce(part->>'text', '') order by ordinality), '[]'::jsonb)
      from jsonb_array_elements(p_parts) with ordinality as t(part, ordinality)),
    'language', coalesce(nullif(p_language, ''), 'en'),
    'xLink', case when p_link_choice->>'kind' = 'reply' then p_link_choice->>'url' else null end,
    'preserveBodyLinks', true,
    'publicationIntent', p_publication_intent,
    'xPartsScope', jsonb_build_object(
      'postId', p_post_id, 'userId', p_user_id, 'workspaceId', p_workspace_id,
      'projectId', p_project_id, 'revision', p_media_revision
    ),
    'xParts', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'partId', part->>'id',
        'text', coalesce(part->>'text', ''),
        'photos', (select coalesce(jsonb_agg(jsonb_build_object(
            'assetId', asset->>'assetId', 'sha256', asset->>'sha256', 'mime', asset->>'mime',
            'bytes', (asset->>'bytes')::bigint, 'alt', asset->>'alt'
          ) order by a.ordinality), '[]'::jsonb)
          from jsonb_array_elements(p_assets) with ordinality as a(asset, ordinality)
          where asset->>'partId' = part->>'id'),
        'gif', case when jsonb_typeof(part->'gif') = 'object' then jsonb_build_object('url', part->'gif'->>'url') end,
        'poll', case when jsonb_typeof(part->'poll') = 'object' then part->'poll' end,
        'paidPartnership', coalesce((part->'disclosures'->>'paidPartnership')::boolean, false),
        'madeWithAi', coalesce((part->'disclosures'->>'madeWithAi')::boolean, false)
      )) order by ordinality), '[]'::jsonb)
      from jsonb_array_elements(p_parts) with ordinality as t(part, ordinality)),
    'xThreadOptions', p_thread_options
  );
$$;
revoke all on function private.composer_entry_payload(uuid, uuid, uuid, uuid, integer, jsonb, jsonb, text, jsonb, jsonb, jsonb) from public, anon, authenticated;

create function public.save_composer_entry(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_expected_revision integer,
  p_parts jsonb, p_photos jsonb, p_title text, p_scratchpad text, p_thread_options jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_conversation uuid;
  v_media_changed boolean;
begin
  if not exists (
    select 1 from public.projects project
    join public.workspace_members m on m.workspace_id = project.workspace_id
    where project.id = p_project_id and project.workspace_id = p_workspace_id and m.user_id = p_user_id
  ) then raise exception 'composer_not_found'; end if;
  perform private.assert_composer_photos(p_user_id, p_workspace_id, p_project_id, p_post_id, p_photos);

  if p_post_id is null then
    insert into public.composer_conversations(user_id, workspace_id, project_id, promoted_at)
      values (p_user_id, p_workspace_id, p_project_id, now()) returning id into v_conversation;
    insert into public.posts(
      author_id, workspace_id, project_id, conversation_id, status, source_text, draft_revision,
      media_revision, composer_parts, composer_title, composer_scratchpad, composer_thread_options
    ) values (
      p_user_id, p_workspace_id, p_project_id, v_conversation, 'draft', private.composer_source_text(p_parts), 1,
      case when jsonb_array_length(p_photos) > 0 then 1 else 0 end,
      p_parts, p_title, p_scratchpad, p_thread_options
    ) returning * into v_post;
    perform private.write_composer_part_refs(v_post.id, p_photos);
    return jsonb_build_object('postId', v_post.id, 'revision', 1);
  end if;

  select * into v_post from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id
   for update;
  if not found then raise exception 'composer_not_found'; end if;
  if v_post.status <> 'draft' then raise exception 'composer_not_editable'; end if;
  if coalesce(v_post.draft_revision, 0) <> p_expected_revision then raise exception 'composer_stale_revision'; end if;

  perform private.ensure_composer_entry_conversation(v_post);
  v_media_changed := v_post.composer_parts is null
    or private.composer_entry_photos(v_post.id, v_post.composer_parts) is distinct from p_photos;
  if v_media_changed then perform private.write_composer_part_refs(v_post.id, p_photos); end if;
  if v_post.composer_parts is null then
    delete from public.post_targets
     where post_id = v_post.id and status = 'queued' and dispatch_state is null
       and coalesce(jsonb_array_length(segment_state), 0) = 0;
  end if;
  update public.posts set
    composer_parts = p_parts,
    composer_title = p_title,
    composer_last_error = null,
    composer_scratchpad = p_scratchpad,
    composer_thread_options = p_thread_options,
    source_text = private.composer_source_text(p_parts),
    draft_revision = coalesce(draft_revision, 0) + 1,
    media_revision = media_revision + case when v_media_changed then 1 else 0 end,
    updated_at = now()
   where id = v_post.id
  returning * into v_post;
  delete from public.composer_publish_previews where post_id = v_post.id;
  return jsonb_build_object('postId', v_post.id, 'revision', v_post.draft_revision);
end;
$$;
revoke all on function public.save_composer_entry(uuid,uuid,uuid,uuid,integer,jsonb,jsonb,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.save_composer_entry(uuid,uuid,uuid,uuid,integer,jsonb,jsonb,text,text,jsonb) to service_role;

create function public.save_composer_schedule_working(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_expected_revision integer,
  p_action_id text, p_parts jsonb, p_photos jsonb, p_title text, p_scratchpad text, p_thread_options jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_plan public.post_schedule_plans%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'saveComposerWorking', 'projectId', p_project_id,
    'postId', p_post_id, 'expectedRevision', p_expected_revision, 'parts', p_parts, 'photos', p_photos,
    'title', p_title, 'scratchpad', p_scratchpad, 'threadOptions', p_thread_options)::text);

  select * into v_post from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'composer_not_found'; end if;
  select * into v_plan from public.post_schedule_plans where post_id = p_post_id;
  if not found then raise exception 'composer_not_editable'; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text, 0));
  select * into v_post from public.posts where id = p_post_id for update;
  select * into v_plan from public.post_schedule_plans where post_id = p_post_id for update;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return (v_action.result - 'replayed') || jsonb_build_object('replayed', true);
  end if;

  if v_post.composer_parts is null or v_post.status <> 'scheduled' or v_plan.lifecycle <> 'scheduled' then
    raise exception 'composer_not_editable';
  end if;
  if coalesce(v_post.draft_revision, 0) <> p_expected_revision then raise exception 'composer_stale_revision'; end if;
  perform private.assert_post_schedule_mutable(v_post);
  perform private.assert_composer_photos(p_user_id, p_workspace_id, p_project_id, p_post_id, p_photos);

  update public.post_schedule_plans set
    plan_revision = plan_revision + 1,
    working_revision = coalesce(working_revision, 0) + 1,
    working_content = private.composer_source_text(p_parts),
    working_assets = p_photos,
    working_intent = publication_intent,
    working_link = link_choice
   where id = v_plan.id
  returning * into v_plan;
  insert into public.composer_schedule_working(plan_id, working_revision, parts, photos, title, scratchpad, thread_options)
    values (v_plan.id, v_plan.working_revision, p_parts, p_photos, p_title, p_scratchpad, p_thread_options)
  on conflict (plan_id) do update set
    working_revision = excluded.working_revision, parts = excluded.parts, photos = excluded.photos,
    title = excluded.title, scratchpad = excluded.scratchpad, thread_options = excluded.thread_options,
    created_at = now();

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'saveComposerWorking', v_request_digest,
      jsonb_build_object('planId', v_plan.id, 'planRevision', v_plan.plan_revision));
  return jsonb_build_object('planId', v_plan.id, 'planRevision', v_plan.plan_revision, 'replayed', false);
end;
$$;
revoke all on function public.save_composer_schedule_working(uuid,uuid,uuid,uuid,integer,text,jsonb,jsonb,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.save_composer_schedule_working(uuid,uuid,uuid,uuid,integer,text,jsonb,jsonb,text,text,jsonb) to service_role;

create function private.apply_composer_schedule_working(
  p_plan public.post_schedule_plans, p_post public.posts, p_language text,
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_action_id text, p_request_digest text
) returns jsonb language plpgsql set search_path = '' as $$
declare
  v_work public.composer_schedule_working%rowtype;
  v_photo jsonb;
  v_assets jsonb;
  v_public jsonb;
  v_payload jsonb;
  v_digest text;
  v_post_revision integer;
  v_media_revision integer;
  v_link_revision integer;
begin
  select * into v_work from public.composer_schedule_working
   where plan_id = p_plan.id and working_revision = p_plan.working_revision;
  if not found then raise exception 'schedule_revision_conflict'; end if;
  for v_photo in select value from jsonb_array_elements(v_work.photos) loop
    perform 1 from public.post_image_assets a
     where a.id = (v_photo->>'assetId')::uuid and a.state = 'ready'
       and a.user_id = p_user_id and a.workspace_id = p_workspace_id and a.project_id = p_project_id
     for update of a;
    if not found then raise exception 'schedule_asset_not_ready'; end if;
  end loop;

  v_media_revision := p_post.media_revision + 1;
  v_link_revision := p_post.product_link_revision + 1;
  v_post_revision := coalesce(p_post.draft_revision, 0) + 1;
  perform private.write_composer_part_refs(p_post.id, v_work.photos);
  update public.posts set
    composer_parts = v_work.parts,
    composer_title = v_work.title,
    composer_scratchpad = v_work.scratchpad,
    composer_thread_options = v_work.thread_options,
    source_text = p_plan.working_content,
    draft_revision = v_post_revision,
    media_revision = v_media_revision,
    product_link_included = (p_plan.working_link->>'kind' = 'reply'),
    product_link_revision = v_link_revision,
    status = 'scheduled',
    scheduled_at = p_plan.instant_utc,
    claimed_at = null,
    updated_at = now()
   where id = p_post.id;

  v_assets := private.composer_entry_assets(p_post.id, p_user_id, p_workspace_id, p_project_id,
    v_media_revision, v_work.parts);
  v_public := private.post_schedule_public_assets(v_assets);
  v_payload := private.composer_entry_payload(p_post.id, p_user_id, p_workspace_id, p_project_id,
    v_media_revision, v_work.parts, v_work.thread_options, p_language, p_plan.working_link,
    p_plan.working_intent, v_assets);
  v_digest := private.post_schedule_digest('update', p_post.id, v_post_revision,
    v_media_revision, v_link_revision, p_plan.plan_revision, p_plan.account_id,
    p_plan.working_content, v_public, p_plan.working_intent, p_plan.working_link,
    p_plan.instant_utc, p_plan.display_timezone, p_plan.input_local, p_plan.auto_constraints);

  update public.post_schedule_plans set
    plan_revision = plan_revision + 1,
    approved_revision = v_post_revision,
    approved_media_revision = v_media_revision,
    approved_link_revision = v_link_revision,
    content = p_plan.working_content,
    ordered_assets = v_public,
    publication_intent = p_plan.working_intent,
    link_choice = p_plan.working_link,
    payload = v_payload,
    preview_digest = v_digest,
    lifecycle = 'scheduled',
    working_revision = null, working_content = null, working_assets = null,
    working_intent = null, working_link = null
   where id = p_plan.id;
  delete from public.composer_schedule_working where plan_id = p_plan.id;
  perform private.materialize_post_schedule_target(p_post.id, p_plan.account_id, v_payload,
    p_user_id, p_workspace_id, p_project_id);

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'applyWorking', p_request_digest, jsonb_build_object('planId', p_plan.id));
  return jsonb_build_object('planId', p_plan.id, 'replayed', false);
end;
$$;
revoke all on function private.apply_composer_schedule_working(public.post_schedule_plans, public.posts, text, uuid, uuid, uuid, text, text) from public, anon, authenticated;

create function public.allocate_composer_part_images(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_part_id uuid, p_uploads jsonb
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_conversation uuid;
  v_item jsonb;
  v_asset public.post_image_assets%rowtype;
  v_count integer;
  v_pending integer;
  v_added integer := 0;
begin
  select * into v_post from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id
   for update;
  if not found then raise exception 'post_not_found'; end if;
  if v_post.composer_parts is null or not exists (
    select 1 from jsonb_array_elements(v_post.composer_parts) part where part->>'id' = p_part_id::text
  ) then raise exception 'image_part_not_found'; end if;
  if v_post.status not in ('draft', 'scheduled') then raise exception 'image_snapshot_changed'; end if;
  if jsonb_typeof(p_uploads) <> 'array' or jsonb_array_length(p_uploads) not between 1 and 4 then raise exception 'image_limit'; end if;
  if (select count(distinct value->>'uploadId') from jsonb_array_elements(p_uploads)) <> jsonb_array_length(p_uploads) then
    raise exception 'image_limit';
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
     where id = p_post_id;
    delete from public.composer_publish_previews where post_id = p_post_id;
  end if;
end;
$$;
revoke all on function public.allocate_composer_part_images(uuid,uuid,uuid,uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.allocate_composer_part_images(uuid,uuid,uuid,uuid,uuid,jsonb) to service_role;

create function public.replace_composer_part_image(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_part_id uuid,
  p_asset_id uuid, p_upload jsonb
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_conversation uuid;
  v_ref public.post_image_refs%rowtype;
  v_asset public.post_image_assets%rowtype;
  v_upload_id uuid := (p_upload->>'uploadId')::uuid;
begin
  select * into v_post from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id
   for update;
  if not found then raise exception 'post_not_found'; end if;
  if v_post.composer_parts is null or not exists (
    select 1 from jsonb_array_elements(v_post.composer_parts) part where part->>'id' = p_part_id::text
  ) then raise exception 'image_part_not_found'; end if;
  if v_post.status not in ('draft', 'scheduled') then raise exception 'image_snapshot_changed'; end if;
  v_conversation := private.ensure_composer_entry_conversation(v_post);

  select * into v_ref from public.post_image_refs
   where post_id = p_post_id and part_id = p_part_id and asset_id = p_asset_id;
  if not found then
    if exists (select 1 from public.post_image_refs
      where post_id = p_post_id and part_id = p_part_id and asset_id = v_upload_id) then return; end if;
    raise exception 'image_not_found';
  end if;
  if exists (select 1 from public.composer_pending_photos
    where asset_id = v_upload_id and post_id = p_post_id and replaces_asset_id = p_asset_id) then return; end if;
  if v_upload_id = p_asset_id then raise exception 'image_snapshot_changed'; end if;

  select * into v_asset from public.post_image_assets where id = v_upload_id for update;
  if found then
    if v_asset.user_id <> p_user_id or v_asset.project_id <> p_project_id or v_asset.workspace_id <> p_workspace_id
      or v_asset.conversation_id <> v_conversation then raise exception 'image_not_found'; end if;
    if v_asset.state = 'cancelled' then raise exception 'image_cancelled'; end if;
    if exists (select 1 from public.post_image_refs where asset_id = v_upload_id) then raise exception 'image_referenced'; end if;
  else
    insert into public.post_image_assets(id, user_id, workspace_id, project_id, conversation_id, input_mime, input_bytes)
      values (v_upload_id, p_user_id, p_workspace_id, p_project_id, v_conversation,
        p_upload->>'mime', (p_upload->>'bytes')::integer);
  end if;
  if v_post.status = 'scheduled' then
    insert into public.composer_pending_photos(asset_id, post_id, part_id, replaces_asset_id)
      values (v_upload_id, p_post_id, p_part_id, p_asset_id);
    return;
  end if;
  delete from public.post_image_refs where post_id = p_post_id and part_id = p_part_id and asset_id = p_asset_id;
  insert into public.post_image_refs(asset_id, post_id, part_id, ordinal, alt)
    values (v_upload_id, p_post_id, p_part_id, v_ref.ordinal, v_ref.alt);
  update public.posts set media_revision = media_revision + 1,
    draft_revision = coalesce(draft_revision, 0) + 1, updated_at = now()
   where id = p_post_id;
  delete from public.composer_publish_previews where post_id = p_post_id;
end;
$$;
revoke all on function public.replace_composer_part_image(uuid,uuid,uuid,uuid,uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.replace_composer_part_image(uuid,uuid,uuid,uuid,uuid,uuid,jsonb) to service_role;

create function public.preview_composer_entry_publication(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid
) returns public.composer_publish_previews
language plpgsql security definer set search_path = '' as $$
declare
  p public.posts%rowtype;
  a public.social_accounts%rowtype;
  v public.composer_publish_previews%rowtype;
  v_project_url text;
  v_link jsonb;
  v_assets jsonb;
  v_payload jsonb;
begin
  if not exists (
    select 1 from public.workspace_members where workspace_id = p_workspace_id and user_id = p_user_id
  ) then raise exception 'post_not_found'; end if;
  select * into p from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id
   for update;
  if not found or p.composer_parts is null then raise exception 'post_not_found'; end if;
  if p.status <> 'draft' then raise exception 'publish_in_progress'; end if;
  if jsonb_array_length(p.composer_parts) = 0 then raise exception 'draft_snapshot_changed'; end if;

  select * into a from public.social_accounts
   where workspace_id = p_workspace_id and platform = 'x' and disconnected_at is null
   order by created_at limit 1;
  if not found then raise exception 'not_connected'; end if;
  if a.status = 'expired' then raise exception 'token_expired'; end if;

  select nullif(btrim(project.url), '') into v_project_url from public.projects project
   where project.id = p_project_id and project.workspace_id = p_workspace_id;
  if p.product_link_included then
    if v_project_url is null then raise exception 'project_url_missing'; end if;
    v_link := jsonb_build_object('kind', 'reply', 'url', v_project_url);
  else
    v_link := jsonb_build_object('kind', 'none');
  end if;

  begin
    v_assets := private.composer_entry_assets(p.id, p_user_id, p_workspace_id, p_project_id,
      p.media_revision, p.composer_parts);
  exception when raise_exception then
    raise exception 'image_not_ready';
  end;
  v_payload := private.composer_entry_payload(p.id, p_user_id, p_workspace_id, p_project_id,
    p.media_revision, p.composer_parts, p.composer_thread_options, a.language, v_link,
    coalesce(p.publication_intent, jsonb_build_object('kind', 'standalone')), v_assets);

  delete from public.composer_publish_previews where post_id = p.id;
  insert into public.composer_publish_previews(
    post_id, user_id, workspace_id, project_id, turn_id, draft_revision, media_revision,
    account_id, account_ref, source_text, payload, product_link_revision, product_link_url
  ) values (
    p.id, p_user_id, p_workspace_id, p_project_id, null, p.draft_revision, p.media_revision,
    a.id, a.account_ref, coalesce(p.source_text, ''), v_payload, p.product_link_revision,
    case when p.product_link_included then v_project_url else null end
  ) returning * into v;
  return v;
end;
$$;
revoke all on function public.preview_composer_entry_publication(uuid,uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.preview_composer_entry_publication(uuid,uuid,uuid,uuid) to service_role;

create function public.claim_composer_entry_publication(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_preview_id uuid, p_account_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.composer_publish_previews%rowtype;
  p public.posts%rowtype;
  t public.post_targets%rowtype;
  v_image jsonb;
  v_project_url text;
begin
  select * into v from public.composer_publish_previews
   where id = p_preview_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id and post_id = p_post_id and turn_id is null;
  if not found then raise exception 'publish_preview_changed'; end if;
  select * into p from public.posts
   where id = v.post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id
   for update;
  if not found then raise exception 'publish_preview_changed'; end if;

  select * into t from public.post_targets where post_id = p.id order by created_at limit 1;
  if found then return jsonb_build_object('target', to_jsonb(t), 'claimed', false); end if;

  if p.draft_revision is distinct from v.draft_revision
    or p.media_revision <> v.media_revision
    or coalesce(p.source_text, '') is distinct from v.source_text
    or v.account_id <> p_account_id
    or p.product_link_revision is distinct from v.product_link_revision
  then raise exception 'publish_preview_changed'; end if;
  if p.status <> 'draft' then raise exception 'publish_in_progress'; end if;
  perform 1 from public.social_accounts
   where id = p_account_id and workspace_id = p_workspace_id and account_ref = v.account_ref
     and disconnected_at is null and status <> 'expired';
  if not found then raise exception 'not_connected'; end if;

  select nullif(btrim(project.url), '') into v_project_url from public.projects project
   where project.id = p_project_id and project.workspace_id = p_workspace_id
   for share;
  if p.product_link_included then
    if v_project_url is null or v.product_link_url is distinct from v_project_url
      or nullif(btrim(v.payload->>'xLink'), '') is distinct from v_project_url
    then raise exception 'publish_preview_changed'; end if;
  elsif v.product_link_url is not null or nullif(btrim(v.payload->>'xLink'), '') is not null then
    raise exception 'publish_preview_changed';
  end if;

  update public.posts set status = 'publishing', claimed_at = now(), composer_last_error = null where id = p.id;
  perform private.materialize_post_schedule_target(p.id, p_account_id, v.payload,
    p_user_id, p_workspace_id, p_project_id);
  update public.post_targets set status = 'publishing' where post_id = p.id returning * into t;
  return jsonb_build_object('target', to_jsonb(t), 'claimed', true);
exception when raise_exception then
  if sqlerrm = 'schedule_asset_not_ready' then raise exception 'image_not_ready'; end if;
  raise;
end;
$$;
revoke all on function public.claim_composer_entry_publication(uuid,uuid,uuid,uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.claim_composer_entry_publication(uuid,uuid,uuid,uuid,uuid,uuid) to service_role;

create function public.settle_composer_entry_failure(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_post public.posts%rowtype;
  v_target public.post_targets%rowtype;
begin
  select * into v_post from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id
   for update;
  if not found or v_post.composer_parts is null or v_post.status not in ('publishing', 'done') then return false; end if;
  select * into v_target from public.post_targets where post_id = p_post_id order by created_at limit 1 for update;
  if not found
    or v_target.status not in ('failed', 'skipped')
    or v_target.dispatch_state is not null
    or coalesce(jsonb_array_length(v_target.segment_state), 0) > 0
    or v_target.remote_post_id is not null
  then return false; end if;

  update public.post_schedule_plans set lifecycle = 'canceled', plan_revision = plan_revision + 1
   where post_id = p_post_id and lifecycle <> 'canceled';
  delete from public.post_targets where id = v_target.id;
  delete from public.composer_publish_previews where post_id = p_post_id;
  update public.posts set
    status = 'draft', scheduled_at = null, claimed_at = null, updated_at = now(),
    composer_last_error = coalesce(nullif(btrim(v_target.error_message), ''), v_target.error_code, 'publish_failed')
   where id = p_post_id;
  return true;
end;
$$;
revoke all on function public.settle_composer_entry_failure(uuid,uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.settle_composer_entry_failure(uuid,uuid,uuid,uuid) to service_role;

create function public.list_composer_entries(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_tab text, p_offset integer, p_limit integer
) returns jsonb
language sql stable security definer set search_path = '' as $$
  with owned as (
    select p.id, p.updated_at, p.scheduled_at, t.published_at,
      case
        when p.status::text in ('draft', 'pending_approval', 'changes_requested', 'approved', 'blocked') then 'drafts'
        when p.status::text = 'scheduled' then 'scheduled'
        when t.status::text = 'published' then 'sent'
        when t.status::text in ('failed', 'skipped') then 'drafts'
        when p.status::text = 'done' then 'sent'
        else 'scheduled'
      end as tab
    from public.posts p
    left join lateral (
      select target.status, target.published_at from public.post_targets target
       where target.post_id = p.id order by target.created_at limit 1
    ) t on true
    where p.author_id = p_user_id and p.workspace_id = p_workspace_id and p.project_id = p_project_id
  ), ranked as (
    select id, row_number() over (
      order by (case when p_tab = 'drafts' then updated_at end) desc,
        (case when p_tab = 'scheduled' then scheduled_at end) asc nulls last,
        (case when p_tab = 'sent' then published_at end) desc nulls last,
        id
    ) as position
    from owned where tab = p_tab
  )
  select jsonb_build_object(
    'ids', (select coalesce(jsonb_agg(id order by position), '[]'::jsonb) from ranked
      where position > p_offset and position <= p_offset + p_limit),
    'counts', jsonb_build_object(
      'drafts', (select count(*) from owned where tab = 'drafts'),
      'scheduled', (select count(*) from owned where tab = 'scheduled'),
      'sent', (select count(*) from owned where tab = 'sent')
    )
  );
$$;
revoke all on function public.list_composer_entries(uuid,uuid,uuid,text,integer,integer) from public, anon, authenticated;
grant execute on function public.list_composer_entries(uuid,uuid,uuid,text,integer,integer) to service_role;

create function public.confirm_composer_schedule_batch(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_items jsonb, p_action_id text, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_item jsonb;
  v_index bigint;
  v_result jsonb;
  v_plans jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'schedule_not_found'; end if;
  for v_item, v_index in select value, ordinality from jsonb_array_elements(p_items) with ordinality loop
    v_result := public.confirm_post_schedule_plan(p_user_id, p_workspace_id, p_project_id,
      (v_item->>'previewId')::uuid, v_item->>'digest', p_action_id || ':' || v_index,
      (v_item->>'expectedPlanRevision')::integer, p_now);
    v_plans := v_plans || jsonb_build_array(v_result->>'planId');
  end loop;
  return jsonb_build_object('planIds', v_plans);
end;
$$;
revoke all on function public.confirm_composer_schedule_batch(uuid,uuid,uuid,jsonb,text,timestamptz) from public, anon, authenticated;
grant execute on function public.confirm_composer_schedule_batch(uuid,uuid,uuid,jsonb,text,timestamptz) to service_role;


create or replace function private.materialize_post_schedule_target(
  p_post_id uuid, p_account_id uuid, p_payload jsonb, p_user_id uuid, p_workspace_id uuid, p_project_id uuid
) returns void language plpgsql set search_path = '' as $$
declare v_target_id uuid; v_image jsonb;
begin
  delete from public.post_targets where post_id = p_post_id;
  insert into public.post_targets(post_id, platform, account_id, payload, status)
    values (p_post_id, 'x', p_account_id, p_payload, 'queued') returning id into v_target_id;
  for v_image in
    select distinct on (image->>'assetId') image from (
      select value as image from jsonb_array_elements(coalesce(p_payload->'privateMedia'->'images', '[]'::jsonb))
      union all
      select photo from jsonb_array_elements(coalesce(p_payload->'xParts', '[]'::jsonb)) as part(value),
        jsonb_array_elements(coalesce(part.value->'photos', '[]'::jsonb)) as photos(photo)
    ) frozen
  loop
    perform 1 from public.post_image_assets a
     join public.post_image_refs r on r.asset_id = a.id
     where a.id = (v_image->>'assetId')::uuid and r.post_id = p_post_id and a.state = 'ready'
       and a.sha256 = v_image->>'sha256' and a.user_id = p_user_id
       and a.workspace_id = p_workspace_id and a.project_id = p_project_id
     for update of a;
    if not found then raise exception 'schedule_asset_not_ready'; end if;
    insert into public.post_image_plan_refs(target_id, asset_id)
      values (v_target_id, (v_image->>'assetId')::uuid);
  end loop;
end;
$$;
revoke all on function private.materialize_post_schedule_target(uuid,uuid,jsonb,uuid,uuid,uuid) from public, anon, authenticated;

create or replace function public.create_post_schedule_preview(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid,
  p_expected_revision integer, p_account_id uuid, p_kind text, p_instant timestamptz,
  p_display_timezone text, p_input_local jsonb, p_auto_constraints jsonb,
  p_expected_plan_revision integer, p_action_id text, p_now timestamptz
) returns public.post_schedule_previews
language plpgsql security definer set search_path = '' as $$
declare
  v_preview public.post_schedule_previews%rowtype;
  v_post public.posts%rowtype;
  v_account public.social_accounts%rowtype;
  v_plan public.post_schedule_plans%rowtype;
  v_project_url text;
  v_link jsonb;
  v_intent jsonb;
  v_assets jsonb;
  v_payload jsonb;
  v_content text;
  v_gap integer;
begin
  if not exists (
    select 1 from public.workspace_members
     where workspace_id = p_workspace_id and user_id = p_user_id
  ) then raise exception 'schedule_not_found'; end if;

  select * into v_post from public.posts
   where id = p_post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;

  if p_action_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_action_id, 0));
    select * into v_preview from public.post_schedule_previews
     where user_id = p_user_id and action_id = p_action_id;
    if found then
      if v_preview.workspace_id <> p_workspace_id
        or v_preview.project_id <> p_project_id
        or v_preview.post_id <> p_post_id
        or v_preview.account_id <> p_account_id
        or v_preview.kind <> p_kind
        or v_preview.expected_revision <> p_expected_revision
        or v_preview.expected_plan_revision is distinct from p_expected_plan_revision
        or v_preview.display_timezone <> p_display_timezone
      then raise exception 'schedule_action_conflict'; end if;
      return v_preview;
    end if;
  end if;

  if coalesce(v_post.draft_revision, 0) is distinct from p_expected_revision then
    raise exception 'schedule_revision_conflict';
  end if;
  v_content := coalesce(v_post.source_text, '');
  if v_post.composer_parts is null then
    if btrim(v_content) = '' then raise exception 'schedule_asset_not_ready'; end if;
  elsif jsonb_array_length(v_post.composer_parts) = 0 then
    raise exception 'schedule_asset_not_ready';
  end if;

  select * into v_account from public.social_accounts
   where id = p_account_id and workspace_id = p_workspace_id and platform = 'x';
  if not found or v_account.disconnected_at is not null or v_account.status = 'expired' then
    raise exception 'schedule_account_not_ready';
  end if;

  select * into v_plan from public.post_schedule_plans where post_id = p_post_id;
  if found and v_plan.lifecycle <> 'canceled' then
    if p_expected_plan_revision is null or p_expected_plan_revision <> v_plan.plan_revision then
      raise exception 'schedule_revision_conflict';
    end if;
  elsif p_expected_plan_revision is not null then
    raise exception 'schedule_revision_conflict';
  end if;

  select nullif(btrim(project.url), '') into v_project_url from public.projects project
   where project.id = p_project_id and project.workspace_id = p_workspace_id;
  if v_post.product_link_included then
    if v_project_url is null then raise exception 'schedule_link_unavailable'; end if;
    v_link := jsonb_build_object('kind', 'reply', 'url', v_project_url);
  else
    v_link := jsonb_build_object('kind', 'none');
  end if;
  v_intent := coalesce(v_post.publication_intent, jsonb_build_object('kind', 'standalone'));

  if p_instant <= p_now then raise exception 'schedule_invalid_time'; end if;

  if p_kind = 'auto' then
    v_gap := coalesce((p_auto_constraints->>'gapMinutes')::integer, 0);
    if v_gap <= 0 then raise exception 'schedule_invalid_time'; end if;
    if private.post_schedule_gap_conflict(p_account_id, p_instant, v_gap, p_post_id) then
      raise exception 'schedule_slot_conflict';
    end if;
  end if;

  if v_post.composer_parts is null then
    v_assets := private.post_schedule_assets(p_post_id, p_user_id, p_workspace_id, p_project_id, v_post.media_revision);
    v_payload := private.post_schedule_payload(p_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision, v_content, v_account.language, v_link, v_intent, v_assets);
  else
    v_assets := private.composer_entry_assets(p_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision, v_post.composer_parts);
    v_payload := private.composer_entry_payload(p_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision, v_post.composer_parts, v_post.composer_thread_options, v_account.language,
      v_link, v_intent, v_assets);
  end if;

  insert into public.post_schedule_previews(
    post_id, user_id, workspace_id, project_id, account_id, kind, expected_revision,
    expected_media_revision, expected_link_revision, expected_plan_revision, content,
    ordered_assets, publication_intent, link_choice, instant_utc, display_timezone,
    input_local, auto_constraints, payload, digest, action_id
  ) values (
    p_post_id, p_user_id, p_workspace_id, p_project_id, p_account_id, p_kind, p_expected_revision,
    v_post.media_revision, v_post.product_link_revision, p_expected_plan_revision, v_content,
    private.post_schedule_public_assets(v_assets), v_intent, v_link, p_instant, p_display_timezone,
    p_input_local, p_auto_constraints,
    v_payload,
    private.post_schedule_digest(p_kind, p_post_id, p_expected_revision, v_post.media_revision,
      v_post.product_link_revision, p_expected_plan_revision, p_account_id, v_content,
      private.post_schedule_public_assets(v_assets), v_intent, v_link, p_instant, p_display_timezone,
      p_input_local, p_auto_constraints),
    p_action_id
  ) returning * into v_preview;
  return v_preview;
end;
$$;

create or replace function public.apply_post_schedule_working(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_plan_id uuid,
  p_expected_plan_revision integer, p_expected_post_revision integer, p_action_id text, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.post_schedule_plans%rowtype;
  v_post public.posts%rowtype;
  v_account public.social_accounts%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_assets jsonb;
  v_asset jsonb;
  v_payload jsonb;
  v_digest text;
  v_post_revision integer;
  v_media_revision integer;
  v_link_revision integer;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'applyWorking',
    'projectId', p_project_id, 'planId', p_plan_id,
    'expectedPlanRevision', p_expected_plan_revision,
    'expectedPostRevision', p_expected_post_revision)::text);
  select * into v_plan from public.post_schedule_plans
   where id = p_plan_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text, 0));
  select * into v_post from public.posts where id = v_plan.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('planId', v_action.result->>'planId', 'replayed', true);
  end if;
  select * into v_plan from public.post_schedule_plans where id = p_plan_id for update;
  if v_plan.plan_revision <> p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.lifecycle = 'canceled' then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.working_revision is null then raise exception 'schedule_revision_conflict'; end if;
  if coalesce(v_post.draft_revision, 0) is distinct from p_expected_post_revision then
    raise exception 'schedule_revision_conflict';
  end if;
  if not exists (
    select 1 from public.post_targets t
     where t.post_id = v_post.id and private.post_schedule_safe_pre_dispatch(t)
  ) and v_post.status not in ('draft', 'scheduled') then
    raise exception 'schedule_revision_conflict';
  end if;
  perform private.assert_post_schedule_mutable(v_post);
  if v_plan.instant_utc <= p_now then raise exception 'schedule_invalid_time'; end if;

  select * into v_account from public.social_accounts where id = v_plan.account_id;
  if not found or v_account.disconnected_at is not null or v_account.status = 'expired' then
    raise exception 'schedule_account_not_ready';
  end if;

  if v_post.composer_parts is not null then
    return private.apply_composer_schedule_working(v_plan, v_post, v_account.language,
      p_user_id, p_workspace_id, p_project_id, p_action_id, v_request_digest);
  end if;

  v_asset := null;
  for v_asset in select value from jsonb_array_elements(v_plan.working_assets) loop
    perform 1 from public.post_image_assets a
     where a.id = (v_asset->>'assetId')::uuid and a.state = 'ready'
       and a.user_id = p_user_id and a.workspace_id = p_workspace_id and a.project_id = p_project_id
     for update of a;
    if not found then raise exception 'schedule_asset_not_ready'; end if;
  end loop;

  v_media_revision := v_post.media_revision + 1;
  v_link_revision := v_post.product_link_revision + 1;
  v_post_revision := coalesce(v_post.draft_revision, 0) + 1;
  delete from public.post_image_refs where post_id = v_plan.post_id;
  insert into public.post_image_refs(post_id, asset_id, ordinal, alt)
  select v_plan.post_id, (asset->>'assetId')::uuid, (ordinality - 1)::integer,
    coalesce(asset->>'alt', '')
  from jsonb_array_elements(v_plan.working_assets) with ordinality as t(asset, ordinality);
  update public.posts set
    source_text = v_plan.working_content,
    draft_revision = v_post_revision,
    media_revision = v_media_revision,
    publication_intent = case when v_plan.working_intent = '{"kind":"standalone"}'::jsonb
      then null else v_plan.working_intent end,
    product_link_included = (v_plan.working_link->>'kind' = 'reply'),
    product_link_revision = v_link_revision,
    status = 'scheduled',
    scheduled_at = v_plan.instant_utc,
    claimed_at = null
   where id = v_plan.post_id;

  v_assets := private.post_schedule_assets(v_plan.post_id, p_user_id, p_workspace_id, p_project_id, v_media_revision);
  if private.post_schedule_public_assets(v_assets) is distinct from v_plan.working_assets then
    raise exception 'schedule_asset_not_ready';
  end if;
  v_payload := private.post_schedule_payload(v_plan.post_id, p_user_id, p_workspace_id, p_project_id,
    v_media_revision, v_plan.working_content, v_account.language, v_plan.working_link,
    v_plan.working_intent, v_assets);
  v_digest := private.post_schedule_digest('update', v_plan.post_id, v_post_revision,
    v_media_revision, v_link_revision, v_plan.plan_revision, v_plan.account_id,
    v_plan.working_content, v_plan.working_assets, v_plan.working_intent, v_plan.working_link,
    v_plan.instant_utc, v_plan.display_timezone, v_plan.input_local, v_plan.auto_constraints);

  update public.post_schedule_plans set
    plan_revision = plan_revision + 1,
    approved_revision = v_post_revision,
    approved_media_revision = v_media_revision,
    approved_link_revision = v_link_revision,
    content = v_plan.working_content,
    ordered_assets = v_plan.working_assets,
    publication_intent = v_plan.working_intent,
    link_choice = v_plan.working_link,
    payload = v_payload,
    preview_digest = v_digest,
    lifecycle = 'scheduled',
    working_revision = null, working_content = null, working_assets = null,
    working_intent = null, working_link = null
   where id = p_plan_id;
  perform private.materialize_post_schedule_target(v_plan.post_id, v_plan.account_id, v_payload,
    p_user_id, p_workspace_id, p_project_id);

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'applyWorking', v_request_digest, jsonb_build_object('planId', p_plan_id));
  return jsonb_build_object('planId', p_plan_id, 'replayed', false);
end;
$$;
