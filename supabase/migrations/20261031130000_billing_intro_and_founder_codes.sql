begin;

alter table public.billing_pro_promo_attempts add column expected_net_cents bigint check (expected_net_cents>=0),
 add column catalog_generation integer check (catalog_generation>0),
 add constraint billing_pro_promo_attempts_pricing_pair check ((expected_net_cents is null)=(catalog_generation is null));

create or replace function private.billing_payment_attempt_result(p_attempt public.billing_pro_promo_attempts,p_disposition text)
returns jsonb language sql security definer set search_path='' as $$
 select jsonb_build_object('disposition',p_disposition,'attemptId',p_attempt.attempt_id,
  'state',p_attempt.state,'checkoutId',p_attempt.checkout_id,'productId',p_attempt.product_id,
  'discountId',p_attempt.discount_id,'customerId',p_attempt.customer_id,'expiresAt',p_attempt.provider_expires_at,
  'expectedNetCents',p_attempt.expected_net_cents,'catalogGeneration',p_attempt.catalog_generation);
$$;
alter function private.billing_payment_attempt_result(public.billing_pro_promo_attempts,text) owner to postgres;
revoke all on function private.billing_payment_attempt_result(public.billing_pro_promo_attempts,text) from public,anon,authenticated,service_role;

drop function public.billing_reserve_advanced_promo(uuid,uuid,uuid,text,text);
create function public.billing_reserve_advanced_promo(p_owner uuid,p_request_id uuid,p_create_operation_id uuid,
 p_product_id text,p_discount_id text,p_expected_net_cents bigint,p_intro boolean,p_catalog_generation integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare root public.billing_pro_promo_claims; attempt public.billing_pro_promo_attempts; monthly public.billing_product_catalog;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 if p_request_id is null or p_create_operation_id is null or coalesce(btrim(p_product_id),'')='' or coalesce(btrim(p_discount_id),'')=''
  or p_intro is null or p_catalog_generation is null or p_expected_net_cents is null
 then raise exception 'product_unmapped'; end if;
 select * into root from public.billing_pro_promo_claims where owner_id=p_owner for update;
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and request_id=p_request_id for update;
 if found then return private.billing_payment_attempt_result(attempt,'reconciliation_pending'); end if;
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner
  and state in ('reserved','creating','bound') for update;
 if found then return private.billing_payment_attempt_result(attempt,'join_existing'); end if;
 if root.consumed_at is not null then return jsonb_build_object('disposition','already_consumed'); end if;
 if p_intro then
  if exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
   and facts->>'billingReason'='subscription_create') then return jsonb_build_object('disposition','not_eligible'); end if;
  begin
   perform private.billing_payment_purchase_guard(p_owner);
  exception when raise_exception then
   if sqlerrm='purchase_pending_or_existing' then return jsonb_build_object('disposition','not_eligible'); end if;
   raise;
  end;
 else
  perform private.billing_payment_purchase_guard(p_owner);
 end if;
 select * into monthly from public.billing_product_catalog c where c.product_id=p_product_id
  and c.slot like '%_monthly' and c.generation=p_catalog_generation
  and c.generation=(select max(s.generation) from public.billing_product_catalog s where s.slot=c.slot);
 if not found then raise exception 'product_unmapped'; end if;
 if p_expected_net_cents<0 or p_expected_net_cents>monthly.net_amount_cents then raise exception 'evidence_mismatch'; end if;
 insert into public.billing_pro_promo_claims(owner_id) values(p_owner) on conflict do nothing;
 insert into public.billing_pro_promo_attempts(owner_id,request_id,create_operation_id,product_id,discount_id,state,
  expected_net_cents,catalog_generation)
 values(p_owner,p_request_id,p_create_operation_id,p_product_id,p_discount_id,'reserved',p_expected_net_cents,p_catalog_generation)
 returning * into attempt;
 return private.billing_payment_attempt_result(attempt,'elected_creator');
end $$;
alter function public.billing_reserve_advanced_promo(uuid,uuid,uuid,text,text,bigint,boolean,integer) owner to postgres;
revoke all on function public.billing_reserve_advanced_promo(uuid,uuid,uuid,text,text,bigint,boolean,integer) from public,anon,authenticated;
grant execute on function public.billing_reserve_advanced_promo(uuid,uuid,uuid,text,text,bigint,boolean,integer) to service_role;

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
 if attempt.attempt_id is not null then return 'ineligible'; end if;
 if exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
  and facts->>'billingReason'='subscription_create') then return 'ineligible'; end if;
 return 'eligible';
end $$;
alter function public.billing_read_advanced_promo_state(uuid,text,text) owner to postgres;
revoke all on function public.billing_read_advanced_promo_state(uuid,text,text) from public,anon,authenticated;
grant execute on function public.billing_read_advanced_promo_state(uuid,text,text) to service_role;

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
    if root.owner_id is null or root.consumed_at is not null or attempt.state<>'bound' or attempt.attempt_id is null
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

create or replace function public.billing_apply_paid_package(p_owner uuid,p_proof jsonb) returns jsonb
language plpgsql security definer set search_path='' as $fn_apply_paid_package$
declare e public.ai_accounting_evidence; mapping public.ai_accounting_evidence; member public.ai_billing_release_members;
 exit_proof public.ai_accounting_evidence; legacy public.ai_accounting_evidence; g public.ai_budget_periods; catalog public.billing_product_catalog; legacy_bound boolean:=false;
 attempt public.billing_pro_promo_attempts;
 ids uuid[]:='{}'; resource text; target_tier text; n timestamptz;
 start_at timestamptz; end_at timestamptz; sub text; order_ref text; amount bigint; replay boolean; init jsonb;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 e:=private.billing_paid_proof(p_owner,p_proof);
 if p_proof->>'billingReason' not in ('subscription_create','subscription_cycle') then raise exception 'evidence_mismatch'; end if;
 select * into member from public.ai_billing_release_members where account_id=p_owner and classification='deferred_legacy_paid' for key share;
 if found then
  legacy:=private.billing_evidence(p_owner,member.legacy_proof_ref,'legacy_paid');
  select * into exit_proof from public.ai_accounting_evidence where account_id=p_owner and kind='legacy_exit'
   and facts->>'kind'='mapped_renewal' and facts->>'originalProofRef'=member.legacy_proof_ref
   and facts->>'orderId'=p_proof->>'orderId' order by ref limit 1 for key share;
  legacy_bound:=exit_proof.ref is not null or (p_proof->>'billingReason'='subscription_cycle'
   and p_proof->'period'->>'subscriptionId'=legacy.facts->>'subscriptionId');
 end if;
 if legacy_bound then
  if exit_proof.ref is null and not exists(select 1 from public.ai_budget_periods where account_id=p_owner
   and source_kind='billing_v2_free_launch') then raise exception 'legacy_exit_pending'; end if;
  select * into mapping from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
   and facts->>'productId'=p_proof->>'productId' and facts->>'currency'=p_proof->>'currency'
   and (facts->>'netAmountCents')::bigint=(p_proof->>'netAmountCents')::bigint
   and (exit_proof.ref is null or ref=exit_proof.facts->>'mappingRef')
   and facts->>'existingProductId'=legacy.facts->>'productId' and facts->>'transitionTarget'='pro'
   and facts->>'tier'='pro' and facts->'expectedNetAmountCents'=facts->'netAmountCents'
   order by ref limit 1 for key share;
  if not found then raise exception 'product_unmapped'; end if;
  perform private.billing_match_legacy_renewal(e,legacy,mapping);
  target_tier:='pro';
 else
  if private.billing_monthly_promo_lineage(p_owner,p_proof->>'checkoutId') then
   select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and checkout_id=p_proof->>'checkoutId';
   if attempt.expected_net_cents is null then
    select * into catalog from public.billing_product_catalog where product_id=p_proof->>'productId'
     and slot='advanced_first_month_promo' and currency=p_proof->>'currency' and net_amount_cents=(p_proof->>'netAmountCents')::bigint
     and discount_id is not distinct from p_proof->>'discountId' order by generation desc limit 1;
   else
    if p_proof->>'billingReason'<>'subscription_create' then raise exception 'evidence_mismatch'; end if;
    select * into catalog from public.billing_product_catalog where product_id=attempt.product_id
     and slot like '%_monthly' and generation=attempt.catalog_generation;
    if not found or p_proof->>'productId' is distinct from attempt.product_id or p_proof->>'discountId' is distinct from attempt.discount_id
     or (p_proof->>'netAmountCents')::bigint is distinct from attempt.expected_net_cents
     or (p_proof->>'subtotalAmountCents')::bigint is distinct from catalog.net_amount_cents
     or p_proof->>'currency' is distinct from catalog.currency then raise exception 'product_unmapped'; end if;
   end if;
  else
   select * into catalog from public.billing_product_catalog where product_id=p_proof->>'productId'
    and slot<>'advanced_first_month_promo' and currency=p_proof->>'currency'
    and net_amount_cents=(p_proof->>'subtotalAmountCents')::bigint order by generation desc limit 1;
  end if;
  if not found then raise exception 'product_unmapped'; end if;
  if catalog.slot='advanced_first_month_promo' and p_proof->>'billingReason'<>'subscription_create'
   then raise exception 'evidence_mismatch'; end if;
  target_tier:=private.billing_slot_tier(catalog.slot);
  if target_tier is null then raise exception 'product_unmapped'; end if;
 end if;
 start_at:=(p_proof->'period'->>'startsAt')::timestamptz; end_at:=(p_proof->'period'->>'endsAt')::timestamptz;
 sub:=p_proof->'period'->>'subscriptionId'; order_ref:=p_proof->>'orderId'; n:=clock_timestamp();
 if start_at>n then raise exception 'invalid_period'; end if;
 if exists(select 1 from public.ai_budget_periods where account_id=p_owner and subscription_id=sub
  and refund_hold_id is not null) then raise exception 'refund_hold'; end if;
 if exit_proof.ref is not null then
  init:=private.billing_free_launch_init(p_owner,jsonb_build_object('initializerKind','billing_v2_free_launch',
   'cohortRef',member.release_ref,'transitionRef',jsonb_build_object('kind','mapped_renewal',
    'originalProofRef',member.legacy_proof_ref,'mappingRef',mapping.ref,'paidOrder',p_proof)));
  if init->>'disposition' not in ('applied','replay') then raise exception 'cohort_mismatch'; end if;
 end if;
 select exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base'
  and subscription_id=sub and starts_at=start_at) into replay;
 if replay and exists(select 1 from public.ai_budget_periods existing where existing.account_id=p_owner and existing.source_kind='paid_base'
  and existing.subscription_id=sub and existing.starts_at=start_at and (existing.order_id<>order_ref or existing.ends_at<>end_at or existing.tier<>target_tier))
 then raise exception 'idempotency_conflict'; end if;
 if not replay then
  for g in select * from public.ai_budget_periods where account_id=p_owner and source_kind in ('paid_base','paid_delta')
   and retired_at is null and starts_at<start_at order by id loop
   amount:=private.ai_period_available(g);
   update public.ai_budget_periods set retired_at=n,expired_units=private.ai_checked_add(expired_units,amount) where id=g.id;
   if amount>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
    values(p_owner,g.id,g.policy_id,'expire',amount,'renew-retire:'||g.id,'monthly_replacement'); end if;
  end loop;
 end if;
 foreach resource in array array['ai','publishing','api_reply'] loop
  amount:=private.billing_monthly_units(target_tier,resource)*1000000;
  ids:=array_append(ids,private.billing_grant(p_owner,resource,'paid_base','paid:'||sub||':'||start_at::text||':'||resource,
   amount,target_tier,e.ref,start_at,end_at,sub,order_ref));
 end loop;
 return private.billing_grant_result(p_owner,ids,case when replay then 'replay' else 'applied' end);
end $fn_apply_paid_package$;

commit;
