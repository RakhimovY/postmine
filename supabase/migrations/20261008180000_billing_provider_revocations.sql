begin;

create table public.billing_provider_revocations (
 owner_id uuid not null references auth.users(id) on delete cascade,
 subscription_id text not null unique check(btrim(subscription_id)<>''),
 customer_id text not null check(btrim(customer_id)<>''),
 refund_proof_ref text not null references public.ai_accounting_evidence(ref) deferrable initially deferred,
 state text not null default 'pending' check(state in ('pending','attempting','confirmed')),
 attempt_token uuid,
 lease_expires_at timestamptz,
 confirmed_at timestamptz,
 evidence jsonb,
 primary key(owner_id,subscription_id),
 check ((state='attempting')=(lease_expires_at is not null)),
 check (state<>'attempting' or attempt_token is not null),
 check ((state='confirmed')=(confirmed_at is not null)),
 check ((state='confirmed')=(evidence is not null))
);
alter table public.billing_provider_revocations owner to postgres;
alter table public.billing_provider_revocations enable row level security;
revoke all on table public.billing_provider_revocations from public,anon,authenticated,service_role;
grant select on table public.billing_provider_revocations to service_role;
create index billing_provider_revocations_pending on public.billing_provider_revocations(subscription_id)
 where state<>'confirmed';

create or replace function public.billing_record_refund_outcome(p_owner uuid,p_order_id text,p_delivery_id text,p_customer_id text,
 p_subscription_id text,p_refund_receipt_id text,p_refunded_cents bigint,p_provider_modified_at timestamptz,
 p_hold_id text,p_outcome text) returns jsonb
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

create function public.billing_claim_provider_revocation(p_owner uuid,p_subscription_id text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare operation public.billing_provider_revocations; n timestamptz;
begin
 perform private.billing_lock_owner(p_owner);
 select * into operation from public.billing_provider_revocations
  where owner_id=p_owner and subscription_id=p_subscription_id for update;
 if not found then raise exception 'provider_revocation_not_found'; end if;
 if operation.state='confirmed' then return jsonb_build_object('disposition','confirmed'); end if;
 n:=clock_timestamp();
 if operation.state='attempting' and operation.lease_expires_at>n then
  return jsonb_build_object('disposition','busy');
 end if;
 update public.billing_provider_revocations set state='attempting',attempt_token=gen_random_uuid(),
  lease_expires_at=n+interval '5 minutes'
  where owner_id=p_owner and subscription_id=p_subscription_id returning * into operation;
 return jsonb_build_object('disposition','claimed','attemptToken',operation.attempt_token,'customerId',operation.customer_id);
end $$;

create function public.billing_release_provider_revocation(p_owner uuid,p_subscription_id text,p_attempt_token uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
 perform private.billing_lock_owner(p_owner);
 update public.billing_provider_revocations set state='pending',attempt_token=null,lease_expires_at=null
  where owner_id=p_owner and subscription_id=p_subscription_id and state='attempting' and attempt_token=p_attempt_token;
end $$;

create function public.billing_finalize_provider_revocation(p_owner uuid,p_subscription_id text,p_attempt_token uuid,p_evidence jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare operation public.billing_provider_revocations; n timestamptz; modified timestamptz;
begin
 perform private.billing_lock_owner(p_owner);
 select * into operation from public.billing_provider_revocations
  where owner_id=p_owner and subscription_id=p_subscription_id for update;
 if not found then raise exception 'provider_revocation_not_found'; end if;
 if p_attempt_token is null or operation.attempt_token is distinct from p_attempt_token then
  raise exception 'provider_revocation_attempt_lost';
 end if;
 if operation.state='confirmed' then return jsonb_build_object('disposition','confirmed'); end if;
 if operation.state<>'attempting' then raise exception 'provider_revocation_attempt_lost'; end if;
 n:=clock_timestamp();
 if jsonb_typeof(p_evidence) is distinct from 'object'
  or p_evidence->>'subscriptionId' is distinct from p_subscription_id
  or p_evidence->>'customerId' is distinct from operation.customer_id
  or (p_evidence->>'externalCustomerId' is not null and p_evidence->>'externalCustomerId'<>p_owner::text)
  or not coalesce(p_evidence->>'status'='revoked' or (p_evidence->>'status'='canceled'
   and (p_evidence->>'endedAt' is not null or p_evidence->'cancelAtPeriodEnd'='false'::jsonb)),false)
 then raise exception 'evidence_mismatch'; end if;
 if p_evidence->>'endedAt' is not null and (p_evidence->>'endedAt')::timestamptz>n then
  raise exception 'evidence_mismatch'; end if;
 modified:=(p_evidence->>'modifiedAt')::timestamptz;
 if modified is null or modified>n then raise exception 'evidence_mismatch'; end if;
 update public.billing_account set status='revoked',plan='none',cancel_at_period_end=false,
  max_workspaces=1,max_seats=1,last_event_at=greatest(last_event_at,modified),updated_at=n
  where owner_id=p_owner and polar_subscription_id=p_subscription_id and polar_customer_id=operation.customer_id;
 update public.billing_provider_revocations set state='confirmed',lease_expires_at=null,
  confirmed_at=n,evidence=p_evidence where owner_id=p_owner and subscription_id=p_subscription_id;
 return jsonb_build_object('disposition','confirmed');
end $$;

alter function public.billing_claim_provider_revocation(uuid,text) owner to postgres;
alter function public.billing_release_provider_revocation(uuid,text,uuid) owner to postgres;
alter function public.billing_finalize_provider_revocation(uuid,text,uuid,jsonb) owner to postgres;
revoke all on function public.billing_claim_provider_revocation(uuid,text),
 public.billing_release_provider_revocation(uuid,text,uuid),
 public.billing_finalize_provider_revocation(uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.billing_claim_provider_revocation(uuid,text),
 public.billing_release_provider_revocation(uuid,text,uuid),
 public.billing_finalize_provider_revocation(uuid,text,uuid,jsonb) to service_role;

commit;
