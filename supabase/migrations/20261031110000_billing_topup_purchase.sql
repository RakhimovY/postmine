begin;

alter table public.ai_budget_policies drop constraint ai_budget_policies_interval_kind_check;
alter table public.ai_budget_policies add constraint ai_budget_policies_interval_kind_check
 check(interval_kind in ('lifetime','growth_week','subscription_month','top_up'));

alter table public.ai_budget_policies drop constraint ai_budget_policies_tier_check;
alter table public.ai_budget_policies drop constraint ai_budget_policies_check;
alter table public.ai_budget_policies add constraint ai_budget_policies_tier_check check(tier in ('guest','free','starter','pro','advanced','ultra_4k','ultra_10k','ultra_20k','ultra_50k','ultra_100k','topup'));
alter table public.ai_budget_policies add constraint ai_budget_policies_check check(
 (tier='guest' and interval_kind='lifetime') or (tier='free' and interval_kind in ('lifetime','growth_week'))
 or (tier in ('starter','pro','advanced','ultra_4k','ultra_10k','ultra_20k','ultra_50k','ultra_100k') and interval_kind='subscription_month')
 or (tier='topup' and interval_kind='top_up'));
alter table public.ai_budget_periods drop constraint ai_budget_periods_tier_check;
alter table public.ai_budget_periods drop constraint ai_budget_periods_check1;
alter table public.ai_budget_periods add constraint ai_budget_periods_tier_check check(tier in ('guest','free','starter','pro','advanced','ultra_4k','ultra_10k','ultra_20k','ultra_50k','ultra_100k','topup'));
alter table public.ai_budget_periods add constraint ai_budget_periods_check1 check(
 (tier in ('guest','free') and anchor_day is null and anchor_time is null)
 or (tier in ('starter','pro','advanced','ultra_4k','ultra_10k','ultra_20k','ultra_50k','ultra_100k') and ends_at is not null and anchor_day is not null and anchor_time is not null)
 or (tier='topup' and ends_at is null and anchor_day is null and anchor_time is null));
alter table public.ai_budget_periods drop constraint ai_budget_periods_source_kind_check;
alter table public.ai_budget_periods add constraint ai_budget_periods_source_kind_check
 check(source_kind in ('historical','permanent_starter','billing_v2_free_launch','mission','paid_base','paid_delta','topup'));

insert into public.ai_budget_policies(version,tier,grant_units,interval_kind,effective_at)
values ('billing-v2-topup','topup',0,'top_up','1970-01-01');
insert into public.ai_budget_rates(policy_id,provider,model,usage_kind,rate_nano_usd_per_million)
select target.id,rate.provider,rate.model,rate.usage_kind,rate.rate_nano_usd_per_million
from public.ai_budget_policies target cross join lateral (
 select distinct on (r.provider,r.model,r.usage_kind) r.* from public.ai_budget_rates r
 join public.ai_budget_policies source on source.id=r.policy_id where source.version='billing-v2-pro'
 order by r.provider,r.model,r.usage_kind,source.effective_at desc,source.created_at desc
) rate where target.version='billing-v2-topup';
insert into public.ai_budget_action_envelopes(policy_id,action,stage,mandatory,max_units)
select target.id,e.action,e.stage,e.mandatory,e.max_units from public.ai_budget_policies target
cross join lateral (
 select distinct on (a.action,a.stage) a.* from public.ai_budget_action_envelopes a
 join public.ai_budget_policies source on source.id=a.policy_id where source.version='billing-v2-pro'
 order by a.action,a.stage,source.effective_at desc,source.created_at desc
) e where target.version='billing-v2-topup';

create or replace function private.billing_grant(p_owner uuid,p_resource text,p_kind text,p_key text,p_units bigint,p_tier text,
 p_evidence text,p_start timestamptz,p_end timestamptz default null,p_subscription text default null,p_order text default null,p_base uuid default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare g public.ai_budget_periods; policy uuid;
begin
 select * into g from public.ai_budget_periods where account_id=p_owner and period_key=p_key;
 if found then return g.id; end if;
 select id into policy from public.ai_budget_policies where version='billing-v2-'||p_tier;
 if policy is null then raise exception 'policy_unresolved'; end if;
 insert into public.ai_budget_periods(account_id,tier,policy_id,period_key,starts_at,ends_at,anchor_day,anchor_time,grant_units,
 resource,source_kind,evidence_ref,subscription_id,order_id,base_grant_id)
 values(p_owner,p_tier,policy,p_key,p_start,p_end,case when p_tier not in ('free','topup') then extract(day from p_start at time zone 'UTC')::smallint end,
 case when p_tier not in ('free','topup') then (p_start at time zone 'UTC')::time end,p_units,p_resource,p_kind,p_evidence,p_subscription,p_order,p_base) returning * into g;
 if p_units>0 then
  insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
  values(p_owner,g.id,policy,'grant_included',p_units,'source:'||g.id||':grant',p_kind);
 end if;
 if p_tier<>'topup' then
  insert into public.ai_entitlement_events(account_id,event_key,tier,period_id) values(p_owner,p_key,p_tier,g.id);
 end if;
 return g.id;
end $$;

create function private.billing_apply_topup_purchase(p_owner uuid,p_proof jsonb) returns jsonb
language plpgsql security definer set search_path='' as $fn_apply_topup_purchase$
declare e public.ai_accounting_evidence; g public.ai_budget_periods; topup_slot text; grant_id uuid;
 v_order text:=p_proof->>'orderId';
begin
 perform private.billing_permanent(p_owner);
 select * into e from public.ai_accounting_evidence where ref=p_proof->>'evidenceRef' and account_id=p_owner
  and kind='paid_order' for key share;
 if not found or e.facts is distinct from (p_proof-'evidenceRef') then raise exception 'evidence_mismatch'; end if;
 select * into g from public.ai_budget_periods where account_id=p_owner and source_kind='topup'
  and period_key='topup:'||v_order||':ai';
 if found then
  return private.billing_grant_result(p_owner,array[g.id],case when g.revoked_at is null then 'replay' else 'revoked' end);
 end if;
 if (private.billing_effective_entitlement(p_owner,clock_timestamp())->>'paidAccess') is distinct from 'true' then
  raise exception 'topup_plan_inactive';
 end if;
 select slot into topup_slot from public.billing_product_catalog where product_id=p_proof->>'productId'
  and slot in ('topup_400','topup_1000','topup_2000') order by generation desc limit 1;
 if topup_slot is null then raise exception 'product_unmapped'; end if;
 grant_id:=private.billing_grant(p_owner,'ai','topup','topup:'||v_order||':ai',
  (case topup_slot when 'topup_400' then 400 when 'topup_1000' then 1000 else 2000 end)::bigint*1000000,'topup',
  p_proof->>'evidenceRef',(p_proof->>'createdAt')::timestamptz,null,null,v_order,null);
 return private.billing_grant_result(p_owner,array[grant_id],'applied');
end $fn_apply_topup_purchase$;
alter function private.billing_apply_topup_purchase(uuid,jsonb) owner to postgres;
revoke all on function private.billing_apply_topup_purchase(uuid,jsonb) from public,anon,authenticated,service_role;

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
  select * into base from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base' and resource='ai'
   and subscription_id=p_subscription_id and starts_at=p_period_start and ends_at=p_period_end;
  if not found then raise exception 'evidence_unavailable'; end if;
  result:=public.billing_apply_upgrade_delta(p_owner,jsonb_build_object('baseGrantId',base.id,
   'effectiveAt',private.billing_payment_utc(p_order_created_at),'proof',v_facts||jsonb_build_object('evidenceRef',v_ref)));
 elsif p_billing_reason='purchase' then
  result:=private.billing_apply_topup_purchase(p_owner,v_facts||jsonb_build_object('evidenceRef',v_ref));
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
      'bucket',case when private.billing_tier_rank(g.tier) is not null then 'paid_monthly' when g.tier='topup' then 'paid_topup' else 'free_lifetime' end,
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
  'bucket',case when private.billing_tier_rank(g.tier) is not null then 'paid_monthly' when g.tier='topup' then 'paid_topup' else 'free_lifetime' end,'units',a.units::text) order by g.id)
  from public.ai_resource_allocations a join public.ai_budget_periods g on g.id=a.grant_id where a.request_record_id=p_request.id),
  (select jsonb_build_array(jsonb_build_object('grantId',source.id,'periodId',source.id,'resource',source.resource,
    'bucket',case when private.billing_tier_rank(source.tier) is not null then 'paid_monthly' when source.tier='topup' then 'paid_topup' else 'free_lifetime' end,'units',p_request.reserved_units::text))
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
   and order_id=p_input->>'orderId' and source_kind in ('paid_delta','topup');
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
