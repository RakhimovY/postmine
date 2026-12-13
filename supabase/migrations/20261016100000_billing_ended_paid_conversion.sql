
create function private.billing_ended_paid_candidates(p_after uuid,p_limit integer) returns setof uuid
language sql stable security definer set search_path='' as $$
 select ba.owner_id from public.billing_account ba
 join auth.users person on person.id=ba.owner_id and person.is_anonymous=false
 where (p_after is null or ba.owner_id>p_after)
  and ba.status in ('canceled','revoked')
  and not exists(select 1 from public.ai_budget_periods g where g.account_id=ba.owner_id and g.source_kind<>'historical')
  and not exists(select 1 from public.ai_accounting_evidence e where e.account_id=ba.owner_id and e.kind in ('permanent_create','permanent_convert'))
  and not exists(select 1 from public.ai_billing_release_members m where m.account_id=ba.owner_id)
 order by ba.owner_id
 limit p_limit;
$$;

create function private.billing_convert_ended_paid(p_owner uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 marker constant text:='billing:POS-1865:ended-paid-conversion';
 issuer constant text:='billing:POS-1865:ended-paid-conversion';
 n timestamptz; entitlement jsonb; g public.ai_budget_periods; available bigint; resource text;
 ids uuid[]:='{}'; evidence text; starter jsonb;
begin
 perform private.billing_lock_owner(p_owner);
 perform 1 from auth.users where id=p_owner and is_anonymous=false for share;
 if not found then return jsonb_build_object('disposition','not_permanent'); end if;
 n:=clock_timestamp();
 if not exists(select 1 from public.billing_account where owner_id=p_owner and status in ('canceled','revoked')) then
  return jsonb_build_object('disposition','not_recorded_ended');
 end if;
 if exists(select 1 from public.ai_billing_release_members where account_id=p_owner) then
  return jsonb_build_object('disposition','release_member');
 end if;
 if exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind<>'historical') then
  return jsonb_build_object('disposition','initialized');
 end if;
 if exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind in ('permanent_create','permanent_convert')) then
  return jsonb_build_object('disposition','lifecycle_present');
 end if;
 entitlement:=private.billing_effective_entitlement(p_owner,n);
 if (entitlement->>'paidAccess')::boolean or entitlement->>'activation'<>'none'
  or exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='legacy_paid'
   and (facts->'originalPeriod'->>'endsAt')::timestamptz>n
   and not exists(select 1 from public.ai_paid_revocations where account_id=p_owner and order_id=ai_accounting_evidence.facts->>'orderId'))
  or exists(select 1 from public.billing_account where owner_id=p_owner
   and status in ('trialing','active','past_due','canceled') and current_period_end>n) then
  return jsonb_build_object('disposition','protected_paid');
 end if;
 for g in select * from public.ai_budget_periods where account_id=p_owner and retired_at is null and source_kind='historical' order by id loop
  available:=private.ai_period_available(g);
  update public.ai_budget_periods set retired_at=n,expired_units=private.ai_checked_add(expired_units,available) where id=g.id;
  if available>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
   values(p_owner,g.id,g.policy_id,'expire',available,'pos1865-retire:'||g.id,marker); end if;
 end loop;
 foreach resource in array array['ai','publishing','api_reply'] loop
  ids:=array_append(ids,private.billing_grant(p_owner,resource,'permanent_starter','permanent_starter:'||resource,
   case resource when 'ai' then 50000000 else 60000000 end,'free',marker,n));
 end loop;
 evidence:='lifecycle:pos1865:'||p_owner;
 insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(evidence,p_owner,'permanent_convert',
  jsonb_build_object('authority','permanent_convert','ownerId',p_owner,'issuer',issuer,
   'conversionMarker',marker,'conversionStartsAt',n));
 starter:=public.billing_grant_starter(p_owner,jsonb_build_object('authority','permanent_convert','lifecycleRef',evidence));
 return jsonb_build_object('disposition','converted','evidenceRef',evidence,'grantIds',to_jsonb(ids),
  'starterDisposition',starter->>'disposition');
end $$;

create function public.billing_convert_ended_paid(p_owner uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 return private.billing_convert_ended_paid(p_owner);
end $$;

create function public.billing_convert_ended_paid_batch(p_after uuid,p_limit integer) returns jsonb
language plpgsql security definer set search_path='' as $$
declare candidate uuid; last_owner uuid; visited integer:=0; converted integer:=0; pending integer:=0; r jsonb;
begin
 if p_limit is null or p_limit<1 or p_limit>500 then raise exception 'evidence_mismatch'; end if;
 for candidate in select * from private.billing_ended_paid_candidates(p_after,p_limit) loop
  visited:=visited+1;
  last_owner:=candidate;
  begin
   r:=private.billing_convert_ended_paid(candidate);
   if r->>'disposition'='converted' then converted:=converted+1; end if;
  exception when others then
   pending:=pending+1;
  end;
 end loop;
 return jsonb_build_object('visited',visited,'converted',converted,'pending',pending,'last',last_owner);
end $$;

do $$
declare candidate uuid; r jsonb; converted bigint:=0; visited bigint:=0;
begin
 for candidate in select * from private.billing_ended_paid_candidates(null,null) loop
  visited:=visited+1;
  r:=private.billing_convert_ended_paid(candidate);
  if r->>'disposition'='converted' then converted:=converted+1; end if;
 end loop;
 raise notice 'pos1865 ended-paid conversion: visited=% converted=%',visited,converted;
end $$;

alter function private.billing_ended_paid_candidates(uuid,integer) owner to postgres;
revoke all on function private.billing_ended_paid_candidates(uuid,integer) from public,anon,authenticated,service_role;
alter function private.billing_convert_ended_paid(uuid) owner to postgres;
revoke all on function private.billing_convert_ended_paid(uuid) from public,anon,authenticated,service_role;
alter function public.billing_convert_ended_paid(uuid) owner to postgres;
revoke all on function public.billing_convert_ended_paid(uuid) from public,anon,authenticated;
grant execute on function public.billing_convert_ended_paid(uuid) to service_role;
alter function public.billing_convert_ended_paid_batch(uuid,integer) owner to postgres;
revoke all on function public.billing_convert_ended_paid_batch(uuid,integer) from public,anon,authenticated;
grant execute on function public.billing_convert_ended_paid_batch(uuid,integer) to service_role;
