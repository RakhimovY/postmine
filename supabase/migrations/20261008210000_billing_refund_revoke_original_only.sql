begin;

drop function public.billing_record_refund_outcome(uuid,text,text,text,text,text,bigint,timestamptz,text,text);

create function public.billing_record_refund_outcome(p_owner uuid,p_order_id text,p_delivery_id text,p_customer_id text,
 p_subscription_id text,p_refund_receipt_id text,p_refunded_cents bigint,p_provider_modified_at timestamptz,
 p_hold_id text,p_outcome text,p_billing_reason text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare paid public.ai_accounting_evidence; existing public.ai_accounting_evidence; hold public.ai_paid_refund_holds;
 v_facts jsonb; v_ref text; result jsonb;
begin
 perform private.billing_payment_identity(p_owner,p_customer_id,p_subscription_id);
 if coalesce(p_order_id,'')='' or coalesce(p_delivery_id,'')='' or coalesce(p_refund_receipt_id,'')=''
  or p_provider_modified_at is null or p_provider_modified_at>clock_timestamp() or p_refunded_cents is null
  or p_outcome is null or p_outcome not in ('confirmed_refund','confirmed_no_refund')
  or (p_outcome='confirmed_refund' and p_refunded_cents<=0)
  or (p_outcome='confirmed_no_refund' and (p_refunded_cents<>0 or p_hold_id is null)) then raise exception 'evidence_mismatch'; end if;
 select * into paid from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order' and facts->>'orderId'=p_order_id;
 if found and (paid.facts->>'customerId' is distinct from p_customer_id
  or paid.facts->'period'->>'subscriptionId' is distinct from p_subscription_id
  or (p_outcome='confirmed_refund' and (paid.facts->>'netAmountCents')::bigint<>p_refunded_cents))
 then raise exception 'reconciliation_required'; end if;
 if p_hold_id is not null then
  select * into hold from public.ai_paid_refund_holds where account_id=p_owner and hold_id=p_hold_id for update;
  if not found or hold.first_order_id<>p_order_id or paid.ref is null
   or hold.period is distinct from paid.facts->'period' then raise exception 'evidence_mismatch'; end if;
 end if;
 v_ref:='polar-refund:'||p_order_id||':'||p_outcome||':'||coalesce(p_hold_id,'out-of-band');
 v_facts:=jsonb_build_object('orderId',p_order_id,'issuer','polar','outcome',p_outcome,
  'holdId',p_hold_id,'providerRefundId',p_refund_receipt_id,'receiptKind',
  case when p_refund_receipt_id like 'polar-order-observation:%' then 'verified_order_observation' else 'verified_refund_resource' end,
  'customerId',p_customer_id,'subscriptionId',p_subscription_id,'refundedAmountCents',p_refunded_cents::text,
  'providerModifiedAt',private.billing_payment_utc(p_provider_modified_at));
 select * into existing from public.ai_accounting_evidence where ai_accounting_evidence.ref=v_ref;
 if found then
  if existing.account_id<>p_owner or existing.kind<>'refund'
   or (existing.facts-array['providerRefundId','providerModifiedAt','receiptKind']) is distinct from (v_facts-array['providerRefundId','providerModifiedAt','receiptKind'])
  then raise exception 'idempotency_conflict'; end if;
  v_facts:=existing.facts;
 else insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(v_ref,p_owner,'refund',v_facts); end if;
 if p_hold_id is not null then
  result:=public.billing_resolve_paid_refund(p_owner,v_facts||jsonb_build_object('evidenceRef',v_ref));
 else
  result:=public.billing_revoke_paid_package(p_owner,jsonb_build_object('orderId',p_order_id,
   'refundOrRevokeId',v_facts->>'providerRefundId','issuer','polar','confirmedEvidenceRef',v_ref));
 end if;
 if p_outcome='confirmed_refund' and p_subscription_id is not null
  and ((paid.ref is not null and paid.facts->>'billingReason'='subscription_create')
   or (paid.ref is null and p_billing_reason='subscription_create'))
  and (exists(select 1 from public.ai_budget_periods where account_id=p_owner and order_id=p_order_id
    and source_kind='paid_base' and resource='ai' and revoked_at is not null)
   or (paid.ref is null and exists(select 1 from public.ai_paid_revocations
    where account_id=p_owner and order_id=p_order_id))) then
  insert into public.billing_provider_revocations(owner_id,subscription_id,customer_id,refund_proof_ref)
   values(p_owner,p_subscription_id,p_customer_id,v_ref) on conflict do nothing;
  if not exists(select 1 from public.billing_provider_revocations where owner_id=p_owner
   and subscription_id=p_subscription_id and customer_id=p_customer_id) then raise exception 'evidence_mismatch'; end if;
  result:=result||jsonb_build_object('providerRevocationSubscriptionId',p_subscription_id);
 end if;
 return result||jsonb_build_object('proofRef',v_ref);
end $$;

alter function public.billing_record_refund_outcome(uuid,text,text,text,text,text,bigint,timestamptz,text,text,text) owner to postgres;
revoke all on function public.billing_record_refund_outcome(uuid,text,text,text,text,text,bigint,timestamptz,text,text,text) from public,anon,authenticated;
grant execute on function public.billing_record_refund_outcome(uuid,text,text,text,text,text,bigint,timestamptz,text,text,text) to service_role;

commit;
