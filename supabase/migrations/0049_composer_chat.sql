
alter table public.agents_feed
  add column if not exists draft_revision integer not null default 0,
  add column if not exists manually_published_at timestamptz;

create or replace function public.apply_composer_draft(
  p_workspace_id uuid,
  p_project_id uuid,
  p_card_id uuid,
  p_base_revision integer,
  p_content text,
  p_content_hash text
) returns table(outcome text, revision integer, content text)
language plpgsql security definer set search_path = public as $$
begin
  return query
  update public.agents_feed f set
    content = p_content,
    content_hash = p_content_hash,
    draft_revision = f.draft_revision + 1,
    source_thread = jsonb_set(
      coalesce(f.source_thread, '{}'::jsonb),
      '{generation,editedAt}', to_jsonb(clock_timestamp()), true
    )
  where f.id = p_card_id and f.workspace_id = p_workspace_id and f.project_id = p_project_id
    and f.type = 'post' and f.status = 'current' and f.draft_revision = p_base_revision
  returning 'applied'::text, f.draft_revision, f.content;

  if found then return; end if;
  return query select 'conflict'::text, f.draft_revision, f.content
    from public.agents_feed f
    where f.id = p_card_id and f.workspace_id = p_workspace_id and f.project_id = p_project_id
      and f.type = 'post' and f.status = 'current';
end $$;

revoke all on function public.apply_composer_draft(uuid, uuid, uuid, integer, text, text) from public, anon, authenticated;
grant execute on function public.apply_composer_draft(uuid, uuid, uuid, integer, text, text) to service_role;
