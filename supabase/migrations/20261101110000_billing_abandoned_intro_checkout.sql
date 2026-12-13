
alter table public.billing_pro_promo_attempts drop constraint billing_pro_promo_attempts_state_check,
 add constraint billing_pro_promo_attempts_state_check
  check (state in ('reserved','creating','bound','consumed','released','superseded'));
alter table public.billing_pro_promo_attempts drop constraint billing_pro_promo_attempts_check,
 add constraint billing_pro_promo_attempts_check
  check (state='superseded' or (state='reserved')=(creation_started_at is null));
alter table public.billing_pro_promo_attempts drop constraint billing_pro_promo_attempts_check1,
 add constraint billing_pro_promo_attempts_customer_needs_checkout check (customer_id is null or checkout_id is not null);

create or replace function private.billing_payment_promo_immutable() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='DELETE' then
  if not exists(select 1 from auth.users where id=old.owner_id) then return old; end if;
  raise exception 'ai_credit_immutable_record';
 end if;
 if tg_table_name='billing_pro_promo_claims' then
  if new.owner_id<>old.owner_id or old.consumed_at is not null then raise exception 'ai_credit_immutable_record'; end if;
 else
  if (to_jsonb(new)-array['state','creation_started_at','checkout_id','customer_id','provider_expires_at',
   'terminal_delivery_id','confirmed_terminal_at','paid_proof_ref']) is distinct from
   (to_jsonb(old)-array['state','creation_started_at','checkout_id','customer_id','provider_expires_at',
   'terminal_delivery_id','confirmed_terminal_at','paid_proof_ref'])
   or (old.creation_started_at is not null and new.creation_started_at is distinct from old.creation_started_at)
   or (old.checkout_id is not null and (new.checkout_id,new.provider_expires_at)
    is distinct from (old.checkout_id,old.provider_expires_at))
   or (old.customer_id is not null and new.customer_id is distinct from old.customer_id)
   or not ((old.state='reserved' and new.state in ('creating','superseded'))
    or (old.state='creating' and new.state in ('bound','superseded'))
    or (old.state='bound' and new.state in ('consumed','released','superseded'))
    or (old.state='superseded' and new.state='consumed')
    or (old.state=new.state and old.customer_id is null and new.customer_id is not null)
    or (old.state='superseded' and new.state='superseded' and old.checkout_id is null and new.checkout_id is not null))
  then raise exception 'ai_credit_immutable_record'; end if;
 end if;
 return new;
end $$;

create or replace function public.billing_bind_advanced_promo_checkout(p_owner uuid,p_claim_id uuid,p_provider_checkout_id text,
 p_customer_id text,p_product_id text,p_discount_id text,p_provider_expires_at timestamptz) returns jsonb
language plpgsql security definer set search_path='' as $$
declare attempt public.billing_pro_promo_attempts;
begin
 if p_customer_id is not null then perform private.billing_payment_identity(p_owner,p_customer_id,null); end if;
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and attempt_id=p_claim_id for update;
 if not found or attempt.product_id is distinct from p_product_id or attempt.discount_id is distinct from p_discount_id
  or coalesce(p_provider_checkout_id,'')='' or p_provider_expires_at is null then raise exception 'evidence_mismatch'; end if;
 if attempt.checkout_id is not null then
  if (attempt.checkout_id,attempt.provider_expires_at) is distinct from (p_provider_checkout_id,p_provider_expires_at)
   or (attempt.customer_id is not null and p_customer_id is not null and attempt.customer_id<>p_customer_id)
  then raise exception 'idempotency_conflict'; end if;
  if attempt.customer_id is null and p_customer_id is not null then
   update public.billing_pro_promo_attempts set customer_id=p_customer_id where attempt_id=p_claim_id returning * into attempt;
  end if;
  return private.billing_payment_attempt_result(attempt,'replay');
 end if;
 if attempt.state not in ('creating','superseded') or attempt.creation_started_at is null
  or exists(select 1 from public.billing_pro_promo_claims where owner_id=p_owner and consumed_at is not null)
 then raise exception 'reconciliation_required'; end if;
 update public.billing_pro_promo_attempts set state=case when attempt.state='creating' then 'bound' else 'superseded' end,
  checkout_id=p_provider_checkout_id,customer_id=p_customer_id,provider_expires_at=p_provider_expires_at
  where attempt_id=p_claim_id returning * into attempt;
 return private.billing_payment_attempt_result(attempt,'bound');
end $$;

create function public.billing_supersede_advanced_promo_attempt(p_owner uuid,p_claim_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare attempt public.billing_pro_promo_attempts;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and attempt_id=p_claim_id for update;
 if not found or attempt.state not in ('reserved','creating','bound') then raise exception 'reconciliation_required'; end if;
 if attempt.state='creating' and attempt.checkout_id is null and attempt.creation_started_at>clock_timestamp()-interval '60 seconds'
 then return jsonb_build_object('disposition','in_flight'); end if;
 if exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
   and facts->>'checkoutId'=attempt.checkout_id)
  or exists(select 1 from public.webhook_events where billing_receipt->>'checkoutId'=attempt.checkout_id
   and billing_receipt->>'paid'='true') then raise exception 'reconciliation_required'; end if;
 update public.billing_pro_promo_attempts set state='superseded' where attempt_id=p_claim_id returning * into attempt;
 return private.billing_payment_attempt_result(attempt,'superseded');
end $$;
alter function public.billing_supersede_advanced_promo_attempt(uuid,uuid) owner to postgres;
revoke all on function public.billing_supersede_advanced_promo_attempt(uuid,uuid) from public,anon,authenticated;
grant execute on function public.billing_supersede_advanced_promo_attempt(uuid,uuid) to service_role;

create or replace function public.billing_record_paid_order(p_owner uuid,p_order_id text,p_delivery_id text,p_customer_id text,
 p_checkout_id text,p_product_id text,p_discount_id text,p_billing_reason text,p_subtotal_cents bigint,p_discount_cents bigint,
 p_net_cents bigint,p_tax_cents bigint,p_total_cents bigint,p_order_created_at timestamptz,p_subscription_id text,
 p_period_start timestamptz,p_period_end timestamptz,p_old_price_id text,p_new_price_id text,
 p_upgrade_credit_cents bigint,p_upgrade_charge_cents bigint,p_retained_discount jsonb default null) returns jsonb
language plpgsql security definer set search_path='' as $fn_record_paid_order$
declare v_facts jsonb; existing public.ai_accounting_evidence; mapping public.ai_accounting_evidence;
 attempt public.billing_pro_promo_attempts; root public.billing_pro_promo_claims; base public.ai_budget_periods;
 v_ref text:='polar-paid:'||p_order_id; result jsonb; is_promo boolean:=false; member public.ai_billing_release_members;
 catalog public.billing_product_catalog; legacy public.ai_accounting_evidence; exit_proof public.ai_accounting_evidence; legacy_bound boolean:=false; replay_ids uuid[]; is_revoked boolean; refund public.ai_accounting_evidence;
 yearly boolean; term public.billing_yearly_terms;
begin
 perform private.billing_payment_identity(p_owner,p_customer_id,p_subscription_id);
 if p_billing_reason='purchase' then
  if coalesce(p_order_id,'')='' or coalesce(p_delivery_id,'')='' or coalesce(p_product_id,'')='' or coalesce(p_checkout_id,'')=''
   or p_order_created_at is null or p_discount_id is not null or p_discount_cents is distinct from 0
   or p_subscription_id is not null or p_period_start is not null or p_period_end is not null
   or p_old_price_id is not null or p_new_price_id is not null or p_upgrade_credit_cents is not null
   or p_upgrade_charge_cents is not null or p_retained_discount is not null
   or exists(select 1 from unnest(array[p_subtotal_cents,p_discount_cents,p_net_cents,p_tax_cents,p_total_cents]) v
    where v is null or v<0 or v>9007199254740991)
   or p_subtotal_cents::numeric-p_discount_cents::numeric<>p_net_cents::numeric
   or p_net_cents::numeric+p_tax_cents::numeric<>p_total_cents::numeric
   or not exists(select 1 from public.billing_product_catalog where product_id=p_product_id
    and slot in ('topup_400','topup_1000','topup_2000') and net_amount_cents=p_net_cents)
  then raise exception 'evidence_mismatch'; end if;
 elsif coalesce(p_order_id,'')='' or coalesce(p_delivery_id,'')='' or coalesce(p_product_id,'')=''
  or coalesce(p_subscription_id,'')='' or p_billing_reason is null
  or p_billing_reason not in ('subscription_create','subscription_cycle','subscription_update')
  or (p_billing_reason='subscription_create' and coalesce(p_checkout_id,'')='')
  or p_order_created_at is null or p_period_start is null or p_period_end is null or p_period_end<=p_period_start
  or p_order_created_at<p_period_start
  or (p_billing_reason<>'subscription_update' and p_order_created_at>=p_period_end)
  or (p_billing_reason='subscription_update' and p_order_created_at>p_period_end)
  or exists(select 1 from unnest(array[p_subtotal_cents,p_discount_cents,p_net_cents,p_tax_cents,p_total_cents]) v where v is null or v<0)
  or p_subtotal_cents::numeric-p_discount_cents<>p_net_cents::numeric or p_net_cents::numeric+p_tax_cents<>p_total_cents::numeric
 then raise exception 'evidence_mismatch'; end if;
 v_facts:=jsonb_build_object('orderId',p_order_id,'eventId','polar-order:'||p_order_id||':paid','ownerId',p_owner,
  'customerId',p_customer_id,'checkoutId',p_checkout_id,'productId',p_product_id,'discountId',p_discount_id,
  'billingReason',p_billing_reason,'paid',true,'currency','usd','subtotalAmountCents',p_subtotal_cents,
  'discountAmountCents',p_discount_cents,'netAmountCents',p_net_cents,'taxAmountCents',p_tax_cents,
  'totalAmountCents',p_total_cents,'createdAt',private.billing_payment_utc(p_order_created_at),
  'period',jsonb_build_object('subscriptionId',p_subscription_id,'startsAt',private.billing_payment_utc(p_period_start),
   'endsAt',private.billing_payment_utc(p_period_end)),'issuer','polar');
 if p_billing_reason='subscription_update' then
  v_facts:=v_facts||jsonb_build_object('effectiveAt',private.billing_payment_utc(p_order_created_at),
   'oldPriceId',p_old_price_id,'newPriceId',p_new_price_id,'upgradeCreditCents',p_upgrade_credit_cents,
   'upgradeChargeCents',p_upgrade_charge_cents);
  if p_retained_discount is not null then v_facts:=v_facts||jsonb_build_object('retainedDiscount',p_retained_discount); end if;
 elsif p_billing_reason='purchase' then
  v_facts:=v_facts-'period';
 elsif p_old_price_id is not null or p_new_price_id is not null or p_upgrade_credit_cents is not null
  or p_upgrade_charge_cents is not null or p_retained_discount is not null
 then raise exception 'evidence_mismatch'; end if;
 yearly:=exists(select 1 from public.billing_product_catalog where product_id=p_product_id and right(slot,7)='_yearly');
 select * into existing from public.ai_accounting_evidence where ai_accounting_evidence.ref=v_ref;
 if found and (existing.account_id<>p_owner or existing.kind<>'paid_order' or existing.facts is distinct from v_facts)
 then raise exception 'idempotency_conflict'; end if;
 select exists(select 1 from public.ai_paid_revocations where account_id=p_owner and order_id=p_order_id) into is_revoked;
 if is_revoked then
  if existing.ref is not null or p_billing_reason<>'subscription_create'
  then return jsonb_build_object('disposition','revoked','proofRef',v_ref); end if;
  select evidence.* into refund from public.ai_accounting_evidence evidence
   join public.ai_paid_revocations marker on marker.evidence_ref=evidence.ref
   where marker.account_id=p_owner and marker.order_id=p_order_id;
  if refund.kind is distinct from 'refund' or refund.facts->>'orderId' is distinct from p_order_id
   or refund.facts->>'customerId' is distinct from p_customer_id
   or refund.facts->>'subscriptionId' is distinct from p_subscription_id
   or (refund.facts->>'refundedAmountCents')::bigint is distinct from p_net_cents
  then raise exception 'reconciliation_required'; end if;
 end if;
 if existing.ref is not null then
  select array_agg(id order by id) into replay_ids from public.ai_budget_periods
   where account_id=p_owner and order_id=p_order_id and source_kind in ('paid_base','paid_delta');
  if coalesce(array_length(replay_ids,1),0)=3
   or (yearly and p_billing_reason<>'subscription_update' and coalesce(array_length(replay_ids,1),0)=36) then
   return private.billing_grant_result(p_owner,replay_ids,'replay')||jsonb_build_object('proofRef',v_ref);
  end if;
 end if;
 select * into member from public.ai_billing_release_members where account_id=p_owner and classification='deferred_legacy_paid'
  and p_billing_reason<>'purchase' for key share;
 if found then
  legacy:=private.billing_evidence(p_owner,member.legacy_proof_ref,'legacy_paid');
  select * into exit_proof from public.ai_accounting_evidence where account_id=p_owner and kind='legacy_exit'
   and facts->>'kind'='mapped_renewal' and facts->>'originalProofRef'=member.legacy_proof_ref
   and facts->>'orderId'=p_order_id order by ref limit 1 for key share;
  legacy_bound:=exit_proof.ref is not null or (p_billing_reason='subscription_cycle'
   and p_subscription_id=legacy.facts->>'subscriptionId');
 end if;
 if existing.ref is null then
  if p_billing_reason not in ('purchase','subscription_update') then
   if legacy_bound then
    select * into mapping from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
     and facts->>'productId'=p_product_id and facts->>'currency'='usd'
     and (facts->>'netAmountCents')::bigint=p_net_cents
     and (exit_proof.ref is null or ref=exit_proof.facts->>'mappingRef')
     and facts->>'existingProductId'=legacy.facts->>'productId' and facts->>'transitionTarget'='pro'
     and facts->>'tier'='pro' and facts->'expectedNetAmountCents'=facts->'netAmountCents'
     order by ref limit 1 for key share;
    if not found then raise exception 'product_unmapped'; end if;
   elsif private.billing_monthly_promo_lineage(p_owner,p_checkout_id) then
    select * into root from public.billing_pro_promo_claims where owner_id=p_owner for update;
    select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and checkout_id=p_checkout_id for update;
    if attempt.expected_net_cents is null then
     select * into catalog from public.billing_product_catalog where product_id=p_product_id
      and slot='advanced_first_month_promo' and net_amount_cents=p_net_cents and discount_id is not distinct from p_discount_id
      order by generation desc limit 1;
    else
     select * into catalog from public.billing_product_catalog where product_id=attempt.product_id
      and slot like '%_monthly' and generation=attempt.catalog_generation;
     if not found or p_product_id is distinct from attempt.product_id or p_discount_id is distinct from attempt.discount_id
      or p_net_cents is distinct from attempt.expected_net_cents or p_subtotal_cents is distinct from catalog.net_amount_cents
     then raise exception 'product_unmapped'; end if;
    end if;
    if not found then raise exception 'product_unmapped'; end if;
    if p_billing_reason<>'subscription_create' then raise exception 'evidence_mismatch'; end if;
    if root.owner_id is null or root.consumed_at is not null or attempt.state not in ('bound','superseded') or attempt.attempt_id is null
     or attempt.customer_id is distinct from p_customer_id or attempt.product_id is distinct from p_product_id
     or attempt.discount_id is distinct from p_discount_id then raise exception 'reconciliation_required'; end if;
    is_promo:=true;
   else
    select * into catalog from public.billing_product_catalog where product_id=p_product_id
     and slot<>'advanced_first_month_promo' and net_amount_cents=p_subtotal_cents
     order by generation desc limit 1;
    if not found then raise exception 'product_unmapped'; end if;
   end if;
  end if;
  if p_net_cents=0 and not is_promo then raise exception 'evidence_mismatch'; end if;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(v_ref,p_owner,'paid_order',v_facts);
 end if;
 if is_revoked then
  result:=jsonb_build_object('disposition','revoked');
 elsif p_billing_reason='subscription_update' then
  if yearly then
   select * into term from public.billing_yearly_terms where owner_id=p_owner and subscription_id=p_subscription_id
    and term_start<=p_order_created_at and term_end>p_order_created_at;
   if not found then raise exception 'evidence_unavailable'; end if;
   select * into base from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base' and resource='ai'
    and subscription_id=p_subscription_id and starts_at<=p_order_created_at and ends_at>p_order_created_at;
  else
   select * into base from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base' and resource='ai'
    and subscription_id=p_subscription_id and starts_at=p_period_start and ends_at=p_period_end;
  end if;
  if not found then raise exception 'evidence_unavailable'; end if;
  result:=public.billing_apply_upgrade_delta(p_owner,jsonb_build_object('baseGrantId',base.id,
   'effectiveAt',private.billing_payment_utc(p_order_created_at),'proof',v_facts||jsonb_build_object('evidenceRef',v_ref)));
 elsif p_billing_reason='purchase' then
  result:=private.billing_apply_topup_purchase(p_owner,v_facts||jsonb_build_object('evidenceRef',v_ref));
 elsif yearly then
  result:=private.billing_apply_yearly_term(p_owner,v_facts||jsonb_build_object('evidenceRef',v_ref));
 else
  if legacy_bound and not exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='billing_v2_free_launch') then
   perform private.billing_payment_legacy_exit(p_owner,p_subscription_id,p_customer_id,'mapped_renewal',p_period_start,
    clock_timestamp(),p_order_id);
  end if;
  result:=public.billing_apply_paid_package(p_owner,v_facts||jsonb_build_object('evidenceRef',v_ref));
 end if;
 if is_promo then
  update public.billing_pro_promo_attempts set state='consumed',paid_proof_ref=v_ref where attempt_id=attempt.attempt_id;
  update public.billing_pro_promo_claims set consumed_at=clock_timestamp(),consumed_attempt_id=attempt.attempt_id,
   paid_proof_ref=v_ref where owner_id=p_owner;
 end if;
 return result||jsonb_build_object('proofRef',v_ref);
end $fn_record_paid_order$;
alter function public.billing_record_paid_order(uuid,text,text,text,text,text,text,text,bigint,bigint,bigint,bigint,bigint,timestamptz,text,timestamptz,timestamptz,text,text,bigint,bigint,jsonb) owner to postgres;
revoke all on function public.billing_record_paid_order(uuid,text,text,text,text,text,text,text,bigint,bigint,bigint,bigint,bigint,timestamptz,text,timestamptz,timestamptz,text,text,bigint,bigint,jsonb) from public,anon,authenticated;
grant execute on function public.billing_record_paid_order(uuid,text,text,text,text,text,text,text,bigint,bigint,bigint,bigint,bigint,timestamptz,text,timestamptz,timestamptz,text,text,bigint,bigint,jsonb) to service_role;

create or replace function public.billing_read_advanced_promo_state(p_owner uuid,p_product_id text,p_discount_id text)
returns text language plpgsql stable security definer set search_path='' as $$
declare account public.billing_account; attempt public.billing_pro_promo_attempts;
begin
 select * into account from public.billing_account where owner_id=p_owner;
 if not found or not exists(select 1 from auth.users where id=p_owner and is_anonymous=false)
 then return 'ineligible'; end if;
 if coalesce(btrim(p_product_id),'')='' or coalesce(btrim(p_discount_id),'')=''
  or not exists(select 1 from public.billing_product_catalog c where c.product_id=p_product_id
   and c.slot like '%_monthly'
   and c.generation=(select max(s.generation) from public.billing_product_catalog s where s.slot=c.slot))
 then return 'ineligible'; end if;
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner
  and state in ('reserved','creating','bound');
 if found and attempt.state='bound' and attempt.provider_expires_at>clock_timestamp() then return 'resumable'; end if;
 if exists(select 1 from public.billing_pro_promo_claims where owner_id=p_owner and consumed_at is not null)
 then return 'ineligible'; end if;
 begin
  perform private.billing_payment_purchase_guard(p_owner);
 exception when raise_exception then
  if sqlerrm='purchase_pending_or_existing' then return 'ineligible'; end if;
  raise;
 end;
 if exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
  and facts->>'billingReason'='subscription_create') then return 'ineligible'; end if;
 return 'eligible';
end $$;
alter function public.billing_read_advanced_promo_state(uuid,text,text) owner to postgres;
revoke all on function public.billing_read_advanced_promo_state(uuid,text,text) from public,anon,authenticated;
grant execute on function public.billing_read_advanced_promo_state(uuid,text,text) to service_role;
