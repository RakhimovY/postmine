begin;

create or replace function public.claim_retry_target(p_target_id uuid, p_new_account_id uuid)
returns public.post_targets
language plpgsql security definer set search_path = '' as $$
declare
  v_target public.post_targets%rowtype;
  v_post public.posts%rowtype;
  v_old_account public.social_accounts%rowtype;
  v_new_account public.social_accounts%rowtype;
  v_old_x_id text;
  v_new_x_id text;
  r public.post_targets;
begin
  select * into v_target from public.post_targets where id = p_target_id for update;
  if not found then raise exception 'target_not_found'; end if;

  select * into v_post from public.posts where id = v_target.post_id for update;
  if not found then raise exception 'target_not_found'; end if;
  if v_post.status not in ('done', 'publishing') then raise exception 'retry_rejected_blocked'; end if;
  if v_target.status not in ('failed', 'skipped') then raise exception 'retry_target_not_eligible'; end if;
  if v_target.dispatch_state is not null or v_target.error_code = 'publish_outcome_unknown' then
    raise exception 'retry_target_not_eligible';
  end if;

  select * into v_old_account from public.social_accounts where id = v_target.account_id;
  select * into v_new_account from public.social_accounts where id = p_new_account_id;
  if v_old_account.id is null or v_new_account.id is null
     or v_old_account.workspace_id <> v_post.workspace_id
     or v_new_account.workspace_id <> v_post.workspace_id
     or v_old_account.platform <> v_target.platform
     or v_new_account.platform <> v_target.platform
     or v_new_account.disconnected_at is not null
     or v_new_account.status = 'expired'
  then raise exception 'retry_account_identity_unproven'; end if;

  v_old_x_id := nullif(v_old_account.meta ->> 'xUserId', '');
  v_new_x_id := nullif(v_new_account.meta ->> 'xUserId', '');
  if v_target.platform = 'x'::public.platform
     and (v_old_x_id is null or v_new_x_id is null)
  then raise exception 'retry_account_identity_unproven'; end if;
  if v_target.platform = 'x'::public.platform and v_old_x_id <> v_new_x_id
  then raise exception 'retry_different_x_account'; end if;

  update public.posts set status = 'publishing'
   where id = v_target.post_id and status = 'done';

  update public.post_targets set
    status = 'publishing', account_id = p_new_account_id, attempt_count = 0,
    error_code = null, error_message = null
   where id = p_target_id and status in ('failed', 'skipped')
  returning * into r;
  return r;
end;
$$;

revoke all on function public.claim_retry_target(uuid,uuid) from public, anon, authenticated;
grant execute on function public.claim_retry_target(uuid,uuid) to service_role;

create or replace function private.post_schedule_proven_not_sent(p_code text) returns boolean
language sql immutable set search_path = '' as $$
  select p_code in (
    'validation', 'rate_limited', 'account_disconnected', 'account_expired', 'billing',
    'x_auth', 'x_bad_request', 'x_duplicate', 'x_rate_limited', 'x_media_capability_missing'
  );
$$;
revoke all on function private.post_schedule_proven_not_sent(text) from public, anon, authenticated;

create or replace function public.recover_post_schedule_account(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_plan_id uuid,
  p_expected_plan_revision integer,
  p_expected_account_id uuid,
  p_replacement_account_id uuid,
  p_action_id text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.post_schedule_plans%rowtype;
  v_post public.posts%rowtype;
  v_target public.post_targets%rowtype;
  v_old_account public.social_accounts%rowtype;
  v_new_account public.social_accounts%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_old_x_id text;
  v_new_x_id text;
begin
  v_request_digest := md5(jsonb_build_object(
    'operation', 'recoverAccount',
    'projectId', p_project_id,
    'planId', p_plan_id,
    'expectedPlanRevision', p_expected_plan_revision,
    'expectedAccountId', p_expected_account_id,
    'replacementAccountId', p_replacement_account_id
  )::text);

  select * into v_plan from public.post_schedule_plans
   where id = p_plan_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_action_id, 0));

  perform pg_advisory_xact_lock(hashtextextended(
    least(p_expected_account_id::text, p_replacement_account_id::text),
    0
  ));
  perform pg_advisory_xact_lock(hashtextextended(
    greatest(p_expected_account_id::text, p_replacement_account_id::text),
    0
  ));

  select * into v_post from public.posts where id = v_plan.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.operation <> 'recoverAccount' or v_action.request_digest <> v_request_digest then
      raise exception 'schedule_action_conflict';
    end if;
    return v_action.result || jsonb_build_object('replayed', true);
  end if;

  select * into v_plan from public.post_schedule_plans where id = p_plan_id for update;
  if v_plan.plan_revision <> p_expected_plan_revision
     or v_plan.account_id <> p_expected_account_id
  then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.lifecycle = 'canceled' then raise exception 'schedule_revision_conflict'; end if;

  select * into v_target from public.post_targets
   where post_id = v_plan.post_id order by created_at limit 1 for update;
  if not found or v_target.account_id <> p_expected_account_id then
    raise exception 'schedule_revision_conflict';
  end if;
  if v_target.dispatch_state is not null or v_target.error_code = 'publish_outcome_unknown'
     or coalesce(jsonb_array_length(v_target.segment_state), 0) > 0
  then raise exception 'schedule_outcome_unknown'; end if;
  if v_target.status not in ('queued', 'failed', 'skipped') then raise exception 'schedule_claimed'; end if;
  if v_target.status in ('failed', 'skipped') and not private.post_schedule_safe_pre_dispatch(v_target) then
    raise exception 'schedule_outcome_unknown';
  end if;
  perform private.assert_post_schedule_mutable(v_post);

  select * into v_old_account from public.social_accounts where id = p_expected_account_id;
  select * into v_new_account from public.social_accounts where id = p_replacement_account_id;
  if v_old_account.id is null or v_new_account.id is null
     or p_expected_account_id = p_replacement_account_id
     or v_old_account.workspace_id <> p_workspace_id
     or v_new_account.workspace_id <> p_workspace_id
     or v_old_account.platform <> 'x'::public.platform
     or v_new_account.platform <> 'x'::public.platform
     or v_new_account.disconnected_at is not null
     or v_new_account.status = 'expired'
  then raise exception 'schedule_account_not_ready'; end if;

  v_old_x_id := nullif(v_old_account.meta ->> 'xUserId', '');
  v_new_x_id := nullif(v_new_account.meta ->> 'xUserId', '');
  if v_old_x_id is null or v_new_x_id is null then
    raise exception 'schedule_account_identity_unproven';
  end if;
  if v_old_x_id <> v_new_x_id then
    raise exception 'schedule_different_x_account';
  end if;

  if exists (
    select 1 from public.post_schedule_plans other
     where other.id <> v_plan.id
       and other.account_id = p_replacement_account_id
       and other.instant_utc = v_plan.instant_utc
       and other.lifecycle <> 'canceled'
  ) then raise exception 'schedule_slot_conflict'; end if;

  update public.post_schedule_plans set
    account_id = p_replacement_account_id,
    plan_revision = plan_revision + 1
   where id = v_plan.id;
  update public.post_targets set account_id = p_replacement_account_id where id = v_target.id;

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
  values (
    p_user_id,
    p_action_id,
    'recoverAccount',
    v_request_digest,
    jsonb_build_object(
      'planId', p_plan_id,
      'postId', v_plan.post_id,
      'projectId', p_project_id,
      'expectedPlanRevision', p_expected_plan_revision,
      'expectedAccountId', p_expected_account_id,
      'replacementAccountId', p_replacement_account_id
    )
  );

  return jsonb_build_object(
    'planId', p_plan_id,
    'postId', v_plan.post_id,
    'replacementAccountId', p_replacement_account_id,
    'replayed', false
  );
end;
$$;

revoke all on function public.recover_post_schedule_account(uuid,uuid,uuid,uuid,integer,uuid,uuid,text)
  from public, anon, authenticated;
grant execute on function public.recover_post_schedule_account(uuid,uuid,uuid,uuid,integer,uuid,uuid,text)
  to service_role;

commit;
