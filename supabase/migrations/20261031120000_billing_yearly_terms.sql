
create table public.billing_yearly_terms (
 subscription_id text not null check(btrim(subscription_id)<>''),
 owner_id uuid not null references auth.users(id) on delete cascade,
 term_start timestamptz not null,
 term_end timestamptz not null,
 base_order_id text not null check(btrim(base_order_id)<>''),
 base_tier text not null check(base_tier in ('starter','pro','advanced','ultra_4k','ultra_10k','ultra_20k','ultra_50k','ultra_100k')),
 primary key(subscription_id,term_start),
 check(term_end>term_start)
);
alter table public.billing_yearly_terms owner to postgres;
alter table public.billing_yearly_terms enable row level security;
revoke all on table public.billing_yearly_terms from public,anon,authenticated,service_role;
grant select on table public.billing_yearly_terms to service_role;
create index billing_yearly_terms_owner_end on public.billing_yearly_terms(owner_id,term_end);

create table public.billing_notices (
 subscription_id text not null check(btrim(subscription_id)<>''),
 owner_id uuid not null references auth.users(id) on delete cascade,
 kind text not null check(kind in ('yearly_renewal','annual_monthly')),
 due_at timestamptz not null,
 sent_at timestamptz,
 primary key(subscription_id,kind,due_at)
);
alter table public.billing_notices owner to postgres;
alter table public.billing_notices enable row level security;
revoke all on table public.billing_notices from public,anon,authenticated,service_role;
grant select,insert,update on table public.billing_notices to service_role;

create or replace function private.billing_term_slice(p_term_start timestamptz,p_k integer) returns timestamptz
language sql immutable security definer set search_path='' as $fn_term_slice$
 select (p_term_start at time zone 'UTC' + make_interval(months => p_k)) at time zone 'UTC'
$fn_term_slice$;
revoke all on function private.billing_term_slice(timestamptz,integer) from public,anon,authenticated,service_role;

create or replace function private.billing_apply_yearly_term(p_owner uuid,p_proof jsonb) returns jsonb
language plpgsql security definer set search_path='' as $fn_apply_yearly_term$
declare e public.ai_accounting_evidence; g public.ai_budget_periods; term public.billing_yearly_terms;
 catalog public.billing_product_catalog; target_tier text; ids uuid[]:='{}'; resource text; n timestamptz;
 t0 timestamptz; t12 timestamptz; sub text; order_ref text; amount bigint; slice_start timestamptz; slice_end timestamptz;
 replay boolean; k integer;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 e:=private.billing_paid_proof(p_owner,p_proof);
 if p_proof->>'billingReason' not in ('subscription_create','subscription_cycle') then raise exception 'evidence_mismatch'; end if;
 select * into catalog from public.billing_product_catalog where product_id=p_proof->>'productId' and right(slot,7)='_yearly'
  and currency=p_proof->>'currency' and net_amount_cents=(p_proof->>'subtotalAmountCents')::bigint
  order by generation desc limit 1;
 if not found then raise exception 'product_unmapped'; end if;
 target_tier:=private.billing_slot_tier(catalog.slot);
 if target_tier is null then raise exception 'product_unmapped'; end if;
 t0:=(p_proof->'period'->>'startsAt')::timestamptz; t12:=(p_proof->'period'->>'endsAt')::timestamptz;
 sub:=p_proof->'period'->>'subscriptionId'; order_ref:=p_proof->>'orderId'; n:=clock_timestamp();
 if t0>n or t12<=t0 then raise exception 'invalid_period'; end if;
 if exists(select 1 from public.ai_budget_periods where account_id=p_owner and subscription_id=sub
  and refund_hold_id is not null) then raise exception 'refund_hold'; end if;
 select * into term from public.billing_yearly_terms where subscription_id=sub and term_start=t0;
 replay:=found;
 if replay and (term.owner_id<>p_owner or term.term_end<>t12 or term.base_order_id<>order_ref or term.base_tier<>target_tier)
 then raise exception 'idempotency_conflict'; end if;
 if not replay then
  for g in select * from public.ai_budget_periods where account_id=p_owner and source_kind in ('paid_base','paid_delta')
   and retired_at is null and starts_at<t0 order by id loop
   amount:=private.ai_period_available(g);
   update public.ai_budget_periods set retired_at=n,expired_units=private.ai_checked_add(expired_units,amount) where id=g.id;
   if amount>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
    values(p_owner,g.id,g.policy_id,'expire',amount,'renew-retire:'||g.id,'monthly_replacement'); end if;
  end loop;
  insert into public.billing_yearly_terms(subscription_id,owner_id,term_start,term_end,base_order_id,base_tier)
   values(sub,p_owner,t0,t12,order_ref,target_tier);
 end if;
 for k in 0..11 loop
  slice_start:=private.billing_term_slice(t0,k);
  slice_end:=case when k=11 then t12 else private.billing_term_slice(t0,k+1) end;
  foreach resource in array array['ai','publishing','api_reply'] loop
   amount:=private.billing_monthly_units(target_tier,resource)*1000000;
   ids:=array_append(ids,private.billing_grant(p_owner,resource,'paid_base','paid:'||sub||':'||slice_start::text||':'||resource,
    amount,target_tier,e.ref,slice_start,slice_end,sub,order_ref));
  end loop;
 end loop;
 return private.billing_grant_result(p_owner,ids,case when replay then 'replay' else 'applied' end);
end $fn_apply_yearly_term$;
alter function private.billing_apply_yearly_term(uuid,jsonb) owner to postgres;
revoke all on function private.billing_apply_yearly_term(uuid,jsonb) from public,anon,authenticated,service_role;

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

create or replace function public.billing_apply_upgrade_delta(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $fn_apply_upgrade_delta$
declare e public.ai_accounting_evidence; mapping public.billing_product_catalog; old_mapping public.billing_product_catalog;
 base public.ai_budget_periods; g public.ai_budget_periods; selected_resource text; ids uuid[]:='{}';
 amount bigint; fraction numeric; effective timestamptz; replay boolean; expected_credit bigint; expected_charge bigint;
 funded_rank integer; target_rank integer; funded_tier text; target_tier text; retained jsonb;
 previous_tier text; old_units bigint;
 term public.billing_yearly_terms; slice_start timestamptz; slice_end timestamptz; k integer; is_current boolean; units_delta bigint;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 e:=private.billing_paid_proof(p_owner,p_input->'proof');
 select * into base from public.ai_budget_periods where account_id=p_owner and id=(p_input->>'baseGrantId')::uuid
  and source_kind='paid_base' and resource='ai';
 if not found then raise exception 'evidence_unavailable'; end if;
 select * into term from public.billing_yearly_terms where owner_id=p_owner and subscription_id=base.subscription_id
  and term_start<=base.starts_at and term_end>base.starts_at;
 if found then
  effective:=(e.facts->>'effectiveAt')::timestamptz;
  select exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='paid_delta'
   and order_id=e.facts->>'orderId') into replay;
  if replay then
   select array_agg(id order by id) into ids from public.ai_budget_periods where account_id=p_owner
    and source_kind='paid_delta' and order_id=e.facts->>'orderId';
   return private.billing_grant_result(p_owner,ids,'replay');
  end if;
  if (e.facts->>'createdAt')::timestamptz>=term.term_end or clock_timestamp()>=term.term_end then raise exception 'evidence_unavailable'; end if;
  if effective is distinct from (p_input->>'effectiveAt')::timestamptz or effective is distinct from (e.facts->>'createdAt')::timestamptz
   or e.facts->>'billingReason'<>'subscription_update' or (e.facts->>'discountAmountCents')::bigint<>0
   or e.facts->>'discountId' is not null or e.facts->'retainedDiscount' is not null
   or (e.facts->'period'->>'startsAt')::timestamptz is distinct from term.term_start
   or (e.facts->'period'->>'endsAt')::timestamptz is distinct from term.term_end
   or e.facts->'period'->>'subscriptionId' is distinct from term.subscription_id
   or effective>clock_timestamp() or effective<base.starts_at or effective>=base.ends_at
  then raise exception 'evidence_mismatch'; end if;
  select * into mapping from public.billing_product_catalog where right(slot,7)='_yearly'
   and product_id=e.facts->>'productId' and price_id=e.facts->>'newPriceId' order by generation desc limit 1;
  select * into old_mapping from public.billing_product_catalog where right(slot,7)='_yearly'
   and price_id=e.facts->>'oldPriceId' order by generation desc limit 1;
  if mapping.slot is null or old_mapping.slot is null then raise exception 'product_unmapped'; end if;
  fraction:=greatest(0,least(1,extract(epoch from term.term_end-effective)/extract(epoch from term.term_end-term.term_start)));
  expected_credit:=private.billing_payment_round_even(old_mapping.net_amount_cents*fraction);
  expected_charge:=private.billing_payment_round_even(mapping.net_amount_cents*fraction);
  if e.facts->>'upgradeCreditCents' is null or e.facts->>'upgradeChargeCents' is null
   or (e.facts->>'upgradeCreditCents')::bigint<0 or (e.facts->>'upgradeChargeCents')::bigint<0
   or abs((e.facts->>'upgradeCreditCents')::numeric-expected_credit)>1
   or abs((e.facts->>'upgradeChargeCents')::numeric-expected_charge)>1
   or (e.facts->>'netAmountCents')::numeric<>(e.facts->>'upgradeChargeCents')::numeric-(e.facts->>'upgradeCreditCents')::numeric
   or abs((e.facts->>'netAmountCents')::numeric-(expected_charge-expected_credit))>2
  then raise exception 'evidence_mismatch'; end if;
  select max(private.billing_tier_rank(source.tier)) into funded_rank
   from public.ai_budget_periods source where source.account_id=p_owner and source.subscription_id=base.subscription_id
   and source.starts_at=base.starts_at and source.ends_at=base.ends_at and source.resource='ai'
   and source.source_kind in ('paid_base','paid_delta') and source.retired_at is null and source.revoked_at is null;
  if funded_rank is null then raise exception 'evidence_unavailable'; end if;
  select source.tier into funded_tier from public.ai_budget_periods source where source.account_id=p_owner
   and source.subscription_id=base.subscription_id and source.starts_at=base.starts_at and source.ends_at=base.ends_at
   and source.resource='ai' and source.source_kind in ('paid_base','paid_delta') and source.retired_at is null and source.revoked_at is null
   and private.billing_tier_rank(source.tier)=funded_rank order by source.id limit 1;
  target_tier:=private.billing_slot_tier(mapping.slot);
  target_rank:=private.billing_tier_rank(target_tier);
  if target_rank is null or old_mapping.slot is distinct from (select slot from public.billing_product_catalog
   where right(slot,7)='_yearly' and private.billing_slot_tier(slot)=funded_tier order by generation desc limit 1)
   or target_rank<=funded_rank then raise exception 'evidence_mismatch'; end if;
  for k in 0..11 loop
   slice_start:=private.billing_term_slice(term.term_start,k);
   slice_end:=case when k=11 then term.term_end else private.billing_term_slice(term.term_start,k+1) end;
   continue when slice_end<=effective;
   is_current:=slice_start<=effective;
   foreach selected_resource in array array['ai','publishing','api_reply'] loop
    select * into g from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base'
     and subscription_id=base.subscription_id and starts_at=slice_start and resource=selected_resource;
    if not found then raise exception 'evidence_unavailable'; end if;
    if g.revoked_at is not null or g.retired_at is not null then
     if is_current then raise exception 'order_revoked'; end if;
     continue;
    end if;
    if g.refund_hold_id is not null then raise exception 'refund_hold'; end if;
    units_delta:=private.billing_monthly_units(target_tier,selected_resource)-private.billing_monthly_units(funded_tier,selected_resource);
    if is_current then
     amount:=floor(units_delta*extract(epoch from slice_end-effective)/extract(epoch from slice_end-slice_start))::bigint*1000000;
    else
     amount:=units_delta*1000000;
    end if;
    ids:=array_append(ids,private.billing_grant(p_owner,selected_resource,'paid_delta',
     'ydelta:'||(e.facts->>'orderId')||':'||slice_start::text||':'||selected_resource,
     amount,target_tier,e.ref,slice_start,slice_end,base.subscription_id,e.facts->>'orderId',g.id));
   end loop;
  end loop;
  return private.billing_grant_result(p_owner,ids,'applied');
 end if;
 select * into mapping from public.billing_product_catalog where slot in ('starter_monthly','pro_monthly','advanced_monthly',
  'ultra_4k_monthly','ultra_10k_monthly','ultra_20k_monthly','ultra_50k_monthly','ultra_100k_monthly')
  and product_id=e.facts->>'productId' and price_id=e.facts->>'newPriceId' order by generation desc limit 1;
 select * into old_mapping from public.billing_product_catalog where slot in ('starter_monthly','pro_monthly','advanced_monthly',
  'ultra_4k_monthly','ultra_10k_monthly','ultra_20k_monthly','ultra_50k_monthly','ultra_100k_monthly')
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
 select max(private.billing_tier_rank(source.tier)) into funded_rank
  from public.ai_budget_periods source where source.account_id=p_owner and source.subscription_id=base.subscription_id
  and source.starts_at=base.starts_at and source.ends_at=base.ends_at and source.resource='ai'
  and source.source_kind in ('paid_base','paid_delta') and source.retired_at is null and source.revoked_at is null;
 if funded_rank is null then raise exception 'evidence_unavailable'; end if;
 select source.tier into funded_tier from public.ai_budget_periods source where source.account_id=p_owner
  and source.subscription_id=base.subscription_id and source.starts_at=base.starts_at and source.ends_at=base.ends_at
  and source.resource='ai' and source.source_kind in ('paid_base','paid_delta') and source.retired_at is null and source.revoked_at is null
  and private.billing_tier_rank(source.tier)=funded_rank order by source.id limit 1;
 target_tier:=private.billing_slot_tier(mapping.slot);
 target_rank:=private.billing_tier_rank(target_tier);
 if target_rank is null or old_mapping.slot is distinct from (select slot from public.billing_product_catalog
  where slot in ('starter_monthly','pro_monthly','advanced_monthly','ultra_4k_monthly','ultra_10k_monthly','ultra_20k_monthly','ultra_50k_monthly','ultra_100k_monthly')
  and private.billing_slot_tier(slot)=funded_tier order by generation desc limit 1)
  or target_rank<=funded_rank then raise exception 'evidence_mismatch'; end if;
 foreach selected_resource in array array['ai','publishing','api_reply'] loop
  select * into g from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base'
   and subscription_id=base.subscription_id and starts_at=base.starts_at and resource=selected_resource;
  if not found or g.revoked_at is not null or g.retired_at is not null then raise exception 'order_revoked'; end if;
  if g.ends_at is distinct from base.ends_at then raise exception 'evidence_mismatch'; end if;
  if g.refund_hold_id is not null then raise exception 'refund_hold'; end if;
  select d.tier into previous_tier from public.ai_budget_periods d
   join public.ai_accounting_evidence ev on ev.ref=d.evidence_ref
   where d.account_id=p_owner and d.subscription_id=base.subscription_id and d.starts_at=base.starts_at and d.ends_at=base.ends_at
    and d.resource=selected_resource and d.source_kind='paid_delta' and d.retired_at is null and d.revoked_at is null
   order by (ev.facts->>'effectiveAt')::timestamptz desc, d.id desc limit 1;
  old_units:=case when previous_tier is null then g.grant_units/1000000 else private.billing_monthly_units(previous_tier,selected_resource) end;
  amount:=floor((private.billing_monthly_units(target_tier,selected_resource)-old_units)*fraction)::bigint*1000000;
  ids:=array_append(ids,private.billing_grant(p_owner,selected_resource,'paid_delta','upgrade:'||(e.facts->>'orderId')||':'||selected_resource,
   amount,target_tier,e.ref,base.starts_at,base.ends_at,base.subscription_id,e.facts->>'orderId',g.id));
 end loop;
 return private.billing_grant_result(p_owner,ids,'applied');
end $fn_apply_upgrade_delta$;

drop function if exists private.billing_expire_grant_rows(uuid,uuid[],text,timestamptz);
create or replace function private.billing_expire_grant_rows(p_owner uuid,p_ids uuid[],p_reason text,p_at timestamptz,
 p_refund_ref text default null) returns void
language plpgsql security definer set search_path='' as $fn_expire_grant_rows$
declare g public.ai_budget_periods; r public.ai_credit_requests; available bigint;
begin
 for g in select * from public.ai_budget_periods where id=any(p_ids) order by id loop
  if p_refund_ref is not null then
   insert into public.ai_paid_revocations values(p_owner,g.order_id,p_refund_ref) on conflict do nothing;
  end if;
  if g.revoked_at is not null then continue; end if;
  available:=private.ai_period_available(g);
  update public.ai_budget_periods set revoked_at=p_at,refund_hold_id=null,expired_units=private.ai_checked_add(expired_units,available) where id=g.id;
  if available>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
   values(p_owner,g.id,g.policy_id,'expire',available,'revoke:'||g.id,p_reason); end if;
 end loop;
 for r in select request.* from public.ai_credit_requests request
  where request.account_id=p_owner and request.funding_kind='user_metered' and request.status in ('reserved','unknown')
   and exists(select 1 from public.ai_resource_allocations a where a.request_record_id=request.id and a.grant_id=any(p_ids))
  order by request.id for update loop
  for g in select source.* from public.ai_budget_periods source join public.ai_resource_allocations a on a.grant_id=source.id
   where a.request_record_id=r.id order by source.id loop
   select units into available from public.ai_resource_allocations where request_record_id=r.id and grant_id=g.id;
   update public.ai_budget_periods set reserved_units=reserved_units-available,
    expired_units=case when private.billing_live(g,p_at) then expired_units else private.ai_checked_add(expired_units,available) end where id=g.id;
   insert into public.ai_budget_ledger(account_id,period_id,request_record_id,policy_id,entry_type,amount_units,idempotency_key,spendable_release,reason)
    values(p_owner,g.id,r.id,r.policy_id,'release',available,'revoke-request:'||r.id||':'||g.id,private.billing_live(g,p_at),p_reason);
  end loop;
  update public.ai_credit_requests set status='revoked',released_units=r.reserved_units,
   dispatch_closed=true,finalized_at=p_at,terminal_reason=p_reason where id=r.id;
 end loop;
end $fn_expire_grant_rows$;
alter function private.billing_expire_grant_rows(uuid,uuid[],text,timestamptz,text) owner to postgres;
revoke all on function private.billing_expire_grant_rows(uuid,uuid[],text,timestamptz,text) from public,anon,authenticated,service_role;

create or replace function private.billing_expire_yearly_term(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $fn_expire_yearly_term$
declare term public.billing_yearly_terms; ids uuid[]; ended timestamptz; n timestamptz;
begin
 perform private.billing_lock_owner(p_owner);
 ended:=(p_input->>'endedAt')::timestamptz;
 select * into term from public.billing_yearly_terms where owner_id=p_owner and subscription_id=p_input->>'subscriptionId'
  and term_start<=ended and term_end>ended;
 if not found then return private.billing_grant_result(p_owner,'{}','replay'); end if;
 select array_agg(id order by id) into ids from public.ai_budget_periods where account_id=p_owner
  and subscription_id=term.subscription_id and source_kind in ('paid_base','paid_delta')
  and starts_at>ended and starts_at>=term.term_start and ends_at<=term.term_end and revoked_at is null;
 if ids is null then return private.billing_grant_result(p_owner,'{}','replay'); end if;
 n:=clock_timestamp();
 perform private.billing_expire_grant_rows(p_owner,ids,'subscription_revoked',n,null);
 return private.billing_grant_result(p_owner,ids,'applied');
end $fn_expire_yearly_term$;
alter function private.billing_expire_yearly_term(uuid,jsonb) owner to postgres;
revoke all on function private.billing_expire_yearly_term(uuid,jsonb) from public,anon,authenticated,service_role;

create or replace function public.billing_expire_yearly_term(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $fn_public_expire_yearly_term$
begin
 return private.billing_expire_yearly_term(p_owner,p_input);
end $fn_public_expire_yearly_term$;
alter function public.billing_expire_yearly_term(uuid,jsonb) owner to postgres;
revoke all on function public.billing_expire_yearly_term(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.billing_expire_yearly_term(uuid,jsonb) to service_role;

create or replace function public.billing_revoke_paid_package(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; base public.ai_budget_periods; term public.billing_yearly_terms;
 ids uuid[]; ref text:=p_input->>'confirmedEvidenceRef'; inserted boolean;
begin
 perform private.billing_lock_owner(p_owner);
 e:=private.billing_evidence(p_owner,ref,'refund');
 if e.facts->>'outcome'<>'confirmed_refund' or e.facts->>'orderId' is distinct from p_input->>'orderId'
  or e.facts->>'issuer' is distinct from p_input->>'issuer'
  or e.facts->>'providerRefundId' is distinct from p_input->>'refundOrRevokeId' then raise exception 'evidence_mismatch'; end if;
 select * into term from public.billing_yearly_terms where owner_id=p_owner and base_order_id=p_input->>'orderId';
 if found then
  insert into public.ai_paid_revocations values(p_owner,p_input->>'orderId',e.ref) on conflict do nothing;
  select array_agg(id order by id) into ids from public.ai_budget_periods where account_id=p_owner
   and subscription_id=term.subscription_id and source_kind in ('paid_base','paid_delta')
   and starts_at>=term.term_start and ends_at<=term.term_end;
  if ids is null then return private.billing_grant_result(p_owner,'{}','applied'); end if;
  if not exists(select 1 from public.ai_budget_periods where id=any(ids) and revoked_at is null) then
   return private.billing_grant_result(p_owner,ids,'replay');
  end if;
 else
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
    and order_id=p_input->>'orderId' and source_kind in ('paid_delta','topup');
   if ids is null then return private.billing_grant_result(p_owner,'{}',case when inserted then 'applied' else 'replay' end); end if;
   if not exists(select 1 from public.ai_budget_periods where id=any(ids) and revoked_at is null) then
    return private.billing_grant_result(p_owner,ids,'replay');
   end if;
  end if;
 end if;
 perform private.billing_expire_grant_rows(p_owner,ids,e.ref,clock_timestamp(),e.ref);
 return private.billing_grant_result(p_owner,ids,'applied');
end $$;
