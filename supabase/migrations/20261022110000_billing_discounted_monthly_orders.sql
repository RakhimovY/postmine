begin;

create function private.billing_monthly_promo_lineage(p_owner uuid,p_checkout_id text) returns boolean
language sql stable security definer set search_path='' as $fn_monthly_promo_lineage$
 select p_checkout_id is not null and exists(select 1 from public.billing_pro_promo_attempts attempt
  where attempt.owner_id=p_owner and attempt.checkout_id=p_checkout_id);
$fn_monthly_promo_lineage$;
alter function private.billing_monthly_promo_lineage(uuid,text) owner to postgres;
revoke all on function private.billing_monthly_promo_lineage(uuid,text) from public,anon,authenticated,service_role;

create function private.billing_discount_allocation(p_discount jsonb,p_base bigint) returns numeric
language sql immutable set search_path='' as $fn_discount_allocation$
 select case when p_discount is null then 0::numeric
  when p_discount->>'type'='percentage' then floor((2*p_base*(p_discount->>'basisPoints')::numeric+10000)/20000)
  else least((p_discount->>'amountCents')::numeric,p_base) end;
$fn_discount_allocation$;
alter function private.billing_discount_allocation(jsonb,bigint) owner to postgres;
revoke all on function private.billing_discount_allocation(jsonb,bigint) from public,anon,authenticated,service_role;

drop function public.billing_record_paid_order(uuid,text,text,text,text,text,text,text,bigint,bigint,bigint,bigint,bigint,timestamptz,text,timestamptz,timestamptz,text,text,bigint,bigint);
create function public.billing_record_paid_order(p_owner uuid,p_order_id text,p_delivery_id text,p_customer_id text,
 p_checkout_id text,p_product_id text,p_discount_id text,p_billing_reason text,p_subtotal_cents bigint,p_discount_cents bigint,
 p_net_cents bigint,p_tax_cents bigint,p_total_cents bigint,p_order_created_at timestamptz,p_subscription_id text,
 p_period_start timestamptz,p_period_end timestamptz,p_old_price_id text,p_new_price_id text,
 p_upgrade_credit_cents bigint,p_upgrade_charge_cents bigint,p_retained_discount jsonb default null) returns jsonb
language plpgsql security definer set search_path='' as $fn_record_paid_order$
declare v_facts jsonb; existing public.ai_accounting_evidence; mapping public.ai_accounting_evidence;
 attempt public.billing_pro_promo_attempts; root public.billing_pro_promo_claims; base public.ai_budget_periods;
 v_ref text:='polar-paid:'||p_order_id; result jsonb; is_promo boolean:=false; member public.ai_billing_release_members;
 catalog public.billing_product_catalog; legacy public.ai_accounting_evidence; exit_proof public.ai_accounting_evidence; legacy_bound boolean:=false; replay_ids uuid[]; is_revoked boolean; refund public.ai_accounting_evidence;
begin
 perform private.billing_payment_identity(p_owner,p_customer_id,p_subscription_id);
 if coalesce(p_order_id,'')='' or coalesce(p_delivery_id,'')='' or coalesce(p_product_id,'')=''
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
 elsif p_old_price_id is not null or p_new_price_id is not null or p_upgrade_credit_cents is not null
  or p_upgrade_charge_cents is not null or p_retained_discount is not null
 then raise exception 'evidence_mismatch'; end if;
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
  if coalesce(array_length(replay_ids,1),0)=3 then
   return private.billing_grant_result(p_owner,replay_ids,'replay')||jsonb_build_object('proofRef',v_ref);
  end if;
 end if;
 select * into member from public.ai_billing_release_members where account_id=p_owner and classification='deferred_legacy_paid' for key share;
 if found then
  legacy:=private.billing_evidence(p_owner,member.legacy_proof_ref,'legacy_paid');
  select * into exit_proof from public.ai_accounting_evidence where account_id=p_owner and kind='legacy_exit'
   and facts->>'kind'='mapped_renewal' and facts->>'originalProofRef'=member.legacy_proof_ref
   and facts->>'orderId'=p_order_id order by ref limit 1 for key share;
  legacy_bound:=exit_proof.ref is not null or (p_billing_reason='subscription_cycle'
   and p_subscription_id=legacy.facts->>'subscriptionId');
 end if;
 if existing.ref is null then
  if p_billing_reason<>'subscription_update' then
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
    select * into catalog from public.billing_product_catalog where product_id=p_product_id
     and slot='advanced_first_month_promo' and net_amount_cents=p_net_cents and discount_id is not distinct from p_discount_id
     order by generation desc limit 1;
    if not found then raise exception 'product_unmapped'; end if;
    if p_billing_reason<>'subscription_create' then raise exception 'evidence_mismatch'; end if;
    select * into root from public.billing_pro_promo_claims where owner_id=p_owner for update;
    select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and checkout_id=p_checkout_id for update;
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
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(v_ref,p_owner,'paid_order',v_facts);
 end if;
 if is_revoked then
  result:=jsonb_build_object('disposition','revoked');
 elsif p_billing_reason='subscription_update' then
  select * into base from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base' and resource='ai'
   and subscription_id=p_subscription_id and starts_at=p_period_start and ends_at=p_period_end;
  if not found then raise exception 'evidence_unavailable'; end if;
  result:=public.billing_apply_upgrade_delta(p_owner,jsonb_build_object('baseGrantId',base.id,
   'effectiveAt',private.billing_payment_utc(p_order_created_at),'proof',v_facts||jsonb_build_object('evidenceRef',v_ref)));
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
   select * into catalog from public.billing_product_catalog where product_id=p_proof->>'productId'
    and slot='advanced_first_month_promo' and currency=p_proof->>'currency' and net_amount_cents=(p_proof->>'netAmountCents')::bigint
    and discount_id is not distinct from p_proof->>'discountId' order by generation desc limit 1;
  else
   select * into catalog from public.billing_product_catalog where product_id=p_proof->>'productId'
    and slot<>'advanced_first_month_promo' and currency=p_proof->>'currency'
    and net_amount_cents=(p_proof->>'subtotalAmountCents')::bigint order by generation desc limit 1;
  end if;
  if not found then raise exception 'product_unmapped'; end if;
  if catalog.slot='advanced_first_month_promo' and p_proof->>'billingReason'<>'subscription_create'
   then raise exception 'evidence_mismatch'; end if;
  target_tier:=case catalog.slot when 'starter_monthly' then 'starter' when 'pro_monthly' then 'pro' else 'advanced' end;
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

create or replace function public.billing_apply_upgrade_delta(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $fn_apply_upgrade_delta$
declare e public.ai_accounting_evidence; mapping public.billing_product_catalog; old_mapping public.billing_product_catalog;
 base public.ai_budget_periods; g public.ai_budget_periods; selected_resource text; ids uuid[]:='{}';
 amount bigint; fraction numeric; effective timestamptz; replay boolean; expected_credit bigint; expected_charge bigint;
 funded_rank integer; target_rank integer; funded_tier text; target_tier text; retained jsonb;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 e:=private.billing_paid_proof(p_owner,p_input->'proof');
 select * into base from public.ai_budget_periods where account_id=p_owner and id=(p_input->>'baseGrantId')::uuid
  and source_kind='paid_base' and resource='ai';
 if not found then raise exception 'evidence_unavailable'; end if;
 select * into mapping from public.billing_product_catalog where slot in ('starter_monthly','pro_monthly','advanced_monthly')
  and product_id=e.facts->>'productId' and price_id=e.facts->>'newPriceId' order by generation desc limit 1;
 select * into old_mapping from public.billing_product_catalog where slot in ('starter_monthly','pro_monthly','advanced_monthly')
  and price_id=e.facts->>'oldPriceId' order by generation desc limit 1;
 if mapping.slot is null or old_mapping.slot is null then raise exception 'product_unmapped'; end if;
 effective:=(e.facts->>'effectiveAt')::timestamptz;
 retained:=e.facts->'retainedDiscount';
 if retained is not null and (retained->>'discountId' is null or retained->>'type' not in ('percentage','fixed')
  or (retained->>'type'='percentage' and (retained->>'basisPoints' is null or (retained->>'basisPoints')::bigint not between 0 and 10000))
  or (retained->>'type'='fixed' and (retained->>'amountCents' is null or (retained->>'amountCents')::bigint<0)))
 then raise exception 'evidence_mismatch'; end if;
 if effective is distinct from (p_input->>'effectiveAt')::timestamptz or effective is distinct from (e.facts->>'createdAt')::timestamptz
  or e.facts->>'billingReason'<>'subscription_update'
  or (e.facts->>'discountId' is not null and e.facts->>'discountId' is distinct from retained->>'discountId')
  or (e.facts->>'discountAmountCents')::bigint<>0
  or (e.facts->'period'->>'startsAt')::timestamptz is distinct from base.starts_at
  or (e.facts->'period'->>'endsAt')::timestamptz is distinct from base.ends_at
  or e.facts->'period'->>'subscriptionId' is distinct from base.subscription_id
  or effective>clock_timestamp() or effective<base.starts_at or effective>base.ends_at
 then raise exception 'evidence_mismatch'; end if;
 fraction:=greatest(0,least(1,extract(epoch from base.ends_at-effective)/extract(epoch from base.ends_at-base.starts_at)));
 expected_credit:=private.billing_payment_round_even((old_mapping.net_amount_cents-private.billing_discount_allocation(retained,old_mapping.net_amount_cents))*fraction);
 expected_charge:=private.billing_payment_round_even((mapping.net_amount_cents-private.billing_discount_allocation(retained,mapping.net_amount_cents))*fraction);
 if e.facts->>'upgradeCreditCents' is null or e.facts->>'upgradeChargeCents' is null
  or (e.facts->>'upgradeCreditCents')::bigint<0 or (e.facts->>'upgradeChargeCents')::bigint<0
  or abs((e.facts->>'upgradeCreditCents')::numeric-expected_credit)>1
  or abs((e.facts->>'upgradeChargeCents')::numeric-expected_charge)>1
  or (e.facts->>'netAmountCents')::numeric<>(e.facts->>'upgradeChargeCents')::numeric-(e.facts->>'upgradeCreditCents')::numeric
  or abs((e.facts->>'netAmountCents')::numeric-(expected_charge-expected_credit))>2
 then raise exception 'evidence_mismatch'; end if;
 select exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='paid_delta'
  and order_id=e.facts->>'orderId') into replay;
 if replay then
  select array_agg(id order by id) into ids from public.ai_budget_periods where account_id=p_owner
   and source_kind='paid_delta' and order_id=e.facts->>'orderId';
  return private.billing_grant_result(p_owner,ids,'replay');
 end if;
 select max(case source.tier when 'starter' then 1 when 'pro' then 2 when 'advanced' then 3 end) into funded_rank
  from public.ai_budget_periods source where source.account_id=p_owner and source.subscription_id=base.subscription_id
  and source.starts_at=base.starts_at and source.ends_at=base.ends_at and source.resource='ai'
  and source.source_kind in ('paid_base','paid_delta') and source.retired_at is null and source.revoked_at is null;
 if funded_rank is null then raise exception 'evidence_unavailable'; end if;
 target_rank:=case mapping.slot when 'starter_monthly' then 1 when 'pro_monthly' then 2 else 3 end;
 funded_tier:=case funded_rank when 1 then 'starter' when 2 then 'pro' else 'advanced' end;
 target_tier:=case mapping.slot when 'starter_monthly' then 'starter' when 'pro_monthly' then 'pro' else 'advanced' end;
 if old_mapping.slot is distinct from (case funded_rank when 1 then 'starter_monthly' when 2 then 'pro_monthly' else 'advanced_monthly' end)
  or target_rank<=funded_rank then raise exception 'evidence_mismatch'; end if;
 foreach selected_resource in array array['ai','publishing','api_reply'] loop
  select * into g from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base'
   and subscription_id=base.subscription_id and starts_at=base.starts_at and resource=selected_resource;
  if not found or g.revoked_at is not null or g.retired_at is not null then raise exception 'order_revoked'; end if;
  if g.ends_at is distinct from base.ends_at then raise exception 'evidence_mismatch'; end if;
  if g.refund_hold_id is not null then raise exception 'refund_hold'; end if;
  amount:=floor((private.billing_monthly_units(target_tier,selected_resource)-private.billing_monthly_units(funded_tier,selected_resource))*fraction)::bigint*1000000;
  ids:=array_append(ids,private.billing_grant(p_owner,selected_resource,'paid_delta','upgrade:'||(e.facts->>'orderId')||':'||selected_resource,
   amount,target_tier,e.ref,base.starts_at,base.ends_at,base.subscription_id,e.facts->>'orderId',g.id));
 end loop;
 return private.billing_grant_result(p_owner,ids,'applied');
end $fn_apply_upgrade_delta$;

commit;
