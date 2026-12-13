begin;

create table public.billing_pro_promo_claims (
 owner_id uuid primary key references auth.users(id) on delete cascade,
 consumed_at timestamptz,
 consumed_attempt_id uuid,
 paid_proof_ref text references public.ai_accounting_evidence(ref) deferrable initially deferred,
 check ((consumed_at is null)=(consumed_attempt_id is null)),
 check ((consumed_at is null)=(paid_proof_ref is null))
);
create table public.billing_pro_promo_attempts (
 attempt_id uuid primary key default gen_random_uuid(),
 owner_id uuid not null references public.billing_pro_promo_claims(owner_id) on delete cascade,
 request_id uuid not null,
 create_operation_id uuid not null,
 product_id text not null check(btrim(product_id)<>''),
 discount_id text not null check(btrim(discount_id)<>''),
 state text not null check(state in ('reserved','creating','bound','consumed','released')),
 creation_started_at timestamptz,
 checkout_id text unique,
 customer_id text,
 provider_expires_at timestamptz,
 terminal_delivery_id text,
 confirmed_terminal_at timestamptz,
 paid_proof_ref text references public.ai_accounting_evidence(ref) deferrable initially deferred,
 unique(owner_id,request_id),
 check ((state='reserved')=(creation_started_at is null)),
 check ((checkout_id is null)=(customer_id is null)),
 check (state not in ('bound','consumed','released') or checkout_id is not null),
 check ((state='consumed')=(paid_proof_ref is not null)),
 check ((state='released')=(confirmed_terminal_at is not null)),
 check ((state='released')=(terminal_delivery_id is not null))
);
create unique index billing_pro_promo_one_live on public.billing_pro_promo_attempts(owner_id)
 where state in ('reserved','creating','bound');
alter table public.billing_pro_promo_claims owner to postgres;
alter table public.billing_pro_promo_attempts owner to postgres;
alter table public.billing_pro_promo_claims enable row level security;
alter table public.billing_pro_promo_attempts enable row level security;
revoke all on table public.billing_pro_promo_claims,public.billing_pro_promo_attempts from public,anon,authenticated,service_role;

alter table public.webhook_events add column billing_receipt jsonb, add column billing_order_id text;

create function private.billing_payment_utc(p_time timestamptz) returns text
language sql immutable security definer set search_path='' as $$
 select to_char(p_time at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
$$;
create function private.billing_payment_round_even(p_value numeric) returns bigint
language sql immutable security definer set search_path='' as $$
 select case when p_value-floor(p_value)=0.5 then
  floor(p_value)::bigint+(floor(p_value)::bigint%2) else round(p_value)::bigint end;
$$;
create function private.billing_payment_identity(p_owner uuid,p_customer text,p_subscription text) returns void
language plpgsql security definer set search_path='' as $$
declare account public.billing_account;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 select * into account from public.billing_account where owner_id=p_owner;
 if coalesce(p_customer,'')='' or account.polar_customer_id is distinct from p_customer
  or exists(select 1 from public.billing_account where owner_id<>p_owner and polar_customer_id=p_customer)
  or (p_subscription is not null and exists(select 1 from public.billing_account
   where owner_id<>p_owner and polar_subscription_id=p_subscription)) then raise exception 'evidence_mismatch'; end if;
end $$;
create function private.billing_payment_purchase_guard(p_owner uuid) returns void
language plpgsql security definer set search_path='' as $$
declare account public.billing_account;
begin
 select * into account from public.billing_account where owner_id=p_owner;
 if account.status in ('active','trialing')
  or (account.status='canceled' and account.current_period_end>clock_timestamp())
  or private.billing_effective_entitlement(p_owner,clock_timestamp())->>'paidAccess'='true'
  or exists(select 1 from public.ai_paid_refund_holds where account_id=p_owner and state in ('held','unknown'))
 then raise exception 'purchase_pending_or_existing'; end if;
end $$;
create function private.billing_payment_attempt_result(p_attempt public.billing_pro_promo_attempts,p_disposition text) returns jsonb
language sql security definer set search_path='' as $$
 select jsonb_build_object('disposition',p_disposition,'attemptId',p_attempt.attempt_id,
  'state',p_attempt.state,'checkoutId',p_attempt.checkout_id,'productId',p_attempt.product_id,
  'discountId',p_attempt.discount_id,'customerId',p_attempt.customer_id,'expiresAt',p_attempt.provider_expires_at);
$$;
create function private.billing_payment_promo_immutable() returns trigger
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
   or (old.checkout_id is not null and (new.checkout_id,new.customer_id,new.provider_expires_at)
    is distinct from (old.checkout_id,old.customer_id,old.provider_expires_at))
   or not ((old.state='reserved' and new.state='creating') or (old.state='creating' and new.state='bound')
    or (old.state='bound' and new.state in ('consumed','released')))
   then raise exception 'ai_credit_immutable_record'; end if;
 end if;
 return new;
end $$;
create trigger billing_pro_promo_claims_immutable before update or delete on public.billing_pro_promo_claims
 for each row execute function private.billing_payment_promo_immutable();
create trigger billing_pro_promo_attempts_immutable before update or delete on public.billing_pro_promo_attempts
 for each row execute function private.billing_payment_promo_immutable();
create function private.billing_payment_receipt_immutable() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if (old.billing_receipt is not null and new.billing_receipt is distinct from old.billing_receipt)
  or (old.billing_order_id is not null and new.billing_order_id is distinct from old.billing_order_id)
 then raise exception 'idempotency_conflict'; end if;
 return new;
end $$;
create trigger billing_payment_receipt_immutable before update on public.webhook_events
 for each row execute function private.billing_payment_receipt_immutable();

create function public.billing_reserve_advanced_promo(p_owner uuid,p_request_id uuid,p_create_operation_id uuid,
 p_product_id text,p_discount_id text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare root public.billing_pro_promo_claims; attempt public.billing_pro_promo_attempts;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 if p_request_id is null or p_create_operation_id is null or coalesce(p_discount_id,'')=''
  or not exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
   and facts->>'tier'='advanced' and facts->>'currency'='usd' and facts->>'productId'=p_product_id
   and facts->>'discountId'=p_discount_id and (facts->>'netAmountCents')::bigint=3900)
 then raise exception 'product_unmapped'; end if;
 insert into public.billing_pro_promo_claims(owner_id) values(p_owner) on conflict do nothing;
 select * into root from public.billing_pro_promo_claims where owner_id=p_owner for update;
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and request_id=p_request_id for update;
 if found then return private.billing_payment_attempt_result(attempt,'reconciliation_pending'); end if;
 if root.consumed_at is not null then return jsonb_build_object('disposition','already_consumed'); end if;
 perform private.billing_payment_purchase_guard(p_owner);
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner
  and state in ('reserved','creating','bound') for update;
 if found then return private.billing_payment_attempt_result(attempt,'join_existing'); end if;
 insert into public.billing_pro_promo_attempts(owner_id,request_id,create_operation_id,product_id,discount_id,state)
 values(p_owner,p_request_id,p_create_operation_id,p_product_id,p_discount_id,'reserved') returning * into attempt;
 return private.billing_payment_attempt_result(attempt,'elected_creator');
end $$;
create function public.billing_start_advanced_promo_checkout(p_owner uuid,p_claim_id uuid,p_create_operation_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare attempt public.billing_pro_promo_attempts;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 perform private.billing_payment_purchase_guard(p_owner);
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and attempt_id=p_claim_id for update;
 if not found then raise exception 'evidence_unavailable'; end if;
 if attempt.state<>'reserved' or attempt.create_operation_id is distinct from p_create_operation_id
 then return private.billing_payment_attempt_result(attempt,'creation_already_started'); end if;
 if exists(select 1 from public.billing_pro_promo_claims where owner_id=p_owner and consumed_at is not null)
 then raise exception 'promo_consumed'; end if;
 update public.billing_pro_promo_attempts set state='creating',creation_started_at=clock_timestamp()
 where attempt_id=p_claim_id returning * into attempt;
 return private.billing_payment_attempt_result(attempt,'creation_started');
end $$;
create function public.billing_bind_advanced_promo_checkout(p_owner uuid,p_claim_id uuid,p_provider_checkout_id text,
 p_customer_id text,p_product_id text,p_discount_id text,p_provider_expires_at timestamptz) returns jsonb
language plpgsql security definer set search_path='' as $$
declare attempt public.billing_pro_promo_attempts;
begin
 perform private.billing_payment_identity(p_owner,p_customer_id,null);
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and attempt_id=p_claim_id for update;
 if not found or attempt.product_id is distinct from p_product_id or attempt.discount_id is distinct from p_discount_id
  or coalesce(p_provider_checkout_id,'')='' or p_provider_expires_at is null then raise exception 'evidence_mismatch'; end if;
 if attempt.checkout_id is not null then
  if (attempt.checkout_id,attempt.customer_id,attempt.provider_expires_at)
   is distinct from (p_provider_checkout_id,p_customer_id,p_provider_expires_at) then raise exception 'idempotency_conflict'; end if;
  return private.billing_payment_attempt_result(attempt,'replay');
 end if;
 if attempt.state<>'creating' or attempt.creation_started_at is null
  or exists(select 1 from public.billing_pro_promo_claims where owner_id=p_owner and consumed_at is not null)
 then raise exception 'reconciliation_required'; end if;
 update public.billing_pro_promo_attempts set state='bound',checkout_id=p_provider_checkout_id,
  customer_id=p_customer_id,provider_expires_at=p_provider_expires_at where attempt_id=p_claim_id returning * into attempt;
 return private.billing_payment_attempt_result(attempt,'bound');
end $$;
create function public.billing_release_advanced_promo_checkout(p_owner uuid,p_claim_id uuid,p_provider_checkout_id text,
 p_delivery_id text,p_confirmed_terminal_at timestamptz) returns jsonb
language plpgsql security definer set search_path='' as $$
declare attempt public.billing_pro_promo_attempts;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and attempt_id=p_claim_id for update;
 if not found or attempt.checkout_id is distinct from p_provider_checkout_id or coalesce(p_delivery_id,'')=''
  or p_confirmed_terminal_at is null or p_confirmed_terminal_at>clock_timestamp()
 then raise exception 'evidence_mismatch'; end if;
 if attempt.state='released' then
  if attempt.terminal_delivery_id is distinct from p_delivery_id or attempt.confirmed_terminal_at is distinct from p_confirmed_terminal_at
  then raise exception 'idempotency_conflict'; end if;
  return private.billing_payment_attempt_result(attempt,'replay');
 end if;
 if attempt.state<>'bound' or exists(select 1 from public.billing_pro_promo_claims where owner_id=p_owner and consumed_at is not null)
  or exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
   and facts->>'checkoutId'=p_provider_checkout_id)
  or exists(select 1 from public.webhook_events where billing_receipt->>'checkoutId'=p_provider_checkout_id
   and billing_receipt->>'paid'='true') then raise exception 'reconciliation_required'; end if;
 update public.billing_pro_promo_attempts set state='released',terminal_delivery_id=p_delivery_id,
  confirmed_terminal_at=p_confirmed_terminal_at where attempt_id=p_claim_id returning * into attempt;
 return private.billing_payment_attempt_result(attempt,'released');
end $$;

create function private.billing_payment_legacy_exit(p_owner uuid,p_subscription_id text,p_customer_id text,
 p_exit_kind text,p_ended_at timestamptz,p_provider_observed_at timestamptz,p_paid_order_id text) returns text
language plpgsql security definer set search_path='' as $$
declare member public.ai_billing_release_members; legacy public.ai_accounting_evidence;
 paid public.ai_accounting_evidence; mapping public.ai_accounting_evidence; existing public.ai_accounting_evidence;
 v_facts jsonb; v_ref text;
begin
 select * into member from public.ai_billing_release_members where account_id=p_owner and classification='deferred_legacy_paid' for key share;
 if not found then raise exception 'cohort_mismatch'; end if;
 legacy:=private.billing_evidence(p_owner,member.legacy_proof_ref,'legacy_paid');
 if legacy.facts->>'subscriptionId' is distinct from p_subscription_id or legacy.facts->>'customerId' is distinct from p_customer_id
  or p_exit_kind is null or p_exit_kind not in ('mapped_renewal','confirmed_lapse') or p_ended_at is null or p_provider_observed_at is null
  or legacy.facts->'originalPeriod'->>'endsAt' is null
  or p_ended_at<(legacy.facts->'originalPeriod'->>'endsAt')::timestamptz
  or p_provider_observed_at<p_ended_at or p_provider_observed_at>clock_timestamp()
 then raise exception 'evidence_mismatch'; end if;
 if p_exit_kind='mapped_renewal' then
  paid:=private.billing_evidence(p_owner,'polar-paid:'||p_paid_order_id,'paid_order');
  if p_ended_at is distinct from (paid.facts->'period'->>'startsAt')::timestamptz then raise exception 'evidence_mismatch'; end if;
  select * into mapping from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
   and facts->>'productId'=paid.facts->>'productId' and facts->>'existingProductId'=legacy.facts->>'productId'
   and facts->>'tier'='pro' and facts->>'transitionTarget'='pro' and facts->>'currency'='usd'
   and facts->'expectedNetAmountCents'=facts->'netAmountCents'
   and (facts->>'netAmountCents')::bigint=(paid.facts->>'netAmountCents')::bigint order by ref limit 1 for key share;
  if not found then raise exception 'product_unmapped'; end if;
  perform private.billing_match_legacy_renewal(paid,legacy,mapping);
 elsif p_paid_order_id is not null then raise exception 'evidence_mismatch'; end if;
 v_facts:=jsonb_build_object('kind',p_exit_kind,'originalProofRef',legacy.ref,'subscriptionId',p_subscription_id,
  'endedAt',private.billing_payment_utc(p_ended_at),'providerObservedAt',private.billing_payment_utc(p_provider_observed_at));
 if p_exit_kind='mapped_renewal' then v_facts:=v_facts||jsonb_build_object('mappingRef',mapping.ref,'orderId',p_paid_order_id); end if;
 v_ref:='polar-legacy-exit:'||p_owner||':'||legacy.ref||':'||p_exit_kind||':'||coalesce(p_paid_order_id,private.billing_payment_utc(p_ended_at));
 select * into existing from public.ai_accounting_evidence where ai_accounting_evidence.ref=v_ref;
 if found then
  if existing.account_id<>p_owner or existing.kind<>'legacy_exit'
   or (existing.facts-'providerObservedAt') is distinct from (v_facts-'providerObservedAt') then raise exception 'idempotency_conflict'; end if;
  return v_ref;
 end if;
 insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(v_ref,p_owner,'legacy_exit',v_facts);
 return v_ref;
end $$;
create function public.billing_record_legacy_exit(p_owner uuid,p_delivery_id text,p_subscription_id text,p_customer_id text,
 p_exit_kind text,p_ended_at timestamptz,p_provider_observed_at timestamptz,p_paid_order_id text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare ref text; evidence public.ai_accounting_evidence; member public.ai_billing_release_members;
begin
 perform private.billing_payment_identity(p_owner,p_customer_id,p_subscription_id);
 if coalesce(p_delivery_id,'')='' then raise exception 'evidence_mismatch'; end if;
 ref:=private.billing_payment_legacy_exit(p_owner,p_subscription_id,p_customer_id,p_exit_kind,p_ended_at,p_provider_observed_at,p_paid_order_id);
 evidence:=private.billing_evidence(p_owner,ref,'legacy_exit');
 if p_exit_kind='mapped_renewal' then
  evidence:=private.billing_evidence(p_owner,'polar-paid:'||p_paid_order_id,'paid_order');
  return public.billing_apply_paid_package(p_owner,evidence.facts||jsonb_build_object('evidenceRef',evidence.ref));
 end if;
 select * into member from public.ai_billing_release_members where account_id=p_owner;
 return private.billing_free_launch_init(p_owner,jsonb_build_object('initializerKind','billing_v2_free_launch',
  'cohortRef',member.release_ref,'transitionRef',evidence.facts||jsonb_build_object('evidenceRef',ref)));
end $$;

create or replace function public.billing_apply_upgrade_delta(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; mapping public.ai_accounting_evidence; old_mapping public.ai_accounting_evidence;
 base public.ai_budget_periods; g public.ai_budget_periods; selected_resource text; ids uuid[]:='{}';
 amount bigint; fraction numeric; effective timestamptz; replay boolean; expected_credit bigint; expected_charge bigint;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 e:=private.billing_paid_proof(p_owner,p_input->'proof');
 select * into base from public.ai_budget_periods where account_id=p_owner and id=(p_input->>'baseGrantId')::uuid
  and source_kind='paid_base' and tier='pro';
 if not found then raise exception 'evidence_unavailable'; end if;
 select * into mapping from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
  and facts->>'productId'=e.facts->>'productId' and facts->>'currency'='usd' and facts->>'tier'='advanced'
  and (facts->>'netAmountCents')::bigint=9900 and facts->>'priceId'=e.facts->>'newPriceId' order by ref limit 1 for key share;
 select * into old_mapping from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
  and facts->>'currency'='usd' and facts->>'tier'='pro' and (facts->>'netAmountCents')::bigint=4900
  and facts->>'priceId'=e.facts->>'oldPriceId'
  and facts->>'productId'=(select facts->>'productId' from public.ai_accounting_evidence where ref=base.evidence_ref)
  order by ref limit 1 for key share;
 if mapping.ref is null or old_mapping.ref is null then raise exception 'product_unmapped'; end if;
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
 expected_credit:=private.billing_payment_round_even(4900*fraction);
 expected_charge:=private.billing_payment_round_even(9900*fraction);
 if e.facts->>'upgradeCreditCents' is null or e.facts->>'upgradeChargeCents' is null
  or (e.facts->>'upgradeCreditCents')::bigint<0 or (e.facts->>'upgradeChargeCents')::bigint<0
  or abs((e.facts->>'upgradeCreditCents')::numeric-expected_credit)>1
  or abs((e.facts->>'upgradeChargeCents')::numeric-expected_charge)>1
  or (e.facts->>'netAmountCents')::numeric<>(e.facts->>'upgradeChargeCents')::numeric-(e.facts->>'upgradeCreditCents')::numeric
  or abs((e.facts->>'netAmountCents')::numeric-(expected_charge-expected_credit))>2
 then raise exception 'evidence_mismatch'; end if;
 select exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='paid_delta'
  and order_id=e.facts->>'orderId') into replay;
 foreach selected_resource in array array['ai','publishing','api_reply'] loop
  select * into g from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base'
   and subscription_id=base.subscription_id and starts_at=base.starts_at and resource=selected_resource;
  if not found or g.revoked_at is not null or g.retired_at is not null then raise exception 'order_revoked'; end if;
  if g.ends_at is distinct from base.ends_at or g.tier<>'pro' then raise exception 'evidence_mismatch'; end if;
  if g.refund_hold_id is not null then raise exception 'refund_hold'; end if;
  amount:=floor((case selected_resource when 'ai' then 1100 else 300 end)*fraction)::bigint*1000000;
  ids:=array_append(ids,private.billing_grant(p_owner,selected_resource,'paid_delta','upgrade:'||(e.facts->>'orderId')||':'||selected_resource,
   amount,'advanced',e.ref,base.starts_at,base.ends_at,base.subscription_id,e.facts->>'orderId',g.id));
 end loop;
 return private.billing_grant_result(p_owner,ids,case when replay then 'replay' else 'applied' end);
end $$;

create function public.billing_record_paid_order(p_owner uuid,p_order_id text,p_delivery_id text,p_customer_id text,
 p_checkout_id text,p_product_id text,p_discount_id text,p_billing_reason text,p_subtotal_cents bigint,p_discount_cents bigint,
 p_net_cents bigint,p_tax_cents bigint,p_total_cents bigint,p_order_created_at timestamptz,p_subscription_id text,
 p_period_start timestamptz,p_period_end timestamptz,p_old_price_id text,p_new_price_id text,
 p_upgrade_credit_cents bigint,p_upgrade_charge_cents bigint) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_facts jsonb; existing public.ai_accounting_evidence; mapping public.ai_accounting_evidence;
 attempt public.billing_pro_promo_attempts; root public.billing_pro_promo_claims; base public.ai_budget_periods;
 v_ref text:='polar-paid:'||p_order_id; result jsonb; is_promo boolean:=false; member public.ai_billing_release_members;
 replay_ids uuid[]; is_revoked boolean; refund public.ai_accounting_evidence;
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
 if existing.ref is null then
  if p_billing_reason<>'subscription_update' then
   select * into mapping from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
    and facts->>'productId'=p_product_id and facts->>'currency'='usd'
    and (facts->>'netAmountCents')::bigint=p_net_cents order by ref limit 1 for key share;
   if not found or mapping.facts->>'tier' not in ('pro','advanced') then raise exception 'product_unmapped'; end if;
   if mapping.facts->>'tier'='advanced' and p_net_cents=3900 then
    if p_billing_reason<>'subscription_create' or p_discount_id is null or mapping.facts->>'discountId' is distinct from p_discount_id
    then raise exception 'evidence_mismatch'; end if;
    select * into root from public.billing_pro_promo_claims where owner_id=p_owner for update;
    select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner and checkout_id=p_checkout_id for update;
    if root.owner_id is null or root.consumed_at is not null or attempt.state<>'bound' or attempt.attempt_id is null
     or attempt.customer_id is distinct from p_customer_id or attempt.product_id is distinct from p_product_id
     or attempt.discount_id is distinct from p_discount_id then raise exception 'reconciliation_required'; end if;
    is_promo:=true;
   elsif not ((mapping.facts->>'tier'='pro' and p_net_cents=4900)
    or (mapping.facts->>'tier'='advanced' and p_net_cents=9900)
    or exists(select 1 from public.ai_billing_release_members m join public.ai_accounting_evidence legacy on legacy.ref=m.legacy_proof_ref
     where m.account_id=p_owner and m.classification='deferred_legacy_paid' and mapping.facts->>'existingProductId'=legacy.facts->>'productId'
      and mapping.facts->>'tier'='pro' and mapping.facts->>'transitionTarget'='pro'
      and mapping.facts->'expectedNetAmountCents'=mapping.facts->'netAmountCents')) then raise exception 'product_unmapped'; end if;
  end if;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(v_ref,p_owner,'paid_order',v_facts);
 end if;
 if is_revoked then
  result:=jsonb_build_object('disposition','revoked');
 elsif p_billing_reason='subscription_update' then
  select * into base from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base' and resource='ai'
   and tier='pro' and subscription_id=p_subscription_id and starts_at=p_period_start and ends_at=p_period_end;
  if not found then raise exception 'evidence_unavailable'; end if;
  result:=public.billing_apply_upgrade_delta(p_owner,jsonb_build_object('baseGrantId',base.id,
   'effectiveAt',private.billing_payment_utc(p_order_created_at),'proof',v_facts||jsonb_build_object('evidenceRef',v_ref)));
 else
  select * into member from public.ai_billing_release_members where account_id=p_owner and classification='deferred_legacy_paid';
  if found and not exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='billing_v2_free_launch') then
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
end $$;

create function public.billing_record_refund_outcome(p_owner uuid,p_order_id text,p_delivery_id text,p_customer_id text,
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
 return result||jsonb_build_object('proofRef',v_ref);
end $$;

alter function public.billing_reserve_advanced_promo(uuid,uuid,uuid,text,text) owner to postgres;
revoke all on function public.billing_reserve_advanced_promo(uuid,uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.billing_reserve_advanced_promo(uuid,uuid,uuid,text,text) to service_role;
alter function public.billing_start_advanced_promo_checkout(uuid,uuid,uuid) owner to postgres;
revoke all on function public.billing_start_advanced_promo_checkout(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.billing_start_advanced_promo_checkout(uuid,uuid,uuid) to service_role;
alter function public.billing_bind_advanced_promo_checkout(uuid,uuid,text,text,text,text,timestamptz) owner to postgres;
revoke all on function public.billing_bind_advanced_promo_checkout(uuid,uuid,text,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.billing_bind_advanced_promo_checkout(uuid,uuid,text,text,text,text,timestamptz) to service_role;
alter function public.billing_release_advanced_promo_checkout(uuid,uuid,text,text,timestamptz) owner to postgres;
revoke all on function public.billing_release_advanced_promo_checkout(uuid,uuid,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.billing_release_advanced_promo_checkout(uuid,uuid,text,text,timestamptz) to service_role;
alter function public.billing_record_legacy_exit(uuid,text,text,text,text,timestamptz,timestamptz,text) owner to postgres;
revoke all on function public.billing_record_legacy_exit(uuid,text,text,text,text,timestamptz,timestamptz,text) from public,anon,authenticated;
grant execute on function public.billing_record_legacy_exit(uuid,text,text,text,text,timestamptz,timestamptz,text) to service_role;
alter function public.billing_record_paid_order(uuid,text,text,text,text,text,text,text,bigint,bigint,bigint,bigint,bigint,timestamptz,text,timestamptz,timestamptz,text,text,bigint,bigint) owner to postgres;
revoke all on function public.billing_record_paid_order(uuid,text,text,text,text,text,text,text,bigint,bigint,bigint,bigint,bigint,timestamptz,text,timestamptz,timestamptz,text,text,bigint,bigint) from public,anon,authenticated;
grant execute on function public.billing_record_paid_order(uuid,text,text,text,text,text,text,text,bigint,bigint,bigint,bigint,bigint,timestamptz,text,timestamptz,timestamptz,text,text,bigint,bigint) to service_role;
alter function public.billing_record_refund_outcome(uuid,text,text,text,text,text,bigint,timestamptz,text,text) owner to postgres;
revoke all on function public.billing_record_refund_outcome(uuid,text,text,text,text,text,bigint,timestamptz,text,text) from public,anon,authenticated;
grant execute on function public.billing_record_refund_outcome(uuid,text,text,text,text,text,bigint,timestamptz,text,text) to service_role;
alter function public.billing_apply_upgrade_delta(uuid,jsonb) owner to postgres;
revoke all on function public.billing_apply_upgrade_delta(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.billing_apply_upgrade_delta(uuid,jsonb) to service_role;
alter function private.billing_payment_utc(timestamptz) owner to postgres;
revoke all on function private.billing_payment_utc(timestamptz) from public,anon,authenticated,service_role;
alter function private.billing_payment_round_even(numeric) owner to postgres;
revoke all on function private.billing_payment_round_even(numeric) from public,anon,authenticated,service_role;
alter function private.billing_payment_identity(uuid,text,text) owner to postgres;
revoke all on function private.billing_payment_identity(uuid,text,text) from public,anon,authenticated,service_role;
alter function private.billing_payment_purchase_guard(uuid) owner to postgres;
revoke all on function private.billing_payment_purchase_guard(uuid) from public,anon,authenticated,service_role;
alter function private.billing_payment_attempt_result(public.billing_pro_promo_attempts,text) owner to postgres;
revoke all on function private.billing_payment_attempt_result(public.billing_pro_promo_attempts,text) from public,anon,authenticated,service_role;
alter function private.billing_payment_promo_immutable() owner to postgres;
revoke all on function private.billing_payment_promo_immutable() from public,anon,authenticated,service_role;
alter function private.billing_payment_receipt_immutable() owner to postgres;
revoke all on function private.billing_payment_receipt_immutable() from public,anon,authenticated,service_role;
alter function private.billing_payment_legacy_exit(uuid,text,text,text,timestamptz,timestamptz,text) owner to postgres;
revoke all on function private.billing_payment_legacy_exit(uuid,text,text,text,timestamptz,timestamptz,text) from public,anon,authenticated,service_role;
commit;
