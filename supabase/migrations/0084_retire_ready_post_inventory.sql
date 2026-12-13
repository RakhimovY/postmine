
begin;

lock table
  public.agents_feed,
  public.legacy_ready_post_history,
  public.generated_post_x_metrics,
  public.publication_x_metrics,
  public.project_generation_runs,
  public.project_generation_run_requests,
  public.project_generation_source_bonuses,
  public.workspace_agent_settings,
  public.posts,
  public.post_targets,
  public.project_chat_turns,
  public.composer_turn_attachments,
  public.canonical_publications,
  public.opportunity_active_items,
  public.project_profiles
in access exclusive mode;

select public.assert_legacy_ready_post_history_snapshot(null);

do $$
begin
  if exists (
    select 1 from public.project_generation_runs where status = 'active'
  ) then
    raise exception 'ready_post_retirement_active_generation_run';
  end if;

  if exists (
    select 1
    from public.posts p
    where p.legacy_ready_post_id is not null
      and (
        p.status = 'publishing'
        or exists (
          select 1 from public.post_targets t
          where t.post_id = p.id and t.status = 'publishing'
        )
      )
  ) then
    raise exception 'ready_post_retirement_active_publication_claim';
  end if;

  if exists (
    select 1
    from public.posts p
    cross join lateral public.resolve_legacy_post_ownership(p.id) ownership
    where ownership.project_id is distinct from p.project_id
      or ownership.legacy_ready_post_id is distinct from p.legacy_ready_post_id
  ) then
    raise exception 'ready_post_retirement_post_ownership_mismatch';
  end if;

  if exists (
    select 1
    from public.composer_turn_attachments a
    where a.kind = 'own_draft'
      and not exists (
        select 1 from public.legacy_ready_post_history h
        where h.id::text = a.ref
          and h.project_id = a.project_id
          and h.workspace_id = a.workspace_id
      )
  ) then
    raise exception 'ready_post_retirement_unresolved_chat_attachment';
  end if;

  if exists (
    select 1
    from public.project_chat_turns t
    where t.pinned_card_id is not null
      and not exists (
        select 1 from public.legacy_ready_post_history h
        where h.id = t.pinned_card_id
          and h.project_id = t.project_id
          and h.workspace_id = t.workspace_id
      )
  ) then
    raise exception 'ready_post_retirement_unresolved_chat_pin';
  end if;

  if exists (
    select 1
    from public.canonical_publications c
    where c.canonical_source_kind = 'agent_feed_card'
      and not exists (
        select 1 from public.legacy_ready_post_history h
        where h.id = c.card_id
          and h.project_id = c.project_id
          and h.workspace_id = c.workspace_id
          and h.publication_identity_id = c.canonical_source_id
      )
  ) then
    raise exception 'ready_post_retirement_unresolved_publication_source';
  end if;

  if exists (
    select 1
    from public.opportunity_active_items active
    join public.agents_feed feed on feed.id = active.item_id
    where feed.type = 'post'
  ) then
    raise exception 'ready_post_retirement_post_in_opportunity_active_mapping';
  end if;

  if exists (
    select 1 from public.agents_feed where type not in ('post', 'opportunity')
  ) then
    raise exception 'ready_post_retirement_unexpected_feed_type';
  end if;

  if exists (
    select 1
    from public.agents_feed
    where type = 'opportunity'
      and (
        content_hash is not null
        or angle is not null
        or posted_url is not null
        or translations is distinct from '{}'::jsonb
        or next_at is not null
        or slot_index is not null
        or direction is not null
        or draft_revision <> 0
        or manually_published_at is not null
      )
  ) then
    raise exception 'ready_post_retirement_opportunity_uses_post_only_column';
  end if;

  if exists (
    select 1
    from public.generated_post_x_metrics old
    full join (
      select * from public.publication_x_metrics where legacy_ready_post_id is not null
    ) new on new.target_id = old.target_id
    where old.target_id is null
      or new.target_id is null
      or new.legacy_ready_post_id is distinct from old.feed_item_id
      or new.project_id is distinct from old.project_id
      or new.workspace_id is distinct from old.workspace_id
      or new.account_id is distinct from old.account_id
      or new.remote_post_id is distinct from old.remote_post_id
      or new.reply_count is distinct from old.reply_count
      or new.reply_count_observed_at is distinct from old.reply_count_observed_at
      or new.created_at is distinct from old.created_at
      or new.updated_at is distinct from old.updated_at
  ) then
    raise exception 'ready_post_retirement_metric_copy_mismatch';
  end if;
end
$$;

create or replace function public.commit_composer_assistant_turn(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_idempotency_key text,
  p_turn_content text,
  p_source_text text,
  p_card_id uuid,
  p_expected_revision integer,
  p_draft_content text,
  p_content_hash text
) returns table(outcome text, turn_id uuid, card_id uuid, revision integer, content text)
language plpgsql security definer set search_path = public as $$
declare
  v_turn_id uuid;
begin
  if btrim(p_idempotency_key) = '' or length(p_idempotency_key) > 128 then
    raise exception 'invalid_idempotency_key';
  end if;
  if btrim(p_turn_content) = '' then raise exception 'empty_assistant_turn'; end if;
  if p_card_id is not null
    or (p_expected_revision is not null and p_expected_revision <> -1)
    or p_draft_content is not null
    or p_content_hash is not null then
    raise exception 'legacy_ready_post_write_forbidden';
  end if;

  perform 1
  from public.projects p
  join public.workspace_members wm on wm.workspace_id = p.workspace_id
  where p.id = p_project_id
    and p.workspace_id = p_workspace_id
    and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_idempotency_key, 0));
  select t.id into v_turn_id
  from public.project_chat_turns t
  where t.user_id = p_user_id
    and t.idempotency_key = p_idempotency_key
    and t.role = 'assistant';
  if found then
    return query select 'duplicate'::text, v_turn_id, null::uuid, null::integer, null::text;
    return;
  end if;

  insert into public.project_chat_turns (
    project_id, workspace_id, user_id, conversation_id, pinned_card_id, role,
    content, source_text, idempotency_key
  ) values (
    p_project_id, p_workspace_id, p_user_id, p_conversation_id, null, 'assistant',
    p_turn_content, p_source_text, p_idempotency_key
  ) returning id into v_turn_id;

  return query select 'recorded'::text, v_turn_id, null::uuid, null::integer, null::text;
end
$$;

revoke all on function public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text, uuid, integer, text, text
) from public, anon, authenticated;
grant execute on function public.commit_composer_assistant_turn(
  uuid, uuid, uuid, uuid, text, text, text, uuid, integer, text, text
) to service_role;

drop function public.apply_composer_draft(uuid, uuid, uuid, integer, text, text);
drop function public.swap_agents_feed_current_post(
  uuid, uuid, uuid, text, text, text, text, text, numeric, text, timestamptz, integer
);
drop function public.claim_project_generation_run(
  uuid, uuid, text, text, text, uuid, uuid, integer
);
drop function public.sync_generated_post_x_reply_count(
  uuid, uuid, uuid, text, text, bigint, timestamptz
);
drop trigger agents_feed_rotate_publication_identity on public.agents_feed;
drop function public.rotate_agents_feed_publication_identity();
drop table public.workspace_agent_settings;

drop table public.generated_post_x_metrics;

drop table public.project_generation_run_requests;
drop table public.project_generation_source_bonuses;
drop table public.project_generation_runs;

delete from public.agents_feed where type = 'post';

drop index public.agents_feed_project_current_post_direction_slot;
drop index public.agents_feed_project_post_slot_created;
drop index public.agents_feed_project_platform_hash;
drop index public.agents_feed_ws_platform_hash;
drop index public.agents_feed_publication_identity_unique;

alter table public.agents_feed
  drop constraint agents_feed_direction_supported,
  drop constraint agents_feed_post_slot_index_required,
  drop constraint agents_feed_post_slot_index_supported;

alter table public.agents_feed
  drop column content_hash,
  drop column angle,
  drop column posted_url,
  drop column translations,
  drop column next_at,
  drop column slot_index,
  drop column direction,
  drop column draft_revision,
  drop column manually_published_at,
  drop column publication_identity_id;

alter table public.agents_feed alter column type set default 'opportunity';
alter table public.agents_feed add constraint agents_feed_opportunity_only
  check (type = 'opportunity');

drop policy agents_feed_insert on public.agents_feed;
drop policy agents_feed_update on public.agents_feed;
drop policy agents_feed_delete on public.agents_feed;
drop policy agents_feed_select on public.agents_feed;
create policy agents_feed_member_read on public.agents_feed for select to authenticated
  using (workspace_id in (select private.user_workspace_ids()));

revoke all on table public.agents_feed from public, anon, authenticated;
grant select on table public.agents_feed to authenticated;
grant select, insert, update, delete on table public.agents_feed to service_role;

update public.project_profiles
set onboarding = onboarding - 'writing_unlocked'
where onboarding ? 'writing_unlocked';

drop function public.resolve_legacy_post_ownership(uuid);
drop function public.legacy_ready_post_visibility_reasons(uuid);
drop function public.assert_legacy_ready_post_history_snapshot(uuid);

commit;
