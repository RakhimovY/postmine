do $$
declare
 marker_prefix constant text:='migration:POS-1708:';
 issuer constant text:='migration:20261007110000_billing_existing_owner_conversion';
 candidate uuid; marker text; starts timestamptz; visited bigint:=0; recorded bigint:=0;
begin
 for candidate in select distinct source.account_id from public.ai_budget_periods source
  join auth.users person on person.id=source.account_id and person.is_anonymous=false
  where source.source_kind='permanent_starter' and starts_with(source.evidence_ref,marker_prefix)
   and not exists(select 1 from public.ai_accounting_evidence lifecycle where lifecycle.account_id=source.account_id
    and lifecycle.kind in ('permanent_create','permanent_convert'))
  order by source.account_id loop
  perform private.billing_lock_owner(candidate);
  perform 1 from auth.users where id=candidate and is_anonymous=false for share;
  if not found then continue; end if;
  visited:=visited+1;
  if exists(select 1 from public.ai_accounting_evidence where account_id=candidate
   and kind in ('permanent_create','permanent_convert')) then continue; end if;
  select min(evidence_ref),min(starts_at) into marker,starts from public.ai_budget_periods
   where account_id=candidate and source_kind='permanent_starter' and starts_with(evidence_ref,marker_prefix);
  if marker is null then continue; end if;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts)
   values('lifecycle:pos1708:'||candidate,candidate,'permanent_convert',jsonb_build_object('authority','permanent_convert',
    'ownerId',candidate,'issuer',issuer,'conversionMarker',marker,'conversionStartsAt',starts));
  recorded:=recorded+1;
 end loop;
 raise notice 'pos1744 pos1708 lifecycle evidence: visited=% recorded=%',visited,recorded;
end $$;
