
create table public.studio_post_image_refs (
  post_id  uuid        not null references public.studio_posts (id) on delete cascade,
  user_id  uuid        not null references auth.users (id) on delete cascade,
  asset_id uuid        not null references public.post_image_assets (id),
  ordinal  int         not null check (ordinal between 0 and 3),
  primary key (post_id, ordinal),
  unique (post_id, asset_id)
);
create index studio_post_image_refs_asset on public.studio_post_image_refs (asset_id);

alter table public.studio_post_image_refs enable row level security;
create policy studio_post_image_refs_select on public.studio_post_image_refs for select
  using (user_id = (select auth.uid()));
revoke all on public.studio_post_image_refs from anon, authenticated;
grant select on public.studio_post_image_refs to authenticated;

create or replace function public.cancel_unreferenced_post_image(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_asset_id uuid,p_require_unreferenced boolean default true) returns boolean
language plpgsql security definer set search_path = '' as $$
declare a public.post_image_assets%rowtype;
begin
  select * into a from public.post_image_assets where id=p_asset_id and user_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id for update;
  if not found then raise exception 'image_not_found'; end if;
  if exists(select 1 from public.post_image_refs where asset_id=a.id)
    or exists(select 1 from public.post_image_plan_refs where asset_id=a.id)
    or exists(select 1 from public.composer_turn_image_refs where asset_id=a.id)
    or exists(select 1 from public.studio_post_image_refs where asset_id=a.id) then
    if p_require_unreferenced then raise exception 'image_referenced'; end if;
    return false;
  end if;
  update public.post_image_assets set state='cancelled',cleanup_pending=true,updated_at=now() where id=a.id;
  return true;
end;
$$;

create constraint trigger post_image_last_studio_reference after delete on public.studio_post_image_refs
  deferrable initially deferred for each row execute function private.post_image_reference_removed();

create function public.studio_post_image_attach(p_user uuid, p_post uuid, p_asset uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_status text; v_ordinal integer;
begin
  select status into v_status from public.studio_posts where id = p_post and user_id = p_user for update;
  if not found then raise exception 'post_not_found'; end if;
  if v_status <> 'new' then raise exception 'post_not_in_review'; end if;
  perform 1 from public.post_image_assets a where a.id = p_asset and a.user_id = p_user and a.state = 'ready';
  if not found then raise exception 'image_not_found'; end if;
  select min(g) into v_ordinal from generate_series(0, 3) g
   where not exists (select 1 from public.studio_post_image_refs r where r.post_id = p_post and r.ordinal = g);
  if v_ordinal is null then raise exception 'image_limit'; end if;
  insert into public.studio_post_image_refs (post_id, user_id, asset_id, ordinal) values (p_post, p_user, p_asset, v_ordinal);
  return v_ordinal;
end;
$$;
revoke all on function public.studio_post_image_attach(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.studio_post_image_attach(uuid, uuid, uuid) to service_role;

create function public.studio_post_image_detach(p_user uuid, p_post uuid, p_asset uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  select status into v_status from public.studio_posts where id = p_post and user_id = p_user for update;
  if not found then raise exception 'post_not_found'; end if;
  if v_status <> 'new' then raise exception 'post_not_in_review'; end if;
  delete from public.studio_post_image_refs where post_id = p_post and user_id = p_user and asset_id = p_asset;
  if not found then raise exception 'image_not_found'; end if;
end;
$$;
revoke all on function public.studio_post_image_detach(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.studio_post_image_detach(uuid, uuid, uuid) to service_role;
