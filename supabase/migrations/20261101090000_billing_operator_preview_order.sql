begin;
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
   if coalesce(p_payload->>'tier','') not in ('guest','free') and private.billing_tier_rank(coalesce(p_payload->>'tier','')) is null
    then raise exception 'policy_unresolved'; end if;
   select coalesce(array_agg(chosen.id order by chosen.id),'{}'::uuid[]) into ids from (
    select distinct on (source.account_id) source.id from public.ai_budget_periods source
     where source.tier=p_payload->>'tier' and source.resource=selected_resource and private.billing_live(source,n)
     order by source.account_id,source.ends_at,source.id
   ) chosen;
  else
   account:=(p_payload->>'accountId')::uuid;
   select source.id into target_id from public.ai_budget_periods source
    where source.account_id=account and source.resource=selected_resource and private.billing_live(source,n)
    order by case when private.billing_tier_rank(source.tier) is not null then 0 else 1 end,source.ends_at,source.id limit 1;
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

commit;
