begin;

create or replace function public.home_reserve_feeds_search(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_operation uuid,p_revision integer,p_lease uuid,p_page_index integer,p_op text,p_day text,
  p_estimated_credits integer,p_estimate_basis text,p_basis_ref text,p_cap numeric)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; usage uuid; previous public.home_source_reservations;
  v_day text:=private.x_api_usage_day(); admission jsonb; w jsonb; ordinal integer; origin uuid;
begin
  if p_op is distinct from 'advanced_search' or p_page_index is null or p_page_index not between 0 and 2
    or p_estimated_credits is distinct from 300 or p_estimate_basis is distinct from 'pilot_observed'
    or p_basis_ref is null or btrim(p_basis_ref)='' or (p_cap is not null and (p_cap<=0 or p_cap<>trunc(p_cap) or p_cap in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)))
    or p_basis_ref is distinct from 'feeds full-page reservation: 15 credits/row x 20 rows (INTEGRATION.md:7)' then raise exception 'home_invalid_reservation'; end if;
  perform pg_advisory_xact_lock(hashtextextended('x_api_usage:scope:'||p_operation::text,0));
  perform pg_advisory_xact_lock(hashtextextended('x_api_usage:day:'||v_day,0));
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='niche' for update;
  if not found or s.current_attempt_id is distinct from a.id or r.operation_id is distinct from p_operation then return jsonb_build_object('kind','stale'); end if;
  if a.generation is distinct from p_generation or a.invocation_token is distinct from p_token or a.expires_at<=clock_timestamp()
    or a.invocation_state not in ('scheduled','running') or r.generation<>a.generation or r.lease_token is distinct from p_lease
    or r.revision is distinct from p_revision or r.step->>'leaseExpiresAt' is null or (r.step->>'leaseExpiresAt')::timestamptz<=clock_timestamp()
    then return jsonb_build_object('kind','stale'); end if;
  w:=private.home_niche_retry_work(a,r); ordinal:=coalesce((w->>'retryOrdinal')::integer,0);
  if ordinal<r.niche_retry_count or ordinal>r.niche_retry_count+1 then return jsonb_build_object('kind','stale'); end if;
  if exists(select 1 from public.home_source_reservations where operation_id=r.operation_id and retry_ordinal=ordinal and page_index=p_page_index)
    then return jsonb_build_object('kind','joined'); end if;
  if r.checkpoint is null or (r.step->>'invocationSettled')::boolean then return jsonb_build_object('kind','stale'); end if;
  if p_page_index=0 then
    if r.step->'dispatch'->>'state'<>'not_dispatched' then return jsonb_build_object('kind','joined'); end if;
    if ordinal>0 then
      origin:=private.home_niche_failure(s,r);
      if origin is null or ordinal<>r.niche_retry_count+1 or w->>'originReceiptId' is distinct from origin::text
        or r.niche_retry_count>=2 or r.niche_failure_receipt_id is distinct from origin or not private.home_niche_retry_due(r.niche_failure_retry_at,clock_timestamp())
        or a.ends_at<=clock_timestamp() or (clock_timestamp() at time zone a.time_zone)::date<>a.local_day
        then return jsonb_build_object('kind','stale'); end if;
    elsif exists(select 1 from public.x_api_usage where scope_id=r.operation_id::text)
      or exists(select 1 from public.home_source_reservations where operation_id=r.operation_id)
      then return jsonb_build_object('kind','joined'); end if;
  else
    if ordinal<>r.niche_retry_count or not private.home_niche_accounted(s,r) then return jsonb_build_object('kind','stale'); end if;
    select * into previous from public.home_source_reservations where operation_id=r.operation_id and scope_id=s.id and retry_ordinal=ordinal and page_index=p_page_index-1;
    if not found or r.step->'dispatch'->>'state'<>'succeeded' or r.step->'dispatch'->>'admissionReceiptId'<>previous.usage_id::text
      or not exists(select 1 from public.x_api_usage where id=previous.usage_id and outcome='ok') then return jsonb_build_object('kind','stale'); end if;
  end if;
  if a.generation>0 and not exists(select 1 from jsonb_array_elements(a.admitted_work) item
    where item->>'stepId'=r.id::text and item->>'operationId'=r.operation_id::text) then return jsonb_build_object('kind','stale'); end if;
  admission:=public.x_api_reserve_usage('twitterapi',p_op,'home_niche',s.workspace_id,s.user_id,s.x_account_id,r.operation_id::text,
    p_page_index+1,p_estimated_credits,p_estimate_basis,p_basis_ref,p_cap,null,null);
  if admission->>'kind'='pause' then return admission; end if;
  usage:=(admission->>'id')::uuid;
  insert into public.home_source_reservations(operation_id,scope_id,retry_ordinal,page_index,usage_id,acknowledged_revision)
    values(r.operation_id,s.id,ordinal,p_page_index,usage,r.revision);
  if ordinal>r.niche_retry_count then update public.home_source_steps set niche_retry_count=ordinal where id=r.id; end if;
  if ordinal>0 then return jsonb_build_object('kind','retry_reserved','id',usage,'retryOrdinal',ordinal); end if;
  return jsonb_build_object('kind','reserved','id',usage);
end $$;

commit;
