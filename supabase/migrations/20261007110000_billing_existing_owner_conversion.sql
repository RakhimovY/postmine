do $$
declare
 marker constant text:='migration:POS-1708:2026-10-07:founder-40508d8d-0fbf-4b51-a130-8e739dc43317';
 n constant timestamptz:=clock_timestamp();
 candidate uuid; g public.ai_budget_periods; entitlement jsonb; available bigint; resource text;
 visited bigint:=0; converted bigint:=0; skipped_v2 bigint:=0; protected_paid bigint:=0;
begin
 for candidate in select id from auth.users where is_anonymous=false order by id loop
  insert into public.billing_account(owner_id) values(candidate) on conflict do nothing;
  perform private.billing_lock_owner(candidate);
  perform 1 from auth.users where id=candidate and is_anonymous=false for share;
  if not found then continue; end if;
  visited:=visited+1;
  if exists(select 1 from public.ai_budget_periods where account_id=candidate and source_kind<>'historical') then
   skipped_v2:=skipped_v2+1; continue;
  end if;
  entitlement:=private.billing_effective_entitlement(candidate,n);
  if (entitlement->>'paidAccess')::boolean or entitlement->>'activation'<>'none'
   or exists(select 1 from public.ai_accounting_evidence where account_id=candidate and kind='legacy_paid'
    and (facts->'originalPeriod'->>'endsAt')::timestamptz>n
    and not exists(select 1 from public.ai_paid_revocations where account_id=candidate and order_id=ai_accounting_evidence.facts->>'orderId'))
   or exists(select 1 from public.billing_account where owner_id=candidate
    and status in ('trialing','active','past_due','canceled') and current_period_end>n) then
   protected_paid:=protected_paid+1; continue;
  end if;
  for g in select * from public.ai_budget_periods where account_id=candidate and retired_at is null and source_kind='historical' order by id loop
   available:=private.ai_period_available(g);
   update public.ai_budget_periods set retired_at=n,expired_units=private.ai_checked_add(expired_units,available) where id=g.id;
   if available>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
    values(candidate,g.id,g.policy_id,'expire',available,'pos1708-retire:'||g.id,marker); end if;
  end loop;
  foreach resource in array array['ai','publishing','api_reply'] loop
   perform private.billing_grant(candidate,resource,'permanent_starter','permanent_starter:'||resource,
    case resource when 'ai' then 50000000 else 60000000 end,'free',marker,n);
  end loop;
  converted:=converted+1;
 end loop;
 raise notice 'pos1708 existing owner conversion: visited=% converted=% skipped_v2=% protected_paid=%',
  visited,converted,skipped_v2,protected_paid;
end $$;
