
alter table public.composer_batch_edit_applications
  add column if not exists outcome text not null default 'saved',
  add column if not exists proposed_text text,
  add column if not exists edit_retry_available boolean;

alter table public.composer_batch_edit_applications
  alter column turn_id drop not null,
  alter column revision drop not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'composer_batch_edit_applications_outcome_shape'
      and conrelid = 'public.composer_batch_edit_applications'::regclass
  ) then
    alter table public.composer_batch_edit_applications
      add constraint composer_batch_edit_applications_outcome_shape check (
        case outcome
          when 'saved' then turn_id is not null and revision is not null
          else outcome in (
            'conflict', 'post_not_editable', 'slot_not_editable', 'not_found',
            'missing_output', 'unparseable_output', 'refused_output', 'empty_output',
            'storage_rejected', 'unknown_result'
          )
        end
      );
  end if;
end $$;

drop function if exists public.apply_composer_batch_slot_revision(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, integer, text
);
create function public.apply_composer_batch_slot_revision(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_collection_id uuid,
  p_slot_id uuid,
  p_post_id uuid,
  p_request_id text,
  p_expected_revision integer,
  p_text text,
  p_record_failure text default null,
  p_edit_retry_available boolean default null
) returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_slot public.composer_batch_slots%rowtype;
  v_applied public.composer_batch_edit_applications%rowtype;
  v_current_text text;
  v_result jsonb;
begin
  if btrim(coalesce(p_request_id, '')) = '' or length(p_request_id) > 128 then
    raise exception 'invalid_request_id';
  end if;
  if p_record_failure is not null and p_record_failure = 'saved' then
    raise exception 'invalid_failure_outcome';
  end if;

  perform 1
  from public.projects project
  join public.workspace_members member on member.workspace_id = project.workspace_id
  where project.id = p_project_id
    and project.workspace_id = p_workspace_id
    and member.user_id = p_user_id;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;

  perform pg_advisory_xact_lock(
    hashtextextended(p_user_id::text || ':' || p_request_id || ':' || p_slot_id::text, 0)
  );

  select * into v_applied
  from public.composer_batch_edit_applications application
  where application.user_id = p_user_id
    and application.request_id = p_request_id
    and application.slot_id = p_slot_id;
  if found and v_applied.outcome = 'saved' then
    select post.source_text into v_current_text from public.posts post where post.id = v_applied.post_id;
    return jsonb_build_object(
      'outcome', 'replay',
      'turnId', v_applied.turn_id,
      'postId', v_applied.post_id,
      'revision', v_applied.revision,
      'text', v_current_text
    );
  end if;

  select slot.* into v_slot
  from public.composer_batch_slots slot
  join public.composer_batch_collections collection
    on collection.id = slot.collection_id
   and collection.user_id = slot.user_id
   and collection.workspace_id = slot.workspace_id
   and collection.project_id = slot.project_id
  where slot.id = p_slot_id
    and slot.collection_id = p_collection_id
    and slot.user_id = p_user_id
    and slot.workspace_id = p_workspace_id
    and slot.project_id = p_project_id
    and collection.conversation_id = p_conversation_id
  for update of slot;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if v_slot.post_id is distinct from p_post_id then
    return jsonb_build_object('outcome', 'not_found');
  end if;

  if p_record_failure is not null then
    insert into public.composer_batch_edit_applications (
      user_id, workspace_id, project_id, collection_id, slot_id, request_id,
      post_id, turn_id, revision, outcome, proposed_text, edit_retry_available
    ) values (
      p_user_id, p_workspace_id, p_project_id, p_collection_id, p_slot_id, p_request_id,
      p_post_id, null, null, p_record_failure, p_text, p_edit_retry_available
    )
    on conflict (user_id, request_id, slot_id) do update
      set outcome = excluded.outcome,
          proposed_text = excluded.proposed_text,
          edit_retry_available = excluded.edit_retry_available
      where public.composer_batch_edit_applications.outcome <> 'saved';
    return jsonb_build_object('outcome', 'recorded', 'recorded', p_record_failure);
  end if;

  if v_slot.generation_status <> 'ready' then
    return jsonb_build_object(
      'outcome', 'slot_not_editable',
      'generationStatus', v_slot.generation_status
    );
  end if;

  v_result := public.save_post_manual_revision(
    p_user_id, p_workspace_id, p_project_id, p_conversation_id,
    p_post_id, p_expected_revision, p_text
  );

  insert into public.composer_batch_edit_applications (
    user_id, workspace_id, project_id, collection_id, slot_id, request_id,
    post_id, turn_id, revision, outcome, proposed_text, edit_retry_available
  ) values (
    p_user_id, p_workspace_id, p_project_id, p_collection_id, p_slot_id, p_request_id,
    p_post_id,
    case when v_result->>'outcome' = 'saved' then (v_result->>'turnId')::uuid end,
    case when v_result->>'outcome' = 'saved' then (v_result->>'revision')::integer end,
    case v_result->>'outcome'
      when 'saved' then 'saved'
      when 'draft_snapshot_changed' then 'conflict'
      when 'post_not_editable' then 'post_not_editable'
      else 'not_found'
    end,
    case when v_result->>'outcome' = 'saved' then null else p_text end,
    case v_result->>'outcome' when 'saved' then null when 'draft_snapshot_changed' then true else false end
  )
  on conflict (user_id, request_id, slot_id) do update
    set outcome = excluded.outcome,
        turn_id = excluded.turn_id,
        revision = excluded.revision,
        proposed_text = excluded.proposed_text,
        edit_retry_available = excluded.edit_retry_available
    where public.composer_batch_edit_applications.outcome <> 'saved';

  return v_result;
end;
$$;
revoke all on function public.apply_composer_batch_slot_revision(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, integer, text, text, boolean
) from public, anon, authenticated;
grant execute on function public.apply_composer_batch_slot_revision(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, integer, text, text, boolean
) to service_role;
