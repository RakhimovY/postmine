create table public.post_image_assets (
  id uuid primary key,
  user_id uuid not null,
  workspace_id uuid not null,
  project_id uuid not null,
  conversation_id uuid not null,
  input_mime text not null check (input_mime in ('image/jpeg','image/png','image/webp','image/heic','image/heif')),
  input_bytes integer not null check (input_bytes between 1 and 5000000),
  state text not null default 'pending' check (state in ('pending','normalizing','error','ready','cancelled')),
  error_code text,
  normalization_token uuid,
  mime text check (mime in ('image/jpeg','image/png','image/webp')),
  byte_size integer check (byte_size between 1 and 5000000),
  width integer check (width > 0),
  height integer check (height > 0),
  sha256 text check (sha256 ~ '^[a-f0-9]{64}$'),
  cleanup_pending boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (width::bigint * height <= 40000000),
  check (state <> 'ready' or (mime is not null and byte_size is not null and width is not null and height is not null and sha256 is not null))
);
create index post_image_asset_scope on public.post_image_assets(user_id, project_id, created_at);
alter table public.post_image_assets enable row level security;
revoke all on public.post_image_assets from public, anon, authenticated;
grant all on public.post_image_assets to service_role;

alter table public.composer_conversations add column image_revision integer not null default 0;
alter table public.posts add column media_revision integer not null default 0;
create table public.post_image_refs (
  asset_id uuid not null references public.post_image_assets(id),
  conversation_id uuid references public.composer_conversations(id) on delete cascade,
  post_id uuid references public.posts(id) on delete cascade,
  ordinal integer not null check (ordinal between 0 and 3),
  alt text not null default '' check (char_length(alt) <= 1000),
  check ((conversation_id is null) <> (post_id is null))
);
create unique index post_image_conversation_asset on public.post_image_refs(conversation_id, asset_id) where conversation_id is not null;
create unique index post_image_post_asset on public.post_image_refs(post_id, asset_id) where post_id is not null;
create unique index post_image_conversation_order on public.post_image_refs(conversation_id, ordinal) where conversation_id is not null;
create unique index post_image_post_order on public.post_image_refs(post_id, ordinal) where post_id is not null;
alter table public.post_image_refs enable row level security;
revoke all on public.post_image_refs from public, anon, authenticated;
grant all on public.post_image_refs to service_role;

create table public.post_image_plan_refs (
  target_id uuid not null references public.post_targets(id) on delete cascade,
  asset_id uuid not null references public.post_image_assets(id),
  primary key(target_id, asset_id)
);
alter table public.post_image_plan_refs enable row level security;
revoke all on public.post_image_plan_refs from public, anon, authenticated;
grant all on public.post_image_plan_refs to service_role;

create function private.post_image_object_path(a public.post_image_assets, variant text) returns text
language sql immutable set search_path = '' as $$
  select a.user_id::text || '/' || a.project_id::text || '/' || a.conversation_id::text || '/' || a.id::text || '/' || variant;
$$;
revoke all on function private.post_image_object_path(public.post_image_assets, text) from public, anon, authenticated;
grant execute on function private.post_image_object_path(public.post_image_assets, text) to service_role;

create function public.post_image_upload_allowed(object_name text) returns boolean
language sql security definer set search_path = '' as $$
  select exists(select 1 from public.post_image_assets a
    join public.composer_conversations c on c.id = a.conversation_id and c.user_id = a.user_id and c.project_id = a.project_id
    join public.workspace_members m on m.workspace_id = a.workspace_id and m.user_id = a.user_id
    where a.user_id = (select auth.uid()) and a.state = 'pending'
      and object_name = private.post_image_object_path(a, 'input'));
$$;
revoke all on function public.post_image_upload_allowed(text) from public, anon;
grant execute on function public.post_image_upload_allowed(text) to authenticated;
create policy post_images_input_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'post-images' and public.post_image_upload_allowed(name));

create function private.fence_post_image_completion() returns trigger
language plpgsql security definer set search_path = '' as $$
declare a public.post_image_assets%rowtype;
begin
  if new.bucket_id <> 'post-images' then return new; end if;
  select * into a from public.post_image_assets
    where id::text = split_part(new.name, '/', 4) for update;
  if not found or a.state = 'cancelled' then raise exception 'image_cancelled'; end if;
  if new.name = private.post_image_object_path(a, 'input') then
    if a.state <> 'pending' or coalesce(new.owner_id, '') <> a.user_id::text then raise exception 'image_upload_closed'; end if;
    if exists(select 1 from storage.objects o where o.bucket_id = new.bucket_id and o.name = new.name and o.version <> new.version) then
      raise exception 'image_upload_exists';
    end if;
  elsif new.name = private.post_image_object_path(a, 'normalized') then
    if a.state <> 'normalizing' then raise exception 'image_upload_closed'; end if;
  else raise exception 'image_not_found';
  end if;
  return new;
end;
$$;
revoke all on function private.fence_post_image_completion() from public, anon, authenticated;
create trigger post_images_completion_fence before insert or update on storage.objects
  for each row when (new.bucket_id = 'post-images') execute function private.fence_post_image_completion();

create function public.allocate_post_images(p_user_id uuid, p_workspace_id uuid, p_project_id uuid,
  p_conversation_id uuid, p_uploads jsonb, p_post_id uuid default null, p_post_revision integer default null, p_media_revision integer default null) returns void
language plpgsql security definer set search_path = '' as $$
declare c public.composer_conversations%rowtype; p public.posts%rowtype; item jsonb; a public.post_image_assets%rowtype; n integer;
begin
  c := public.ensure_composer_conversation(p_user_id,p_workspace_id,p_project_id,p_conversation_id);
  if p_post_id is not null then
    select * into p from public.posts where id=p_post_id and author_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id and conversation_id=c.id for update;
    if not found or p.status<>'draft' or p_post_revision is null or p.draft_revision is distinct from p_post_revision or p.media_revision is distinct from p_media_revision then raise exception 'image_snapshot_changed'; end if;
  end if;
  if jsonb_typeof(p_uploads) <> 'array' or jsonb_array_length(p_uploads) not between 1 and 4 then raise exception 'image_limit'; end if;
  if (select count(distinct value->>'uploadId') from jsonb_array_elements(p_uploads)) <> jsonb_array_length(p_uploads) then raise exception 'image_limit'; end if;
  select count(*) into n from public.post_image_refs where (p_post_id is null and conversation_id=c.id) or post_id=p_post_id;
  if n + (select count(*) from jsonb_array_elements(p_uploads) i where not exists(select 1 from public.post_image_refs r where ((p_post_id is null and r.conversation_id=c.id) or r.post_id=p_post_id) and r.asset_id=(i->>'uploadId')::uuid)) > 4 then raise exception 'image_limit'; end if;
  for item in select value from jsonb_array_elements(p_uploads) loop
    select * into a from public.post_image_assets where id = (item->>'uploadId')::uuid for update;
    if found then
      if a.user_id <> p_user_id or a.project_id <> p_project_id or a.workspace_id <> p_workspace_id or a.conversation_id <> c.id then raise exception 'image_not_found'; end if;
      if a.state = 'cancelled' then raise exception 'image_cancelled'; end if;
      if a.input_mime <> item->>'mime' or a.input_bytes <> (item->>'bytes')::integer then raise exception 'image_snapshot_changed'; end if;
    else
      insert into public.post_image_assets(id,user_id,workspace_id,project_id,conversation_id,input_mime,input_bytes)
        values((item->>'uploadId')::uuid,p_user_id,p_workspace_id,p_project_id,c.id,item->>'mime',(item->>'bytes')::integer);
      insert into public.post_image_refs(asset_id,conversation_id,post_id,ordinal) values((item->>'uploadId')::uuid,case when p_post_id is null then c.id else null end,p_post_id,n);
      n := n + 1;
    end if;
  end loop;
  if p_post_id is null then update public.composer_conversations set image_revision=image_revision+1 where id=c.id;
  else update public.posts set media_revision=media_revision+1,updated_at=now() where id=p_post_id; end if;
end;
$$;
revoke all on function public.allocate_post_images(uuid,uuid,uuid,uuid,jsonb,uuid,integer,integer) from public,anon,authenticated;
grant execute on function public.allocate_post_images(uuid,uuid,uuid,uuid,jsonb,uuid,integer,integer) to service_role;

create function public.replace_post_images(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,
  p_conversation_id uuid,p_post_id uuid,p_post_revision integer,p_media_revision integer,p_images jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare c public.composer_conversations%rowtype; p public.posts%rowtype; item jsonb; n integer := 0; removed uuid[]; aid uuid;
begin
  c := public.ensure_composer_conversation(p_user_id,p_workspace_id,p_project_id,p_conversation_id);
  if p_post_id is not null then
    select * into p from public.posts where id=p_post_id and author_id=p_user_id and workspace_id=p_workspace_id
      and project_id=p_project_id and conversation_id=c.id for update;
    if not found then raise exception 'post_not_found'; end if;
    if p.status <> 'draft' or p_post_revision is null or p.draft_revision is distinct from p_post_revision or p.media_revision is distinct from p_media_revision then raise exception 'image_snapshot_changed'; end if;
  elsif c.image_revision is distinct from p_media_revision then raise exception 'image_snapshot_changed'; end if;
  if jsonb_typeof(p_images) <> 'array' or jsonb_array_length(p_images)>4 then raise exception 'image_limit'; end if;
  if (select count(distinct value->>'assetId') from jsonb_array_elements(p_images)) <> jsonb_array_length(p_images) then raise exception 'image_limit'; end if;
  for item in select value from jsonb_array_elements(p_images) loop
    perform 1 from public.post_image_assets a where a.id=(item->>'assetId')::uuid and a.user_id=p_user_id
      and a.workspace_id=p_workspace_id and a.project_id=p_project_id and a.state<>'cancelled'
      and (a.state='ready' or exists(select 1 from public.post_image_refs r where r.asset_id=a.id and
        ((p_post_id is null and r.conversation_id=c.id) or r.post_id=p_post_id))) for update;
    if not found then raise exception 'image_not_found'; end if;
    if char_length(coalesce(item->>'alt',''))>1000 then raise exception 'image_alt'; end if;
  end loop;
  select array_agg(asset_id) into removed from public.post_image_refs where
    (p_post_id is null and conversation_id=c.id) or post_id=p_post_id;
  delete from public.post_image_refs where (p_post_id is null and conversation_id=c.id) or post_id=p_post_id;
  for item in select value from jsonb_array_elements(p_images) loop
    insert into public.post_image_refs(asset_id,conversation_id,post_id,ordinal,alt)
      values((item->>'assetId')::uuid,case when p_post_id is null then c.id else null end,p_post_id,n,coalesce(item->>'alt',''));
    n := n+1;
  end loop;
  if p_post_id is null then update public.composer_conversations set image_revision=image_revision+1 where id=c.id;
  else update public.posts set media_revision=media_revision+1,updated_at=now() where id=p_post_id; end if;
  foreach aid in array coalesce(removed,'{}'::uuid[]) loop
    perform public.cancel_unreferenced_post_image(p_user_id,p_workspace_id,p_project_id,aid,false);
  end loop;
end;
$$;
revoke all on function public.replace_post_images(uuid,uuid,uuid,uuid,uuid,integer,integer,jsonb) from public,anon,authenticated;
grant execute on function public.replace_post_images(uuid,uuid,uuid,uuid,uuid,integer,integer,jsonb) to service_role;

create function public.cancel_unreferenced_post_image(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_asset_id uuid,p_require_unreferenced boolean default true) returns boolean
language plpgsql security definer set search_path = '' as $$
declare a public.post_image_assets%rowtype;
begin
  select * into a from public.post_image_assets where id=p_asset_id and user_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id for update;
  if not found then raise exception 'image_not_found'; end if;
  if exists(select 1 from public.post_image_refs where asset_id=a.id) or exists(select 1 from public.post_image_plan_refs where asset_id=a.id) then
    if p_require_unreferenced then raise exception 'image_referenced'; end if;
    return false;
  end if;
  update public.post_image_assets set state='cancelled',cleanup_pending=true,updated_at=now() where id=a.id;
  return true;
end;
$$;
revoke all on function public.cancel_unreferenced_post_image(uuid,uuid,uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.cancel_unreferenced_post_image(uuid,uuid,uuid,uuid,boolean) to service_role;

create function private.post_image_reference_removed() returns trigger
language plpgsql security definer set search_path = '' as $$
declare a public.post_image_assets%rowtype;
begin
  select * into a from public.post_image_assets where id=old.asset_id for update;
  perform public.cancel_unreferenced_post_image(a.user_id,a.workspace_id,a.project_id,a.id,false);
  return old;
end;
$$;
create constraint trigger post_image_last_reference after delete on public.post_image_refs
  deferrable initially deferred for each row execute function private.post_image_reference_removed();
create constraint trigger post_image_last_plan_reference after delete on public.post_image_plan_refs
  deferrable initially deferred for each row execute function private.post_image_reference_removed();
revoke all on function private.post_image_reference_removed() from public,anon,authenticated;
