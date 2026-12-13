begin;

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
  or q->>'actionId' not in ('post_generate','reply_generate','ai_text_edit','dictation','chat_turn')
  or (q->>'actionId'='post_generate' and cost<>3000000)
  or (q->>'actionId'='reply_generate' and cost<>2000000)
  or (q->>'actionId'='ai_text_edit' and cost not in (1000000,2000000,3000000))
  or (q->>'actionId'='dictation' and cost not in (1000000,2000000,3000000))
  or (q->>'actionId'='chat_turn' and (cost<1000000 or cost>100000000000)))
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

create function public.billing_charge_chat_turn(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 cid text:=p_input->>'chargeRequestId';
 marker text:='chat-charge:'||cid;
 requested bigint:=(p_input->>'credits')::bigint*1000000;
 available bigint; charge bigint:=0; n timestamptz; r public.ai_credit_requests; result_ref text;
begin
 perform private.billing_refuse_sponsor(p_owner,cid);
 perform private.billing_lock_owner(p_owner);
 if exists(select 1 from public.ai_accounting_evidence where ref=marker) then
  select * into r from public.ai_credit_requests where account_id=p_owner and request_id=cid;
  return jsonb_build_object('charged',coalesce(r.charged_units,0)/1000000,'replay',true,'unbilled',0);
 end if;
 if requested<=0 or cid is null or cid='' then raise exception 'invalid_units'; end if;
 n:=clock_timestamp();
 select coalesce(sum(case when private.billing_live(source,n) then private.ai_period_available(source) else 0 end),0)
  into available from public.ai_budget_periods source where source.account_id=p_owner and source.resource='ai';
 charge:=least(requested,(available/1000000)*1000000);
 if charge>0 then
  perform public.billing_reserve(p_owner,jsonb_build_object('requestId',cid,'leaseExpiresAt',to_jsonb(n+interval '5 minutes'),
   'dispatchEvidenceRef',null,'quote',jsonb_build_object('actionId','chat_turn','resource','ai','costUnits',charge,
   'policyVersion',p_input->>'policyVersion','payloadFingerprint',p_input->>'resultFingerprint')));
  perform public.billing_start_request(p_owner,jsonb_build_object('requestId',cid,'payloadFingerprint',p_input->>'resultFingerprint'));
  select * into r from public.ai_credit_requests where account_id=p_owner and request_id=cid for update;
  result_ref:='chat-result:'||r.id;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(result_ref,p_owner,'result',
   jsonb_build_object('requestRecordId',r.id,'kind','ai_result','resultFingerprint',p_input->>'resultFingerprint',
    'completedAt',n,'issuer','chat','payloadFingerprint',p_input->>'resultFingerprint'));
  perform private.billing_terminal(p_owner,cid,true,result_ref);
 end if;
 insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(marker,p_owner,'no_send',
  jsonb_build_object('reason','chat_charge','issuer','chat','requested',requested,'charged',charge));
 return jsonb_build_object('charged',charge/1000000,'replay',false,'unbilled',(requested-charge)/1000000);
end $$;

revoke all on function public.billing_charge_chat_turn(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.billing_charge_chat_turn(uuid, jsonb) to service_role;

commit;
