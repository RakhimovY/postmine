begin;

alter table public.ai_mission_achievements drop constraint ai_mission_achievements_mission_id_check;
alter table public.ai_mission_achievements add constraint ai_mission_achievements_mission_id_check
  check (mission_id in ('confirm_about_me', 'prepare_first_reply', 'create_post', 'publish_post', 'schedule_post', 'add_product', 'install_extension', 'create_writer'));

alter table private.onboarding_mission_events drop constraint onboarding_mission_events_check;
alter table private.onboarding_mission_events add constraint onboarding_mission_events_check check (
  (mission_id = 'confirm_about_me' and evidence_kind = 'confirmed_profile') or
  (mission_id = 'prepare_first_reply' and evidence_kind in ('prepared_reply_ai', 'prepared_reply_manual')) or
  (mission_id = 'create_post' and evidence_kind = 'saved_draft') or
  (mission_id = 'publish_post' and evidence_kind = 'native_receipt') or
  (mission_id = 'schedule_post' and evidence_kind = 'schedule_plan') or
  (mission_id = 'add_product' and evidence_kind = 'product_description') or
  (mission_id = 'install_extension' and evidence_kind = 'extension_presence') or
  (mission_id = 'create_writer' and evidence_kind = 'writer_created')
);

create or replace function public.billing_grant_mission(p_owner uuid,p_proof jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; ns public.ai_mission_namespaces; existing uuid; g uuid; mission text;
begin
 if not (p_proof ?& array['missionId','proofRef','proofRevision','achievedAt','missionEpoch','evidenceKind'])
  or p_proof->>'missionId' is null or p_proof->>'achievedAt' is null
  or p_proof->>'missionEpoch' is null or p_proof->>'evidenceKind' is null
  then raise exception 'evidence_mismatch'; end if;
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 e:=private.billing_evidence(p_owner,p_proof->>'proofRef','mission');
 if exists(select 1 from jsonb_each(p_proof-'proofRef'-'achievedAt') field
   where e.facts->field.key is distinct from field.value)
  or e.achieved_at is distinct from (p_proof->>'achievedAt')::timestamptz
  or btrim(coalesce(p_proof->>'proofRevision',''))='' then raise exception 'evidence_mismatch'; end if;
 mission:=p_proof->>'missionId';
 if mission not in ('confirm_about_me','prepare_first_reply','create_post','publish_post','schedule_post','add_product','install_extension','create_writer')
  or p_proof->>'missionEpoch'<>'billing_v2_launch'
  or (mission='confirm_about_me' and p_proof->>'evidenceKind'<>'confirmed_profile')
  or (mission='prepare_first_reply' and p_proof->>'evidenceKind' not in ('prepared_reply_ai','prepared_reply_manual'))
  or (mission='create_post' and p_proof->>'evidenceKind'<>'saved_draft')
  or (mission='publish_post' and p_proof->>'evidenceKind'<>'native_receipt')
  or (mission='schedule_post' and p_proof->>'evidenceKind'<>'schedule_plan')
  or (mission='add_product' and p_proof->>'evidenceKind'<>'product_description')
  or (mission='install_extension' and p_proof->>'evidenceKind'<>'extension_presence')
  or (mission='create_writer' and p_proof->>'evidenceKind'<>'writer_created')
  then raise exception 'evidence_mismatch'; end if;
 select * into ns from public.ai_mission_namespaces where account_id=p_owner for key share;
 if not found then raise exception 'namespace_not_open'; end if;
 if e.achieved_at<greatest(ns.opened_at,ns.launch_at) then raise exception 'evidence_mismatch'; end if;
 select grant_id into existing from public.ai_mission_achievements where account_id=p_owner and mission_id=mission and epoch=ns.epoch;
 if found then return private.billing_grant_result(p_owner,array[existing],'replay'); end if;
 g:=private.billing_grant(p_owner,'ai','mission','mission:'||ns.epoch||':'||mission,50000000,'free',e.ref,e.achieved_at);
 insert into public.ai_mission_achievements values(p_owner,mission,ns.epoch,e.ref,g);
 return private.billing_grant_result(p_owner,array[g],'applied');
end $$;

create or replace function private.onboarding_mission_eligible(p_event private.onboarding_mission_events)
returns boolean language sql stable set search_path = '' as $$
  select p_event.action_time >= greatest(ns.opened_at, ns.launch_at)
    and ns.epoch = 'billing_v2_launch' and account.is_anonymous = false
    and case
      when p_event.evidence_kind = 'prepared_reply_manual' and p_event.facts->>'proofKind' = 'saved_foreign_reply' then
        p_event.mission_id = 'prepare_first_reply'
        and (p_event.source_ref like 'reply-prepared:%' or p_event.source_ref like 'composer-input:%')
        and private.onboarding_mission_nonempty(p_event.facts->>'text')
        and p_event.facts->>'parentPostId' ~ '^[0-9]{1,20}$'
        and p_event.facts->>'parentAuthorId' ~ '^[0-9]{1,20}$'
        and p_event.facts->>'xAccountId' ~ '^[0-9]{1,20}$'
        and p_event.facts->>'parentAuthorId' <> p_event.facts->>'xAccountId'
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
      when p_event.evidence_kind = 'product_description' then
        p_event.mission_id = 'add_product' and p_event.proof_revision ~ '^[0-9a-f]{32}$'
      when p_event.evidence_kind = 'extension_presence' then
        p_event.mission_id = 'install_extension' and p_event.source_ref = 'extension:installed' and p_event.proof_revision = '1'
      when p_event.evidence_kind = 'writer_created' then
        p_event.mission_id = 'create_writer' and p_event.proof_revision = '1'
      else private.onboarding_mission_nonempty(p_event.facts->>'text')
    end
  from public.ai_mission_namespaces ns join auth.users account on account.id = ns.account_id
  where ns.account_id = p_event.account_id;
$$;

create or replace function public.onboarding_read_missions(p_owner uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare ns public.ai_mission_namespaces; member public.ai_billing_release_members; legacy public.ai_accounting_evidence;
  missions jsonb; launch_exists boolean;
begin
  if not exists (select 1 from auth.users where id = p_owner and is_anonymous = false)
    or not exists (select 1 from public.billing_account where owner_id = p_owner)
  then raise exception 'missions_unavailable'; end if;
  select * into ns from public.ai_mission_namespaces where account_id = p_owner;
  select exists (select 1 from public.ai_billing_releases where mission_epoch = 'billing_v2_launch') into launch_exists;
  if ns.account_id is null then
    if exists (select 1 from public.ai_mission_achievements where account_id = p_owner)
      or exists (select 1 from public.ai_budget_periods where account_id = p_owner and source_kind = 'billing_v2_free_launch')
    then raise exception 'missions_unavailable'; end if;
    if not launch_exists then return jsonb_build_object('missions', '[]'::jsonb); end if;
    select * into member from public.ai_billing_release_members where account_id = p_owner;
    if member.classification = 'deferred_legacy_paid'
      and not exists (select 1 from public.ai_budget_periods where account_id = p_owner and source_kind = 'permanent_starter') then
      select * into legacy from public.ai_accounting_evidence where ref = member.legacy_proof_ref
        and account_id = p_owner and kind = 'legacy_paid' and facts->>'ownerId' = p_owner::text;
      if legacy.ref is not null and exists (select 1 from public.ai_billing_releases where ref = member.release_ref
        and mission_epoch = 'billing_v2_launch')
      then return jsonb_build_object('missions', '[]'::jsonb); end if;
    end if;
    raise exception 'missions_unavailable';
  end if;
  if ns.epoch <> 'billing_v2_launch' or not exists (select 1 from public.ai_billing_releases release
    where release.mission_epoch = ns.epoch and release.mission_launch_at = ns.launch_at)
    or not (
      exists (select 1 from public.ai_accounting_evidence lifecycle where lifecycle.ref = ns.authority_ref
        and lifecycle.account_id = p_owner and lifecycle.kind in ('permanent_create', 'permanent_convert'))
      or exists (select 1 from public.ai_billing_releases release join public.ai_billing_release_members membership
        on membership.release_ref = release.ref and membership.account_id = p_owner
        where release.ref = ns.authority_ref and release.mission_epoch = ns.epoch and release.mission_launch_at = ns.launch_at)
    )
  then raise exception 'missions_unavailable'; end if;
  if exists (select 1 from public.ai_mission_achievements achievement
    left join public.ai_accounting_evidence evidence on evidence.ref = achievement.evidence_ref
    left join public.ai_budget_periods source on source.id = achievement.grant_id
    where achievement.account_id = p_owner and (
      achievement.epoch <> ns.epoch or evidence.account_id is distinct from p_owner or evidence.kind is distinct from 'mission'
      or evidence.facts->>'missionId' is distinct from achievement.mission_id
      or evidence.facts->>'missionEpoch' is distinct from ns.epoch or source.account_id is distinct from p_owner
      or source.source_kind is distinct from 'mission' or source.resource is distinct from 'ai'
      or source.evidence_ref is distinct from achievement.evidence_ref
      or source.period_key is distinct from 'mission:' || ns.epoch || ':' || achievement.mission_id
      or source.grant_units is distinct from 50000000::bigint
      or evidence.achieved_at < greatest(ns.opened_at, ns.launch_at)
      or coalesce((evidence.facts->>'actionTime')::timestamptz, evidence.achieved_at) < greatest(ns.opened_at, ns.launch_at)))
  then raise exception 'missions_unavailable'; end if;
  select jsonb_agg(jsonb_build_object('id', closed.id, 'rewardAiCredits', 50,
    'state', case when achievement.grant_id is null then 'pending' else 'completed' end,
    'completedAt', case when achievement.grant_id is null then null else
      to_char(coalesce((evidence.facts->>'actionTime')::timestamptz, evidence.achieved_at) at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') end,
    'cta', jsonb_build_object('action', closed.id)) order by closed.ordinality) into missions
  from unnest(array['confirm_about_me', 'prepare_first_reply', 'create_post', 'publish_post', 'schedule_post', 'add_product', 'install_extension', 'create_writer'])
    with ordinality closed(id, ordinality)
  left join public.ai_mission_achievements achievement on achievement.account_id = p_owner
    and achievement.mission_id = closed.id and achievement.epoch = ns.epoch
  left join public.ai_accounting_evidence evidence on evidence.ref = achievement.evidence_ref;
  return jsonb_build_object('missions', missions);
end $$;

create or replace function public.onboarding_record_mission_event(
  p_owner uuid, p_mission text, p_source_kind text, p_source_ref text, p_action_time timestamptz
) returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare source private.onboarding_mission_events; request public.ai_credit_requests; disposition text;
begin
  if p_mission not in ('confirm_about_me', 'prepare_first_reply', 'create_post', 'publish_post', 'schedule_post', 'add_product', 'install_extension', 'create_writer')
    or p_mission is null or p_action_time is null then
    return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
  if p_source_kind = 'semantic_event' then
    select * into source from private.onboarding_mission_events
      where id = p_source_ref::uuid and account_id = p_owner and mission_id = p_mission;
    if source.id is null then return jsonb_build_object('disposition', 'pending', 'reason', 'source_unavailable'); end if;
    if source.action_time is distinct from p_action_time then
      return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
  elsif p_source_kind = 'ai_reply_request' and p_mission = 'prepare_first_reply' then
    select * into request from public.ai_credit_requests where account_id = p_owner and request_id = p_source_ref;
    if request.id is null then return jsonb_build_object('disposition', 'pending', 'reason', 'source_unavailable'); end if;
    if request.funding_kind is distinct from 'user_metered' or request.status is distinct from 'finalized' or request.resource is distinct from 'ai'
      or request.quote->>'actionId' is distinct from 'reply_generate'
      or request.finalized_at is distinct from p_action_time or private.onboarding_mission_nonempty(request.reply_text) is distinct from true
      or not exists (select 1 from public.ai_accounting_evidence e where e.account_id = p_owner
        and e.ref = request.result_ref and e.kind = 'result' and e.facts->>'kind' = 'ai_result'
        and e.facts->>'requestRecordId' = request.id::text and e.facts->>'text' = request.reply_text)
    then return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
    if not exists (select 1 from public.ai_mission_namespaces ns join auth.users u on u.id = ns.account_id
      where ns.account_id = p_owner and u.is_anonymous = false
        and p_action_time >= greatest(ns.opened_at, ns.launch_at))
    then return jsonb_build_object('disposition', 'ineligible', 'reason', 'outside_namespace'); end if;
    insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (p_owner, p_mission, 'prepared_reply_ai', request.request_id, request.result_ref, request.finalized_at,
      jsonb_build_object('text', request.reply_text, 'requestRecordId', request.id))
    on conflict (account_id, mission_id, source_ref, proof_revision) do nothing;
    select * into source from private.onboarding_mission_events where account_id = p_owner
      and mission_id = p_mission and source_ref = request.request_id and proof_revision = request.result_ref;
  else return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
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

create function public.onboarding_capture_writer(p_owner uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare picked uuid; source private.onboarding_mission_events;
begin
  if not exists (select 1 from auth.users where id = p_owner and is_anonymous = false)
    or not exists (select 1 from public.ai_mission_namespaces ns where ns.account_id = p_owner
      and clock_timestamp() >= greatest(ns.opened_at, ns.launch_at))
  then return null; end if;
  select writer.id into picked from public.studio_writers writer
    where writer.user_id = p_owner
    order by writer.created_at, writer.id limit 1;
  if picked is null then return null; end if;
  insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (p_owner, 'create_writer', 'writer_created', picked::text, '1', clock_timestamp(), '{}'::jsonb)
    on conflict (account_id, mission_id, source_ref, proof_revision) do nothing;
  select * into source from private.onboarding_mission_events where account_id = p_owner
    and mission_id = 'create_writer' and source_ref = picked::text and proof_revision = '1';
  return jsonb_build_object('eventId', source.id,
    'actionTime', to_char(source.action_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
end $$;

revoke all on function public.onboarding_capture_writer(uuid) from public, anon, authenticated;
grant execute on function public.onboarding_capture_writer(uuid) to service_role;

commit;
