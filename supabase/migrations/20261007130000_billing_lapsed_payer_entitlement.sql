begin;

create or replace function private.billing_effective_entitlement(p_owner uuid,p_clock timestamptz) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare g public.ai_budget_periods; legacy public.ai_accounting_evidence; billing public.billing_account; ids jsonb;
begin
 select * into billing from public.billing_account where owner_id=p_owner;
 if not found then raise exception 'account_not_found'; end if;
 select * into g from public.ai_budget_periods where account_id=p_owner and source_kind in ('paid_base','paid_delta')
  and status='active' and retired_at is null and revoked_at is null and starts_at<=p_clock and ends_at>p_clock
  order by case tier when 'advanced' then 0 else 1 end,starts_at desc,id limit 1;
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
end $$;

alter function private.billing_effective_entitlement(uuid,timestamptz) owner to postgres;
revoke all on function private.billing_effective_entitlement(uuid,timestamptz) from public,anon,authenticated,service_role;

commit;
