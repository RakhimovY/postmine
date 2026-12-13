create table if not exists public.composer_turn_image_refs (
  turn_id uuid not null references public.project_chat_turns(id) on delete cascade,
  asset_id uuid not null references public.post_image_assets(id),
  ordinal integer not null check (ordinal between 0 and 3),
  alt text not null default '' check (char_length(alt) <= 1000),
  primary key (turn_id, asset_id),
  unique (turn_id, ordinal)
);
create index if not exists composer_turn_image_asset on public.composer_turn_image_refs(asset_id);
alter table public.composer_turn_image_refs enable row level security;
revoke all on public.composer_turn_image_refs from public, anon, authenticated;
grant select, insert, delete on public.composer_turn_image_refs to service_role;

create or replace function private.capture_composer_turn_images() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.composer_conversations c where c.id = new.conversation_id
    and c.user_id = new.user_id and c.workspace_id = new.workspace_id
    and c.project_id = new.project_id for update;
  if not found then return new; end if;
  insert into public.composer_turn_image_refs(turn_id, asset_id, ordinal, alt)
    select new.id, r.asset_id, r.ordinal, r.alt from public.post_image_refs r
    join public.post_image_assets a on a.id = r.asset_id
    where r.conversation_id = new.conversation_id and a.user_id = new.user_id
      and a.workspace_id = new.workspace_id and a.project_id = new.project_id
      and a.state <> 'cancelled';
  return new;
end;
$$;
revoke all on function private.capture_composer_turn_images() from public, anon, authenticated;

create or replace function public.cancel_unreferenced_post_image(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_asset_id uuid,p_require_unreferenced boolean default true) returns boolean
language plpgsql security definer set search_path = '' as $$
declare a public.post_image_assets%rowtype;
begin
  select * into a from public.post_image_assets where id=p_asset_id and user_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id for update;
  if not found then raise exception 'image_not_found'; end if;
  if exists(select 1 from public.post_image_refs where asset_id=a.id)
    or exists(select 1 from public.post_image_plan_refs where asset_id=a.id)
    or exists(select 1 from public.composer_turn_image_refs where asset_id=a.id) then
    if p_require_unreferenced then raise exception 'image_referenced'; end if;
    return false;
  end if;
  update public.post_image_assets set state='cancelled',cleanup_pending=true,updated_at=now() where id=a.id;
  return true;
end;
$$;

do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'composer_capture_turn_images' and tgrelid = 'public.project_chat_turns'::regclass) then
    create trigger composer_capture_turn_images after insert on public.project_chat_turns
      for each row when (new.role = 'user') execute function private.capture_composer_turn_images();
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'post_image_last_turn_reference' and tgrelid = 'public.composer_turn_image_refs'::regclass) then
    create constraint trigger post_image_last_turn_reference after delete on public.composer_turn_image_refs
      deferrable initially deferred for each row execute function private.post_image_reference_removed();
  end if;
end $$;
