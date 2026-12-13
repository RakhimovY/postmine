begin;

create function private.onboarding_native_receipt_eligible(p_event private.onboarding_mission_events)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.billing_native_receipts receipt
    join public.billing_native_dispatches dispatch on dispatch.id = receipt.dispatch_id
    join public.billing_native_parts part on part.dispatch_id = receipt.dispatch_id and part.step_id = receipt.step_id
    join public.ai_credit_requests request on request.id = receipt.request_record_id
    join public.ai_accounting_evidence result on result.ref = request.result_ref
    where receipt.id::text = p_event.facts->>'receiptId' and receipt.account_id = p_event.account_id
      and dispatch.account_id = receipt.account_id and dispatch.target_id = receipt.target_id
      and part.account_id = receipt.account_id and request.account_id = receipt.account_id
      and request.request_id = part.request_id and request.quote = part.quote
      and p_event.proof_revision = request.id::text
      and request.status = 'finalized' and request.funding_kind <> 'postmine_sponsored'
      and part.started_at is not null and part.state in ('started', 'confirmed')
      and receipt.achieved_at = p_event.action_time
      and p_event.source_ref = 'native-receipt:' || receipt.id
      and receipt.payload_fingerprint = request.quote->>'payloadFingerprint'
      and receipt.parent_post_id is not distinct from part.actual_payload->>'reply_to'
      and p_event.facts->>'text' is not distinct from coalesce(part.actual_payload->>'text', '')
      and not exists (select 1 from public.billing_native_no_send no_send where no_send.request_record_id = request.id)
      and result.account_id = receipt.account_id and result.kind = 'result'
      and result.ref = 'native-receipt:' || receipt.id and result.facts->>'kind' = 'native_receipt'
      and result.facts->>'issuer' = 'billing_native'
      and result.facts->>'requestRecordId' = request.id::text
      and result.facts->>'receiptId' = receipt.id::text
      and result.facts->>'dispatchId' = receipt.dispatch_id::text
      and result.facts->>'generation' = dispatch.generation::text
      and result.facts->>'targetId' = receipt.target_id::text and result.facts->>'stepId' = receipt.step_id
      and result.facts->>'remotePostId' = receipt.remote_post_id
      and result.facts->>'payloadFingerprint' = receipt.payload_fingerprint
      and (result.facts->>'completedAt')::timestamptz = receipt.achieved_at
      and (
        (p_event.mission_id = 'publish_post' and p_event.evidence_kind = 'native_receipt'
          and request.resource = 'publishing' and request.quote->'native'->>'class' = 'own_publication')
        or (p_event.mission_id = 'prepare_first_reply' and p_event.evidence_kind = 'prepared_reply_manual'
          and request.resource = 'api_reply' and request.quote->'native'->>'class' = 'foreign_direct_reply'
          and receipt.step_id in ('main:0', 'segment:0')
          and receipt.parent_post_id = request.quote->'native'->>'parentId'
          and nullif(request.quote->'native'->>'replyOriginRef', '') is not null
          and nullif(request.quote->'native'->>'parentOwnerRef', '') is not null
          and request.quote->'native'->>'parentOwnerRef' <> dispatch.external_account_id
          and private.onboarding_mission_nonempty(part.actual_payload->>'text') is true)
      )
  );
$$;

create or replace function private.onboarding_mission_eligible(p_event private.onboarding_mission_events)
returns boolean language sql stable set search_path = '' as $$
  select p_event.action_time >= greatest(ns.opened_at, ns.launch_at)
    and ns.epoch = 'billing_v2_launch' and account.is_anonymous = false
    and case
      when p_event.evidence_kind in ('native_receipt', 'prepared_reply_manual')
        then private.onboarding_native_receipt_eligible(p_event)
      when p_event.evidence_kind = 'schedule_plan' then exists (
        select 1 from public.billing_native_schedule_transitions transition
        where transition.id::text = p_event.facts->>'transitionId'
          and transition.account_id = p_event.account_id and transition.achieved_at = p_event.action_time
          and p_event.source_ref = 'schedule-transition:' || transition.id
          and transition.plan_id::text = p_event.facts->>'planId'
          and transition.post_id::text = p_event.facts->>'postId'
          and transition.plan_revision::text = p_event.proof_revision
          and transition.preview_digest = p_event.facts->>'previewDigest'
      )
      else private.onboarding_mission_nonempty(p_event.facts->>'text')
    end
  from public.ai_mission_namespaces ns join auth.users account on account.id = ns.account_id
  where ns.account_id = p_event.account_id;
$$;

create function private.onboarding_capture_native_receipt(p_receipt uuid)
returns uuid language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare receipt record; mission text; evidence_kind text; event_id uuid;
begin
  select source.*, part.actual_payload, request.quote, post.workspace_id, post.project_id, dispatch.external_account_id
    into receipt
    from public.billing_native_receipts source
    join public.billing_native_dispatches dispatch on dispatch.id = source.dispatch_id and dispatch.account_id = source.account_id
    join public.billing_native_parts part on part.dispatch_id = source.dispatch_id and part.step_id = source.step_id
      and part.account_id = source.account_id
    join public.ai_credit_requests request on request.id = source.request_record_id and request.account_id = source.account_id
      and request.request_id = part.request_id and request.quote = part.quote
    join public.post_targets target on target.id = source.target_id and target.id = dispatch.target_id and target.platform = 'x'
    join public.posts post on post.id = target.post_id
    join public.workspaces workspace on workspace.id = post.workspace_id and workspace.owner_id = source.account_id
    join public.social_accounts connection on connection.id = target.account_id and connection.workspace_id = workspace.id
      and connection.platform = 'x' and connection.meta->>'xUserId' = dispatch.external_account_id
    join auth.users account on account.id = source.account_id and account.is_anonymous = false
    where source.id = p_receipt and source.remote_post_id ~ '^[0-9]{1,30}$'
      and request.status in ('unknown', 'finalized') and request.funding_kind <> 'postmine_sponsored'
      and part.started_at is not null and part.actual_payload is not null and part.state in ('started', 'confirmed')
      and source.payload_fingerprint = request.quote->>'payloadFingerprint'
      and source.parent_post_id is not distinct from part.actual_payload->>'reply_to'
      and request.quote->'native'->>'groupRef' = post.id::text
      and request.quote->'native'->>'routeRef' = 'native-x:' || target.id
      and not exists (select 1 from public.billing_native_no_send no_send where no_send.request_record_id = request.id);
  if not found then return null; end if;
  if receipt.quote->'native'->>'class' = 'own_publication' and receipt.quote->>'resource' = 'publishing' then
    mission := 'publish_post'; evidence_kind := 'native_receipt';
  elsif receipt.quote->'native'->>'class' = 'foreign_direct_reply' and receipt.quote->>'resource' = 'api_reply'
    and receipt.step_id in ('main:0', 'segment:0')
    and receipt.parent_post_id = receipt.quote->'native'->>'parentId'
    and nullif(receipt.quote->'native'->>'replyOriginRef', '') is not null
    and nullif(receipt.quote->'native'->>'parentOwnerRef', '') is not null
    and receipt.quote->'native'->>'parentOwnerRef' <> receipt.external_account_id
    and private.onboarding_mission_nonempty(receipt.actual_payload->>'text') is true then
    mission := 'prepare_first_reply'; evidence_kind := 'prepared_reply_manual';
  else return null; end if;
  insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (receipt.account_id, mission, evidence_kind, 'native-receipt:' || receipt.id,
      receipt.request_record_id::text, receipt.achieved_at,
      jsonb_build_object('text', coalesce(receipt.actual_payload->>'text', ''), 'receiptId', receipt.id,
        'requestRecordId', receipt.request_record_id, 'parentPostId', receipt.parent_post_id,
        'targetId', receipt.target_id, 'workspaceId', receipt.workspace_id, 'projectId', receipt.project_id))
    on conflict (account_id, mission_id, source_ref, proof_revision) do nothing;
  select id into event_id from private.onboarding_mission_events where account_id = receipt.account_id
    and mission_id = mission and source_ref = 'native-receipt:' || receipt.id and proof_revision = receipt.request_record_id::text;
  return event_id;
end $$;

create function private.onboarding_native_receipt_source() returns trigger
language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
begin
  perform private.onboarding_capture_native_receipt(new.id);
  return new;
exception
  when query_canceled then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, new.account_id, null); return new;
  when others then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, new.account_id, null); return new;
end $$;
create trigger onboarding_native_receipt_source after insert on public.billing_native_receipts
  for each row execute function private.onboarding_native_receipt_source();

create function private.onboarding_native_finalized() returns trigger
language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
begin
  perform public.onboarding_reconcile_missions(new.account_id);
  return new;
exception
  when query_canceled then
    perform private.onboarding_mission_failure('mission_recovery_pending', SQLSTATE, new.account_id, null); return new;
  when others then
    perform private.onboarding_mission_failure('mission_recovery_pending', SQLSTATE, new.account_id, null); return new;
end $$;
create trigger onboarding_native_finalized after update of status on public.ai_credit_requests
  for each row when (new.status = 'finalized' and old.status is distinct from new.status
    and new.resource in ('publishing', 'api_reply')) execute function private.onboarding_native_finalized();

create function private.onboarding_capture_schedule_transition(p_transition uuid)
returns uuid language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare transition record; event_id uuid;
begin
  select source.*, plan.content into transition
    from public.billing_native_schedule_transitions source
    join public.post_schedule_plans plan on plan.id = source.plan_id and plan.post_id = source.post_id
      and plan.user_id = source.account_id and plan.plan_revision = source.plan_revision
      and plan.preview_digest = source.preview_digest and plan.lifecycle = 'scheduled'
    join public.post_schedule_previews preview on preview.post_id = plan.post_id and preview.user_id = plan.user_id
      and preview.workspace_id = plan.workspace_id and preview.project_id = plan.project_id and preview.account_id = plan.account_id
      and preview.digest = plan.preview_digest and preview.expected_revision = plan.approved_revision
      and preview.expected_media_revision = plan.approved_media_revision and preview.expected_link_revision = plan.approved_link_revision
      and preview.content = plan.content and preview.ordered_assets = plan.ordered_assets
      and preview.publication_intent = plan.publication_intent and preview.link_choice = plan.link_choice
      and preview.payload = plan.payload and preview.instant_utc = plan.instant_utc
    join public.posts post on post.id = source.post_id and post.workspace_id = plan.workspace_id and post.project_id = plan.project_id
    join public.workspaces workspace on workspace.id = plan.workspace_id and workspace.owner_id = source.account_id
    join public.social_accounts connection on connection.id = plan.account_id and connection.workspace_id = workspace.id and connection.platform = 'x'
    join auth.users account on account.id = source.account_id and account.is_anonymous = false
    where source.id = p_transition;
  if not found then return null; end if;
  insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (transition.account_id, 'schedule_post', 'schedule_plan', 'schedule-transition:' || transition.id,
      transition.plan_revision::text, transition.achieved_at, jsonb_build_object('text', transition.content,
        'transitionId', transition.id, 'planId', transition.plan_id, 'postId', transition.post_id,
        'previewDigest', transition.preview_digest))
    on conflict (account_id, mission_id, source_ref, proof_revision) do nothing;
  select id into event_id from private.onboarding_mission_events where account_id = transition.account_id
    and mission_id = 'schedule_post' and source_ref = 'schedule-transition:' || transition.id
    and proof_revision = transition.plan_revision::text;
  return event_id;
end $$;

create function private.onboarding_schedule_transition_source() returns trigger
language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
begin
  perform private.onboarding_capture_schedule_transition(new.id);
  perform public.onboarding_reconcile_missions(new.account_id);
  return new;
exception
  when query_canceled then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, new.account_id, null); return new;
  when others then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, new.account_id, null); return new;
end $$;
create trigger onboarding_schedule_transition_source after insert on public.billing_native_schedule_transitions
  for each row execute function private.onboarding_schedule_transition_source();

create function public.onboarding_record_native_mission_event(
  p_owner uuid, p_mission text, p_source_kind text, p_source_ref uuid, p_action_time timestamptz
) returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare source private.onboarding_mission_events; original_time timestamptz; original_mission text; event_id uuid; disposition text;
begin
  if p_mission is null or p_action_time is null then
    return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
  if p_source_kind = 'native_receipt' and p_mission in ('prepare_first_reply', 'publish_post') then
    select receipt.achieved_at, case
      when request.resource = 'publishing' and request.quote->'native'->>'class' = 'own_publication' then 'publish_post'
      when request.resource = 'api_reply' and request.quote->'native'->>'class' = 'foreign_direct_reply' then 'prepare_first_reply'
      end into original_time, original_mission
      from public.billing_native_receipts receipt join public.ai_credit_requests request on request.id = receipt.request_record_id
      where receipt.id = p_source_ref and receipt.account_id = p_owner and request.account_id = p_owner;
    if not found then return jsonb_build_object('disposition', 'pending', 'reason', 'source_unavailable'); end if;
    if original_time is distinct from p_action_time or original_mission is distinct from p_mission then
      return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
    select * into source from private.onboarding_mission_events where account_id = p_owner
      and mission_id = p_mission and source_ref = 'native-receipt:' || p_source_ref;
    if source.id is null then event_id := private.onboarding_capture_native_receipt(p_source_ref); end if;
  elsif p_source_kind = 'schedule_transition' and p_mission = 'schedule_post' then
    select achieved_at into original_time from public.billing_native_schedule_transitions where id = p_source_ref and account_id = p_owner;
    if not found then return jsonb_build_object('disposition', 'pending', 'reason', 'source_unavailable'); end if;
    if original_time is distinct from p_action_time then
      return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
    select * into source from private.onboarding_mission_events where account_id = p_owner
      and mission_id = p_mission and source_ref = 'schedule-transition:' || p_source_ref;
    if source.id is null then event_id := private.onboarding_capture_schedule_transition(p_source_ref); end if;
  else return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
  if event_id is not null then select * into source from private.onboarding_mission_events where id = event_id; end if;
  if source.id is null then return jsonb_build_object('disposition', 'pending', 'reason', 'source_unavailable'); end if;
  if source.mission_id is distinct from p_mission then
    return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
  if p_source_kind = 'native_receipt' and private.onboarding_native_receipt_eligible(source) is not true then
    return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
  disposition := private.onboarding_award_mission(source.id, p_owner);
  perform public.onboarding_reconcile_missions(p_owner);
  return jsonb_build_object('disposition', disposition,
    'reason', case disposition when 'pending' then 'reward_pending' when 'ineligible' then 'outside_namespace' else null end);
exception
  when query_canceled then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, p_owner, null);
    return jsonb_build_object('disposition', 'pending', 'reason', 'reward_pending');
  when others then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, p_owner, null);
    return jsonb_build_object('disposition', 'pending', 'reason', 'reward_pending');
end $$;

revoke all on function private.onboarding_native_receipt_eligible(private.onboarding_mission_events) from public,anon,authenticated,service_role;
revoke all on function private.onboarding_capture_native_receipt(uuid) from public,anon,authenticated,service_role;
revoke all on function private.onboarding_native_receipt_source() from public,anon,authenticated,service_role;
revoke all on function private.onboarding_native_finalized() from public,anon,authenticated,service_role;
revoke all on function private.onboarding_capture_schedule_transition(uuid) from public,anon,authenticated,service_role;
revoke all on function private.onboarding_schedule_transition_source() from public,anon,authenticated,service_role;
revoke all on function public.onboarding_record_native_mission_event(uuid,text,text,uuid,timestamptz) from public,anon,authenticated,service_role;
grant execute on function public.onboarding_record_native_mission_event(uuid,text,text,uuid,timestamptz) to service_role;
commit;
