begin;

alter table public.ai_budget_policies drop constraint ai_budget_policies_tier_check;
alter table public.ai_budget_policies drop constraint ai_budget_policies_check;
alter table public.ai_budget_policies add constraint ai_budget_policies_tier_check check(tier in ('guest','free','starter','pro','advanced'));
alter table public.ai_budget_policies add constraint ai_budget_policies_check check(
  (tier='guest' and interval_kind='lifetime') or (tier='free' and interval_kind in ('lifetime','growth_week'))
  or (tier in ('starter','pro','advanced') and interval_kind='subscription_month'));
alter table public.ai_budget_periods drop constraint ai_budget_periods_tier_check;
alter table public.ai_budget_periods drop constraint ai_budget_periods_check1;
alter table public.ai_budget_periods add constraint ai_budget_periods_tier_check check(tier in ('guest','free','starter','pro','advanced'));
alter table public.ai_budget_periods add constraint ai_budget_periods_check1 check(
  (tier in ('guest','free') and anchor_day is null and anchor_time is null)
  or (tier in ('starter','pro','advanced') and ends_at is not null and anchor_day is not null and anchor_time is not null));
alter table public.ai_entitlement_events drop constraint ai_entitlement_events_tier_check;
alter table public.ai_entitlement_events add constraint ai_entitlement_events_tier_check check(tier in ('guest','free','starter','pro','advanced'));

alter table public.billing_product_catalog drop constraint billing_product_catalog_slot_check;
alter table public.billing_product_catalog add constraint billing_product_catalog_slot_check
 check(slot in ('starter_monthly','pro_monthly','advanced_monthly','advanced_first_month_promo'));
alter table public.billing_product_catalog drop constraint billing_catalog_slot_money;
alter table public.billing_product_catalog add constraint billing_catalog_slot_money check (
  (slot='starter_monthly' and net_amount_cents=2900 and price_id is not null and discount_id is null) or
  (slot='pro_monthly' and net_amount_cents=4900 and price_id is not null and discount_id is null) or
  (slot='advanced_monthly' and net_amount_cents=9900 and price_id is not null and discount_id is null) or
  (slot='advanced_first_month_promo' and net_amount_cents=3900 and price_id is null and discount_id is not null));

insert into public.ai_budget_policies(version,tier,grant_units,interval_kind,effective_at)
values ('billing-v2-starter','starter',450000000,'subscription_month','1970-01-01');
insert into public.ai_budget_rates(policy_id,provider,model,usage_kind,rate_nano_usd_per_million)
select target.id,rate.provider,rate.model,rate.usage_kind,rate.rate_nano_usd_per_million
from public.ai_budget_policies target cross join lateral (
 select distinct on (r.provider,r.model,r.usage_kind) r.* from public.ai_budget_rates r
 join public.ai_budget_policies source on source.id=r.policy_id
 order by r.provider,r.model,r.usage_kind,source.effective_at desc,source.created_at desc
) rate where target.version='billing-v2-starter';
insert into public.ai_budget_action_envelopes(policy_id,action,stage,mandatory,max_units)
select target.id,e.action,e.stage,e.mandatory,e.max_units from public.ai_budget_policies target
cross join lateral (
 select distinct on (a.action,a.stage) a.* from public.ai_budget_action_envelopes a
 join public.ai_budget_policies source on source.id=a.policy_id
 order by a.action,a.stage,source.effective_at desc,source.created_at desc
) e where target.version='billing-v2-starter';

create function private.billing_monthly_units(p_tier text,p_resource text) returns bigint
language sql immutable set search_path='' as $fn_billing_monthly_units$
 select case p_resource
  when 'ai' then case p_tier when 'starter' then 450 when 'pro' then 900 when 'advanced' then 2000 end
  when 'publishing' then case p_tier when 'starter' then 250 when 'pro' then 500 when 'advanced' then 800 end
  when 'api_reply' then case p_tier when 'starter' then 250 when 'pro' then 500 when 'advanced' then 800 end
 end::bigint
$fn_billing_monthly_units$;
alter function private.billing_monthly_units(text,text) owner to postgres;
revoke all on function private.billing_monthly_units(text,text) from public,anon,authenticated,service_role;

create or replace function public.billing_register_catalog_slot(p_slot text,p_product_id text,p_price_id text,p_discount_id text)
returns setof public.billing_product_catalog
language plpgsql security definer set search_path='' as $fn_register_catalog$
declare stored public.billing_product_catalog; pinned_net bigint;
begin
 perform pg_advisory_xact_lock(hashtextextended('billing_product_catalog',0));
 pinned_net:=case p_slot when 'starter_monthly' then 2900 when 'pro_monthly' then 4900 when 'advanced_monthly' then 9900
  when 'advanced_first_month_promo' then 3900 else null end;
 if pinned_net is null or coalesce(btrim(p_product_id),'')='' or
  (p_slot='advanced_first_month_promo' and (p_price_id is not null or coalesce(btrim(p_discount_id),'')='')) or
  (p_slot<>'advanced_first_month_promo' and (p_discount_id is not null or coalesce(btrim(p_price_id),'')=''))
 then raise exception 'catalog_conflict'; end if;
 select * into stored from public.billing_product_catalog where slot=p_slot order by generation desc limit 1;
 if not found then
  insert into public.billing_product_catalog(slot,generation,product_id,price_id,discount_id,net_amount_cents)
   values(p_slot,1,p_product_id,p_price_id,p_discount_id,pinned_net) on conflict do nothing;
  select * into stored from public.billing_product_catalog where slot=p_slot order by generation desc limit 1;
 end if;
 if stored.product_id is distinct from p_product_id or stored.price_id is distinct from p_price_id
  or stored.discount_id is distinct from p_discount_id or stored.currency<>'usd' or stored.net_amount_cents<>pinned_net
 then raise exception 'catalog_conflict'; end if;
 return next stored;
end $fn_register_catalog$;

create or replace function public.billing_record_paid_order(p_owner uuid,p_order_id text,p_delivery_id text,p_customer_id text,
 p_checkout_id text,p_product_id text,p_discount_id text,p_billing_reason text,p_subtotal_cents bigint,p_discount_cents bigint,
 p_net_cents bigint,p_tax_cents bigint,p_total_cents bigint,p_order_created_at timestamptz,p_subscription_id text,
 p_period_start timestamptz,p_period_end timestamptz,p_old_price_id text,p_new_price_id text,
 p_upgrade_credit_cents bigint,p_upgrade_charge_cents bigint) returns jsonb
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
 elsif p_old_price_id is not null or p_new_price_id is not null or p_upgrade_credit_cents is not null or p_upgrade_charge_cents is not null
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
   else
    select * into catalog from public.billing_product_catalog where product_id=p_product_id
     and net_amount_cents=p_net_cents and discount_id is not distinct from p_discount_id
     order by generation desc limit 1;
    if not found then raise exception 'product_unmapped'; end if;
    if catalog.slot='advanced_first_month_promo' then
     if p_billing_reason<>'subscription_create' then raise exception 'evidence_mismatch'; end if;
     select * into root from public.billing_pro_promo_claims where owner_id=p_owner for update;
     select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and checkout_id=p_checkout_id for update;
     if root.owner_id is null or root.consumed_at is not null or attempt.state<>'bound' or attempt.attempt_id is null
      or attempt.customer_id is distinct from p_customer_id or attempt.product_id is distinct from p_product_id
      or attempt.discount_id is distinct from p_discount_id then raise exception 'reconciliation_required'; end if;
     is_promo:=true;
    end if;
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
  select * into catalog from public.billing_product_catalog where product_id=p_proof->>'productId'
   and currency=p_proof->>'currency' and net_amount_cents=(p_proof->>'netAmountCents')::bigint
   and discount_id is not distinct from p_proof->>'discountId' order by generation desc limit 1;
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
 funded_rank integer; target_rank integer; funded_tier text; target_tier text;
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
 if effective is distinct from (p_input->>'effectiveAt')::timestamptz or effective is distinct from (e.facts->>'createdAt')::timestamptz
  or e.facts->>'billingReason'<>'subscription_update' or e.facts->>'discountId' is not null
  or (e.facts->>'discountAmountCents')::bigint<>0
  or (e.facts->'period'->>'startsAt')::timestamptz is distinct from base.starts_at
  or (e.facts->'period'->>'endsAt')::timestamptz is distinct from base.ends_at
  or e.facts->'period'->>'subscriptionId' is distinct from base.subscription_id
  or effective>clock_timestamp() or effective<base.starts_at or effective>base.ends_at
 then raise exception 'evidence_mismatch'; end if;
 fraction:=greatest(0,least(1,extract(epoch from base.ends_at-effective)/extract(epoch from base.ends_at-base.starts_at)));
 expected_credit:=private.billing_payment_round_even(old_mapping.net_amount_cents*fraction);
 expected_charge:=private.billing_payment_round_even(mapping.net_amount_cents*fraction);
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

create or replace function private.billing_effective_entitlement(p_owner uuid,p_clock timestamptz) returns jsonb
language plpgsql stable security definer set search_path='' as $fn_effective_entitlement$
declare g public.ai_budget_periods; legacy public.ai_accounting_evidence; billing public.billing_account; ids jsonb;
begin
 select * into billing from public.billing_account where owner_id=p_owner;
 if not found then raise exception 'account_not_found'; end if;
 select * into g from public.ai_budget_periods where account_id=p_owner and source_kind in ('paid_base','paid_delta')
  and status='active' and retired_at is null and revoked_at is null and starts_at<=p_clock and ends_at>p_clock
  order by case tier when 'advanced' then 0 when 'pro' then 1 else 2 end,starts_at desc,id limit 1;
 if found then
  select jsonb_agg(id order by id) into ids from public.ai_budget_periods where account_id=p_owner
   and subscription_id=g.subscription_id and starts_at=g.starts_at and source_kind in ('paid_base','paid_delta') and revoked_at is null;
  return jsonb_build_object('tier',g.tier,'paidAccess',true,'source','user_paid_v2','startsAt',g.starts_at,'endsAt',g.ends_at,
   'grantIds',ids,'legacyProof',null,'activation','active','reconciliationId',null,'autoRenew',not billing.cancel_at_period_end,'nextTier',null);
 end if;
 select * into legacy from public.ai_accounting_evidence where account_id=p_owner and kind='legacy_paid'
  and (facts->'originalPeriod'->>'startsAt')::timestamptz<=p_clock and (facts->'originalPeriod'->>'endsAt')::timestamptz>p_clock
  and not exists(select 1 from public.ai_paid_revocations where account_id=p_owner and order_id=ai_accounting_evidence.facts->>'orderId')
  and exists(select 1 from public.ai_billing_release_members where account_id=p_owner and legacy_proof_ref=ai_accounting_evidence.ref)
  order by ref limit 1;
 if found then return jsonb_build_object('tier','pro','paidAccess',true,'source','legacy_paid_period',
  'startsAt',legacy.facts->'originalPeriod'->>'startsAt','endsAt',legacy.facts->'originalPeriod'->>'endsAt',
  'grantIds','[]'::jsonb,'legacyProof',legacy.facts||jsonb_build_object('evidenceRef',legacy.ref),
  'activation','active','reconciliationId',null,'autoRenew',not billing.cancel_at_period_end,'nextTier',null); end if;
 return jsonb_build_object('tier','free','paidAccess',false,'source','none','startsAt',null,'endsAt',null,'grantIds','[]'::jsonb,
  'legacyProof',null,'activation',case when exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
   and (facts->'period'->>'endsAt')::timestamptz>clock_timestamp()
   and not exists(select 1 from public.ai_paid_revocations where account_id=p_owner and order_id=ai_accounting_evidence.facts->>'orderId'))
   then 'paid_activation_pending' else 'none' end,'reconciliationId',null,'autoRenew',false,'nextTier',null);
end $fn_effective_entitlement$;

create or replace function public.billing_read_snapshot(p_owner uuid) returns jsonb
language plpgsql security definer set search_path='' as $fn_read_snapshot$
declare n timestamptz; entitlement jsonb; resources jsonb:='{}'; selected_resource text; balance jsonb; hold public.ai_paid_refund_holds;
begin
 perform private.billing_lock_owner(p_owner);
 perform private.billing_close_never_started_ai_locked(p_owner);
 n:=clock_timestamp();
 entitlement:=private.billing_effective_entitlement(p_owner,n);
 foreach selected_resource in array array['ai','publishing','api_reply'] loop
  if selected_resource<>'ai' and entitlement->>'source'='legacy_paid_period' then
   balance:=jsonb_build_object('kind','legacy_unmetered','available',null,'quotaReserved',null,'originalPeriodEnd',entitlement->>'endsAt',
    'evidenceRef',entitlement->'legacyProof'->>'evidenceRef');
  else
   select jsonb_build_object('kind','metered',
    'availableUnits',coalesce(sum(case when private.billing_live(g,n) then private.ai_period_available(g) else 0 end),0)::text,
    'reservedUnits',coalesce(sum(g.reserved_units),0)::text,
    'spentUnits',coalesce(sum(case when private.billing_source_current(g,n) then g.spent_units else 0 end),0)::text,
    'allocations',coalesce(jsonb_agg(jsonb_build_object('grantId',g.id,'periodId',g.id,'resource',g.resource,
      'bucket',case when g.tier in ('starter','pro','advanced') then 'paid_monthly' else 'free_lifetime' end,
      'units',case when private.billing_source_current(g,n) then
        (g.grant_units::numeric+g.bonus_units-g.expired_units)::text else g.reserved_units::text end) order by g.id),'[]'::jsonb)) into balance
    from public.ai_budget_periods g where g.account_id=p_owner and g.resource=selected_resource
      and (private.billing_source_current(g,n) or g.reserved_units>0);
  end if;
  resources:=resources||jsonb_build_object(selected_resource,balance);
 end loop;
 select * into hold from public.ai_paid_refund_holds where account_id=p_owner and state in ('held','unknown') order by hold_id limit 1;
 return jsonb_build_object('asOf',n,'revision',private.billing_revision(p_owner),'entitlement',entitlement,
  'monthlyRefreshAt',entitlement->>'endsAt','resources',resources,'refundHold',
  case when hold.hold_id is not null then jsonb_build_object('holdId',hold.hold_id,'state',hold.state) end);
end $fn_read_snapshot$;

create or replace function private.billing_request_result(p_request public.ai_credit_requests,p_disposition text) returns jsonb
language sql stable security definer set search_path='' as $fn_request_result$
 select jsonb_build_object('disposition',p_disposition,'requestId',p_request.request_id,'status',case when p_request.status='incident' then 'unknown' else p_request.status end,
 'allocations',coalesce((select jsonb_agg(jsonb_build_object('grantId',g.id,'periodId',g.id,'resource',g.resource,
  'bucket',case when g.tier in ('starter','pro','advanced') then 'paid_monthly' else 'free_lifetime' end,'units',a.units::text) order by g.id)
  from public.ai_resource_allocations a join public.ai_budget_periods g on g.id=a.grant_id where a.request_record_id=p_request.id),
  (select jsonb_build_array(jsonb_build_object('grantId',source.id,'periodId',source.id,'resource',source.resource,
    'bucket',case when source.tier in ('starter','pro','advanced') then 'paid_monthly' else 'free_lifetime' end,'units',p_request.reserved_units::text))
   from public.ai_budget_periods source where source.id=p_request.period_id and p_request.funding_kind='user_metered' and p_request.quote is null),'[]'::jsonb),
 'chargedUnits',p_request.charged_units::text,
 'releasedUnits',(case when p_request.funding_kind='user_metered' and p_request.quote is null and p_request.status in ('finalized','released')
   then p_request.reserved_units-p_request.charged_units else p_request.released_units end)::text,'resultRef',p_request.result_ref,
 'snapshotRevision',case when p_request.funding_kind='postmine_sponsored' then null else private.billing_revision(p_request.account_id) end,
 'sponsor',case when p_request.funding_kind='postmine_sponsored' then p_request.sponsor_binding||jsonb_build_object(
  'requestRecordId',p_request.id,'storageFingerprint',p_request.storage_fingerprint,'modelFingerprint',p_request.model_fingerprint,
  'requestStartId',p_request.router_start_id,'startedAt',p_request.router_started_at,'dispatchClosed',p_request.dispatch_closed,
  'neverStartedEvidenceRef',p_request.never_started_evidence_ref) end);
$fn_request_result$;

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
  or q->>'actionId' not in ('post_generate','reply_generate','ai_text_edit')
  or (q->>'actionId'='post_generate' and cost<>3000000)
  or (q->>'actionId'='reply_generate' and cost<>2000000)
  or (q->>'actionId'='ai_text_edit' and cost not in (1000000,2000000,3000000)))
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
  order by case when source.tier in ('starter','pro','advanced') then 0 else 1 end,source.starts_at,source.id limit 1;
 insert into public.ai_credit_requests(account_id,request_id,period_id,policy_id,action,resource,reserved_units,lease_expires_at,quote,dispatch_evidence_ref)
  values(p_owner,p_input->>'requestId',first_source,policy,q->>'actionId',selected_resource,cost,(p_input->>'leaseExpiresAt')::timestamptz,q,p_input->>'dispatchEvidenceRef') returning * into r;
 remaining:=cost;
 for g in select source.* from public.ai_budget_periods source where source.account_id=p_owner and source.resource=selected_resource
  and private.billing_live(source,n) order by case when source.tier in ('starter','pro','advanced') then 0 else 1 end,source.starts_at,source.id loop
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

create or replace function private.billing_free_launch_init(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $fn_free_launch_init$
declare rel public.ai_billing_releases; member public.ai_billing_release_members; proof public.ai_accounting_evidence;
 exit_proof public.ai_accounting_evidence; paid_proof public.ai_accounting_evidence; mapping public.ai_accounting_evidence;
 g public.ai_budget_periods; ids uuid[]:='{}'; resource text; n timestamptz; available bigint;
 transition jsonb:=p_input->'transitionRef';
begin
 if p_input->>'initializerKind' is distinct from 'billing_v2_free_launch'
  or btrim(coalesce(p_input->>'cohortRef',''))='' then raise exception 'cohort_mismatch'; end if;
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 if exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='permanent_starter')
  then raise exception 'cohort_mismatch'; end if;
 select * into member from public.ai_billing_release_members where account_id=p_owner and release_ref=p_input->>'cohortRef' for key share;
 if not found then return jsonb_build_object('disposition','cohort_mismatch','grantIds','[]'::jsonb,'ownerNamespaceOpenedAt',null,'snapshotRevision',null); end if;
 select * into rel from public.ai_billing_releases where ref=member.release_ref for update;
 if rel.ref is null then raise exception 'release_not_approved'; end if;
 select array_agg(source.id order by source.resource) into ids from public.ai_budget_periods source where source.account_id=p_owner and source.source_kind='billing_v2_free_launch';
 if ids is not null then return private.billing_grant_result(p_owner,ids,'replay') || jsonb_build_object('ownerNamespaceOpenedAt',(select opened_at from public.ai_mission_namespaces where account_id=p_owner)); end if;
 if rel.state not in ('approved','executing') then raise exception 'release_not_approved'; end if;
 n:=clock_timestamp();
 if member.classification='deferred_legacy_paid' then
  proof:=private.billing_evidence(p_owner,member.legacy_proof_ref,'legacy_paid');
  if transition='"release_activation"'::jsonb then
   return jsonb_build_object('disposition','excluded_paid','grantIds','[]'::jsonb,'ownerNamespaceOpenedAt',null,'snapshotRevision',null);
  end if;
  if transition->>'kind'='mapped_renewal' then
   paid_proof:=private.billing_paid_proof(p_owner,transition->'paidOrder');
   mapping:=private.billing_evidence(p_owner,transition->>'mappingRef','product_mapping');
   perform private.billing_match_legacy_renewal(paid_proof,proof,mapping);
   select * into exit_proof from public.ai_accounting_evidence where account_id=p_owner and kind='legacy_exit'
    and facts->>'kind'='mapped_renewal' and facts->>'originalProofRef'=transition->>'originalProofRef'
    and facts->>'mappingRef'=mapping.ref and facts->>'orderId'=paid_proof.facts->>'orderId' order by ref limit 1 for key share;
   if not found then raise exception 'legacy_exit_pending'; end if;
  elsif transition->>'kind'='confirmed_lapse' then
   exit_proof:=private.billing_evidence(p_owner,transition->>'evidenceRef','legacy_exit');
   if not (transition ?& array['originalProofRef','subscriptionId','endedAt','providerObservedAt'])
    or exists(select 1 from jsonb_each(transition-'evidenceRef') field
      where exit_proof.facts->field.key is distinct from field.value) then raise exception 'evidence_mismatch'; end if;
  else raise exception 'evidence_mismatch'; end if;
  if exit_proof.facts->>'originalProofRef' is distinct from proof.ref
   or exit_proof.facts->>'subscriptionId' is distinct from proof.facts->>'subscriptionId'
   or exit_proof.facts->>'endedAt' is null or proof.facts->'originalPeriod'->>'endsAt' is null
   or (exit_proof.facts->>'endedAt')::timestamptz<(proof.facts->'originalPeriod'->>'endsAt')::timestamptz
   or (exit_proof.facts->>'endedAt')::timestamptz>n then raise exception 'legacy_exit_pending'; end if;
  if exit_proof.facts->>'kind'='confirmed_lapse' and (
   exit_proof.facts->>'providerObservedAt' is null
   or (exit_proof.facts->>'providerObservedAt')::timestamptz<(exit_proof.facts->>'endedAt')::timestamptz
   or (exit_proof.facts->>'providerObservedAt')::timestamptz>n)
   then raise exception 'legacy_exit_pending'; end if;
  if exit_proof.facts->>'kind' not in ('mapped_renewal','confirmed_lapse') then raise exception 'evidence_mismatch'; end if;
 elsif transition is distinct from '"release_activation"'::jsonb then raise exception 'evidence_mismatch'; end if;
 if member.classification='immediate_free' and exists(select 1 from public.ai_budget_periods where account_id=p_owner
   and tier in ('starter','pro','advanced') and private.billing_live(ai_budget_periods,n)) then raise exception 'cohort_mismatch'; end if;
 for g in select * from public.ai_budget_periods where account_id=p_owner and retired_at is null and source_kind='historical' order by id loop
  available:=private.ai_period_available(g);
  update public.ai_budget_periods set retired_at=n,expired_units=private.ai_checked_add(expired_units,available) where id=g.id;
  if available>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
   values(p_owner,g.id,g.policy_id,'expire',available,'launch-retire:'||g.id,'billing_v2_free_launch'); end if;
 end loop;
 ids:='{}';
 foreach resource in array array['ai','publishing','api_reply'] loop
  ids:=array_append(ids,private.billing_grant(p_owner,resource,'billing_v2_free_launch','billing_v2_free_launch:'||resource,
   case resource when 'ai' then 50000000 else 60000000 end,'free',rel.ref,n));
 end loop;
 if exists(select 1 from public.ai_mission_namespaces where account_id=p_owner) then raise exception 'cohort_mismatch'; end if;
 insert into public.ai_mission_namespaces(account_id,epoch,opened_at,launch_at,authority_ref)
 values(p_owner,'billing_v2_launch',n,rel.mission_launch_at,rel.ref);
 return private.billing_grant_result(p_owner,ids,'applied') || jsonb_build_object('ownerNamespaceOpenedAt',n);
end $fn_free_launch_init$;

create or replace function private.ai_credit_operator_preview(p_operation text,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $fn_operator_preview$
declare g public.ai_budget_periods; projected public.ai_budget_periods; r public.ai_credit_requests;
 e public.ai_accounting_evidence; candidate jsonb; ids uuid[]:='{}'; targets uuid[]:='{}';
 before_rows jsonb:='[]'; after_rows jsonb:='[]'; candidates jsonb:='[]'; details jsonb:='{}';
 units bigint; delta numeric:=0; charged bigint; released bigint; n timestamptz:=clock_timestamp();
 selected_resource text:=p_payload->>'resource'; account uuid; target_id uuid; result jsonb; evidence_count integer;
begin
 if p_operation is null or p_operation not in ('grant-account','grant-tier','negative-adjustment','reconcile')
  or jsonb_typeof(p_payload) is distinct from 'object' then raise exception 'ai_credit_invalid_operation'; end if;
 if p_operation='reconcile' then
  if nullif(p_payload->>'requestId','') is not null and nullif(p_payload->>'accountId','') is null
   then raise exception 'ai_credit_reconciliation_account_required'; end if;
  if nullif(p_payload->>'requestId','') is not null and not exists(select 1 from public.ai_credit_requests request
    where request.account_id=(p_payload->>'accountId')::uuid and request.request_id=p_payload->>'requestId')
   then raise exception 'request_not_found'; end if;
  for r in select * from public.ai_credit_requests request
   where (nullif(p_payload->>'accountId','') is null or request.account_id=(p_payload->>'accountId')::uuid)
    and (nullif(p_payload->>'requestId','') is null or request.request_id=p_payload->>'requestId')
    and request.status in ('reserved','unknown') order by request.account_id,request.id loop
   perform private.billing_refuse_sponsor(r.account_id,r.request_id);
   select count(*) into evidence_count from public.ai_accounting_evidence proof
    where proof.account_id=r.account_id and proof.kind in ('result','no_send')
     and proof.facts->>'requestRecordId'=r.id::text;
   if evidence_count>1 then raise exception 'evidence_mismatch'; end if;
   select * into e from public.ai_accounting_evidence proof
    where proof.account_id=r.account_id and proof.kind in ('result','no_send')
     and proof.facts->>'requestRecordId'=r.id::text;
   candidate:=jsonb_build_object('accountId',r.account_id,'requestId',r.request_id,
    'requestRecordId',r.id,'evidenceRef',e.ref,
    'disposition',case when e.kind='result' then 'finalize' when e.kind='no_send' then 'release' else 'pending' end,
    'chargeUnits',case when e.kind='result' then r.reserved_units::text else '0' end,
    'binding',jsonb_build_array(r.status,r.funding_kind,r.resource,r.quote,r.router_start_id,r.dispatch_closed,r.result_ref));
   candidates:=candidates||jsonb_build_array(candidate);
   select coalesce(array_agg(a.grant_id order by a.grant_id),'{}'::uuid[]) into targets
    from public.ai_resource_allocations a where a.request_record_id=r.id;
   if cardinality(targets)=0 and r.funding_kind='user_metered' then targets:=array[r.period_id]; end if;
   ids:=ids||targets;
  end loop;
  select coalesce(array_agg(distinct id order by id),'{}'::uuid[]) into ids from unnest(ids) id;
  for g in select * from public.ai_budget_periods source where source.id=any(ids) order by source.id loop
   projected:=g;
   select coalesce(sum(allocation.units) filter(where c->>'disposition'='finalize'),0)::bigint,
     coalesce(sum(allocation.units) filter(where c->>'disposition'='release'),0)::bigint into charged,released
    from jsonb_array_elements(candidates) c
    join public.ai_credit_requests request on request.id=(c->>'requestRecordId')::uuid
    cross join lateral (
      select a.units from public.ai_resource_allocations a where a.request_record_id=request.id and a.grant_id=g.id
      union all select request.reserved_units where request.period_id=g.id
       and not exists(select 1 from public.ai_resource_allocations a where a.request_record_id=request.id)
    ) allocation;
   projected.reserved_units:=g.reserved_units-charged-released;
   projected.spent_units:=private.ai_checked_add(g.spent_units,charged);
   if not private.billing_live(g,n) then projected.expired_units:=private.ai_checked_add(g.expired_units,released); end if;
   if projected.reserved_units<0 then raise exception 'reconciliation_required'; end if;
   before_rows:=before_rows||jsonb_build_array(private.ai_operator_period_json(g));
   after_rows:=after_rows||jsonb_build_array(private.ai_operator_period_json(projected));
  end loop;
  details:=jsonb_build_object('candidates',candidates);
 else
  if coalesce(selected_resource,'') not in ('ai','publishing','api_reply')
   or coalesce(p_payload->>'units','') !~ '^[1-9][0-9]*$' then raise exception 'invalid_units'; end if;
  units:=(p_payload->>'units')::bigint;
  if p_operation='grant-tier' then
   if coalesce(p_payload->>'tier','') not in ('guest','free','starter','pro','advanced') then raise exception 'policy_unresolved'; end if;
   select coalesce(array_agg(chosen.id order by chosen.id),'{}'::uuid[]) into ids from (
    select distinct on (source.account_id) source.id from public.ai_budget_periods source
     where source.tier=p_payload->>'tier' and source.resource=selected_resource and private.billing_live(source,n)
     order by source.account_id,source.starts_at desc,source.id
   ) chosen;
  else
   account:=(p_payload->>'accountId')::uuid;
   select source.id into target_id from public.ai_budget_periods source
    where source.account_id=account and source.resource=selected_resource and private.billing_live(source,n)
    order by case when source.tier in ('starter','pro','advanced') then 0 else 1 end,source.starts_at desc,source.id limit 1;
   if not found then raise exception 'ai_credit_active_period_not_found'; end if;
   ids:=array[target_id];
  end if;
  for g in select * from public.ai_budget_periods source where source.id=any(ids) order by source.id loop
   projected:=g;
   if p_operation='negative-adjustment' then
    if private.ai_period_available(g)<units then raise exception 'insufficient_balance'; end if;
    projected.expired_units:=private.ai_checked_add(g.expired_units,units); delta:=delta-units;
   else
    projected.bonus_units:=private.ai_checked_add(g.bonus_units,units); delta:=delta+units;
   end if;
   before_rows:=before_rows||jsonb_build_array(private.ai_operator_period_json(g));
   after_rows:=after_rows||jsonb_build_array(private.ai_operator_period_json(projected));
  end loop;
  details:=jsonb_build_object('resource',selected_resource);
 end if;
 if delta>9223372036854775807::numeric or delta<(-9223372036854775808)::numeric then raise exception 'overflow'; end if;
 result:=jsonb_build_object('outcome','preview','operation',p_operation,'actionId',null,'deltaUnits',delta::bigint::text,
  'affectedPeriodIds',to_jsonb(ids),'affectedCount',cardinality(ids),'before',before_rows,'after',after_rows,'details',details);
 return result||jsonb_build_object('previewToken',encode(sha256(convert_to(
  jsonb_build_object('operation',p_operation,'input',p_payload,'plan',result)::text,'UTF8')),'hex'));
end $fn_operator_preview$;

create or replace function public.ai_credit_operator_inspect(p_account_id uuid,p_tier text)
returns jsonb language plpgsql security definer set search_path='' as $fn_operator_inspect$
declare response jsonb;
begin
 if (p_account_id is null)=(p_tier is null) then raise exception 'ai_credit_inspection_scope_required'; end if;
 if p_tier is not null and p_tier not in ('guest','free','starter','pro','advanced') then raise exception 'policy_unresolved'; end if;
 select jsonb_build_object('scope',jsonb_build_object('accountId',p_account_id,'tier',p_tier),
  'policies',coalesce((select jsonb_agg(jsonb_build_object('id',policy.id,'version',policy.version,'tier',policy.tier,
    'grantUnits',policy.grant_units::text,'intervalKind',policy.interval_kind,'effectiveAt',policy.effective_at) order by policy.effective_at,policy.id)
    from public.ai_budget_policies policy where p_tier is null or policy.tier=p_tier),'[]'::jsonb),
  'periods',coalesce((select jsonb_agg(private.ai_operator_period_json(source) order by source.account_id,source.id)
    from public.ai_budget_periods source where (p_account_id is null or source.account_id=p_account_id)
     and (p_tier is null or source.tier=p_tier)),'[]'::jsonb),
  'requests',coalesce((select jsonb_agg(jsonb_build_object('requestId',request.request_id,'periodId',request.period_id,
    'resource',request.resource,'fundingKind',request.funding_kind,'status',request.status,
    'reservedUnits',request.reserved_units::text,'chargedUnits',request.charged_units::text,
    'leaseExpiresAt',request.lease_expires_at,'terminalReason',request.terminal_reason) order by request.account_id,request.id)
    from public.ai_credit_requests request where (p_account_id is null or request.account_id=p_account_id)
     and (p_tier is null or exists(select 1 from public.ai_budget_periods source where source.id=request.period_id and source.tier=p_tier))),'[]'::jsonb),
  'requestBuckets',private.ai_operator_request_buckets(p_account_id,p_tier),
  'capped',(select jsonb_build_object('count',count(*),
    'absorbedUnits',coalesce(sum((incident.details->>'absorbedUnits')::numeric),0)::text)
    from public.ai_reconciliation_incidents incident
    join public.ai_credit_requests request on request.id=incident.request_record_id
    join public.ai_budget_periods source on source.id=request.period_id
    where incident.reason='charge_exceeds_reserve' and incident.status='resolved'
      and request.status='finalized' and request.terminal_reason='charge_capped'
      and (p_account_id is null or incident.account_id=p_account_id)
      and (p_tier is null or source.tier=p_tier)),
  'incidents',coalesce((select jsonb_agg(to_jsonb(incident) order by incident.id) from public.ai_reconciliation_incidents incident
    where (p_account_id is null or incident.account_id=p_account_id) and (p_tier is null or exists(
      select 1 from public.ai_credit_requests request join public.ai_budget_periods source on source.id=request.period_id
       where request.id=incident.request_record_id and source.tier=p_tier))),'[]'::jsonb),
  'operatorActions',coalesce((select jsonb_agg(to_jsonb(action) order by action.created_at,action.id)
    from public.ai_credit_operator_actions action where (p_account_id is null or action.input->>'accountId'=p_account_id::text
      or exists(select 1 from jsonb_array_elements(action.result->'before') source where source->>'accountId'=p_account_id::text))
     and (p_tier is null or action.input->>'tier'=p_tier
      or exists(select 1 from jsonb_array_elements(action.result->'before') source where source->>'tier'=p_tier))),'[]'::jsonb)) into response;
 return response;
end $fn_operator_inspect$;

commit;
