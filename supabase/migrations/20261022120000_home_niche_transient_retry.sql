begin;

alter table public.home_source_steps
  add column niche_retry_count integer not null default 0 check(niche_retry_count between 0 and 2),
  add column niche_failure_receipt_id uuid,
  add column niche_failure_retry_at timestamptz;
alter table public.home_source_reservations
  add column retry_ordinal integer not null default 0 check(retry_ordinal between 0 and 2),
  add column failure_observation text check(failure_observation='no_response_transport'),
  add column failure_checkpoint_at timestamptz,
  drop constraint home_source_reservations_pkey,
  add primary key(operation_id,retry_ordinal,page_index);

create function private.home_niche_retry_due(p_deadline timestamptz,p_now timestamptz)
returns boolean language sql immutable set search_path='' as $$ select coalesce(p_deadline<=p_now,false); $$;
revoke all on function private.home_niche_retry_due(timestamptz,timestamptz) from public,anon,authenticated;
grant execute on function private.home_niche_retry_due(timestamptz,timestamptz) to service_role;

create function private.home_niche_accounted(s public.home_scopes,r public.home_source_steps)
returns boolean language sql stable set search_path='' as $$
  select not exists(select 1 from public.x_api_usage u where u.scope_id=r.operation_id::text
      and not exists(select 1 from public.home_source_reservations b where b.operation_id=r.operation_id and b.scope_id=s.id and b.usage_id=u.id))
    and not exists(select 1 from public.home_source_reservations b where b.operation_id=r.operation_id
      and (b.scope_id<>s.id or b.retry_ordinal>r.niche_retry_count or not exists(select 1 from public.x_api_usage u
        where u.id=b.usage_id and u.scope_id=r.operation_id::text and u.workspace_id=s.workspace_id and u.user_id=s.user_id
          and u.x_account_id=s.x_account_id and u.provider='twitterapi' and u.feature='home_niche' and u.op='advanced_search')))
    and not exists(select 1 from generate_series(0,r.niche_retry_count) ordinal where r.niche_retry_count>0
      and not exists(select 1 from public.home_source_reservations b where b.operation_id=r.operation_id and b.scope_id=s.id
        and b.retry_ordinal=ordinal and b.page_index=0));
$$;

create function private.home_niche_failure(s public.home_scopes,r public.home_source_steps)
returns uuid language sql stable set search_path='' as $$
  select b.usage_id from public.home_source_reservations b join public.x_api_usage u on u.id=b.usage_id
  where r.source='niche' and b.operation_id=r.operation_id and b.scope_id=s.id and b.retry_ordinal=r.niche_retry_count and b.page_index=0
    and b.failure_checkpoint_at is not null and u.scope_id=r.operation_id::text and u.workspace_id=s.workspace_id
    and u.user_id=s.user_id and u.x_account_id=s.x_account_id and u.provider='twitterapi' and u.feature='home_niche'
    and u.op='advanced_search' and u.outcome='failed' and u.estimated_credits>0
    and (u.http_status=429 or u.http_status between 500 and 599 or (u.http_status is null and b.failure_observation='no_response_transport'))
    and private.home_niche_accounted(s,r)
    and coalesce((r.step->>'invocationSettled')::boolean,false)=false
    and coalesce(jsonb_array_length(r.checkpoint->'candidates'),0)=0
    and coalesce(cardinality(r.admission_selection),0)=0
    and not exists(select 1 from public.home_source_reservations later where later.operation_id=r.operation_id
      and later.retry_ordinal=r.niche_retry_count and later.page_index>0)
    and not exists(select 1 from public.home_targets t where t.scope_id=s.id and t.attempt_id=r.attempt_id and t.source='niche');
$$;

create function private.home_niche_retry_work(a public.home_attempts,r public.home_source_steps)
returns jsonb language sql stable set search_path='' as $$
  select w from jsonb_array_elements(a.admitted_work) w where w->>'stepId'=r.id::text
    and w->>'operationId'=r.operation_id::text and w->>'proof'='niche_paid_transient'
    and (w->>'retryOrdinal')::integer between 1 and 2 limit 1;
$$;
revoke all on function private.home_niche_accounted(public.home_scopes,public.home_source_steps) from public,anon,authenticated;
revoke all on function private.home_niche_failure(public.home_scopes,public.home_source_steps) from public,anon,authenticated;
revoke all on function private.home_niche_retry_work(public.home_attempts,public.home_source_steps) from public,anon,authenticated;
grant execute on function private.home_niche_accounted(public.home_scopes,public.home_source_steps) to service_role;
grant execute on function private.home_niche_failure(public.home_scopes,public.home_source_steps) to service_role;
grant execute on function private.home_niche_retry_work(public.home_attempts,public.home_source_steps) to service_role;

create or replace function public.home_admit_retry(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; work jsonb:='[]'; n timestamptz; origin uuid;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  if not found or s.current_attempt_id is distinct from a.id then return jsonb_build_object('disposition','rejected','reason','not_current'); end if;
  n:=clock_timestamp();
  if a.invocation_state in ('scheduled','running') and a.expires_at>n then return jsonb_build_object('disposition','joined'); end if;
  for r in select * from public.home_source_steps where attempt_id=a.id and scope_id=s.id order by source,id for update loop
    origin:=private.home_niche_failure(s,r);
    if origin is not null and r.niche_retry_count<2 and r.niche_failure_receipt_id=origin
      and private.home_niche_retry_due(r.niche_failure_retry_at,n) and a.ends_at>n and (n at time zone a.time_zone)::date=a.local_day
      and r.step->'dispatch'->>'state'='dispatched_failed' and (r.step->>'retryable')::boolean
      and r.step->'dispatch'->>'failureRetryEvidenceId'=origin::text
    then
      work:=work||jsonb_build_array(jsonb_build_object('stepId',r.id,'operationId',r.operation_id,'revision',r.revision,
        'proof','niche_paid_transient','originReceiptId',origin,'retryOrdinal',r.niche_retry_count+1));
    elsif ((r.source='niche' and r.step->'dispatch'->>'state'='not_dispatched')
        or (r.source='mentions' and r.step->'dispatch'->>'state'='dispatched_failed' and r.step->'dispatch'->>'failureRetryEvidenceId' is not null))
      and not (r.step->>'invocationSettled')::boolean and ((r.step->>'leaseExpiresAt')::timestamptz<=n
        or (r.step->>'status'='unavailable' and (r.step->>'retryable')::boolean))
      and not exists(select 1 from public.x_api_usage where scope_id=r.operation_id::text)
      and not exists(select 1 from public.home_source_reservations where operation_id=r.operation_id)
    then work:=work||jsonb_build_array(jsonb_build_object('stepId',r.id,'operationId',r.operation_id,'revision',r.revision,'proof','feeds_all_operation_zero')); end if;
  end loop;
  if jsonb_array_length(work)=0 then return jsonb_build_object('disposition','rejected','reason','not_retryable'); end if;
  n:=clock_timestamp();
  update public.home_attempts set generation=generation+1,invocation_token=gen_random_uuid(),scheduled_at=n,
    expires_at=n+interval '330 seconds',invocation_state='scheduled',admitted_work=work,revision=revision+1 where id=a.id returning * into a;
  return jsonb_build_object('disposition','admitted','attemptId',a.id,'generation',a.generation,'invocationToken',a.invocation_token);
end $$;

create or replace function public.home_claim_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_source text,p_discovery jsonb,p_retry boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; op uuid:=gen_random_uuid(); req uuid:=gen_random_uuid(); receipt uuid; w jsonb; origin uuid;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  if p_source not in ('own','mentions','niche') or (p_source='niche' and (p_discovery->>'purpose' is distinct from 'home')) then raise exception 'home_invalid_source'; end if;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source=p_source for update;
  if found then
    w:=private.home_niche_retry_work(a,r); origin:=private.home_niche_failure(s,r);
    if p_retry and r.generation<>a.generation and origin is not null and w->>'originReceiptId'=origin::text
      and (w->>'revision')::integer=r.revision and (w->>'retryOrdinal')::integer=r.niche_retry_count+1
      and r.niche_retry_count<2 and r.niche_failure_receipt_id=origin and private.home_niche_retry_due(r.niche_failure_retry_at,clock_timestamp())
      and a.ends_at>clock_timestamp() and (clock_timestamp() at time zone a.time_zone)::date=a.local_day
    then
      r.step:=r.step||jsonb_build_object('dispatch',jsonb_build_object('state','not_dispatched'),'leaseExpiresAt',a.expires_at,
        'status','pending','retryable',false,'pauseReason',null,'cursor',null,'hasMore',false,'providerEnd',false,'contentRevision',null);
      update public.home_source_steps set generation=a.generation,lease_token=gen_random_uuid(),step=r.step,
        checkpoint=case when checkpoint is null then null else jsonb_set(checkpoint,'{step}',r.step) end,
        admission_selection=null where id=r.id returning * into r;
      return private.home_source_lease(s,a,r,true);
    end if;
    if p_retry and r.generation<>a.generation and exists(select 1 from jsonb_array_elements(a.admitted_work) item
      where item->>'stepId'=r.id::text and item->>'operationId'=r.operation_id::text and (item->>'revision')::integer=r.revision)
      and ((r.step->'dispatch'->>'state'='not_dispatched') or (r.source='mentions' and r.step->'dispatch'->>'state'='dispatched_failed'
        and r.step->'dispatch'->>'failureRetryEvidenceId' is not null))
      and not exists(select 1 from public.x_api_usage u where u.scope_id=r.operation_id::text)
    then
      update public.home_source_steps set generation=a.generation,lease_token=gen_random_uuid(),
        step=step||jsonb_build_object('leaseExpiresAt',a.expires_at,'status','pending','retryable',false,'pauseReason',null) where id=r.id returning * into r;
      if r.source='mentions' then
        update public.home_local_receipts set request_id=req,completed_at=null,result=null
          where operation_id=r.operation_id and scope_id=s.id and domain='source_read' returning id into receipt;
        if receipt is null then raise exception 'home_invalid_receipt'; end if;
        update public.home_source_steps set step=step||jsonb_build_object('dispatch',jsonb_build_object(
          'state','unknown','outcome','running','requestId',req,'admissionReceiptId',receipt::text)) where id=r.id returning * into r;
      end if;
      return private.home_source_lease(s,a,r,true);
    end if;
    return private.home_source_lease(s,a,r);
  end if;
  if p_retry or a.generation<>0 then raise exception 'home_retry_work_only'; end if;
  insert into public.home_source_steps(id,scope_id,attempt_id,source,operation_id,generation,discovery,step)
  values(p_step,s.id,a.id,p_source,op,a.generation,p_discovery,jsonb_build_object('source',p_source,'stepId',p_step,'operationId',op,
    'leaseExpiresAt',a.expires_at,'dispatch',jsonb_build_object('state','not_dispatched'),'status','pending','retryable',false,'pauseReason',null,
    'cursor',null,'hasMore',false,'invocationSettled',false,'providerEnd',false,'contentRevision',null,'dataRevision',null)) returning * into r;
  if p_source in ('own','mentions') then
    insert into public.home_local_receipts(scope_id,operation_id,request_id,domain,source_step_id) values(s.id,op,req,'source_read',r.id) returning id into receipt;
    update public.home_source_steps set step=step||jsonb_build_object('dispatch',jsonb_build_object(
      'state','unknown','outcome','running','requestId',req,'admissionReceiptId',receipt::text)) where id=r.id returning * into r;
  end if;
  return private.home_source_lease(s,a,r,true);
end $$;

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
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='niche' for update;
  if not found or s.current_attempt_id is distinct from a.id or r.operation_id is distinct from p_operation then return jsonb_build_object('kind','stale'); end if;
  if not pg_try_advisory_xact_lock(hashtextextended('x_api_usage:scope:'||r.operation_id::text,0))
    or not pg_try_advisory_xact_lock(hashtextextended('x_api_usage:day:'||v_day,0)) then raise exception 'home_reserve_uncertain'; end if;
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

create or replace function public.home_checkpoint_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_source text,p_revision integer,p_lease uuid,p_page jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; d jsonb:=p_page->'step'->'dispatch'; receipt public.home_local_receipts;
  reservation public.home_source_reservations; usage public.x_api_usage; previous_index integer; observation text:=p_page->>'failureObservation';
  origin uuid; w jsonb; supported boolean;
begin
  p_page:=p_page-'failureObservation';
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source=p_source for update;
  if not found then raise exception 'home_not_found'; end if;
  if r.revision is distinct from p_revision or r.lease_token is distinct from p_lease or r.generation<>a.generation then raise exception 'home_stale_revision'; end if;
  if p_page->>'source' is distinct from r.source or p_page->'step'->>'operationId' is distinct from r.operation_id::text
    or p_page->'step'->>'stepId' is distinct from r.id::text then raise exception 'home_invalid_checkpoint'; end if;
  if d->>'state' is null or d->>'state' not in ('not_dispatched','unknown','succeeded','dispatched_failed') then raise exception 'home_invalid_checkpoint'; end if;
  if (p_page->'step'->>'leaseExpiresAt')::timestamptz is distinct from date_trunc('milliseconds',(r.step->>'leaseExpiresAt')::timestamptz)
    and not (p_page->'step'->>'leaseExpiresAt' is null and not (d->>'state'='unknown' and d->>'outcome'='running')) then raise exception 'home_invalid_checkpoint'; end if;
  if d->>'state'<>'not_dispatched' then
    if r.source in ('own','mentions') then
      select * into receipt from public.home_local_receipts where id::text=d->>'admissionReceiptId' and scope_id=s.id
        and operation_id=r.operation_id and request_id::text=d->>'requestId' and domain='source_read';
      if not found then raise exception 'home_invalid_receipt'; end if;
      if d->>'state'='succeeded' then update public.home_local_receipts set completed_at=clock_timestamp(),result=p_page where id=receipt.id; end if;
    else
      select * into reservation from public.home_source_reservations where operation_id=r.operation_id and scope_id=s.id
        and retry_ordinal=r.niche_retry_count and usage_id::text=d->>'admissionReceiptId';
      if not found then raise exception 'home_invalid_receipt'; end if;
      select * into usage from public.x_api_usage where id=reservation.usage_id and scope_id=r.operation_id::text
        and scope_id=d->>'requestId' and workspace_id=s.workspace_id and user_id=s.user_id and x_account_id=s.x_account_id
        and provider='twitterapi' and feature='home_niche' and op='advanced_search';
      if not found or (d->>'state'='succeeded' and usage.outcome<>'ok') or (d->>'state'='dispatched_failed' and usage.outcome<>'failed') then raise exception 'home_invalid_receipt'; end if;
      if d->>'state'='unknown' and d->>'outcome'='running' then
        if usage.outcome<>'reserved' or reservation.acknowledged_revision<>r.revision or r.step->'dispatch'->>'state' not in ('not_dispatched','succeeded')
          or (r.step->>'invocationSettled')::boolean then raise exception 'home_invalid_wire_transition'; end if;
        if p_page->'candidates' is distinct from r.checkpoint->'candidates' then raise exception 'home_invalid_wire_transition'; end if;
        if r.step->'dispatch'->>'state'='not_dispatched' then
          if reservation.page_index<>0 then raise exception 'home_invalid_wire_transition'; end if;
        else
          select page_index into previous_index from public.home_source_reservations where operation_id=r.operation_id
            and retry_ordinal=r.niche_retry_count and usage_id::text=r.step->'dispatch'->>'admissionReceiptId';
          if previous_index is null or reservation.page_index<>previous_index+1 then raise exception 'home_invalid_wire_transition'; end if;
        end if;
      elsif r.step->'dispatch'->>'state'='unknown' and d->>'admissionReceiptId' is distinct from r.step->'dispatch'->>'admissionReceiptId' then raise exception 'home_invalid_receipt'; end if;
      if d->>'state'='dispatched_failed' then
        supported:=reservation.page_index=0 and usage.estimated_credits>0 and (usage.http_status=429 or usage.http_status between 500 and 599
          or (usage.http_status is null and coalesce(observation,reservation.failure_observation)='no_response_transport'))
          and coalesce(jsonb_array_length(p_page->'candidates'),0)=0 and not (p_page->'step'->>'invocationSettled')::boolean
          and private.home_niche_accounted(s,r) and coalesce(cardinality(r.admission_selection),0)=0
          and not exists(select 1 from public.home_source_reservations b where b.operation_id=r.operation_id and b.retry_ordinal=r.niche_retry_count and b.page_index>0)
          and not exists(select 1 from public.home_targets t where t.scope_id=s.id and t.attempt_id=a.id and t.source='niche');
        if supported then
          update public.home_source_reservations set failure_observation=case when usage.http_status is null then coalesce(observation,failure_observation) else failure_observation end,
            failure_checkpoint_at=coalesce(failure_checkpoint_at,clock_timestamp())
            where operation_id=r.operation_id and retry_ordinal=r.niche_retry_count and page_index=0 returning * into reservation;
          if r.niche_failure_receipt_id is distinct from usage.id then
            update public.home_source_steps set niche_failure_receipt_id=usage.id,niche_failure_retry_at=reservation.failure_checkpoint_at+interval '5 minutes' where id=r.id;
          end if;
        end if;
        if d->>'failureRetryEvidenceId' is not null and (not coalesce(supported,false) or r.niche_retry_count>=2 or d->>'failureRetryEvidenceId'<>usage.id::text)
          then raise exception 'home_invalid_receipt'; end if;
      end if;
    end if;
  else
    if r.step->'dispatch'->>'state'<>'not_dispatched' then raise exception 'home_paid_fenced'; end if;
    if exists(select 1 from public.x_api_usage u where u.scope_id=r.operation_id::text)
      or exists(select 1 from public.home_source_reservations b where b.operation_id=r.operation_id) then
      origin:=private.home_niche_failure(s,r); w:=private.home_niche_retry_work(a,r);
      if origin is null or w is null or w->>'originReceiptId' is distinct from origin::text or (w->>'retryOrdinal')::integer<>r.niche_retry_count+1
        or coalesce(jsonb_array_length(p_page->'candidates'),0)<>0 or (p_page->'step'->>'invocationSettled')::boolean
        then raise exception 'home_paid_fenced'; end if;
    end if;
  end if;
  update public.home_source_steps set checkpoint=p_page,step=p_page->'step',revision=revision+1 where id=r.id returning * into r;
  return private.home_source_lease(s,a,r,true);
end $$;

create or replace function public.home_reconcile_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_step uuid,p_source text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; d jsonb; receipt public.home_local_receipts;
  u public.x_api_usage; page jsonb; survivors integer; side public.home_source_reservations; origin uuid;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  if not found or s.current_attempt_id is distinct from a.id then raise exception 'home_not_found'; end if;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source=p_source for update;
  if not found then raise exception 'home_not_found'; end if;
  if a.expires_at>clock_timestamp() and a.invocation_state in ('scheduled','running') then return private.home_source_lease(s,a,r); end if;
  d:=r.step->'dispatch'; page:=r.checkpoint;
  if r.source in ('own','mentions') then
    select * into receipt from public.home_local_receipts where scope_id=s.id and operation_id=r.operation_id and source_step_id=r.id
      and domain='source_read' and request_id::text=d->>'requestId' and id::text=d->>'admissionReceiptId';
    if found and receipt.completed_at is not null and receipt.result is not null then
      page:=receipt.result; d:=page->'step'->'dispatch'; r.step:=page->'step';
    elsif d->>'state'='unknown' then
      d:=d||jsonb_build_object('outcome','expired_lease');
      r.step:=r.step||jsonb_build_object('dispatch',d,'status','failed_unreconciled','retryable',false,'pauseReason',null);
    elsif d->>'state'='succeeded' and page is null then
      r.step:=r.step||jsonb_build_object('status','error','retryable',false,'pauseReason',null,'invocationSettled',false);
    end if;
  else
    survivors:=coalesce(jsonb_array_length(page->'candidates'),0);
    if not private.home_niche_accounted(s,r) then
      select * into side from public.home_source_reservations where operation_id=r.operation_id order by retry_ordinal desc,page_index desc limit 1;
      select * into u from public.x_api_usage where scope_id=r.operation_id::text order by created_at desc,id limit 1;
      d:=jsonb_build_object('state','unknown','outcome',case when exists(select 1 from public.x_api_usage f where f.scope_id=r.operation_id::text
          and not exists(select 1 from public.home_source_reservations b where b.operation_id=r.operation_id and b.usage_id=f.id)) then 'failed' else 'expired_lease' end,
        'requestId',r.operation_id,'admissionReceiptId',coalesce(side.usage_id::text,u.id::text,d->>'admissionReceiptId',r.niche_failure_receipt_id::text));
      r.step:=r.step||jsonb_build_object('dispatch',d,'status','failed_unreconciled','retryable',false,'pauseReason',null,'invocationSettled',false);
    else
      select * into side from public.home_source_reservations where operation_id=r.operation_id and scope_id=s.id
        and retry_ordinal=r.niche_retry_count order by page_index desc limit 1;
      if found then
        select * into u from public.x_api_usage where id=side.usage_id and workspace_id=s.workspace_id and user_id=s.user_id
          and x_account_id=s.x_account_id and scope_id=r.operation_id::text and op='advanced_search';
        if not found or u.outcome='reserved' then
          d:=jsonb_build_object('state','unknown','outcome','expired_lease','requestId',r.operation_id,'admissionReceiptId',side.usage_id::text);
          r.step:=r.step||jsonb_build_object('dispatch',d,'status','failed_unreconciled','retryable',false,'pauseReason',null);
        elsif u.outcome='ok' and (d->>'state'<>'succeeded' or d->>'admissionReceiptId'<>u.id::text) then
          d:=jsonb_build_object('state','succeeded','requestId',r.operation_id,'admissionReceiptId',u.id::text);
          r.step:=r.step||jsonb_build_object('dispatch',d,'cursor',null,'hasMore',false,'providerEnd',false,
            'status',case when survivors>0 then 'partial' else 'error' end,'invocationSettled',survivors>0,'retryable',false,'pauseReason',null);
          if page is not null then page:=jsonb_set(page,'{coverage}',(page->'coverage')||jsonb_build_object('cursor',null,'hasMore',false)); end if;
        elsif u.outcome='failed' then
          origin:=private.home_niche_failure(s,r);
          if origin is not null and r.niche_failure_receipt_id is distinct from origin then
            select * into side from public.home_source_reservations where operation_id=r.operation_id and retry_ordinal=r.niche_retry_count and page_index=0;
            r.niche_failure_receipt_id:=origin; r.niche_failure_retry_at:=side.failure_checkpoint_at+interval '5 minutes';
          end if;
          d:=jsonb_build_object('state','dispatched_failed','requestId',r.operation_id,'admissionReceiptId',u.id::text,
            'failureRetryEvidenceId',case when origin is not null and r.niche_retry_count<2 then origin::text else null end);
          r.step:=r.step||jsonb_build_object('dispatch',d,'status','error','retryable',origin is not null and r.niche_retry_count<2,
            'pauseReason',null,'invocationSettled',false);
        elsif d->>'state'='succeeded' and not (r.step->>'invocationSettled')::boolean then
          r.step:=r.step||jsonb_build_object('status',case when survivors>0 then 'partial' else 'error' end,
            'invocationSettled',survivors>0,'retryable',false,'pauseReason',null);
        end if;
      elsif d->>'state'='not_dispatched' then
        r.step:=r.step||jsonb_build_object('status','unavailable','retryable',true,'pauseReason',null);
      elsif d->>'state'='succeeded' and not (r.step->>'invocationSettled')::boolean then
        r.step:=r.step||jsonb_build_object('status',case when survivors>0 then 'partial' else 'error' end,'invocationSettled',survivors>0,'retryable',false,'pauseReason',null);
      else
        r.step:=r.step||jsonb_build_object('status','failed_unreconciled','dispatch',d||jsonb_build_object('outcome','expired_lease'),'retryable',false,'pauseReason',null);
      end if;
    end if;
  end if;
  if page is not null then page:=jsonb_set(page,'{step}',r.step); end if;
  update public.home_source_steps set step=r.step,checkpoint=page,niche_failure_receipt_id=r.niche_failure_receipt_id,
    niche_failure_retry_at=r.niche_failure_retry_at,
    revision=revision+case when step is distinct from r.step or checkpoint is distinct from page then 1 else 0 end
    where id=r.id returning * into r;
  update public.home_attempts set invocation_state='failed',status='failed' where id=a.id and invocation_state in ('scheduled','running');
  return private.home_source_lease(s,a,r);
end $$;

create or replace function public.home_settle_niche_none(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,p_step uuid,p_page jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; receipt uuid; request uuid:=gen_random_uuid();
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='niche' for update;
  if not found then raise exception 'home_not_found'; end if;
  if r.step->'dispatch'->>'state'<>'not_dispatched' then return private.home_source_lease(s,a,r); end if;
  if r.discovery->>'normalizedQuery' is distinct from '' or p_page->'candidates'<>'[]'::jsonb
    or r.generation<>a.generation or exists(select 1 from public.x_api_usage where scope_id=r.operation_id::text)
    or exists(select 1 from public.home_source_reservations where operation_id=r.operation_id)
    then raise exception 'home_not_settled_empty'; end if;
  insert into public.home_local_receipts(scope_id,operation_id,request_id,domain,source_step_id,completed_at)
    values(s.id,r.operation_id,request,'source_read',r.id,clock_timestamp()) returning id into receipt;
  r.step:=r.step||jsonb_build_object('dispatch',jsonb_build_object('state','succeeded','requestId',request,'admissionReceiptId',receipt::text),
    'status','ready','retryable',false,'pauseReason',null,'invocationSettled',true,'providerEnd',false);
  p_page:=jsonb_set(p_page,'{step}',r.step);
  update public.home_local_receipts set result=p_page where id=receipt;
  update public.home_source_steps set step=r.step,checkpoint=p_page,revision=revision+1 where id=r.id returning * into r;
  return private.home_source_lease(s,a,r,true);
end $$;

create function private.home_niche_funded_retry(s public.home_scopes,a public.home_attempts,r public.home_source_steps)
returns boolean language sql stable set search_path='' as $$
  select r.source='niche' and r.generation=a.generation and r.niche_retry_count between 1 and 2
    and (private.home_niche_retry_work(a,r)->>'retryOrdinal')::integer=r.niche_retry_count
    and private.home_niche_accounted(s,r)
    and exists(select 1 from public.home_source_reservations b join public.x_api_usage u on u.id=b.usage_id
      where b.operation_id=r.operation_id and b.scope_id=s.id and b.retry_ordinal=r.niche_retry_count
        and b.usage_id::text=r.step->'dispatch'->>'admissionReceiptId' and u.outcome='ok');
$$;
revoke all on function private.home_niche_funded_retry(public.home_scopes,public.home_attempts,public.home_source_steps) from public,anon,authenticated;
grant execute on function private.home_niche_funded_retry(public.home_scopes,public.home_attempts,public.home_source_steps) to service_role;

create or replace function public.home_claim_preparation_storage(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_candidate jsonb,p_slot_inputs jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; t public.home_targets;
  receipt uuid; item jsonb; post text; ordinal integer; maximum integer; available integer;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id for update;
  if not found then raise exception 'home_not_found'; end if;
  post:=case when p_candidate->>'source'='own' then p_candidate->'canonical'->>'postId' else p_candidate->'canonical'->>'id' end;
  if p_candidate->'scope'<>jsonb_build_object('userId',s.user_id,'workspaceId',s.workspace_id,'xAccountId',s.x_account_id)
    or p_candidate->>'source'<>r.source or post is null or post !~ '^[1-9][0-9]*$' then raise exception 'home_invalid_candidate'; end if;
  select * into t from public.home_targets where scope_id=s.id and target_key=p_candidate->>'targetKey' for update;
  if found then
    if t.handled_at is not null or t.kind is distinct from p_candidate->>'kind' or t.post_id is distinct from post then raise exception 'home_target_fenced'; end if;
    return jsonb_build_object('disposition','joined','card',to_jsonb(t),
      'slots',(select coalesce(jsonb_agg(to_jsonb(v) order by slot),'[]') from public.home_preparation_slots v where card_id=t.id));
  end if;
  if a.generation<>0 and not coalesce(private.home_niche_funded_retry(s,a,r),false) then raise exception 'home_retry_work_only'; end if;
  if (r.step->>'invocationSettled')::boolean is distinct from true or r.step->'dispatch'->>'state' is distinct from 'succeeded'
    or not exists(select 1 from jsonb_array_elements(r.checkpoint->'candidates') c where c=p_candidate) then raise exception 'home_source_not_settled'; end if;
  if exists(select 1 from public.home_targets where scope_id=s.id and post_id=post) then raise exception 'home_target_fenced'; end if;
  if r.source='own' and (r.selection is null or not (post=any(r.selection))) then raise exception 'home_invalid_selection'; end if;
  if r.source='niche' and p_candidate->'canonical'->'author'->>'id'=s.x_account_id then raise exception 'home_own_author'; end if;
  if (select count(*) from public.home_targets where scope_id=s.id and handled_at is null and (position is not null or (attempt_id=a.id and capacity_active)))>=10
    or (r.source='own' and (select count(*) from public.home_targets where scope_id=s.id and kind='own' and handled_at is null
      and (position is not null or (attempt_id=a.id and capacity_active)))>=2) then raise exception 'home_capacity'; end if;
  maximum:=case r.source when 'own' then 2 else 4 end;
  if r.source='niche' then maximum:=maximum+coalesce((select greatest(0,4-jsonb_array_length(checkpoint->'candidates')) from public.home_source_steps
    where scope_id=s.id and attempt_id=a.id and source='mentions' and (step->>'invocationSettled')::boolean limit 1),0); end if;
  if r.admission_selection is null then
    available:=least(maximum,10-(select count(*) from public.home_targets where scope_id=s.id and handled_at is null
      and (position is not null or (attempt_id=a.id and capacity_active))));
    if r.source='own' then available:=least(available,2-(select count(*) from public.home_targets where scope_id=s.id and kind='own' and handled_at is null
      and (position is not null or (attempt_id=a.id and capacity_active)))); end if;
    select coalesce(array_agg(id order by ord),'{}') into r.admission_selection from (
      select case when r.source='own' then c->'canonical'->>'postId' else c->'canonical'->>'id' end as id,ord
      from jsonb_array_elements(r.checkpoint->'candidates') with ordinality v(c,ord)
      where not exists(select 1 from public.home_targets prior where prior.scope_id=s.id and prior.target_key=c->>'targetKey')
      order by ord limit greatest(0,available)) selected;
    update public.home_source_steps set admission_selection=r.admission_selection where id=r.id;
  end if;
  if not (post=any(r.admission_selection)) then raise exception 'home_no_refill'; end if;
  if (select count(*) from public.home_targets where attempt_id=a.id and source=r.source)>=maximum then raise exception 'home_no_refill'; end if;
  if jsonb_typeof(p_slot_inputs)<>'array' or jsonb_array_length(p_slot_inputs)<>(case when r.source='own' then 3 else 1 end) then raise exception 'home_invalid_slots'; end if;
  ordinal:=(select count(*) from public.home_targets where attempt_id=a.id);
  insert into public.home_targets(scope_id,target_key,post_id,kind,source,attempt_id,reservation_ordinal,candidate)
    values(s.id,p_candidate->>'targetKey',post,p_candidate->>'kind',r.source,a.id,ordinal,p_candidate) returning * into t;
  insert into public.home_local_receipts(scope_id,operation_id,request_id,domain,completed_at)
    values(s.id,t.preparation_operation_id,gen_random_uuid(),'preparation_storage',clock_timestamp()) returning id into receipt;
  for item in select value from jsonb_array_elements(p_slot_inputs) loop
    insert into public.home_draft_refs(scope_id,card_id,variant,composer_project_id) values(s.id,t.id,(item->>'slot')::integer,a.composer_project_id);
    insert into public.home_preparation_slots(scope_id,card_id,slot,generation,local_receipt_id,original_inputs,payload_fingerprint)
      values(s.id,t.id,(item->>'slot')::integer,a.generation,receipt,item->'inputs',item->>'payloadFingerprint');
  end loop;
  return jsonb_build_object('disposition','claimed','card',to_jsonb(t),'receiptDomain','preparation_storage','localReceiptId',receipt,
    'slots',(select jsonb_agg(to_jsonb(v) order by slot) from public.home_preparation_slots v where card_id=t.id));
end $$;

create or replace function public.home_lock_sponsored_claim(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_claim uuid,p_operation uuid,p_slot text,p_request uuid,p_payload_fingerprint text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; t public.home_targets; v public.home_preparation_slots; slot_number integer; r public.home_source_steps;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into t from public.home_targets where scope_id=s.id and claim_id=p_claim and preparation_operation_id=p_operation;
  select * into r from public.home_source_steps where scope_id=s.id and attempt_id=a.id and source=t.source for update;
  select * into t from public.home_targets where scope_id=s.id and claim_id=p_claim and preparation_operation_id=p_operation for update;
  if not found or t.handled_at is not null or (t.attempt_id<>a.id and t.position is null) then raise exception 'home_target_fenced'; end if;
  slot_number:=case p_slot when 'reply' then 1 when 'own_1' then 1 when 'own_2' then 2 when 'own_3' then 3 else null end;
  if slot_number is null or (p_slot='reply')<>(t.kind='reply') then raise exception 'home_invalid_slot'; end if;
  select * into v from public.home_preparation_slots where scope_id=s.id and card_id=t.id and slot=slot_number for update;
  if not found or v.request_id is distinct from p_request or v.payload_fingerprint is distinct from p_payload_fingerprint then raise exception 'home_invalid_claim'; end if;
  if a.generation>0 and not exists(select 1 from jsonb_array_elements(a.admitted_work) w
    where w->>'homeClaimId'=t.claim_id::text and w->>'homeOperationId'=t.preparation_operation_id::text
      and w->>'slot'=p_slot and w->>'requestId'=v.request_id::text and w->>'payloadFingerprint'=v.payload_fingerprint and (w->>'revision')::integer=v.revision)
    and not coalesce(t.attempt_id=a.id and t.source='niche' and v.generation=a.generation
      and private.home_niche_funded_retry(s,a,r) and t.candidate=any(array(select c from jsonb_array_elements(r.checkpoint->'candidates') c)),false)
    then raise exception 'home_retry_work_only'; end if;
  if a.expires_at<=clock_timestamp() then raise exception 'home_stale_owner'; end if;
  return jsonb_build_object('disposition',case when v.dispatch->>'state'='succeeded' then 'replay'
    when v.dispatch->>'state'='not_dispatched' and v.admission_receipt_id is null then 'fresh' else 'joined' end,
    'scopeId',s.id,'cardId',t.id,'claimId',t.claim_id,'operationId',t.preparation_operation_id,'slot',p_slot,'requestId',v.request_id,
    'payloadFingerprint',v.payload_fingerprint,'revision',v.revision,'dispatch',v.dispatch,'operationReceiptId',v.operation_receipt_id,'admissionReceiptId',v.admission_receipt_id);
end $$;

commit;
