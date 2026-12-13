create or replace function private.fence_post_image_completion() returns trigger
language plpgsql security definer set search_path = '' as $$
declare a public.post_image_assets%rowtype;
begin
  if new.bucket_id <> 'post-images' then return new; end if;
  select * into a from public.post_image_assets
    where id::text = split_part(new.name, '/', 4) for update;
  if not found or a.state = 'cancelled' then raise exception 'image_cancelled'; end if;
  if new.name = private.post_image_object_path(a, 'input') then
    if a.state <> 'pending' or (coalesce(new.owner_id, '') <> a.user_id::text and not (new.owner_id is null and auth.role() = 'service_role')) then
      raise exception 'image_upload_closed';
    end if;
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
