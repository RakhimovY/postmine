begin;

alter table public.spend_events drop constraint if exists spend_events_provider_check;
alter table public.spend_events add constraint spend_events_provider_check
  check (provider in ('openai','google','twitterapi','official','typesafe','resend','exa','serper','tavily','jina','firecrawl','scrapecreators','soniox'));
alter table public.spend_events drop constraint if exists spend_events_unit_kind_check;
alter table public.spend_events add constraint spend_events_unit_kind_check
  check (unit_kind in ('credit','post_read','user_read','request','request_with_url','email','audio_second'));

create or replace function public.billing_reserve(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $fn_reserve$
declare r public.ai_credit_requests; g public.ai_budget_periods; entitlement jsonb; q jsonb:=p_input->'quote'; selected_resource text;
 cost bigint; remaining bigint; amount bigint; n timestamptz; policy uuid; first_source uuid; legacy_ref text; dispatch public.ai_accounting_evidence;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 perform private.billing_close_never_started_ai_locked(p_owner);
 n:=clock_timestamp();
 selected_resource:=q->>'resource'; cost:=(q->>'costUnits')::bigint;
 if selected_resource is null or cost is null or selected_resource not in ('ai','publishing','api_reply')
  or cost<=0 or cost%1000000<>0 or coalesce(q->>'payloadFingerprint','') !~ '^[a-f0-9]{64}$'
  or btrim(coalesce(q->>'actionId',''))='' then raise exception 'invalid_units'; end if;
 if selected_resource='ai' and (
  (q->'native' is not null and q->'native'<>'null'::jsonb)
  or q->>'actionId' not in ('post_generate','reply_generate','ai_text_edit','dictation')
  or (q->>'actionId'='post_generate' and cost<>3000000)
  or (q->>'actionId'='reply_generate' and cost<>2000000)
  or (q->>'actionId'='ai_text_edit' and cost not in (1000000,2000000,3000000))
  or (q->>'actionId'='dictation' and cost not in (1000000,2000000,3000000)))
 then raise exception 'scope_reduction_required'; end if;
 if (p_input->>'leaseExpiresAt')::timestamptz<=n then raise exception 'invalid_period'; end if;
 select id into policy from public.ai_budget_policies where version=q->>'policyVersion';
 if not found then raise exception 'policy_unresolved'; end if;
 if selected_resource<>'ai' and (q->'native' is null or q->'native'='null'::jsonb
   or q->'native'->>'class' is null or q->'native'->>'class' not in ('own_publication','foreign_direct_reply')
   or btrim(coalesce(q->'native'->>'groupRef',''))='' or btrim(coalesce(q->'native'->>'routeRef',''))=''
   or btrim(coalesce(q->'native'->>'finalPayloadRef',''))=''
   or (selected_resource='publishing')<>(q->'native'->>'class'='own_publication')
   or (selected_resource='api_reply' and (cost<>1000000
    or btrim(coalesce(q->'native'->>'parentId',''))='' or btrim(coalesce(q->'native'->>'parentOwnerRef',''))=''
    or btrim(coalesce(q->'native'->>'replyOriginRef',''))=''))
   or cost not in (1000000,15000000)) then raise exception 'native_class_ambiguous'; end if;
 if selected_resource<>'ai' and btrim(coalesce(p_input->>'dispatchEvidenceRef',''))='' then raise exception 'native_class_ambiguous'; end if;
 if p_input->>'dispatchEvidenceRef' is not null then
  dispatch:=private.billing_evidence(p_owner,p_input->>'dispatchEvidenceRef','native_dispatch');
  if ((dispatch.facts->>'requestId'=p_input->>'requestId' and dispatch.facts->'quote'=q)
    or exists(select 1 from jsonb_array_elements(coalesce(dispatch.facts->'parts','[]'::jsonb)) part
      where part->>'requestId'=p_input->>'requestId' and part->'quote'=q))
    is distinct from true then raise exception 'evidence_mismatch'; end if;
 end if;
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId' for update;
 if found then
  if r.quote is distinct from q or r.dispatch_evidence_ref is distinct from p_input->>'dispatchEvidenceRef'
   or r.funding_kind='postmine_sponsored' then raise exception 'idempotency_conflict'; end if;
  return private.billing_request_result(r,case when r.status in ('reserved','unknown') then 'joined' else 'replay' end);
 end if;
 entitlement:=private.billing_effective_entitlement(p_owner,n);
 if selected_resource<>'ai' and entitlement->>'source'='legacy_paid_period' then
  legacy_ref:=entitlement->'legacyProof'->>'evidenceRef';
  insert into public.ai_credit_requests(account_id,request_id,policy_id,action,resource,funding_kind,reserved_units,lease_expires_at,quote,legacy_proof_ref,dispatch_evidence_ref)
   values(p_owner,p_input->>'requestId',policy,q->>'actionId',selected_resource,'legacy_unmetered',0,(p_input->>'leaseExpiresAt')::timestamptz,q,legacy_ref,p_input->>'dispatchEvidenceRef') returning * into r;
  return jsonb_build_object('request',private.billing_request_result(r,'admitted'),'effectiveSource','legacy_paid_period',
   'legacyProofRef',legacy_ref,'nominalUnits',cost/1000000,'quotaDebit',0,'allocations','[]'::jsonb,'originalPeriodEnd',entitlement->>'endsAt');
 end if;
 if exists(select 1 from public.ai_budget_periods source where source.account_id=p_owner and source.resource=selected_resource
  and refund_hold_id is not null and starts_at<=n and ends_at>n) then raise exception 'refund_hold'; end if;
 if (select coalesce(sum(private.ai_period_available(source)),0) from public.ai_budget_periods source where source.account_id=p_owner
  and source.resource=selected_resource and private.billing_live(source,n))<cost then raise exception 'insufficient_balance'; end if;
 select source.id into first_source from public.ai_budget_periods source where source.account_id=p_owner and source.resource=selected_resource
  and private.billing_live(source,n) and private.ai_period_available(source)>0
  order by case when private.billing_tier_rank(source.tier) is not null then 0 when source.tier='topup' then 2 else 1 end,source.ends_at,source.id limit 1;
 insert into public.ai_credit_requests(account_id,request_id,period_id,policy_id,action,resource,reserved_units,lease_expires_at,quote,dispatch_evidence_ref)
  values(p_owner,p_input->>'requestId',first_source,policy,q->>'actionId',selected_resource,cost,(p_input->>'leaseExpiresAt')::timestamptz,q,p_input->>'dispatchEvidenceRef') returning * into r;
 remaining:=cost;
 for g in select source.* from public.ai_budget_periods source where source.account_id=p_owner and source.resource=selected_resource
  and private.billing_live(source,n) order by case when private.billing_tier_rank(source.tier) is not null then 0 when source.tier='topup' then 2 else 1 end,source.ends_at,source.id loop
  amount:=least(remaining,private.ai_period_available(g));
  if amount=0 then continue; end if;
  insert into public.ai_resource_allocations values(r.id,g.id,amount);
  update public.ai_budget_periods set reserved_units=private.ai_checked_add(reserved_units,amount) where id=g.id;
  insert into public.ai_budget_ledger(account_id,period_id,request_record_id,policy_id,entry_type,amount_units,idempotency_key,reason)
   values(p_owner,g.id,r.id,policy,'reserve',amount,'request:'||r.id||':reserve:'||g.id,q->>'actionId');
  remaining:=remaining-amount; exit when remaining=0;
 end loop;
 return private.billing_request_result(r,'admitted');
end $fn_reserve$;

create or replace function private.billing_close_never_started_ai_locked(p_owner uuid,p_request text default null) returns void
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; n timestamptz; ref text;
begin
 for r in select request.* from public.ai_credit_requests request
  where request.account_id=p_owner and (p_request is null or request.request_id=p_request)
   and request.funding_kind='user_metered' and request.resource='ai' and request.quote is not null
   and request.reserved_units>0 and request.status='reserved' and request.lease_expires_at<=clock_timestamp()
  order by request.id for update loop
  n:=clock_timestamp();
  if r.lease_expires_at>n or r.router_start_id is not null or r.router_started_at is not null
   or r.dispatch_closed or r.dispatch_evidence_ref is not null or r.last_attempt<>0
   or r.result_ref is not null or r.reply_text is not null
   or r.quote->>'resource' is distinct from 'ai'
   or r.quote->>'actionId' is distinct from r.action
   or r.quote->>'costUnits' is distinct from r.reserved_units::text
   or r.action not in ('post_generate','reply_generate','ai_text_edit','dictation')
   or r.reserved_units not in (1000000,2000000,3000000)
   or coalesce(r.quote->'native','null'::jsonb)<>'null'::jsonb
   or exists(select 1 from public.ai_provider_attempts attempt where attempt.request_record_id=r.id)
   or exists(select 1 from public.ai_provider_calls call where call.request_record_id=r.id)
   or exists(select 1 from public.composer_generation_attempts attempt
     where attempt.user_id=p_owner and attempt.request_id=r.request_id)
   or exists(select 1 from public.project_chat_turns turn
     where turn.user_id=p_owner and turn.idempotency_key=r.request_id and turn.role='assistant')
   or exists(select 1 from public.ai_dispatch_bindings binding
     where binding.account_id=p_owner and (binding.request_id=r.request_id
       or exists(select 1 from jsonb_array_elements(binding.parts) part where part->>'requestId'=r.request_id)))
   or exists(select 1 from public.ai_accounting_evidence evidence
     where evidence.account_id=p_owner and evidence.kind in ('result','native_dispatch')
      and (evidence.facts->>'requestRecordId'=r.id::text or evidence.facts->>'requestId'=r.request_id))
   then continue; end if;
  ref:='never-started-expiry:'||r.id;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(ref,p_owner,'no_send',
   jsonb_build_object('requestRecordId',r.id,'reason','never_started_expired','issuer','billing'));
  update public.ai_credit_requests set never_started_evidence_ref=ref where id=r.id;
  perform private.billing_terminal(p_owner,r.request_id,false,ref);
 end loop;
end $$;

create function private.billing_commit_dictation_text(p_owner uuid,p_request text,p_facts jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; ref text; n timestamptz; chars integer:=(p_facts->>'charCount')::integer; facts jsonb;
begin
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_request for update;
 if not found then raise exception 'request_not_found'; end if;
 if r.quote->>'payloadFingerprint' is distinct from p_facts->>'payloadFingerprint' then raise exception 'idempotency_conflict'; end if;
 if r.resource<>'ai' or r.funding_kind<>'user_metered' or r.quote->>'actionId' not in ('dictation','ai_text_edit') then raise exception 'evidence_mismatch'; end if;
 if r.router_start_id is null or r.status not in ('reserved','unknown') or r.dispatch_closed or chars is null or chars<=0
  or coalesce(p_facts->>'resultFingerprint','') !~ '^[a-f0-9]{64}$' then raise exception 'result_commit_failed'; end if;
 n:=clock_timestamp(); ref:='dictation-result:'||r.id;
 facts:=jsonb_build_object('requestRecordId',r.id,'kind','ai_result','charCount',chars,
  'resultFingerprint',p_facts->>'resultFingerprint','completedAt',n,'issuer','dictation',
  'payloadFingerprint',r.quote->>'payloadFingerprint');
 insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(ref,p_owner,'result',facts);
 perform private.billing_terminal(p_owner,r.request_id,true,ref);
end $$;

create function public.billing_settle_dictation(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s public.ai_credit_requests; n timestamptz; ref text;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'sessionRequestId');
 perform private.billing_lock_owner(p_owner);
 select * into s from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'sessionRequestId' for update;
 if not found then raise exception 'request_not_found'; end if;
 if s.status<>'reserved' or s.dispatch_closed or s.router_start_id is not null or s.resource<>'ai'
  or s.funding_kind<>'user_metered' or s.quote->>'actionId'<>'dictation' then raise exception 'request_cancelled'; end if;
 n:=clock_timestamp(); ref:='dictation-session-settled:'||s.id;
 insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(ref,p_owner,'no_send',
  jsonb_build_object('requestRecordId',s.id,'reason','never_started','issuer','dictation')) on conflict do nothing;
 perform private.billing_terminal(p_owner,s.request_id,false,ref);
 perform public.billing_reserve(p_owner, jsonb_build_object('requestId',p_input->>'bandRequestId','quote',p_input->'bandQuote',
  'leaseExpiresAt',p_input->>'bandLeaseExpiresAt','dispatchEvidenceRef',null));
 perform public.billing_start_request(p_owner, jsonb_build_object('requestId',p_input->>'bandRequestId',
  'payloadFingerprint',p_input->'bandQuote'->>'payloadFingerprint'));
 perform private.billing_commit_dictation_text(p_owner,p_input->>'bandRequestId',p_input->'band');
 if p_input ? 'rewrite' then
  perform private.billing_commit_dictation_text(p_owner,p_input->'rewrite'->>'requestId',p_input->'rewrite');
 end if;
 return jsonb_build_object('settled',true);
end $$;

revoke all on function public.billing_settle_dictation(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.billing_settle_dictation(uuid, jsonb) to service_role;
revoke all on function private.billing_commit_dictation_text(uuid, text, jsonb) from public, anon, authenticated;

create function public.billing_begin_dictation_session(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare other public.ai_credit_requests; ref text; closed jsonb:='[]'::jsonb; reserved jsonb;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner);
 if exists(select 1 from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId') then
  return jsonb_build_object('admitted',false,'closed','[]'::jsonb);
 end if;
 for other in select r.* from public.ai_credit_requests r
  where r.account_id=p_owner and r.action='dictation' and r.resource='ai' and r.funding_kind='user_metered'
   and r.status='reserved' and r.router_start_id is null and not r.dispatch_closed
  order by r.id for update loop
  ref:='dictation-superseded:'||other.id;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(ref,p_owner,'no_send',
   jsonb_build_object('requestRecordId',other.id,'reason','superseded','issuer','dictation')) on conflict do nothing;
  perform private.billing_terminal(p_owner,other.request_id,false,ref);
  closed:=closed||jsonb_build_array(jsonb_build_object('requestId',other.request_id,
   'createdAt',to_char(other.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
 end loop;
 reserved:=public.billing_reserve(p_owner,p_input);
 return jsonb_build_object('admitted',true,'closed',closed,'reserve',reserved);
end $$;

create function public.billing_confirm_dictation_session(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner);
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId' for update;
 if not found or r.action<>'dictation' or r.resource<>'ai' or r.status<>'reserved' or r.dispatch_closed
  or r.router_start_id is not null or r.lease_expires_at<=clock_timestamp() then raise exception 'request_cancelled'; end if;
 return jsonb_build_object('confirmed',true);
end $$;

revoke all on function public.billing_begin_dictation_session(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.billing_begin_dictation_session(uuid, jsonb) to service_role;
revoke all on function public.billing_confirm_dictation_session(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.billing_confirm_dictation_session(uuid, jsonb) to service_role;

alter table public.ai_mission_achievements drop constraint ai_mission_achievements_mission_id_check;
alter table public.ai_mission_achievements add constraint ai_mission_achievements_mission_id_check
  check (mission_id in ('confirm_about_me', 'prepare_first_reply', 'create_post', 'publish_post', 'schedule_post', 'add_product', 'install_extension', 'create_writer', 'use_voice_input'));

alter table private.onboarding_mission_events drop constraint onboarding_mission_events_check;
alter table private.onboarding_mission_events add constraint onboarding_mission_events_check check (
  (mission_id = 'confirm_about_me' and evidence_kind = 'confirmed_profile') or
  (mission_id = 'prepare_first_reply' and evidence_kind in ('prepared_reply_ai', 'prepared_reply_manual')) or
  (mission_id = 'create_post' and evidence_kind = 'saved_draft') or
  (mission_id = 'publish_post' and evidence_kind = 'native_receipt') or
  (mission_id = 'schedule_post' and evidence_kind = 'schedule_plan') or
  (mission_id = 'add_product' and evidence_kind = 'product_description') or
  (mission_id = 'install_extension' and evidence_kind = 'extension_presence') or
  (mission_id = 'create_writer' and evidence_kind = 'writer_created') or
  (mission_id = 'use_voice_input' and evidence_kind = 'dictation_result')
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
 if mission not in ('confirm_about_me','prepare_first_reply','create_post','publish_post','schedule_post','add_product','install_extension','create_writer','use_voice_input')
  or p_proof->>'missionEpoch'<>'billing_v2_launch'
  or (mission='confirm_about_me' and p_proof->>'evidenceKind'<>'confirmed_profile')
  or (mission='prepare_first_reply' and p_proof->>'evidenceKind' not in ('prepared_reply_ai','prepared_reply_manual'))
  or (mission='create_post' and p_proof->>'evidenceKind'<>'saved_draft')
  or (mission='publish_post' and p_proof->>'evidenceKind'<>'native_receipt')
  or (mission='schedule_post' and p_proof->>'evidenceKind'<>'schedule_plan')
  or (mission='add_product' and p_proof->>'evidenceKind'<>'product_description')
  or (mission='install_extension' and p_proof->>'evidenceKind'<>'extension_presence')
  or (mission='create_writer' and p_proof->>'evidenceKind'<>'writer_created')
  or (mission='use_voice_input' and p_proof->>'evidenceKind'<>'dictation_result')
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
      when p_event.evidence_kind = 'dictation_result' then
        p_event.mission_id = 'use_voice_input' and p_event.facts ? 'requestRecordId'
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
  from unnest(array['confirm_about_me', 'prepare_first_reply', 'create_post', 'publish_post', 'schedule_post', 'add_product', 'install_extension', 'create_writer', 'use_voice_input'])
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
  if p_mission not in ('confirm_about_me', 'prepare_first_reply', 'create_post', 'publish_post', 'schedule_post', 'add_product', 'install_extension', 'create_writer', 'use_voice_input')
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

create function public.onboarding_capture_dictation(p_owner uuid, p_request_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare request public.ai_credit_requests; source private.onboarding_mission_events;
begin
  if not exists (select 1 from auth.users where id = p_owner and is_anonymous = false)
    or not exists (select 1 from public.ai_mission_namespaces ns where ns.account_id = p_owner
      and clock_timestamp() >= greatest(ns.opened_at, ns.launch_at))
  then return null; end if;
  select * into request from public.ai_credit_requests where account_id = p_owner and request_id = p_request_id;
  if request.id is null or request.status is distinct from 'finalized' or request.funding_kind is distinct from 'user_metered'
    or request.resource is distinct from 'ai' or request.quote->>'actionId' is distinct from 'dictation'
    or request.finalized_at is null
    or not exists (select 1 from public.ai_accounting_evidence e where e.account_id = p_owner and e.ref = request.result_ref
      and e.kind = 'result' and e.facts->>'requestRecordId' = request.id::text and e.facts->>'kind' = 'ai_result'
      and (e.facts->>'charCount')::integer > 0)
  then return null; end if;
  insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (p_owner, 'use_voice_input', 'dictation_result', request.request_id, request.result_ref, request.finalized_at,
      jsonb_build_object('requestRecordId', request.id))
    on conflict (account_id, mission_id, source_ref, proof_revision) do nothing;
  select * into source from private.onboarding_mission_events where account_id = p_owner
    and mission_id = 'use_voice_input' and source_ref = request.request_id and proof_revision = request.result_ref;
  return jsonb_build_object('eventId', source.id,
    'actionTime', to_char(source.action_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
end $$;

revoke all on function public.onboarding_capture_dictation(uuid, text) from public, anon, authenticated;
grant execute on function public.onboarding_capture_dictation(uuid, text) to service_role;

commit;
