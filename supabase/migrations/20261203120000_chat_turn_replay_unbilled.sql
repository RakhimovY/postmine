begin;

create or replace function public.billing_charge_chat_turn(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 cid text:=p_input->>'chargeRequestId';
 marker text:='chat-charge:'||cid;
 requested bigint:=(p_input->>'credits')::bigint*1000000;
 available bigint; charge bigint:=0; n timestamptz; r public.ai_credit_requests; result_ref text; first_settlement jsonb;
begin
 perform private.billing_refuse_sponsor(p_owner,cid);
 perform private.billing_lock_owner(p_owner);
 select facts into first_settlement from public.ai_accounting_evidence where ref=marker;
 if found then
  return jsonb_build_object('requested',(first_settlement->>'requested')::bigint/1000000,'charged',(first_settlement->>'charged')::bigint/1000000,
   'replay',true,'unbilled',((first_settlement->>'requested')::bigint-(first_settlement->>'charged')::bigint)/1000000);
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
 return jsonb_build_object('requested',requested/1000000,'charged',charge/1000000,'replay',false,'unbilled',(requested-charge)/1000000);
end $$;

commit;
