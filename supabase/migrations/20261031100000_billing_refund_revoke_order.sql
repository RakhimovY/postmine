begin;

create or replace function public.billing_revoke_paid_package(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; base public.ai_budget_periods; g public.ai_budget_periods;
 r public.ai_credit_requests; ids uuid[]; available bigint; n timestamptz; ref text:=p_input->>'confirmedEvidenceRef';
 inserted boolean;
begin
 perform private.billing_lock_owner(p_owner);
 e:=private.billing_evidence(p_owner,ref,'refund');
 if e.facts->>'outcome'<>'confirmed_refund' or e.facts->>'orderId' is distinct from p_input->>'orderId'
  or e.facts->>'issuer' is distinct from p_input->>'issuer'
  or e.facts->>'providerRefundId' is distinct from p_input->>'refundOrRevokeId' then raise exception 'evidence_mismatch'; end if;
 select * into base from public.ai_budget_periods where account_id=p_owner and order_id=p_input->>'orderId'
  and source_kind='paid_base' and resource='ai';
 if found then
  select array_agg(id order by id) into ids from public.ai_budget_periods where account_id=p_owner
   and subscription_id=base.subscription_id and starts_at=base.starts_at and source_kind in ('paid_base','paid_delta');
  if base.revoked_at is not null then return private.billing_grant_result(p_owner,ids,'replay'); end if;
 else
  insert into public.ai_paid_revocations values(p_owner,p_input->>'orderId',e.ref) on conflict do nothing;
  inserted:=found;
  select array_agg(id order by id) into ids from public.ai_budget_periods where account_id=p_owner
   and order_id=p_input->>'orderId' and source_kind='paid_delta';
  if ids is null then return private.billing_grant_result(p_owner,'{}',case when inserted then 'applied' else 'replay' end); end if;
  if not exists(select 1 from public.ai_budget_periods where id=any(ids) and revoked_at is null) then
   return private.billing_grant_result(p_owner,ids,'replay');
  end if;
 end if;
 n:=clock_timestamp();
 for g in select * from public.ai_budget_periods where id=any(ids) order by id loop
  insert into public.ai_paid_revocations values(p_owner,g.order_id,e.ref) on conflict do nothing;
  if g.revoked_at is not null then continue; end if;
  available:=private.ai_period_available(g);
  update public.ai_budget_periods set revoked_at=n,refund_hold_id=null,expired_units=private.ai_checked_add(expired_units,available) where id=g.id;
  if available>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
   values(p_owner,g.id,g.policy_id,'expire',available,'revoke:'||g.id,e.ref); end if;
 end loop;
 for r in select request.* from public.ai_credit_requests request
  where request.account_id=p_owner and request.funding_kind='user_metered' and request.status in ('reserved','unknown')
   and exists(select 1 from public.ai_resource_allocations a where a.request_record_id=request.id and a.grant_id=any(ids))
  order by request.id for update loop
  for g in select source.* from public.ai_budget_periods source join public.ai_resource_allocations a on a.grant_id=source.id
   where a.request_record_id=r.id order by source.id loop
   select units into available from public.ai_resource_allocations where request_record_id=r.id and grant_id=g.id;
   update public.ai_budget_periods set reserved_units=reserved_units-available,
    expired_units=case when private.billing_live(g,n) then expired_units else private.ai_checked_add(expired_units,available) end where id=g.id;
   insert into public.ai_budget_ledger(account_id,period_id,request_record_id,policy_id,entry_type,amount_units,idempotency_key,spendable_release,reason)
    values(p_owner,g.id,r.id,r.policy_id,'release',available,'revoke-request:'||r.id||':'||g.id,private.billing_live(g,n),e.ref);
  end loop;
  update public.ai_credit_requests set status='revoked',released_units=r.reserved_units,
   dispatch_closed=true,finalized_at=n,terminal_reason=e.ref where id=r.id;
 end loop;
 return private.billing_grant_result(p_owner,ids,'applied');
end $$;

commit;
