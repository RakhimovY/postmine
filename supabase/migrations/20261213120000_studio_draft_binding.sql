create table private.studio_draft_bindings (
  studio_post_id uuid primary key references public.studio_posts(id) on delete cascade,
  draft_post_id uuid unique references public.posts(id) on delete set null,
  draft_create_digest bytea not null
);
alter table private.studio_draft_bindings enable row level security;
revoke all on private.studio_draft_bindings from public, anon, authenticated, service_role;

create function private.studio_draft_digest(
  p_parts jsonb, p_photos jsonb, p_title text, p_scratchpad text, p_thread_options jsonb
) returns bytea language sql immutable set search_path = '' as $$
  select sha256(convert_to(jsonb_build_array(p_title, p_scratchpad, p_thread_options,
    jsonb_agg(jsonb_build_array(part - 'id', (
      select jsonb_agg(photo - 'partId' order by position)
      from jsonb_array_elements(p_photos) with ordinality as images(photo, position)
      where (photo->>'partId')::uuid = (part->>'id')::uuid
    )) order by ordinal)
  )::text, 'UTF8'))
  from jsonb_array_elements(p_parts) with ordinality as parts(part, ordinal);
$$;
revoke all on function private.studio_draft_digest(jsonb,jsonb,text,text,jsonb) from public, anon, authenticated, service_role;

create function public.studio_save_composer_entry(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_studio_post_id uuid,
  p_parts jsonb, p_photos jsonb, p_title text, p_scratchpad text, p_thread_options jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  card_status text;
  binding private.studio_draft_bindings%rowtype;
  requested bytea;
  draft record;
  photos jsonb;
  outcome text := 'replayed';
begin
  select s.status into card_status from public.studio_posts s
    join public.workspace_members m on m.workspace_id = s.workspace_id and m.user_id = s.user_id
    join public.workspaces w on w.id = s.workspace_id and w.owner_id = s.user_id
    join public.projects p on p.workspace_id = s.workspace_id and p.id = p_project_id
    where s.id = p_studio_post_id and s.user_id = p_user_id and s.workspace_id = p_workspace_id
    for update of s for key share of p, m, w;
  if not found then raise exception 'composer_stale_revision'; end if;

  requested := private.studio_draft_digest(p_parts, p_photos, p_title, p_scratchpad, p_thread_options);
  select * into binding from private.studio_draft_bindings where studio_post_id = p_studio_post_id;
  if found then
    if card_status <> 'drafted' or binding.draft_post_id is null then raise exception 'composer_stale_revision'; end if;
  else
    if card_status not in ('new', 'used', 'dismissed') then raise exception 'composer_stale_revision'; end if;
    binding.draft_post_id := (public.save_composer_entry(p_user_id, p_workspace_id, p_project_id, null, null,
      p_parts, p_photos, p_title, p_scratchpad, p_thread_options)->>'postId')::uuid;
    insert into private.studio_draft_bindings(studio_post_id, draft_post_id, draft_create_digest)
      values (p_studio_post_id, binding.draft_post_id, requested);
    perform public.studio_post_transition(p_user_id, p_studio_post_id, 'drafted');
    outcome := 'created';
  end if;

  select id, status, draft_revision, source_text, scheduled_at, created_at, updated_at,
         composer_parts, composer_title, composer_scratchpad, composer_thread_options, composer_last_error
    into draft from public.posts
    where id = binding.draft_post_id and author_id = p_user_id and workspace_id = p_workspace_id
      and project_id = p_project_id and status = 'draft' and scheduled_at is null and composer_parts is not null
    for update;
  if not found then raise exception 'composer_stale_revision'; end if;
  photos := private.composer_entry_photos(draft.id, draft.composer_parts);
  if outcome = 'replayed' and (
    draft.draft_revision is distinct from 1 or requested is distinct from binding.draft_create_digest
    or draft.source_text is distinct from private.composer_source_text(draft.composer_parts)
    or requested is distinct from private.studio_draft_digest(draft.composer_parts, photos,
      draft.composer_title, draft.composer_scratchpad, draft.composer_thread_options)
  ) then
    outcome := 'conflict';
  end if;
  return jsonb_build_object('outcome', outcome, 'post', draft, 'photos', photos);
end;
$$;
revoke all on function public.studio_save_composer_entry(uuid,uuid,uuid,uuid,jsonb,jsonb,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.studio_save_composer_entry(uuid,uuid,uuid,uuid,jsonb,jsonb,text,text,jsonb) to service_role;
